import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  BotStatus,
  ImportedFeishuDocResult,
  RepoSyncSummary,
  RetrievalDebugResult,
} from "./bot/core";
import type { ChatProvider } from "./config";

export type TestConnectionRequest = {
  target: "chat" | "ollama" | "github" | "reranker";
  ollamaUrl?: string;
  ollamaApiKey?: string;
  rerankerUrl?: string;
  rerankerApiKey?: string;
  rerankerModel?: string;
  githubToken?: string;
  repository?: string;
};

export type TestConnectionResult = {
  ok: boolean;
  message: string;
  latencyMs: number;
};

export type ReloadResult = {
  chatProvider: ChatProvider;
  chatModel: string;
  embeddingModel: string;
};

export type SyncDocumentCardRequest = {
  cardId: string;
  name: string;
  uploaderOpenId: string;
  action: "promoted" | "deleted";
};

export type InternalApiHandlers = {
  getHealth(): BotStatus & {
    chatProvider: ChatProvider;
    embeddingModel: string;
  };
  reloadConfig(): Promise<ReloadResult>;
  syncProposalCard(proposalId: number): Promise<boolean>;
  syncDocumentCard?(request: SyncDocumentCardRequest): Promise<boolean>;
  importFeishuDocument?(url: string): Promise<ImportedFeishuDocResult>;
  syncRepositories(): Promise<RepoSyncSummary>;
  reindexDocuments(): Promise<void>;
  extractConversation(topicId: string): Promise<{ proposalsCreated: number }>;
  rebuildConversationSummary?(
    topicId: string,
  ): Promise<{ summary: string | null; summaryUntilMessageId: number | null }>;
  debugSearch?(query: string): Promise<RetrievalDebugResult>;
  testConnection(request: TestConnectionRequest): Promise<TestConnectionResult>;
};

export type InternalApiOptions = {
  port: number;
  secret?: string;
  handlers: InternalApiHandlers;
};

export type InternalApiServer = {
  port: number;
  close(): Promise<void>;
};

const MAX_BODY_BYTES = 1024 * 1024;

function checkSecret(expected: string | undefined, provided: string | undefined): boolean {
  if (!expected) {
    return true;
  }
  if (!provided) {
    return false;
  }
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  if (total === 0) {
    return {};
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Expected JSON object body");
  }
  return parsed as Record<string, unknown>;
}

/** Starts the loopback-only HTTP control API used by the Go admin backend. */
export async function startInternalApiServer(
  options: InternalApiOptions,
): Promise<InternalApiServer> {
  const { handlers, secret } = options;

  const server = createServer(async (req, res) => {
    const providedHeader = req.headers["x-internal-secret"];
    const provided = Array.isArray(providedHeader) ? providedHeader[0] : providedHeader;
    if (!checkSecret(secret, provided)) {
      sendJson(res, 401, { ok: false, error: "Unauthorized" });
      return;
    }

    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    try {
      if (method === "GET" && pathname === "/internal/health") {
        sendJson(res, 200, { ok: true, ...handlers.getHealth() });
        return;
      }

      if (method === "POST" && pathname === "/internal/reload-config") {
        const result = await handlers.reloadConfig();
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      const proposalMatch = /^\/internal\/proposals\/(\d+)\/sync-card$/.exec(pathname);
      if (method === "POST" && proposalMatch?.[1]) {
        const proposalId = Number.parseInt(proposalMatch[1], 10);
        const synced = await handlers.syncProposalCard(proposalId);
        sendJson(res, 200, { ok: true, synced });
        return;
      }

      if (method === "POST" && pathname === "/internal/documents/sync-card") {
        if (!handlers.syncDocumentCard) {
          sendJson(res, 501, { ok: false, error: "Document card sync is not supported" });
          return;
        }
        const body = await readJsonBody(req);
        const cardId = typeof body.cardId === "string" ? body.cardId.trim() : "";
        const name = typeof body.name === "string" ? body.name : "";
        const uploaderOpenId = typeof body.uploaderOpenId === "string" ? body.uploaderOpenId : "";
        const action = body.action === "promoted" || body.action === "deleted" ? body.action : null;
        if (!cardId || !action) {
          sendJson(res, 400, { ok: false, error: "cardId and valid action are required" });
          return;
        }
        const synced = await handlers.syncDocumentCard({ cardId, name, uploaderOpenId, action });
        sendJson(res, 200, { ok: true, synced });
        return;
      }

      if (method === "POST" && pathname === "/internal/documents/import-feishu") {
        if (!handlers.importFeishuDocument) {
          sendJson(res, 501, { ok: false, error: "Feishu document import is not supported" });
          return;
        }
        const body = await readJsonBody(req);
        const docUrl = typeof body.url === "string" ? body.url.trim() : "";
        if (!docUrl) {
          sendJson(res, 400, { ok: false, error: "url must not be empty" });
          return;
        }
        const imported = await handlers.importFeishuDocument(docUrl);
        sendJson(res, 201, { ok: true, ...imported });
        return;
      }

      if (method === "POST" && pathname === "/internal/knowledge/search-debug") {
        if (!handlers.debugSearch) {
          sendJson(res, 501, { ok: false, error: "Debug search is not supported" });
          return;
        }
        const body = await readJsonBody(req);
        const query = typeof body.query === "string" ? body.query.trim() : "";
        if (!query) {
          sendJson(res, 400, { ok: false, error: "query must not be empty" });
          return;
        }
        const result = await handlers.debugSearch(query);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && pathname === "/internal/repos/sync") {
        const summary = await handlers.syncRepositories();
        sendJson(res, 200, { ok: true, ...summary });
        return;
      }

      if (method === "POST" && pathname === "/internal/documents/reindex") {
        void Promise.resolve(handlers.reindexDocuments()).catch((error) => {
          console.error("background document reindex failed", error);
        });
        sendJson(res, 202, { ok: true, started: true });
        return;
      }

      const convMatch = /^\/internal\/conversations\/([^/]+)\/extract$/.exec(pathname);
      if (method === "POST" && convMatch?.[1]) {
        const topicId = decodeURIComponent(convMatch[1]);
        const result = await handlers.extractConversation(topicId);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      const summaryMatch = /^\/internal\/conversations\/([^/]+)\/rebuild-summary$/.exec(pathname);
      if (method === "POST" && summaryMatch?.[1]) {
        if (!handlers.rebuildConversationSummary) {
          sendJson(res, 501, { ok: false, error: "Summary rebuild is not supported" });
          return;
        }
        const topicId = decodeURIComponent(summaryMatch[1]);
        const result = await handlers.rebuildConversationSummary(topicId);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && pathname === "/internal/test-connection") {
        const body = await readJsonBody(req);
        const target = body.target;
        if (
          target !== "chat" &&
          target !== "ollama" &&
          target !== "github" &&
          target !== "reranker"
        ) {
          sendJson(res, 400, {
            ok: false,
            error: 'Invalid target: expected "chat", "ollama", "reranker", or "github"',
          });
          return;
        }
        const testReq: TestConnectionRequest = {
          target,
          ...(typeof body.ollamaUrl === "string" ? { ollamaUrl: body.ollamaUrl } : {}),
          ...(typeof body.ollamaApiKey === "string" ? { ollamaApiKey: body.ollamaApiKey } : {}),
          ...(typeof body.rerankerUrl === "string" ? { rerankerUrl: body.rerankerUrl } : {}),
          ...(typeof body.rerankerApiKey === "string"
            ? { rerankerApiKey: body.rerankerApiKey }
            : {}),
          ...(typeof body.rerankerModel === "string" ? { rerankerModel: body.rerankerModel } : {}),
          ...(typeof body.githubToken === "string" ? { githubToken: body.githubToken } : {}),
          ...(typeof body.repository === "string" ? { repository: body.repository } : {}),
        };
        const result = await handlers.testConnection(testReq);
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${method} ${pathname}` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.startsWith("Conversation not found") ? 404 : 500;
      sendJson(res, status, { ok: false, error: message });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(options.port, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address() as AddressInfo;

  return {
    port: address.port,
    close() {
      return new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => {
          if (error) {
            rejectClose(error);
          } else {
            resolveClose();
          }
        });
      });
    },
  };
}
