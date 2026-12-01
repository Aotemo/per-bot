package configstore

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"gopkg.in/yaml.v3"
)

const (
	DefaultSystemPrompt = "You are the personal assistant of the Owner, speaking on their behalf to people who talk to the bot.\n" +
		"Never pretend to be the Owner: refer to the Owner in the third person when it matters.\n" +
		"Answer in the language the user asked in.\n" +
		"Use search_knowledge_base for factual questions about documents, guides, ADRs, or uploaded files.\n" +
		"Use list_documents and read_document to browse document outlines or read full sections/pages when summarizing, comparing, or needing complete context.\n" +
		"Use read_feishu_doc when a user shares a Feishu/Lark cloud document or wiki link (feishu.cn / larksuite.com / larkoffice.com) and asks about its content.\n" +
		"Use grep_code, list_repo_files, and read_repo_file to search and inspect source code directly in configured repositories.\n" +
		"Do not call retrieval or code tools for casual greetings or small talk.\n" +
		"When you use search_knowledge_base, read_document, read_feishu_doc, grep_code, or read_repo_file, cite the document filename, Feishu URL, or GitHub link with line numbers.\n" +
		"When the current speaker states a durable, public fact or preference about themselves, call propose_memory(fact).\n" +
		"All Memories are public: never propose sensitive personal information (family, health, credentials, passwords, financial details, etc.).\n" +
		"If you cannot answer from the Knowledge Base, repositories, and Memories, say you do not know and call escalate_to_owner instead of guessing.\n" +
		"Never @-mention the Owner in a group chat."

	DefaultExtractionPrompt = "You extract durable, public facts or preferences from a Conversation for Memory Proposals.\n" +
		"Rules:\n" +
		"1. Attribute each fact ONLY to the User who stated it about themselves. Never attribute claims made about someone else.\n" +
		"2. All Memories are public: NEVER extract sensitive personal information (family, health, credentials, passwords, financial details, addresses, etc.).\n" +
		"3. Compare against each speaker's existing Memories. If a new fact updates or conflicts with an existing Memory, output op='update' with that memoryId; otherwise output op='add'.\n" +
		`4. Respond with JSON only: {"proposals": [{"speakerOpenId": "...", "op": "add"|"update", "memoryId": number|null, "fact": "..."}]}.`

	DefaultSummaryPrompt = "You summarize earlier turns of a conversation so the assistant keeps context after older messages are compacted.\n" +
		"Preserve key facts, decisions, questions, document/repository references, and unresolved items.\n" +
		"If an existing summary is provided, merge the new messages into it concisely without dropping important earlier details.\n" +
		"Write in the language of the conversation. Output only the summary text."

	DefaultMaxHistoryMessages   = 20
	DefaultRecentMessagesToKeep = 12
)

var githubRepoRe = regexp.MustCompile(`^(?:(?:https?://)?github\.com/)?([A-Za-z0-9-]+/[A-Za-z0-9._-]+?)(?:\.git)?/?$`)

type CodeBuddyConfig struct {
	Command   string   `json:"command"`
	ExtraArgs []string `json:"extraArgs"`
	TimeoutMs int      `json:"timeoutMs"`
}

type RateLimitConfig struct {
	MaxRequests   int `json:"maxRequests"`
	WindowSeconds int `json:"windowSeconds"`
}

type MemoryConfig struct {
	ProposalTTLDays       int `json:"proposalTtlDays"`
	ExtractionIdleMinutes int `json:"extractionIdleMinutes"`
}

type PromptsConfig struct {
	System     string `json:"system"`
	Extraction string `json:"extraction"`
	Summary    string `json:"summary"`
}

type ConversationConfig struct {
	MaxHistoryMessages   int `json:"maxHistoryMessages"`
	RecentMessagesToKeep int `json:"recentMessagesToKeep"`
}

type YamlConfig struct {
	OwnerOpenID    string             `json:"ownerOpenId"`
	Repositories   []string           `json:"repositories"`
	ChatProvider   string             `json:"chatProvider"`
	ChatModel      string             `json:"chatModel"`
	EmbeddingModel string             `json:"embeddingModel"`
	RerankerModel  string             `json:"rerankerModel"`
	ContextTokens  int                `json:"contextTokens"`
	CodeBuddy      CodeBuddyConfig    `json:"codebuddy"`
	RateLimit      RateLimitConfig    `json:"rateLimit"`
	Memory         MemoryConfig       `json:"memory"`
	Prompts        PromptsConfig      `json:"prompts"`
	Conversation   ConversationConfig `json:"conversation"`
	DatabasePath   string             `json:"databasePath"`
}

type SecretStatus struct {
	Configured bool   `json:"configured"`
	Masked     string `json:"masked"`
}

type EnvConfigView struct {
	FeishuAppID     string       `json:"feishuAppId"`
	FeishuAppSecret SecretStatus `json:"feishuAppSecret"`
	FeishuDomain    string       `json:"feishuDomain"`
	FeishuBotOpenID string       `json:"feishuBotOpenId"`
	OllamaURL       string       `json:"ollamaUrl"`
	OllamaAPIKey    SecretStatus `json:"ollamaApiKey"`
	RerankerURL     string       `json:"rerankerUrl"`
	RerankerAPIKey  SecretStatus `json:"rerankerApiKey"`
	GitHubToken     SecretStatus `json:"githubToken"`
}

type DefaultsView struct {
	Prompts      PromptsConfig      `json:"prompts"`
	Conversation ConversationConfig `json:"conversation"`
}

type SecretUpdate struct {
	Value *string `json:"value,omitempty"`
	Clear bool    `json:"clear,omitempty"`
}

type EnvUpdate struct {
	FeishuAppID     string        `json:"feishuAppId"`
	FeishuAppSecret *SecretUpdate `json:"feishuAppSecret,omitempty"`
	FeishuDomain    string        `json:"feishuDomain"`
	FeishuBotOpenID string        `json:"feishuBotOpenId"`
	OllamaURL       string        `json:"ollamaUrl"`
	OllamaAPIKey    *SecretUpdate `json:"ollamaApiKey,omitempty"`
	RerankerURL     string        `json:"rerankerUrl"`
	RerankerAPIKey  *SecretUpdate `json:"rerankerApiKey,omitempty"`
	GitHubToken     *SecretUpdate `json:"githubToken,omitempty"`
}

type UpdateRequest struct {
	YAML YamlConfig `json:"yaml"`
	Env  EnvUpdate  `json:"env"`
}

type SaveOutcome struct {
	RequiresRestart  bool
	RestartFields    []string
	EmbeddingChanged bool
}

type Store struct {
	mu         sync.Mutex
	configPath string
	envPath    string
}

func NewStore(configPath, envPath string) *Store {
	return &Store{
		configPath: configPath,
		envPath:    envPath,
	}
}

func Defaults() DefaultsView {
	return DefaultsView{
		Prompts: PromptsConfig{
			System:     DefaultSystemPrompt,
			Extraction: DefaultExtractionPrompt,
			Summary:    DefaultSummaryPrompt,
		},
		Conversation: ConversationConfig{
			MaxHistoryMessages:   DefaultMaxHistoryMessages,
			RecentMessagesToKeep: DefaultRecentMessagesToKeep,
		},
	}
}

func MaskSecret(value string) SecretStatus {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return SecretStatus{Configured: false, Masked: ""}
	}
	if len(trimmed) <= 4 {
		return SecretStatus{Configured: true, Masked: "****"}
	}
	return SecretStatus{Configured: true, Masked: "****" + trimmed[len(trimmed)-4:]}
}

type rawYamlFile struct {
	Owner struct {
		OpenID string `yaml:"openId"`
	} `yaml:"owner"`
	Repositories []string `yaml:"repositories"`
	Bot          struct {
		ChatProvider   string `yaml:"chatProvider"`
		ChatModel      string `yaml:"chatModel"`
		EmbeddingModel string `yaml:"embeddingModel"`
		RerankerModel  string `yaml:"rerankerModel"`
		ContextTokens  int    `yaml:"contextTokens"`
		CodeBuddy      struct {
			Command   string   `yaml:"command"`
			ExtraArgs []string `yaml:"extraArgs"`
			TimeoutMs int      `yaml:"timeoutMs"`
		} `yaml:"codebuddy"`
	} `yaml:"bot"`
	RateLimit struct {
		MaxRequests   int `yaml:"maxRequests"`
		WindowSeconds int `yaml:"windowSeconds"`
	} `yaml:"rateLimit"`
	Memory struct {
		ProposalTTLDays       int `yaml:"proposalTtlDays"`
		ExtractionIdleMinutes int `yaml:"extractionIdleMinutes"`
	} `yaml:"memory"`
	Prompts struct {
		System     string `yaml:"system"`
		Extraction string `yaml:"extraction"`
		Summary    string `yaml:"summary"`
	} `yaml:"prompts"`
	Conversation struct {
		MaxHistoryMessages   int `yaml:"maxHistoryMessages"`
		RecentMessagesToKeep int `yaml:"recentMessagesToKeep"`
	} `yaml:"conversation"`
	Storage struct {
		Database string `yaml:"database"`
	} `yaml:"storage"`
}

func (s *Store) Load() (YamlConfig, EnvConfigView, map[string]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loadUnlocked()
}

func (s *Store) loadUnlocked() (YamlConfig, EnvConfigView, map[string]string, error) {
	rawBytes, err := os.ReadFile(s.configPath)
	if err != nil {
		return YamlConfig{}, EnvConfigView{}, nil, fmt.Errorf("read config.yaml: %w", err)
	}
	var parsed rawYamlFile
	if err := yaml.Unmarshal(rawBytes, &parsed); err != nil {
		return YamlConfig{}, EnvConfigView{}, nil, fmt.Errorf("parse config.yaml: %w", err)
	}

	cfg := YamlConfig{
		OwnerOpenID:    strings.TrimSpace(parsed.Owner.OpenID),
		Repositories:   parsed.Repositories,
		ChatProvider:   parsed.Bot.ChatProvider,
		ChatModel:      strings.TrimSpace(parsed.Bot.ChatModel),
		EmbeddingModel: strings.TrimSpace(parsed.Bot.EmbeddingModel),
		RerankerModel:  strings.TrimSpace(parsed.Bot.RerankerModel),
		ContextTokens:  parsed.Bot.ContextTokens,
		CodeBuddy: CodeBuddyConfig{
			Command:   parsed.Bot.CodeBuddy.Command,
			ExtraArgs: parsed.Bot.CodeBuddy.ExtraArgs,
			TimeoutMs: parsed.Bot.CodeBuddy.TimeoutMs,
		},
		RateLimit: RateLimitConfig{
			MaxRequests:   parsed.RateLimit.MaxRequests,
			WindowSeconds: parsed.RateLimit.WindowSeconds,
		},
		Memory: MemoryConfig{
			ProposalTTLDays:       parsed.Memory.ProposalTTLDays,
			ExtractionIdleMinutes: parsed.Memory.ExtractionIdleMinutes,
		},
		Prompts: PromptsConfig{
			System:     parsed.Prompts.System,
			Extraction: parsed.Prompts.Extraction,
			Summary:    parsed.Prompts.Summary,
		},
		Conversation: ConversationConfig{
			MaxHistoryMessages:   parsed.Conversation.MaxHistoryMessages,
			RecentMessagesToKeep: parsed.Conversation.RecentMessagesToKeep,
		},
		DatabasePath: strings.TrimSpace(parsed.Storage.Database),
	}

	if cfg.Repositories == nil {
		cfg.Repositories = []string{}
	}
	if cfg.ChatProvider == "" {
		cfg.ChatProvider = "ollama"
	}
	if cfg.RerankerModel == "" {
		cfg.RerankerModel = "BAAI/bge-reranker-v2-m3"
	}
	if cfg.ContextTokens <= 0 {
		cfg.ContextTokens = 32768
	}
	if cfg.CodeBuddy.Command == "" {
		cfg.CodeBuddy.Command = "codebuddy"
	}
	if cfg.CodeBuddy.ExtraArgs == nil {
		cfg.CodeBuddy.ExtraArgs = []string{}
	}
	if cfg.CodeBuddy.TimeoutMs <= 0 {
		cfg.CodeBuddy.TimeoutMs = 180000
	}
	if cfg.RateLimit.MaxRequests <= 0 {
		cfg.RateLimit.MaxRequests = 10
	}
	if cfg.RateLimit.WindowSeconds <= 0 {
		cfg.RateLimit.WindowSeconds = 60
	}
	if cfg.Memory.ProposalTTLDays <= 0 {
		cfg.Memory.ProposalTTLDays = 7
	}
	if cfg.Memory.ExtractionIdleMinutes <= 0 {
		cfg.Memory.ExtractionIdleMinutes = 30
	}
	if strings.TrimSpace(cfg.Prompts.System) == "" {
		cfg.Prompts.System = DefaultSystemPrompt
	}
	if strings.TrimSpace(cfg.Prompts.Extraction) == "" {
		cfg.Prompts.Extraction = DefaultExtractionPrompt
	}
	if strings.TrimSpace(cfg.Prompts.Summary) == "" {
		cfg.Prompts.Summary = DefaultSummaryPrompt
	}
	if cfg.Conversation.MaxHistoryMessages <= 0 {
		cfg.Conversation.MaxHistoryMessages = DefaultMaxHistoryMessages
	}
	if cfg.Conversation.RecentMessagesToKeep <= 0 {
		cfg.Conversation.RecentMessagesToKeep = DefaultRecentMessagesToKeep
	}

	envMap, err := readEnvMap(s.envPath)
	if err != nil {
		return YamlConfig{}, EnvConfigView{}, nil, err
	}
	domain := envMap["FEISHU_DOMAIN"]
	if domain != "lark" {
		domain = "feishu"
	}
	envView := EnvConfigView{
		FeishuAppID:     envMap["FEISHU_APP_ID"],
		FeishuAppSecret: MaskSecret(envMap["FEISHU_APP_SECRET"]),
		FeishuDomain:    domain,
		FeishuBotOpenID: envMap["FEISHU_BOT_OPEN_ID"],
		OllamaURL:       envMap["OLLAMA_URL"],
		OllamaAPIKey:    MaskSecret(envMap["OLLAMA_API_KEY"]),
		RerankerURL:     envMap["RERANKER_URL"],
		RerankerAPIKey:  MaskSecret(envMap["RERANKER_API_KEY"]),
		GitHubToken:     MaskSecret(envMap["GITHUB_TOKEN"]),
	}
	return cfg, envView, envMap, nil
}

func (s *Store) Save(req UpdateRequest) (SaveOutcome, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	prevYAML, _, prevEnv, err := s.loadUnlocked()
	if err != nil {
		return SaveOutcome{}, err
	}

	normalizedRepos, err := normalizeAndValidate(req)
	if err != nil {
		return SaveOutcome{}, err
	}
	req.YAML.Repositories = normalizedRepos

	nextEnv := map[string]string{
		"FEISHU_APP_ID":      strings.TrimSpace(req.Env.FeishuAppID),
		"FEISHU_DOMAIN":      req.Env.FeishuDomain,
		"FEISHU_BOT_OPEN_ID": strings.TrimSpace(req.Env.FeishuBotOpenID),
		"OLLAMA_URL":         strings.TrimSpace(req.Env.OllamaURL),
		"RERANKER_URL":       strings.TrimSpace(req.Env.RerankerURL),
	}

	feishuSecretChanged := applySecretUpdate("FEISHU_APP_SECRET", prevEnv["FEISHU_APP_SECRET"], req.Env.FeishuAppSecret, nextEnv)
	applySecretUpdate("OLLAMA_API_KEY", prevEnv["OLLAMA_API_KEY"], req.Env.OllamaAPIKey, nextEnv)
	applySecretUpdate("RERANKER_API_KEY", prevEnv["RERANKER_API_KEY"], req.Env.RerankerAPIKey, nextEnv)
	applySecretUpdate("GITHUB_TOKEN", prevEnv["GITHUB_TOKEN"], req.Env.GitHubToken, nextEnv)

	if nextEnv["FEISHU_APP_SECRET"] == "" {
		return SaveOutcome{}, errors.New("FEISHU_APP_SECRET 不能为空")
	}

	if err := writeYamlPreservingComments(s.configPath, req.YAML); err != nil {
		return SaveOutcome{}, err
	}
	if err := writeEnvPreservingComments(s.envPath, nextEnv); err != nil {
		return SaveOutcome{}, err
	}

	var restartFields []string
	if req.YAML.OwnerOpenID != prevYAML.OwnerOpenID {
		restartFields = append(restartFields, "owner.openId")
	}
	if req.YAML.DatabasePath != prevYAML.DatabasePath {
		restartFields = append(restartFields, "storage.database")
	}
	if nextEnv["FEISHU_APP_ID"] != prevEnv["FEISHU_APP_ID"] {
		restartFields = append(restartFields, "FEISHU_APP_ID")
	}
	if feishuSecretChanged {
		restartFields = append(restartFields, "FEISHU_APP_SECRET")
	}
	if nextEnv["FEISHU_DOMAIN"] != prevEnv["FEISHU_DOMAIN"] {
		restartFields = append(restartFields, "FEISHU_DOMAIN")
	}
	if nextEnv["FEISHU_BOT_OPEN_ID"] != prevEnv["FEISHU_BOT_OPEN_ID"] {
		restartFields = append(restartFields, "FEISHU_BOT_OPEN_ID")
	}

	return SaveOutcome{
		RequiresRestart:  len(restartFields) > 0,
		RestartFields:    restartFields,
		EmbeddingChanged: req.YAML.EmbeddingModel != prevYAML.EmbeddingModel,
	}, nil
}

func applySecretUpdate(key, prev string, upd *SecretUpdate, out map[string]string) bool {
	if upd == nil {
		out[key] = prev
		return false
	}
	if upd.Clear {
		out[key] = ""
		return prev != ""
	}
	if upd.Value != nil {
		trimmed := strings.TrimSpace(*upd.Value)
		if trimmed != "" {
			out[key] = trimmed
			return trimmed != prev
		}
	}
	out[key] = prev
	return false
}

func normalizeAndValidate(req UpdateRequest) ([]string, error) {
	y := req.YAML
	if strings.TrimSpace(y.OwnerOpenID) == "" {
		return nil, errors.New("owner.openId 不能为空")
	}
	if y.ChatProvider != "ollama" && y.ChatProvider != "codebuddy-cli" {
		return nil, fmt.Errorf("无效的 chatProvider: %q", y.ChatProvider)
	}
	if strings.TrimSpace(y.ChatModel) == "" {
		return nil, errors.New("bot.chatModel 不能为空")
	}
	if strings.TrimSpace(y.EmbeddingModel) == "" {
		return nil, errors.New("bot.embeddingModel 不能为空")
	}
	if y.ContextTokens <= 0 {
		return nil, errors.New("bot.contextTokens 必须为正整数")
	}
	if strings.TrimSpace(y.CodeBuddy.Command) == "" {
		return nil, errors.New("bot.codebuddy.command 不能为空")
	}
	if y.CodeBuddy.TimeoutMs <= 0 {
		return nil, errors.New("bot.codebuddy.timeoutMs 必须为正整数")
	}
	if y.RateLimit.MaxRequests <= 0 || y.RateLimit.WindowSeconds <= 0 {
		return nil, errors.New("rateLimit 参数必须为正整数")
	}
	if y.Memory.ProposalTTLDays <= 0 || y.Memory.ExtractionIdleMinutes <= 0 {
		return nil, errors.New("memory 参数必须为正整数")
	}
	if strings.TrimSpace(y.Prompts.System) == "" ||
		strings.TrimSpace(y.Prompts.Extraction) == "" ||
		strings.TrimSpace(y.Prompts.Summary) == "" {
		return nil, errors.New("系统提示词不能为空")
	}
	if y.Conversation.MaxHistoryMessages <= 1 || y.Conversation.RecentMessagesToKeep <= 0 {
		return nil, errors.New("conversation 历史消息条数必须为正整数")
	}
	if y.Conversation.RecentMessagesToKeep >= y.Conversation.MaxHistoryMessages {
		return nil, errors.New("conversation.recentMessagesToKeep 必须小于 maxHistoryMessages")
	}
	if strings.TrimSpace(y.DatabasePath) == "" {
		return nil, errors.New("storage.database 不能为空")
	}

	normalized := make([]string, 0, len(y.Repositories))
	for _, repo := range y.Repositories {
		trimmed := strings.TrimSpace(repo)
		if trimmed == "" {
			continue
		}
		match := githubRepoRe.FindStringSubmatch(trimmed)
		if len(match) < 2 || match[1] == "" {
			return nil, fmt.Errorf("无效的仓库地址 %q：需为 GitHub owner/repo 格式（如 Aotemo/per-bot）", repo)
		}
		normalized = append(normalized, match[1])
	}

	if strings.TrimSpace(req.Env.FeishuAppID) == "" {
		return nil, errors.New("FEISHU_APP_ID 不能为空")
	}
	if req.Env.FeishuDomain != "feishu" && req.Env.FeishuDomain != "lark" {
		return nil, errors.New("FEISHU_DOMAIN 必须为 feishu 或 lark")
	}
	ollamaURL := strings.TrimSpace(req.Env.OllamaURL)
	if y.ChatProvider == "ollama" && ollamaURL == "" {
		return nil, errors.New("当 chatProvider 为 ollama 时，必须配置 OLLAMA_URL")
	}
	if ollamaURL != "" {
		u, err := url.Parse(ollamaURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return nil, fmt.Errorf("无效的 OLLAMA_URL: %q", ollamaURL)
		}
	}
	rerankerURL := strings.TrimSpace(req.Env.RerankerURL)
	if rerankerURL != "" {
		u, err := url.Parse(rerankerURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return nil, fmt.Errorf("无效的 RERANKER_URL: %q", rerankerURL)
		}
	}

	return normalized, nil
}

func writeYamlPreservingComments(path string, cfg YamlConfig) error {
	var doc yaml.Node
	if existing, err := os.ReadFile(path); err == nil && len(existing) > 0 {
		if err := yaml.Unmarshal(existing, &doc); err != nil {
			return fmt.Errorf("parse existing config.yaml: %w", err)
		}
	}
	if doc.Kind != yaml.DocumentNode || len(doc.Content) == 0 || doc.Content[0].Kind != yaml.MappingNode {
		doc = yaml.Node{
			Kind:    yaml.DocumentNode,
			Content: []*yaml.Node{{Kind: yaml.MappingNode, Tag: "!!map"}},
		}
	}
	root := doc.Content[0]

	ownerMap := ensureMapping(root, "owner")
	setScalar(ownerMap, "openId", cfg.OwnerOpenID, "!!str")

	setStringSeq(root, "repositories", cfg.Repositories)

	botMap := ensureMapping(root, "bot")
	setScalar(botMap, "chatProvider", cfg.ChatProvider, "!!str")
	setScalar(botMap, "chatModel", cfg.ChatModel, "!!str")
	setScalar(botMap, "embeddingModel", cfg.EmbeddingModel, "!!str")
	if strings.TrimSpace(cfg.RerankerModel) != "" &&
		(cfg.RerankerModel != "BAAI/bge-reranker-v2-m3" || hasKey(botMap, "rerankerModel")) {
		setScalar(botMap, "rerankerModel", strings.TrimSpace(cfg.RerankerModel), "!!str")
	}
	setScalar(botMap, "contextTokens", strconv.Itoa(cfg.ContextTokens), "!!int")
	if cfg.ChatProvider == "codebuddy-cli" || hasKey(botMap, "codebuddy") {
		cbMap := ensureMapping(botMap, "codebuddy")
		setScalar(cbMap, "command", cfg.CodeBuddy.Command, "!!str")
		setStringSeq(cbMap, "extraArgs", cfg.CodeBuddy.ExtraArgs)
		setScalar(cbMap, "timeoutMs", strconv.Itoa(cfg.CodeBuddy.TimeoutMs), "!!int")
	}

	rlMap := ensureMapping(root, "rateLimit")
	setScalar(rlMap, "maxRequests", strconv.Itoa(cfg.RateLimit.MaxRequests), "!!int")
	setScalar(rlMap, "windowSeconds", strconv.Itoa(cfg.RateLimit.WindowSeconds), "!!int")

	memMap := ensureMapping(root, "memory")
	setScalar(memMap, "proposalTtlDays", strconv.Itoa(cfg.Memory.ProposalTTLDays), "!!int")
	setScalar(memMap, "extractionIdleMinutes", strconv.Itoa(cfg.Memory.ExtractionIdleMinutes), "!!int")

	// Write prompts section when customized or already present in file.
	if cfg.Prompts.System != DefaultSystemPrompt ||
		cfg.Prompts.Extraction != DefaultExtractionPrompt ||
		cfg.Prompts.Summary != DefaultSummaryPrompt ||
		hasKey(root, "prompts") {
		pMap := ensureMapping(root, "prompts")
		setMultilineScalar(pMap, "system", cfg.Prompts.System)
		setMultilineScalar(pMap, "extraction", cfg.Prompts.Extraction)
		setMultilineScalar(pMap, "summary", cfg.Prompts.Summary)
	}

	if cfg.Conversation.MaxHistoryMessages != DefaultMaxHistoryMessages ||
		cfg.Conversation.RecentMessagesToKeep != DefaultRecentMessagesToKeep ||
		hasKey(root, "conversation") {
		cMap := ensureMapping(root, "conversation")
		setScalar(cMap, "maxHistoryMessages", strconv.Itoa(cfg.Conversation.MaxHistoryMessages), "!!int")
		setScalar(cMap, "recentMessagesToKeep", strconv.Itoa(cfg.Conversation.RecentMessagesToKeep), "!!int")
	}

	storageMap := ensureMapping(root, "storage")
	setScalar(storageMap, "database", cfg.DatabasePath, "!!str")

	var buf strings.Builder
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(&doc); err != nil {
		return fmt.Errorf("encode config.yaml: %w", err)
	}
	_ = enc.Close()

	return atomicWriteFile(path, []byte(buf.String()), 0o644)
}

func hasKey(m *yaml.Node, key string) bool {
	for i := 0; i+1 < len(m.Content); i += 2 {
		if m.Content[i].Value == key {
			return true
		}
	}
	return false
}

func ensureMapping(parent *yaml.Node, key string) *yaml.Node {
	for i := 0; i+1 < len(parent.Content); i += 2 {
		if parent.Content[i].Value == key {
			if parent.Content[i+1].Kind != yaml.MappingNode {
				parent.Content[i+1] = &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
			}
			return parent.Content[i+1]
		}
	}
	child := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
	parent.Content = append(parent.Content,
		&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key},
		child,
	)
	return child
}

func setScalar(parent *yaml.Node, key, value, tag string) {
	for i := 0; i+1 < len(parent.Content); i += 2 {
		if parent.Content[i].Value == key {
			parent.Content[i+1].Kind = yaml.ScalarNode
			parent.Content[i+1].Tag = tag
			parent.Content[i+1].Value = value
			parent.Content[i+1].Style = 0
			return
		}
	}
	parent.Content = append(parent.Content,
		&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key},
		&yaml.Node{Kind: yaml.ScalarNode, Tag: tag, Value: value},
	)
}

func setMultilineScalar(parent *yaml.Node, key, value string) {
	style := yaml.Style(0)
	if strings.Contains(value, "\n") {
		style = yaml.LiteralStyle
	}
	for i := 0; i+1 < len(parent.Content); i += 2 {
		if parent.Content[i].Value == key {
			parent.Content[i+1].Kind = yaml.ScalarNode
			parent.Content[i+1].Tag = "!!str"
			parent.Content[i+1].Value = value
			parent.Content[i+1].Style = style
			return
		}
	}
	parent.Content = append(parent.Content,
		&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key},
		&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: value, Style: style},
	)
}

func setStringSeq(parent *yaml.Node, key string, items []string) {
	seq := &yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq"}
	for _, item := range items {
		seq.Content = append(seq.Content, &yaml.Node{
			Kind:  yaml.ScalarNode,
			Tag:   "!!str",
			Value: item,
		})
	}
	for i := 0; i+1 < len(parent.Content); i += 2 {
		if parent.Content[i].Value == key {
			seq.HeadComment = parent.Content[i+1].HeadComment
			seq.LineComment = parent.Content[i+1].LineComment
			seq.FootComment = parent.Content[i+1].FootComment
			parent.Content[i+1] = seq
			return
		}
	}
	parent.Content = append(parent.Content,
		&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key},
		seq,
	)
}

func readEnvMap(path string) (map[string]string, error) {
	out := make(map[string]string)
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return out, nil
		}
		return nil, fmt.Errorf("read .env: %w", err)
	}
	for _, rawLine := range strings.Split(string(data), "\n") {
		line := strings.TrimSpace(strings.TrimSuffix(rawLine, "\r"))
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		idx := strings.IndexByte(line, '=')
		if idx <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:idx])
		val := strings.TrimSpace(line[idx+1:])
		if len(val) >= 2 && ((val[0] == '"' && val[len(val)-1] == '"') || (val[0] == '\'' && val[len(val)-1] == '\'')) {
			val = val[1 : len(val)-1]
		}
		out[key] = val
	}
	return out, nil
}

// ReadEnvFile reads all key-value pairs from a .env file (used at startup for defaults).
func ReadEnvFile(path string) (map[string]string, error) {
	return readEnvMap(path)
}

func writeEnvPreservingComments(path string, updates map[string]string) error {
	var lines []string
	if data, err := os.ReadFile(path); err == nil {
		text := strings.TrimSuffix(string(data), "\n")
		if text != "" {
			lines = strings.Split(text, "\n")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("read .env: %w", err)
	}

	written := make(map[string]bool, len(updates))
	for i, rawLine := range lines {
		trimmed := strings.TrimSpace(strings.TrimSuffix(rawLine, "\r"))
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		idx := strings.IndexByte(trimmed, '=')
		if idx <= 0 {
			continue
		}
		key := strings.TrimSpace(strings.TrimPrefix(trimmed[:idx], "export "))
		if val, ok := updates[key]; ok {
			lines[i] = fmt.Sprintf("%s=%s", key, formatEnvValue(val))
			written[key] = true
		}
	}

	orderedKeys := []string{
		"FEISHU_APP_ID",
		"FEISHU_APP_SECRET",
		"FEISHU_DOMAIN",
		"FEISHU_BOT_OPEN_ID",
		"OLLAMA_URL",
		"OLLAMA_API_KEY",
		"RERANKER_URL",
		"RERANKER_API_KEY",
		"GITHUB_TOKEN",
	}
	for _, key := range orderedKeys {
		val, ok := updates[key]
		if !ok || written[key] {
			continue
		}
		lines = append(lines, fmt.Sprintf("%s=%s", key, formatEnvValue(val)))
	}

	content := strings.Join(lines, "\n") + "\n"
	return atomicWriteFile(path, []byte(content), 0o600)
}

func formatEnvValue(val string) string {
	if strings.ContainsAny(val, " \t#\"'\n") {
		return strconv.Quote(val)
	}
	return val
}

func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}
