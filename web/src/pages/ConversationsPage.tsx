import {
  ChevronDown,
  ChevronRight,
  MessageSquare,
  Search,
  Sparkles,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api/client";
import type { ConversationDetail, ConversationListItem } from "../types/api";
import { formatDateTime, formatRelativeTime } from "../utils/format";

export function ConversationsPage({
  botOnline,
  onNotify,
  onJumpToPendingProposals,
}: {
  botOnline: boolean;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
  onJumpToPendingProposals: () => void;
}) {
  const [items, setItems] = useState<ConversationListItem[]>([]);
  const [selectedTopicId, setSelectedTopicId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [search, setSearch] = useState("");
  const [chatType, setChatType] = useState("all");
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(true);
  const [extracting, setExtracting] = useState(false);

  const loadList = useCallback(async () => {
    setLoadingList(true);
    try {
      const res = await api.getConversations({
        ...(search.trim() ? { q: search.trim() } : {}),
        chatType,
      });
      setItems(res.conversations);
      if (res.conversations.length > 0 && !selectedTopicId) {
        setSelectedTopicId(res.conversations[0]?.topicId ?? null);
      }
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "加载对话列表失败");
    } finally {
      setLoadingList(false);
    }
  }, [search, chatType, selectedTopicId, onNotify]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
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
      const updated = await api.getConversation(detail.topicId);
      setDetail(updated);
      await loadList();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "触发记忆提取失败");
    } finally {
      setExtracting(false);
    }
  }

  return (
    <div className="flex h-full min-h-0">
      {/* Left thread list */}
      <div className="flex w-80 shrink-0 flex-col border-r border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/40">
        <div className="space-y-2 border-b border-zinc-200 p-3 dark:border-zinc-800">
          <div className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-zinc-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索话题内容或发言人..."
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 py-1.5 pr-3 pl-8 text-xs outline-none focus:border-zinc-900 focus:bg-white dark:border-zinc-800 dark:bg-zinc-950"
            />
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
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800/70">
          {loadingList ? (
            <div className="p-6 text-center text-xs text-zinc-400">加载中...</div>
          ) : items.length === 0 ? (
            <div className="p-6 text-center text-xs text-zinc-400">暂无对话记录</div>
          ) : (
            items.map((item) => {
              const active = item.topicId === selectedTopicId;
              const speakerNames = item.speakers
                .map((s) => s.name ?? s.openId.slice(0, 10))
                .join("、");
              return (
                <button
                  key={item.topicId}
                  type="button"
                  onClick={() => setSelectedTopicId(item.topicId)}
                  className={`block w-full p-3 text-left transition-colors ${
                    active
                      ? "bg-zinc-100 dark:bg-zinc-800/80"
                      : "hover:bg-zinc-50 dark:hover:bg-zinc-800/40"
                  }`}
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
                    {speakerNames || item.topicId}
                  </div>
                  <p className="mt-0.5 line-clamp-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                    {item.preview || "（空内容）"}
                  </p>
                </button>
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
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-white px-5 py-3 dark:border-zinc-800 dark:bg-zinc-900/40">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs font-medium">{detail.topicId}</span>
                  <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                    {detail.chatType === "group" ? "群聊" : "单聊"}
                  </span>
                </div>
                <p className="mt-0.5 text-[11px] text-zinc-400">
                  共 {detail.messages.length} 条消息 · 最近提取记忆：
                  {detail.lastExtractedAt ? formatDateTime(detail.lastExtractedAt) : "尚未提取"}
                </p>
              </div>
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
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-5">
              {/* Rolling summary */}
              {detail.summary && (
                <div className="rounded-xl border border-blue-200/70 bg-blue-50/40 p-3.5 dark:border-blue-900/50 dark:bg-blue-950/20">
                  <button
                    type="button"
                    onClick={() => setSummaryExpanded((v) => !v)}
                    className="flex w-full items-center gap-1.5 text-left text-xs font-semibold text-blue-800 dark:text-blue-300"
                  >
                    {summaryExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    <span>
                      滚动压缩摘要（覆盖至消息 #{detail.summaryUntilMessageId ?? "—"}）
                    </span>
                  </button>
                  {summaryExpanded && (
                    <p className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-zinc-700 dark:text-zinc-300">
                      {detail.summary}
                    </p>
                  )}
                </div>
              )}

              {/* Messages */}
              <div className="space-y-3">
                {detail.messages.map((msg) => {
                  const isAssistant = msg.role === "assistant";
                  return (
                    <div
                      key={msg.id}
                      className={`rounded-xl border p-3.5 ${
                        isAssistant
                          ? "border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/60"
                          : "border-zinc-200/70 bg-zinc-50 dark:border-zinc-800/60 dark:bg-zinc-900/30"
                      }`}
                    >
                      <div className="mb-1.5 flex items-center justify-between text-[11px] text-zinc-400">
                        <span className="font-medium text-zinc-700 dark:text-zinc-200">
                          {isAssistant
                            ? "per_bot"
                            : msg.senderName ?? msg.senderOpenId ?? "User"}
                        </span>
                        <span>
                          #{msg.id} · {formatDateTime(msg.createdAt)}
                        </span>
                      </div>
                      <div className="whitespace-pre-wrap text-sm leading-relaxed text-zinc-800 dark:text-zinc-200">
                        {msg.content}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
