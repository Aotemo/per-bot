package configstore

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStoreSavePreservesCommentsAndDetectsRestartAndEmbedding(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.yaml")
	envPath := filepath.Join(dir, ".env")

	if err := os.WriteFile(cfgPath, []byte(`# keep this yaml comment
owner:
  openId: ou_owner
repositories:
  - Aotemo/per-bot
bot:
  chatProvider: codebuddy-cli
  chatModel: deepseek-v4.1-flash
  embeddingModel: bge-m3
  contextTokens: 262144
storage:
  database: ./data/per_bot.db
`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(envPath, []byte(`# keep this env comment
FEISHU_APP_ID=cli_123
FEISHU_APP_SECRET=sec_original
FEISHU_DOMAIN=feishu
OLLAMA_URL=http://127.0.0.1:11434
GITHUB_TOKEN=
`), 0o600); err != nil {
		t.Fatal(err)
	}

	store := NewStore(cfgPath, envPath)
	yamlCfg, envView, _, err := store.Load()
	if err != nil {
		t.Fatal(err)
	}
	if !envView.FeishuAppSecret.Configured || envView.FeishuAppSecret.Masked != "****inal" {
		t.Fatalf("unexpected masked secret: %+v", envView.FeishuAppSecret)
	}

	yamlCfg.EmbeddingModel = "nomic-embed-text"
	yamlCfg.Repositories = []string{"https://github.com/Aotemo/per-bot.git"}
	newToken := "ghp_secret1234"
	outcome, err := store.Save(UpdateRequest{
		YAML: yamlCfg,
		Env: EnvUpdate{
			FeishuAppID:     "cli_123",
			FeishuDomain:    "feishu",
			FeishuBotOpenID: "",
			OllamaURL:       "http://127.0.0.1:11434",
			GitHubToken:     &SecretUpdate{Value: &newToken},
		},
	})
	if err != nil {
		t.Fatalf("save failed: %v", err)
	}
	if outcome.RequiresRestart {
		t.Fatalf("did not expect restart required, got %v", outcome.RestartFields)
	}
	if !outcome.EmbeddingChanged {
		t.Fatal("expected embeddingChanged=true")
	}

	rawYAML, _ := os.ReadFile(cfgPath)
	if !strings.Contains(string(rawYAML), "# keep this yaml comment") {
		t.Fatalf("expected yaml comment preserved:\n%s", string(rawYAML))
	}
	rawEnv, _ := os.ReadFile(envPath)
	if !strings.Contains(string(rawEnv), "# keep this env comment") ||
		!strings.Contains(string(rawEnv), "FEISHU_APP_SECRET=sec_original") ||
		!strings.Contains(string(rawEnv), "GITHUB_TOKEN=ghp_secret1234") {
		t.Fatalf("unexpected .env output:\n%s", string(rawEnv))
	}
}
