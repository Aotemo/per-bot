package nodeclient

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

var ErrOffline = errors.New("per_bot is offline")

type Client struct {
	baseURL string
	secret  string
	fast    *http.Client
	slow    *http.Client
}

type HealthResponse struct {
	OK             bool   `json:"ok"`
	ChatProvider   string `json:"chatProvider"`
	ChatModel      string `json:"chatModel"`
	EmbeddingModel string `json:"embeddingModel"`
	QueueDepth     int    `json:"queueDepth"`
	TickRunning    bool   `json:"tickRunning"`
	LastTickAt     *int64 `json:"lastTickAt"`
}

type ReloadResponse struct {
	OK             bool   `json:"ok"`
	ChatProvider   string `json:"chatProvider"`
	ChatModel      string `json:"chatModel"`
	EmbeddingModel string `json:"embeddingModel"`
	Error          string `json:"error,omitempty"`
}

type SyncCardResponse struct {
	OK     bool `json:"ok"`
	Synced bool `json:"synced"`
}

type RepoSyncFailure struct {
	Repo  string `json:"repo"`
	Error string `json:"error"`
}

type RepoSyncResponse struct {
	OK       bool              `json:"ok"`
	Synced   []string          `json:"synced"`
	Failures []RepoSyncFailure `json:"failures"`
}

type ExtractResponse struct {
	OK               bool `json:"ok"`
	ProposalsCreated int  `json:"proposalsCreated"`
}

type TestConnectionRequest struct {
	Target         string `json:"target"`
	OllamaURL      string `json:"ollamaUrl,omitempty"`
	OllamaAPIKey   string `json:"ollamaApiKey,omitempty"`
	RerankerURL    string `json:"rerankerUrl,omitempty"`
	RerankerAPIKey string `json:"rerankerApiKey,omitempty"`
	RerankerModel  string `json:"rerankerModel,omitempty"`
	GitHubToken    string `json:"githubToken,omitempty"`
	Repository     string `json:"repository,omitempty"`
}

type TestConnectionResponse struct {
	OK        bool   `json:"ok"`
	Message   string `json:"message"`
	LatencyMs int64  `json:"latencyMs"`
}

type DebugHitItem struct {
	ChunkID     int64   `json:"chunkId"`
	DocumentID  int64   `json:"documentId"`
	Kind        string  `json:"kind"`
	Name        string  `json:"name"`
	SectionPath *string `json:"sectionPath"`
	StartLine   int     `json:"startLine"`
	EndLine     int     `json:"endLine"`
	Score       float64 `json:"score"`
	Citation    string  `json:"citation"`
	Content     string  `json:"content"`
}

type DebugSearchResponse struct {
	OK                 bool           `json:"ok"`
	Query              string         `json:"query"`
	FtsQuery           *string        `json:"ftsQuery"`
	EmbedAvailable     bool           `json:"embedAvailable"`
	RerankerConfigured bool           `json:"rerankerConfigured"`
	RerankerUsed       bool           `json:"rerankerUsed"`
	LatencyMs          int64          `json:"latencyMs"`
	VectorHits         []DebugHitItem `json:"vectorHits"`
	FtsHits            []DebugHitItem `json:"ftsHits"`
	RrfCandidates      []DebugHitItem `json:"rrfCandidates"`
	RerankedHits       []DebugHitItem `json:"rerankedHits"`
	FinalHits          []DebugHitItem `json:"finalHits"`
}

func New(port int, secret string) *Client {
	return NewWithBaseURL(fmt.Sprintf("http://127.0.0.1:%d", port), secret)
}

func NewWithBaseURL(baseURL, secret string) *Client {
	return &Client{
		baseURL: strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		secret:  strings.TrimSpace(secret),
		fast:    &http.Client{Timeout: 2 * time.Second},
		slow:    &http.Client{Timeout: 120 * time.Second},
	}
}

func (c *Client) do(ctx context.Context, client *http.Client, method, path string, reqBody any, out any) error {
	var bodyReader io.Reader
	if reqBody != nil {
		encoded, err := json.Marshal(reqBody)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(encoded)
	}

	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, bodyReader)
	if err != nil {
		return err
	}
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.secret != "" {
		req.Header.Set("X-Internal-Secret", c.secret)
	}

	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrOffline, err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	if err != nil {
		return err
	}

	if resp.StatusCode >= 400 {
		var errPayload struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &errPayload) == nil && errPayload.Error != "" {
			return errors.New(errPayload.Error)
		}
		return fmt.Errorf("internal api returned HTTP %d", resp.StatusCode)
	}

	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return err
		}
	}
	return nil
}

func (c *Client) Health(ctx context.Context) (*HealthResponse, error) {
	var res HealthResponse
	if err := c.do(ctx, c.fast, http.MethodGet, "/internal/health", nil, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (c *Client) ReloadConfig(ctx context.Context) (*ReloadResponse, error) {
	var res ReloadResponse
	if err := c.do(ctx, c.slow, http.MethodPost, "/internal/reload-config", nil, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (c *Client) SyncProposalCard(ctx context.Context, proposalID int64) (bool, error) {
	var res SyncCardResponse
	path := fmt.Sprintf("/internal/proposals/%d/sync-card", proposalID)
	if err := c.do(ctx, c.slow, http.MethodPost, path, nil, &res); err != nil {
		return false, err
	}
	return res.Synced, nil
}

func (c *Client) SyncRepositories(ctx context.Context) (*RepoSyncResponse, error) {
	var res RepoSyncResponse
	if err := c.do(ctx, c.slow, http.MethodPost, "/internal/repos/sync", nil, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (c *Client) ReindexDocuments(ctx context.Context) error {
	return c.do(ctx, c.slow, http.MethodPost, "/internal/documents/reindex", nil, nil)
}

type RebuildSummaryResponse struct {
	OK                    bool    `json:"ok"`
	Summary               *string `json:"summary"`
	SummaryUntilMessageID *int64  `json:"summaryUntilMessageId"`
}

func (c *Client) ExtractConversation(ctx context.Context, topicID string) (*ExtractResponse, error) {
	var res ExtractResponse
	path := fmt.Sprintf("/internal/conversations/%s/extract", url.PathEscape(topicID))
	if err := c.do(ctx, c.slow, http.MethodPost, path, nil, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (c *Client) RebuildConversationSummary(ctx context.Context, topicID string) (*RebuildSummaryResponse, error) {
	var res RebuildSummaryResponse
	path := fmt.Sprintf("/internal/conversations/%s/rebuild-summary", url.PathEscape(topicID))
	if err := c.do(ctx, c.slow, http.MethodPost, path, nil, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (c *Client) TestConnection(ctx context.Context, req TestConnectionRequest) (*TestConnectionResponse, error) {
	var res TestConnectionResponse
	if err := c.do(ctx, c.slow, http.MethodPost, "/internal/test-connection", req, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (c *Client) DebugSearch(ctx context.Context, query string) (*DebugSearchResponse, error) {
	var res DebugSearchResponse
	payload := map[string]string{"query": query}
	if err := c.do(ctx, c.slow, http.MethodPost, "/internal/knowledge/search-debug", payload, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

type ImportFeishuDocResponse struct {
	OK         bool   `json:"ok"`
	DocumentID int64  `json:"documentId"`
	Name       string `json:"name"`
	Title      string `json:"title"`
	URL        string `json:"url"`
	Kind       string `json:"kind"`
}

func (c *Client) ImportFeishuDoc(ctx context.Context, docURL string) (*ImportFeishuDocResponse, error) {
	var res ImportFeishuDocResponse
	payload := map[string]string{"url": docURL}
	if err := c.do(ctx, c.slow, http.MethodPost, "/internal/documents/import-feishu", payload, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (c *Client) SyncDocumentCard(ctx context.Context, cardID, name, uploaderOpenID, action string) (bool, error) {
	var res SyncCardResponse
	payload := map[string]string{
		"cardId":         cardID,
		"name":           name,
		"uploaderOpenId": uploaderOpenID,
		"action":         action,
	}
	if err := c.do(ctx, c.slow, http.MethodPost, "/internal/documents/sync-card", payload, &res); err != nil {
		return false, err
	}
	return res.Synced, nil
}
