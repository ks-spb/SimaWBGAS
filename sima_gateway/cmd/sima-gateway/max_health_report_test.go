package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
)

func TestMaxHealthReportCanonicalHasNoEmptyMetadataLines(t *testing.T) {
	canonical := gatewaySignatureScope{purpose: maxHealthReportPurpose}.canonical("POST", maxHealthReportPath, "1700000000", "nonce-1234567890", strings.Repeat("a", 64))
	want := "MAX_HEALTH_REPORT_V1\nPOST\n/max/v1/health-report\n1700000000\nnonce-1234567890\n" + strings.Repeat("a", 64)
	if canonical != want {
		t.Fatalf("canonical=%q, want %q", canonical, want)
	}
}

func TestMaxHealthReportSendsToDedicatedChatAndDeduplicates(t *testing.T) {
	var messageCalls atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/messages" {
			t.Fatalf("unexpected MAX path %s", r.URL.Path)
		}
		assertMaxHealthMessageRequest(t, r)
		messageCalls.Add(1)
		writeJSON(w, http.StatusOK, map[string]any{"message": map[string]any{"body": map[string]string{"mid": "health-message-1"}}})
	}))
	defer server.Close()

	gw := testMaxHealthReportGateway(t, server, t.TempDir())
	first := sendSignedMaxHealthReport(t, gw, `{"text":"WB_GAS: всё работает"}`, "health-daily-2026-07-28", "health-nonce-first-12345")
	if first.Code != http.StatusOK || !strings.Contains(first.Body.String(), `"sent":true`) {
		t.Fatalf("first response: %d %s", first.Code, first.Body.String())
	}
	second := sendSignedMaxHealthReport(t, gw, `{"text":"WB_GAS: всё работает"}`, "health-daily-2026-07-28", "health-nonce-second-1234")
	if second.Code != http.StatusOK || !strings.Contains(second.Body.String(), `"deduplicated":true`) {
		t.Fatalf("second response: %d %s", second.Code, second.Body.String())
	}
	if messageCalls.Load() != 1 {
		t.Fatalf("message calls=%d, want 1", messageCalls.Load())
	}
}

func TestMaxHealthReportRejectsInvalidSignature(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()

	gw := testMaxHealthReportGateway(t, server, t.TempDir())
	req := httptest.NewRequest(http.MethodPost, "https://gateway.example/max/v1/health-report", strings.NewReader(`{"text":"Проверка"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Max-Idempotency-Key", "health-invalid-signature-1")
	req.Header.Set("X-Gateway-Timestamp", "1700000000")
	req.Header.Set("X-Gateway-Nonce", "health-invalid-nonce-123")
	req.Header.Set("X-Gateway-Body-SHA256", "invalid")
	req.Header.Set("X-Gateway-Signature", "invalid")
	rr := httptest.NewRecorder()
	gw.handleMaxHealthReport(rr, req)
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func testMaxHealthReportGateway(t *testing.T, server *httptest.Server, directory string) *gateway {
	t.Helper()
	base, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	gw := testGateway(t, server)
	cfg := maxHealthReportConfig{
		APIBaseURL: base, BotToken: "max-bot-token", ChatID: "-9911",
		HMACSecret: deriveMaxPurposeSecret(gw.cfg.HMACSecret, maxHealthReportPurpose),
		HTTPClient: server.Client(), MaxBodyBytes: 16 << 10, IdempotencyDir: directory,
	}
	gw.maxHealthReport = newMaxHealthReportService(cfg)
	return gw
}

func sendSignedMaxHealthReport(t *testing.T, gw *gateway, text, key, nonce string) *httptest.ResponseRecorder {
	t.Helper()
	body := []byte(text)
	req := httptest.NewRequest(http.MethodPost, "https://gateway.example/max/v1/health-report", strings.NewReader(text))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Max-Idempotency-Key", key)
	signMaxGatewayRequest(req, body, gw.maxHealthReport.cfg.HMACSecret, gatewaySignatureScope{purpose: maxHealthReportPurpose}, nonce)
	rr := httptest.NewRecorder()
	gw.handleMaxHealthReport(rr, req)
	return rr
}

func assertMaxHealthMessageRequest(t *testing.T, r *http.Request) {
	t.Helper()
	assertMaxAuthorization(t, r)
	if r.URL.Query().Get("chat_id") != "-9911" {
		t.Fatalf("chat id=%q", r.URL.Query().Get("chat_id"))
	}
	var payload maxHealthReportRequest
	if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if payload.Text != "WB_GAS: всё работает" {
		t.Fatalf("text=%q", payload.Text)
	}
}
