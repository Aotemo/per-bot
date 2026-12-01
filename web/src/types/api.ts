export type AuthStatus = {
  authRequired: boolean;
  authenticated: boolean;
};

export type SystemStatus = {
  botOnline: boolean;
  chatProvider: string;
  chatModel: string;
  embeddingModel: string;
  queueDepth: number;
  tickRunning: boolean;
  lastTickAt: number | null;
  pendingProposals: number;
  pendingIndexJobs: number;
  failedIndexJobs: number;
  openEscalations: number;
  ownerOpenId: string;
};

export type KnownUser = {
  openId: string;
  name: string | null;
  isOwner: boolean;
  memoryCount: number;
};

export type MemoryItem = {
  id: number;
  userOpenId: string;
  userName: string | null;
  isOwner: boolean;
  content: string;
  createdAt: number;
  updatedAt: number;
};

export type MemoriesResponse = {
  memories: MemoryItem[];
  users: KnownUser[];
};

export type ProposalItem = {
  id: number;
  userOpenId: string;
  userName: string | null;
  isOwner: boolean;
  content: string;
  source: "remember" | "model" | "idle_extraction" | string;
  targetMemoryId: number | null;
  targetMemoryContent: string | null;
  status: "pending" | "accepted" | "rejected" | "expired" | string;
  cardId: string | null;
  createdAt: number;
  expiresAt: number;
  resolvedAt: number | null;
};

export type SecretStatus = {
  configured: boolean;
  masked: string;
};

export type ConfigResponse = {
  yaml: {
    ownerOpenId: string;
    repositories: string[];
    chatProvider: "ollama" | "codebuddy-cli";
    chatModel: string;
    embeddingModel: string;
    rerankerModel: string;
    contextTokens: number;
    codebuddy: {
      command: string;
      extraArgs: string[];
      timeoutMs: number;
    };
    rateLimit: {
      maxRequests: number;
      windowSeconds: number;
    };
    memory: {
      proposalTtlDays: number;
      extractionIdleMinutes: number;
    };
    prompts: {
      system: string;
      extraction: string;
      summary: string;
    };
    conversation: {
      maxHistoryMessages: number;
      recentMessagesToKeep: number;
    };
    databasePath: string;
  };
  env: {
    feishuAppId: string;
    feishuAppSecret: SecretStatus;
    feishuDomain: "feishu" | "lark";
    feishuBotOpenId: string;
    ollamaUrl: string;
    ollamaApiKey: SecretStatus;
    rerankerUrl: string;
    rerankerApiKey: SecretStatus;
    githubToken: SecretStatus;
  };
  defaults: {
    prompts: {
      system: string;
      extraction: string;
      summary: string;
    };
    conversation: {
      maxHistoryMessages: number;
      recentMessagesToKeep: number;
    };
  };
  repoSyncStates: RepoSyncState[];
};

export type SecretUpdate = {
  value?: string;
  clear?: boolean;
};

export type ConfigUpdateRequest = {
  yaml: ConfigResponse["yaml"];
  env: {
    feishuAppId: string;
    feishuAppSecret?: SecretUpdate;
    feishuDomain: "feishu" | "lark";
    feishuBotOpenId: string;
    ollamaUrl: string;
    ollamaApiKey?: SecretUpdate;
    rerankerUrl: string;
    rerankerApiKey?: SecretUpdate;
    githubToken?: SecretUpdate;
  };
};

export type ConfigUpdateResponse = {
  ok: boolean;
  hotReloaded: boolean;
  hotReloadError?: string;
  requiresRestart: boolean;
  restartFields: string[];
  embeddingChanged: boolean;
};

export type TestConnectionResult = {
  ok: boolean;
  message: string;
  latencyMs: number;
};

export type RepoSyncState = {
  repoName: string;
  lastSyncedAt: number;
  branch: string;
};

export type DocumentItem = {
  id: number;
  kind: "owner" | "promoted" | "supplementary" | "repository" | string;
  name: string;
  uploaderOpenId: string;
  uploaderName: string | null;
  repoName: string | null;
  repoBranch: string | null;
  filePath: string | null;
  status: "pending" | "indexed" | "failed" | string;
  chunkCount: number;
  createdAt: number;
  updatedAt: number;
};

export type DocumentDetail = DocumentItem & {
  content: string;
};

export type DocumentsResponse = {
  documents: DocumentItem[];
  repoSyncStates: RepoSyncState[];
  indexStats: {
    done: number;
    pending: number;
    failed: number;
  };
};

export type ConversationListItem = {
  topicId: string;
  chatId: string;
  chatType: "private" | "group" | string;
  title: string | null;
  createdAt: number;
  lastMessageAt: number;
  lastExtractedAt: number | null;
  hasSummary: boolean;
  messageCount: number;
  speakers: Array<{ openId: string; name: string | null }>;
  preview: string;
};

export type ConversationMessage = {
  id: number;
  messageId: string | null;
  role: "user" | "assistant" | string;
  senderOpenId: string | null;
  senderName: string | null;
  content: string;
  createdAt: number;
};

export type ConversationDetail = {
  topicId: string;
  chatId: string;
  chatType: string;
  title: string | null;
  createdAt: number;
  lastMessageAt: number;
  lastExtractedAt: number | null;
  summary: string | null;
  summaryUntilMessageId: number | null;
  messages: ConversationMessage[];
};

export type EscalationItem = {
  id: number;
  topicId: string;
  chatId: string;
  chatType: "private" | "group" | string;
  messageId: string | null;
  askerOpenId: string;
  askerName: string | null;
  question: string;
  reason: string;
  status: "open" | "resolved" | string;
  resolutionNote: string | null;
  createdAt: number;
  resolvedAt: number | null;
};

export type DebugHitItem = {
  chunkId: number;
  documentId: number;
  kind: string;
  name: string;
  sectionPath: string | null;
  startLine: number;
  endLine: number;
  score: number;
  citation: string;
  content: string;
};

export type RetrievalDebugResult = {
  ok: boolean;
  query: string;
  ftsQuery: string | null;
  embedAvailable: boolean;
  rerankerConfigured: boolean;
  rerankerUsed: boolean;
  latencyMs: number;
  vectorHits: DebugHitItem[];
  ftsHits: DebugHitItem[];
  rrfCandidates: DebugHitItem[];
  rerankedHits: DebugHitItem[];
  finalHits: DebugHitItem[];
};
