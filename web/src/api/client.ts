import type {
  AuthStatus,
  ConfigResponse,
  ConfigUpdateRequest,
  ConfigUpdateResponse,
  ConversationDetail,
  ConversationListItem,
  DocumentDetail,
  DocumentsResponse,
  MemoriesResponse,
  MemoryItem,
  ProposalItem,
  SystemStatus,
  TestConnectionResult,
} from "../types/api";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { "content-type": "application/json" }),
      ...(init?.headers ?? {}),
    },
  });

  if (response.status === 401 && !path.startsWith("/api/auth/")) {
    unauthorizedHandler?.();
  }

  const text = await response.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (!response.ok) {
        throw new ApiError(response.status, text);
      }
    }
  }

  if (!response.ok) {
    const message =
      typeof data.error === "string" && data.error
        ? data.error
        : `请求失败 (${response.status})`;
    throw new ApiError(response.status, message);
  }

  return data as unknown as T;
}

export const api = {
  getAuthStatus: () => request<AuthStatus>("/api/auth/status"),
  login: (token: string) =>
    request<{ ok: boolean }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  logout: () => request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),

  getSystemStatus: () => request<SystemStatus>("/api/system/status"),

  getMemories: (params: { user?: string; q?: string } = {}) => {
    const query = new URLSearchParams();
    if (params.user) query.set("user", params.user);
    if (params.q) query.set("q", params.q);
    const qs = query.toString();
    return request<MemoriesResponse>(`/api/memories${qs ? `?${qs}` : ""}`);
  },
  createMemory: (payload: { userOpenId: string; content: string }) =>
    request<MemoryItem>("/api/memories", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateMemory: (id: number, content: string) =>
    request<MemoryItem>(`/api/memories/${id}`, {
      method: "PUT",
      body: JSON.stringify({ content }),
    }),
  deleteMemory: (id: number) =>
    request<{ ok: boolean }>(`/api/memories/${id}`, { method: "DELETE" }),

  getProposals: (status: "pending" | "history") =>
    request<{ proposals: ProposalItem[] }>(`/api/proposals?status=${status}`),
  approveProposal: (id: number, content?: string) =>
    request<{ ok: boolean; cardSynced: boolean }>(`/api/proposals/${id}/approve`, {
      method: "POST",
      body: JSON.stringify(content !== undefined ? { content } : {}),
    }),
  rejectProposal: (id: number) =>
    request<{ ok: boolean; cardSynced: boolean }>(`/api/proposals/${id}/reject`, {
      method: "POST",
    }),
  adoptProposal: (id: number, content?: string) =>
    request<{ ok: boolean; memoryId: number }>(`/api/proposals/${id}/adopt`, {
      method: "POST",
      body: JSON.stringify(content !== undefined ? { content } : {}),
    }),

  getConfig: () => request<ConfigResponse>("/api/config"),
  updateConfig: (payload: ConfigUpdateRequest) =>
    request<ConfigUpdateResponse>("/api/config", {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  testConnection: (payload: {
    target: "chat" | "ollama" | "reranker" | "github";
    ollamaUrl?: string;
    ollamaApiKey?: string;
    rerankerUrl?: string;
    rerankerApiKey?: string;
    rerankerModel?: string;
    githubToken?: string;
    repository?: string;
  }) =>
    request<TestConnectionResult>("/api/config/test-connection", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  getDocuments: (params: { kind?: string; q?: string } = {}) => {
    const query = new URLSearchParams();
    if (params.kind && params.kind !== "all") query.set("kind", params.kind);
    if (params.q) query.set("q", params.q);
    const qs = query.toString();
    return request<DocumentsResponse>(`/api/documents${qs ? `?${qs}` : ""}`);
  },
  getDocument: (id: number) => request<DocumentDetail>(`/api/documents/${id}`),
  uploadDocument: (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<{ ok: boolean; documentId: number; name: string; triggeredIndex: boolean }>(
      "/api/documents/upload",
      { method: "POST", body: form },
    );
  },
  promoteDocument: (id: number) =>
    request<{ ok: boolean }>(`/api/documents/${id}/promote`, { method: "POST" }),
  deleteDocument: (id: number) =>
    request<{ ok: boolean }>(`/api/documents/${id}`, { method: "DELETE" }),
  reindexDocuments: (scope: "failed" | "all") =>
    request<{ ok: boolean; queued: number; triggered: boolean }>("/api/documents/reindex", {
      method: "POST",
      body: JSON.stringify({ scope }),
    }),
  syncRepos: () =>
    request<{ ok: boolean; synced: string[]; failures: Array<{ repo: string; error: string }> }>(
      "/api/repos/sync",
      { method: "POST" },
    ),

  getConversations: (params: { q?: string; chatType?: string } = {}) => {
    const query = new URLSearchParams();
    if (params.q) query.set("q", params.q);
    if (params.chatType && params.chatType !== "all") query.set("chatType", params.chatType);
    const qs = query.toString();
    return request<{ conversations: ConversationListItem[] }>(
      `/api/conversations${qs ? `?${qs}` : ""}`,
    );
  },
  getConversation: (topicId: string) =>
    request<ConversationDetail>(`/api/conversations/${encodeURIComponent(topicId)}`),
  extractConversation: (topicId: string) =>
    request<{ ok: boolean; proposalsCreated: number }>(
      `/api/conversations/${encodeURIComponent(topicId)}/extract`,
      { method: "POST" },
    ),
};
