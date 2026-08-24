package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	maxFulfillmentPath             = "/max/v1/fulfillment"
	maxFulfillmentPurpose          = "MAX_FULFILLMENT_V1"
	defaultMaxAPIBaseURL           = "https://platform-api2.max.ru"
	defaultMaxFulfillmentBodyBytes = 25 << 20
	defaultMaxFulfillmentTimeout   = 50
	defaultMaxIdempotencyDirectory = "/var/lib/sima-gateway/max-idempotency"
	defaultMaxFulfillmentMessage   = "Техническое Задание ИП Кузьменко С.В. [отправлено автоматически]"
	maxFileUploadHost              = "fu.oneme.ru"
)

// maxFulfillmentConfig is the isolated server-side configuration for MAX delivery.
type maxFulfillmentConfig struct {
	APIBaseURL     *url.URL
	BotToken       string
	ChatID         string
	MessageText    string
	HMACSecret     []byte
	HTTPClient     *http.Client
	MaxBodyBytes   int64
	IdempotencyDir string
}

// maxFulfillmentService owns only MAX delivery and cannot affect the Sima circuit breaker.
type maxFulfillmentService struct {
	cfg                maxFulfillmentConfig
	store              *maxIdempotencyStore
	isAllowedUploadURL func(*url.URL) bool
}

type maxFulfillmentResponse struct {
	OK                bool   `json:"ok"`
	Sent              bool   `json:"sent"`
	Deduplicated      bool   `json:"deduplicated,omitempty"`
	RequestID         string `json:"request_id"`
	MessageID         string `json:"message_id,omitempty"`
	UploadHTTPStatus  int    `json:"upload_http_status,omitempty"`
	MessageHTTPStatus int    `json:"message_http_status,omitempty"`
	MessageAttempts   int    `json:"message_attempts,omitempty"`
	Error             string `json:"error,omitempty"`
}

type maxUploadSession struct {
	URL string `json:"url"`
}

type maxMessageResult struct {
	HTTPStatus int
	Attempts   int
	MessageID  string
}

type maxDeliveryResult struct {
	UploadHTTPStatus  int
	MessageHTTPStatus int
	MessageAttempts   int
	MessageID         string
}

type gatewaySignatureScope struct {
	purpose        string
	idempotencyKey string
	filename       string
}

func loadMaxFulfillmentConfig(masterSecret []byte) (*maxFulfillmentConfig, error) {
	if strings.ToLower(getenv("MAX_FULFILLMENT_ENABLED", "false")) != "true" {
		return nil, nil
	}
	botToken := strings.TrimSpace(os.Getenv("MAX_BOT_TOKEN"))
	chatID := strings.TrimSpace(os.Getenv("MAX_CHAT_ID"))
	if botToken == "" || chatID == "" {
		return nil, fmt.Errorf("MAX_BOT_TOKEN and MAX_CHAT_ID are required when MAX_FULFILLMENT_ENABLED=true")
	}
	baseURL, err := parseMaxAPIBaseURL(getenv("MAX_API_BASE_URL", defaultMaxAPIBaseURL))
	if err != nil {
		return nil, err
	}
	client, err := newMaxHTTPClient(getenv("MAX_CA_CERT_FILE", ""), maxDuration("MAX_FULFILLMENT_TIMEOUT_SECONDS", defaultMaxFulfillmentTimeout))
	if err != nil {
		return nil, err
	}
	maxBodyBytes := int64(getenvInt("MAX_FULFILLMENT_MAX_BODY_BYTES", defaultMaxFulfillmentBodyBytes))
	if maxBodyBytes < 1<<20 || maxBodyBytes > 50<<20 {
		return nil, fmt.Errorf("MAX_FULFILLMENT_MAX_BODY_BYTES must be 1048576..52428800")
	}
	return &maxFulfillmentConfig{
		APIBaseURL:     baseURL,
		BotToken:       botToken,
		ChatID:         chatID,
		MessageText:    getenv("MAX_FULFILLMENT_MESSAGE_TEXT", defaultMaxFulfillmentMessage),
		HMACSecret:     deriveMaxFulfillmentSecret(masterSecret),
		HTTPClient:     client,
		MaxBodyBytes:   maxBodyBytes,
		IdempotencyDir: getenv("MAX_IDEMPOTENCY_DIR", defaultMaxIdempotencyDirectory),
	}, nil
}

func parseMaxAPIBaseURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" {
		return nil, fmt.Errorf("invalid MAX_API_BASE_URL")
	}
	if parsed.Hostname() != "platform-api2.max.ru" && strings.ToLower(getenv("ALLOW_NON_MAX_UPSTREAM_FOR_TESTS", "false")) != "true" {
		return nil, fmt.Errorf("MAX_API_BASE_URL must point to platform-api2.max.ru")
	}
	parsed.Path = strings.TrimRight(parsed.Path, "/")
	parsed.RawQuery = ""
	return parsed, nil
}

func maxDuration(key string, fallback int) time.Duration {
	seconds := getenvInt(key, fallback)
	if seconds < 10 || seconds > 120 {
		seconds = fallback
	}
	return time.Duration(seconds) * time.Second
}

func newMaxHTTPClient(caCertFile string, timeout time.Duration) (*http.Client, error) {
	tlsConfig, err := loadMaxTLSConfig(caCertFile)
	if err != nil {
		return nil, err
	}
	transport := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          20,
		MaxIdleConnsPerHost:   10,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: timeout,
		ExpectContinueTimeout: time.Second,
		TLSClientConfig:       tlsConfig,
	}
	return &http.Client{Transport: transport, Timeout: timeout + 10*time.Second}, nil
}

func loadMaxTLSConfig(caCertFile string) (*tls.Config, error) {
	config := &tls.Config{MinVersion: tls.VersionTLS12}
	if strings.TrimSpace(caCertFile) == "" {
		return config, nil
	}
	pemData, err := os.ReadFile(caCertFile)
	if err != nil {
		return nil, fmt.Errorf("read MAX_CA_CERT_FILE: %w", err)
	}
	roots, err := x509.SystemCertPool()
	if err != nil || roots == nil {
		roots = x509.NewCertPool()
	}
	if !roots.AppendCertsFromPEM(pemData) {
		return nil, fmt.Errorf("MAX_CA_CERT_FILE does not contain a valid PEM certificate")
	}
	config.RootCAs = roots
	return config, nil
}

func deriveMaxFulfillmentSecret(master []byte) []byte {
	return deriveMaxPurposeSecret(master, maxFulfillmentPurpose)
}

func deriveMaxPurposeSecret(master []byte, purpose string) []byte {
	mac := hmac.New(sha256.New, master)
	_, _ = mac.Write([]byte(purpose))
	return []byte(hex.EncodeToString(mac.Sum(nil)))
}

func newMaxFulfillmentService(cfg maxFulfillmentConfig) *maxFulfillmentService {
	return &maxFulfillmentService{
		cfg:                cfg,
		store:              newMaxIdempotencyStore(cfg.IdempotencyDir),
		isAllowedUploadURL: isAllowedMaxFileUploadURL,
	}
}

func (g *gateway) handleMaxFulfillment(w http.ResponseWriter, r *http.Request) {
	if g.maxFulfillment == nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "max_fulfillment_disabled"})
		return
	}
	g.maxFulfillment.handle(w, r, g)
}

func (s *maxFulfillmentService) handle(w http.ResponseWriter, r *http.Request, g *gateway) {
	requestID, source, file, filename, key, authErr := s.authenticateRequest(w, r, g)
	if authErr != nil {
		s.logFailure(requestID, source, r, authErr.code)
		writeJSON(w, authErr.status, maxFulfillmentResponse{OK: false, RequestID: requestID, Error: authErr.code})
		return
	}
	fileHash := sha256Hex(file)
	decision, record, err := s.store.begin(key, fileHash)
	if err != nil {
		s.respondInternalError(w, requestID, source, r, err)
		return
	}
	if s.respondStoredDecision(w, requestID, decision, record) {
		return
	}
	s.deliverAndRespond(w, r, requestID, source, key, fileHash, file, filename)
}

func (s *maxFulfillmentService) authenticateRequest(w http.ResponseWriter, r *http.Request, g *gateway) (string, string, []byte, string, string, *authError) {
	requestID := strings.TrimSpace(r.Header.Get("X-Gateway-Request-ID"))
	if requestID == "" {
		requestID = newRequestID()
	}
	source := strings.TrimSpace(r.Header.Get("X-Gateway-Source"))
	if r.Method != http.MethodPost {
		return requestID, source, nil, "", "", &authError{status: http.StatusMethodNotAllowed, code: "method_not_allowed"}
	}
	file, err := readMaxFulfillmentBody(w, r, s.cfg.MaxBodyBytes)
	if err != nil || !isXLSXArchive(file) {
		return requestID, source, nil, "", "", &authError{status: http.StatusBadRequest, code: "invalid_xlsx_body"}
	}
	filename := strings.TrimSpace(r.Header.Get("X-Max-Filename"))
	key := strings.TrimSpace(r.Header.Get("X-Max-Idempotency-Key"))
	if !isSafeMaxFilename(filename) || !isSafeIdempotencyKey(key) {
		return requestID, source, nil, "", "", &authError{status: http.StatusBadRequest, code: "invalid_max_metadata"}
	}
	authRequestID, authSource, authErr := g.authenticateWithSecret(r, file, s.cfg.HMACSecret, gatewaySignatureScope{purpose: maxFulfillmentPurpose, idempotencyKey: key, filename: filename})
	if authRequestID != "" {
		requestID = authRequestID
	}
	if authSource != "" {
		source = authSource
	}
	return requestID, source, file, filename, key, authErr
}

func readMaxFulfillmentBody(w http.ResponseWriter, r *http.Request, maxBytes int64) ([]byte, error) {
	if !strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") {
		return nil, errors.New("unexpected content type")
	}
	return io.ReadAll(http.MaxBytesReader(w, r.Body, maxBytes))
}

func isXLSXArchive(file []byte) bool {
	return len(file) >= 4 && file[0] == 'P' && file[1] == 'K' && file[2] == 3 && file[3] == 4
}

func isSafeMaxFilename(value string) bool {
	if len(value) < 6 || len(value) > 120 || !strings.HasSuffix(strings.ToLower(value), ".xlsx") {
		return false
	}
	for _, char := range value {
		if !(char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z' || char >= '0' && char <= '9' || char == '.' || char == '_' || char == '-') {
			return false
		}
	}
	return true
}

func isSafeIdempotencyKey(value string) bool {
	if len(value) < 16 || len(value) > 128 {
		return false
	}
	for _, char := range value {
		if !(char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z' || char >= '0' && char <= '9' || char == '.' || char == '_' || char == '-' || char == ':') {
			return false
		}
	}
	return true
}

func (s *maxFulfillmentService) respondStoredDecision(w http.ResponseWriter, requestID string, decision maxIdempotencyDecision, record maxDeliveryRecord) bool {
	switch decision {
	case maxIdempotencyCompleted:
		writeJSON(w, http.StatusOK, maxFulfillmentResponse{OK: true, Sent: true, Deduplicated: true, RequestID: requestID, MessageID: record.MessageID, UploadHTTPStatus: record.UploadStatus, MessageHTTPStatus: record.MessageStatus})
		return true
	case maxIdempotencyConflict:
		writeJSON(w, http.StatusConflict, maxFulfillmentResponse{OK: false, RequestID: requestID, Error: "idempotency_key_payload_conflict"})
		return true
	case maxIdempotencyUncertain:
		writeJSON(w, http.StatusConflict, maxFulfillmentResponse{OK: false, RequestID: requestID, Error: "delivery_state_uncertain"})
		return true
	default:
		return false
	}
}

func (s *maxFulfillmentService) deliverAndRespond(w http.ResponseWriter, r *http.Request, requestID, source, key, fileHash string, file []byte, filename string) {
	result, knownFailure, err := s.deliver(r.Context(), file, filename)
	if err != nil {
		if knownFailure {
			_ = s.store.clearPending(key, fileHash)
		}
		s.logFailure(requestID, source, r, sanitizeErr(err))
		status := http.StatusBadGateway
		if !knownFailure {
			status = http.StatusConflict
		}
		writeJSON(w, status, maxFulfillmentResponse{OK: false, RequestID: requestID, UploadHTTPStatus: result.UploadHTTPStatus, MessageHTTPStatus: result.MessageHTTPStatus, MessageAttempts: result.MessageAttempts, Error: maxDeliveryErrorCode(knownFailure)})
		return
	}
	record := maxDeliveryRecord{FileSHA256: fileHash, MessageID: result.MessageID, UploadStatus: result.UploadHTTPStatus, MessageStatus: result.MessageHTTPStatus}
	if err := s.store.complete(key, record); err != nil {
		s.respondInternalError(w, requestID, source, r, err)
		return
	}
	logJSON(logRecord{Level: "info", Event: "max_fulfillment_sent", RequestID: requestID, Source: source, Method: r.Method, Path: r.URL.Path, Status: http.StatusOK, RemoteIP: remoteIPSafe(r), DurationMS: 0})
	writeJSON(w, http.StatusOK, maxFulfillmentResponse{OK: true, Sent: true, RequestID: requestID, MessageID: result.MessageID, UploadHTTPStatus: result.UploadHTTPStatus, MessageHTTPStatus: result.MessageHTTPStatus, MessageAttempts: result.MessageAttempts})
}

func maxDeliveryErrorCode(knownFailure bool) string {
	if knownFailure {
		return "max_delivery_failed"
	}
	return "delivery_state_uncertain"
}

func (s *maxFulfillmentService) deliver(ctx context.Context, file []byte, filename string) (maxDeliveryResult, bool, error) {
	uploadURL, uploadStatus, err := s.createUploadSession(ctx)
	if err != nil {
		return maxDeliveryResult{UploadHTTPStatus: uploadStatus}, true, err
	}
	token, uploadStatus, err := s.uploadFile(ctx, uploadURL, file, filename)
	if err != nil {
		return maxDeliveryResult{UploadHTTPStatus: uploadStatus}, true, err
	}
	message, knownFailure, err := s.sendMessage(ctx, token)
	result := maxDeliveryResult{UploadHTTPStatus: uploadStatus, MessageHTTPStatus: message.HTTPStatus, MessageAttempts: message.Attempts, MessageID: message.MessageID}
	return result, knownFailure, err
}

func (s *maxFulfillmentService) createUploadSession(ctx context.Context) (string, int, error) {
	endpoint := s.apiURL("/uploads") + "?type=file"
	status, body, err := s.doRequest(ctx, http.MethodPost, endpoint, nil, "", true)
	if err != nil {
		return "", status, err
	}
	if status < 200 || status >= 300 {
		return "", status, fmt.Errorf("MAX upload session failed with HTTP %d", status)
	}
	var session maxUploadSession
	if err := json.Unmarshal(body, &session); err != nil || !s.isTrustedUploadURL(session.URL) {
		return "", status, errors.New("MAX upload session did not return a secure URL")
	}
	return session.URL, status, nil
}

func (s *maxFulfillmentService) uploadFile(ctx context.Context, uploadURL string, file []byte, filename string) (string, int, error) {
	body, contentType, err := buildMaxMultipartBody(file, filename)
	if err != nil {
		return "", 0, err
	}
	status, response, err := s.doUploadRequest(ctx, http.MethodPost, uploadURL, body, contentType)
	if err != nil {
		return "", status, err
	}
	if status < 200 || status >= 300 {
		return "", status, fmt.Errorf("MAX file upload failed with HTTP %d", status)
	}
	var payload struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(response, &payload); err != nil || strings.TrimSpace(payload.Token) == "" {
		return "", status, errors.New("MAX file upload did not return a token")
	}
	return payload.Token, status, nil
}

func buildMaxMultipartBody(file []byte, filename string) (*bytes.Reader, string, error) {
	var buffer bytes.Buffer
	writer := multipart.NewWriter(&buffer)
	part, err := writer.CreateFormFile("data", filename)
	if err != nil {
		return nil, "", err
	}
	if _, err := part.Write(file); err != nil {
		return nil, "", err
	}
	if err := writer.Close(); err != nil {
		return nil, "", err
	}
	return bytes.NewReader(buffer.Bytes()), writer.FormDataContentType(), nil
}

func (s *maxFulfillmentService) sendMessage(ctx context.Context, token string) (maxMessageResult, bool, error) {
	payload, err := json.Marshal(map[string]any{"text": s.cfg.MessageText, "attachments": []map[string]any{{"type": "file", "payload": map[string]string{"token": token}}}})
	if err != nil {
		return maxMessageResult{}, true, err
	}
	for attempt := 1; attempt <= 6; attempt++ {
		status, body, err := s.doRequest(ctx, http.MethodPost, s.messageURL(), bytes.NewReader(payload), "application/json", true)
		result := maxMessageResult{HTTPStatus: status, Attempts: attempt, MessageID: extractMaxMessageID(body)}
		if err != nil {
			return result, false, err
		}
		if status >= 200 && status < 300 {
			return result, true, nil
		}
		if !isAttachmentNotReady(status, body) {
			return result, status >= 400 && status < 500, fmt.Errorf("MAX message failed with HTTP %d", status)
		}
		if err := waitForMaxAttachment(ctx); err != nil {
			return result, true, err
		}
	}
	return maxMessageResult{Attempts: 6}, true, errors.New("MAX attachment did not become ready")
}

func (s *maxFulfillmentService) doRequest(ctx context.Context, method, endpoint string, body io.Reader, contentType string, withAuthorization bool) (int, []byte, error) {
	return doMaxRequest(ctx, s.cfg.HTTPClient, s.cfg.BotToken, method, endpoint, body, contentType, withAuthorization)
}

func (s *maxFulfillmentService) doUploadRequest(ctx context.Context, method, endpoint string, body io.Reader, contentType string) (int, []byte, error) {
	client := *s.cfg.HTTPClient
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return errors.New("too many MAX upload redirects")
		}
		if !s.isAllowedUploadURL(req.URL) {
			return errors.New("MAX upload redirect to an untrusted URL blocked")
		}
		return nil
	}
	return doMaxRequest(ctx, &client, s.cfg.BotToken, method, endpoint, body, contentType, false)
}

func doMaxRequest(ctx context.Context, client *http.Client, botToken, method, endpoint string, body io.Reader, contentType string, withAuthorization bool) (int, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return 0, nil, err
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if withAuthorization {
		req.Header.Set("Authorization", botToken)
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	data, readErr := io.ReadAll(io.LimitReader(resp.Body, 128<<10))
	return resp.StatusCode, data, readErr
}

func (s *maxFulfillmentService) apiURL(path string) string {
	return buildMaxAPIURL(s.cfg.APIBaseURL, path)
}

func (s *maxFulfillmentService) messageURL() string {
	return buildMaxMessageURL(s.apiURL("/messages"), s.cfg.ChatID)
}

func buildMaxAPIURL(baseURL *url.URL, path string) string {
	base := *baseURL
	base.Path = strings.TrimRight(base.Path, "/") + path
	return base.String()
}

func buildMaxMessageURL(endpoint, chatID string) string {
	return endpoint + "?chat_id=" + url.QueryEscape(chatID)
}

func (s *maxFulfillmentService) isTrustedUploadURL(raw string) bool {
	parsed, err := url.Parse(raw)
	return err == nil && s.isAllowedUploadURL(parsed)
}

func isAllowedMaxFileUploadURL(candidate *url.URL) bool {
	if candidate == nil || !strings.EqualFold(candidate.Scheme, "https") || candidate.User != nil {
		return false
	}
	if !strings.EqualFold(candidate.Hostname(), maxFileUploadHost) {
		return false
	}
	port := candidate.Port()
	return port == "" || port == "443"
}

func isAttachmentNotReady(status int, body []byte) bool {
	return status == http.StatusBadRequest && bytes.Contains(bytes.ToLower(body), []byte("attachment.not.ready"))
}

func waitForMaxAttachment(ctx context.Context) error {
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func extractMaxMessageID(body []byte) string {
	var response struct {
		Message struct {
			Body struct {
				MID string `json:"mid"`
			} `json:"body"`
		} `json:"message"`
	}
	if json.Unmarshal(body, &response) != nil {
		return ""
	}
	return response.Message.Body.MID
}

func (s *maxFulfillmentService) logFailure(requestID, source string, r *http.Request, message string) {
	logJSON(logRecord{Level: "error", Event: "max_fulfillment_failed", RequestID: requestID, Source: source, Method: r.Method, Path: r.URL.Path, Status: http.StatusBadGateway, RemoteIP: remoteIPSafe(r), Error: message})
}

func (s *maxFulfillmentService) respondInternalError(w http.ResponseWriter, requestID, source string, r *http.Request, err error) {
	s.logFailure(requestID, source, r, sanitizeErr(err))
	writeJSON(w, http.StatusInternalServerError, maxFulfillmentResponse{OK: false, RequestID: requestID, Error: "gateway_state_error"})
}

func remoteIPSafe(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil {
		return host
	}
	return r.RemoteAddr
}

func sha256Hex(value []byte) string {
	sum := sha256.Sum256(value)
	return hex.EncodeToString(sum[:])
}

func (g *gateway) authenticateWithSecret(r *http.Request, body, secret []byte, scope gatewaySignatureScope) (string, string, *authError) {
	headers := readGatewayAuthHeaders(r)
	if err := g.validateGatewayAuthHeaders(headers, body); err != nil {
		return headers.requestID, headers.source, err
	}
	canonical := scope.canonical(r.Method, r.URL.RequestURI(), headers.timestamp, headers.nonce, headers.bodyHash)
	if !signaturesEqual(canonical, secret, headers.signature) {
		return headers.requestID, headers.source, &authError{status: http.StatusUnauthorized, code: "signature_mismatch"}
	}
	if !g.rememberNonce(headers.nonce, time.Now().Add(g.cfg.NonceTTL)) {
		return headers.requestID, headers.source, &authError{status: http.StatusConflict, code: "replayed_nonce"}
	}
	return headers.requestID, headers.source, nil
}

type gatewayAuthHeaders struct {
	timestamp string
	nonce     string
	bodyHash  string
	signature string
	requestID string
	source    string
}

func readGatewayAuthHeaders(r *http.Request) gatewayAuthHeaders {
	requestID := strings.TrimSpace(r.Header.Get("X-Gateway-Request-ID"))
	if requestID == "" {
		requestID = newRequestID()
	}
	return gatewayAuthHeaders{timestamp: strings.TrimSpace(r.Header.Get("X-Gateway-Timestamp")), nonce: strings.TrimSpace(r.Header.Get("X-Gateway-Nonce")), bodyHash: strings.ToLower(strings.TrimSpace(r.Header.Get("X-Gateway-Body-SHA256"))), signature: strings.ToLower(strings.TrimSpace(r.Header.Get("X-Gateway-Signature"))), requestID: requestID, source: strings.TrimSpace(r.Header.Get("X-Gateway-Source"))}
}

func (g *gateway) validateGatewayAuthHeaders(headers gatewayAuthHeaders, body []byte) *authError {
	if headers.timestamp == "" || headers.nonce == "" || headers.bodyHash == "" || headers.signature == "" {
		return &authError{status: http.StatusUnauthorized, code: "missing_gateway_auth_headers"}
	}
	if !isGatewayTimestampAllowed(headers.timestamp, g.cfg.AllowedClockSkew) {
		return &authError{status: http.StatusUnauthorized, code: "timestamp_out_of_window"}
	}
	if len(headers.nonce) < 16 || len(headers.nonce) > 128 {
		return &authError{status: http.StatusUnauthorized, code: "invalid_nonce"}
	}
	if subtle.ConstantTimeCompare([]byte(sha256Hex(body)), []byte(headers.bodyHash)) != 1 {
		return &authError{status: http.StatusUnauthorized, code: "body_hash_mismatch"}
	}
	return nil
}

func isGatewayTimestampAllowed(raw string, allowedSkew time.Duration) bool {
	unix, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		return false
	}
	delta := time.Since(time.Unix(unix, 0))
	if delta < 0 {
		delta = -delta
	}
	return delta <= allowedSkew
}

func signaturesEqual(canonical string, secret []byte, actual string) bool {
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write([]byte(canonical))
	expected := hex.EncodeToString(mac.Sum(nil))
	return subtle.ConstantTimeCompare([]byte(expected), []byte(actual)) == 1
}

func (s gatewaySignatureScope) canonical(method, requestURI, timestamp, nonce, bodyHash string) string {
	base := strings.ToUpper(method) + "\n" + requestURI + "\n" + timestamp + "\n" + nonce + "\n" + bodyHash
	if s.purpose == "" {
		return base
	}
	if s.idempotencyKey == "" && s.filename == "" {
		return s.purpose + "\n" + base
	}
	return s.purpose + "\n" + base + "\n" + s.idempotencyKey + "\n" + s.filename
}
