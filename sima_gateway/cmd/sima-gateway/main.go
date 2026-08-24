package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	defaultListenAddr         = "127.0.0.1:8080"
	defaultUpstreamBaseURL    = "https://www.sima-land.ru"
	defaultClockSkewSeconds   = 300
	defaultUpstreamTimeoutSec = 40
	defaultMaxConcurrent      = 2
	defaultMinIntervalMS      = 500
	defaultMaxBodyBytes       = 10 << 20 // 10 MiB
	defaultNonceTTLSeconds    = 600
	defaultBreakerThreshold   = 3
	defaultBreakerWindowSec   = 120
	defaultBreakerCooldownSec = 120
)

type config struct {
	ListenAddr         string
	UpstreamBaseURL    *url.URL
	SimaAPIKey         string
	HMACSecret         []byte
	AllowedClockSkew   time.Duration
	UpstreamTimeout    time.Duration
	MaxConcurrent      int
	MinRequestInterval time.Duration
	MaxBodyBytes       int64
	NonceTTL           time.Duration
	HealthSimaSID      string
	TrustProxyHeaders  bool
	BreakerThreshold   int
	BreakerWindow      time.Duration
	BreakerCooldown    time.Duration
	MaxFulfillment     *maxFulfillmentConfig
	MaxHealthReport    *maxHealthReportConfig
}

type gateway struct {
	cfg                config
	client             *http.Client
	sem                chan struct{}
	rateMu             sync.Mutex
	nextStart          time.Time
	nonceMu            sync.Mutex
	nonces             map[string]time.Time
	breakerMu          sync.Mutex
	breakerFailures    int
	breakerWindowStart time.Time
	breakerOpenUntil   time.Time
	maxFulfillment     *maxFulfillmentService
	maxHealthReport    *maxHealthReportService
}

type logRecord struct {
	Time       string `json:"time"`
	Level      string `json:"level"`
	Event      string `json:"event"`
	RequestID  string `json:"request_id,omitempty"`
	Source     string `json:"source,omitempty"`
	Method     string `json:"method,omitempty"`
	Path       string `json:"path,omitempty"`
	Status     int    `json:"status,omitempty"`
	DurationMS int64  `json:"duration_ms,omitempty"`
	RemoteIP   string `json:"remote_ip,omitempty"`
	Error      string `json:"error,omitempty"`
}

func main() {
	cfg, err := loadConfig()
	if err != nil {
		log.Fatalf("configuration error: %v", err)
	}

	gw := newGateway(cfg)
	mux := http.NewServeMux()
	mux.HandleFunc("/health/live", gw.handleLive)
	mux.HandleFunc("/health/ready", gw.handleReady)
	mux.HandleFunc("/health/sima", gw.handleSimaHealth)
	mux.HandleFunc("/max/v1/fulfillment", gw.handleMaxFulfillment)
	mux.HandleFunc("/max/v1/health-report", gw.handleMaxHealthReport)
	mux.HandleFunc("/", gw.handleProxy)

	srv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           securityHeaders(mux),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       65 * time.Second,
		WriteTimeout:      65 * time.Second,
		IdleTimeout:       90 * time.Second,
		MaxHeaderBytes:    32 << 10,
	}

	go gw.cleanupNoncesLoop()

	go func() {
		logJSON(logRecord{Level: "info", Event: "gateway_started", Path: cfg.ListenAddr})
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("server error: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	logJSON(logRecord{Level: "info", Event: "gateway_stopped"})
}

func loadConfig() (config, error) {
	baseRaw := strings.TrimSpace(getenv("UPSTREAM_BASE_URL", defaultUpstreamBaseURL))
	baseURL, err := url.Parse(baseRaw)
	if err != nil || baseURL.Scheme != "https" || baseURL.Host == "" {
		return config{}, fmt.Errorf("invalid UPSTREAM_BASE_URL")
	}
	if baseURL.Hostname() != "www.sima-land.ru" && strings.ToLower(getenv("ALLOW_NON_SIMA_UPSTREAM_FOR_TESTS", "false")) != "true" {
		return config{}, fmt.Errorf("UPSTREAM_BASE_URL must point to www.sima-land.ru")
	}

	apiKey := strings.TrimSpace(os.Getenv("SIMA_API_KEY"))
	if apiKey == "" {
		return config{}, fmt.Errorf("SIMA_API_KEY is required")
	}
	secret := strings.TrimSpace(os.Getenv("GATEWAY_HMAC_SECRET"))
	if len(secret) < 32 {
		return config{}, fmt.Errorf("GATEWAY_HMAC_SECRET must be at least 32 characters")
	}

	maxConcurrent := getenvInt("MAX_CONCURRENT_UPSTREAM", defaultMaxConcurrent)
	if maxConcurrent < 1 || maxConcurrent > 20 {
		return config{}, fmt.Errorf("MAX_CONCURRENT_UPSTREAM must be 1..20")
	}

	cfg := config{
		ListenAddr:         getenv("LISTEN_ADDR", defaultListenAddr),
		UpstreamBaseURL:    baseURL,
		SimaAPIKey:         apiKey,
		HMACSecret:         []byte(secret),
		AllowedClockSkew:   time.Duration(getenvInt("ALLOWED_CLOCK_SKEW_SECONDS", defaultClockSkewSeconds)) * time.Second,
		UpstreamTimeout:    time.Duration(getenvInt("UPSTREAM_TIMEOUT_SECONDS", defaultUpstreamTimeoutSec)) * time.Second,
		MaxConcurrent:      maxConcurrent,
		MinRequestInterval: time.Duration(getenvInt("MIN_REQUEST_INTERVAL_MS", defaultMinIntervalMS)) * time.Millisecond,
		MaxBodyBytes:       int64(getenvInt("MAX_BODY_BYTES", defaultMaxBodyBytes)),
		NonceTTL:           time.Duration(getenvInt("NONCE_TTL_SECONDS", defaultNonceTTLSeconds)) * time.Second,
		HealthSimaSID:      strings.TrimSpace(getenv("HEALTH_SIMA_SID", "10000715")),
		TrustProxyHeaders:  strings.ToLower(getenv("TRUST_PROXY_HEADERS", "true")) == "true",
		BreakerThreshold:   getenvInt("BREAKER_FAILURE_THRESHOLD", defaultBreakerThreshold),
		BreakerWindow:      time.Duration(getenvInt("BREAKER_WINDOW_SECONDS", defaultBreakerWindowSec)) * time.Second,
		BreakerCooldown:    time.Duration(getenvInt("BREAKER_COOLDOWN_SECONDS", defaultBreakerCooldownSec)) * time.Second,
	}
	if cfg.AllowedClockSkew < 30*time.Second || cfg.AllowedClockSkew > 30*time.Minute {
		return config{}, fmt.Errorf("ALLOWED_CLOCK_SKEW_SECONDS must be 30..1800")
	}
	if cfg.UpstreamTimeout < 5*time.Second || cfg.UpstreamTimeout > 120*time.Second {
		return config{}, fmt.Errorf("UPSTREAM_TIMEOUT_SECONDS must be 5..120")
	}
	if cfg.MinRequestInterval < 0 || cfg.MinRequestInterval > 5*time.Second {
		return config{}, fmt.Errorf("MIN_REQUEST_INTERVAL_MS must be 0..5000")
	}
	if cfg.MaxBodyBytes < 1024 || cfg.MaxBodyBytes > 50<<20 {
		return config{}, fmt.Errorf("MAX_BODY_BYTES must be 1024..52428800")
	}
	if cfg.BreakerThreshold < 2 || cfg.BreakerThreshold > 20 {
		return config{}, fmt.Errorf("BREAKER_FAILURE_THRESHOLD must be 2..20")
	}
	if cfg.BreakerWindow < 30*time.Second || cfg.BreakerWindow > 30*time.Minute {
		return config{}, fmt.Errorf("BREAKER_WINDOW_SECONDS must be 30..1800")
	}
	if cfg.BreakerCooldown < 30*time.Second || cfg.BreakerCooldown > 30*time.Minute {
		return config{}, fmt.Errorf("BREAKER_COOLDOWN_SECONDS must be 30..1800")
	}
	maxFulfillment, err := loadMaxFulfillmentConfig([]byte(secret))
	if err != nil {
		return config{}, err
	}
	cfg.MaxFulfillment = maxFulfillment
	maxHealthReport, err := loadMaxHealthReportConfig([]byte(secret))
	if err != nil {
		return config{}, err
	}
	cfg.MaxHealthReport = maxHealthReport
	return cfg, nil
}

func newGateway(cfg config) *gateway {
	transport := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          50,
		MaxIdleConnsPerHost:   20,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: cfg.UpstreamTimeout,
		ExpectContinueTimeout: 1 * time.Second,
	}
	client := &http.Client{
		Transport: transport,
		Timeout:   cfg.UpstreamTimeout + 10*time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("too many redirects")
			}
			if req.URL.Scheme != "https" {
				return errors.New("redirect to non-HTTPS URL blocked")
			}
			// Gateway authentication must never leave the gateway. Keep the Sima API key
			// only for redirects that remain on the configured Sima hostname; strip it
			// before following an external signed-storage URL.
			stripGatewayHeaders(req.Header)
			if !strings.EqualFold(req.URL.Hostname(), cfg.UpstreamBaseURL.Hostname()) {
				req.Header.Del("x-api-key")
			}
			return nil
		},
	}
	gw := &gateway{
		cfg:    cfg,
		client: client,
		sem:    make(chan struct{}, cfg.MaxConcurrent),
		nonces: make(map[string]time.Time),
	}
	if cfg.MaxFulfillment != nil {
		gw.maxFulfillment = newMaxFulfillmentService(*cfg.MaxFulfillment)
	}
	if cfg.MaxHealthReport != nil {
		gw.maxHealthReport = newMaxHealthReportService(*cfg.MaxHealthReport)
	}
	return gw
}

func (g *gateway) handleLive(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method_not_allowed"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "service": "sima-gateway"})
}

func (g *gateway) handleReady(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method_not_allowed"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                true,
		"upstream":          "www.sima-land.ru",
		"max_fulfillment":   g.maxFulfillment != nil,
		"max_health_report": g.maxHealthReport != nil,
		"max_concurrent":    g.cfg.MaxConcurrent,
		"min_interval_ms":   g.cfg.MinRequestInterval.Milliseconds(),
		"breaker_threshold": g.cfg.BreakerThreshold,
	})
}

func (g *gateway) handleSimaHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method_not_allowed"})
		return
	}
	body := []byte{}
	requestID, source, authErr := g.authenticate(r, body)
	if authErr != nil {
		writeJSON(w, authErr.status, map[string]any{"ok": false, "error": authErr.code})
		return
	}

	target := *g.cfg.UpstreamBaseURL
	target.Path = "/api/v3/item/"
	q := target.Query()
	q.Set("sid", g.cfg.HealthSimaSID)
	q.Set("fields", "sid")
	q.Set("per-page", "1")
	target.RawQuery = q.Encode()

	started := time.Now()
	status, err := g.performHealthRequest(r.Context(), target.String())
	duration := time.Since(started)
	g.recordUpstreamResult(status, err)
	if err != nil {
		logJSON(logRecord{Time: time.Now().UTC().Format(time.RFC3339Nano), Level: "error", Event: "sima_health_failed", RequestID: requestID, Source: source, Method: r.Method, Path: r.URL.Path, DurationMS: duration.Milliseconds(), RemoteIP: g.remoteIP(r), Error: sanitizeErr(err)})
		writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "upstream_status": status, "latency_ms": duration.Milliseconds(), "request_id": requestID})
		return
	}
	ok := status >= 200 && status < 300
	code := http.StatusOK
	if !ok {
		code = http.StatusBadGateway
	}
	logJSON(logRecord{Time: time.Now().UTC().Format(time.RFC3339Nano), Level: "info", Event: "sima_health_checked", RequestID: requestID, Source: source, Method: r.Method, Path: r.URL.Path, Status: status, DurationMS: duration.Milliseconds(), RemoteIP: g.remoteIP(r)})
	writeJSON(w, code, map[string]any{"ok": ok, "upstream_status": status, "latency_ms": duration.Milliseconds(), "request_id": requestID})
}

func (g *gateway) performHealthRequest(ctx context.Context, target string) (int, error) {
	if err := g.acquire(ctx); err != nil {
		return 0, err
	}
	defer g.release()
	if err := g.waitRate(ctx); err != nil {
		return 0, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("x-api-key", g.cfg.SimaAPIKey)
	req.Header.Set("User-Agent", "SimaGateway/1.0")
	resp, err := g.client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	return resp.StatusCode, nil
}

func (g *gateway) handleProxy(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	requestID := newRequestID()
	source := strings.TrimSpace(r.Header.Get("X-Gateway-Source"))

	if !isAllowedMethod(r.Method) {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method_not_allowed", "request_id": requestID})
		return
	}
	if !isAllowedPath(r.URL.Path, r.Method) {
		writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "path_not_allowed", "request_id": requestID})
		return
	}

	limited := http.MaxBytesReader(w, r.Body, g.cfg.MaxBodyBytes)
	body, err := io.ReadAll(limited)
	if err != nil {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"ok": false, "error": "body_too_large_or_unreadable", "request_id": requestID})
		return
	}

	authRequestID, authSource, authErr := g.authenticate(r, body)
	if authRequestID != "" {
		requestID = authRequestID
	}
	if authSource != "" {
		source = authSource
	}
	if authErr != nil {
		logJSON(logRecord{Time: time.Now().UTC().Format(time.RFC3339Nano), Level: "warn", Event: "gateway_auth_rejected", RequestID: requestID, Source: source, Method: r.Method, Path: r.URL.Path, DurationMS: time.Since(started).Milliseconds(), RemoteIP: g.remoteIP(r), Error: authErr.code})
		writeJSON(w, authErr.status, map[string]any{"ok": false, "error": authErr.code, "request_id": requestID})
		return
	}

	if allowed, retryAfter := g.breakerAllows(); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(int(retryAfter.Seconds())+1))
		w.Header().Set("X-Gateway-Request-ID", requestID)
		logJSON(logRecord{Time: time.Now().UTC().Format(time.RFC3339Nano), Level: "warn", Event: "upstream_circuit_open", RequestID: requestID, Source: source, Method: r.Method, Path: r.URL.Path, Status: http.StatusServiceUnavailable, DurationMS: time.Since(started).Milliseconds(), RemoteIP: g.remoteIP(r)})
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "upstream_circuit_open", "retry_after_seconds": int(retryAfter.Seconds()) + 1, "request_id": requestID})
		return
	}

	target := *g.cfg.UpstreamBaseURL
	target.Path = r.URL.Path
	target.RawPath = r.URL.RawPath
	target.RawQuery = r.URL.RawQuery

	if err := g.acquire(r.Context()); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "gateway_busy", "request_id": requestID})
		return
	}
	defer g.release()
	if err := g.waitRate(r.Context()); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "gateway_rate_wait_cancelled", "request_id": requestID})
		return
	}
	// A different in-flight request may have opened the circuit while this request
	// waited for concurrency/rate limits. Re-check before touching Sima.
	if allowed, retryAfter := g.breakerAllows(); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(int(retryAfter.Seconds())+1))
		w.Header().Set("X-Gateway-Request-ID", requestID)
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "upstream_circuit_open", "retry_after_seconds": int(retryAfter.Seconds()) + 1, "request_id": requestID})
		return
	}

	upstreamReq, err := http.NewRequestWithContext(r.Context(), r.Method, target.String(), bytes.NewReader(body))
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "upstream_request_build_failed", "request_id": requestID})
		return
	}
	copyAllowedRequestHeaders(upstreamReq.Header, r.Header)
	upstreamReq.Header.Set("x-api-key", g.cfg.SimaAPIKey)
	upstreamReq.Header.Set("User-Agent", "SimaGateway/1.0")
	upstreamReq.Header.Set("X-Gateway-Request-ID", requestID)

	resp, err := g.client.Do(upstreamReq)
	if err != nil {
		g.recordUpstreamResult(0, err)
		status := http.StatusBadGateway
		if errors.Is(err, context.DeadlineExceeded) || strings.Contains(strings.ToLower(err.Error()), "timeout") {
			status = http.StatusGatewayTimeout
		}
		duration := time.Since(started)
		logJSON(logRecord{Time: time.Now().UTC().Format(time.RFC3339Nano), Level: "error", Event: "upstream_request_failed", RequestID: requestID, Source: source, Method: r.Method, Path: r.URL.Path, Status: status, DurationMS: duration.Milliseconds(), RemoteIP: g.remoteIP(r), Error: sanitizeErr(err)})
		w.Header().Set("X-Gateway-Request-ID", requestID)
		writeJSON(w, status, map[string]any{"ok": false, "error": "upstream_request_failed", "request_id": requestID})
		return
	}
	defer resp.Body.Close()
	g.recordUpstreamResult(resp.StatusCode, nil)

	copyAllowedResponseHeaders(w.Header(), resp.Header)
	w.Header().Set("X-Gateway-Request-ID", requestID)
	w.Header().Set("X-Gateway-Upstream-Status", strconv.Itoa(resp.StatusCode))
	w.WriteHeader(resp.StatusCode)
	_, copyErr := io.Copy(w, resp.Body)

	duration := time.Since(started)
	level := "info"
	if resp.StatusCode >= 500 || copyErr != nil {
		level = "error"
	} else if resp.StatusCode >= 400 {
		level = "warn"
	}
	rec := logRecord{Time: time.Now().UTC().Format(time.RFC3339Nano), Level: level, Event: "upstream_request_completed", RequestID: requestID, Source: source, Method: r.Method, Path: r.URL.Path, Status: resp.StatusCode, DurationMS: duration.Milliseconds(), RemoteIP: g.remoteIP(r)}
	if copyErr != nil {
		rec.Error = sanitizeErr(copyErr)
	}
	logJSON(rec)
}

func (g *gateway) breakerAllows() (bool, time.Duration) {
	g.breakerMu.Lock()
	defer g.breakerMu.Unlock()
	now := time.Now()
	if g.breakerOpenUntil.After(now) {
		return false, g.breakerOpenUntil.Sub(now)
	}
	if !g.breakerOpenUntil.IsZero() {
		// Cooldown ended. Allow a probe and start a fresh failure window.
		g.breakerOpenUntil = time.Time{}
		g.breakerFailures = 0
		g.breakerWindowStart = now
	}
	return true, 0
}

func (g *gateway) recordUpstreamResult(status int, err error) {
	transient := err != nil || isTransientUpstreamStatus(status)
	g.breakerMu.Lock()
	defer g.breakerMu.Unlock()
	now := time.Now()
	if !transient {
		g.breakerFailures = 0
		g.breakerWindowStart = time.Time{}
		g.breakerOpenUntil = time.Time{}
		return
	}
	if g.breakerWindowStart.IsZero() || now.Sub(g.breakerWindowStart) > g.cfg.BreakerWindow {
		g.breakerWindowStart = now
		g.breakerFailures = 0
	}
	g.breakerFailures++
	if g.breakerFailures >= g.cfg.BreakerThreshold {
		g.breakerOpenUntil = now.Add(g.cfg.BreakerCooldown)
		logJSON(logRecord{Time: now.UTC().Format(time.RFC3339Nano), Level: "warn", Event: "upstream_circuit_opened", Status: status, Error: sanitizeErr(err)})
	}
}

func isTransientUpstreamStatus(status int) bool {
	switch status {
	case http.StatusRequestTimeout, http.StatusTooEarly, http.StatusTooManyRequests,
		http.StatusInternalServerError, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return true
	default:
		return false
	}
}

type authError struct {
	status int
	code   string
}

func (g *gateway) authenticate(r *http.Request, body []byte) (string, string, *authError) {
	return g.authenticateWithSecret(r, body, g.cfg.HMACSecret, gatewaySignatureScope{})
}

func (g *gateway) rememberNonce(nonce string, expires time.Time) bool {
	g.nonceMu.Lock()
	defer g.nonceMu.Unlock()
	now := time.Now()
	if existing, ok := g.nonces[nonce]; ok && existing.After(now) {
		return false
	}
	if len(g.nonces) > 20000 {
		for k, v := range g.nonces {
			if v.Before(now) {
				delete(g.nonces, k)
			}
		}
		if len(g.nonces) > 20000 {
			return false
		}
	}
	g.nonces[nonce] = expires
	return true
}

func (g *gateway) cleanupNoncesLoop() {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for now := range ticker.C {
		g.nonceMu.Lock()
		for k, v := range g.nonces {
			if v.Before(now) {
				delete(g.nonces, k)
			}
		}
		g.nonceMu.Unlock()
	}
}

func (g *gateway) acquire(ctx context.Context) error {
	select {
	case g.sem <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (g *gateway) release() {
	<-g.sem
}

func (g *gateway) waitRate(ctx context.Context) error {
	if g.cfg.MinRequestInterval <= 0 {
		return nil
	}
	g.rateMu.Lock()
	now := time.Now()
	wait := time.Duration(0)
	if now.Before(g.nextStart) {
		wait = g.nextStart.Sub(now)
	}
	startAt := now.Add(wait)
	g.nextStart = startAt.Add(g.cfg.MinRequestInterval)
	g.rateMu.Unlock()

	if wait <= 0 {
		return nil
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func isAllowedMethod(method string) bool {
	switch strings.ToUpper(method) {
	case http.MethodGet, http.MethodPost, http.MethodPut:
		return true
	default:
		return false
	}
}

func isAllowedPath(path, method string) bool {
	if strings.HasPrefix(path, "/api/v3/") {
		return true
	}
	if path == "/shuttle-api/delivery/v1/delivery" && strings.EqualFold(method, http.MethodPost) {
		return true
	}
	return false
}

func copyAllowedRequestHeaders(dst, src http.Header) {
	for _, key := range []string{"Accept", "Content-Type", "Accept-Language"} {
		if value := src.Get(key); value != "" {
			dst.Set(key, value)
		}
	}
}

func copyAllowedResponseHeaders(dst, src http.Header) {
	for key, values := range src {
		lower := strings.ToLower(key)
		switch lower {
		case "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "set-cookie":
			continue
		}
		for _, value := range values {
			dst.Add(key, value)
		}
	}
}

func stripGatewayHeaders(h http.Header) {
	for key := range h {
		if strings.HasPrefix(strings.ToLower(key), "x-gateway-") {
			h.Del(key)
		}
	}
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func newRequestID() string {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err == nil {
		return hex.EncodeToString(buf)
	}
	// Extremely unlikely fallback used only for log correlation, not authentication.
	raw := fmt.Sprintf("%d-%d", time.Now().UnixNano(), os.Getpid())
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:12])
}

func (g *gateway) remoteIP(r *http.Request) string {
	if g.cfg.TrustProxyHeaders {
		if xff := strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-For"), ",")[0]); xff != "" {
			return xff
		}
		if xr := strings.TrimSpace(r.Header.Get("X-Real-IP")); xr != "" {
			return xr
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil {
		return host
	}
	return r.RemoteAddr
}

func sanitizeErr(err error) string {
	if err == nil {
		return ""
	}
	s := err.Error()
	if len(s) > 500 {
		s = s[:500]
	}
	return s
}

func logJSON(rec logRecord) {
	if rec.Time == "" {
		rec.Time = time.Now().UTC().Format(time.RFC3339Nano)
	}
	b, _ := json.Marshal(rec)
	log.Print(string(b))
}

func getenv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func getenvInt(key string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	v, err := strconv.Atoi(raw)
	if err != nil {
		return fallback
	}
	return v
}
