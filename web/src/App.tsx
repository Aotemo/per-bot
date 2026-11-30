import { useCallback, useEffect, useRef, useState } from "react";
import { api, setUnauthorizedHandler } from "./api/client";
import { Layout, type NavTab } from "./components/Layout";
import { LoginScreen } from "./components/LoginScreen";
import { ToastContainer, type ToastMessage } from "./components/Toast";
import { ConfigPage } from "./pages/ConfigPage";
import { ConversationsPage } from "./pages/ConversationsPage";
import { KnowledgePage } from "./pages/KnowledgePage";
import { MemoriesPage } from "./pages/MemoriesPage";
import type { AuthStatus, SystemStatus } from "./types/api";

export function App() {
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [activeTab, setActiveTab] = useState<NavTab>("memories");
  const [memorySubTab, setMemorySubTab] = useState<"active" | "pending" | "history">("active");
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const nextToastId = useRef(1);
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    const saved = window.localStorage.getItem("per_bot_theme");
    if (saved) return saved === "dark";
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  });

  useEffect(() => {
    document.documentElement.classList.toggle("dark", darkMode);
    window.localStorage.setItem("per_bot_theme", darkMode ? "dark" : "light");
  }, [darkMode]);

  const notify = useCallback((kind: "success" | "error" | "info", text: string) => {
    const id = nextToastId.current;
    nextToastId.current += 1;
    setToasts((prev) => [...prev, { id, kind, text }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      const next = await api.getSystemStatus();
      setStatus(next);
    } catch {
      // Ignore transient status polling failures.
    }
  }, []);

  const checkAuth = useCallback(async () => {
    try {
      const res = await api.getAuthStatus();
      setAuth(res);
      if (res.authenticated) {
        await loadStatus();
      }
    } catch {
      setAuth({ authRequired: false, authenticated: true });
    }
  }, [loadStatus]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuth({ authRequired: true, authenticated: false });
    });
    void checkAuth();
    return () => setUnauthorizedHandler(null);
  }, [checkAuth]);

  useEffect(() => {
    if (!auth?.authenticated) return;
    const timer = window.setInterval(() => {
      void loadStatus();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [auth?.authenticated, loadStatus]);

  async function handleLogout() {
    await api.logout();
    setAuth({ authRequired: true, authenticated: false });
  }

  if (!auth) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-zinc-400">
        正在连接管理后台...
      </div>
    );
  }

  if (auth.authRequired && !auth.authenticated) {
    return (
      <LoginScreen
        onSuccess={() => {
          setAuth({ authRequired: true, authenticated: true });
          void loadStatus();
        }}
      />
    );
  }

  return (
    <>
      <Layout
        activeTab={activeTab}
        onTabChange={(tab) => {
          setActiveTab(tab);
          if (tab !== "memories") setMemorySubTab("active");
        }}
        status={status}
        onRefreshStatus={() => void loadStatus()}
        darkMode={darkMode}
        onToggleTheme={() => setDarkMode((v) => !v)}
        authRequired={auth.authRequired}
        onLogout={() => void handleLogout()}
      >
        {activeTab === "memories" && (
          <MemoriesPage
            initialSubTab={memorySubTab}
            onNotify={notify}
            onStatusChanged={() => void loadStatus()}
          />
        )}
        {activeTab === "config" && (
          <ConfigPage
            botOnline={status?.botOnline ?? false}
            onNotify={notify}
            onStatusChanged={() => void loadStatus()}
          />
        )}
        {activeTab === "knowledge" && (
          <KnowledgePage
            botOnline={status?.botOnline ?? false}
            onNotify={notify}
            onStatusChanged={() => void loadStatus()}
          />
        )}
        {activeTab === "conversations" && (
          <ConversationsPage
            botOnline={status?.botOnline ?? false}
            onNotify={notify}
            onJumpToPendingProposals={() => {
              setMemorySubTab("pending");
              setActiveTab("memories");
              void loadStatus();
            }}
          />
        )}
      </Layout>
      <ToastContainer
        toasts={toasts}
        onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
      />
    </>
  );
}
