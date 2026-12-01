import {
  Check,
  Clock,
  Edit3,
  Globe,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  User,
  X,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api/client";
import type { KnownUser, MemoryItem, ProposalItem } from "../types/api";
import { formatDateTime, formatExpiryCountdown, formatUserLabel } from "../utils/format";

type MemorySubTab = "active" | "pending" | "history";

const SOURCE_LABELS: Record<string, string> = {
  remember: "/remember 指令",
  model: "对话中模型提议",
  idle_extraction: "空闲自动提取",
};

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  accepted: {
    label: "已通过",
    cls: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300",
  },
  rejected: {
    label: "已拒绝",
    cls: "bg-rose-100 text-rose-700 dark:bg-rose-950/70 dark:text-rose-300",
  },
  expired: {
    label: "已过期",
    cls: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400",
  },
};

export function MemoriesPage({
  initialSubTab = "active",
  onNotify,
  onStatusChanged,
}: {
  initialSubTab?: MemorySubTab;
  onNotify: (kind: "success" | "error" | "info", text: string) => void;
  onStatusChanged: () => void;
}) {
  const [subTab, setSubTab] = useState<MemorySubTab>(initialSubTab);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [users, setUsers] = useState<KnownUser[]>([]);
  const [selectedUser, setSelectedUser] = useState<string>("");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [pending, setPending] = useState<ProposalItem[]>([]);
  const [history, setHistory] = useState<ProposalItem[]>([]);
  const [historyFilter, setHistoryFilter] = useState<string>("all");
  const [loading, setLoading] = useState(true);
  const [selectedProposalIds, setSelectedProposalIds] = useState<number[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);

  // Create / edit memory modal
  const [createOpen, setCreateOpen] = useState(false);
  const [createUser, setCreateUser] = useState("");
  const [customOpenId, setCustomOpenId] = useState("");
  const [createContent, setCreateContent] = useState("");
  const [editingMemory, setEditingMemory] = useState<MemoryItem | null>(null);
  const [editMemoryText, setEditMemoryText] = useState("");

  // Edit proposal before approving
  const [editingProposalId, setEditingProposalId] = useState<number | null>(null);
  const [editProposalText, setEditProposalText] = useState("");

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const loadMemories = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      try {
        const res = await api.getMemories(
          {
            ...(selectedUser ? { user: selectedUser } : {}),
            ...(debouncedSearch ? { q: debouncedSearch } : {}),
          },
          signal,
        );
        setMemories(res.memories);
        setUsers(res.users);
        setCreateUser((prev) => {
          if (prev || res.users.length === 0) return prev;
          const owner = res.users.find((u) => u.isOwner) ?? res.users[0];
          return owner ? owner.openId : prev;
        });
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        onNotify("error", err instanceof ApiError ? err.message : "加载记忆数据失败");
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [selectedUser, debouncedSearch, onNotify],
  );

  const loadProposals = useCallback(async () => {
    try {
      const [pendingRes, historyRes] = await Promise.all([
        api.getProposals("pending"),
        api.getProposals("history"),
      ]);
      setPending(pendingRes.proposals);
      setHistory(historyRes.proposals);
      const pendingSet = new Set(pendingRes.proposals.map((p) => p.id));
      setSelectedProposalIds((prev) => prev.filter((id) => pendingSet.has(id)));
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "加载记忆提议失败");
    }
  }, [onNotify]);

  useEffect(() => {
    const controller = new AbortController();
    void loadMemories(controller.signal);
    return () => controller.abort();
  }, [loadMemories]);

  useEffect(() => {
    void loadProposals();
  }, [loadProposals]);

  async function handleCreateMemory(e: FormEvent) {
    e.preventDefault();
    const targetOpenId = createUser === "__custom__" ? customOpenId.trim() : createUser;
    if (!targetOpenId || !createContent.trim()) {
      onNotify("error", "请填写用户 OpenID 和记忆内容");
      return;
    }
    try {
      await api.createMemory({ userOpenId: targetOpenId, content: createContent.trim() });
      setCreateOpen(false);
      setCreateContent("");
      setCustomOpenId("");
      onNotify("success", "已新增记忆并立即生效");
      await loadMemories();
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "新增记忆失败");
    }
  }

  async function handleUpdateMemory(e: FormEvent) {
    e.preventDefault();
    if (!editingMemory || !editMemoryText.trim()) return;
    try {
      await api.updateMemory(editingMemory.id, editMemoryText.trim());
      setEditingMemory(null);
      onNotify("success", "已更新记忆内容");
      await loadMemories();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "更新失败");
    }
  }

  async function handleDeleteMemory(item: MemoryItem) {
    if (!window.confirm(`确定删除记忆 #${item.id} 吗？\n\n「${item.content}」`)) return;
    try {
      await api.deleteMemory(item.id);
      onNotify("success", `已删除记忆 #${item.id}`);
      await loadMemories();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "删除失败");
    }
  }

  async function handleApproveProposal(proposal: ProposalItem, editedContent?: string) {
    try {
      const res = await api.approveProposal(proposal.id, editedContent);
      setEditingProposalId(null);
      onNotify(
        "success",
        res.cardSynced
          ? "提议已通过并同步更新飞书卡片"
          : "提议已通过（Bot 离线或无关联卡片，未回写飞书）",
      );
      await Promise.all([loadMemories(), loadProposals()]);
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "审批失败");
    }
  }

  async function handleRejectProposal(proposal: ProposalItem) {
    try {
      const res = await api.rejectProposal(proposal.id);
      onNotify(
        "info",
        res.cardSynced ? "已拒绝提议并同步更新飞书卡片" : "已拒绝提议",
      );
      await loadProposals();
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "拒绝失败");
    }
  }

  async function handleAdoptProposal(proposal: ProposalItem) {
    try {
      await api.adoptProposal(proposal.id);
      onNotify("success", "已重新采纳为正式记忆");
      await Promise.all([loadMemories(), loadProposals()]);
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "采纳失败");
    }
  }

  function toggleProposalSelection(id: number) {
    setSelectedProposalIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  async function handleBatchProposals(action: "approve" | "reject") {
    if (selectedProposalIds.length === 0) return;
    setBatchBusy(true);
    try {
      const res = await api.batchProposals(action, selectedProposalIds);
      setSelectedProposalIds([]);
      onNotify(
        action === "approve" ? "success" : "info",
        action === "approve"
          ? `已批量通过 ${res.resolved} 条提议（同步更新 ${res.syncedCards} 张飞书卡片）`
          : `已批量拒绝 ${res.resolved} 条提议（同步更新 ${res.syncedCards} 张飞书卡片）`,
      );
      await Promise.all([loadMemories(), loadProposals()]);
      onStatusChanged();
    } catch (err) {
      onNotify("error", err instanceof ApiError ? err.message : "批量审批失败");
    } finally {
      setBatchBusy(false);
    }
  }

  const filteredHistory =
    historyFilter === "all" ? history : history.filter((item) => item.status === historyFilter);

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-6">
      {/* Sub-navigation bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 pb-3 dark:border-zinc-800">
        <div className="flex items-center gap-1 rounded-lg bg-zinc-100 p-1 dark:bg-zinc-900">
          {(
            [
              { id: "active", label: "已生效记忆", count: memories.length },
              { id: "pending", label: "待审批提议", count: pending.length },
              { id: "history", label: "提议历史", count: history.length },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubTab(tab.id)}
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                subTab === tab.id
                  ? "bg-white text-zinc-950 shadow-2xs dark:bg-zinc-800 dark:text-white"
                  : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
              }`}
            >
              <span>{tab.label}</span>
              <span
                className={`rounded-full px-1.5 py-0.2 text-[11px] ${
                  tab.id === "pending" && tab.count > 0
                    ? "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                    : "bg-zinc-200/70 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300"
                }`}
              >
                {tab.count}
              </span>
            </button>
          ))}
        </div>

        {subTab === "active" && (
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新增记忆</span>
          </button>
        )}
      </div>

      {/* Active Memories */}
      {subTab === "active" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-[240px] flex-1">
              <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-zinc-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索记忆内容或用户 OpenID..."
                className="w-full rounded-lg border border-zinc-200 bg-white py-2 pr-3 pl-9 text-sm outline-none focus:border-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:focus:border-zinc-400"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setSelectedUser("")}
                className={`rounded-full border px-3 py-1 text-xs transition-colors ${
                  selectedUser === ""
                    ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
                    : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
                }`}
              >
                全部用户
              </button>
              {users.map((u) => (
                <button
                  key={u.openId}
                  type="button"
                  onClick={() => setSelectedUser(u.openId)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors ${
                    selectedUser === u.openId
                      ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
                      : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
                  }`}
                >
                  {u.isOwner ? <Globe className="h-3 w-3" /> : <User className="h-3 w-3" />}
                  <span>{u.name ?? u.openId.slice(0, 12)}</span>
                  {u.isOwner && (
                    <span className="rounded bg-emerald-500/15 px-1 text-[10px] text-emerald-700 dark:text-emerald-300">
                      Owner·全局
                    </span>
                  )}
                  <span className="opacity-60">{u.memoryCount}</span>
                </button>
              ))}
            </div>
          </div>

          {loading ? (
            <div className="py-12 text-center text-sm text-zinc-400">加载中...</div>
          ) : memories.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-200 bg-white py-14 text-center dark:border-zinc-800 dark:bg-zinc-900/40">
              <p className="text-sm text-zinc-500 dark:text-zinc-400">暂无符合条件的已生效记忆</p>
              <p className="mt-1 text-xs text-zinc-400">
                可点击右上角「新增记忆」直接添加，或等待对话中自动提取后审批
              </p>
            </div>
          ) : (
            <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/50">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-zinc-200 bg-zinc-50/70 text-xs text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
                  <tr>
                    <th className="w-16 px-4 py-2.5 font-medium">ID</th>
                    <th className="w-56 px-4 py-2.5 font-medium">归属用户</th>
                    <th className="px-4 py-2.5 font-medium">记忆内容</th>
                    <th className="w-40 px-4 py-2.5 font-medium">更新时间</th>
                    <th className="w-24 px-4 py-2.5 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
                  {memories.map((item) => (
                    <tr
                      key={item.id}
                      className="hover:bg-zinc-50/80 dark:hover:bg-zinc-800/30"
                    >
                      <td className="px-4 py-3 font-mono text-xs text-zinc-400">#{item.id}</td>
                      <td className="px-4 py-3 align-top">
                        <div className="flex flex-col gap-0.5">
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium text-zinc-900 dark:text-zinc-100">
                              {item.userName ?? item.userOpenId}
                            </span>
                            {item.isOwner && (
                              <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                                全局生效
                              </span>
                            )}
                          </div>
                          {item.userName && (
                            <span className="font-mono text-[11px] text-zinc-400">
                              {item.userOpenId}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 leading-relaxed text-zinc-800 dark:text-zinc-200">
                        {item.content}
                      </td>
                      <td className="px-4 py-3 text-xs text-zinc-500 dark:text-zinc-400">
                        {formatDateTime(item.updatedAt)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingMemory(item);
                              setEditMemoryText(item.content);
                            }}
                            title="编辑"
                            className="rounded p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteMemory(item)}
                            title="删除"
                            className="rounded p-1.5 text-zinc-500 hover:bg-rose-50 hover:text-rose-600 dark:text-zinc-400 dark:hover:bg-rose-950/60 dark:hover:text-rose-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Pending Proposals */}
      {subTab === "pending" && (
        <div className="space-y-3">
          {pending.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-white px-4 py-2.5 text-xs dark:border-zinc-800 dark:bg-zinc-900/50">
              <label className="inline-flex cursor-pointer items-center gap-2 text-zinc-600 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={selectedProposalIds.length === pending.length && pending.length > 0}
                  onChange={(e) =>
                    setSelectedProposalIds(e.target.checked ? pending.map((p) => p.id) : [])
                  }
                  className="h-3.5 w-3.5 rounded border-zinc-300"
                />
                <span>
                  全选（已选 {selectedProposalIds.length} / {pending.length}）
                </span>
              </label>
              {selectedProposalIds.length > 0 && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={batchBusy}
                    onClick={() => handleBatchProposals("reject")}
                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-3 py-1 text-xs text-zinc-600 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300"
                  >
                    <X className="h-3.5 w-3.5" />
                    <span>批量拒绝 ({selectedProposalIds.length})</span>
                  </button>
                  <button
                    type="button"
                    disabled={batchBusy}
                    onClick={() => handleBatchProposals("approve")}
                    className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
                  >
                    <Check className="h-3.5 w-3.5" />
                    <span>批量通过 ({selectedProposalIds.length})</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {pending.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-200 bg-white py-14 text-center dark:border-zinc-800 dark:bg-zinc-900/40">
              <p className="text-sm text-zinc-500 dark:text-zinc-400">当前没有待审批的记忆提议</p>
            </div>
          ) : (
            pending.map((p) => {
              const isEditing = editingProposalId === p.id;
              const isSelected = selectedProposalIds.includes(p.id);
              return (
                <div
                  key={p.id}
                  className={`rounded-xl border bg-white p-4 transition-colors dark:bg-zinc-900/50 ${
                    isSelected
                      ? "border-zinc-900 dark:border-zinc-300"
                      : "border-zinc-200 dark:border-zinc-800"
                  }`}
                >
                  <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleProposalSelection(p.id)}
                      className="h-3.5 w-3.5 cursor-pointer rounded border-zinc-300"
                    />
                    <span className="font-mono text-zinc-400">#{p.id}</span>
                    <span className="font-medium text-zinc-900 dark:text-zinc-100">
                      {formatUserLabel(p.userOpenId, p.userName)}
                    </span>
                    {p.isOwner && (
                      <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                        Owner·全局
                      </span>
                    )}
                    <span className="rounded bg-zinc-100 px-2 py-0.5 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                      {SOURCE_LABELS[p.source] ?? p.source}
                    </span>
                    <span
                      className={`rounded px-2 py-0.5 ${
                        p.targetMemoryId !== null
                          ? "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                          : "bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300"
                      }`}
                    >
                      {p.targetMemoryId !== null ? `更新记忆 #${p.targetMemoryId}` : "新增记忆"}
                    </span>
                    <span className="ml-auto inline-flex items-center gap-1 text-zinc-400">
                      <Clock className="h-3 w-3" />
                      {formatExpiryCountdown(p.expiresAt)}
                    </span>
                  </div>

                  {p.targetMemoryId !== null && p.targetMemoryContent && (
                    <div className="mb-3 grid gap-2 sm:grid-cols-2">
                      <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
                        <div className="mb-1 text-[11px] font-medium text-zinc-400">原记忆内容</div>
                        <p className="text-sm text-zinc-600 line-through dark:text-zinc-400">
                          {p.targetMemoryContent}
                        </p>
                      </div>
                      <div className="rounded-lg border border-emerald-200 bg-emerald-50/40 p-3 dark:border-emerald-900/60 dark:bg-emerald-950/20">
                        <div className="mb-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                          建议更新为
                        </div>
                        <p className="text-sm text-zinc-900 dark:text-zinc-100">{p.content}</p>
                      </div>
                    </div>
                  )}

                  {!(p.targetMemoryId !== null && p.targetMemoryContent) && !isEditing && (
                    <p className="mb-3 rounded-lg bg-zinc-50 p-3 text-sm leading-relaxed text-zinc-800 dark:bg-zinc-950/60 dark:text-zinc-200">
                      {p.content}
                    </p>
                  )}

                  {isEditing && (
                    <div className="mb-3 space-y-2">
                      <textarea
                        rows={3}
                        value={editProposalText}
                        onChange={(e) => setEditProposalText(e.target.value)}
                        className="w-full rounded-lg border border-zinc-300 bg-white p-2.5 text-sm outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:focus:border-zinc-300"
                      />
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {isEditing ? (
                      <>
                        <button
                          type="button"
                          onClick={() => setEditingProposalId(null)}
                          className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          onClick={() => handleApproveProposal(p, editProposalText.trim())}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
                        >
                          <Check className="h-3.5 w-3.5" />
                          <span>保存并通过</span>
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => handleRejectProposal(p)}
                          className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs text-zinc-600 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 dark:border-zinc-700 dark:text-zinc-300 dark:hover:border-rose-900 dark:hover:bg-rose-950/50 dark:hover:text-rose-400"
                        >
                          <X className="h-3.5 w-3.5" />
                          <span>拒绝</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingProposalId(p.id);
                            setEditProposalText(p.content);
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                          <span>编辑后通过</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleApproveProposal(p)}
                          className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                        >
                          <Check className="h-3.5 w-3.5" />
                          <span>通过</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* Proposal History */}
      {subTab === "history" && (
        <div className="space-y-3">
          <div className="flex items-center gap-1.5">
            {(
              [
                { id: "all", label: "全部" },
                { id: "accepted", label: "已通过" },
                { id: "rejected", label: "已拒绝" },
                { id: "expired", label: "已过期" },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setHistoryFilter(f.id)}
                className={`rounded-full border px-3 py-1 text-xs ${
                  historyFilter === f.id
                    ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
                    : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          {filteredHistory.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-200 bg-white py-14 text-center text-sm text-zinc-400 dark:border-zinc-800 dark:bg-zinc-900/40">
              暂无提议历史记录
            </div>
          ) : (
            <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/50">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-zinc-200 bg-zinc-50/70 text-xs text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
                  <tr>
                    <th className="w-24 px-4 py-2.5 font-medium">状态</th>
                    <th className="w-48 px-4 py-2.5 font-medium">用户</th>
                    <th className="px-4 py-2.5 font-medium">提议内容</th>
                    <th className="w-32 px-4 py-2.5 font-medium">来源</th>
                    <th className="w-40 px-4 py-2.5 font-medium">处理时间</th>
                    <th className="w-28 px-4 py-2.5 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
                  {filteredHistory.map((item) => {
                    const badge = STATUS_BADGE[item.status] ?? {
                      label: item.status,
                      cls: "bg-zinc-100 text-zinc-600",
                    };
                    return (
                      <tr key={item.id} className="hover:bg-zinc-50/80 dark:hover:bg-zinc-800/30">
                        <td className="px-4 py-3">
                          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${badge.cls}`}>
                            {badge.label}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-xs">
                          <div className="font-medium text-zinc-900 dark:text-zinc-100">
                            {item.userName ?? item.userOpenId}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-zinc-700 dark:text-zinc-300">
                          {item.content}
                        </td>
                        <td className="px-4 py-3 text-xs text-zinc-500 dark:text-zinc-400">
                          {SOURCE_LABELS[item.source] ?? item.source}
                        </td>
                        <td className="px-4 py-3 text-xs text-zinc-500 dark:text-zinc-400">
                          {formatDateTime(item.resolvedAt ?? item.createdAt)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {(item.status === "expired" || item.status === "rejected") && (
                            <button
                              type="button"
                              onClick={() => handleAdoptProposal(item)}
                              className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1 text-xs text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                            >
                              <RotateCcw className="h-3 w-3" />
                              <span>重新采纳</span>
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Create Memory Modal */}
      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-xl border border-zinc-200 bg-white p-5 shadow-xl dark:border-zinc-800 dark:bg-zinc-900">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-sm font-semibold">新增记忆（Owner 直接生效）</h2>
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleCreateMemory} className="space-y-4">
              <div>
                <label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                  归属用户
                </label>
                <select
                  value={createUser}
                  onChange={(e) => setCreateUser(e.target.value)}
                  className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
                >
                  {users.map((u) => (
                    <option key={u.openId} value={u.openId}>
                      {formatUserLabel(u.openId, u.name)}
                      {u.isOwner ? " [Owner · 全局]" : ""}
                    </option>
                  ))}
                  <option value="__custom__">手动输入其他 OpenID...</option>
                </select>
              </div>
              {createUser === "__custom__" && (
                <div>
                  <label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                    用户 OpenID
                  </label>
                  <input
                    type="text"
                    value={customOpenId}
                    onChange={(e) => setCustomOpenId(e.target.value)}
                    placeholder="ou_xxxxxxxxxxxxxxxx"
                    className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-sm outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </div>
              )}
              <div>
                <label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                  记忆内容（注意：所有记忆对群聊公开，请勿写入敏感隐私）
                </label>
                <textarea
                  rows={4}
                  value={createContent}
                  onChange={(e) => setCreateContent(e.target.value)}
                  placeholder="例如：偏好简洁的技术回答，常用 Go 和 TypeScript"
                  className="w-full rounded-lg border border-zinc-200 bg-white p-2.5 text-sm outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="rounded-lg border border-zinc-200 px-3.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900"
                >
                  保存记忆
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit Memory Modal */}
      {editingMemory && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-xl border border-zinc-200 bg-white p-5 shadow-xl dark:border-zinc-800 dark:bg-zinc-900">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-sm font-semibold">编辑记忆 #{editingMemory.id}</h2>
              <button
                type="button"
                onClick={() => setEditingMemory(null)}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleUpdateMemory} className="space-y-4">
              <textarea
                rows={4}
                value={editMemoryText}
                onChange={(e) => setEditMemoryText(e.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-white p-2.5 text-sm outline-none focus:border-zinc-900 dark:border-zinc-700 dark:bg-zinc-950"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditingMemory(null)}
                  className="rounded-lg border border-zinc-200 px-3.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900"
                >
                  保存修改
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
