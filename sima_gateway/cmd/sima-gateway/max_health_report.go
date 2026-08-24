package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
)

const (
	maxHealthReportPath             = "/max/v1/health-report"
	maxHealthReportPurpose          = "MAX_HEALTH_REPORT_V1"
	defaultMaxHealthReportBodyBytes = 16 << 10
	defaultMaxHealthIdempotencyDir  = "/var/lib/sima-gateway/max-health-idempotency"
	maxHealthReportTextLimit        = 12 << 10
)

// maxHealthReportConfig contains only the dedicated MAX destination for WB_GAS health reports.
type maxHealthReportConfig struct {
	APIBaseURL     *url.URL
	BotToken       string
	ChatID         string
	HMACSecret     []byte
	HTTPClient     *http.Client
	MaxBodyBytes   int64
	IdempotencyDir string
}

// maxHealthReportService delivers signed text reports without exposing MAX credentials to Apps Script.
type maxHealthReportService struct {
	cfg   maxHealthReportConfig
	store *maxIdempotencyStore
}

type maxHealthReportRequest struct {
	Text string `json:"text"`
}

type maxHealthReportResponse struct {
	OK                bool   `json:"ok"`
	Sent              bool   `json:"sent"`
	Deduplicated      bool   `json:"deduplicated,omitempty"`
	RequestID         string `json:"request_id"`
	MessageID         string `json:"message_id,omitempty"`
	MessageHTTPStatus int    `json:"message_http_status,omitempty"`
	Error             string `json:"error,omitempty"`
}

func loadMaxHealthReportConfig(masterSecret []byte) (*maxHealthReportConfig, error) {
	if strings.ToLower(getenv("MAX_HEALTH_REPORT_ENABLED", "false")) != "true" {
		return nil, nil
	}
	botToken := strings.TrimSpace(os.Getenv("MAX_BOT_TOKEN"))
	chatID := strings.TrimSpace(os.Getenv("MAX_HEALTH_CHAT_ID"))
	if botToken == "" || chatID == "" {
		return nil, fmt.Errorf("MAX_BOT_TOKEN and MAX_HEALTH_CHAT_ID are required when MAX_HEALTH_REPORT_ENABLED=true")
	}
	baseURL, err := parseMaxAPIBaseURL(getenv("MAX_API_BASE_URL", defaultMaxAPIBaseURL))
	if err != nil {
		return nil, err
	}
	client, err := newMaxHTTPClient(getenv("MAX_CA_CERT_FILE", ""), maxDuration("MAX_HEALTH_REPORT_TIMEOUT_SECONDS", defaultMaxFulfillmentTimeout))
	if err != nil {
		return nil, err
	}
	maxBytes := int64(getenvInt("MAX_HEALTH_REPORT_MAX_BODY_BYTES", defaultMaxHealthReportBodyBytes))
	if maxBytes < 1024 || maxBytes > 64<<10 {
		return nil, fmt.Errorf("MAX_HEALTH_REPORT_MAX_BODY_BYTES must be 1024..65536")
	}
	return &maxHealthReportConfig{
		APIBaseURL: baseURL, BotToken: botToken, ChatID: chatID,
		HMACSecret: deriveMaxPurposeSecret(masterSecret, maxHealthReportPurpose),
		HTTPClient: client, MaxBodyBytes: maxBytes,
		IdempotencyDir: getenv("MAX_HEALTH_IDEMPOTENCY_DIR", defaultMaxHealthIdempotencyDir),
	}, nil
}

func newMaxHealthReportService(cfg maxHealthReportConfig) *maxHealthReportService {
	return &maxHealthReportService{cfg: cfg, store: newMaxIdempotencyStore(cfg.IdempotencyDir)}
}

func (g *gateway) handleMaxHealthReport(w http.ResponseWriter, r *http.Request) {
	if g.maxHealthReport == nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "max_health_report_disabled"})
		return
	}
	g.maxHealthReport.handle(w, r, g)
}

func (s *maxHealthReportService) handle(w http.ResponseWriter, r *http.Request, g *gateway) {
	requestID, source, body, key, report, authErr := s.authenticateRequest(w, r, g)
	if authErr != nil {
		s.logFailure(requestID, source, r, authErr.code)
		writeJSON(w, authErr.status, maxHealthReportResponse{OK: false, RequestID: requestID, Error: authErr.code})
		return
	}
	bodyHash := sha256Hex(body)
	decision, record, err := s.store.begin(key, bodyHash)
	if err != nil {
		s.respondInternalError(w, requestID, source, r, err)
		return
	}
	if s.respondStoredDecision(w, requestID, decision, record) {
		return
	}
	s.deliverAndRespond(w, r, requestID, source, key, bodyHash, report.Text)
}

func (s *maxHealthReportService) authenticateRequest(w http.ResponseWriter, r *http.Request, g *gateway) (string, string, []byte, string, maxHealthReportRequest, *authError) {
	requestID := strings.TrimSpace(r.Header.Get("X-Gateway-Request-ID"))
	if requestID == "" {
		requestID = newRequestID()
	}
	source := strings.TrimSpace(r.Header.Get("X-Gateway-Source"))
	if r.Method != http.MethodPost {
		return requestID, source, nil, "", maxHealthReportRequest{}, &authError{status: http.StatusMethodNotAllowed, code: "method_not_allowed"}
	}
	body, report, err := readMaxHealthReportBody(w, r, s.cfg.MaxBodyBytes)
	if err != nil {
		return requestID, source, nil, "", maxHealthReportRequest{}, &authError{status: http.StatusBadRequest, code: "invalid_health_report_body"}
	}
	key := strings.TrimSpace(r.Header.Get("X-Max-Idempotency-Key"))
	if !isSafeIdempotencyKey(key) {
		return requestID, source, nil, "", maxHealthReportRequest{}, &authError{status: http.StatusBadRequest, code: "invalid_max_metadata"}
	}
	authRequestID, authSource, authErr := g.authenticateWithSecret(r, body, s.cfg.HMACSecret, gatewaySignatureScope{purpose: maxHealthReportPurpose})
	if authRequestID != "" {
		requestID = authRequestID
	}
	if authSource != "" {
		source = authSource
	}
	return requestID, source, body, key, report, authErr
}

func readMaxHealthReportBody(w http.ResponseWriter, r *http.Request, maxBytes int64) ([]byte, maxHealthReportRequest, error) {
	if !strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "application/json") {
		return nil, maxHealthReportRequest{}, fmt.Errorf("unexpected content type")
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBytes))
	if err != nil {
		return nil, maxHealthReportRequest{}, err
	}
	var report maxHealthReportRequest
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&report); err != nil || strings.TrimSpace(report.Text) == "" || len(report.Text) > maxHealthReportTextLimit {
		return nil, maxHealthReportRequest{}, fmt.Errorf("invalid report text")
	}
	return body, report, nil
}

func (s *maxHealthReportService) respondStoredDecision(w http.ResponseWriter, requestID string, decision maxIdempotencyDecision, record maxDeliveryRecord) bool {
	switch decision {
	case maxIdempotencyCompleted:
		writeJSON(w, http.StatusOK, maxHealthReportResponse{OK: true, Sent: true, Deduplicated: true, RequestID: requestID, MessageID: record.MessageID, MessageHTTPStatus: record.MessageStatus})
		return true
	case maxIdempotencyConflict:
		writeJSON(w, http.StatusConflict, maxHealthReportResponse{OK: false, RequestID: requestID, Error: "idempotency_key_payload_conflict"})
		return true
	case maxIdempotencyUncertain:
		writeJSON(w, http.StatusConflict, maxHealthReportResponse{OK: false, RequestID: requestID, Error: "delivery_state_uncertain"})
		return true
	default:
		return false
	}
}

func (s *maxHealthReportService) deliverAndRespond(w http.ResponseWriter, r *http.Request, requestID, source, key, bodyHash, text string) {
	result, knownFailure, err := s.sendText(r.Context(), text)
	if err != nil {
		if knownFailure {
			_ = s.store.clearPending(key, bodyHash)
		}
		s.logFailure(requestID, source, r, sanitizeErr(err))
		status := http.StatusConflict
		if knownFailure {
			status = http.StatusBadGateway
		}
		writeJSON(w, status, maxHealthReportResponse{OK: false, RequestID: requestID, MessageHTTPStatus: result.HTTPStatus, Error: maxDeliveryErrorCode(knownFailure)})
		return
	}
	record := maxDeliveryRecord{FileSHA256: bodyHash, MessageID: result.MessageID, MessageStatus: result.HTTPStatus}
	if err := s.store.complete(key, record); err != nil {
		s.respondInternalError(w, requestID, source, r, err)
		return
	}
	logJSON(logRecord{Level: "info", Event: "max_health_report_sent", RequestID: requestID, Source: source, Method: r.Method, Path: r.URL.Path, Status: http.StatusOK, RemoteIP: remoteIPSafe(r)})
	writeJSON(w, http.StatusOK, maxHealthReportResponse{OK: true, Sent: true, RequestID: requestID, MessageID: result.MessageID, MessageHTTPStatus: result.HTTPStatus})
}

func (s *maxHealthReportService) sendText(ctx context.Context, text string) (maxMessageResult, bool, error) {
	payload, err := json.Marshal(maxHealthReportRequest{Text: text})
	if err != nil {
		return maxMessageResult{}, true, err
	}
	status, body, err := doMaxRequest(ctx, s.cfg.HTTPClient, s.cfg.BotToken, http.MethodPost, buildMaxMessageURL(buildMaxAPIURL(s.cfg.APIBaseURL, "/messages"), s.cfg.ChatID), bytes.NewReader(payload), "application/json", true)
	result := maxMessageResult{HTTPStatus: status, Attempts: 1, MessageID: extractMaxMessageID(body)}
	if err != nil {
		return result, false, err
	}
	if status >= 200 && status < 300 {
		return result, true, nil
	}
	return result, status >= 400 && status < 500, fmt.Errorf("MAX health report failed with HTTP %d", status)
}

func (s *maxHealthReportService) logFailure(requestID, source string, r *http.Request, message string) {
	logJSON(logRecord{Level: "error", Event: "max_health_report_failed", RequestID: requestID, Source: source, Method: r.Method, Path: r.URL.Path, Status: http.StatusBadGateway, RemoteIP: remoteIPSafe(r), Error: message})
}

func (s *maxHealthReportService) respondInternalError(w http.ResponseWriter, requestID, source string, r *http.Request, err error) {
	s.logFailure(requestID, source, r, sanitizeErr(err))
	writeJSON(w, http.StatusInternalServerError, maxHealthReportResponse{OK: false, RequestID: requestID, Error: "gateway_state_error"})
}
