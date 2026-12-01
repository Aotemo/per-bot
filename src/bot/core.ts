import { splitMarkdownForCards } from "../adapters/feishu";
import type {
  InboundCardAction,
  InboundEvent,
  InboundFile,
  InboundMessage,
  Sender,
} from "../domain/inbound";
import {
  buildFtsQuery,
  chunkDocument,
  extractMarkdownHeadings,
  findMarkdownSectionRange,
  formatEmbeddingText,
  normalizeForFts,
  type StructuredChunk,
} from "../knowledge/chunker";
import {
  extractDocumentText,
  isIndexableTextContent,
  isRepositoryProseDoc,
  isSupportedFileName,
  serializeEmbedding,
} from "../knowledge/documents";
import type { Clock } from "../ports/clock";
import type { FeishuCloudDoc, FeishuPort, GroupMember } from "../ports/feishu";
import type { ChatMessage, LlmPort, ToolDefinition } from "../ports/llm";
import type { RepositorySyncPort } from "../ports/repository-sync";
import type { RerankerPort } from "../ports/reranker";
import {
  DEFAULT_EXTRACTION_SYSTEM_PROMPT,
  DEFAULT_MAX_HISTORY_MESSAGES,
  DEFAULT_RECENT_MESSAGES_TO_KEEP,
  DEFAULT_SUMMARY_SYSTEM_PROMPT,
  DEFAULT_SYSTEM_PROMPT,
} from "../prompts";
import type { Storage } from "../storage/database";

export type RateLimitSettings = {
  maxRequests: number;
  windowSeconds: number;
};

export type MemorySettings = {
  proposalTtlDays: number;
  extractionIdleMinutes: number;
};

export type PromptsSettings = {
  system: string;
  extraction: string;
  summary: string;
};

export type ConversationSettings = {
  maxHistoryMessages: number;
  recentMessagesToKeep: number;
};

export type BotSettings = {
  ownerOpenId: string;
  chatProvider?: "ollama" | "codebuddy-cli";
  chatModel: string;
  repositories?: string[];
  syncIntervalMs?: number;
  rateLimit?: RateLimitSettings;
  memory?: MemorySettings;
  prompts?: PromptsSettings;
  conversation?: ConversationSettings;
};

export type BotDependencies = {
  settings: BotSettings;
  storage: Storage;
  feishu: FeishuPort;
  llm: LlmPort;
  repositorySync: RepositorySyncPort;
  reranker?: RerankerPort;
  clock: Clock;
};

export type BotReloadInput = {
  settings: BotSettings;
  llm?: LlmPort;
  repositorySync?: RepositorySyncPort;
  reranker?: RerankerPort | undefined;
};

export type BotStatus = {
  chatModel: string;
  queueDepth: number;
  tickRunning: boolean;
  lastTickAt: number | null;
};

export type RepoSyncSummary = {
  synced: string[];
  failures: Array<{ repo: string; error: string }>;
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

export type ImportedFeishuDocResult = {
  documentId: number;
  name: string;
  title: string;
  url: string;
  kind: "owner" | "supplementary";
};

export type Bot = {
  handle(event: InboundEvent): Promise<void>;
  tick(): Promise<void>;
  reload(next: BotReloadInput): void;
  syncProposalCard(proposalId: number): Promise<boolean>;
  syncDocumentCard(input: {
    cardId: string;
    name: string;
    uploaderOpenId: string;
    action: "promoted" | "deleted";
  }): Promise<boolean>;
  syncRepositoriesNow(options?: { backgroundIndex?: boolean }): Promise<RepoSyncSummary>;
  processIndexJobsNow(): Promise<void>;
  extractConversation(topicId: string): Promise<{ proposalsCreated: number }>;
  rebuildConversationSummary(
    topicId: string,
  ): Promise<{ summary: string | null; summaryUntilMessageId: number | null }>;
  importFeishuDocument(url: string): Promise<ImportedFeishuDocResult>;
  debugSearch(query: string): Promise<RetrievalDebugResult>;
  getStatus(): BotStatus;
};

const GROUP_CACHE_TTL_MS = 10 * 60 * 1000;
const CLOUD_DOC_CACHE_TTL_MS = 3 * 60 * 1000;
const MAX_CLOUD_DOC_CACHE_ENTRIES = 30;
const DEFAULT_SYNC_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_RATE_LIMIT: RateLimitSettings = { maxRequests: 10, windowSeconds: 60 };
const DEFAULT_MEMORY_SETTINGS: MemorySettings = { proposalTtlDays: 7, extractionIdleMinutes: 30 };
const DEFAULT_PROMPTS: PromptsSettings = {
  system: DEFAULT_SYSTEM_PROMPT,
  extraction: DEFAULT_EXTRACTION_SYSTEM_PROMPT,
  summary: DEFAULT_SUMMARY_SYSTEM_PROMPT,
};
const DEFAULT_CONVERSATION: ConversationSettings = {
  maxHistoryMessages: DEFAULT_MAX_HISTORY_MESSAGES,
  recentMessagesToKeep: DEFAULT_RECENT_MESSAGES_TO_KEEP,
};
const MAX_TOOL_ROUNDS = 8;
const MAX_EXTRACTION_MESSAGES = 60;
const EMBED_BATCH_SIZE = 16;
const NO_PERMISSION_REPLY = "Sorry, you do not have permission to use this bot.";
const MODEL_OFFLINE_REPLY = "The model is currently offline. Please try again later.";
const RATE_LIMITED_REPLY = "You have reached the rate limit. Please wait a moment and try again.";
const THINKING_REPLY = "Thinking...";
const NO_ANSWER_REPLY = "Sorry, I could not produce an answer. Please try rephrasing.";
const DOCS_GROUP_REPLY = "Use /docs in a private chat with the bot to manage your documents.";

const SEARCH_KB_TOOL: ToolDefinition = {
  name: "search_knowledge_base",
  description:
    "Search indexed prose documents (repository Markdown/PDF/TXT docs, Owner Documents, and Promoted documents) for conceptual or factual context.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "The search query" },
    },
    required: ["query"],
  },
};

const LIST_DOCUMENTS_TOOL: ToolDefinition = {
  name: "list_documents",
  description:
    "List available Knowledge Base documents (and their Markdown heading outlines) to discover what documents exist before reading them.",
  parameters: {
    type: "object",
    properties: {
      kind: {
        type: "string",
        description: "Optional filter: 'owner', 'promoted', 'repository', or 'supplementary'",
      },
      query: {
        type: "string",
        description: "Optional filename or title filter substring",
      },
    },
  },
};

const READ_DOCUMENT_TOOL: ToolDefinition = {
  name: "read_document",
  description:
    "Read a specific section or line range (up to 150 lines) of a Knowledge Base document by documentId or name. Ideal for summarizing, comparing, or reading complete sections.",
  parameters: {
    type: "object",
    properties: {
      documentId: { type: "number", description: "Numeric document ID from list_documents" },
      name: { type: "string", description: "Document filename or path (if documentId omitted)" },
      section: {
        type: "string",
        description: "Optional Markdown heading title or breadcrumb to read that entire section",
      },
      startLine: { type: "number", description: "1-based start line (default 1)" },
      endLine: { type: "number", description: "1-based inclusive end line (max 150 lines)" },
    },
  },
};

const READ_FEISHU_DOC_TOOL: ToolDefinition = {
  name: "read_feishu_doc",
  description:
    "Read a Feishu/Lark cloud document (/docx/...) or wiki page (/wiki/...) directly from a URL shared by the user. Supports reading a specific Markdown section or line range (up to 150 lines per call).",
  parameters: {
    type: "object",
    properties: {
      url: {
        type: "string",
        description:
          "Full Feishu/Lark document or wiki URL (e.g. https://example.feishu.cn/docx/... or /wiki/...)",
      },
      section: {
        type: "string",
        description: "Optional Markdown heading title or breadcrumb to read that entire section",
      },
      startLine: { type: "number", description: "1-based start line (default 1)" },
      endLine: { type: "number", description: "1-based inclusive end line (max 150 lines)" },
    },
    required: ["url"],
  },
};

const LIST_REPO_FILES_TOOL: ToolDefinition = {
  name: "list_repo_files",
  description:
    "List tracked files in a configured GitHub repository clone (optionally filtered by pathPrefix).",
  parameters: {
    type: "object",
    properties: {
      repo: {
        type: "string",
        description: "Repository name (owner/repo). Optional if only one repository is configured.",
      },
      pathPrefix: {
        type: "string",
        description: "Optional directory or path prefix (e.g. 'src/bot/')",
      },
    },
  },
};

const GREP_CODE_TOOL: ToolDefinition = {
  name: "grep_code",
  description:
    "Search source code and files in configured GitHub repositories using git grep (case-insensitive). Returns matching lines with file paths and line numbers.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Literal text (or regex when isRegex=true) to search" },
      repo: {
        type: "string",
        description: "Optional repository name (owner/repo); omit to search all configured repos.",
      },
      pathPrefix: {
        type: "string",
        description: "Optional path prefix to narrow the search (e.g. 'src/')",
      },
      isRegex: {
        type: "boolean",
        description: "Set true to treat query as an extended regular expression (default false).",
      },
    },
    required: ["query"],
  },
};

const READ_REPO_FILE_TOOL: ToolDefinition = {
  name: "read_repo_file",
  description:
    "Read a specific line range (up to 150 lines) of a file from a configured GitHub repository clone.",
  parameters: {
    type: "object",
    properties: {
      repo: {
        type: "string",
        description: "Repository name (owner/repo). Optional if only one repository is configured.",
      },
      path: { type: "string", description: "Repository-relative file path (e.g. 'src/config.ts')" },
      startLine: { type: "number", description: "1-based start line (default 1)" },
      endLine: { type: "number", description: "1-based inclusive end line (max 150 lines)" },
    },
    required: ["path"],
  },
};

const PROPOSE_MEMORY_TOOL: ToolDefinition = {
  name: "propose_memory",
  description:
    "Propose a durable, public, non-sensitive fact or preference about the current speaker to be remembered after Owner approval.",
  parameters: {
    type: "object",
    properties: {
      fact: { type: "string", description: "The durable fact about the current speaker" },
    },
    required: ["fact"],
  },
};

const ESCALATE_TOOL: ToolDefinition = {
  name: "escalate_to_owner",
  description:
    "Privately notify the Owner with a link to the question when you cannot answer from the Knowledge Base and Memories.",
  parameters: {
    type: "object",
    properties: {
      reason: { type: "string", description: "Why the question could not be answered" },
    },
    required: ["reason"],
  },
};

type SearchHit = {
  chunk_id: number;
  document_id: number;
  kind: string;
  name: string;
  repo_name: string | null;
  repo_branch: string | null;
  file_path: string | null;
  section_path: string | null;
  content: string;
  start_line: number;
  end_line: number;
  score: number;
};

type VectorHitRow = Omit<SearchHit, "score"> & { distance: number };
type FtsHitRow = Omit<SearchHit, "score"> & { bm25_rank: number };

export function createBot(dependencies: BotDependencies): Bot {
  const { storage, feishu, clock } = dependencies;
  const { db } = storage;
  let settings = dependencies.settings;
  let llm = dependencies.llm;
  let repositorySync = dependencies.repositorySync;
  let reranker = dependencies.reranker;
  const getRepositories = () => settings.repositories ?? [];
  const getSyncIntervalMs = () => settings.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS;
  const getRateLimit = () => settings.rateLimit ?? DEFAULT_RATE_LIMIT;
  const getMemorySettings = () => settings.memory ?? DEFAULT_MEMORY_SETTINGS;
  const getProposalTtlMs = () => getMemorySettings().proposalTtlDays * 24 * 60 * 60 * 1000;
  const getExtractionIdleMs = () => getMemorySettings().extractionIdleMinutes * 60 * 1000;
  const getPrompts = () => settings.prompts ?? DEFAULT_PROMPTS;
  const getConversationSettings = () => settings.conversation ?? DEFAULT_CONVERSATION;
  let queueDepth = 0;
  let queueRunning = false;
  type QueuedTask = {
    priority: "high" | "low";
    work: () => Promise<void>;
    resolve: () => void;
    reject: (error: unknown) => void;
  };
  const pendingLlmTasks: QueuedTask[] = [];
  let embedQueueTail: Promise<void> = Promise.resolve();
  let tickRunning = false;
  let lastTickAt: number | null = null;
  let botGroupsCache: { chatIds: string[]; fetchedAt: number } | null = null;
  const cloudDocCache = new Map<string, { doc: FeishuCloudDoc; fetchedAt: number }>();

  async function fetchCloudDocCached(rawUrl: string): Promise<FeishuCloudDoc> {
    if (!feishu.readCloudDoc) {
      throw new Error("Feishu cloud document reading is not configured.");
    }
    const cacheKey = rawUrl.trim();
    const nowMs = clock.now().getTime();
    const cached = cloudDocCache.get(cacheKey);
    if (cached && nowMs - cached.fetchedAt < CLOUD_DOC_CACHE_TTL_MS) {
      return cached.doc;
    }
    const doc = await feishu.readCloudDoc(cacheKey);
    cloudDocCache.set(cacheKey, { doc, fetchedAt: nowMs });
    if (doc.url && doc.url !== cacheKey) {
      cloudDocCache.set(doc.url, { doc, fetchedAt: nowMs });
    }
    while (cloudDocCache.size > MAX_CLOUD_DOC_CACHE_ENTRIES) {
      const oldestKey = cloudDocCache.keys().next().value;
      if (oldestKey === undefined) break;
      cloudDocCache.delete(oldestKey);
    }
    return doc;
  }

  const countRateLimitEvents = db.prepare<[string, number], { count: number }>(
    "SELECT COUNT(*) AS count FROM rate_limit_events WHERE open_id = ? AND created_at > ?",
  );
  const insertRateLimitEvent = db.prepare<[string, number]>(
    "INSERT INTO rate_limit_events (open_id, created_at) VALUES (?, ?)",
  );
  const pruneRateLimitEvents = db.prepare<[number]>(
    "DELETE FROM rate_limit_events WHERE created_at <= ?",
  );

  const selectGroupCacheMeta = db.prepare<[string], { fetched_at: number }>(
    "SELECT fetched_at FROM group_cache_meta WHERE chat_id = ?",
  );
  const selectGroupMember = db.prepare<[string, string], { open_id: string }>(
    "SELECT open_id FROM group_members_cache WHERE chat_id = ? AND open_id = ?",
  );
  const deleteGroupMembers = db.prepare<[string]>(
    "DELETE FROM group_members_cache WHERE chat_id = ?",
  );
  const insertGroupMember = db.prepare<[string, string, string | null]>(
    "INSERT OR IGNORE INTO group_members_cache (chat_id, open_id, name) VALUES (?, ?, ?)",
  );
  const selectMemberName = db.prepare<[string], { name: string }>(
    "SELECT name FROM group_members_cache WHERE open_id = ? AND name IS NOT NULL LIMIT 1",
  );
  const upsertGroupCacheMeta = db.prepare<[string, number]>(
    "INSERT INTO group_cache_meta (chat_id, fetched_at) VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET fetched_at = excluded.fetched_at",
  );

  const saveGroupMembers = db.transaction(
    (chatId: string, members: GroupMember[], nowMs: number) => {
      deleteGroupMembers.run(chatId);
      for (const member of members) {
        insertGroupMember.run(chatId, member.openId, member.name);
      }
      upsertGroupCacheMeta.run(chatId, nowMs);
    },
  );

  const upsertConversation = db.prepare<[string, string, string, number, number]>(
    `INSERT INTO conversations (topic_id, chat_id, chat_type, created_at, last_message_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(topic_id) DO UPDATE SET last_message_at = excluded.last_message_at`,
  );
  const insertConversationMessage = db.prepare<
    [string, string | null, string, string | null, string | null, string, number]
  >(
    `INSERT INTO conversation_messages
     (topic_id, message_id, role, sender_open_id, sender_name, content, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const selectConversationMessages = db.prepare<
    [string],
    {
      id: number;
      role: "user" | "assistant";
      sender_open_id: string | null;
      sender_name: string | null;
      content: string;
    }
  >(
    `SELECT id, role, sender_open_id, sender_name, content
     FROM conversation_messages
     WHERE topic_id = ?
     ORDER BY id ASC`,
  );
  const selectConversationMessagesAfter = db.prepare<
    [string, number],
    {
      id: number;
      role: "user" | "assistant";
      sender_open_id: string | null;
      sender_name: string | null;
      content: string;
    }
  >(
    `SELECT id, role, sender_open_id, sender_name, content
     FROM conversation_messages
     WHERE topic_id = ? AND id > ?
     ORDER BY id ASC`,
  );
  const selectConversationSummary = db.prepare<
    [string],
    { summary: string | null; summary_until_message_id: number | null }
  >("SELECT summary, summary_until_message_id FROM conversations WHERE topic_id = ?");
  const updateConversationSummary = db.prepare<[string | null, number | null, string]>(
    "UPDATE conversations SET summary = ?, summary_until_message_id = ? WHERE topic_id = ?",
  );
  const deleteConversationMessagesByTopic = db.prepare<[string]>(
    "DELETE FROM conversation_messages WHERE topic_id = ?",
  );
  const resetConversationState = db.prepare<[string]>(
    `UPDATE conversations
     SET summary = NULL,
         summary_until_message_id = NULL,
         last_extracted_at = NULL,
         last_extracted_message_id = NULL
     WHERE topic_id = ?`,
  );
  const clearConversationTx = db.transaction((topicId: string) => {
    deleteConversationMessagesByTopic.run(topicId);
    resetConversationState.run(topicId);
  });

  const findExistingDocByName = db.prepare<[string, string, string], { id: number }>(
    "SELECT id FROM documents WHERE kind = ? AND uploader_open_id = ? AND name = ?",
  );
  const findExistingRepoDoc = db.prepare<[string, string], { id: number }>(
    "SELECT id FROM documents WHERE kind = 'repository' AND repo_name = ? AND file_path = ?",
  );
  const deleteDocumentById = db.prepare<[number]>("DELETE FROM documents WHERE id = ?");
  const insertDocument = db.prepare<
    [string, string, string, string | null, string | null, string | null, string, number, number]
  >(
    `INSERT INTO documents
     (kind, name, uploader_open_id, repo_name, repo_branch, file_path, content, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  );
  const selectRepoSyncState = db.prepare<[string], { last_synced_at: number; branch: string }>(
    "SELECT last_synced_at, branch FROM repo_sync_state WHERE repo_name = ?",
  );
  const upsertRepoSyncState = db.prepare<[string, number, string]>(
    `INSERT INTO repo_sync_state (repo_name, last_synced_at, branch)
     VALUES (?, ?, ?)
     ON CONFLICT(repo_name) DO UPDATE SET last_synced_at = excluded.last_synced_at, branch = excluded.branch`,
  );
  const insertIndexJob = db.prepare<[number, number, string | null, string | null]>(
    "INSERT INTO index_jobs (document_id, status, created_at, notify_chat_id, notify_topic_id) VALUES (?, 'pending', ?, ?, ?)",
  );
  const selectPendingJobs = db.prepare<
    [],
    {
      job_id: number;
      document_id: number;
      doc_name: string;
      file_path: string | null;
      content: string;
      notify_chat_id: string | null;
      notify_topic_id: string | null;
    }
  >(
    `SELECT j.id AS job_id, j.document_id, d.name AS doc_name, d.file_path, d.content, j.notify_chat_id, j.notify_topic_id
     FROM index_jobs j
     JOIN documents d ON d.id = j.document_id
     WHERE j.status = 'pending'
     ORDER BY j.id ASC`,
  );
  const selectAllRepoDocs = db.prepare<
    [],
    { id: number; repo_name: string | null; file_path: string | null }
  >("SELECT id, repo_name, file_path FROM documents WHERE kind = 'repository'");
  const selectAllRepoSyncStates = db.prepare<[], { repo_name: string }>(
    "SELECT repo_name FROM repo_sync_state",
  );
  const deleteRepoSyncState = db.prepare<[string]>(
    "DELETE FROM repo_sync_state WHERE repo_name = ?",
  );
  const selectDocsMissingChunks = db.prepare<
    [],
    { id: number; name: string; file_path: string | null; content: string }
  >(
    `SELECT d.id, d.name, d.file_path, d.content
     FROM documents d
     WHERE d.status IN ('pending', 'indexed')
       AND NOT EXISTS (SELECT 1 FROM document_chunks c WHERE c.document_id = d.id)
     ORDER BY d.id ASC`,
  );
  type NavDocRow = {
    id: number;
    kind: string;
    name: string;
    uploader_open_id: string;
    repo_name: string | null;
    repo_branch: string | null;
    file_path: string | null;
    content: string;
    status: string;
  };
  const selectVisiblePublicDocs = db.prepare<[], NavDocRow>(
    `SELECT id, kind, name, uploader_open_id, repo_name, repo_branch, file_path, content, status
     FROM documents
     WHERE status IN ('indexed', 'pending')
       AND kind IN ('owner', 'promoted', 'repository')
     ORDER BY name ASC`,
  );
  const selectVisibleDocsWithSupplementary = db.prepare<[string], NavDocRow>(
    `SELECT id, kind, name, uploader_open_id, repo_name, repo_branch, file_path, content, status
     FROM documents
     WHERE status IN ('indexed', 'pending')
       AND (
         kind IN ('owner', 'promoted', 'repository')
         OR (kind = 'supplementary' AND uploader_open_id = ?)
       )
     ORDER BY name ASC`,
  );
  const deleteDocumentChunks = db.prepare<[number]>(
    "DELETE FROM document_chunks WHERE document_id = ?",
  );
  const insertDocumentChunk = db.prepare<
    [number, number, string, number, number, string | null, number, Buffer]
  >(
    `INSERT INTO document_chunks (document_id, chunk_index, content, start_line, end_line, section_path, has_embedding, embedding)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertDocumentChunkFts = db.prepare<[string, number, number]>(
    `INSERT INTO document_chunks_fts (search_text, chunk_id, document_id)
     VALUES (?, ?, ?)`,
  );
  const markDocumentIndexed = db.prepare<[number, number]>(
    "UPDATE documents SET status = 'indexed', updated_at = ? WHERE id = ?",
  );
  const markJobDone = db.prepare<[number, number]>(
    "UPDATE index_jobs SET status = 'done', completed_at = ? WHERE id = ?",
  );
  const markDocumentFailed = db.prepare<[number, number]>(
    "UPDATE documents SET status = 'failed', updated_at = ? WHERE id = ?",
  );
  const markJobFailed = db.prepare<[number, number]>(
    "UPDATE index_jobs SET status = 'failed', completed_at = ? WHERE id = ?",
  );
  const listOwnerDocs = db.prepare<
    [],
    { id: number; kind: string; name: string; status: string; uploader_open_id: string }
  >(
    "SELECT id, kind, name, status, uploader_open_id FROM documents WHERE kind IN ('owner', 'promoted') ORDER BY name ASC",
  );
  const selectDocumentById = db.prepare<
    [number],
    { id: number; kind: string; name: string; uploader_open_id: string }
  >("SELECT id, kind, name, uploader_open_id FROM documents WHERE id = ?");
  const promoteDocumentById = db.prepare<[number, number]>(
    "UPDATE documents SET kind = 'promoted', updated_at = ? WHERE id = ? AND kind = 'supplementary'",
  );
  const updateDocumentCardId = db.prepare<[string, number]>(
    "UPDATE documents SET card_id = ? WHERE id = ?",
  );
  const insertEscalation = db.prepare<
    [string, string, string, string | null, string, string | null, string, string, number]
  >(
    `INSERT INTO escalations
     (topic_id, chat_id, chat_type, message_id, asker_open_id, asker_name, question, reason, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
  );

  type MemoryRow = { id: number; user_open_id: string; content: string };
  type ProposalRow = {
    id: number;
    user_open_id: string;
    content: string;
    source: string;
    target_memory_id: number | null;
    status: string;
    card_id: string | null;
    expires_at: number;
  };

  const selectMemoriesByUser = db.prepare<[string], MemoryRow>(
    "SELECT id, user_open_id, content FROM memories WHERE user_open_id = ? ORDER BY id ASC",
  );
  const selectAllMemories = db.prepare<[], MemoryRow>(
    "SELECT id, user_open_id, content FROM memories ORDER BY id ASC",
  );
  const selectMemoryById = db.prepare<[number], MemoryRow>(
    "SELECT id, user_open_id, content FROM memories WHERE id = ?",
  );
  const insertMemory = db.prepare<[string, string, number, number]>(
    "INSERT INTO memories (user_open_id, content, created_at, updated_at) VALUES (?, ?, ?, ?)",
  );
  const updateMemoryContent = db.prepare<[string, number, number]>(
    "UPDATE memories SET content = ?, updated_at = ? WHERE id = ?",
  );
  const deleteMemoryById = db.prepare<[number]>("DELETE FROM memories WHERE id = ?");

  const insertMemoryProposal = db.prepare<[string, string, string, number | null, number, number]>(
    `INSERT INTO memory_proposals
     (user_open_id, content, source, target_memory_id, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
  );
  const updateProposalCardId = db.prepare<[string, number]>(
    "UPDATE memory_proposals SET card_id = ? WHERE id = ?",
  );
  const selectProposalById = db.prepare<[number], ProposalRow>(
    `SELECT id, user_open_id, content, source, target_memory_id, status, card_id, expires_at
     FROM memory_proposals WHERE id = ?`,
  );
  const selectProposalsByCardId = db.prepare<[string], ProposalRow>(
    `SELECT id, user_open_id, content, source, target_memory_id, status, card_id, expires_at
     FROM memory_proposals WHERE card_id = ? ORDER BY id ASC`,
  );
  const resolveProposal = db.prepare<[string, number, number]>(
    "UPDATE memory_proposals SET status = ?, resolved_at = ? WHERE id = ?",
  );
  const expirePendingProposals = db.prepare<[number, number]>(
    "UPDATE memory_proposals SET status = 'expired', resolved_at = ? WHERE status = 'pending' AND expires_at <= ?",
  );
  const selectPendingProposalsByUser = db.prepare<[string], { id: number; content: string }>(
    "SELECT id, content FROM memory_proposals WHERE user_open_id = ? AND status = 'pending'",
  );
  const selectConversationByTopic = db.prepare<
    [string],
    {
      topic_id: string;
      chat_id: string;
      last_message_at: number;
      last_extracted_message_id: number | null;
    }
  >(
    "SELECT topic_id, chat_id, last_message_at, last_extracted_message_id FROM conversations WHERE topic_id = ?",
  );
  const selectIdleConversations = db.prepare<
    [number],
    {
      topic_id: string;
      chat_id: string;
      last_message_at: number;
      last_extracted_message_id: number | null;
    }
  >(
    `SELECT topic_id, chat_id, last_message_at, last_extracted_message_id
     FROM conversations
     WHERE last_message_at <= ?
       AND (last_extracted_at IS NULL OR last_extracted_at < last_message_at)
     ORDER BY last_message_at ASC`,
  );
  const markConversationExtracted = db.prepare<[number, number | null, string]>(
    "UPDATE conversations SET last_extracted_at = ?, last_extracted_message_id = COALESCE(?, last_extracted_message_id) WHERE topic_id = ?",
  );
  const listUserSupplementaryDocs = db.prepare<
    [string],
    { id: number; kind: string; name: string; status: string; uploader_open_id: string }
  >(
    "SELECT id, kind, name, status, uploader_open_id FROM documents WHERE kind = 'supplementary' AND uploader_open_id = ? ORDER BY name ASC",
  );
  const searchKbVectorChunks = db.prepare<[Buffer], VectorHitRow>(
    `SELECT
       c.id AS chunk_id,
       d.id AS document_id,
       d.kind,
       d.name,
       d.repo_name,
       d.repo_branch,
       d.file_path,
       c.section_path,
       c.content,
       c.start_line,
       c.end_line,
       vec_distance_cosine(c.embedding, ?) AS distance
     FROM document_chunks c
     JOIN documents d ON d.id = c.document_id
     WHERE d.status = 'indexed'
       AND c.has_embedding = 1
       AND d.kind IN ('owner', 'promoted', 'repository')
     ORDER BY distance ASC
     LIMIT 20`,
  );
  const searchKbVectorWithSupplementaryChunks = db.prepare<[Buffer, string], VectorHitRow>(
    `SELECT
       c.id AS chunk_id,
       d.id AS document_id,
       d.kind,
       d.name,
       d.repo_name,
       d.repo_branch,
       d.file_path,
       c.section_path,
       c.content,
       c.start_line,
       c.end_line,
       vec_distance_cosine(c.embedding, ?) AS distance
     FROM document_chunks c
     JOIN documents d ON d.id = c.document_id
     WHERE d.status = 'indexed'
       AND c.has_embedding = 1
       AND (
         d.kind IN ('owner', 'promoted', 'repository')
         OR (d.kind = 'supplementary' AND d.uploader_open_id = ?)
       )
     ORDER BY distance ASC
     LIMIT 20`,
  );
  const searchKbFtsChunks = db.prepare<[string], FtsHitRow>(
    `SELECT
       c.id AS chunk_id,
       d.id AS document_id,
       d.kind,
       d.name,
       d.repo_name,
       d.repo_branch,
       d.file_path,
       c.section_path,
       c.content,
       c.start_line,
       c.end_line,
       bm25(document_chunks_fts) AS bm25_rank
     FROM document_chunks_fts f
     JOIN document_chunks c ON c.id = f.chunk_id
     JOIN documents d ON d.id = c.document_id
     WHERE document_chunks_fts MATCH ?
       AND d.status IN ('indexed', 'pending')
       AND d.kind IN ('owner', 'promoted', 'repository')
     ORDER BY bm25_rank ASC
     LIMIT 20`,
  );
  const searchKbFtsWithSupplementaryChunks = db.prepare<[string, string], FtsHitRow>(
    `SELECT
       c.id AS chunk_id,
       d.id AS document_id,
       d.kind,
       d.name,
       d.repo_name,
       d.repo_branch,
       d.file_path,
       c.section_path,
       c.content,
       c.start_line,
       c.end_line,
       bm25(document_chunks_fts) AS bm25_rank
     FROM document_chunks_fts f
     JOIN document_chunks c ON c.id = f.chunk_id
     JOIN documents d ON d.id = c.document_id
     WHERE document_chunks_fts MATCH ?
       AND d.status IN ('indexed', 'pending')
       AND (
         d.kind IN ('owner', 'promoted', 'repository')
         OR (d.kind = 'supplementary' AND d.uploader_open_id = ?)
       )
     ORDER BY bm25_rank ASC
     LIMIT 20`,
  );

  const EMPTY_EMBEDDING_BLOB = Buffer.alloc(0);

  /** Writes structural chunks and FTS5 rows immediately (without requiring Ollama embeddings). */
  const saveLexicalChunks = db.transaction(
    (documentId: number, docName: string, filePath: string | null, content: string) => {
      const chunks = chunkDocument({
        content,
        fileName: filePath ?? docName,
        docLabel: docName,
      });
      deleteDocumentChunks.run(documentId);
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        if (!chunk) {
          continue;
        }
        const inserted = insertDocumentChunk.run(
          documentId,
          i,
          chunk.content,
          chunk.startLine,
          chunk.endLine,
          chunk.sectionPath,
          0,
          EMPTY_EMBEDDING_BLOB,
        );
        const ftsText = normalizeForFts(chunk.embeddingText);
        if (ftsText) {
          insertDocumentChunkFts.run(ftsText, Number(inserted.lastInsertRowid), documentId);
        }
      }
    },
  );

  function backfillLexicalChunks(): void {
    for (const doc of selectDocsMissingChunks.all()) {
      if (doc.content.trim().length === 0) {
        continue;
      }
      saveLexicalChunks(doc.id, doc.name, doc.file_path, doc.content);
    }
  }

  const upsertAndEnqueueDocument = db.transaction(
    (
      kind: string,
      name: string,
      uploaderOpenId: string,
      content: string,
      nowMs: number,
      notifyChatId: string | null,
      notifyTopicId: string | null,
    ): number => {
      const existing = findExistingDocByName.get(kind, uploaderOpenId, name);
      if (existing) {
        deleteDocumentById.run(existing.id);
      }
      const result = insertDocument.run(
        kind,
        name,
        uploaderOpenId,
        null,
        null,
        null,
        content,
        nowMs,
        nowMs,
      );
      const docId = Number(result.lastInsertRowid);
      saveLexicalChunks(docId, name, null, content);
      insertIndexJob.run(docId, nowMs, notifyChatId, notifyTopicId);
      return docId;
    },
  );

  const applyRepositorySync = db.transaction(
    (
      repoName: string,
      branch: string,
      changedFiles: Array<{ path: string; content: string }>,
      deletedFiles: string[],
      nowMs: number,
    ) => {
      for (const deletedPath of deletedFiles) {
        const existing = findExistingRepoDoc.get(repoName, deletedPath);
        if (existing) {
          deleteDocumentById.run(existing.id);
        }
      }
      for (const file of changedFiles) {
        const existing = findExistingRepoDoc.get(repoName, file.path);
        if (existing) {
          deleteDocumentById.run(existing.id);
        }
        const docName = `${repoName}/${file.path}`;
        const result = insertDocument.run(
          "repository",
          docName,
          settings.ownerOpenId,
          repoName,
          branch,
          file.path,
          file.content,
          nowMs,
          nowMs,
        );
        const docId = Number(result.lastInsertRowid);
        saveLexicalChunks(docId, docName, file.path, file.content);
        insertIndexJob.run(docId, nowMs, null, null);
      }
      upsertRepoSyncState.run(repoName, nowMs, branch);
    },
  );

  const saveIndexedChunks = db.transaction(
    (
      jobId: number,
      documentId: number,
      chunks: StructuredChunk[],
      embeddings: number[][],
      nowMs: number,
    ) => {
      deleteDocumentChunks.run(documentId);
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        const embedding = embeddings[i];
        if (!chunk || !embedding) {
          continue;
        }
        const inserted = insertDocumentChunk.run(
          documentId,
          i,
          chunk.content,
          chunk.startLine,
          chunk.endLine,
          chunk.sectionPath,
          1,
          serializeEmbedding(embedding),
        );
        const ftsText = normalizeForFts(chunk.embeddingText);
        if (ftsText) {
          insertDocumentChunkFts.run(ftsText, Number(inserted.lastInsertRowid), documentId);
        }
      }
      markDocumentIndexed.run(nowMs, documentId);
      markJobDone.run(nowMs, jobId);
    },
  );

  function pruneIgnoredRepositoryDocs(): void {
    const configured = new Set(getRepositories());
    const removedRepos = new Set<string>();
    for (const row of selectAllRepoDocs.all()) {
      if (row.repo_name && !configured.has(row.repo_name)) {
        deleteDocumentById.run(row.id);
        removedRepos.add(row.repo_name);
        continue;
      }
      if (row.file_path && !isRepositoryProseDoc(row.file_path)) {
        deleteDocumentById.run(row.id);
      }
    }
    for (const row of selectAllRepoSyncStates.all()) {
      if (!configured.has(row.repo_name)) {
        deleteRepoSyncState.run(row.repo_name);
        removedRepos.add(row.repo_name);
      }
    }
    for (const removed of removedRepos) {
      try {
        repositorySync.removeClone?.(removed);
      } catch (error) {
        console.error(`failed to remove local clone for ${removed}`, error);
      }
    }
  }

  function checkAndRecordRateLimit(openId: string): boolean {
    if (openId === settings.ownerOpenId) {
      return true;
    }
    const rateLimit = getRateLimit();
    const nowMs = clock.now().getTime();
    const cutoff = nowMs - rateLimit.windowSeconds * 1000;
    const row = countRateLimitEvents.get(openId, cutoff);
    if ((row?.count ?? 0) >= rateLimit.maxRequests) {
      return false;
    }
    insertRateLimitEvent.run(openId, nowMs);
    return true;
  }

  function drainLlmQueue(): void {
    if (queueRunning) {
      return;
    }
    const nextIdx = pendingLlmTasks.findIndex((t) => t.priority === "high");
    const task = nextIdx >= 0 ? pendingLlmTasks.splice(nextIdx, 1)[0] : pendingLlmTasks.shift();
    if (!task) {
      return;
    }
    queueRunning = true;
    void (async () => {
      try {
        await task.work();
        task.resolve();
      } catch (error) {
        task.reject(error);
      } finally {
        queueDepth -= 1;
        queueRunning = false;
        drainLlmQueue();
      }
    })();
  }

  function enqueueLlmWork(
    work: () => Promise<void>,
    onQueued?: () => Promise<void>,
    priority: "high" | "low" = "high",
  ): Promise<void> {
    const isBusy = queueDepth > 0;
    queueDepth += 1;
    const notifyPromise = isBusy && onQueued ? onQueued() : Promise.resolve();

    return new Promise<void>((resolve, reject) => {
      void notifyPromise
        .catch(() => {})
        .finally(() => {
          pendingLlmTasks.push({ priority, work, resolve, reject });
          drainLlmQueue();
        });
    });
  }

  function enqueueEmbedWork(work: () => Promise<void>): Promise<void> {
    // When chat uses remote codebuddy-cli, local Ollama embeddings can run on a dedicated queue.
    if (settings.chatProvider === "codebuddy-cli") {
      const next = embedQueueTail.then(work);
      embedQueueTail = next.catch(() => {});
      return next;
    }
    return enqueueLlmWork(work, undefined, "low");
  }

  function recordMessage(
    topicId: string,
    chatId: string,
    chatType: string,
    role: "user" | "assistant",
    content: string,
    options: { messageId?: string; senderOpenId?: string; senderName?: string | null } = {},
  ): void {
    const nowMs = clock.now().getTime();
    upsertConversation.run(topicId, chatId, chatType, nowMs, nowMs);
    insertConversationMessage.run(
      topicId,
      options.messageId ?? null,
      role,
      options.senderOpenId ?? null,
      options.senderName ?? null,
      content,
      nowMs,
    );
  }

  function resolveSender(sender: Sender): Sender {
    return {
      openId: sender.openId,
      name: sender.name ?? selectMemberName.get(sender.openId)?.name ?? null,
    };
  }

  function describeUser(openId: string): string {
    const name = selectMemberName.get(openId)?.name;
    return name ? `${name} (${openId})` : openId;
  }

  function formatHistoryMessages(topicId: string, afterMessageId = 0): ChatMessage[] {
    const { maxHistoryMessages } = getConversationSettings();
    const rows = selectConversationMessagesAfter
      .all(topicId, afterMessageId)
      .slice(-maxHistoryMessages);
    return rows.map((row) => {
      if (row.role === "assistant") {
        return { role: "assistant", content: row.content };
      }
      const speaker = row.sender_name ?? row.sender_open_id ?? "User";
      return { role: "user", content: `${speaker}: ${row.content}` };
    });
  }

  /** Rolling compaction: when unsummarized turns exceed maxHistoryMessages, summarize older ones. */
  async function compactConversationIfNeeded(
    topicId: string,
  ): Promise<{ summary: string | null; summaryUntilId: number }> {
    const { maxHistoryMessages, recentMessagesToKeep } = getConversationSettings();
    const state = selectConversationSummary.get(topicId);
    const existingSummary = state?.summary ?? null;
    const summaryUntilId = state?.summary_until_message_id ?? 0;
    const unsummarized = selectConversationMessagesAfter.all(topicId, summaryUntilId);
    if (unsummarized.length <= maxHistoryMessages) {
      return { summary: existingSummary, summaryUntilId };
    }

    const toCompact = unsummarized.slice(0, unsummarized.length - recentMessagesToKeep);
    const lastCompacted = toCompact.at(-1);
    if (!lastCompacted) {
      return { summary: existingSummary, summaryUntilId };
    }

    const transcript = toCompact
      .map((row) =>
        row.role === "assistant"
          ? `Assistant: ${row.content}`
          : `${row.sender_name ?? row.sender_open_id ?? "User"}: ${row.content}`,
      )
      .join("\n");

    const promptSections: string[] = [];
    if (existingSummary) {
      promptSections.push(`Existing summary:\n${existingSummary}`);
    }
    promptSections.push(`Messages to incorporate:\n${transcript}`);

    try {
      const response = await llm.chat({
        model: settings.chatModel,
        messages: [
          { role: "system", content: getPrompts().summary },
          { role: "user", content: promptSections.join("\n\n") },
        ],
        tools: [],
      });
      const nextSummary = response.text?.trim();
      if (nextSummary) {
        updateConversationSummary.run(nextSummary, lastCompacted.id, topicId);
        return { summary: nextSummary, summaryUntilId: lastCompacted.id };
      }
    } catch {
      // Compaction failure must not block answering the current message.
    }

    return { summary: existingSummary, summaryUntilId };
  }

  async function ensureGroupCached(chatId: string): Promise<void> {
    const nowMs = clock.now().getTime();
    const meta = selectGroupCacheMeta.get(chatId);
    if (meta && nowMs - meta.fetched_at < GROUP_CACHE_TTL_MS) {
      return;
    }
    const members = await feishu.listGroupMembers(chatId);
    saveGroupMembers(chatId, members, nowMs);
  }

  async function listAllowedGroups(): Promise<string[]> {
    const nowMs = clock.now().getTime();
    if (botGroupsCache && nowMs - botGroupsCache.fetchedAt < GROUP_CACHE_TTL_MS) {
      return botGroupsCache.chatIds;
    }
    const chatIds = await feishu.listBotGroups();
    botGroupsCache = { chatIds, fetchedAt: nowMs };
    return chatIds;
  }

  /** Private-chat authorization: the Owner, or a member of any group the bot is in. */
  async function isAuthorizedUser(openId: string): Promise<boolean> {
    if (openId === settings.ownerOpenId) {
      return true;
    }
    for (const groupId of await listAllowedGroups()) {
      await ensureGroupCached(groupId);
      if (selectGroupMember.get(groupId, openId)) {
        return true;
      }
    }
    return false;
  }

  /** Failed repositories wait a full sync interval before retrying instead of failing every tick. */
  const repoFailedAt = new Map<string, number>();
  let repoSyncInFlight: Promise<{
    synced: string[];
    errors: Error[];
    failures: Array<{ repo: string; error: string }>;
  }> | null = null;

  /** Syncs each due repository independently; serialized via single-flight so tick and API never race. */
  function syncRepositories(force = false): Promise<{
    synced: string[];
    errors: Error[];
    failures: Array<{ repo: string; error: string }>;
  }> {
    if (repoSyncInFlight) {
      return repoSyncInFlight;
    }
    const task = runSyncRepositories(force).finally(() => {
      if (repoSyncInFlight === task) {
        repoSyncInFlight = null;
      }
    });
    repoSyncInFlight = task;
    return task;
  }

  async function runSyncRepositories(force = false): Promise<{
    synced: string[];
    errors: Error[];
    failures: Array<{ repo: string; error: string }>;
  }> {
    pruneIgnoredRepositoryDocs();
    const synced: string[] = [];
    const errors: Error[] = [];
    const failures: Array<{ repo: string; error: string }> = [];
    const nowMs = clock.now().getTime();
    const syncIntervalMs = getSyncIntervalMs();
    for (const repo of getRepositories()) {
      if (!force) {
        const state = selectRepoSyncState.get(repo);
        if (state && nowMs - state.last_synced_at < syncIntervalMs) {
          continue;
        }
        const failedAt = repoFailedAt.get(repo);
        if (failedAt !== undefined && nowMs - failedAt < syncIntervalMs) {
          continue;
        }
      }
      try {
        const result = await repositorySync.sync(repo, { deferMarkerCommit: true });
        applyRepositorySync(repo, result.branch, result.changedFiles, result.deletedFiles, nowMs);
        result.commitSyncState?.();
        repoFailedAt.delete(repo);
        synced.push(repo);
      } catch (error) {
        repoFailedAt.set(repo, nowMs);
        const wrapped = new Error(`Repository sync for ${repo} failed`, { cause: error });
        errors.push(wrapped);
        failures.push({
          repo,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { synced, errors, failures };
  }

  /** Embeds through the embed/low-priority queue in small batches so indexing never starves interactive chat. */
  async function embedInBatches(texts: string[]): Promise<number[][]> {
    const result: number[][] = [];
    for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
      const batch = texts.slice(start, start + EMBED_BATCH_SIZE);
      let vectors: number[][] = [];
      await enqueueEmbedWork(async () => {
        vectors = await llm.embed(batch);
      });
      if (vectors.length !== batch.length) {
        throw new Error(`Expected ${batch.length} embeddings, got ${vectors.length}`);
      }
      result.push(...vectors);
    }
    return result;
  }

  async function notifyIndexResult(
    chatId: string | null,
    topicId: string | null,
    text: string,
  ): Promise<void> {
    if (!chatId || !topicId) {
      return;
    }
    try {
      await feishu.replyInTopic({ chatId, topicId, text });
    } catch {
      // Do not fail background indexing if sending the notification fails.
    }
  }

  let indexJobsInFlight: Promise<void> | null = null;
  let indexJobsRerunRequested = false;

  /** Serialized single-flight index processor so tick and API triggers never double-embed or double-notify. */
  function processIndexJobs(): Promise<void> {
    if (indexJobsInFlight) {
      indexJobsRerunRequested = true;
      return indexJobsInFlight;
    }
    const task = (async () => {
      do {
        indexJobsRerunRequested = false;
        await runProcessIndexJobsPass();
      } while (indexJobsRerunRequested);
    })().finally(() => {
      if (indexJobsInFlight === task) {
        indexJobsInFlight = null;
      }
    });
    indexJobsInFlight = task;
    return task;
  }

  async function runProcessIndexJobsPass(): Promise<void> {
    // Always ensure lexical FTS5 chunks exist even when Ollama embeddings are offline.
    backfillLexicalChunks();
    const jobs = selectPendingJobs.all();
    if (jobs.length === 0) {
      return;
    }
    const checkEmbedHealth = llm.embedHealthCheck ?? llm.healthCheck;
    if (!(await checkEmbedHealth())) {
      return;
    }
    for (const job of jobs) {
      const chunks = chunkDocument({
        content: job.content,
        fileName: job.file_path ?? job.doc_name,
        docLabel: job.doc_name,
      });
      if (chunks.length === 0) {
        const nowMs = clock.now().getTime();
        markDocumentIndexed.run(nowMs, job.document_id);
        markJobDone.run(nowMs, job.job_id);
        await notifyIndexResult(
          job.notify_chat_id,
          job.notify_topic_id,
          `Indexed ${job.doc_name} (empty document).`,
        );
        continue;
      }
      let embeddings: number[][];
      try {
        embeddings = await embedInBatches(chunks.map((c) => c.embeddingText));
      } catch {
        if (await checkEmbedHealth()) {
          // The model is up, so this document is the problem: fail it instead of blocking the queue.
          const nowMs = clock.now().getTime();
          markDocumentFailed.run(nowMs, job.document_id);
          markJobFailed.run(nowMs, job.job_id);
          await notifyIndexResult(
            job.notify_chat_id,
            job.notify_topic_id,
            `Failed to index ${job.doc_name}.`,
          );
          continue;
        }
        // The model went offline mid-indexing; leave the job pending for the next tick.
        return;
      }
      saveIndexedChunks(job.job_id, job.document_id, chunks, embeddings, clock.now().getTime());
      const unit = chunks.length === 1 ? "chunk" : "chunks";
      await notifyIndexResult(
        job.notify_chat_id,
        job.notify_topic_id,
        `Indexed ${job.doc_name} (${chunks.length} ${unit}).`,
      );
    }
  }

  function buildSystemPrompt(
    askerOpenId: string,
    conversationSummary: string | null = null,
  ): string {
    const sections = [getPrompts().system];
    const repos = getRepositories();
    if (repos.length > 0) {
      sections.push(
        `Configured Repositories (for grep_code / read_repo_file): ${repos.join(", ")}`,
      );
    }
    const ownerMemories = selectMemoriesByUser.all(settings.ownerOpenId);
    if (ownerMemories.length > 0) {
      sections.push(`Owner's Memories:\n${ownerMemories.map((m) => `- ${m.content}`).join("\n")}`);
    }
    if (askerOpenId !== settings.ownerOpenId) {
      const askerMemories = selectMemoriesByUser.all(askerOpenId);
      if (askerMemories.length > 0) {
        sections.push(
          `Current User's Memories:\n${askerMemories.map((m) => `- ${m.content}`).join("\n")}`,
        );
      }
    }
    if (conversationSummary) {
      sections.push(`Earlier conversation summary:\n${conversationSummary}`);
    }
    return sections.join("\n\n");
  }

  function buildProposalCardItems(proposals: ProposalRow[]) {
    return proposals
      .filter((p) => p.status === "pending")
      .map((p) => {
        const prefix = p.target_memory_id !== null ? `[Update #${p.target_memory_id}]` : "[Add]";
        return {
          id: String(p.id),
          text: `${prefix} ${describeUser(p.user_open_id)}: ${p.content}`,
          actions: [
            {
              label: "Accept",
              action: "accept_memory",
              payload: { proposalId: p.id },
            },
            {
              label: "Edit",
              action: "edit_memory",
              payload: { proposalId: p.id },
            },
            {
              label: "Reject",
              action: "reject_memory",
              payload: { proposalId: p.id },
            },
          ],
        };
      });
  }

  async function submitMemoryProposals(
    items: Array<{
      userOpenId: string;
      content: string;
      source: "remember" | "model" | "idle_extraction";
      targetMemoryId?: number | null;
    }>,
    cardTitle: string,
    cardBody: string,
  ): Promise<void> {
    if (items.length === 0) {
      return;
    }
    const nowMs = clock.now().getTime();
    const expiresAt = nowMs + getProposalTtlMs();
    const created: ProposalRow[] = [];
    for (const item of items) {
      const res = insertMemoryProposal.run(
        item.userOpenId,
        item.content,
        item.source,
        item.targetMemoryId ?? null,
        nowMs,
        expiresAt,
      );
      const id = Number(res.lastInsertRowid);
      created.push({
        id,
        user_open_id: item.userOpenId,
        content: item.content,
        source: item.source,
        target_memory_id: item.targetMemoryId ?? null,
        status: "pending",
        card_id: null,
        expires_at: expiresAt,
      });
    }

    const cardId = await feishu.sendCard({
      openId: settings.ownerOpenId,
      title: cardTitle,
      body: cardBody,
      items: buildProposalCardItems(created),
    });

    for (const p of created) {
      updateProposalCardId.run(cardId, p.id);
    }
  }

  function normalizeFactForDedup(text: string): string {
    return text.trim().toLowerCase().replace(/\s+/g, " ");
  }

  function hasDuplicateMemoryOrProposal(userOpenId: string, fact: string): boolean {
    const normalized = normalizeFactForDedup(fact);
    if (!normalized) {
      return true;
    }
    for (const mem of selectMemoriesByUser.all(userOpenId)) {
      if (normalizeFactForDedup(mem.content) === normalized) {
        return true;
      }
    }
    for (const prop of selectPendingProposalsByUser.all(userOpenId)) {
      if (normalizeFactForDedup(prop.content) === normalized) {
        return true;
      }
    }
    return false;
  }

  async function handleHelpCommand(message: InboundMessage, topicId: string): Promise<void> {
    const isOwner = message.sender.openId === settings.ownerOpenId;
    const lines = [
      "**可用指令 / Available Commands**",
      "- `/help` — 查看指令说明",
      "- `/remember <事实>` — 提交一条公开记忆提议（需 Owner 审批）",
      isOwner
        ? "- `/memories [open_id|all]` — 查看所有或指定用户的已生效记忆"
        : "- `/memories` — 查看与你相关的已生效记忆",
      "- `/forget <id>` — 删除指定编号的记忆",
      isOwner
        ? "- `/docs` / `/docs delete <文件名>` — 查看或删除 Owner 知识库文档"
        : "- `/docs` / `/docs delete <文件名>` — 私聊中管理你上传的辅助文档",
      "- `/import <飞书文档链接>` — 将飞书 `/docx/` 或 `/wiki/` 文档导入知识库（支持重复导入刷新）",
      "- `/clear` — 清空当前话题的历史上下文与摘要，重新开始对话",
      "",
      "直接发送文件（Markdown / TXT / PDF / 代码）或飞书文档链接即可阅读/检索。",
    ];
    await feishu.replyInTopic({
      chatId: message.chatId,
      topicId,
      text: lines.join("\n"),
      format: "markdown",
    });
  }

  function extractUrlFromCommandArgs(argsText: string): string | null {
    const match = /https?:\/\/[^\s)<>\]"']+/.exec(argsText);
    return match?.[0] ?? null;
  }

  function toImportedDocFileName(title: string, fallbackToken: string): string {
    const base = (title.trim() || fallbackToken)
      .replace(/[/\\:*?"<>|\r\n]+/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 100);
    const safe = base || fallbackToken;
    return safe.toLowerCase().endsWith(".md") ? safe : `${safe}.md`;
  }

  async function importFeishuDoc(input: {
    url: string;
    uploaderOpenId: string;
    uploaderName: string | null;
    notifyChatId: string | null;
    notifyTopicId: string | null;
    triggerBackgroundIndex?: boolean;
  }): Promise<ImportedFeishuDocResult> {
    if (!feishu.readCloudDoc) {
      throw new Error("Feishu cloud document reading is not configured.");
    }
    const doc = await feishu.readCloudDoc(input.url);
    const nowMs = clock.now().getTime();
    cloudDocCache.set(input.url.trim(), { doc, fetchedAt: nowMs });
    if (doc.url) {
      cloudDocCache.set(doc.url, { doc, fetchedAt: nowMs });
    }

    const body = doc.content.trim();
    if (!body) {
      throw new Error(`Feishu document "${doc.title}" has no readable text content.`);
    }
    const fullContent = `> Source: ${doc.url}\n\n${body}`;
    if (!isIndexableTextContent(fullContent)) {
      throw new Error(
        `Feishu document "${doc.title}" exceeds the 512KB indexable text limit or contains unsupported content.`,
      );
    }

    const fileName = toImportedDocFileName(doc.title, doc.token);
    const isOwner = input.uploaderOpenId === settings.ownerOpenId;
    const kind: "owner" | "supplementary" = isOwner ? "owner" : "supplementary";
    const docId = upsertAndEnqueueDocument(
      kind,
      fileName,
      input.uploaderOpenId,
      fullContent,
      nowMs,
      input.notifyChatId,
      input.notifyTopicId,
    );

    if (!isOwner) {
      const uploaderLabel = input.uploaderName
        ? `${input.uploaderName} (${input.uploaderOpenId})`
        : input.uploaderOpenId;
      const cardId = await feishu.sendCard({
        openId: settings.ownerOpenId,
        title: "Promote Supplementary Document?",
        body: `${uploaderLabel} imported Feishu document "${doc.title}" (${doc.url}).`,
        items: [
          {
            id: String(docId),
            text: fileName,
            actions: [
              {
                label: "Promote to Knowledge Base",
                action: "promote_document",
                payload: { documentId: docId },
              },
              {
                label: "Keep supplementary",
                action: "keep_supplementary",
                payload: { documentId: docId },
              },
            ],
          },
        ],
      });
      updateDocumentCardId.run(cardId, docId);
    }

    if (input.triggerBackgroundIndex) {
      void processIndexJobs().catch((error) => {
        console.error("background index after Feishu doc import failed", error);
      });
    }

    return {
      documentId: docId,
      name: fileName,
      title: doc.title,
      url: doc.url,
      kind,
    };
  }

  async function handleClearCommand(message: InboundMessage, topicId: string): Promise<void> {
    clearConversationTx(topicId);
    await feishu.replyInTopic({
      chatId: message.chatId,
      topicId,
      text: "已清空当前话题的对话上下文与摘要，可以重新开始对话。",
    });
  }

  async function handleImportCommand(message: InboundMessage, topicId: string): Promise<void> {
    const argsText = message.text.trim().slice("/import".length).trim();
    const url = extractUrlFromCommandArgs(argsText);
    if (!url) {
      await feishu.replyInTopic({
        chatId: message.chatId,
        topicId,
        text: "Usage: /import <Feishu /docx/ or /wiki/ URL>",
      });
      return;
    }

    try {
      const imported = await importFeishuDoc({
        url,
        uploaderOpenId: message.sender.openId,
        uploaderName: message.sender.name,
        notifyChatId: message.chatId,
        notifyTopicId: topicId,
        triggerBackgroundIndex: true,
      });
      const scopeNote =
        imported.kind === "owner"
          ? "已收录至公共知识库"
          : "已收录为你的辅助文档，并已通知 Owner 审批是否提升至公共知识库";
      await feishu.replyInTopic({
        chatId: message.chatId,
        topicId,
        text: `已导入飞书文档 **${imported.title}**（保存为 \`${imported.name}\`），${scopeNote}。词法检索已立即可用，后台正在建立向量索引。`,
        format: "markdown",
      });
    } catch (error) {
      await feishu.replyInTopic({
        chatId: message.chatId,
        topicId,
        text: `导入飞书文档失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async function handleRememberCommand(message: InboundMessage, topicId: string): Promise<void> {
    const fact = message.text.trim().slice("/remember".length).trim();
    if (!fact) {
      await feishu.replyInTopic({
        chatId: message.chatId,
        topicId,
        text: "Usage: /remember <fact>",
      });
      return;
    }

    await submitMemoryProposals(
      [{ userOpenId: message.sender.openId, content: fact, source: "remember" }],
      "Memory Proposal",
      `Requested by ${message.sender.name ?? message.sender.openId} via /remember.`,
    );

    await feishu.replyInTopic({
      chatId: message.chatId,
      topicId,
      text: "Memory proposal submitted for Owner approval.",
    });
  }

  async function handleMemoriesCommand(message: InboundMessage, topicId: string): Promise<void> {
    const isOwner = message.sender.openId === settings.ownerOpenId;
    const arg = message.text.trim().slice("/memories".length).trim();

    const rows = isOwner
      ? arg && arg !== "all"
        ? selectMemoriesByUser.all(arg)
        : selectAllMemories.all()
      : selectMemoriesByUser.all(message.sender.openId);

    if (rows.length === 0) {
      await feishu.replyInTopic({
        chatId: message.chatId,
        topicId,
        text: "No Memories found.",
      });
      return;
    }

    const lines = rows.map((m) =>
      isOwner ? `- #${m.id} [${m.user_open_id}]: ${m.content}` : `- #${m.id}: ${m.content}`,
    );
    await feishu.replyInTopic({
      chatId: message.chatId,
      topicId,
      text: `Memories:\n${lines.join("\n")}`,
    });
  }

  async function handleForgetCommand(message: InboundMessage, topicId: string): Promise<void> {
    const rawId = message.text.trim().slice("/forget".length).trim().replace(/^#/, "");
    const id = Number.parseInt(rawId, 10);
    if (!Number.isInteger(id)) {
      await feishu.replyInTopic({
        chatId: message.chatId,
        topicId,
        text: "Usage: /forget <memory_id>",
      });
      return;
    }

    const memory = selectMemoryById.get(id);
    const isOwner = message.sender.openId === settings.ownerOpenId;
    if (!memory || (!isOwner && memory.user_open_id !== message.sender.openId)) {
      await feishu.replyInTopic({
        chatId: message.chatId,
        topicId,
        text: `Memory not found: #${id}`,
      });
      return;
    }

    deleteMemoryById.run(memory.id);
    await feishu.replyInTopic({
      chatId: message.chatId,
      topicId,
      text: `Deleted Memory #${memory.id}: ${memory.content}`,
    });
  }

  async function handleDocsCommand(message: InboundMessage, topicId: string): Promise<void> {
    const isOwner = message.sender.openId === settings.ownerOpenId;
    if (!isOwner && message.chatType === "group") {
      // Supplementary Document names must not be exposed in a group.
      await feishu.replyInTopic({ chatId: message.chatId, topicId, text: DOCS_GROUP_REPLY });
      return;
    }
    const docs = isOwner
      ? listOwnerDocs.all()
      : listUserSupplementaryDocs.all(message.sender.openId);
    const label = isOwner ? "Owner Documents" : "Supplementary Documents";

    const parts = message.text.trim().split(/\s+/);
    const subcommand = parts[1]?.toLowerCase();
    const target = parts.slice(2).join(" ").trim();

    if (subcommand === "delete" || subcommand === "rm") {
      if (!target) {
        await feishu.replyInTopic({
          chatId: message.chatId,
          topicId,
          text: "Usage: /docs delete <filename>",
        });
        return;
      }
      const match = docs.find((d) => d.name === target || String(d.id) === target);
      if (!match) {
        await feishu.replyInTopic({
          chatId: message.chatId,
          topicId,
          text: `Document not found: ${target}`,
        });
        return;
      }
      deleteDocumentById.run(match.id);
      await feishu.replyInTopic({
        chatId: message.chatId,
        topicId,
        text: `Deleted document: ${match.name}`,
      });
      return;
    }

    if (docs.length === 0) {
      await feishu.replyInTopic({
        chatId: message.chatId,
        topicId,
        text: `No ${label} found.`,
      });
      return;
    }
    const lines = docs.map((doc) => {
      if (isOwner && doc.kind === "promoted") {
        return `- ${doc.name} (${doc.status}, promoted from ${doc.uploader_open_id})`;
      }
      return `- ${doc.name} (${doc.status})`;
    });
    await feishu.replyInTopic({
      chatId: message.chatId,
      topicId,
      text: `${label}:\n${lines.join("\n")}`,
    });
  }

  async function handleFile(inbound: InboundFile): Promise<void> {
    const topicId = inbound.topicId ?? inbound.messageId;
    if (inbound.chatType === "group") {
      // Every group the bot is in is an Allowed Group, so any group sender is a User.
      await ensureGroupCached(inbound.chatId);
    } else if (!(await isAuthorizedUser(inbound.sender.openId))) {
      await feishu.replyInTopic({
        chatId: inbound.chatId,
        topicId,
        text: NO_PERMISSION_REPLY,
      });
      return;
    }
    const event: InboundFile = { ...inbound, sender: resolveSender(inbound.sender) };

    if (!isSupportedFileName(event.fileName)) {
      await feishu.replyInTopic({
        chatId: event.chatId,
        topicId,
        text: `Unsupported file type: ${event.fileName}`,
      });
      return;
    }

    const buffer = await feishu.downloadFile(event.messageId, event.fileKey);
    const content = extractDocumentText(event.fileName, buffer);
    const isOwner = event.sender.openId === settings.ownerOpenId;
    const docKind = isOwner ? "owner" : "supplementary";
    const docId = upsertAndEnqueueDocument(
      docKind,
      event.fileName,
      event.sender.openId,
      content,
      clock.now().getTime(),
      event.chatId,
      topicId,
    );

    await feishu.replyInTopic({
      chatId: event.chatId,
      topicId,
      text: `Received ${event.fileName}, pending indexing.`,
    });

    if (!isOwner) {
      const uploaderLabel = event.sender.name
        ? `${event.sender.name} (${event.sender.openId})`
        : event.sender.openId;
      const cardId = await feishu.sendCard({
        openId: settings.ownerOpenId,
        title: "Promote Supplementary Document?",
        body: `${uploaderLabel} uploaded "${event.fileName}".`,
        items: [
          {
            id: String(docId),
            text: event.fileName,
            actions: [
              {
                label: "Promote to Knowledge Base",
                action: "promote_document",
                payload: { documentId: docId },
              },
              {
                label: "Keep supplementary",
                action: "keep_supplementary",
                payload: { documentId: docId },
              },
            ],
          },
        ],
      });
      updateDocumentCardId.run(cardId, docId);
    }
  }

  async function syncCardForProposal(cardId: string): Promise<void> {
    const cardProposals = selectProposalsByCardId.all(cardId);
    const remaining = buildProposalCardItems(cardProposals);
    await feishu.updateCard(cardId, {
      openId: settings.ownerOpenId,
      title: remaining.length > 0 ? "Memory Proposals (in progress)" : "Memory Proposals Reviewed",
      body:
        remaining.length > 0
          ? `${remaining.length} proposal(s) remaining.`
          : "All proposals in this card have been reviewed.",
      items: remaining,
    });
  }

  async function handleCardAction(event: InboundCardAction): Promise<void> {
    if (event.actorOpenId !== settings.ownerOpenId) {
      return;
    }

    if (event.action === "promote_document" || event.action === "keep_supplementary") {
      const documentId =
        typeof event.payload.documentId === "number" ? event.payload.documentId : null;
      if (documentId === null) {
        return;
      }
      const doc = selectDocumentById.get(documentId);
      if (!doc) {
        return;
      }
      if (event.action === "promote_document") {
        promoteDocumentById.run(clock.now().getTime(), documentId);
        await feishu.updateCard(event.cardId, {
          openId: settings.ownerOpenId,
          title: "Document Promoted",
          body: `"${doc.name}" (uploaded by ${doc.uploader_open_id}) has been promoted to the Knowledge Base.`,
          items: [],
        });
      } else {
        await feishu.updateCard(event.cardId, {
          openId: settings.ownerOpenId,
          title: "Kept as Supplementary Document",
          body: `"${doc.name}" remains a Supplementary Document for ${doc.uploader_open_id}.`,
          items: [],
        });
      }
      return;
    }

    if (
      event.action === "accept_memory" ||
      event.action === "edit_memory" ||
      event.action === "reject_memory"
    ) {
      const nowMs = clock.now().getTime();
      expirePendingProposals.run(nowMs, nowMs);

      const proposalId =
        typeof event.payload.proposalId === "number" ? event.payload.proposalId : null;
      if (proposalId === null) {
        return;
      }
      const proposal = selectProposalById.get(proposalId);
      if (proposal?.status !== "pending") {
        return;
      }

      if (event.action === "reject_memory") {
        resolveProposal.run("rejected", nowMs, proposal.id);
      } else {
        const editedText =
          event.action === "edit_memory" && typeof event.payload.text === "string"
            ? event.payload.text.trim()
            : "";
        const finalContent = editedText || proposal.content;
        if (proposal.target_memory_id !== null) {
          updateMemoryContent.run(finalContent, nowMs, proposal.target_memory_id);
        } else {
          insertMemory.run(proposal.user_open_id, finalContent, nowMs, nowMs);
        }
        resolveProposal.run("accepted", nowMs, proposal.id);
      }

      if (proposal.card_id) {
        await syncCardForProposal(proposal.card_id);
      }
    }
  }

  async function handleMessage(inbound: InboundMessage): Promise<void> {
    const topicId = inbound.topicId ?? inbound.messageId;

    if (inbound.chatType === "group") {
      // Every group the bot is in is an Allowed Group, so any group sender is a User.
      await ensureGroupCached(inbound.chatId);
    } else if (!(await isAuthorizedUser(inbound.sender.openId))) {
      await feishu.replyInTopic({
        chatId: inbound.chatId,
        topicId,
        text: NO_PERMISSION_REPLY,
      });
      return;
    }
    const message: InboundMessage = { ...inbound, sender: resolveSender(inbound.sender) };

    if (message.chatType === "group" && !message.mentionsBot) {
      // Recorded for topic context and Memory extraction, but only answered when @-mentioned.
      recordMessage(topicId, message.chatId, message.chatType, "user", message.text, {
        messageId: message.messageId,
        senderOpenId: message.sender.openId,
        senderName: message.sender.name,
      });
      return;
    }

    const trimmed = message.text.trim();
    if (trimmed === "/help" || trimmed.startsWith("/help ")) {
      await handleHelpCommand(message, topicId);
      return;
    }
    if (
      trimmed === "/clear" ||
      trimmed.startsWith("/clear ") ||
      trimmed === "/reset" ||
      trimmed.startsWith("/reset ")
    ) {
      await handleClearCommand(message, topicId);
      return;
    }
    if (trimmed === "/import" || trimmed.startsWith("/import ")) {
      await handleImportCommand(message, topicId);
      return;
    }
    if (trimmed === "/docs" || trimmed.startsWith("/docs ")) {
      await handleDocsCommand(message, topicId);
      return;
    }
    if (trimmed === "/remember" || trimmed.startsWith("/remember ")) {
      await handleRememberCommand(message, topicId);
      return;
    }
    if (trimmed === "/memories" || trimmed.startsWith("/memories ")) {
      await handleMemoriesCommand(message, topicId);
      return;
    }
    if (trimmed === "/forget" || trimmed.startsWith("/forget ")) {
      await handleForgetCommand(message, topicId);
      return;
    }

    if (!checkAndRecordRateLimit(message.sender.openId)) {
      await feishu.replyInTopic({
        chatId: message.chatId,
        topicId,
        text: RATE_LIMITED_REPLY,
      });
      return;
    }

    if (!(await llm.healthCheck())) {
      await feishu.replyInTopic({
        chatId: message.chatId,
        topicId,
        text: MODEL_OFFLINE_REPLY,
      });
      return;
    }

    recordMessage(topicId, message.chatId, message.chatType, "user", message.text, {
      messageId: message.messageId,
      senderOpenId: message.sender.openId,
      senderName: message.sender.name,
    });

    const supportsInPlaceCard =
      typeof feishu.sendMarkdownCardReply === "function" &&
      typeof feishu.updateMarkdownCard === "function";
    let thinkingCardId: string | null = null;
    if (supportsInPlaceCard) {
      try {
        thinkingCardId =
          (await feishu.sendMarkdownCardReply?.({
            chatId: message.chatId,
            topicId,
            text: queueDepth > 0 ? "⏳ 排队等待处理中..." : "⏳ 正在思考...",
          })) ?? null;
      } catch (error) {
        console.error("failed to send thinking card", error);
        thinkingCardId = null;
      }
    }

    const updateProgress = async (statusText: string): Promise<void> => {
      if (!thinkingCardId || !feishu.updateMarkdownCard) {
        return;
      }
      try {
        await feishu.updateMarkdownCard(thinkingCardId, statusText);
      } catch {
        // Non-fatal progress update error.
      }
    };

    const deliverFinalReply = async (text: string, format: "text" | "markdown" = "markdown") => {
      if (thinkingCardId && feishu.updateMarkdownCard) {
        const chunks = format === "markdown" ? splitMarkdownForCards(text) : [text];
        try {
          await feishu.updateMarkdownCard(thinkingCardId, chunks[0] ?? text);
          for (let i = 1; i < chunks.length; i += 1) {
            const chunk = chunks[i];
            if (chunk) {
              await feishu.replyInTopic({
                chatId: message.chatId,
                topicId,
                text: chunk,
                format,
              });
            }
          }
          return;
        } catch (error) {
          console.error("failed to patch thinking card, falling back to new reply", error);
        }
      }
      await feishu.replyInTopic({
        chatId: message.chatId,
        topicId,
        text,
        format,
      });
    };

    await enqueueLlmWork(
      async () => {
        if (thinkingCardId) {
          await updateProgress("⏳ 正在分析问题...");
        }
        const { summary, summaryUntilId } = await compactConversationIfNeeded(topicId);
        const messages: ChatMessage[] = [
          { role: "system", content: buildSystemPrompt(message.sender.openId, summary) },
          ...formatHistoryMessages(topicId, summaryUntilId),
        ];
        const tools: ToolDefinition[] = [
          SEARCH_KB_TOOL,
          LIST_DOCUMENTS_TOOL,
          READ_DOCUMENT_TOOL,
          PROPOSE_MEMORY_TOOL,
          ESCALATE_TOOL,
        ];
        if (feishu.readCloudDoc) {
          tools.push(READ_FEISHU_DOC_TOOL);
        }
        if (getRepositories().length > 0) {
          if (repositorySync.listFiles) {
            tools.push(LIST_REPO_FILES_TOOL);
          }
          if (repositorySync.grep) {
            tools.push(GREP_CODE_TOOL);
          }
          if (repositorySync.readFile) {
            tools.push(READ_REPO_FILE_TOOL);
          }
        }
        const citedSources = new Set<string>();
        let escalated = false;

        let finalText: string | null = null;
        try {
          for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
            const response = await llm.chat({
              model: settings.chatModel,
              messages,
              tools,
            });

            if (response.toolCalls.length === 0) {
              finalText = response.text?.trim() ?? null;
              break;
            }

            messages.push({
              role: "assistant",
              content: response.text ?? "",
              toolCalls: response.toolCalls,
            });

            for (const call of response.toolCalls) {
              try {
                if (call.name === "search_knowledge_base") {
                  await updateProgress("🔍 正在检索知识库...");
                  const query =
                    typeof call.arguments.query === "string" ? call.arguments.query : "";
                  const includeSupplementary =
                    message.chatType === "private" &&
                    message.sender.openId !== settings.ownerOpenId;

                  let vectorHits: VectorHitRow[] = [];
                  let embedUnavailable = false;
                  try {
                    const [queryEmbedding] = await llm.embed([query]);
                    if (queryEmbedding) {
                      const serialized = serializeEmbedding(queryEmbedding);
                      vectorHits = includeSupplementary
                        ? searchKbVectorWithSupplementaryChunks.all(
                            serialized,
                            message.sender.openId,
                          )
                        : searchKbVectorChunks.all(serialized);
                    }
                  } catch {
                    embedUnavailable = true;
                  }

                  let ftsHits: FtsHitRow[] = [];
                  const ftsQuery = buildFtsQuery(query);
                  if (ftsQuery) {
                    try {
                      ftsHits = includeSupplementary
                        ? searchKbFtsWithSupplementaryChunks.all(ftsQuery, message.sender.openId)
                        : searchKbFtsChunks.all(ftsQuery);
                    } catch {
                      // Never fail search if FTS query parsing hits an unexpected edge case.
                    }
                  }

                  const candidates = rankCandidatesRrf(vectorHits, ftsHits);
                  const reranked = await applyReranker(query, candidates, reranker);
                  const hits = diversifyAndMergeHits(reranked);
                  const formattedHits = hits.map((hit) => {
                    const source = formatCitation(hit);
                    citedSources.add(source);
                    const sectionHeader = hit.section_path ? ` | Section: ${hit.section_path}` : "";
                    return `[Source: ${source}${sectionHeader}]\n${hit.content}`;
                  });
                  messages.push({
                    role: "tool",
                    toolCallId: call.id,
                    name: call.name,
                    content:
                      formattedHits.length > 0
                        ? formattedHits.join("\n\n")
                        : embedUnavailable
                          ? "Knowledge Base search is currently unavailable because the embedding service is offline."
                          : "No relevant documents found in the Knowledge Base.",
                  });
                } else if (call.name === "list_documents") {
                  const includeSupplementary =
                    message.chatType === "private" &&
                    message.sender.openId !== settings.ownerOpenId;
                  const kindFilter =
                    typeof call.arguments.kind === "string"
                      ? call.arguments.kind.trim().toLowerCase()
                      : "";
                  const queryFilter =
                    typeof call.arguments.query === "string"
                      ? call.arguments.query.trim().toLowerCase()
                      : "";
                  const visible = includeSupplementary
                    ? selectVisibleDocsWithSupplementary.all(message.sender.openId)
                    : selectVisiblePublicDocs.all();
                  const filtered = visible.filter((doc) => {
                    if (kindFilter && doc.kind !== kindFilter) {
                      return false;
                    }
                    if (queryFilter && !doc.name.toLowerCase().includes(queryFilter)) {
                      return false;
                    }
                    return true;
                  });
                  const linesOut = filtered.slice(0, 60).map((doc) => {
                    const totalLines = doc.content.replace(/\r\n/g, "\n").split("\n").length;
                    const headings = extractMarkdownHeadings(doc.content)
                      .filter((h) => h.level <= 3)
                      .slice(0, 8)
                      .map((h) => `${h.title} (L${h.startLine}-L${h.endLine})`);
                    const toc = headings.length > 0 ? ` — Sections: ${headings.join(" | ")}` : "";
                    return `- #${doc.id} [${doc.kind}] ${doc.name} (${totalLines} lines)${toc}`;
                  });
                  const suffix =
                    filtered.length > 60 ? `\n...(showing 60 of ${filtered.length} documents)` : "";
                  messages.push({
                    role: "tool",
                    toolCallId: call.id,
                    name: call.name,
                    content:
                      linesOut.length > 0
                        ? `${linesOut.join("\n")}${suffix}`
                        : "No matching documents found in the Knowledge Base.",
                  });
                } else if (call.name === "read_document") {
                  const includeSupplementary =
                    message.chatType === "private" &&
                    message.sender.openId !== settings.ownerOpenId;
                  const visible = includeSupplementary
                    ? selectVisibleDocsWithSupplementary.all(message.sender.openId)
                    : selectVisiblePublicDocs.all();

                  const docIdArg =
                    typeof call.arguments.documentId === "number"
                      ? call.arguments.documentId
                      : null;
                  const nameArg =
                    typeof call.arguments.name === "string" ? call.arguments.name.trim() : "";
                  const sectionArg =
                    typeof call.arguments.section === "string" ? call.arguments.section.trim() : "";
                  const startLineArg =
                    typeof call.arguments.startLine === "number"
                      ? call.arguments.startLine
                      : undefined;
                  const endLineArg =
                    typeof call.arguments.endLine === "number" ? call.arguments.endLine : undefined;

                  let targetDoc: NavDocRow | undefined;
                  if (docIdArg !== null) {
                    targetDoc = visible.find((d) => d.id === docIdArg);
                  } else if (nameArg) {
                    const lower = nameArg.toLowerCase();
                    targetDoc =
                      visible.find((d) => d.name.toLowerCase() === lower) ??
                      visible.find((d) => d.file_path?.toLowerCase() === lower) ??
                      visible.find((d) => d.name.toLowerCase().endsWith(`/${lower}`)) ??
                      visible.find((d) => d.name.toLowerCase().includes(lower));
                  }

                  let toolOutput: string;
                  if (!targetDoc) {
                    toolOutput =
                      "Document not found or not accessible. Call list_documents to see available document IDs and names.";
                  } else {
                    const docLines = targetDoc.content.replace(/\r\n/g, "\n").split("\n");
                    const totalLines = docLines.length;
                    let startLine = Math.max(
                      1,
                      Math.min(Math.floor(startLineArg ?? 1), totalLines),
                    );
                    let endLine =
                      endLineArg !== undefined
                        ? Math.floor(endLineArg)
                        : Math.min(totalLines, startLine + 149);
                    let sectionLabel = "";

                    let sectionMissingNote = "";
                    if (sectionArg) {
                      const heading = findMarkdownSectionRange(targetDoc.content, sectionArg);
                      if (heading) {
                        startLine = heading.startLine;
                        endLine = Math.min(heading.endLine, startLine + 149);
                        sectionLabel = ` | Section: ${heading.breadcrumb}`;
                      } else {
                        const available = extractMarkdownHeadings(targetDoc.content)
                          .slice(0, 12)
                          .map((h) => h.title);
                        sectionMissingNote =
                          available.length > 0
                            ? `Note: Section "${sectionArg}" not found; showing lines ${startLine}-${Math.min(endLine, startLine + 149, totalLines)}. Available headings: ${available.join(" | ")}\n`
                            : `Note: Section "${sectionArg}" not found in this document; showing lines ${startLine}-${Math.min(endLine, startLine + 149, totalLines)}.\n`;
                      }
                    }
                    endLine = Math.max(startLine, Math.min(endLine, startLine + 149, totalLines));

                    const numbered = docLines
                      .slice(startLine - 1, endLine)
                      .map((line, idx) => `${startLine + idx} | ${line}`)
                      .join("\n");
                    const source =
                      targetDoc.kind === "repository" && targetDoc.repo_name && targetDoc.file_path
                        ? `https://github.com/${targetDoc.repo_name}/blob/${targetDoc.repo_branch ?? "main"}/${targetDoc.file_path}#L${startLine}-L${endLine}`
                        : targetDoc.name;
                    citedSources.add(source);
                    toolOutput = `${sectionMissingNote}[Source: ${source}${sectionLabel} (lines ${startLine}-${endLine} of ${totalLines})]\n${numbered}`;
                  }
                  messages.push({
                    role: "tool",
                    toolCallId: call.id,
                    name: call.name,
                    content: toolOutput,
                  });
                } else if (call.name === "read_feishu_doc") {
                  await updateProgress("📄 正在读取飞书文档...");
                  const urlArg =
                    typeof call.arguments.url === "string" ? call.arguments.url.trim() : "";
                  const sectionArg =
                    typeof call.arguments.section === "string" ? call.arguments.section.trim() : "";
                  const startLineArg =
                    typeof call.arguments.startLine === "number"
                      ? call.arguments.startLine
                      : undefined;
                  const endLineArg =
                    typeof call.arguments.endLine === "number" ? call.arguments.endLine : undefined;

                  let toolOutput: string;
                  if (!urlArg) {
                    toolOutput = "Feishu document URL is required.";
                  } else {
                    const doc = await fetchCloudDocCached(urlArg);
                    if (!doc.content.trim()) {
                      toolOutput = `[Feishu Document: ${doc.title} (${doc.url})]\n(This document is empty.)`;
                    } else {
                      const docLines = doc.content.replace(/\r\n/g, "\n").split("\n");
                      const totalLines = docLines.length;
                      let startLine = Math.max(
                        1,
                        Math.min(Math.floor(startLineArg ?? 1), totalLines),
                      );
                      let endLine =
                        endLineArg !== undefined
                          ? Math.floor(endLineArg)
                          : Math.min(totalLines, startLine + 149);
                      let sectionLabel = "";
                      let sectionMissingNote = "";

                      if (sectionArg) {
                        const heading = findMarkdownSectionRange(doc.content, sectionArg);
                        if (heading) {
                          startLine = heading.startLine;
                          endLine = Math.min(heading.endLine, startLine + 149);
                          sectionLabel = ` | Section: ${heading.breadcrumb}`;
                        } else {
                          const available = extractMarkdownHeadings(doc.content)
                            .slice(0, 12)
                            .map((h) => h.title);
                          sectionMissingNote =
                            available.length > 0
                              ? `Note: Section "${sectionArg}" not found; showing lines ${startLine}-${Math.min(endLine, startLine + 149, totalLines)}. Available headings: ${available.join(" | ")}\n`
                              : `Note: Section "${sectionArg}" not found; showing lines ${startLine}-${Math.min(endLine, startLine + 149, totalLines)}.\n`;
                        }
                      }
                      endLine = Math.max(startLine, Math.min(endLine, startLine + 149, totalLines));

                      let outlineNote = "";
                      if (!sectionArg && startLine === 1 && totalLines > endLine) {
                        const headings = extractMarkdownHeadings(doc.content)
                          .filter((h) => h.level <= 3)
                          .slice(0, 15)
                          .map((h) => `${h.title} (L${h.startLine}-L${h.endLine})`);
                        if (headings.length > 0) {
                          outlineNote = `Document Outline: ${headings.join(" | ")}\n`;
                        }
                      }

                      const numbered = docLines
                        .slice(startLine - 1, endLine)
                        .map((line, idx) => `${startLine + idx} | ${line}`)
                        .join("\n");
                      citedSources.add(doc.url);
                      toolOutput = `${sectionMissingNote}${outlineNote}[Source: ${doc.title} (${doc.url})${sectionLabel} (lines ${startLine}-${endLine} of ${totalLines})]\n${numbered}`;
                    }
                  }
                  messages.push({
                    role: "tool",
                    toolCallId: call.id,
                    name: call.name,
                    content: toolOutput,
                  });
                } else if (call.name === "list_repo_files") {
                  const repos = getRepositories();
                  const requestedRepo =
                    typeof call.arguments.repo === "string" ? call.arguments.repo.trim() : "";
                  const pathPrefix =
                    typeof call.arguments.pathPrefix === "string"
                      ? call.arguments.pathPrefix.trim()
                      : undefined;
                  const targets = requestedRepo
                    ? repos.includes(requestedRepo)
                      ? [requestedRepo]
                      : []
                    : repos;
                  let toolOutput: string;
                  if (!repositorySync.listFiles) {
                    toolOutput = "Repository file listing is not supported.";
                  } else if (targets.length === 0) {
                    toolOutput = requestedRepo
                      ? `Unknown repository "${requestedRepo}". Configured: ${repos.join(", ")}`
                      : "No repositories are configured.";
                  } else {
                    const sections: string[] = [];
                    for (const repo of targets) {
                      try {
                        const res = await repositorySync.listFiles(repo, pathPrefix);
                        const note = res.truncated
                          ? "\n...(truncated; specify pathPrefix to narrow)"
                          : "";
                        sections.push(
                          res.files.length > 0
                            ? `[${repo} (${res.branch})]\n${res.files.join("\n")}${note}`
                            : `[${repo} (${res.branch})]\n(no matching files)`,
                        );
                      } catch (error) {
                        sections.push(
                          `[${repo}] Error: ${error instanceof Error ? error.message : String(error)}`,
                        );
                      }
                    }
                    toolOutput = sections.join("\n\n");
                  }
                  messages.push({
                    role: "tool",
                    toolCallId: call.id,
                    name: call.name,
                    content: toolOutput,
                  });
                } else if (call.name === "grep_code") {
                  await updateProgress("💻 正在检索仓库代码...");
                  const repos = getRepositories();
                  const query =
                    typeof call.arguments.query === "string" ? call.arguments.query.trim() : "";
                  const requestedRepo =
                    typeof call.arguments.repo === "string" ? call.arguments.repo.trim() : "";
                  const pathPrefix =
                    typeof call.arguments.pathPrefix === "string"
                      ? call.arguments.pathPrefix.trim()
                      : undefined;
                  const isRegex = call.arguments.isRegex === true;
                  const targets = requestedRepo
                    ? repos.includes(requestedRepo)
                      ? [requestedRepo]
                      : []
                    : repos;
                  let toolOutput: string;
                  if (!repositorySync.grep) {
                    toolOutput = "Code grep is not supported.";
                  } else if (!query) {
                    toolOutput = "Query must not be empty.";
                  } else if (targets.length === 0) {
                    toolOutput = requestedRepo
                      ? `Unknown repository "${requestedRepo}". Configured: ${repos.join(", ")}`
                      : "No repositories are configured.";
                  } else {
                    const linesOut: string[] = [];
                    let anyTruncated = false;
                    for (const repo of targets) {
                      try {
                        const res = await repositorySync.grep(repo, query, {
                          ...(pathPrefix ? { pathPrefix } : {}),
                          isRegex,
                        });
                        if (res.truncated) {
                          anyTruncated = true;
                        }
                        for (const m of res.matches) {
                          const url = `https://github.com/${m.repository}/blob/${m.branch}/${m.path}#L${m.line}`;
                          linesOut.push(`${m.repository}/${m.path}:${m.line}: ${m.text} (${url})`);
                        }
                        for (const m of res.matches.slice(0, 5)) {
                          citedSources.add(
                            `https://github.com/${m.repository}/blob/${m.branch}/${m.path}#L${m.line}`,
                          );
                        }
                      } catch (error) {
                        linesOut.push(
                          `[${repo}] Error: ${error instanceof Error ? error.message : String(error)}`,
                        );
                      }
                    }
                    if (linesOut.length === 0) {
                      toolOutput = `No matches found for "${query}".`;
                    } else {
                      const suffix = anyTruncated
                        ? "\n...(results truncated; narrow with pathPrefix or a more specific query)"
                        : "";
                      toolOutput = `${linesOut.join("\n")}${suffix}`;
                    }
                  }
                  messages.push({
                    role: "tool",
                    toolCallId: call.id,
                    name: call.name,
                    content: toolOutput,
                  });
                } else if (call.name === "read_repo_file") {
                  const repos = getRepositories();
                  const requestedRepo =
                    typeof call.arguments.repo === "string" ? call.arguments.repo.trim() : "";
                  const filePath =
                    typeof call.arguments.path === "string" ? call.arguments.path.trim() : "";
                  const startLine =
                    typeof call.arguments.startLine === "number"
                      ? call.arguments.startLine
                      : undefined;
                  const endLine =
                    typeof call.arguments.endLine === "number" ? call.arguments.endLine : undefined;
                  const targetRepo = requestedRepo || (repos.length === 1 ? (repos[0] ?? "") : "");
                  let toolOutput: string;
                  if (!repositorySync.readFile) {
                    toolOutput = "Reading repository files is not supported.";
                  } else if (!filePath) {
                    toolOutput = "File path is required.";
                  } else if (!targetRepo || !repos.includes(targetRepo)) {
                    toolOutput = `Invalid or missing repository "${requestedRepo}". Configured: ${repos.join(", ")}`;
                  } else {
                    try {
                      const res = await repositorySync.readFile(targetRepo, filePath, {
                        ...(startLine !== undefined ? { startLine } : {}),
                        ...(endLine !== undefined ? { endLine } : {}),
                      });
                      const source = `https://github.com/${res.repository}/blob/${res.branch}/${res.path}#L${res.startLine}-L${res.endLine}`;
                      citedSources.add(source);
                      toolOutput = `[Source: ${source} (lines ${res.startLine}-${res.endLine} of ${res.totalLines})]\n${res.content}`;
                    } catch (error) {
                      toolOutput = `Error reading file: ${error instanceof Error ? error.message : String(error)}`;
                    }
                  }
                  messages.push({
                    role: "tool",
                    toolCallId: call.id,
                    name: call.name,
                    content: toolOutput,
                  });
                } else if (call.name === "propose_memory") {
                  const fact =
                    typeof call.arguments.fact === "string" ? call.arguments.fact.trim() : "";
                  let toolContent = "Ignored empty memory fact.";
                  if (fact) {
                    if (hasDuplicateMemoryOrProposal(message.sender.openId, fact)) {
                      toolContent =
                        "Skipped duplicate memory proposal (already remembered or pending approval).";
                    } else {
                      await submitMemoryProposals(
                        [
                          {
                            userOpenId: message.sender.openId,
                            content: fact,
                            source: "model",
                          },
                        ],
                        "Memory Proposal",
                        `Proposed during conversation for ${message.sender.name ?? message.sender.openId}.`,
                      );
                      toolContent = "Memory proposal submitted for Owner approval.";
                    }
                  }
                  messages.push({
                    role: "tool",
                    toolCallId: call.id,
                    name: call.name,
                    content: toolContent,
                  });
                } else if (call.name === "escalate_to_owner") {
                  const reason =
                    typeof call.arguments.reason === "string"
                      ? call.arguments.reason
                      : "Unable to answer from Knowledge Base and Memories";
                  const link = `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(message.chatId)}`;
                  const asker = message.sender.name
                    ? `${message.sender.name} (${message.sender.openId})`
                    : message.sender.openId;
                  await feishu.sendPrivateMessage({
                    openId: settings.ownerOpenId,
                    text: [
                      `Escalation from ${asker}:`,
                      `Question: ${message.text}`,
                      `Reason: ${reason}`,
                      `Chat: ${link}`,
                      `Message ID: ${message.messageId}`,
                    ].join("\n"),
                  });
                  insertEscalation.run(
                    topicId,
                    message.chatId,
                    message.chatType,
                    message.messageId ?? null,
                    message.sender.openId,
                    message.sender.name ?? null,
                    message.text,
                    reason,
                    clock.now().getTime(),
                  );
                  escalated = true;
                  messages.push({
                    role: "tool",
                    toolCallId: call.id,
                    name: call.name,
                    content:
                      "The Owner has been privately notified. Tell the user you do not know and that the Owner has been notified.",
                  });
                } else {
                  messages.push({
                    role: "tool",
                    toolCallId: call.id,
                    name: call.name,
                    content: `Unknown tool: ${call.name}`,
                  });
                }
              } catch (toolError) {
                console.error(`tool ${call.name} failed`, toolError);
                messages.push({
                  role: "tool",
                  toolCallId: call.id,
                  name: call.name,
                  content: `Tool ${call.name} failed: ${toolError instanceof Error ? toolError.message : String(toolError)}`,
                });
              }
            }
          }
          if (!finalText && !escalated) {
            // Tool rounds exhausted or empty reply: force a plain answer from what was gathered.
            const response = await llm.chat({ model: settings.chatModel, messages, tools: [] });
            finalText = response.text?.trim() ?? null;
          }
        } catch (error) {
          console.error("failed to generate chat reply", error);
          await deliverFinalReply(MODEL_OFFLINE_REPLY, "text");
          return;
        }

        if (!finalText && escalated) {
          finalText = "I do not know the answer to that. I have privately notified the Owner.";
        }
        if (!finalText) {
          finalText = NO_ANSWER_REPLY;
        }

        const sanitizedText =
          message.chatType === "group"
            ? sanitizeOwnerMentions(finalText, settings.ownerOpenId)
            : finalText;

        const missingCitations = [...citedSources].filter((src) => !sanitizedText.includes(src));
        const outputText =
          missingCitations.length > 0
            ? `${sanitizedText}\n\nSources:\n${missingCitations.map((s) => `- ${s}`).join("\n")}`
            : sanitizedText;

        recordMessage(topicId, message.chatId, message.chatType, "assistant", outputText);

        await deliverFinalReply(outputText, "markdown");
      },
      thinkingCardId
        ? undefined
        : async () => {
            await feishu.replyInTopic({
              chatId: message.chatId,
              topicId,
              text: THINKING_REPLY,
            });
          },
      "high",
    );
  }

  async function extractTopic(
    topic: {
      topic_id: string;
      last_message_at: number;
      last_extracted_message_id: number | null;
    },
    cardTitle: string,
    forceFullHistory = false,
  ): Promise<{ failed: boolean; proposalsCreated: number }> {
    const incrementalRows =
      !forceFullHistory && topic.last_extracted_message_id !== null
        ? selectConversationMessagesAfter.all(topic.topic_id, topic.last_extracted_message_id)
        : selectConversationMessages.all(topic.topic_id);
    const rows =
      incrementalRows.length > 0 || !forceFullHistory
        ? incrementalRows
        : selectConversationMessages.all(topic.topic_id);
    const maxMessageId = rows.at(-1)?.id ?? topic.last_extracted_message_id;
    const speakers = new Set<string>();
    for (const row of rows) {
      if (row.role === "user" && row.sender_open_id) {
        speakers.add(row.sender_open_id);
      }
    }
    if (speakers.size === 0) {
      markConversationExtracted.run(topic.last_message_at, maxMessageId, topic.topic_id);
      return { failed: false, proposalsCreated: 0 };
    }

    const existingBySpeaker = new Map<string, MemoryRow[]>();
    const existingSections: string[] = [];
    for (const openId of speakers) {
      const mems = selectMemoriesByUser.all(openId);
      existingBySpeaker.set(openId, mems);
      if (mems.length > 0) {
        existingSections.push(
          `Speaker ${openId}:\n${mems.map((m) => `  - #${m.id}: ${m.content}`).join("\n")}`,
        );
      } else {
        existingSections.push(`Speaker ${openId}: (none)`);
      }
    }

    const transcript = rows
      .slice(-MAX_EXTRACTION_MESSAGES)
      .map((row) =>
        row.role === "assistant"
          ? `Assistant: ${row.content}`
          : `${row.sender_name ?? row.sender_open_id ?? "User"} (${row.sender_open_id ?? "unknown"}): ${row.content}`,
      )
      .join("\n");

    let extractionText: string | null = null;
    let failed = false;
    await enqueueLlmWork(
      async () => {
        try {
          const response = await llm.chat({
            model: settings.chatModel,
            messages: [
              { role: "system", content: getPrompts().extraction },
              {
                role: "user",
                content: [
                  "Existing Memories per speaker:",
                  ...existingSections,
                  "",
                  "Conversation transcript:",
                  transcript,
                ].join("\n"),
              },
            ],
            tools: [],
          });
          extractionText = response.text;
        } catch (error) {
          console.error("memory extraction failed", error);
          failed = true;
        }
      },
      undefined,
      "low",
    );

    if (failed) {
      return { failed: true, proposalsCreated: 0 };
    }

    const parsed = parseExtractionOutput(extractionText);
    const validProposals: Array<{
      userOpenId: string;
      content: string;
      source: "idle_extraction";
      targetMemoryId: number | null;
    }> = [];
    const seenInBatch = new Set<string>();

    for (const item of parsed) {
      if (!speakers.has(item.speakerOpenId)) {
        continue;
      }
      const fact = item.fact.trim();
      if (!fact) {
        continue;
      }
      const dedupKey = `${item.speakerOpenId}::${normalizeFactForDedup(fact)}`;
      if (seenInBatch.has(dedupKey)) {
        continue;
      }
      if (hasDuplicateMemoryOrProposal(item.speakerOpenId, fact)) {
        continue;
      }
      seenInBatch.add(dedupKey);
      let targetMemoryId: number | null = null;
      if (item.op === "update" && typeof item.memoryId === "number") {
        const speakerMemories = existingBySpeaker.get(item.speakerOpenId) ?? [];
        if (speakerMemories.some((m) => m.id === item.memoryId)) {
          targetMemoryId = item.memoryId;
        }
      }
      validProposals.push({
        userOpenId: item.speakerOpenId,
        content: fact,
        source: "idle_extraction",
        targetMemoryId,
      });
    }

    if (validProposals.length > 0) {
      await submitMemoryProposals(
        validProposals,
        cardTitle,
        `Extracted ${validProposals.length} candidate Memory proposal(s) from topic ${topic.topic_id}.`,
      );
    }

    markConversationExtracted.run(topic.last_message_at, maxMessageId, topic.topic_id);
    return { failed: false, proposalsCreated: validProposals.length };
  }

  async function runIdleExtractions(): Promise<void> {
    const nowMs = clock.now().getTime();
    const cutoff = nowMs - getExtractionIdleMs();
    const idleTopics = selectIdleConversations.all(cutoff);
    if (idleTopics.length === 0) {
      return;
    }
    if (!(await llm.healthCheck())) {
      return;
    }

    for (const topic of idleTopics) {
      const outcome = await extractTopic(topic, "Idle Extraction Memory Proposals");
      if (outcome.failed) {
        return;
      }
    }
  }

  return {
    async handle(event) {
      if (event.kind === "file") {
        await handleFile(event);
        return;
      }
      if (event.kind === "card_action") {
        await handleCardAction(event);
        return;
      }
      await handleMessage(event);
    },
    async tick() {
      // A slow sync or indexing run must not overlap with the next scheduled tick.
      if (tickRunning) {
        return;
      }
      tickRunning = true;
      // Each step runs even if an earlier one failed; failures are reported together at the end.
      const failures: unknown[] = [];
      const attempt = async (step: () => Promise<void>) => {
        try {
          await step();
        } catch (error) {
          failures.push(error);
        }
      };
      try {
        const nowMs = clock.now().getTime();
        expirePendingProposals.run(nowMs, nowMs);
        pruneRateLimitEvents.run(nowMs - getRateLimit().windowSeconds * 1000);
        await attempt(async () => {
          const result = await syncRepositories(false);
          failures.push(...result.errors);
        });
        await attempt(processIndexJobs);
        await attempt(runIdleExtractions);
      } finally {
        lastTickAt = clock.now().getTime();
        tickRunning = false;
      }
      if (failures.length === 1) {
        throw failures[0];
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, "Background tick had failures");
      }
    },
    reload(next) {
      settings = next.settings;
      if (next.llm) {
        llm = next.llm;
      }
      if (next.repositorySync) {
        repositorySync = next.repositorySync;
      }
      if ("reranker" in next) {
        reranker = next.reranker;
      }
      repoFailedAt.clear();
    },
    async syncProposalCard(proposalId) {
      const proposal = selectProposalById.get(proposalId);
      if (!proposal?.card_id) {
        return false;
      }
      await syncCardForProposal(proposal.card_id);
      return true;
    },
    async syncDocumentCard(input) {
      if (!input.cardId) {
        return false;
      }
      if (input.action === "promoted") {
        await feishu.updateCard(input.cardId, {
          openId: settings.ownerOpenId,
          title: "Document Promoted",
          body: `"${input.name}" (uploaded by ${input.uploaderOpenId}) has been promoted to the Knowledge Base via Admin Console.`,
          items: [],
        });
      } else {
        await feishu.updateCard(input.cardId, {
          openId: settings.ownerOpenId,
          title: "Document Deleted",
          body: `"${input.name}" (uploaded by ${input.uploaderOpenId}) was deleted via Admin Console.`,
          items: [],
        });
      }
      return true;
    },
    async debugSearch(rawQuery) {
      const query = rawQuery.trim();
      const startedAt = Date.now();
      const ftsQuery = buildFtsQuery(query);
      let vectorHits: VectorHitRow[] = [];
      let embedAvailable = false;
      if (query) {
        try {
          const [queryEmbedding] = await llm.embed([query]);
          if (queryEmbedding) {
            embedAvailable = true;
            const serialized = serializeEmbedding(queryEmbedding);
            vectorHits = searchKbVectorChunks.all(serialized);
          }
        } catch {
          embedAvailable = false;
        }
      }

      let ftsHits: FtsHitRow[] = [];
      if (ftsQuery) {
        try {
          ftsHits = searchKbFtsChunks.all(ftsQuery);
        } catch {
          ftsHits = [];
        }
      }

      const rrfCandidates = rankCandidatesRrf(vectorHits, ftsHits);
      const rerankerConfigured = Boolean(reranker);
      let rerankerUsed = false;
      let rerankedHits = rrfCandidates;
      if (reranker && rrfCandidates.length > 1) {
        try {
          const docs = rrfCandidates.map((c) =>
            formatEmbeddingText(c.name, c.section_path, c.content),
          );
          const results = await reranker.rerank(
            query,
            docs,
            Math.min(RERANK_TOP_N, rrfCandidates.length),
          );
          if (results.length > 0) {
            rerankerUsed = true;
            const topScore = results[0]?.score ?? 0;
            const reordered: SearchHit[] = [];
            for (const item of results) {
              const hit = rrfCandidates[item.index];
              if (!hit) continue;
              if (topScore >= 0.15 && item.score < 0.01 && reordered.length >= 2) {
                continue;
              }
              reordered.push({ ...hit, score: item.score });
            }
            if (reordered.length > 0) {
              rerankedHits = reordered;
            }
          }
        } catch {
          rerankerUsed = false;
        }
      }

      const finalHits = diversifyAndMergeHits(rerankedHits);
      const toDebugHit = (hit: SearchHit): DebugHitItem => ({
        chunkId: hit.chunk_id,
        documentId: hit.document_id,
        kind: hit.kind,
        name: hit.name,
        sectionPath: hit.section_path,
        startLine: hit.start_line,
        endLine: hit.end_line,
        score: hit.score,
        citation: formatCitation(hit),
        content: hit.content,
      });

      return {
        query,
        ftsQuery,
        embedAvailable,
        rerankerConfigured,
        rerankerUsed,
        latencyMs: Date.now() - startedAt,
        vectorHits: vectorHits.map((r) => toDebugHit({ ...r, score: 1 - r.distance })),
        ftsHits: ftsHits.map((r) => toDebugHit({ ...r, score: -r.bm25_rank })),
        rrfCandidates: rrfCandidates.map(toDebugHit),
        rerankedHits: rerankedHits.map(toDebugHit),
        finalHits: finalHits.map(toDebugHit),
      };
    },
    async syncRepositoriesNow(options = {}) {
      repoFailedAt.clear();
      const result = await syncRepositories(true);
      if (options.backgroundIndex) {
        void processIndexJobs().catch((error) => {
          console.error("background index after repo sync failed", error);
        });
      } else {
        await processIndexJobs();
      }
      return { synced: result.synced, failures: result.failures };
    },
    async processIndexJobsNow() {
      await processIndexJobs();
    },
    async extractConversation(topicId) {
      const topic = selectConversationByTopic.get(topicId);
      if (!topic) {
        throw new Error(`Conversation not found: ${topicId}`);
      }
      if (!(await llm.healthCheck())) {
        throw new Error("Chat model is currently offline");
      }
      const outcome = await extractTopic(topic, "Memory Extraction Proposals", true);
      if (outcome.failed) {
        throw new Error("Memory extraction failed");
      }
      return { proposalsCreated: outcome.proposalsCreated };
    },
    async rebuildConversationSummary(topicId) {
      const topic = selectConversationByTopic.get(topicId);
      if (!topic) {
        throw new Error(`Conversation not found: ${topicId}`);
      }
      const rows = selectConversationMessages.all(topicId);
      if (rows.length === 0) {
        updateConversationSummary.run(null, null, topicId);
        return { summary: null, summaryUntilMessageId: null };
      }
      if (!(await llm.healthCheck())) {
        throw new Error("Chat model is currently offline");
      }
      const { recentMessagesToKeep } = getConversationSettings();
      const targetRows =
        rows.length > recentMessagesToKeep
          ? rows.slice(0, rows.length - recentMessagesToKeep)
          : rows;
      const lastIncluded = targetRows.at(-1);
      if (!lastIncluded) {
        return { summary: null, summaryUntilMessageId: null };
      }
      const transcript = targetRows
        .map((row) =>
          row.role === "assistant"
            ? `Assistant: ${row.content}`
            : `${row.sender_name ?? row.sender_open_id ?? "User"}: ${row.content}`,
        )
        .join("\n");

      let nextSummary: string | null = null;
      await enqueueLlmWork(
        async () => {
          const response = await llm.chat({
            model: settings.chatModel,
            messages: [
              { role: "system", content: getPrompts().summary },
              { role: "user", content: `Messages to summarize:\n${transcript}` },
            ],
            tools: [],
          });
          nextSummary = response.text?.trim() ?? null;
        },
        undefined,
        "low",
      );
      if (!nextSummary) {
        throw new Error("Model returned an empty summary");
      }
      updateConversationSummary.run(nextSummary, lastIncluded.id, topicId);
      return { summary: nextSummary, summaryUntilMessageId: lastIncluded.id };
    },
    async importFeishuDocument(url) {
      return importFeishuDoc({
        url,
        uploaderOpenId: settings.ownerOpenId,
        uploaderName: selectMemberName.get(settings.ownerOpenId)?.name ?? null,
        notifyChatId: null,
        notifyTopicId: null,
        triggerBackgroundIndex: true,
      });
    },
    getStatus() {
      return {
        chatModel: settings.chatModel,
        queueDepth,
        tickRunning,
        lastTickAt,
      };
    },
  };
}

type ExtractedProposal = {
  speakerOpenId: string;
  op: "add" | "update";
  memoryId?: number | null;
  fact: string;
};

function parseExtractionOutput(text: string | null): ExtractedProposal[] {
  if (!text) {
    return [];
  }
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    const parsed = JSON.parse(cleaned) as { proposals?: unknown };
    if (!Array.isArray(parsed.proposals)) {
      return [];
    }
    const result: ExtractedProposal[] = [];
    for (const raw of parsed.proposals) {
      if (typeof raw !== "object" || raw === null) {
        continue;
      }
      const record = raw as Record<string, unknown>;
      if (typeof record.speakerOpenId !== "string" || typeof record.fact !== "string") {
        continue;
      }
      result.push({
        speakerOpenId: record.speakerOpenId,
        op: record.op === "update" ? "update" : "add",
        memoryId: typeof record.memoryId === "number" ? record.memoryId : null,
        fact: record.fact,
      });
    }
    return result;
  } catch {
    return [];
  }
}

const RRF_K = 60;
const VECTOR_RRF_WEIGHT = 1.0;
const FTS_RRF_WEIGHT = 0.35;
const RERANK_CANDIDATE_POOL = 20;
const RERANK_TOP_N = 12;
const MAX_HITS_PER_DOCUMENT = 3;
const MAX_RETURNED_HITS = 6;
const MAX_MERGED_CHUNK_CHARS = 2600;

function rankCandidatesRrf(vectorHits: VectorHitRow[], ftsHits: FtsHitRow[]): SearchHit[] {
  const byChunkId = new Map<number, SearchHit>();

  for (let i = 0; i < vectorHits.length; i += 1) {
    const row = vectorHits[i];
    if (!row) continue;
    const score = VECTOR_RRF_WEIGHT / (RRF_K + i + 1);
    byChunkId.set(row.chunk_id, {
      chunk_id: row.chunk_id,
      document_id: row.document_id,
      kind: row.kind,
      name: row.name,
      repo_name: row.repo_name,
      repo_branch: row.repo_branch,
      file_path: row.file_path,
      section_path: row.section_path,
      content: row.content,
      start_line: row.start_line,
      end_line: row.end_line,
      score,
    });
  }

  for (let i = 0; i < ftsHits.length; i += 1) {
    const row = ftsHits[i];
    if (!row) continue;
    const addScore = FTS_RRF_WEIGHT / (RRF_K + i + 1);
    const existing = byChunkId.get(row.chunk_id);
    if (existing) {
      existing.score += addScore;
    } else {
      byChunkId.set(row.chunk_id, {
        chunk_id: row.chunk_id,
        document_id: row.document_id,
        kind: row.kind,
        name: row.name,
        repo_name: row.repo_name,
        repo_branch: row.repo_branch,
        file_path: row.file_path,
        section_path: row.section_path,
        content: row.content,
        start_line: row.start_line,
        end_line: row.end_line,
        score: addScore,
      });
    }
  }

  return [...byChunkId.values()].sort((a, b) => b.score - a.score).slice(0, RERANK_CANDIDATE_POOL);
}

async function applyReranker(
  query: string,
  candidates: SearchHit[],
  reranker: RerankerPort | undefined,
): Promise<SearchHit[]> {
  if (!reranker || candidates.length <= 1) {
    return candidates;
  }
  try {
    const docs = candidates.map((c) => formatEmbeddingText(c.name, c.section_path, c.content));
    const results = await reranker.rerank(query, docs, Math.min(RERANK_TOP_N, candidates.length));
    if (results.length === 0) {
      return candidates;
    }
    const topScore = results[0]?.score ?? 0;
    const reordered: SearchHit[] = [];
    for (const item of results) {
      const hit = candidates[item.index];
      if (!hit) continue;
      // When the top hit is confident, drop near-zero cross-encoder noise from the tail.
      if (topScore >= 0.15 && item.score < 0.01 && reordered.length >= 2) {
        continue;
      }
      reordered.push({ ...hit, score: item.score });
    }
    return reordered.length > 0 ? reordered : candidates;
  } catch {
    // Graceful degradation: fall back to Stage-1 RRF ranking when reranker is offline.
    return candidates;
  }
}

function diversifyAndMergeHits(ranked: SearchHit[]): SearchHit[] {
  // Enforce per-document diversity cap before merging adjacent chunks.
  const perDocCount = new Map<number, number>();
  const selected: SearchHit[] = [];
  for (const hit of ranked) {
    const count = perDocCount.get(hit.document_id) ?? 0;
    if (count >= MAX_HITS_PER_DOCUMENT) {
      continue;
    }
    perDocCount.set(hit.document_id, count + 1);
    selected.push(hit);
    if (selected.length >= MAX_RETURNED_HITS + 2) {
      break;
    }
  }

  // Merge adjacent or overlapping line spans from the same document into coherent passages.
  const byDoc = new Map<number, SearchHit[]>();
  for (const hit of selected) {
    const list = byDoc.get(hit.document_id) ?? [];
    list.push(hit);
    byDoc.set(hit.document_id, list);
  }

  const merged: SearchHit[] = [];
  for (const list of byDoc.values()) {
    list.sort((a, b) => a.start_line - b.start_line);
    for (const hit of list) {
      const prev = merged.at(-1);
      if (
        prev &&
        prev.document_id === hit.document_id &&
        hit.start_line <= prev.end_line + 3 &&
        prev.content.length + hit.content.length + 2 <= MAX_MERGED_CHUNK_CHARS
      ) {
        prev.content = mergeOverlappingContent(prev, hit);
        prev.end_line = Math.max(prev.end_line, hit.end_line);
        prev.score = Math.max(prev.score, hit.score);
        if (hit.section_path && prev.section_path && hit.section_path !== prev.section_path) {
          prev.section_path = `${prev.section_path} / ${hit.section_path}`;
        } else if (!prev.section_path && hit.section_path) {
          prev.section_path = hit.section_path;
        }
      } else {
        merged.push({ ...hit });
      }
    }
  }

  return merged.sort((a, b) => b.score - a.score).slice(0, MAX_RETURNED_HITS);
}

function mergeOverlappingContent(prev: SearchHit, next: SearchHit): string {
  if (next.start_line > prev.end_line) {
    return `${prev.content}\n${next.content}`;
  }
  const overlapLines = prev.end_line - next.start_line + 1;
  const nextLines = next.content.split("\n");
  const tail = nextLines.slice(Math.max(0, overlapLines));
  return tail.length > 0 ? `${prev.content}\n${tail.join("\n")}` : prev.content;
}

function formatCitation(hit: SearchHit): string {
  if (hit.kind === "repository" && hit.repo_name && hit.file_path) {
    const branch = hit.repo_branch ?? "main";
    return `https://github.com/${hit.repo_name}/blob/${branch}/${hit.file_path}#L${hit.start_line}-L${hit.end_line}`;
  }
  return hit.name;
}

function sanitizeOwnerMentions(text: string, ownerOpenId: string): string {
  const escapedId = ownerOpenId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const atTagPattern = new RegExp(
    `<at\\s+(?:user_)?id=(?:"|')?${escapedId}(?:"|')?[^>]*>[^<]*</at>`,
    "g",
  );
  return text.replace(atTagPattern, "the Owner").replaceAll(`@${ownerOpenId}`, "the Owner");
}
