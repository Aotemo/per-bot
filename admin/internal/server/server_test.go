package server

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/Aotemo/per-bot/admin/internal/auth"
	"github.com/Aotemo/per-bot/admin/internal/configstore"
	"github.com/Aotemo/per-bot/admin/internal/db"
	"github.com/Aotemo/per-bot/admin/internal/nodeclient"
)

func newTestServer(t *testing.T, token string, mockNodeHandler http.HandlerFunc) (http.Handler, *db.Store, func()) {
	t.Helper()
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.yaml")
	envPath := filepath.Join(dir, ".env")
	dbPath := filepath.Join(dir, "bot.db")

	cfgYAML := `owner:
  openId: ou_owner
repositories:
  - Aotemo/per-bot
bot:
  chatProvider: ollama
  chatModel: qwen3:14b
  embeddingModel: bge-m3
storage:
  database: ` + dbPath + "\n"
	if err := os.WriteFile(cfgPath, []byte(cfgYAML), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(envPath, []byte("FEISHU_APP_ID=cli_test\nFEISHU_APP_SECRET=sec_test\nOLLAMA_URL=http://127.0.0.1:11434\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	store, err := db.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	authMgr, err := auth.NewManager(token)
	if err != nil {
		t.Fatal(err)
	}

	var nodeServer *httptest.Server
	nodeURL := "http://127.0.0.1:1"
	if mockNodeHandler != nil {
		nodeServer = httptest.NewServer(mockNodeHandler)
		nodeURL = nodeServer.URL
	}

	handler := New(Dependencies{
		Auth:        authMgr,
		ConfigStore: configstore.NewStore(cfgPath, envPath),
		DB:          store,
		Node:        nodeclient.NewWithBaseURL(nodeURL, "internal-sec"),
	})

	cleanup := func() {
		if nodeServer != nil {
			nodeServer.Close()
		}
		_ = store.Close()
	}
	return handler, store, cleanup
}

func TestLoginRateLimitAndProtectedRoutes(t *testing.T) {
	h, _, cleanup := newTestServer(t, "correct-token", nil)
	defer cleanup()

	// Unauthenticated request fails.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/system/status", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}

	// 5 bad login attempts trigger 429 on 6th.
	for i := 0; i < 5; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/auth/login", bytes.NewBufferString(`{"token":"wrong"}`))
		req.RemoteAddr = "192.0.2.10:12345"
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d: expected 401, got %d", i, rec.Code)
		}
	}
	req := httptest.NewRequest(http.MethodPost, "/api/auth/login", bytes.NewBufferString(`{"token":"correct-token"}`))
	req.RemoteAddr = "192.0.2.10:12345"
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 after 5 failures, got %d", rec.Code)
	}
}

func TestDebugSearchAndUploadValidation(t *testing.T) {
	mockNode := func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/knowledge/search-debug":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":                 true,
				"query":              "auth",
				"ftsQuery":           "\"auth\"",
				"embedAvailable":     true,
				"rerankerConfigured": false,
				"rerankerUsed":       false,
				"latencyMs":          12,
				"vectorHits":         []any{},
				"ftsHits":            []any{},
				"rrfCandidates":      []any{},
				"rerankedHits":       []any{},
				"finalHits":          []any{},
			})
		case "/internal/documents/reindex":
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		case "/internal/documents/import-feishu":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":         true,
				"documentId": 9,
				"name":       "规范.md",
				"title":      "规范",
				"url":        "https://demo.feishu.cn/docx/Abc",
				"kind":       "owner",
			})
		case "/internal/conversations/t_conv/rebuild-summary":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":                    true,
				"summary":               "Rebuilt via Node",
				"summaryUntilMessageId": 1,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}

	h, _, cleanup := newTestServer(t, "", mockNode)
	defer cleanup()

	// Debug search route forwards to Node.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/knowledge/search-debug", bytes.NewBufferString(`{"query":"auth"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for search-debug, got %d: %s", rec.Code, rec.Body.String())
	}

	// Empty text upload should be rejected with 400.
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreateFormFile("file", "empty.md")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = part.Write([]byte("   \n  "))
	_ = mw.Close()

	upReq := httptest.NewRequest(http.MethodPost, "/api/documents/upload", &body)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, upReq)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty document upload, got %d: %s", rec.Code, rec.Body.String())
	}

	// Feishu document import route forwards to Node.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/documents/import-feishu", bytes.NewBufferString(`{"url":"https://demo.feishu.cn/docx/Abc"}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for import-feishu, got %d: %s", rec.Code, rec.Body.String())
	}

	// Rebuild summary route forwards to Node.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/conversations/t_conv/rebuild-summary", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for rebuild-summary, got %d: %s", rec.Code, rec.Body.String())
	}
}
