import "dotenv/config";
import { dirname, join } from "node:path";
import { createCodeBuddyCliLlm } from "./adapters/codebuddy-cli";
import {
  createFeishuAdapter,
  normalizeCardActionEvent,
  normalizeMessageEvent,
  type RawCardActionEvent,
} from "./adapters/feishu";
import { createGitRepositorySync } from "./adapters/github-sync";
import { createOllamaLlm } from "./adapters/ollama";
import { createHttpReranker } from "./adapters/reranker";
import { type BotSettings, createBot } from "./bot/core";
import { type Config, loadConfig, loadFreshEnvironment } from "./config";
import {
  startInternalApiServer,
  type TestConnectionRequest,
  type TestConnectionResult,
} from "./internal-api";
import type { LlmPort } from "./ports/llm";
import type { RerankerPort } from "./ports/reranker";
import { openStorage } from "./storage/database";

const MAX_SEEN_EVENT_IDS = 1000;

function toBotSettings(config: Config): BotSettings {
  return {
    ownerOpenId: config.ownerOpenId,
    repositories: config.repositories,
    chatProvider: config.chatProvider,
    chatModel: config.chatModel,
    rateLimit: config.rateLimit,
    memory: config.memory,
    prompts: config.prompts,
    conversation: config.conversation,
  };
}

function buildLlmAdapter(config: Config): LlmPort {
  const ollamaLlm = config.ollama.url
    ? createOllamaLlm({
        baseUrl: config.ollama.url,
        embeddingModel: config.embeddingModel,
        contextTokens: config.contextTokens,
        ...(config.ollama.apiKey ? { apiKey: config.ollama.apiKey } : {}),
      })
    : undefined;

  if (config.chatProvider === "codebuddy-cli") {
    return createCodeBuddyCliLlm({
      ...config.codebuddy,
      ...(ollamaLlm ? { embedProvider: ollamaLlm } : {}),
    });
  }
  if (!ollamaLlm) {
    throw new Error('OLLAMA_URL is required when bot.chatProvider is "ollama"');
  }
  return ollamaLlm;
}

function buildRepositorySync(config: Config) {
  return createGitRepositorySync({
    cloneRoot: join(dirname(config.databasePath), "repos"),
    ...(config.github.token ? { githubToken: config.github.token } : {}),
  });
}

function buildReranker(config: Config): RerankerPort | undefined {
  if (!config.reranker.url) {
    return undefined;
  }
  return createHttpReranker({
    url: config.reranker.url,
    model: config.rerankerModel,
    ...(config.reranker.apiKey ? { apiKey: config.reranker.apiKey } : {}),
  });
}

async function runConnectionTest(
  config: Config,
  currentLlm: LlmPort,
  request: TestConnectionRequest,
): Promise<TestConnectionResult> {
  const startedAt = Date.now();
  try {
    if (request.target === "chat") {
      const ok = await currentLlm.healthCheck();
      return {
        ok,
        message: ok
          ? `Chat provider "${config.chatProvider}" (${config.chatModel}) is reachable.`
          : `Chat provider "${config.chatProvider}" failed health check.`,
        latencyMs: Date.now() - startedAt,
      };
    }

    if (request.target === "ollama") {
      const url = (request.ollamaUrl ?? config.ollama.url ?? "").replace(/\/$/, "");
      if (!url) {
        return { ok: false, message: "OLLAMA_URL is not configured.", latencyMs: 0 };
      }
      const apiKey = request.ollamaApiKey ?? config.ollama.apiKey;
      const headers: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
      const response = await fetch(`${url}/api/version`, {
        headers,
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        return {
          ok: false,
          message: `Ollama responded with HTTP ${response.status}.`,
          latencyMs: Date.now() - startedAt,
        };
      }
      const data = (await response.json()) as { version?: string };
      return {
        ok: true,
        message: `Connected to Ollama${data.version ? ` v${data.version}` : ""}.`,
        latencyMs: Date.now() - startedAt,
      };
    }

    if (request.target === "reranker") {
      const url = (request.rerankerUrl ?? config.reranker.url ?? "").trim();
      if (!url) {
        return { ok: false, message: "RERANKER_URL is not configured.", latencyMs: 0 };
      }
      const model = (request.rerankerModel ?? config.rerankerModel).trim();
      const apiKey = request.rerankerApiKey ?? config.reranker.apiKey;
      const probe = createHttpReranker({
        url,
        model,
        ...(apiKey ? { apiKey } : {}),
      });
      const ranked = await probe.rerank("per_bot reranker check", ["per_bot reranker check"], 1);
      const topScore = ranked[0]?.score;
      return {
        ok: ranked.length > 0,
        message:
          ranked.length > 0
            ? `Reranker "${model}" is reachable (score=${topScore?.toFixed(3)}).`
            : `Reranker "${model}" returned empty results.`,
        latencyMs: Date.now() - startedAt,
      };
    }

    const token = request.githubToken ?? config.github.token;
    const repo = request.repository ?? config.repositories[0];
    const targetUrl = repo ? `https://api.github.com/repos/${repo}` : "https://api.github.com/user";
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "user-agent": "per-bot-admin",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    const response = await fetch(targetUrl, {
      headers,
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      return {
        ok: false,
        message: `GitHub API returned HTTP ${response.status} for ${repo ?? "authenticated user"}.`,
        latencyMs: Date.now() - startedAt,
      };
    }
    return {
      ok: true,
      message: repo ? `GitHub repository ${repo} is accessible.` : "GitHub token is valid.",
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      latencyMs: Date.now() - startedAt,
    };
  }
}

async function main(): Promise<void> {
  let currentConfig = loadConfig();
  const storage = openStorage(currentConfig.databasePath);
  let currentLlm = buildLlmAdapter(currentConfig);
  const feishu = createFeishuAdapter(currentConfig.feishu);
  const repositorySync = buildRepositorySync(currentConfig);
  const reranker = buildReranker(currentConfig);

  const bot = createBot({
    settings: toBotSettings(currentConfig),
    storage,
    feishu: feishu.port,
    llm: currentLlm,
    repositorySync,
    ...(reranker ? { reranker } : {}),
    clock: {
      now: () => new Date(),
    },
  });

  // Feishu redelivers an event that is not acknowledged within 3 seconds, and the SDK only
  // acknowledges once the handler returns. Handlers therefore return immediately and the bot
  // works in the background; event ids catch any redelivery that still happens.
  const seenEventIds = new Set<string>();
  const isRedelivery = (eventId: string | undefined): boolean => {
    if (!eventId) {
      return false;
    }
    if (seenEventIds.has(eventId)) {
      return true;
    }
    seenEventIds.add(eventId);
    if (seenEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldest = seenEventIds.values().next().value;
      if (oldest !== undefined) {
        seenEventIds.delete(oldest);
      }
    }
    return false;
  };

  feishu.dispatcher.register({
    "im.message.receive_v1": (event) => {
      if (isRedelivery(event.event_id)) {
        return;
      }
      const message = normalizeMessageEvent(event, currentConfig.feishu.botOpenId);
      if (!message) {
        return;
      }
      bot.handle(message).catch((error) => {
        console.error("failed to handle message", error);
      });
    },
    "card.action.trigger": (event: RawCardActionEvent & { event_id?: string }) => {
      if (isRedelivery(event.event_id)) {
        return;
      }
      const action = normalizeCardActionEvent(event);
      if (!action) {
        return;
      }
      bot.handle(action).catch((error) => {
        console.error("failed to handle card action", error);
      });
    },
  });

  await feishu.wsClient.start({ eventDispatcher: feishu.dispatcher });
  console.info("per_bot connected to Feishu");

  const internalApi =
    currentConfig.internalApi.port > 0
      ? await startInternalApiServer({
          port: currentConfig.internalApi.port,
          ...(currentConfig.internalApi.secret ? { secret: currentConfig.internalApi.secret } : {}),
          handlers: {
            getHealth: () => ({
              ...bot.getStatus(),
              chatProvider: currentConfig.chatProvider,
              embeddingModel: currentConfig.embeddingModel,
            }),
            async reloadConfig() {
              const nextConfig = loadConfig(loadFreshEnvironment());
              const nextLlm = buildLlmAdapter(nextConfig);
              const nextRepoSync = buildRepositorySync(nextConfig);
              const nextReranker = buildReranker(nextConfig);
              bot.reload({
                settings: toBotSettings(nextConfig),
                llm: nextLlm,
                repositorySync: nextRepoSync,
                reranker: nextReranker,
              });
              currentConfig = nextConfig;
              currentLlm = nextLlm;
              return {
                chatProvider: currentConfig.chatProvider,
                chatModel: currentConfig.chatModel,
                embeddingModel: currentConfig.embeddingModel,
              };
            },
            syncProposalCard: (proposalId) => bot.syncProposalCard(proposalId),
            syncDocumentCard: (request) => bot.syncDocumentCard(request),
            importFeishuDocument: (url) => bot.importFeishuDocument(url),
            syncRepositories: () => bot.syncRepositoriesNow({ backgroundIndex: true }),
            reindexDocuments: () => bot.processIndexJobsNow(),
            extractConversation: (topicId) => bot.extractConversation(topicId),
            rebuildConversationSummary: (topicId) => bot.rebuildConversationSummary(topicId),
            debugSearch: (query) => bot.debugSearch(query),
            testConnection: (request) => runConnectionTest(currentConfig, currentLlm, request),
          },
        })
      : null;

  if (internalApi) {
    console.info(`per_bot internal control API listening on http://127.0.0.1:${internalApi.port}`);
  }

  bot.tick().catch((error) => {
    console.error("initial tick failed", error);
  });

  const tickInterval = setInterval(() => {
    bot.tick().catch((error) => {
      console.error("background tick failed", error);
    });
  }, 30_000);

  const shutdown = () => {
    clearInterval(tickInterval);
    feishu.wsClient.close({ force: true });
    void internalApi?.close().finally(() => {
      storage.close();
      process.exit(0);
    });
    if (!internalApi) {
      storage.close();
      process.exit(0);
    }
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error("per_bot failed to start", error);
  process.exit(1);
});
