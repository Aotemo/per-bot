import {
  ArrowUpCircle,
  Eye,
  FileText,
  GitBranch,
  RefreshCw,
  RotateCw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { type ChangeEvent, useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api/client";
import type { DocumentDetail, DocumentItem, DocumentsResponse } from "../types/api";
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

export function KnowledgePage({
  botOnline,
  onNotify,
  onStatusChanged,
}: {
  botOnline: boolean;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
  onStatusChanged: () => void;
}) {
  const [kind, setKind] = useState("all");
  const [search, setSearch] = useState("");
  const [data, setData] = useState<DocumentsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [previewDoc, setPreviewDoc] = useState<DocumentDetail | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadDocuments = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getDocuments({ kind, ...(search.trim() ? { q: search.trim() } : {}) });
      setData(res);
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "加载知识库失败");
    } finally {
      setLoading(false);
    }
  }, [kind, search, onNotify]);

  useEffect(() => {
    void loadDocuments();
  }, [loadDocuments]);

  async function handleUploadChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusyAction("upload");
    try {
      const res = await api.uploadDocument(file);
      onNotify(
        "success",
        res.triggeredIndex
          ? `已上传「${res.name}」并触发索引`
          : `已上传「${res.name}」（已入队，Bot 启动后将自动索引）`,
      );
      await loadDocuments();
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "上传失败");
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
          ? `已重新入队 ${res.queued} 个失败任务${res.triggered ? "并立即触发索引" : ""}`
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
      await api.promoteDocument(doc.id);
      onNotify("success", `已将「${doc.name}」提升至公共知识库`);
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

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-6">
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
            <span>{busyAction === "upload" ? "上传中..." : "上传 Owner 文档"}</span>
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
          暂无匹配的文档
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
                const s = STATUS_LABELS[doc.status] ?? { label: doc.status, cls: "text-zinc-500" };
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
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${k.cls}`}>
                        {k.label}
                      </span>
                    </td>
                    <td className={`px-4 py-3 text-xs font-medium ${s.cls}`}>{s.label}</td>
                    <td className="px-4 py-3 font-mono text-xs text-zinc-500">{doc.chunkCount}</td>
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
