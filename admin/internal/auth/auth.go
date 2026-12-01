package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	sessionCookieName  = "per_bot_admin_session"
	maxLoginFailures   = 5
	loginFailureWindow = 5 * time.Minute
)

// Manager enforces optional ADMIN_TOKEN authentication using either an HttpOnly
// session cookie or a Bearer Authorization header, with per-IP login rate limiting.
type Manager struct {
	token      string
	signingKey []byte

	mu            sync.Mutex
	loginFailures map[string][]time.Time
	nowFunc       func() time.Time
}

func NewManager(token string) (*Manager, error) {
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, fmt.Errorf("generate session key: %w", err)
	}
	return &Manager{
		token:         strings.TrimSpace(token),
		signingKey:    key,
		loginFailures: make(map[string][]time.Time),
		nowFunc:       time.Now,
	}, nil
}

// ValidateBindAddress refuses non-loopback hosts when ADMIN_TOKEN is unset.
func ValidateBindAddress(host, token string) error {
	if strings.TrimSpace(token) != "" {
		return nil
	}
	if IsLoopbackHost(host) {
		return nil
	}
	return errors.New("refusing to bind non-localhost ADMIN_HOST without ADMIN_TOKEN set in .env")
}

func IsLoopbackHost(host string) bool {
	trimmed := strings.TrimSpace(strings.Trim(host, "[]"))
	if trimmed == "" || strings.EqualFold(trimmed, "localhost") {
		return true
	}
	ip := net.ParseIP(trimmed)
	return ip != nil && ip.IsLoopback()
}

func (m *Manager) Required() bool {
	return m.token != ""
}

func (m *Manager) VerifyToken(candidate string) bool {
	if !m.Required() {
		return true
	}
	return subtle.ConstantTimeCompare([]byte(m.token), []byte(strings.TrimSpace(candidate))) == 1
}

func (m *Manager) sessionSignature() string {
	mac := hmac.New(sha256.New, m.signingKey)
	mac.Write([]byte("per_bot_admin_v1:"))
	mac.Write([]byte(m.token))
	return hex.EncodeToString(mac.Sum(nil))
}

func (m *Manager) IsAuthenticated(r *http.Request) bool {
	if !m.Required() {
		return true
	}
	if authHeader := r.Header.Get("Authorization"); strings.HasPrefix(authHeader, "Bearer ") {
		if m.VerifyToken(strings.TrimPrefix(authHeader, "Bearer ")) {
			return true
		}
	}
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil {
		return false
	}
	expected := m.sessionSignature()
	return subtle.ConstantTimeCompare([]byte(expected), []byte(cookie.Value)) == 1
}

func isHTTPS(r *http.Request) bool {
	if r == nil {
		return false
	}
	if r.TLS != nil {
		return true
	}
	return strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")), "https")
}

// ClientIP extracts a normalized IP key from an HTTP request for rate limiting.
func ClientIP(r *http.Request) string {
	if r == nil {
		return "unknown"
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && host != "" {
		return host
	}
	if trimmed := strings.TrimSpace(r.RemoteAddr); trimmed != "" {
		return trimmed
	}
	return "unknown"
}

// CheckLoginAllowed returns whether the client IP is allowed to attempt login and any retry-after duration.
func (m *Manager) CheckLoginAllowed(ip string) (bool, time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.nowFunc()
	cutoff := now.Add(-loginFailureWindow)
	kept := m.pruneFailuresLocked(ip, cutoff)
	if len(kept) < maxLoginFailures {
		return true, 0
	}
	retryAfter := kept[0].Add(loginFailureWindow).Sub(now)
	if retryAfter < time.Second {
		retryAfter = time.Second
	}
	return false, retryAfter
}

func (m *Manager) RecordLoginFailure(ip string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.nowFunc()
	cutoff := now.Add(-loginFailureWindow)
	kept := m.pruneFailuresLocked(ip, cutoff)
	m.loginFailures[ip] = append(kept, now)
}

func (m *Manager) ResetLoginFailures(ip string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.loginFailures, ip)
}

func (m *Manager) pruneFailuresLocked(ip string, cutoff time.Time) []time.Time {
	times := m.loginFailures[ip]
	if len(times) == 0 {
		return nil
	}
	kept := times[:0]
	for _, ts := range times {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) == 0 {
		delete(m.loginFailures, ip)
		return nil
	}
	m.loginFailures[ip] = kept
	return kept
}

func (m *Manager) SetSessionCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    m.sessionSignature(),
		Path:     "/",
		HttpOnly: true,
		Secure:   isHTTPS(r),
		SameSite: http.SameSiteStrictMode,
		MaxAge:   7 * 24 * 60 * 60,
	})
}

func (m *Manager) ClearSessionCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		Secure:   isHTTPS(r),
		SameSite: http.SameSiteStrictMode,
		MaxAge:   -1,
	})
}

func (m *Manager) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !m.Required() || strings.HasPrefix(r.URL.Path, "/api/auth/") {
			next.ServeHTTP(w, r)
			return
		}
		if !m.IsAuthenticated(r) {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"未登录或访问口令无效"}`))
			return
		}
		next.ServeHTTP(w, r)
	})
}
