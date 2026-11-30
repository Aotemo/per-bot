package auth

import (
	"net/http"
	"net/http/httptest"
	"testing"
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
	mgr.SetSessionCookie(loginRec)
	cookies := loginRec.Result().Cookies()
	if len(cookies) == 0 {
		t.Fatal("expected session cookie")
	}
	reqCookie := httptest.NewRequest(http.MethodGet, "/api/memories", nil)
	reqCookie.AddCookie(cookies[0])
	rec = httptest.NewRecorder()
	protected.ServeHTTP(rec, reqCookie)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 with session cookie, got %d", rec.Code)
	}
}
