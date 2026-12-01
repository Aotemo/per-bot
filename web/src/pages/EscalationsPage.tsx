import {
  Brain,
  Check,
  ExternalLink,
  MessageSquare,
  RotateCcw,
  Search,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api/client";
import type { EscalationItem } from "../types/api";
import { formatDateTime, formatUserLabel } from "../utils/format";

export function EscalationsPage({
  ownerOpenId,
  onNotify,
  onStatusChanged,
  onOpenConversation,
}: {
  ownerOpenId: string;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
  onStatusChanged: () => void;
  onOpenConversation: (topicId: string) => void;
}) {
  const [statusFilter, setStatusFilter] = useState<"open" | "resolved" | "all">("open");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [items, setItems] = useState<EscalationItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [resolvingId, setResolvingId] = useState<number | null>(null);
  const [resolveNote, setResolveNote] = useState("");

  const [memorySource, setMemorySource] = useState<EscalationItem | null>(null);
  const [memoryContent, setMemoryContent] = useState("");
  const [savingMemory, setSavingMemory] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const loadEscalations = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      try {
        const res = await api.getEscalations(
          {
            status: statusFilter,
            ...(debouncedSearch ? { q: debouncedSearch } : {}),
          },
          signal,
        );
        setItems(res.escalations);
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        onNotify("error", err instanceof ApiError ? err.message : "加载上报记录失败");
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [statusFilter, debouncedSearch, onNotify],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadEscalations(controller.signal);
    return () => controller.abort();
  }, [loadEscalations]);

  async function handleResolve(id: number) {
    try {
      await api.resolveEscalation(id, resolveNote.trim());
      setResolvingId(null);
      setResolveNote("");
      onNotify("success", "已标记为已解决");
      await loadEscalations();
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "操作失败");
    }
  }

  async function handleReopen(id: number) {
    try {
      await api.reopenEscalation(id);
      onNotify("info", "已重新打开该上报");
      await loadEscalations();
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "操作失败");
    }
  }

  async function handleDelete(item: EscalationItem) {
    if (!window.confirm(`确定删除上报记录 #${item.id} 吗？`)) return;
    try {
      await api.deleteEscalation(item.id);
      onNotify("success", `已删除上报记录 #${item.id}`);
      await loadEscalations();
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "删除失败");
    }
  }

  async function handleSaveMemory(e: FormEvent) {
    e.preventDefault();
    if (!memorySource || !memoryContent.trim()) return;
    setSavingMemory(true);
    try {
      await api.createMemory({
        userOpenId: ownerOpenId,
        content: memoryContent.trim(),
      });
      await api.resolveEscalation(
        memorySource.id,
        `已沉淀为 Owner 全局记忆：${memoryContent.trim().slice(0, 80)}`,
      );
      setMemorySource(null);
      setMemoryContent("");
      onNotify("success", "已沉淀为 Owner 全局记忆，并将该上报标记为已解决");
      await loadEscalations();
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "沉淀记忆失败");
    } finally {
      setSavingMemory(false);
    }
  }

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 pb-3 dark:border-zinc-800">
        <div className="flex items-center gap-1 rounded-lg bg-zinc-100 p-1 dark:bg-zinc-900">
          {(
            [
              { id: "open", label: "待处理" },
              { id: "resolved", label: "已解决" },
              { id: "all", label: "全部" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setStatusFilter(tab.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                statusFilter === tab.id
                  ? "bg-white text-zinc-950 shadow-2xs dark:bg-zinc-800 dark:text-white"
                  : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative w-72">
          <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-zinc-400" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索问题、原因或提问人..."
            className="w-full rounded-lg border border-zinc-200 bg-white py-1.5 pr-3 pl-8 text-xs outline-none focus:border-zinc-900 dark:border-zinc-800 dark:bg-zinc-900"
          />
        </div>
      </div>

      {loading ? (
        <div className="py-12 text-center text-sm text-zinc-400">加载中...</div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-200 bg-white py-14 text-center dark:border-zinc-800 dark:bg-zinc-900/40">
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            {statusFilter === "open" ? "当前没有待跟进的上报问题" : "暂无匹配的上报记录"}
          </p>
          <p className="mt-1 text-xs text-zinc-400">
            当 Bot 无法从知识库或记忆中回答并调用 escalate_to_owner 时，问题会自动沉淀在此形成补全闭环
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((item) => {
            const isOpen = item.status === "open";
            const isResolving = resolvingId === item.id;
            return (
              <div
                key={item.id}
                className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900/50"
              >
                <div className="mb-2.5 flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-mono text-zinc-400">#{item.id}</span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      isOpen
                        ? "bg-rose-100 text-rose-700 dark:bg-rose-950/70 dark:text-rose-300"
                        : "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300"
                    }`}
                  >
                    {isOpen ? "待跟进" : "已解决"}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded bg-zinc-100 px-2 py-0.5 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                    {item.chatType === "group" ? (
                      <Users className="h-3 w-3" />
                    ) : (
                      <MessageSquare className="h-3 w-3" />
                    )}
                    {item.chatType === "group" ? "群聊" : "单聊"}
                  </span>
                  <span className="font-medium text-zinc-900 dark:text-zinc-100">
                    {formatUserLabel(item.askerOpenId, item.askerName)}
                  </span>
                  <span className="ml-auto text-zinc-400">{formatDateTime(item.createdAt)}</span>
                </div>

                <div className="space-y-2">
                  <div className="rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950/60">
                    <div className="mb-1 text-[11px] font-medium text-zinc-400">用户提问</div>
                    <p className="whitespace-pre-wrap text-sm leading-relaxed text-zinc-900 dark:text-zinc-100">
                      {item.question}
                    </p>
                  </div>
                  <div className="rounded-lg border border-amber-200/70 bg-amber-50/40 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/20 dark:text-amber-200">
                    <span className="font-medium">上报原因：</span>
                    {item.reason}
                  </div>
                  {item.resolutionNote && (
                    <div className="rounded-lg border border-emerald-200/70 bg-emerald-50/40 px-3 py-2 text-xs text-emerald-900 dark:border-emerald-900/50 dark:bg-emerald-950/20 dark:text-emerald-200">
                      <span className="font-medium">处理备注：</span>
                      {item.resolutionNote}
                      {item.resolvedAt && (
                        <span className="ml-2 text-emerald-600/80 dark:text-emerald-400/80">
                          ({formatDateTime(item.resolvedAt)})
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {isResolving && (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={resolveNote}
                      onChange={(e) => setResolveNote(e.target.value)}
                      placeholder="可选：填写处理说明（如已补充文档或已在飞书回复）"
                      className="flex-1 rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
                    />
                    <button
                      type="button"
                      onClick={() => setResolvingId(null)}
                      className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={() => handleResolve(item.id)}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>确认解决</span>
                    </button>
                  </div>
                )}

                <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => onOpenConversation(item.topicId)}
                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    <span>查看原对话</span>
                  </button>
                  {isOpen && ownerOpenId && (
                    <button
                      type="button"
                      onClick={() => {
                        setMemorySource(item);
                        setMemoryContent(`关于「${item.question}」：`);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                    >
                      <Brain className="h-3.5 w-3.5" />
                      <span>沉淀为 Owner 记忆</span>
                    </button>
                  )}
                  {isOpen ? (
                    <button
                      type="button"
                      onClick={() => {
                        setResolvingId(item.id);
                        setResolveNote(item.resolutionNote ?? "");
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900"
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>标记已解决</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => handleReopen(item.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>重新打开</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleDelete(item)}
                    title="删除"
                    className="rounded-lg p-1.5 text-zinc-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/60"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {memorySource && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-xl border border-zinc-200 bg-white p-5 shadow-xl dark:border-zinc-800 dark:bg-zinc-900">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold">沉淀为 Owner 全局记忆</h3>
              <button
                type="button"
                onClick={() => setMemorySource(null)}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mb-3 rounded-lg bg-zinc-50 p-2.5 text-xs text-zinc-600 dark:bg-zinc-950 dark:text-zinc-400">
              原问题：{memorySource.question}
            </p>
            <form onSubmit={handleSaveMemory} className="space-y-4">
              <textarea
                rows={4}
                value={memoryContent}
                onChange={(e) => setMemoryContent(e.target.value)}
                placeholder="填写长期公开事实，保存后将立即写入 Owner 记忆并标记该上报已解决"
                className="w-full rounded-lg border border-zinc-200 bg-white p-2.5 text-sm outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setMemorySource(null)}
                  className="rounded-lg border border-zinc-200 px-3.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={savingMemory || !memoryContent.trim()}
                  className="rounded-lg bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
                >
                  {savingMemory ? "保存中..." : "写入记忆并解决"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
