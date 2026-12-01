package auth

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestValidateBindAddress(t *testing.T) {
	if err := ValidateBindAddress("127.0.0.1", ""); err != nil {
		t.Fatalf("expected 127.0.0.1 without token to pass, got %v", err)
	}
	if err := ValidateBindAddress("localhost", ""); err != nil {
		t.Fatalf("expected localhost without token to pass, got %v", err)
	}
	if err := ValidateBindAddress("0.0.0.0", ""); err == nil {
		t.Fatal("expected 0.0.0.0 without token to fail")
	}
	if err := ValidateBindAddress("0.0.0.0", "secret-token"); err != nil {
		t.Fatalf("expected 0.0.0.0 with token to pass, got %v", err)
	}
}

func TestMiddlewareCookieAndBearer(t *testing.T) {
	mgr, err := NewManager("my-secret")
	if err != nil {
		t.Fatal(err)
	}
	protected := mgr.Middleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	protected.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/memories", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}

	reqBearer := httptest.NewRequest(http.MethodGet, "/api/memories", nil)
	reqBearer.Header.Set("Authorization", "Bearer my-secret")
	rec = httptest.NewRecorder()
	protected.ServeHTTP(rec, reqBearer)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 with bearer token, got %d", rec.Code)
	}

	loginRec := httptest.NewRecorder()
	httpReq := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
	mgr.SetSessionCookie(loginRec, httpReq)
	cookies := loginRec.Result().Cookies()
	if len(cookies) == 0 {
		t.Fatal("expected session cookie")
	}
	if cookies[0].Secure {
		t.Fatal("expected Secure=false for plain HTTP request")
	}
	reqCookie := httptest.NewRequest(http.MethodGet, "/api/memories", nil)
	reqCookie.AddCookie(cookies[0])
	rec = httptest.NewRecorder()
	protected.ServeHTTP(rec, reqCookie)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 with session cookie, got %d", rec.Code)
	}

	// HTTPS request (via TLS or X-Forwarded-Proto) should set Secure=true.
	httpsRec := httptest.NewRecorder()
	httpsReq := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
	httpsReq.TLS = &tls.ConnectionState{}
	mgr.SetSessionCookie(httpsRec, httpsReq)
	if !httpsRec.Result().Cookies()[0].Secure {
		t.Fatal("expected Secure=true for TLS request")
	}

	proxyRec := httptest.NewRecorder()
	proxyReq := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
	proxyReq.Header.Set("X-Forwarded-Proto", "https")
	mgr.SetSessionCookie(proxyRec, proxyReq)
	if !proxyRec.Result().Cookies()[0].Secure {
		t.Fatal("expected Secure=true for X-Forwarded-Proto: https")
	}
}

func TestLoginRateLimiting(t *testing.T) {
	mgr, err := NewManager("secret")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	mgr.nowFunc = func() time.Time { return now }

	for i := 0; i < maxLoginFailures; i++ {
		allowed, _ := mgr.CheckLoginAllowed("10.0.0.1")
		if !allowed {
			t.Fatalf("expected attempt %d to be allowed", i)
		}
		mgr.RecordLoginFailure("10.0.0.1")
	}

	allowed, retryAfter := mgr.CheckLoginAllowed("10.0.0.1")
	if allowed || retryAfter <= 0 {
		t.Fatalf("expected IP to be locked out, got allowed=%v retryAfter=%v", allowed, retryAfter)
	}

	// Different IP should still be allowed.
	if ok, _ := mgr.CheckLoginAllowed("10.0.0.2"); !ok {
		t.Fatal("expected different IP to remain allowed")
	}

	// Advancing past window lifts the lockout.
	now = now.Add(loginFailureWindow + time.Second)
	if ok, _ := mgr.CheckLoginAllowed("10.0.0.1"); !ok {
		t.Fatal("expected lockout to expire after window")
	}
}
