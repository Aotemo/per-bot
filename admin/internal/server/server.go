package server

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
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
	s.mux.HandleFunc("POST /api/proposals/{id}/approve", s.handleApproveProposal)
	s.mux.HandleFunc("POST /api/proposals/{id}/reject", s.handleRejectProposal)
	s.mux.HandleFunc("POST /api/proposals/{id}/adopt", s.handleAdoptProposal)

	// Config
	s.mux.HandleFunc("GET /api/config", s.handleGetConfig)
	s.mux.HandleFunc("PUT /api/config", s.handleUpdateConfig)
	s.mux.HandleFunc("POST /api/config/test-connection", s.handleTestConnection)

	// Knowledge Base Documents
	s.mux.HandleFunc("GET /api/documents", s.handleListDocuments)
	s.mux.HandleFunc("GET /api/documents/{id}", s.handleGetDocument)
	s.mux.HandleFunc("POST /api/documents/upload", s.handleUploadDocument)
	s.mux.HandleFunc("POST /api/documents/{id}/promote", s.handlePromoteDocument)
	s.mux.HandleFunc("DELETE /api/documents/{id}", s.handleDeleteDocument)
	s.mux.HandleFunc("POST /api/documents/reindex", s.handleReindexDocuments)
	s.mux.HandleFunc("POST /api/repos/sync", s.handleSyncRepos)

	// Conversations
	s.mux.HandleFunc("GET /api/conversations", s.handleListConversations)
	s.mux.HandleFunc("GET /api/conversations/{topicId}", s.handleGetConversation)
	s.mux.HandleFunc("POST /api/conversations/{topicId}/extract", s.handleExtractConversation)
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
	var body struct {
		Token string `json:"token"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "无效的请求体")
		return
	}
	if !s.deps.Auth.VerifyToken(body.Token) {
		writeError(w, http.StatusUnauthorized, "访问口令不正确")
		return
	}
	s.deps.Auth.SetSessionCookie(w)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAuthLogout(w http.ResponseWriter, _ *http.Request) {
	s.deps.Auth.ClearSessionCookie(w)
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

func (s *Server) handlePromoteDocument(w http.ResponseWriter, r *http.Request) {
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的文档 ID")
		return
	}
	err = s.deps.DB.PromoteDocument(id, time.Now().UnixMilli())
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "辅助文档不存在或已提升")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDeleteDocument(w http.ResponseWriter, r *http.Request) {
	id, err := parseID(r, "id")
	if err != nil {
		writeError(w, http.StatusBadRequest, "无效的文档 ID")
		return
	}
	err = s.deps.DB.DeleteDocument(id)
	if errors.Is(err, db.ErrNotFound) {
		writeError(w, http.StatusNotFound, "文档不存在")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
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
