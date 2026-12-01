import {
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Download,
  Edit3,
  MessageSquare,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api/client";
import type {
  ConversationDetail,
  ConversationListItem,
  ConversationMessage,
} from "../types/api";
import { formatDateTime, formatRelativeTime } from "../utils/format";

function highlightText(text: string, needle: string): ReactNode {
  const q = needle.trim();
  if (!q) return text;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = text.split(new RegExp(`(${escaped})`, "gi"));
  return parts.map((part, idx) =>
    part.toLowerCase() === q.toLowerCase() ? (
      <mark
        key={idx}
        className="rounded bg-amber-200/80 px-0.5 text-zinc-950 dark:bg-amber-500/40 dark:text-amber-100"
      >
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

export function ConversationsPage({
  botOnline,
  initialTopicId = null,
  onNotify,
  onJumpToPendingProposals,
}: {
  botOnline: boolean;
  initialTopicId?: string | null;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
  onJumpToPendingProposals: () => void;
}) {
  const [items, setItems] = useState<ConversationListItem[]>([]);
  const [selectedTopicId, setSelectedTopicId] = useState<string | null>(initialTopicId);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [chatType, setChatType] = useState("all");
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Batch topic deletion state
  const [batchMode, setBatchMode] = useState(false);
  const [selectedTopicIds, setSelectedTopicIds] = useState<string[]>([]);
  const [batchDeleting, setBatchDeleting] = useState(false);

  // Topic title editing
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [savingTitle, setSavingTitle] = useState(false);

  // Summary management
  const [summaryExpanded, setSummaryExpanded] = useState(true);
  const [editingSummary, setEditingSummary] = useState(false);
  const [summaryDraft, setSummaryDraft] = useState("");
  const [savingSummary, setSavingSummary] = useState(false);
  const [rebuildingSummary, setRebuildingSummary] = useState(false);

  // In-conversation filter & per-message editing
  const [msgSearch, setMsgSearch] = useState("");
  const [msgRoleFilter, setMsgRoleFilter] = useState<"all" | "user" | "assistant">("all");
  const [editingMsgId, setEditingMsgId] = useState<number | null>(null);
  const [editingMsgText, setEditingMsgText] = useState("");
  const [savingMsg, setSavingMsg] = useState(false);

  const [extracting, setExtracting] = useState(false);

  useEffect(() => {
    if (initialTopicId) {
      setSelectedTopicId(initialTopicId);
    }
  }, [initialTopicId]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const loadList = useCallback(
    async (signal?: AbortSignal) => {
      setLoadingList(true);
      try {
        const res = await api.getConversations(
          {
            ...(debouncedSearch ? { q: debouncedSearch } : {}),
            chatType,
          },
          signal,
        );
        setItems(res.conversations);
        const visibleSet = new Set(res.conversations.map((c) => c.topicId));
        setSelectedTopicIds((prev) => prev.filter((id) => visibleSet.has(id)));
        setSelectedTopicId((prev) => {
          if (prev) return prev;
          return res.conversations[0]?.topicId ?? null;
        });
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        onNotify("error", err instanceof ApiError ? err.message : "加载对话列表失败");
      } finally {
        if (!signal?.aborted) setLoadingList(false);
      }
    },
    [debouncedSearch, chatType, onNotify],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadList(controller.signal);
    return () => controller.abort();
  }, [loadList]);

  const loadDetail = useCallback(
    async (topicId: string) => {
      const res = await api.getConversation(topicId);
      setDetail(res);
    },
    [],
  );

  useEffect(() => {
    setEditingTitle(false);
    setEditingSummary(false);
    setEditingMsgId(null);
    setMsgSearch("");
    setMsgRoleFilter("all");
    if (!selectedTopicId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    api
      .getConversation(selectedTopicId)
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch((err) => {
        if (!cancelled) {
          onNotify("error", err instanceof ApiError ? err.message : "加载话题详情失败");
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTopicId, onNotify]);

  async function handleExtract() {
    if (!detail) return;
    setExtracting(true);
    try {
      const res = await api.extractConversation(detail.topicId);
      if (res.proposalsCreated > 0) {
        onNotify("success", `已提取 ${res.proposalsCreated} 条记忆提议，可前往待审批队列查看`);
        onJumpToPendingProposals();
      } else {
        onNotify("info", "提取完成，该话题暂未发现新的长期公开记忆");
      }
      await loadDetail(detail.topicId);
      await loadList();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "触发记忆提取失败");
    } finally {
      setExtracting(false);
    }
  }

  async function handleSaveTitle() {
    if (!detail) return;
    setSavingTitle(true);
    try {
      await api.updateConversationTitle(detail.topicId, titleDraft.trim());
      setEditingTitle(false);
      onNotify("success", titleDraft.trim() ? "已更新话题标题" : "已清除自定义标题");
      await Promise.all([loadDetail(detail.topicId), loadList()]);
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "保存标题失败");
    } finally {
      setSavingTitle(false);
    }
  }

  async function handleSaveSummary() {
    if (!detail) return;
    setSavingSummary(true);
    try {
      await api.updateConversationSummary(detail.topicId, summaryDraft.trim());
      setEditingSummary(false);
      onNotify("success", summaryDraft.trim() ? "已更新滚动摘要" : "已清空滚动摘要");
      await Promise.all([loadDetail(detail.topicId), loadList()]);
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "保存摘要失败");
    } finally {
      setSavingSummary(false);
    }
  }

  async function handleClearSummary() {
    if (!detail) return;
    if (!window.confirm("确定清空该话题的滚动压缩摘要吗？后续对话达到阈值后会重新自动压缩。")) {
      return;
    }
    setSavingSummary(true);
    try {
      await api.updateConversationSummary(detail.topicId, "");
      setEditingSummary(false);
      onNotify("success", "已清空滚动摘要");
      await Promise.all([loadDetail(detail.topicId), loadList()]);
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "清空摘要失败");
    } finally {
      setSavingSummary(false);
    }
  }

  async function handleRebuildSummary() {
    if (!detail) return;
    setRebuildingSummary(true);
    try {
      await api.rebuildConversationSummary(detail.topicId);
      setEditingSummary(false);
      setSummaryExpanded(true);
      onNotify("success", "已重新生成话题滚动摘要");
      await Promise.all([loadDetail(detail.topicId), loadList()]);
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "重新生成摘要失败");
    } finally {
      setRebuildingSummary(false);
    }
  }

  async function handleSaveMessage(msg: ConversationMessage) {
    if (!detail || !editingMsgText.trim()) return;
    setSavingMsg(true);
    try {
      await api.updateConversationMessage(detail.topicId, msg.id, editingMsgText.trim());
      setEditingMsgId(null);
      onNotify("success", `已修改消息 #${msg.id}`);
      await Promise.all([loadDetail(detail.topicId), loadList()]);
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "修改消息失败");
    } finally {
      setSavingMsg(false);
    }
  }

  async function handleDeleteMessage(msg: ConversationMessage) {
    if (!detail) return;
    const snippet = msg.content.length > 60 ? `${msg.content.slice(0, 60)}...` : msg.content;
    if (!window.confirm(`确定删除消息 #${msg.id} 吗？删除后不会再作为后续上下文。\n\n「${snippet}」`)) {
      return;
    }
    try {
      await api.deleteConversationMessage(detail.topicId, msg.id);
      if (editingMsgId === msg.id) setEditingMsgId(null);
      onNotify("success", `已删除消息 #${msg.id}`);
      await Promise.all([loadDetail(detail.topicId), loadList()]);
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "删除消息失败");
    }
  }

  function handleExportMarkdown() {
    if (!detail) return;
    const lines: string[] = [
      `# ${detail.title || `Conversation ${detail.topicId}`}`,
      "",
      `- Topic ID: ${detail.topicId}`,
      `- 类型: ${detail.chatType === "group" ? "群聊" : "单聊"}`,
      `- Chat ID: ${detail.chatId}`,
      `- 消息数: ${detail.messages.length}`,
      `- 创建时间: ${formatDateTime(detail.createdAt)}`,
      "",
    ];
    if (detail.summary) {
      lines.push("## 滚动摘要", "", detail.summary, "");
    }
    lines.push("## 对话记录", "");
    for (const msg of detail.messages) {
      const speaker =
        msg.role === "assistant" ? "per_bot" : msg.senderName ?? msg.senderOpenId ?? "User";
      lines.push(`### ${speaker} (${formatDateTime(msg.createdAt)})`, "", msg.content, "");
    }
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `conversation-${detail.topicId.replace(/[^a-zA-Z0-9._-]/g, "_")}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleDeleteConversation() {
    if (!detail) return;
    if (
      !window.confirm(
        `确定删除对话「${detail.title || detail.topicId}」及其全部 ${detail.messages.length} 条消息吗？`,
      )
    ) {
      return;
    }
    try {
      await api.deleteConversation(detail.topicId);
      onNotify("success", `已删除对话 ${detail.title || detail.topicId}`);
      setSelectedTopicId(null);
      setDetail(null);
      await loadList();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "删除对话失败");
    }
  }

  function toggleTopicSelection(topicId: string) {
    setSelectedTopicIds((prev) =>
      prev.includes(topicId) ? prev.filter((id) => id !== topicId) : [...prev, topicId],
    );
  }

  async function handleBatchDelete() {
    if (selectedTopicIds.length === 0) return;
    if (!window.confirm(`确定批量删除已选的 ${selectedTopicIds.length} 个对话及其所有消息吗？`)) {
      return;
    }
    setBatchDeleting(true);
    try {
      const res = await api.batchDeleteConversations(selectedTopicIds);
      if (selectedTopicId && selectedTopicIds.includes(selectedTopicId)) {
        setSelectedTopicId(null);
        setDetail(null);
      }
      setSelectedTopicIds([]);
      setBatchMode(false);
      onNotify("success", `已批量删除 ${res.deleted} 个对话`);
      await loadList();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "批量删除失败");
    } finally {
      setBatchDeleting(false);
    }
  }

  const filteredMessages = detail
    ? detail.messages.filter((msg) => {
        if (msgRoleFilter !== "all" && msg.role !== msgRoleFilter) return false;
        const q = msgSearch.trim().toLowerCase();
        if (!q) return true;
        return (
          msg.content.toLowerCase().includes(q) ||
          (msg.senderName?.toLowerCase().includes(q) ?? false) ||
          (msg.senderOpenId?.toLowerCase().includes(q) ?? false)
        );
      })
    : [];

  return (
    <div className="flex h-full min-h-0">
      {/* Left thread list */}
      <div className="flex w-80 shrink-0 flex-col border-r border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/40">
        <div className="space-y-2 border-b border-zinc-200 p-3 dark:border-zinc-800">
          <div className="flex items-center gap-1.5">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-zinc-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索标题、内容或发言人..."
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 py-1.5 pr-3 pl-8 text-xs outline-none focus:border-zinc-900 focus:bg-white dark:border-zinc-800 dark:bg-zinc-950"
              />
            </div>
            <button
              type="button"
              onClick={() => {
                setBatchMode((v) => !v);
                setSelectedTopicIds([]);
              }}
              title="批量清理对话"
              className={`rounded-lg border p-1.5 text-xs transition-colors ${
                batchMode
                  ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
                  : "border-zinc-200 text-zinc-500 hover:bg-zinc-100 dark:border-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-800"
              }`}
            >
              <CheckSquare className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex gap-1">
            {(
              [
                { id: "all", label: "全部" },
                { id: "private", label: "单聊" },
                { id: "group", label: "群聊" },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setChatType(f.id)}
                className={`flex-1 rounded-md py-1 text-[11px] font-medium ${
                  chatType === f.id
                    ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                    : "text-zinc-500 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          {batchMode && (
            <div className="flex items-center justify-between rounded-lg bg-zinc-100 px-2.5 py-1.5 text-[11px] dark:bg-zinc-800/80">
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-zinc-700 dark:text-zinc-200">
                <input
                  type="checkbox"
                  checked={items.length > 0 && selectedTopicIds.length === items.length}
                  onChange={(e) =>
                    setSelectedTopicIds(e.target.checked ? items.map((i) => i.topicId) : [])
                  }
                  className="h-3.5 w-3.5 rounded border-zinc-300"
                />
                <span>全选 ({selectedTopicIds.length})</span>
              </label>
              <button
                type="button"
                disabled={selectedTopicIds.length === 0 || batchDeleting}
                onClick={handleBatchDelete}
                className="rounded bg-rose-600 px-2 py-0.5 font-medium text-white hover:bg-rose-700 disabled:opacity-40"
              >
                {batchDeleting ? "删除中..." : "批量删除"}
              </button>
            </div>
          )}
        </div>

        <div className="flex-1 divide-y divide-zinc-100 overflow-y-auto dark:divide-zinc-800/70">
          {loadingList ? (
            <div className="p-6 text-center text-xs text-zinc-400">加载中...</div>
          ) : items.length === 0 ? (
            <div className="p-6 text-center text-xs text-zinc-400">暂无对话记录</div>
          ) : (
            items.map((item) => {
              const active = item.topicId === selectedTopicId;
              const checked = selectedTopicIds.includes(item.topicId);
              const speakerNames = item.speakers
                .map((s) => s.name ?? s.openId.slice(0, 10))
                .join("、");
              return (
                <div
                  key={item.topicId}
                  className={`flex items-start gap-2 p-3 transition-colors ${
                    active
                      ? "bg-zinc-100 dark:bg-zinc-800/80"
                      : "hover:bg-zinc-50 dark:hover:bg-zinc-800/40"
                  }`}
                >
                  {batchMode && (
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleTopicSelection(item.topicId)}
                      className="mt-1 h-3.5 w-3.5 shrink-0 cursor-pointer rounded border-zinc-300"
                    />
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      batchMode
                        ? toggleTopicSelection(item.topicId)
                        : setSelectedTopicId(item.topicId)
                    }
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="mb-1 flex items-center gap-1.5 text-[11px]">
                      <span className="inline-flex items-center gap-1 rounded bg-zinc-200/70 px-1.5 py-0.5 font-medium text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200">
                        {item.chatType === "group" ? (
                          <Users className="h-2.5 w-2.5" />
                        ) : (
                          <MessageSquare className="h-2.5 w-2.5" />
                        )}
                        {item.chatType === "group" ? "群聊" : "单聊"}
                      </span>
                      <span className="text-zinc-400">{item.messageCount} 条</span>
                      {item.hasSummary && (
                        <span className="rounded bg-blue-50 px-1 text-[10px] text-blue-600 dark:bg-blue-950/70 dark:text-blue-300">
                          摘要
                        </span>
                      )}
                      <span className="ml-auto text-zinc-400">
                        {formatRelativeTime(item.lastMessageAt)}
                      </span>
                    </div>
                    <div className="truncate text-xs font-medium text-zinc-900 dark:text-zinc-100">
                      {item.title || speakerNames || item.topicId}
                    </div>
                    {item.title && speakerNames && (
                      <div className="truncate text-[10px] text-zinc-400">{speakerNames}</div>
                    )}
                    <p className="mt-0.5 line-clamp-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                      {item.preview || "（空内容）"}
                    </p>
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Right detail pane */}
      <div className="flex min-w-0 flex-1 flex-col">
        {!detail ? (
          <div className="flex flex-1 items-center justify-center text-sm text-zinc-400">
            {loadingDetail ? "加载对话详情..." : "请选择左侧话题查看对话历史"}
          </div>
        ) : (
          <>
            {/* Topic header */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-white px-5 py-3 dark:border-zinc-800 dark:bg-zinc-900/40">
              <div className="min-w-0 flex-1">
                {editingTitle ? (
                  <div className="flex max-w-md items-center gap-1.5">
                    <input
                      type="text"
                      autoFocus
                      value={titleDraft}
                      onChange={(e) => setTitleDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleSaveTitle();
                        if (e.key === "Escape") setEditingTitle(false);
                      }}
                      placeholder="输入易读的话题标题（留空恢复默认）"
                      className="flex-1 rounded-md border border-zinc-300 bg-white px-2.5 py-1 text-xs outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
                    />
                    <button
                      type="button"
                      disabled={savingTitle}
                      onClick={() => void handleSaveTitle()}
                      className="rounded-md bg-zinc-900 p-1.5 text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
                    >
                      <Check className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingTitle(false)}
                      className="rounded-md border border-zinc-200 p-1.5 text-zinc-500 hover:bg-zinc-100 dark:border-zinc-700"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                      {detail.title || detail.topicId}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setTitleDraft(detail.title ?? "");
                        setEditingTitle(true);
                      }}
                      title="重命名话题"
                      className="rounded p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                    >
                      <Edit3 className="h-3 w-3" />
                    </button>
                    <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                      {detail.chatType === "group" ? "群聊" : "单聊"}
                    </span>
                  </div>
                )}
                <p className="mt-0.5 text-[11px] text-zinc-400">
                  {detail.title && <span className="mr-2 font-mono">{detail.topicId} ·</span>}共{" "}
                  {detail.messages.length} 条消息 · 最近提取记忆：
                  {detail.lastExtractedAt ? formatDateTime(detail.lastExtractedAt) : "尚未提取"}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleExportMarkdown}
                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>导出 MD</span>
                </button>
                <button
                  type="button"
                  disabled={!botOnline || extracting}
                  title={!botOnline ? "Bot 离线时无法触发记忆提取" : undefined}
                  onClick={handleExtract}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>{extracting ? "提取中..." : "立即提取记忆"}</span>
                </button>
                <button
                  type="button"
                  onClick={handleDeleteConversation}
                  title="删除整个对话"
                  className="rounded-lg p-1.5 text-zinc-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/60"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {/* In-conversation search & filter toolbar */}
            <div className="flex flex-wrap items-center gap-2 border-b border-zinc-200 bg-zinc-50/70 px-5 py-2 dark:border-zinc-800 dark:bg-zinc-950/40">
              <div className="relative min-w-[200px] flex-1">
                <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-zinc-400" />
                <input
                  type="text"
                  value={msgSearch}
                  onChange={(e) => setMsgSearch(e.target.value)}
                  placeholder="在当前对话内搜索消息内容或发言人..."
                  className="w-full rounded-lg border border-zinc-200 bg-white py-1 pr-7 pl-8 text-xs outline-none focus:border-zinc-900 dark:border-zinc-800 dark:bg-zinc-900"
                />
                {msgSearch && (
                  <button
                    type="button"
                    onClick={() => setMsgSearch("")}
                    className="absolute top-1.5 right-2 text-zinc-400 hover:text-zinc-600"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              <div className="flex items-center gap-1 rounded-lg bg-zinc-200/60 p-0.5 text-[11px] dark:bg-zinc-900">
                {(
                  [
                    { id: "all", label: "全部" },
                    { id: "user", label: "用户" },
                    { id: "assistant", label: "Bot" },
                  ] as const
                ).map((role) => (
                  <button
                    key={role.id}
                    type="button"
                    onClick={() => setMsgRoleFilter(role.id)}
                    className={`rounded-md px-2.5 py-0.5 font-medium ${
                      msgRoleFilter === role.id
                        ? "bg-white text-zinc-900 shadow-2xs dark:bg-zinc-800 dark:text-white"
                        : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400"
                    }`}
                  >
                    {role.label}
                  </button>
                ))}
              </div>
              {(msgSearch.trim() || msgRoleFilter !== "all") && (
                <span className="text-[11px] text-zinc-500">
                  匹配 {filteredMessages.length} / {detail.messages.length} 条
                </span>
              )}
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-5">
              {/* Rolling summary card (view / edit / clear / rebuild) */}
              <div className="rounded-xl border border-blue-200/70 bg-blue-50/40 p-3.5 dark:border-blue-900/50 dark:bg-blue-950/20">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setSummaryExpanded((v) => !v)}
                    className="inline-flex items-center gap-1.5 text-left text-xs font-semibold text-blue-800 dark:text-blue-300"
                  >
                    {summaryExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {detail.summary
                        ? `滚动压缩摘要（覆盖至消息 #${detail.summaryUntilMessageId ?? "—"}）`
                        : "滚动压缩摘要（尚未生成）"}
                    </span>
                  </button>
                  <div className="flex items-center gap-1.5 text-[11px]">
                    <button
                      type="button"
                      disabled={savingSummary || rebuildingSummary}
                      onClick={() => {
                        setSummaryDraft(detail.summary ?? "");
                        setSummaryExpanded(true);
                        setEditingSummary(true);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-white/80 px-2 py-1 text-blue-700 hover:bg-blue-100/70 disabled:opacity-50 dark:border-blue-800 dark:bg-zinc-900/60 dark:text-blue-300"
                    >
                      <Edit3 className="h-3 w-3" />
                      <span>{detail.summary ? "编辑" : "手动编写"}</span>
                    </button>
                    <button
                      type="button"
                      disabled={!botOnline || rebuildingSummary || detail.messages.length === 0}
                      title={!botOnline ? "Bot 离线时无法调用模型重建摘要" : undefined}
                      onClick={() => void handleRebuildSummary()}
                      className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-white/80 px-2 py-1 text-blue-700 hover:bg-blue-100/70 disabled:opacity-50 dark:border-blue-800 dark:bg-zinc-900/60 dark:text-blue-300"
                    >
                      <RefreshCw className={`h-3 w-3 ${rebuildingSummary ? "animate-spin" : ""}`} />
                      <span>{rebuildingSummary ? "生成中..." : "AI 重建摘要"}</span>
                    </button>
                    {detail.summary && (
                      <button
                        type="button"
                        disabled={savingSummary || rebuildingSummary}
                        onClick={() => void handleClearSummary()}
                        className="rounded-md border border-rose-200 bg-white/80 px-2 py-1 text-rose-600 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-900/60 dark:bg-zinc-900/60 dark:text-rose-400"
                      >
                        清空
                      </button>
                    )}
                  </div>
                </div>

                {summaryExpanded && editingSummary && (
                  <div className="mt-2.5 space-y-2">
                    <textarea
                      rows={4}
                      value={summaryDraft}
                      onChange={(e) => setSummaryDraft(e.target.value)}
                      placeholder="填写或修正该话题的历史摘要（保存后立即影响后续对话上下文；留空等同于清空）"
                      className="w-full rounded-lg border border-blue-300 bg-white p-2.5 text-xs leading-relaxed outline-none focus:border-blue-600 dark:border-blue-800 dark:bg-zinc-950"
                    />
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setEditingSummary(false)}
                        className="rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={savingSummary}
                        onClick={() => void handleSaveSummary()}
                        className="rounded-md bg-blue-600 px-3 py-1 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                      >
                        {savingSummary ? "保存中..." : "保存摘要"}
                      </button>
                    </div>
                  </div>
                )}

                {summaryExpanded && !editingSummary && detail.summary && (
                  <p className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-zinc-700 dark:text-zinc-300">
                    {highlightText(detail.summary, msgSearch)}
                  </p>
                )}
              </div>

              {/* Messages */}
              {filteredMessages.length === 0 ? (
                <div className="rounded-xl border border-dashed border-zinc-200 py-10 text-center text-xs text-zinc-400 dark:border-zinc-800">
                  {detail.messages.length === 0 ? "该话题暂无消息" : "没有匹配当前筛选条件的消息"}
                </div>
              ) : (
                <div className="space-y-3">
                  {filteredMessages.map((msg) => {
                    const isAssistant = msg.role === "assistant";
                    const isEditing = editingMsgId === msg.id;
                    return (
                      <div
                        key={msg.id}
                        className={`group rounded-xl border p-3.5 ${
                          isAssistant
                            ? "border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/60"
                            : "border-zinc-200/70 bg-zinc-50 dark:border-zinc-800/60 dark:bg-zinc-900/30"
                        }`}
                      >
                        <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-zinc-400">
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-zinc-700 dark:text-zinc-200">
                              {isAssistant
                                ? "per_bot"
                                : msg.senderName ?? msg.senderOpenId ?? "User"}
                            </span>
                            {detail.summaryUntilMessageId !== null &&
                              msg.id <= detail.summaryUntilMessageId && (
                                <span className="rounded bg-blue-50 px-1.5 py-0.2 text-[10px] text-blue-600 dark:bg-blue-950/60 dark:text-blue-300">
                                  已压缩入摘要
                                </span>
                              )}
                          </div>
                          <div className="flex items-center gap-2">
                            <span>
                              #{msg.id} · {formatDateTime(msg.createdAt)}
                            </span>
                            {!isEditing && (
                              <div className="inline-flex items-center gap-0.5 opacity-70 transition-opacity group-hover:opacity-100">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingMsgId(msg.id);
                                    setEditingMsgText(msg.content);
                                  }}
                                  title="编辑此消息"
                                  className="rounded p-1 text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-800 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                                >
                                  <Edit3 className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteMessage(msg)}
                                  title="删除此消息"
                                  className="rounded p-1 text-zinc-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/60"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              </div>
                            )}
                          </div>
                        </div>

                        {isEditing ? (
                          <div className="space-y-2">
                            <textarea
                              rows={4}
                              value={editingMsgText}
                              onChange={(e) => setEditingMsgText(e.target.value)}
                              className="w-full rounded-lg border border-zinc-300 bg-white p-2.5 text-sm leading-relaxed outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
                            />
                            <div className="flex justify-end gap-2">
                              <button
                                type="button"
                                onClick={() => setEditingMsgId(null)}
                                className="rounded-md border border-zinc-200 px-2.5 py-1 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300"
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                disabled={savingMsg || !editingMsgText.trim()}
                                onClick={() => void handleSaveMessage(msg)}
                                className="rounded-md bg-zinc-900 px-3 py-1 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
                              >
                                {savingMsg ? "保存中..." : "保存修改"}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="whitespace-pre-wrap text-sm leading-relaxed text-zinc-800 dark:text-zinc-200">
                            {highlightText(msg.content, msgSearch)}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
