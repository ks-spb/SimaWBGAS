package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func testGateway(t *testing.T, upstream *httptest.Server) *gateway {
	t.Helper()
	base, err := url.Parse(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config{
		ListenAddr:         "127.0.0.1:0",
		UpstreamBaseURL:    base,
		SimaAPIKey:         "test-sima-key",
		HMACSecret:         []byte("12345678901234567890123456789012"),
		AllowedClockSkew:   5 * time.Minute,
		UpstreamTimeout:    3 * time.Second,
		MaxConcurrent:      2,
		MinRequestInterval: 0,
		MaxBodyBytes:       1 << 20,
		NonceTTL:           10 * time.Minute,
		HealthSimaSID:      "10000715",
		BreakerThreshold:   3,
		BreakerWindow:      2 * time.Minute,
		BreakerCooldown:    2 * time.Minute,
	}
	return newGateway(cfg)
}

func signRequest(req *http.Request, body string, secret []byte, nonce string) {
	timestamp := time.Now().Unix()
	sum := sha256.Sum256([]byte(body))
	bodyHash := hex.EncodeToString(sum[:])
	canonical := req.Method + "\n" + req.URL.RequestURI() + "\n" + strconvFormatInt(timestamp) + "\n" + nonce + "\n" + bodyHash
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write([]byte(canonical))
	sig := hex.EncodeToString(mac.Sum(nil))
	req.Header.Set("X-Gateway-Timestamp", strconvFormatInt(timestamp))
	req.Header.Set("X-Gateway-Nonce", nonce)
	req.Header.Set("X-Gateway-Body-SHA256", bodyHash)
	req.Header.Set("X-Gateway-Signature", sig)
	req.Header.Set("X-Gateway-Request-ID", "test-request-id")
	req.Header.Set("X-Gateway-Source", "TEST")
}

func strconvFormatInt(v int64) string {
	return fmt.Sprintf("%d", v)
}

func TestProxyInjectsAPIKeyAndDoesNotRetry(t *testing.T) {
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if got := r.Header.Get("x-api-key"); got != "test-sima-key" {
			t.Errorf("missing injected key: %q", got)
		}
		if strings.HasPrefix(strings.ToLower(r.Header.Get("X-Gateway-Signature")), "") && r.Header.Get("X-Gateway-Signature") != "" {
			t.Errorf("gateway auth header leaked upstream")
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"upstream"}`))
	}))
	defer upstream.Close()

	gw := testGateway(t, upstream)
	body := `{"x":1}`
	req := httptest.NewRequest(http.MethodPost, "https://gateway.example/api/v3/order/", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	signRequest(req, body, gw.cfg.HMACSecret, "nonce-1234567890123456")
	rr := httptest.NewRecorder()
	gw.handleProxy(rr, req)

	if rr.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if calls.Load() != 1 {
		t.Fatalf("expected exactly one upstream call, got %d", calls.Load())
	}
}

func TestReplayNonceRejected(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()
	gw := testGateway(t, upstream)

	makeReq := func() *http.Request {
		req := httptest.NewRequest(http.MethodGet, "https://gateway.example/api/v3/user/", nil)
		signRequest(req, "", gw.cfg.HMACSecret, "same-nonce-1234567890")
		return req
	}

	first := httptest.NewRecorder()
	gw.handleProxy(first, makeReq())
	if first.Code != http.StatusOK {
		t.Fatalf("first status=%d body=%s", first.Code, first.Body.String())
	}
	second := httptest.NewRecorder()
	gw.handleProxy(second, makeReq())
	if second.Code != http.StatusConflict {
		t.Fatalf("second status=%d body=%s", second.Code, second.Body.String())
	}
}

func TestBinaryResponsePreserved(t *testing.T) {
	binary := []byte{0x50, 0x4b, 0x03, 0x04, 0x01, 0x02}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
		w.Header().Set("Content-Disposition", `attachment; filename="order.xlsx"`)
		_, _ = w.Write(binary)
	}))
	defer upstream.Close()
	gw := testGateway(t, upstream)

	req := httptest.NewRequest(http.MethodGet, "https://gateway.example/api/v3/order-file/123?type=0", nil)
	signRequest(req, "", gw.cfg.HMACSecret, "binary-nonce-123456789")
	rr := httptest.NewRecorder()
	gw.handleProxy(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	got, _ := io.ReadAll(rr.Result().Body)
	if string(got) != string(binary) {
		t.Fatalf("binary mismatch: %v", got)
	}
	if rr.Header().Get("Content-Disposition") == "" {
		t.Fatalf("content disposition missing")
	}
}

func TestPathAllowlist(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()
	gw := testGateway(t, upstream)

	req := httptest.NewRequest(http.MethodGet, "https://gateway.example/admin", nil)
	signRequest(req, "", gw.cfg.HMACSecret, "allowlist-nonce-123456")
	rr := httptest.NewRecorder()
	gw.handleProxy(rr, req)
	if rr.Code != http.StatusForbidden {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func TestCircuitBreakerOpensAfterTransientFailures(t *testing.T) {
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer upstream.Close()
	gw := testGateway(t, upstream)

	for i := 0; i < 3; i++ {
		req := httptest.NewRequest(http.MethodGet, "https://gateway.example/api/v3/item/?sid=1", nil)
		signRequest(req, "", gw.cfg.HMACSecret, fmt.Sprintf("breaker-nonce-%02d-123456", i))
		rr := httptest.NewRecorder()
		gw.handleProxy(rr, req)
		if rr.Code != http.StatusServiceUnavailable {
			t.Fatalf("attempt %d status=%d", i, rr.Code)
		}
	}

	req := httptest.NewRequest(http.MethodGet, "https://gateway.example/api/v3/item/?sid=1", nil)
	signRequest(req, "", gw.cfg.HMACSecret, "breaker-open-nonce-123456")
	rr := httptest.NewRecorder()
	gw.handleProxy(rr, req)
	if rr.Code != http.StatusServiceUnavailable || !strings.Contains(rr.Body.String(), "upstream_circuit_open") {
		t.Fatalf("expected open circuit, status=%d body=%s", rr.Code, rr.Body.String())
	}
	if calls.Load() != 3 {
		t.Fatalf("open circuit should not call upstream; calls=%d", calls.Load())
	}
}
