import {
  ArrowUpCircle,
  Eye,
  FileText,
  FlaskConical,
  GitBranch,
  Link2,
  RefreshCw,
  RotateCw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { api, ApiError } from "../api/client";
import type {
  DebugHitItem,
  DocumentDetail,
  DocumentItem,
  DocumentsResponse,
  RetrievalDebugResult,
} from "../types/api";
import { formatDateTime, formatRelativeTime } from "../utils/format";

const KIND_LABELS: Record<string, { label: string; cls: string }> = {
  owner: {
    label: "Owner 文档",
    cls: "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900",
  },
  promoted: {
    label: "已提升",
    cls: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300",
  },
  supplementary: {
    label: "辅助文档",
    cls: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  },
  repository: {
    label: "仓库文件",
    cls: "bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300",
  },
};

const STATUS_LABELS: Record<string, { label: string; cls: string }> = {
  indexed: {
    label: "已索引",
    cls: "text-emerald-600 dark:text-emerald-400",
  },
  pending: {
    label: "待索引",
    cls: "text-amber-600 dark:text-amber-400",
  },
  failed: {
    label: "索引失败",
    cls: "text-rose-600 dark:text-rose-400",
  },
};

type PlaygroundStage = "final" | "reranked" | "rrf" | "vector" | "fts";

export function KnowledgePage({
  botOnline,
  onNotify,
  onStatusChanged,
}: {
  botOnline: boolean;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
  onStatusChanged: () => void;
}) {
  const [subTab, setSubTab] = useState<"documents" | "playground">("documents");
  const [kind, setKind] = useState("all");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [data, setData] = useState<DocumentsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [previewDoc, setPreviewDoc] = useState<DocumentDetail | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importUrl, setImportUrl] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Retrieval Playground state
  const [debugQuery, setDebugQuery] = useState("");
  const [debugRunning, setDebugRunning] = useState(false);
  const [debugResult, setDebugResult] = useState<RetrievalDebugResult | null>(null);
  const [debugStage, setDebugStage] = useState<PlaygroundStage>("final");

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const loadDocuments = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      try {
        const res = await api.getDocuments(
          { kind, ...(debouncedSearch ? { q: debouncedSearch } : {}) },
          signal,
        );
        setData(res);
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        onNotify("error", err instanceof ApiError ? err.message : "加载知识库失败");
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [kind, debouncedSearch, onNotify],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadDocuments(controller.signal);
    return () => controller.abort();
  }, [loadDocuments]);

  async function uploadFiles(files: File[]) {
    if (files.length === 0) return;
    setBusyAction("upload");
    let okCount = 0;
    const failed: string[] = [];
    try {
      for (const file of files) {
        try {
          await api.uploadDocument(file);
          okCount += 1;
        } catch (err) {
          failed.push(
            `${file.name} (${err instanceof ApiError ? err.message : "上传失败"})`,
          );
        }
      }
      if (okCount > 0 && failed.length === 0) {
        onNotify(
          "success",
          okCount === 1
            ? `已上传「${files[0]?.name}」并入队索引`
            : `已批量上传 ${okCount} 篇文档并入队索引`,
        );
      } else if (okCount > 0) {
        onNotify("info", `成功上传 ${okCount} 篇，失败 ${failed.length} 篇：${failed[0]}`);
      } else {
        onNotify("error", failed[0] ?? "上传失败");
      }
      await loadDocuments();
      onStatusChanged();
    } finally {
      setBusyAction(null);
    }
  }

  async function handleUploadChange(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    await uploadFiles(files);
  }

  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    if (!dragActive) setDragActive(true);
  }

  function handleDragLeave(e: DragEvent<HTMLDivElement>) {
    if (e.currentTarget.contains(e.relatedTarget as Node)) return;
    setDragActive(false);
  }

  async function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragActive(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    await uploadFiles(files);
  }

  async function handleImportFeishu(e: FormEvent) {
    e.preventDefault();
    const url = importUrl.trim();
    if (!url) return;
    setBusyAction("import");
    try {
      const res = await api.importFeishuDoc(url);
      setImportOpen(false);
      setImportUrl("");
      onNotify("success", `已导入飞书文档「${res.title}」（${res.name}），正在后台建立向量索引`);
      await loadDocuments();
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "导入飞书文档失败");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSyncRepos() {
    setBusyAction("sync");
    try {
      const res = await api.syncRepos();
      if (res.failures.length > 0) {
        onNotify(
          "error",
          `同步完成（成功 ${res.synced.length}，失败 ${res.failures.length}）：${res.failures[0]?.error ?? ""}`,
        );
      } else {
        onNotify("success", `仓库同步完成，共同步 ${res.synced.length} 个仓库`);
      }
      await loadDocuments();
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "仓库同步失败");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRetryFailed() {
    setBusyAction("retry");
    try {
      const res = await api.reindexDocuments("failed");
      onNotify(
        "success",
        res.queued > 0
          ? `已重新入队 ${res.queued} 个失败任务${res.triggered ? "并开始后台构建" : ""}`
          : "当前没有失败的索引任务",
      );
      await loadDocuments();
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "重试失败");
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePromote(doc: DocumentItem) {
    try {
      const res = await api.promoteDocument(doc.id);
      onNotify(
        "success",
        res.cardSynced
          ? `已将「${doc.name}」提升至公共知识库并同步飞书卡片`
          : `已将「${doc.name}」提升至公共知识库`,
      );
      await loadDocuments();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "提升失败");
    }
  }

  async function handleDelete(doc: DocumentItem) {
    const extra =
      doc.kind === "repository" ? "\n\n提示：仓库文件在下次全量同步时可能会重新同步。" : "";
    if (!window.confirm(`确定删除文档「${doc.name}」及其所有向量分块吗？${extra}`)) return;
    try {
      await api.deleteDocument(doc.id);
      if (previewDoc?.id === doc.id) setPreviewDoc(null);
      onNotify("success", `已删除文档「${doc.name}」`);
      await loadDocuments();
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "删除失败");
    }
  }

  async function handlePreview(doc: DocumentItem) {
    try {
      const detail = await api.getDocument(doc.id);
      setPreviewDoc(detail);
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "读取文档内容失败");
    }
  }

  async function handleDebugSearch(e: FormEvent) {
    e.preventDefault();
    const q = debugQuery.trim();
    if (!q) return;
    setDebugRunning(true);
    try {
      const res = await api.debugSearch(q);
      setDebugResult(res);
      setDebugStage("final");
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "检索调试失败");
    } finally {
      setDebugRunning(false);
    }
  }

  const stageHits: DebugHitItem[] = debugResult
    ? debugStage === "final"
      ? debugResult.finalHits
      : debugStage === "reranked"
        ? debugResult.rerankedHits
        : debugStage === "rrf"
          ? debugResult.rrfCandidates
          : debugStage === "vector"
            ? debugResult.vectorHits
            : debugResult.ftsHits
    : [];

  return (
    <div
      className="mx-auto max-w-6xl space-y-5 p-6"
      onDragOver={subTab === "documents" ? handleDragOver : undefined}
      onDragLeave={subTab === "documents" ? handleDragLeave : undefined}
      onDrop={subTab === "documents" ? handleDrop : undefined}
    >
      {/* Sub-navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 pb-3 dark:border-zinc-800">
        <div className="flex items-center gap-1 rounded-lg bg-zinc-100 p-1 dark:bg-zinc-900">
          <button
            type="button"
            onClick={() => setSubTab("documents")}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              subTab === "documents"
                ? "bg-white text-zinc-950 shadow-2xs dark:bg-zinc-800 dark:text-white"
                : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
            }`}
          >
            <FileText className="h-3.5 w-3.5" />
            <span>文档管理</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab("playground")}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              subTab === "playground"
                ? "bg-white text-zinc-950 shadow-2xs dark:bg-zinc-800 dark:text-white"
                : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
            }`}
          >
            <FlaskConical className="h-3.5 w-3.5" />
            <span>检索调试台</span>
          </button>
        </div>
      </div>

      {subTab === "documents" && (
        <>
          {dragActive && (
            <div className="rounded-xl border-2 border-dashed border-zinc-900 bg-zinc-100/80 p-6 text-center text-sm font-medium text-zinc-800 dark:border-zinc-200 dark:bg-zinc-900/90 dark:text-zinc-100">
              松开鼠标即可批量上传至 Owner 知识库（支持 Markdown / TXT / PDF / 代码文件）
            </div>
          )}

          {/* Repo sync & index summary bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900/50">
            <div className="flex flex-wrap items-center gap-4 text-xs">
              <div className="flex items-center gap-2">
                <GitBranch className="h-4 w-4 text-zinc-400" />
                {data && data.repoSyncStates.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {data.repoSyncStates.map((repo) => (
                      <span
                        key={repo.repoName}
                        className="rounded-md bg-zinc-100 px-2 py-0.5 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                      >
                        <span className="font-mono">{repo.repoName}</span> ({repo.branch}) ·{" "}
                        {formatRelativeTime(repo.lastSyncedAt)}
                      </span>
                    ))}
                  </div>
                ) : (
                  <span className="text-zinc-500">尚未有仓库同步记录</span>
                )}
              </div>
              {data && (
                <div className="flex items-center gap-3 border-l border-zinc-200 pl-4 dark:border-zinc-800">
                  <span className="text-emerald-600 dark:text-emerald-400">
                    已完成 {data.indexStats.done}
                  </span>
                  <span className="text-amber-600 dark:text-amber-400">
                    待索引 {data.indexStats.pending}
                  </span>
                  <span className="text-rose-600 dark:text-rose-400">
                    失败 {data.indexStats.failed}
                  </span>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={handleUploadChange}
              />
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>{busyAction === "upload" ? "上传中..." : "上传 Owner 文档（支持多选/拖拽）"}</span>
              </button>
              <button
                type="button"
                disabled={!botOnline || busyAction !== null}
                title={!botOnline ? "Bot 离线时无法读取飞书文档" : undefined}
                onClick={() => setImportOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                <Link2 className="h-3.5 w-3.5" />
                <span>导入飞书文档</span>
              </button>
              <button
                type="button"
                disabled={!botOnline || busyAction !== null}
                title={!botOnline ? "Bot 离线时无法触发仓库同步" : undefined}
                onClick={handleSyncRepos}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${busyAction === "sync" ? "animate-spin" : ""}`} />
                <span>立即同步仓库</span>
              </button>
              {(data?.indexStats.failed ?? 0) > 0 && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={handleRetryFailed}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-300"
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  <span>重试失败索引</span>
                </button>
              )}
            </div>
          </div>

          {/* Filters */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-1 rounded-lg bg-zinc-100 p-1 dark:bg-zinc-900">
              {(
                [
                  { id: "all", label: "全部" },
                  { id: "owner", label: "Owner 文档" },
                  { id: "promoted", label: "已提升" },
                  { id: "supplementary", label: "辅助文档" },
                  { id: "repository", label: "仓库文件" },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setKind(t.id)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                    kind === t.id
                      ? "bg-white text-zinc-950 shadow-2xs dark:bg-zinc-800 dark:text-white"
                      : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div className="relative w-64">
              <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-zinc-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索文件名或路径..."
                className="w-full rounded-lg border border-zinc-200 bg-white py-1.5 pr-3 pl-8 text-xs outline-none focus:border-zinc-900 dark:border-zinc-800 dark:bg-zinc-900"
              />
            </div>
          </div>

          {/* Document table */}
          {loading ? (
            <div className="py-12 text-center text-sm text-zinc-400">加载中...</div>
          ) : !data || data.documents.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-200 bg-white py-14 text-center text-sm text-zinc-400 dark:border-zinc-800 dark:bg-zinc-900/40">
              暂无匹配的文档（可直接拖拽文件到此区域上传）
            </div>
          ) : (
            <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/50">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-zinc-200 bg-zinc-50/70 text-xs text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">文档名称</th>
                    <th className="w-28 px-4 py-2.5 font-medium">类型</th>
                    <th className="w-24 px-4 py-2.5 font-medium">状态</th>
                    <th className="w-20 px-4 py-2.5 font-medium">分块</th>
                    <th className="w-40 px-4 py-2.5 font-medium">更新时间</th>
                    <th className="w-32 px-4 py-2.5 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
                  {data.documents.map((doc) => {
                    const k = KIND_LABELS[doc.kind] ?? { label: doc.kind, cls: "bg-zinc-100" };
                    const s = STATUS_LABELS[doc.status] ?? {
                      label: doc.status,
                      cls: "text-zinc-500",
                    };
                    return (
                      <tr key={doc.id} className="hover:bg-zinc-50/80 dark:hover:bg-zinc-800/30">
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            <FileText className="h-4 w-4 shrink-0 text-zinc-400" />
                            <div className="min-w-0">
                              <div className="truncate font-medium text-zinc-900 dark:text-zinc-100">
                                {doc.name}
                              </div>
                              {doc.kind !== "repository" && (
                                <div className="text-[11px] text-zinc-400">
                                  上传者：{doc.uploaderName ?? doc.uploaderOpenId}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${k.cls}`}
                          >
                            {k.label}
                          </span>
                        </td>
                        <td className={`px-4 py-3 text-xs font-medium ${s.cls}`}>{s.label}</td>
                        <td className="px-4 py-3 font-mono text-xs text-zinc-500">
                          {doc.chunkCount}
                        </td>
                        <td className="px-4 py-3 text-xs text-zinc-500 dark:text-zinc-400">
                          {formatDateTime(doc.updatedAt)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handlePreview(doc)}
                              title="预览内容"
                              className="rounded p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                            >
                              <Eye className="h-3.5 w-3.5" />
                            </button>
                            {doc.kind === "supplementary" && (
                              <button
                                type="button"
                                onClick={() => handlePromote(doc)}
                                title="提升至公共知识库 (Promote)"
                                className="rounded p-1.5 text-emerald-600 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-950/60"
                              >
                                <ArrowUpCircle className="h-3.5 w-3.5" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleDelete(doc)}
                              title="删除"
                              className="rounded p-1.5 text-zinc-500 hover:bg-rose-50 hover:text-rose-600 dark:text-zinc-400 dark:hover:bg-rose-950/60 dark:hover:text-rose-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {/* Retrieval Playground */}
      {subTab === "playground" && (
        <div className="space-y-4">
          <form
            onSubmit={handleDebugSearch}
            className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900/50"
          >
            <div className="mb-2 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold">知识库混合检索调试台</h2>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  直连 Bot 实时执行 Vector + FTS5 + RRF 融合 + Cross-Encoder 重排，逐阶段查看召回与打分
                </p>
              </div>
              {!botOnline && (
                <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                  Bot 当前离线
                </span>
              )}
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={debugQuery}
                onChange={(e) => setDebugQuery(e.target.value)}
                placeholder="输入测试问题，例如：为什么选择 bge-m3 而不是 qwen3-embedding？"
                className="flex-1 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
              />
              <button
                type="submit"
                disabled={!botOnline || debugRunning || !debugQuery.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-4 py-2 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
              >
                <Search className="h-3.5 w-3.5" />
                <span>{debugRunning ? "检索中..." : "运行检索"}</span>
              </button>
            </div>
          </form>

          {debugResult && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-zinc-200 bg-white px-4 py-3 text-xs dark:border-zinc-800 dark:bg-zinc-900/50">
                <span className="rounded bg-zinc-100 px-2 py-0.5 font-mono text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                  耗时 {debugResult.latencyMs}ms
                </span>
                <span
                  className={`rounded px-2 py-0.5 font-medium ${
                    debugResult.embedAvailable
                      ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
                      : "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                  }`}
                >
                  Embedding: {debugResult.embedAvailable ? "正常" : "不可用（已降级纯词法）"}
                </span>
                <span
                  className={`rounded px-2 py-0.5 font-medium ${
                    debugResult.rerankerUsed
                      ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
                      : debugResult.rerankerConfigured
                        ? "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                        : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400"
                  }`}
                >
                  Reranker:{" "}
                  {debugResult.rerankerUsed
                    ? "已生效"
                    : debugResult.rerankerConfigured
                      ? "已降级回 RRF"
                      : "未配置"}
                </span>
                {debugResult.ftsQuery && (
                  <span className="truncate font-mono text-[11px] text-zinc-500">
                    FTS5: {debugResult.ftsQuery}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1 rounded-lg bg-zinc-100 p-1 dark:bg-zinc-900">
                {(
                  [
                    { id: "final", label: "最终合并结果", count: debugResult.finalHits.length },
                    { id: "reranked", label: "Reranker 重排", count: debugResult.rerankedHits.length },
                    { id: "rrf", label: "RRF 融合候选", count: debugResult.rrfCandidates.length },
                    { id: "vector", label: "Vector 向量召回", count: debugResult.vectorHits.length },
                    { id: "fts", label: "FTS5 词法召回", count: debugResult.ftsHits.length },
                  ] as const
                ).map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => setDebugStage(st.id)}
                    className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                      debugStage === st.id
                        ? "bg-white text-zinc-950 shadow-2xs dark:bg-zinc-800 dark:text-white"
                        : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
                    }`}
                  >
                    <span>{st.label}</span>
                    <span className="rounded-full bg-zinc-200/70 px-1.5 text-[11px] text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300">
                      {st.count}
                    </span>
                  </button>
                ))}
              </div>

              {stageHits.length === 0 ? (
                <div className="rounded-xl border border-dashed border-zinc-200 bg-white py-12 text-center text-sm text-zinc-400 dark:border-zinc-800 dark:bg-zinc-900/40">
                  该阶段无命中分块
                </div>
              ) : (
                <div className="space-y-3">
                  {stageHits.map((hit, idx) => (
                    <div
                      key={`${debugStage}-${hit.chunkId}-${idx}`}
                      className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900/50"
                    >
                      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
                        <span className="rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-[11px] text-white dark:bg-zinc-100 dark:text-zinc-900">
                          #{idx + 1}
                        </span>
                        <span className="font-mono font-medium text-zinc-900 dark:text-zinc-100">
                          {hit.name}
                        </span>
                        <span className="text-zinc-400">
                          L{hit.startLine}-L{hit.endLine}
                        </span>
                        {hit.sectionPath && (
                          <span className="rounded bg-blue-50 px-2 py-0.5 text-[11px] text-blue-700 dark:bg-blue-950/60 dark:text-blue-300">
                            {hit.sectionPath}
                          </span>
                        )}
                        <span className="ml-auto font-mono text-emerald-700 dark:text-emerald-400">
                          score: {hit.score.toFixed(4)}
                        </span>
                      </div>
                      <pre className="max-h-60 overflow-auto rounded-lg bg-zinc-50 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-zinc-800 dark:bg-zinc-950 dark:text-zinc-200">
                        {hit.content}
                      </pre>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Import Feishu Doc Modal */}
      {importOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-xl border border-zinc-200 bg-white p-5 shadow-xl dark:border-zinc-800 dark:bg-zinc-900">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold">导入飞书云文档 / 知识库</h3>
              <button
                type="button"
                onClick={() => setImportOpen(false)}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mb-3 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              粘贴飞书 /docx/ 或 /wiki/ 链接，Bot 将拉取 Markdown 内容收录为 Owner 公共知识库文档（重复导入同名文档会自动覆盖刷新）。
            </p>
            <form onSubmit={handleImportFeishu} className="space-y-4">
              <input
                type="url"
                autoFocus
                required
                value={importUrl}
                onChange={(e) => setImportUrl(e.target.value)}
                placeholder="https://xxx.feishu.cn/docx/... 或 /wiki/..."
                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setImportOpen(false)}
                  className="rounded-lg border border-zinc-200 px-3.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={busyAction === "import" || !importUrl.trim()}
                  className="rounded-lg bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
                >
                  {busyAction === "import" ? "导入中..." : "拉取并入库"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Preview Drawer */}
      {previewDoc && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/40">
          <div className="flex h-full w-full max-w-2xl flex-col border-l border-zinc-200 bg-white shadow-xl dark:border-zinc-800 dark:bg-zinc-900">
            <div className="flex items-center justify-between border-b border-zinc-200 px-5 py-3.5 dark:border-zinc-800">
              <div className="min-w-0">
                <h3 className="truncate text-sm font-semibold">{previewDoc.name}</h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  分块数：{previewDoc.chunkCount} · 状态：{previewDoc.status} · 更新于{" "}
                  {formatDateTime(previewDoc.updatedAt)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPreviewDoc(null)}
                className="rounded p-1.5 text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <pre className="flex-1 overflow-auto bg-zinc-50 p-5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-zinc-800 dark:bg-zinc-950 dark:text-zinc-200">
              {previewDoc.content}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
