import {
  AlertTriangle,
  CheckCircle2,
  PlugZap,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api/client";
import type { ConfigResponse, SecretStatus, SecretUpdate, TestConnectionResult } from "../types/api";
import { formatRelativeTime } from "../utils/format";

type SecretDraft = {
  value: string;
  clear: boolean;
};

function SecretInput({
  label,
  status,
  draft,
  onChange,
  placeholder,
  hint,
}: {
  label: string;
  status: SecretStatus;
  draft: SecretDraft;
  onChange: (next: SecretDraft) => void;
  placeholder: string;
  hint?: string;
}) {
  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <label className="text-xs font-medium text-zinc-700 dark:text-zinc-300">{label}</label>
        <div className="flex items-center gap-2 text-[11px]">
          {draft.clear ? (
            <span className="text-rose-600 dark:text-rose-400">保存后将清空</span>
          ) : status.configured ? (
            <span className="font-mono text-emerald-600 dark:text-emerald-400">
              已配置 ({status.masked})
            </span>
          ) : (
            <span className="text-zinc-400">未配置</span>
          )}
          {status.configured && (
            <button
              type="button"
              onClick={() => onChange({ value: "", clear: !draft.clear })}
              className="text-zinc-500 underline hover:text-zinc-900 dark:hover:text-zinc-200"
            >
              {draft.clear ? "撤销清空" : "清空"}
            </button>
          )}
        </div>
      </div>
      <input
        type="password"
        disabled={draft.clear}
        value={draft.value}
        onChange={(e) => onChange({ value: e.target.value, clear: false })}
        placeholder={status.configured ? "留空表示保持原值不变" : placeholder}
        className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-zinc-900 disabled:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-950 dark:disabled:bg-zinc-900"
      />
      {hint && <p className="mt-1 text-[11px] text-zinc-400">{hint}</p>}
    </div>
  );
}

function buildSecretUpdate(draft: SecretDraft): SecretUpdate | undefined {
  if (draft.clear) return { clear: true };
  if (draft.value.trim()) return { value: draft.value.trim() };
  return undefined;
}

export function ConfigPage({
  botOnline,
  onNotify,
  onStatusChanged,
  onDirtyChange,
}: {
  botOnline: boolean;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
  onStatusChanged: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [original, setOriginal] = useState<ConfigResponse | null>(null);
  const [yamlDraft, setYamlDraft] = useState<ConfigResponse["yaml"] | null>(null);
  const [envDraft, setEnvDraft] = useState<{
    feishuAppId: string;
    feishuDomain: "feishu" | "lark";
    feishuBotOpenId: string;
    ollamaUrl: string;
    rerankerUrl: string;
  } | null>(null);
  const [secrets, setSecrets] = useState<{
    feishuAppSecret: SecretDraft;
    ollamaApiKey: SecretDraft;
    rerankerApiKey: SecretDraft;
    githubToken: SecretDraft;
  }>({
    feishuAppSecret: { value: "", clear: false },
    ollamaApiKey: { value: "", clear: false },
    rerankerApiKey: { value: "", clear: false },
    githubToken: { value: "", clear: false },
  });
  const [newRepo, setNewRepo] = useState("");
  const [extraArgsText, setExtraArgsText] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestConnectionResult>>({});
  const [reindexPromptOpen, setReindexPromptOpen] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [syncingRepos, setSyncingRepos] = useState(false);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getConfig();
      setOriginal(res);
      setYamlDraft(structuredClone(res.yaml));
      setEnvDraft({
        feishuAppId: res.env.feishuAppId,
        feishuDomain: res.env.feishuDomain,
        feishuBotOpenId: res.env.feishuBotOpenId,
        ollamaUrl: res.env.ollamaUrl,
        rerankerUrl: res.env.rerankerUrl,
      });
      setExtraArgsText(res.yaml.codebuddy.extraArgs.join(" "));
      setSecrets({
        feishuAppSecret: { value: "", clear: false },
        ollamaApiKey: { value: "", clear: false },
        rerankerApiKey: { value: "", clear: false },
        githubToken: { value: "", clear: false },
      });
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "加载配置失败");
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const parsedExtraArgs = extraArgsText
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const currentYaml: ConfigResponse["yaml"] | null = yamlDraft
    ? {
        ...yamlDraft,
        codebuddy: {
          ...yamlDraft.codebuddy,
          extraArgs: parsedExtraArgs,
        },
      }
    : null;

  const isDirty = Boolean(
    original &&
      currentYaml &&
      envDraft &&
      (JSON.stringify(currentYaml) !== JSON.stringify(original.yaml) ||
        envDraft.feishuAppId !== original.env.feishuAppId ||
        envDraft.feishuDomain !== original.env.feishuDomain ||
        envDraft.feishuBotOpenId !== original.env.feishuBotOpenId ||
        envDraft.ollamaUrl !== original.env.ollamaUrl ||
        envDraft.rerankerUrl !== original.env.rerankerUrl ||
        secrets.feishuAppSecret.clear ||
        secrets.feishuAppSecret.value.trim() !== "" ||
        secrets.ollamaApiKey.clear ||
        secrets.ollamaApiKey.value.trim() !== "" ||
        secrets.rerankerApiKey.clear ||
        secrets.rerankerApiKey.value.trim() !== "" ||
        secrets.githubToken.clear ||
        secrets.githubToken.value.trim() !== ""),
  );

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => onDirtyChange?.(false);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    if (!isDirty) return;
    function handleBeforeUnload(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = "";
    }
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [isDirty]);

  if (loading || !original || !yamlDraft || !currentYaml || !envDraft) {
    return <div className="p-8 text-center text-sm text-zinc-400">加载配置中...</div>;
  }

  async function handleSave() {
    if (!envDraft || !currentYaml) return;
    setSaving(true);
    try {
      const res = await api.updateConfig({
        yaml: currentYaml,
        env: {
          feishuAppId: envDraft.feishuAppId.trim(),
          feishuAppSecret: buildSecretUpdate(secrets.feishuAppSecret),
          feishuDomain: envDraft.feishuDomain,
          feishuBotOpenId: envDraft.feishuBotOpenId.trim(),
          ollamaUrl: envDraft.ollamaUrl.trim(),
          ollamaApiKey: buildSecretUpdate(secrets.ollamaApiKey),
          rerankerUrl: envDraft.rerankerUrl.trim(),
          rerankerApiKey: buildSecretUpdate(secrets.rerankerApiKey),
          githubToken: buildSecretUpdate(secrets.githubToken),
        },
      });
      if (res.requiresRestart) {
        onNotify(
          "info",
          `配置已保存。涉及重启生效项（${res.restartFields.join("、")}），请重启 Bot 后生效。`,
        );
      } else if (res.hotReloaded) {
        onNotify("success", "配置已保存并热更新生效");
      } else if (res.hotReloadError) {
        onNotify("info", `配置已落盘，热更新提示：${res.hotReloadError}`);
      } else {
        onNotify("success", "配置已保存（Bot 离线，下次启动自动生效）");
      }
      if (res.embeddingChanged) {
        setReindexPromptOpen(true);
      }
      await loadConfig();
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "保存配置失败");
    } finally {
      setSaving(false);
    }
  }

  async function handleTest(target: "chat" | "ollama" | "reranker" | "github") {
    if (!envDraft || !currentYaml) return;
    if (target === "chat" && isDirty) {
      onNotify("info", "注意：测试对话模型将检测当前已生效配置，如需测试新修改的模型请先保存。");
    }
    setTesting(target);
    try {
      const res = await api.testConnection({
        target,
        ...(target === "ollama" && envDraft.ollamaUrl.trim()
          ? { ollamaUrl: envDraft.ollamaUrl.trim() }
          : {}),
        ...(target === "ollama" && secrets.ollamaApiKey.value.trim()
          ? { ollamaApiKey: secrets.ollamaApiKey.value.trim() }
          : {}),
        ...(target === "reranker" && envDraft.rerankerUrl.trim()
          ? { rerankerUrl: envDraft.rerankerUrl.trim() }
          : {}),
        ...(target === "reranker" && secrets.rerankerApiKey.value.trim()
          ? { rerankerApiKey: secrets.rerankerApiKey.value.trim() }
          : {}),
        ...(target === "reranker" && currentYaml.rerankerModel.trim()
          ? { rerankerModel: currentYaml.rerankerModel.trim() }
          : {}),
        ...(target === "github" && secrets.githubToken.value.trim()
          ? { githubToken: secrets.githubToken.value.trim() }
          : {}),
        ...(target === "github" && currentYaml.repositories[0]
          ? { repository: currentYaml.repositories[0] }
          : {}),
      });
      setTestResults((prev) => ({ ...prev, [target]: res }));
      onNotify(res.ok ? "success" : "error", `${res.message} (${res.latencyMs}ms)`);
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "连通性测试失败");
    } finally {
      setTesting(null);
    }
  }

  async function handleRebuildAllIndexes() {
    setReindexing(true);
    try {
      const res = await api.reindexDocuments("all");
      setReindexPromptOpen(false);
      onNotify(
        "success",
        `已为全部 ${res.queued} 篇文档重新入队索引${res.triggered ? "并开始后台构建" : ""}`,
      );
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "触发全量重建失败");
    } finally {
      setReindexing(false);
    }
  }

  async function handleSyncReposNow() {
    setSyncingRepos(true);
    try {
      const res = await api.syncRepos();
      onNotify(
        res.failures.length === 0 ? "success" : "error",
        res.failures.length === 0
          ? `已同步 ${res.synced.length} 个仓库`
          : `部分仓库同步失败：${res.failures[0]?.error ?? ""}`,
      );
      await loadConfig();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "仓库同步失败");
    } finally {
      setSyncingRepos(false);
    }
  }

  function addRepository() {
    const repo = newRepo.trim();
    if (!repo) return;
    if (yamlDraft && !yamlDraft.repositories.includes(repo)) {
      setYamlDraft({ ...yamlDraft, repositories: [...yamlDraft.repositories, repo] });
    }
    setNewRepo("");
  }

  const syncMap = new Map(original.repoSyncStates.map((r) => [r.repoName, r]));

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-6 pb-24">
      {/* Section 1: Chat Model & Provider */}
      <section className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900/50">
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold">模型与提供方</h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              配置对话模型与上下文窗口，保存后立即热更新生效
            </p>
          </div>
          <button
            type="button"
            disabled={!botOnline || testing !== null}
            onClick={() => handleTest("chat")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            <PlugZap className="h-3.5 w-3.5" />
            <span>{testing === "chat" ? "测试中..." : "测试对话模型"}</span>
          </button>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              对话提供方 (chatProvider)
            </label>
            <select
              value={yamlDraft.chatProvider}
              onChange={(e) =>
                setYamlDraft({
                  ...yamlDraft,
                  chatProvider: e.target.value as "ollama" | "codebuddy-cli",
                })
              }
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
            >
              <option value="ollama">ollama</option>
              <option value="codebuddy-cli">codebuddy-cli</option>
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              对话模型 (chatModel)
            </label>
            <input
              type="text"
              value={yamlDraft.chatModel}
              onChange={(e) => setYamlDraft({ ...yamlDraft, chatModel: e.target.value })}
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-sm outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              上下文窗口 Tokens (contextTokens)
            </label>
            <input
              type="number"
              min={1024}
              value={yamlDraft.contextTokens}
              onChange={(e) =>
                setYamlDraft({
                  ...yamlDraft,
                  contextTokens: Number.parseInt(e.target.value, 10) || 0,
                })
              }
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-sm outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              Embedding 模型 (embeddingModel)
            </label>
            <input
              type="text"
              value={yamlDraft.embeddingModel}
              onChange={(e) => setYamlDraft({ ...yamlDraft, embeddingModel: e.target.value })}
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-sm outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
            />
            <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">
              修改 Embedding 模型后建议一键重建全部知识库文档向量索引
            </p>
          </div>
          <div className="sm:col-span-2">
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              重排模型 (rerankerModel)
            </label>
            <input
              type="text"
              value={yamlDraft.rerankerModel}
              onChange={(e) => setYamlDraft({ ...yamlDraft, rerankerModel: e.target.value })}
              placeholder="BAAI/bge-reranker-v2-m3"
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-sm outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
            />
            <p className="mt-1 text-[11px] text-zinc-400">
              在下方配置 RERANKER_URL 后自动启用二阶段 Cross-Encoder 重排，不可用时自动降级回 RRF
            </p>
          </div>
        </div>

        {yamlDraft.chatProvider === "codebuddy-cli" && (
          <div className="mt-4 grid gap-4 rounded-lg border border-zinc-200 bg-zinc-50/70 p-4 sm:grid-cols-3 dark:border-zinc-800 dark:bg-zinc-950/50">
            <div>
              <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                CodeBuddy 命令
              </label>
              <input
                type="text"
                value={yamlDraft.codebuddy.command}
                onChange={(e) =>
                  setYamlDraft({
                    ...yamlDraft,
                    codebuddy: { ...yamlDraft.codebuddy, command: e.target.value },
                  })
                }
                className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                额外参数 (空格分隔)
              </label>
              <input
                type="text"
                value={extraArgsText}
                onChange={(e) => setExtraArgsText(e.target.value)}
                placeholder="--effort low"
                className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                超时时间 (ms)
              </label>
              <input
                type="number"
                min={1000}
                value={yamlDraft.codebuddy.timeoutMs}
                onChange={(e) =>
                  setYamlDraft({
                    ...yamlDraft,
                    codebuddy: {
                      ...yamlDraft.codebuddy,
                      timeoutMs: Number.parseInt(e.target.value, 10) || 0,
                    },
                  })
                }
                className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
          </div>
        )}

        {testResults.chat && (
          <p
            className={`mt-3 flex items-center gap-1.5 text-xs ${
              testResults.chat.ok
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-rose-600 dark:text-rose-400"
            }`}
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            {testResults.chat.message} ({testResults.chat.latencyMs}ms)
          </p>
        )}
      </section>

      {/* Section 2: GitHub Repositories */}
      <section className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900/50">
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold">知识库 GitHub 仓库</h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              格式为 owner/repo（或完整 GitHub URL），热更新生效
            </p>
          </div>
          <button
            type="button"
            disabled={!botOnline || syncingRepos}
            onClick={handleSyncReposNow}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncingRepos ? "animate-spin" : ""}`} />
            <span>立即同步</span>
          </button>
        </div>

        <div className="space-y-2">
          {yamlDraft.repositories.map((repo, idx) => {
            const sync = syncMap.get(repo);
            return (
              <div
                key={`${repo}-${idx}`}
                className="flex items-center justify-between rounded-lg border border-zinc-200 px-3 py-2 text-xs dark:border-zinc-800"
              >
                <div className="flex items-center gap-2">
                  <span className="font-mono font-medium">{repo}</span>
                  {sync && (
                    <span className="text-zinc-400">
                      ({sync.branch}) · 最近同步 {formatRelativeTime(sync.lastSyncedAt)}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setYamlDraft({
                      ...yamlDraft,
                      repositories: yamlDraft.repositories.filter((_, i) => i !== idx),
                    })
                  }
                  className="rounded p-1 text-zinc-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/60"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
          <div className="flex gap-2 pt-1">
            <input
              type="text"
              value={newRepo}
              onChange={(e) => setNewRepo(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addRepository();
                }
              }}
              placeholder="例如 Aotemo/per-bot"
              className="flex-1 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 font-mono text-xs outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
            />
            <button
              type="button"
              onClick={addRepository}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>添加</span>
            </button>
          </div>
        </div>
      </section>

      {/* Section 3: Rate Limit & Memory & Conversation */}
      <section className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900/50">
        <h2 className="mb-4 text-sm font-semibold">限流、记忆策略与对话窗口</h2>
        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              窗口内最大请求数
            </label>
            <input
              type="number"
              min={1}
              value={yamlDraft.rateLimit.maxRequests}
              onChange={(e) =>
                setYamlDraft({
                  ...yamlDraft,
                  rateLimit: {
                    ...yamlDraft.rateLimit,
                    maxRequests: Number.parseInt(e.target.value, 10) || 1,
                  },
                })
              }
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              限流时间窗口 (秒)
            </label>
            <input
              type="number"
              min={1}
              value={yamlDraft.rateLimit.windowSeconds}
              onChange={(e) =>
                setYamlDraft({
                  ...yamlDraft,
                  rateLimit: {
                    ...yamlDraft.rateLimit,
                    windowSeconds: Number.parseInt(e.target.value, 10) || 1,
                  },
                })
              }
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              记忆提议过期天数
            </label>
            <input
              type="number"
              min={1}
              value={yamlDraft.memory.proposalTtlDays}
              onChange={(e) =>
                setYamlDraft({
                  ...yamlDraft,
                  memory: {
                    ...yamlDraft.memory,
                    proposalTtlDays: Number.parseInt(e.target.value, 10) || 1,
                  },
                })
              }
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              空闲记忆提取等待 (分钟)
            </label>
            <input
              type="number"
              min={1}
              value={yamlDraft.memory.extractionIdleMinutes}
              onChange={(e) =>
                setYamlDraft({
                  ...yamlDraft,
                  memory: {
                    ...yamlDraft.memory,
                    extractionIdleMinutes: Number.parseInt(e.target.value, 10) || 1,
                  },
                })
              }
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              历史消息压缩阈值
            </label>
            <input
              type="number"
              min={2}
              value={yamlDraft.conversation.maxHistoryMessages}
              onChange={(e) =>
                setYamlDraft({
                  ...yamlDraft,
                  conversation: {
                    ...yamlDraft.conversation,
                    maxHistoryMessages: Number.parseInt(e.target.value, 10) || 2,
                  },
                })
              }
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              压缩后保留最近条数
            </label>
            <input
              type="number"
              min={1}
              value={yamlDraft.conversation.recentMessagesToKeep}
              onChange={(e) =>
                setYamlDraft({
                  ...yamlDraft,
                  conversation: {
                    ...yamlDraft.conversation,
                    recentMessagesToKeep: Number.parseInt(e.target.value, 10) || 1,
                  },
                })
              }
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
        </div>
      </section>

      {/* Section 4: System Prompts */}
      <section className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900/50">
        <div className="mb-4">
          <h2 className="text-sm font-semibold">系统提示词 (Prompts)</h2>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            自定义回复人设、记忆提取与滚动摘要指令，热更新即时生效
          </p>
        </div>

        <div className="space-y-4">
          {(
            [
              { key: "system", label: "主对话 System Prompt" },
              { key: "extraction", label: "记忆提取 Prompt" },
              { key: "summary", label: "滚动摘要 Prompt" },
            ] as const
          ).map(({ key, label }) => (
            <div key={key}>
              <div className="mb-1 flex items-center justify-between">
                <label className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                  {label}
                </label>
                <button
                  type="button"
                  onClick={() =>
                    setYamlDraft({
                      ...yamlDraft,
                      prompts: {
                        ...yamlDraft.prompts,
                        [key]: original.defaults.prompts[key],
                      },
                    })
                  }
                  className="inline-flex items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>恢复默认</span>
                </button>
              </div>
              <textarea
                rows={5}
                value={yamlDraft.prompts[key]}
                onChange={(e) =>
                  setYamlDraft({
                    ...yamlDraft,
                    prompts: { ...yamlDraft.prompts, [key]: e.target.value },
                  })
                }
                className="w-full rounded-lg border border-zinc-200 bg-white p-2.5 font-mono text-xs leading-relaxed outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
          ))}
        </div>
      </section>

      {/* Section 5: External Services & Tokens (.env hot-reloadable) */}
      <section className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900/50">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">外部服务端点与凭证 (.env)</h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              密钥保存后仅脱敏显示、不回显明文；保存后立即热更新适配器
            </p>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={!botOnline || testing !== null}
              onClick={() => handleTest("ollama")}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              <PlugZap className="h-3.5 w-3.5" />
              <span>{testing === "ollama" ? "测试中..." : "测试 Ollama"}</span>
            </button>
            <button
              type="button"
              disabled={!botOnline || testing !== null}
              onClick={() => handleTest("reranker")}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              <PlugZap className="h-3.5 w-3.5" />
              <span>{testing === "reranker" ? "测试中..." : "测试 Reranker"}</span>
            </button>
            <button
              type="button"
              disabled={!botOnline || testing !== null}
              onClick={() => handleTest("github")}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              <PlugZap className="h-3.5 w-3.5" />
              <span>{testing === "github" ? "测试中..." : "测试 GitHub"}</span>
            </button>
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              OLLAMA_URL
            </label>
            <input
              type="url"
              value={envDraft.ollamaUrl}
              onChange={(e) => setEnvDraft({ ...envDraft, ollamaUrl: e.target.value })}
              placeholder="http://127.0.0.1:11434"
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
          <SecretInput
            label="OLLAMA_API_KEY"
            status={original.env.ollamaApiKey}
            draft={secrets.ollamaApiKey}
            onChange={(next) => setSecrets({ ...secrets, ollamaApiKey: next })}
            placeholder="Bearer token（可选）"
          />
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              RERANKER_URL (bge-reranker-v2-m3)
            </label>
            <input
              type="url"
              value={envDraft.rerankerUrl}
              onChange={(e) => setEnvDraft({ ...envDraft, rerankerUrl: e.target.value })}
              placeholder="https://api.siliconflow.cn/v1/rerank 或 Kaggle代理/api/rerank"
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
          <SecretInput
            label="RERANKER_API_KEY"
            status={original.env.rerankerApiKey}
            draft={secrets.rerankerApiKey}
            onChange={(next) => setSecrets({ ...secrets, rerankerApiKey: next })}
            placeholder="Bearer token（可选）"
          />
          <div className="sm:col-span-2">
            <SecretInput
              label="GITHUB_TOKEN"
              status={original.env.githubToken}
              draft={secrets.githubToken}
              onChange={(next) => setSecrets({ ...secrets, githubToken: next })}
              placeholder="ghp_...（用于同步私有仓库）"
            />
          </div>
        </div>
      </section>

      {/* Section 6: Feishu & Core Paths (Restart required) */}
      <section className="rounded-xl border border-amber-200/80 bg-white p-5 dark:border-amber-900/50 dark:bg-zinc-900/50">
        <div className="mb-4 flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">飞书应用凭证与底层路径</h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              这些底层连接项在启动时初始化
            </p>
          </div>
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300">
            <AlertTriangle className="h-3 w-3" />
            保存后需重启 Bot 生效
          </span>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              Owner OpenID (owner.openId)
            </label>
            <input
              type="text"
              value={yamlDraft.ownerOpenId}
              onChange={(e) => setYamlDraft({ ...yamlDraft, ownerOpenId: e.target.value })}
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              SQLite 数据库路径 (storage.database)
            </label>
            <input
              type="text"
              value={yamlDraft.databasePath}
              onChange={(e) => setYamlDraft({ ...yamlDraft, databasePath: e.target.value })}
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              FEISHU_APP_ID
            </label>
            <input
              type="text"
              value={envDraft.feishuAppId}
              onChange={(e) => setEnvDraft({ ...envDraft, feishuAppId: e.target.value })}
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
          <SecretInput
            label="FEISHU_APP_SECRET"
            status={original.env.feishuAppSecret}
            draft={secrets.feishuAppSecret}
            onChange={(next) => setSecrets({ ...secrets, feishuAppSecret: next })}
            placeholder="输入新的 App Secret"
          />
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              FEISHU_DOMAIN
            </label>
            <select
              value={envDraft.feishuDomain}
              onChange={(e) =>
                setEnvDraft({ ...envDraft, feishuDomain: e.target.value as "feishu" | "lark" })
              }
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs dark:border-zinc-700 dark:bg-zinc-950"
            >
              <option value="feishu">feishu (open.feishu.cn)</option>
              <option value="lark">lark (open.larksuite.com)</option>
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              FEISHU_BOT_OPEN_ID
            </label>
            <input
              type="text"
              value={envDraft.feishuBotOpenId}
              onChange={(e) => setEnvDraft({ ...envDraft, feishuBotOpenId: e.target.value })}
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
        </div>
      </section>

      {/* Sticky Unsaved Changes Bar */}
      {isDirty && (
        <div className="fixed right-6 bottom-5 left-4 z-40 flex items-center justify-between rounded-xl border border-zinc-300 bg-white/95 px-4 py-3 shadow-lg backdrop-blur md:left-[244px] dark:border-zinc-700 dark:bg-zinc-900/95">
          <span className="text-xs font-medium text-zinc-700 dark:text-zinc-200">
            你有未保存的配置修改
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadConfig()}
              className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              放弃修改
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={handleSave}
              className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-4 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
            >
              <Save className="h-3.5 w-3.5" />
              <span>{saving ? "保存中..." : "保存并应用"}</span>
            </button>
          </div>
        </div>
      )}

      {/* Embedding Model Changed Modal */}
      {reindexPromptOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-xl border border-zinc-200 bg-white p-5 shadow-xl dark:border-zinc-800 dark:bg-zinc-900">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold">Embedding 模型已变更</h3>
              <button
                type="button"
                onClick={() => setReindexPromptOpen(false)}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mb-4 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
              旧向量分块与新 Embedding 模型维度或空间不兼容。建议立即为全部知识库文档重新生成向量索引。
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setReindexPromptOpen(false)}
                className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300"
              >
                稍后手动处理
              </button>
              <button
                type="button"
                disabled={reindexing}
                onClick={handleRebuildAllIndexes}
                className="rounded-lg bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
              >
                {reindexing ? "入队中..." : "立即全量重建索引"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
