import {
  AlertCircle,
  BookOpen,
  Brain,
  LogOut,
  MessageSquare,
  Moon,
  RefreshCw,
  Settings,
  Sun,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { SystemStatus } from "../types/api";
import { formatRelativeTime } from "../utils/format";

export type NavTab = "memories" | "config" | "knowledge" | "conversations" | "escalations";

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof Brain }> = [
  { id: "memories", label: "记忆管理", icon: Brain },
  { id: "knowledge", label: "知识库", icon: BookOpen },
  { id: "conversations", label: "对话历史", icon: MessageSquare },
  { id: "escalations", label: "待跟进上报", icon: AlertCircle },
  { id: "config", label: "配置管理", icon: Settings },
];

export function Layout({
  activeTab,
  onTabChange,
  status,
  onRefreshStatus,
  darkMode,
  onToggleTheme,
  authRequired,
  onLogout,
  children,
}: {
  activeTab: NavTab;
  onTabChange: (tab: NavTab) => void;
  status: SystemStatus | null;
  onRefreshStatus: () => void;
  darkMode: boolean;
  onToggleTheme: () => void;
  authRequired: boolean;
  onLogout: () => void;
  children: ReactNode;
}) {
  const [statusOpen, setStatusOpen] = useState(false);
  const statusContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!statusOpen) return;
    function handleMouseDown(e: MouseEvent) {
      if (statusContainerRef.current && !statusContainerRef.current.contains(e.target as Node)) {
        setStatusOpen(false);
      }
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setStatusOpen(false);
      }
    }
    window.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [statusOpen]);

  const activeTitle = NAV_ITEMS.find((i) => i.id === activeTab)?.label ?? "per_bot";
  const kbIssues = (status?.pendingIndexJobs ?? 0) + (status?.failedIndexJobs ?? 0);

  return (
    <div className="flex h-screen overflow-hidden bg-zinc-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      {/* Left sidebar */}
      <aside className="flex w-[220px] shrink-0 flex-col border-r border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/60">
        <div className="flex h-12 items-center gap-2.5 border-b border-zinc-200 px-4 dark:border-zinc-800">
          <div className="flex h-6 w-6 items-center justify-center rounded-md bg-zinc-900 text-xs font-bold text-white dark:bg-zinc-100 dark:text-zinc-900">
            P
          </div>
          <span className="text-sm font-semibold tracking-tight">per_bot</span>
          <span className="ml-auto rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
            Admin
          </span>
        </div>

        <nav className="flex-1 space-y-1 p-2.5">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            const badge =
              item.id === "memories"
                ? status?.pendingProposals ?? 0
                : item.id === "knowledge"
                  ? kbIssues
                  : item.id === "escalations"
                    ? status?.openEscalations ?? 0
                    : 0;
            const badgeTone =
              item.id === "memories"
                ? "bg-amber-100 text-amber-800 dark:bg-amber-950/80 dark:text-amber-300"
                : item.id === "escalations"
                  ? "bg-rose-100 text-rose-700 dark:bg-rose-950/80 dark:text-rose-300"
                  : (status?.failedIndexJobs ?? 0) > 0
                    ? "bg-rose-100 text-rose-700 dark:bg-rose-950/80 dark:text-rose-300"
                    : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300";

            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onTabChange(item.id)}
                className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
                  active
                    ? "bg-zinc-100 font-medium text-zinc-950 dark:bg-zinc-800 dark:text-white"
                    : "text-zinc-600 hover:bg-zinc-100/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800/50 dark:hover:text-zinc-100"
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="flex-1 text-left">{item.label}</span>
                {badge > 0 && (
                  <span className={`rounded-full px-1.5 py-0.5 text-[11px] font-medium ${badgeTone}`}>
                    {badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="space-y-1 border-t border-zinc-200 p-2.5 dark:border-zinc-800">
          <button
            type="button"
            onClick={onToggleTheme}
            className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-xs text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
          >
            {darkMode ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            <span>{darkMode ? "切换浅色模式" : "切换深色模式"}</span>
          </button>
          {authRequired && (
            <button
              type="button"
              onClick={onLogout}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-xs text-zinc-600 hover:bg-zinc-100 hover:text-rose-600 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-rose-400"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>退出登录</span>
            </button>
          )}
        </div>
      </aside>

      {/* Main area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top status bar */}
        <header className="relative flex h-12 shrink-0 items-center justify-between border-b border-zinc-200 bg-white px-6 dark:border-zinc-800 dark:bg-zinc-900/60">
          <h1 className="text-sm font-semibold">{activeTitle}</h1>

          <div ref={statusContainerRef} className="relative flex items-center gap-2">
            <button
              type="button"
              onClick={() => setStatusOpen((v) => !v)}
              className="flex items-center gap-2 rounded-full border border-zinc-200 bg-zinc-50 px-3 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  status?.botOnline ? "bg-emerald-500" : "bg-zinc-400"
                }`}
              />
              <span className="font-medium">
                {status?.botOnline ? "Bot 在线" : "Bot 离线（本地模式）"}
              </span>
              {status?.chatModel && (
                <span className="hidden text-zinc-500 sm:inline dark:text-zinc-400">
                  · {status.chatModel}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={onRefreshStatus}
              title="刷新运行状态"
              className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>

            {statusOpen && status && (
              <div className="absolute top-10 right-0 z-40 mt-1 w-72 rounded-xl border border-zinc-200 bg-white p-4 text-xs shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
                <div className="mb-2.5 flex items-center justify-between">
                  <span className="font-semibold text-zinc-900 dark:text-zinc-100">运行态概览</span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      status.botOnline
                        ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
                        : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400"
                    }`}
                  >
                    {status.botOnline ? "在线" : "离线"}
                  </span>
                </div>
                <dl className="space-y-1.5 text-zinc-600 dark:text-zinc-400">
                  <div className="flex justify-between">
                    <dt>对话提供方</dt>
                    <dd className="font-mono text-zinc-900 dark:text-zinc-100">
                      {status.chatProvider}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>对话模型</dt>
                    <dd className="font-mono text-zinc-900 dark:text-zinc-100">
                      {status.chatModel}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>Embedding</dt>
                    <dd className="font-mono text-zinc-900 dark:text-zinc-100">
                      {status.embeddingModel}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>LLM 队列深度</dt>
                    <dd className="text-zinc-900 dark:text-zinc-100">{status.queueDepth}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>最近后台 Tick</dt>
                    <dd className="text-zinc-900 dark:text-zinc-100">
                      {formatRelativeTime(status.lastTickAt)}
                    </dd>
                  </div>
                  <div className="flex justify-between border-t border-zinc-100 pt-1.5 dark:border-zinc-800">
                    <dt>待审批记忆提议</dt>
                    <dd className="font-medium text-amber-600 dark:text-amber-400">
                      {status.pendingProposals}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>待跟进上报</dt>
                    <dd
                      className={`font-medium ${status.openEscalations > 0 ? "text-rose-600 dark:text-rose-400" : "text-zinc-900 dark:text-zinc-100"}`}
                    >
                      {status.openEscalations}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>索引任务（待处理 / 失败）</dt>
                    <dd className="text-zinc-900 dark:text-zinc-100">
                      {status.pendingIndexJobs} /{" "}
                      <span className={status.failedIndexJobs > 0 ? "text-rose-500" : ""}>
                        {status.failedIndexJobs}
                      </span>
                    </dd>
                  </div>
                </dl>
              </div>
            )}
          </div>
        </header>

        {/* Scrollable content */}
        <main className="min-h-0 flex-1 overflow-y-auto">{children}</main>
      </div>
    </div>
  );
}
