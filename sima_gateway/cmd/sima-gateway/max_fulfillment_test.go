package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestMaxFulfillmentSendsOnceAndDeduplicates(t *testing.T) {
	var messageCalls atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/uploads":
			assertMaxAuthorization(t, r)
			if r.URL.Query().Get("type") != "file" {
				t.Fatalf("upload type=%q", r.URL.Query().Get("type"))
			}
			writeJSON(w, http.StatusOK, map[string]string{"url": serverURL(r) + "/upload"})
		case "/upload":
			if err := r.ParseMultipartForm(1 << 20); err != nil {
				t.Fatal(err)
			}
			if r.MultipartForm.File["data"] == nil {
				t.Fatal("uploaded file is missing")
			}
			writeJSON(w, http.StatusOK, map[string]string{"token": "uploaded-token"})
		case "/messages":
			assertMaxAuthorization(t, r)
			messageCalls.Add(1)
			assertMaxMessagePayload(t, r)
			writeJSON(w, http.StatusOK, map[string]any{"message": map[string]any{"body": map[string]string{"mid": "max-message-1"}}})
		default:
			t.Fatalf("unexpected MAX path %s", r.URL.Path)
		}
	}))
	defer server.Close()

	gw := testMaxFulfillmentGateway(t, server, t.TempDir())
	body := []byte{'P', 'K', 3, 4, 1, 2, 3}
	first := sendSignedMaxFulfillmentRequest(t, gw, body, "package-key-123456", "fulfillment.xlsx", "max-nonce-first-12345")
	if first.Code != http.StatusOK || !strings.Contains(first.Body.String(), `"sent":true`) {
		t.Fatalf("first response: %d %s", first.Code, first.Body.String())
	}
	second := sendSignedMaxFulfillmentRequest(t, gw, body, "package-key-123456", "fulfillment.xlsx", "max-nonce-second-1234")
	if second.Code != http.StatusOK || !strings.Contains(second.Body.String(), `"deduplicated":true`) {
		t.Fatalf("second response: %d %s", second.Code, second.Body.String())
	}
	if messageCalls.Load() != 1 {
		t.Fatalf("message calls=%d, want 1", messageCalls.Load())
	}
}

func TestMaxFulfillmentPreservesUncertainDeliveryState(t *testing.T) {
	var messageCalls atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/uploads":
			writeJSON(w, http.StatusOK, map[string]string{"url": serverURL(r) + "/upload"})
		case "/upload":
			writeJSON(w, http.StatusOK, map[string]string{"token": "uploaded-token"})
		case "/messages":
			messageCalls.Add(1)
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "temporary"})
		default:
			t.Fatalf("unexpected MAX path %s", r.URL.Path)
		}
	}))
	defer server.Close()

	gw := testMaxFulfillmentGateway(t, server, t.TempDir())
	body := []byte{'P', 'K', 3, 4, 1, 2, 3}
	first := sendSignedMaxFulfillmentRequest(t, gw, body, "uncertain-key-123456", "fulfillment.xlsx", "max-nonce-uncertain-1")
	if first.Code != http.StatusConflict || !strings.Contains(first.Body.String(), "delivery_state_uncertain") {
		t.Fatalf("first response: %d %s", first.Code, first.Body.String())
	}
	second := sendSignedMaxFulfillmentRequest(t, gw, body, "uncertain-key-123456", "fulfillment.xlsx", "max-nonce-uncertain-2")
	if second.Code != http.StatusConflict || !strings.Contains(second.Body.String(), "delivery_state_uncertain") {
		t.Fatalf("second response: %d %s", second.Code, second.Body.String())
	}
	if messageCalls.Load() != 1 {
		t.Fatalf("message calls=%d, want 1", messageCalls.Load())
	}
}

func testMaxFulfillmentGateway(t *testing.T, server *httptest.Server, directory string) *gateway {
	t.Helper()
	base, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	gw := testGateway(t, server)
	config := maxFulfillmentConfig{
		APIBaseURL:     base,
		BotToken:       "max-bot-token",
		ChatID:         "-12345",
		MessageText:    "Техническое задание",
		HMACSecret:     deriveMaxFulfillmentSecret(gw.cfg.HMACSecret),
		HTTPClient:     server.Client(),
		MaxBodyBytes:   1 << 20,
		IdempotencyDir: directory,
	}
	gw.maxFulfillment = newMaxFulfillmentService(config)
	allowedHost, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	gw.maxFulfillment.isAllowedUploadURL = func(candidate *url.URL) bool {
		return candidate != nil && candidate.Scheme == "https" && candidate.Host == allowedHost.Host
	}
	return gw
}

func sendSignedMaxFulfillmentRequest(t *testing.T, gw *gateway, body []byte, key, filename, nonce string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "https://gateway.example/max/v1/fulfillment", strings.NewReader(string(body)))
	req.Header.Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
	req.Header.Set("X-Max-Idempotency-Key", key)
	req.Header.Set("X-Max-Filename", filename)
	signMaxFulfillmentRequest(req, body, gw.maxFulfillment.cfg.HMACSecret, key, filename, nonce)
	rr := httptest.NewRecorder()
	gw.handleMaxFulfillment(rr, req)
	return rr
}

func signMaxFulfillmentRequest(req *http.Request, body, secret []byte, key, filename, nonce string) {
	signMaxGatewayRequest(req, body, secret, gatewaySignatureScope{purpose: maxFulfillmentPurpose, idempotencyKey: key, filename: filename}, nonce)
}

func signMaxGatewayRequest(req *http.Request, body, secret []byte, scope gatewaySignatureScope, nonce string) {
	timestamp := time.Now().Unix()
	sum := sha256.Sum256(body)
	bodyHash := hex.EncodeToString(sum[:])
	canonical := scope.canonical(req.Method, req.URL.RequestURI(), strconvFormatInt(timestamp), nonce, bodyHash)
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write([]byte(canonical))
	req.Header.Set("X-Gateway-Timestamp", strconvFormatInt(timestamp))
	req.Header.Set("X-Gateway-Nonce", nonce)
	req.Header.Set("X-Gateway-Body-SHA256", bodyHash)
	req.Header.Set("X-Gateway-Signature", hex.EncodeToString(mac.Sum(nil)))
	req.Header.Set("X-Gateway-Request-ID", "max-test-request-id")
	req.Header.Set("X-Gateway-Source", "MAX_TEST")
}

func assertMaxAuthorization(t *testing.T, r *http.Request) {
	t.Helper()
	if r.Header.Get("Authorization") != "max-bot-token" {
		t.Fatalf("unexpected authorization %q", r.Header.Get("Authorization"))
	}
}

func assertMaxMessagePayload(t *testing.T, r *http.Request) {
	t.Helper()
	if r.URL.Query().Get("chat_id") != "-12345" {
		t.Fatalf("chat id=%q", r.URL.Query().Get("chat_id"))
	}
	var payload map[string]any
	if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if payload["text"] != "Техническое задание" {
		t.Fatalf("message text=%v", payload["text"])
	}
	attachments, ok := payload["attachments"].([]any)
	if !ok || len(attachments) != 1 {
		t.Fatalf("attachments=%v", payload["attachments"])
	}
}

func serverURL(r *http.Request) string {
	return "https://" + r.Host
}

func TestIsAllowedMaxFileUploadURL(t *testing.T) {
	tests := []struct {
		name string
		raw  string
		want bool
	}{
		{name: "official file host", raw: "https://fu.oneme.ru/upload.do?token=1", want: true},
		{name: "official file host explicit port", raw: "https://fu.oneme.ru:443/upload.do", want: true},
		{name: "untrusted host", raw: "https://uploads.example/upload.do", want: false},
		{name: "lookalike host", raw: "https://fu.oneme.ru.example/upload.do", want: false},
		{name: "insecure scheme", raw: "http://fu.oneme.ru/upload.do", want: false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			candidate, err := url.Parse(tt.raw)
			if err != nil {
				t.Fatal(err)
			}
			if got := isAllowedMaxFileUploadURL(candidate); got != tt.want {
				t.Fatalf("isAllowedMaxFileUploadURL(%q)=%t, want %t", tt.raw, got, tt.want)
			}
		})
	}
}

func TestMaxFulfillmentRejectsUploadRedirectToUntrustedHost(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/uploads":
			writeJSON(w, http.StatusOK, map[string]string{"url": serverURL(r) + "/upload"})
		case "/upload":
			http.Redirect(w, r, "https://uploads.example/upload.do", http.StatusFound)
		default:
			t.Fatalf("unexpected MAX path %s", r.URL.Path)
		}
	}))
	defer server.Close()

	gw := testMaxFulfillmentGateway(t, server, t.TempDir())
	body := []byte{'P', 'K', 3, 4, 1, 2, 3}
	response := sendSignedMaxFulfillmentRequest(t, gw, body, "redirect-key-123456", "fulfillment.xlsx", "max-nonce-redirect-1")
	if response.Code != http.StatusBadGateway || !strings.Contains(response.Body.String(), "max_delivery_failed") {
		t.Fatalf("response: %d %s", response.Code, response.Body.String())
	}
}

func Example_maxFulfillmentPurpose() {
	fmt.Println(maxFulfillmentPurpose)
	// Output: MAX_FULFILLMENT_V1
}
