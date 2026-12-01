package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"net/http"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/Aotemo/per-bot/admin/internal/auth"
	"github.com/Aotemo/per-bot/admin/internal/configstore"
	"github.com/Aotemo/per-bot/admin/internal/db"
	"github.com/Aotemo/per-bot/admin/internal/docparse"
	"github.com/Aotemo/per-bot/admin/internal/nodeclient"
)

const maxUploadBytes = 25 * 1024 * 1024

type Dependencies struct {
	Auth        *auth.Manager
	ConfigStore *configstore.Store
	DB          *db.Store
	Node        *nodeclient.Client
	StaticFS    fs.FS
}

type Server struct {
	deps Dependencies
	mux  *http.ServeMux
}

func New(deps Dependencies) http.Handler {
	s := &Server{
		deps: deps,
		mux:  http.NewServeMux(),
	}
	s.registerRoutes()
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		s.deps.Auth.Middleware(s.mux).ServeHTTP(w, r)
		return
	}
	s.serveStatic(w, r)
}

func (s *Server) registerRoutes() {
	// Auth
	s.mux.HandleFunc("GET /api/auth/status", s.handleAuthStatus)
	s.mux.HandleFunc("POST /api/auth/login", s.handleAuthLogin)
	s.mux.HandleFunc("POST /api/auth/logout", s.handleAuthLogout)

	// System status
	s.mux.HandleFunc("GET /api/system/status", s.handleSystemStatus)

	// Memories
	s.mux.HandleFunc("GET /api/memories", s.handleListMemories)
	s.mux.HandleFunc("POST /api/memories", s.handleCreateMemory)
	s.mux.HandleFunc("PUT /api/memories/{id}", s.handleUpdateMemory)
	s.mux.HandleFunc("DELETE /api/memories/{id}", s.handleDeleteMemory)

	// Proposals
	s.mux.HandleFunc("GET /api/proposals", s.handleListProposals)
	s.mux.HandleFunc("POST /api/proposals/batch", s.handleBatchProposals)
	s.mux.HandleFunc("POST /api/proposals/{id}/approve", s.handleApproveProposal)
	s.mux.HandleFunc("POST /api/proposals/{id}/reject", s.handleRejectProposal)
	s.mux.HandleFunc("POST /api/proposals/{id}/adopt", s.handleAdoptProposal)

	// Config
	s.mux.HandleFunc("GET /api/config", s.handleGetConfig)
	s.mux.HandleFunc("PUT /api/config", s.handleUpdateConfig)
	s.mux.HandleFunc("POST /api/config/test-connection", s.handleTestConnection)

	// Knowledge Base Documents & Retrieval Playground
	s.mux.HandleFunc("GET /api/documents", s.handleListDocuments)
	s.mux.HandleFunc("GET /api/documents/{id}", s.handleGetDocument)
	s.mux.HandleFunc("POST /api/documents/upload", s.handleUploadDocument)
	s.mux.HandleFunc("POST /api/documents/import-feishu", s.handleImportFeishuDocument)
	s.mux.HandleFunc("POST /api/documents/{id}/promote", s.handlePromoteDocument)
	s.mux.HandleFunc("DELETE /api/documents/{id}", s.handleDeleteDocument)
	s.mux.HandleFunc("POST /api/documents/reindex", s.handleReindexDocuments)
	s.mux.HandleFunc("POST /api/repos/sync", s.handleSyncRepos)
	s.mux.HandleFunc("POST /api/knowledge/search-debug", s.handleDebugSearch)

	// Conversations
	s.mux.HandleFunc("GET /api/conversations", s.handleListConversations)
	s.mux.HandleFunc("POST /api/conversations/batch-delete", s.handleBatchDeleteConversations)
	s.mux.HandleFunc("GET /api/conversations/{topicId}", s.handleGetConversation)
	s.mux.HandleFunc("PATCH /api/conversations/{topicId}", s.handleUpdateConversationMeta)
	s.mux.HandleFunc("DELETE /api/conversations/{topicId}", s.handleDeleteConversation)
	s.mux.HandleFunc("PUT /api/conversations/{topicId}/summary", s.handleUpdateConversationSummary)
	s.mux.HandleFunc("POST /api/conversations/{topicId}/rebuild-summary", s.handleRebuildConversationSummary)
	s.mux.HandleFunc("PUT /api/conversations/{topicId}/messages/{id}", s.handleUpdateConversationMessage)
	s.mux.HandleFunc("DELETE /api/conversations/{topicId}/messages/{id}", s.handleDeleteConversationMessage)
	s.mux.HandleFunc("POST /api/conversations/{topicId}/extract", s.handleExtractConversation)

	// Escalations
	s.mux.HandleFunc("GET /api/escalations", s.handleListEscalations)
	s.mux.HandleFunc("POST /api/escalations/{id}/resolve", s.handleResolveEscalation)
	s.mux.HandleFunc("POST /api/escalations/{id}/reopen", s.handleReopenEscalation)
	s.mux.HandleFunc("DELETE /api/escalations/{id}", s.handleDeleteEscalation)
}

func (s *Server) serveStatic(w http.ResponseWriter, r *http.Request) {
	if s.deps.StaticFS == nil {
		http.NotFound(w, r)
		return
	}
	cleaned := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
	if cleaned == "" || cleaned == "." {
		cleaned = "index.html"
	}
	if _, err := fs.Stat(s.deps.StaticFS, cleaned); err != nil {
		cleaned = "index.html"
	}
	file, err := s.deps.StaticFS.Open(cleaned)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer file.Close()
	stat, err := file.Stat()
	if err != nil || stat.IsDir() {
		http.NotFound(w, r)
		return
	}
	data, err := io.ReadAll(file)
	if err != nil {
		http.Error(w, "failed to read static asset", http.StatusInternalServerError)
		return
	}
	if ct := mimeByExt(filepath.Ext(cleaned)); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func mimeByExt(ext string) string {
	switch strings.ToLower(ext) {
	case ".html":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "application/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".png":
		return "image/png"
	case ".ico":
		return "image/x-icon"
	case ".json":
		return "application/json; charset=utf-8"
	default:
		return ""
	}
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]any{"error": message})
}

func decodeJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(io.LimitReader(r.Body, 4*1024*1024))
	if err := dec.Decode(dst); err != nil {
		if errors.Is(err, io.EOF) {
			return nil
		}
		return err
	}
	return nil
}

func parseID(r *http.Request, name string) (int64, error) {
	return strconv.ParseInt(r.PathValue(name), 10, 64)
}

func (s *Server) ownerOpenID() string {
	cfg, _, _, err := s.deps.ConfigStore.Load()
	if err != nil {
		return ""
	}
	return cfg.OwnerOpenID
}

func (s *Server) handleAuthStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"authRequired":  s.deps.Auth.Required(),
		"authenticated": s.deps.Auth.IsAuthenticated(r),
	})
}

func (s *Server) handleAuthLogin(w http.ResponseWriter, r *http.Request) {
	ip := auth.ClientIP(r)
	if allowed, retryAfter := s.deps.Auth.CheckLoginAllowed(ip); !allowed {
		secs := int(math.Ceil(retryAfter.Seconds()))
		w.Header().Set("Retry-After", strconv.Itoa(secs))
		writeError(w, http.StatusTooManyRequests, fmt.Sprintf("登录失败次数过多，请在 %d 秒后重试", secs))
		return
	}
	var body struct {
		Token string `json:"token"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的请求体")
		return
	}
	if !s.deps.Auth.VerifyToken(body.Token) {
		s.deps.Auth.RecordLoginFailure(ip)
		writeError(w, http.StatusUnauthorized, "访问口令不正确")
		return
	}
	s.deps.Auth.ResetLoginFailures(ip)
	s.deps.Auth.SetSessionCookie(w, r)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAuthLogout(w http.ResponseWriter, r *http.Request) {
	s.deps.Auth.ClearSessionCookie(w, r)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleSystemStatus(w http.ResponseWriter, r *http.Request) {
	nowMs := time.Now().UnixMilli()
	counts, err := s.deps.DB.GetCounts(nowMs)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	cfg, _, _, err := s.deps.ConfigStore.Load()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	resp := map[string]any{
		"botOnline":        false,
		"chatProvider":     cfg.ChatProvider,
		"chatModel":        cfg.ChatModel,
		"embeddingModel":   cfg.EmbeddingModel,
		"queueDepth":       0,
		"tickRunning":      false,
		"lastTickAt":       nil,
		"pendingProposals": counts.PendingProposals,
		"pendingIndexJobs": counts.PendingIndexJobs,
		"failedIndexJobs":  counts.FailedIndexJobs,
		"openEscalations":  counts.OpenEscalations,
		"ownerOpenId":      cfg.OwnerOpenID,
	}

	if health, err := s.deps.Node.Health(r.Context()); err == nil && health.OK {
		resp["botOnline"] = true
		resp["chatProvider"] = health.ChatProvider
		resp["chatModel"] = health.ChatModel
		resp["embeddingModel"] = health.EmbeddingModel
		resp["queueDepth"] = health.QueueDepth
		resp["tickRunning"] = health.TickRunning
		resp["lastTickAt"] = health.LastTickAt
	}

	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleListMemories(w http.ResponseWriter, r *http.Request) {
	userFilter := strings.TrimSpace(r.URL.Query().Get("user"))
	q := r.URL.Query().Get("q")
	memories, users, err := s.deps.DB.ListMemories(s.ownerOpenID(), userFilter, q)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"memories": memories,
		"users":    users,
	})
}

func (s *Server) handleCreateMemory(w http.ResponseWriter, r *http.Request) {
	var body struct {
		UserOpenID string `json:"userOpenId"`
		Content    string `json:"content"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求")
		return
	}
	userOpenID := strings.TrimSpace(body.UserOpenID)
	content := strings.TrimSpace(body.Content)
	if userOpenID == "" || content == "" {
		writeError(w, http.StatusBadRequest, "userOpenId 和 content 不能为空")
		return
	}
	item, err := s.deps.DB.CreateMemory(s.ownerOpenID(), userOpenID, content, time.Now().UnixMilli())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, item)
}

func (s *Server) handleUpdateMemory(w http.ResponseWriter, r *http.Request) {
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的记忆 ID")
		return
	}
	var body struct {
		Content string `json:"content"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求")
		return
	}
	content := strings.TrimSpace(body.Content)
	if content == "" {
		writeError(w, http.StatusBadRequest, "记忆内容不能为空")
		return
	}
	item, err := s.deps.DB.UpdateMemory(s.ownerOpenID(), id, content, time.Now().UnixMilli())
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "记忆不存在")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) handleDeleteMemory(w http.ResponseWriter, r *http.Request) {
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的记忆 ID")
		return
	}
	err = s.deps.DB.DeleteMemory(id)
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "记忆不存在")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleListProposals(w http.ResponseWriter, r *http.Request) {
	mode := r.URL.Query().Get("status")
	if mode != "history" {
		mode = "pending"
	}
	proposals, err := s.deps.DB.ListProposals(s.ownerOpenID(), mode, time.Now().UnixMilli())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"proposals": proposals})
}

func (s *Server) handleApproveProposal(w http.ResponseWriter, r *http.Request) {
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的提议 ID")
		return
	}
	var body struct {
		Content *string `json:"content"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求")
		return
	}
	hasCard, err := s.deps.DB.ApproveProposal(id, body.Content, time.Now().UnixMilli())
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "提议不存在")
		return
	}
	if errors.Is(err, db.ErrConflict) {
		writeError(w, http.StatusConflict, "该提议已处理或已过期")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	cardSynced := false
	if hasCard {
		if synced, err := s.deps.Node.SyncProposalCard(r.Context(), id); err == nil {
			cardSynced = synced
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "cardSynced": cardSynced})
}

func (s *Server) handleRejectProposal(w http.ResponseWriter, r *http.Request) {
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的提议 ID")
		return
	}
	hasCard, err := s.deps.DB.RejectProposal(id, time.Now().UnixMilli())
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "提议不存在")
		return
	}
	if errors.Is(err, db.ErrConflict) {
		writeError(w, http.StatusConflict, "该提议已处理或已过期")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	cardSynced := false
	if hasCard {
		if synced, err := s.deps.Node.SyncProposalCard(r.Context(), id); err == nil {
			cardSynced = synced
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "cardSynced": cardSynced})
}

func (s *Server) handleAdoptProposal(w http.ResponseWriter, r *http.Request) {
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的提议 ID")
		return
	}
	var body struct {
		Content *string `json:"content"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求")
		return
	}
	memoryID, err := s.deps.DB.AdoptProposal(id, body.Content, time.Now().UnixMilli())
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "提议不存在")
		return
	}
	if errors.Is(err, db.ErrConflict) {
		writeError(w, http.StatusConflict, "仅已过期或已拒绝的提议可重新采纳")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "memoryId": memoryID})
}

func (s *Server) handleBatchProposals(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Action string  `json:"action"`
		IDs    []int64 `json:"ids"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求")
		return
	}
	if body.Action != "approve" && body.Action != "reject" {
		writeError(w, http.StatusBadRequest, `action 必须为 "approve" 或 "reject"`)
		return
	}
	if len(body.IDs) == 0 {
		writeError(w, http.StatusBadRequest, "ids 不能为空")
		return
	}
	resolved, cardIDs, err := s.deps.DB.BatchResolveProposals(body.IDs, body.Action, time.Now().UnixMilli())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	syncedCards := 0
	for _, id := range cardIDs {
		if synced, err := s.deps.Node.SyncProposalCard(r.Context(), id); err == nil && synced {
			syncedCards++
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"resolved":    resolved,
		"syncedCards": syncedCards,
	})
}

func (s *Server) handleGetConfig(w http.ResponseWriter, _ *http.Request) {
	yamlCfg, envView, _, err := s.deps.ConfigStore.Load()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	repoStates, err := s.deps.DB.ListRepoSyncStates()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"yaml":           yamlCfg,
		"env":            envView,
		"defaults":       configstore.Defaults(),
		"repoSyncStates": repoStates,
	})
}

func (s *Server) handleUpdateConfig(w http.ResponseWriter, r *http.Request) {
	var req configstore.UpdateRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 配置")
		return
	}
	outcome, err := s.deps.ConfigStore.Save(req)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	hotReloaded := false
	hotReloadError := ""
	if _, err := s.deps.Node.ReloadConfig(r.Context()); err == nil {
		hotReloaded = true
	} else if !errors.Is(err, nodeclient.ErrOffline) {
		hotReloadError = err.Error()
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"hotReloaded":      hotReloaded,
		"hotReloadError":   hotReloadError,
		"requiresRestart":  outcome.RequiresRestart,
		"restartFields":    outcome.RestartFields,
		"embeddingChanged": outcome.EmbeddingChanged,
	})
}

func (s *Server) handleTestConnection(w http.ResponseWriter, r *http.Request) {
	var req nodeclient.TestConnectionRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求")
		return
	}
	res, err := s.deps.Node.TestConnection(r.Context(), req)
	if errors.Is(err, nodeclient.ErrOffline) {
		writeError(w, http.StatusServiceUnavailable, "Bot 当前离线，无法执行实时连通性测试")
		return
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleListDocuments(w http.ResponseWriter, r *http.Request) {
	kind := r.URL.Query().Get("kind")
	q := r.URL.Query().Get("q")
	docs, err := s.deps.DB.ListDocuments(kind, q)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	repoStates, err := s.deps.DB.ListRepoSyncStates()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	indexStats, err := s.deps.DB.GetIndexStats()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"documents":      docs,
		"repoSyncStates": repoStates,
		"indexStats":     indexStats,
	})
}

func (s *Server) handleGetDocument(w http.ResponseWriter, r *http.Request) {
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的文档 ID")
		return
	}
	doc, err := s.deps.DB.GetDocument(id)
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "文档不存在")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, doc)
}

func (s *Server) handleUploadDocument(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxUploadBytes)
	if err := r.ParseMultipartForm(maxUploadBytes); err != nil {
		writeError(w, http.StatusBadRequest, "解析上传文件失败或文件过大（上限 25MB）")
		return
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		writeError(w, http.StatusBadRequest, "缺少 file 上传字段")
		return
	}
	defer file.Close()

	fileName := filepath.Base(strings.TrimSpace(header.Filename))
	if fileName == "" || fileName == "." || !docparse.IsSupportedFileName(fileName) {
		writeError(w, http.StatusBadRequest, "不支持的文件格式: "+fileName)
		return
	}

	rawBytes, err := io.ReadAll(io.LimitReader(file, maxUploadBytes))
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取上传文件失败")
		return
	}
	content := docparse.ExtractDocumentText(fileName, rawBytes)
	if err := docparse.ValidateExtractedText(content); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	docID, err := s.deps.DB.UploadOwnerDocument(s.ownerOpenID(), fileName, content, time.Now().UnixMilli())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	triggered := false
	if err := s.deps.Node.ReindexDocuments(r.Context()); err == nil {
		triggered = true
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"ok":             true,
		"documentId":     docID,
		"name":           fileName,
		"triggeredIndex": triggered,
	})
}

func (s *Server) handleImportFeishuDocument(w http.ResponseWriter, r *http.Request) {
	var body struct {
		URL string `json:"url"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求")
		return
	}
	docURL := strings.TrimSpace(body.URL)
	if docURL == "" {
		writeError(w, http.StatusBadRequest, "请填写飞书文档链接")
		return
	}
	res, err := s.deps.Node.ImportFeishuDoc(r.Context(), docURL)
	if errors.Is(err, nodeclient.ErrOffline) {
		writeError(w, http.StatusServiceUnavailable, "Bot 当前离线，无法读取并导入飞书文档")
		return
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handlePromoteDocument(w http.ResponseWriter, r *http.Request) {
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的文档 ID")
		return
	}
	cardInfo, err := s.deps.DB.PromoteDocument(id, time.Now().UnixMilli())
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "辅助文档不存在或已提升")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	cardSynced := false
	if cardInfo.CardID != "" {
		if synced, err := s.deps.Node.SyncDocumentCard(r.Context(), cardInfo.CardID, cardInfo.Name, cardInfo.UploaderOpenID, "promoted"); err == nil {
			cardSynced = synced
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "cardSynced": cardSynced})
}

func (s *Server) handleDeleteDocument(w http.ResponseWriter, r *http.Request) {
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的文档 ID")
		return
	}
	cardInfo, err := s.deps.DB.DeleteDocument(id)
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "文档不存在")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	cardSynced := false
	if cardInfo.CardID != "" {
		if synced, err := s.deps.Node.SyncDocumentCard(r.Context(), cardInfo.CardID, cardInfo.Name, cardInfo.UploaderOpenID, "deleted"); err == nil {
			cardSynced = synced
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "cardSynced": cardSynced})
}

func (s *Server) handleReindexDocuments(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Scope string `json:"scope"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求")
		return
	}
	if body.Scope != "failed" && body.Scope != "all" {
		writeError(w, http.StatusBadRequest, `scope 必须为 "failed" 或 "all"`)
		return
	}
	queued, err := s.deps.DB.RequeueIndexJobs(body.Scope, time.Now().UnixMilli())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	triggered := false
	if queued > 0 {
		if err := s.deps.Node.ReindexDocuments(r.Context()); err == nil {
			triggered = true
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"queued":    queued,
		"triggered": triggered,
	})
}

func (s *Server) handleSyncRepos(w http.ResponseWriter, r *http.Request) {
	res, err := s.deps.Node.SyncRepositories(r.Context())
	if errors.Is(err, nodeclient.ErrOffline) {
		writeError(w, http.StatusServiceUnavailable, "Bot 当前离线，无法触发仓库同步")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleDebugSearch(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Query string `json:"query"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求")
		return
	}
	query := strings.TrimSpace(body.Query)
	if query == "" {
		writeError(w, http.StatusBadRequest, "请输入检索测试问题")
		return
	}
	res, err := s.deps.Node.DebugSearch(r.Context(), query)
	if errors.Is(err, nodeclient.ErrOffline) {
		writeError(w, http.StatusServiceUnavailable, "Bot 当前离线，无法执行检索调试")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleListConversations(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("q")
	chatType := r.URL.Query().Get("chatType")
	items, err := s.deps.DB.ListConversations(q, chatType)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"conversations": items})
}

func (s *Server) handleGetConversation(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("topicId")
	detail, err := s.deps.DB.GetConversation(topicID)
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "对话不存在")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleDeleteConversation(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("topicId")
	err := s.deps.DB.DeleteConversation(topicID)
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "对话不存在")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleBatchDeleteConversations(w http.ResponseWriter, r *http.Request) {
	var body struct {
		TopicIDs []string `json:"topicIds"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求")
		return
	}
	if len(body.TopicIDs) == 0 {
		writeError(w, http.StatusBadRequest, "topicIds 不能为空")
		return
	}
	deleted, err := s.deps.DB.BatchDeleteConversations(body.TopicIDs)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": deleted})
}

func (s *Server) handleUpdateConversationMeta(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("topicId")
	var body struct {
		Title string `json:"title"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求")
		return
	}
	err := s.deps.DB.UpdateConversationTitle(topicID, body.Title)
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "对话不存在")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleUpdateConversationSummary(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("topicId")
	var body struct {
		Summary string `json:"summary"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求")
		return
	}
	err := s.deps.DB.UpdateConversationSummary(topicID, body.Summary)
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "对话不存在")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleRebuildConversationSummary(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("topicId")
	res, err := s.deps.Node.RebuildConversationSummary(r.Context(), topicID)
	if errors.Is(err, nodeclient.ErrOffline) {
		writeError(w, http.StatusServiceUnavailable, "Bot 当前离线，无法重新生成摘要")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleUpdateConversationMessage(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("topicId")
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的消息 ID")
		return
	}
	var body struct {
		Content string `json:"content"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求")
		return
	}
	if strings.TrimSpace(body.Content) == "" {
		writeError(w, http.StatusBadRequest, "消息内容不能为空")
		return
	}
	msg, err := s.deps.DB.UpdateConversationMessage(topicID, id, body.Content)
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "消息不存在")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, msg)
}

func (s *Server) handleDeleteConversationMessage(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("topicId")
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的消息 ID")
		return
	}
	err = s.deps.DB.DeleteConversationMessage(topicID, id)
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "消息不存在")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleExtractConversation(w http.ResponseWriter, r *http.Request) {
	topicID := r.PathValue("topicId")
	res, err := s.deps.Node.ExtractConversation(r.Context(), topicID)
	if errors.Is(err, nodeclient.ErrOffline) {
		writeError(w, http.StatusServiceUnavailable, "Bot 当前离线，无法触发记忆提取")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleListEscalations(w http.ResponseWriter, r *http.Request) {
	status := strings.TrimSpace(r.URL.Query().Get("status"))
	q := r.URL.Query().Get("q")
	items, err := s.deps.DB.ListEscalations(status, q)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"escalations": items})
}

func (s *Server) handleResolveEscalation(w http.ResponseWriter, r *http.Request) {
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的上报 ID")
		return
	}
	var body struct {
		Note string `json:"note"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的 JSON 请求")
		return
	}
	err = s.deps.DB.ResolveEscalation(id, body.Note, time.Now().UnixMilli())
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "上报记录不存在")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleReopenEscalation(w http.ResponseWriter, r *http.Request) {
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的上报 ID")
		return
	}
	err = s.deps.DB.ReopenEscalation(id)
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "上报记录不存在")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDeleteEscalation(w http.ResponseWriter, r *http.Request) {
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的上报 ID")
		return
	}
	err = s.deps.DB.DeleteEscalation(id)
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "上报记录不存在")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
