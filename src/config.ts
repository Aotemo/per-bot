import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseDotEnv } from "dotenv";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  DEFAULT_EXTRACTION_SYSTEM_PROMPT,
  DEFAULT_MAX_HISTORY_MESSAGES,
  DEFAULT_RECENT_MESSAGES_TO_KEEP,
  DEFAULT_SUMMARY_SYSTEM_PROMPT,
  DEFAULT_SYSTEM_PROMPT,
} from "./prompts";

const GITHUB_REPOSITORY =
  /^(?:(?:https?:\/\/)?github\.com\/)?([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/;

/** A GitHub repository as `owner/repo`; full github.com URLs are normalized to that form. */
const repositorySchema = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const match = GITHUB_REPOSITORY.exec(value);
    if (!match?.[1]) {
      ctx.addIssue({
        code: "custom",
        message: `Invalid repository "${value}": expected a GitHub owner/repo such as Aotemo/per-bot`,
      });
      return z.NEVER;
    }
    return match[1];
  });

const chatProviderSchema = z.enum(["ollama", "codebuddy-cli"]);

const codebuddyConfigSchema = z.object({
  command: z.string().min(1).default("codebuddy"),
  extraArgs: z.array(z.string()).default([]),
  timeoutMs: z.number().int().positive().default(180_000),
});

const promptsConfigSchema = z.object({
  system: z.string().min(1).default(DEFAULT_SYSTEM_PROMPT),
  extraction: z.string().min(1).default(DEFAULT_EXTRACTION_SYSTEM_PROMPT),
  summary: z.string().min(1).default(DEFAULT_SUMMARY_SYSTEM_PROMPT),
});

const conversationConfigSchema = z
  .object({
    maxHistoryMessages: z.number().int().positive().default(DEFAULT_MAX_HISTORY_MESSAGES),
    recentMessagesToKeep: z.number().int().positive().default(DEFAULT_RECENT_MESSAGES_TO_KEEP),
  })
  .refine((value) => value.recentMessagesToKeep < value.maxHistoryMessages, {
    message: "conversation.recentMessagesToKeep must be less than conversation.maxHistoryMessages",
  });

const configFileSchema = z.object({
  owner: z.object({
    openId: z.string().min(1),
  }),
  repositories: z.array(repositorySchema).default([]),
  bot: z.object({
    chatProvider: chatProviderSchema.default("ollama"),
    chatModel: z.string().min(1),
    embeddingModel: z.string().min(1),
    rerankerModel: z.string().min(1).default("BAAI/bge-reranker-v2-m3"),
    contextTokens: z.number().int().positive().default(32768),
    codebuddy: codebuddyConfigSchema.default({
      command: "codebuddy",
      extraArgs: [],
      timeoutMs: 180_000,
    }),
  }),
  rateLimit: z
    .object({
      maxRequests: z.number().int().positive().default(10),
      windowSeconds: z.number().int().positive().default(60),
    })
    .default({ maxRequests: 10, windowSeconds: 60 }),
  memory: z
    .object({
      proposalTtlDays: z.number().int().positive().default(7),
      extractionIdleMinutes: z.number().int().positive().default(30),
    })
    .default({ proposalTtlDays: 7, extractionIdleMinutes: 30 }),
  prompts: promptsConfigSchema.default({
    system: DEFAULT_SYSTEM_PROMPT,
    extraction: DEFAULT_EXTRACTION_SYSTEM_PROMPT,
    summary: DEFAULT_SUMMARY_SYSTEM_PROMPT,
  }),
  conversation: conversationConfigSchema.default({
    maxHistoryMessages: DEFAULT_MAX_HISTORY_MESSAGES,
    recentMessagesToKeep: DEFAULT_RECENT_MESSAGES_TO_KEEP,
  }),
  storage: z.object({
    database: z.string().min(1),
  }),
});

const optionalPortSchema = z
  .string()
  .optional()
  .transform((value) => (value?.trim() ? Number.parseInt(value.trim(), 10) : undefined))
  .pipe(z.number().int().min(0).max(65535).optional());

const environmentSchema = z.object({
  FEISHU_APP_ID: z.string().min(1),
  FEISHU_APP_SECRET: z.string().min(1),
  FEISHU_DOMAIN: z.enum(["feishu", "lark"]).default("feishu"),
  FEISHU_BOT_OPEN_ID: z.string().optional(),
  OLLAMA_URL: z
    .string()
    .optional()
    .transform((value) => (value?.trim() ? value.trim() : undefined))
    .pipe(z.string().url().optional()),
  OLLAMA_API_KEY: z.string().optional(),
  RERANKER_URL: z
    .string()
    .optional()
    .transform((value) => (value?.trim() ? value.trim() : undefined))
    .pipe(z.string().url().optional()),
  RERANKER_API_KEY: z.string().optional(),
  GITHUB_TOKEN: z.string().optional(),
  BOT_INTERNAL_PORT: optionalPortSchema,
  INTERNAL_API_SECRET: z.string().optional(),
});

export type ChatProvider = z.infer<typeof chatProviderSchema>;

export type CodeBuddyConfig = {
  command: string;
  extraArgs: string[];
  timeoutMs: number;
};

export type RateLimitConfig = {
  maxRequests: number;
  windowSeconds: number;
};

export type MemoryConfig = {
  proposalTtlDays: number;
  extractionIdleMinutes: number;
};

export type PromptsConfig = {
  system: string;
  extraction: string;
  summary: string;
};

export type ConversationConfig = {
  maxHistoryMessages: number;
  recentMessagesToKeep: number;
};

export type InternalApiConfig = {
  port: number;
  secret: string | undefined;
};

export type Config = {
  ownerOpenId: string;
  repositories: string[];
  chatProvider: ChatProvider;
  chatModel: string;
  embeddingModel: string;
  rerankerModel: string;
  contextTokens: number;
  codebuddy: CodeBuddyConfig;
  rateLimit: RateLimitConfig;
  memory: MemoryConfig;
  prompts: PromptsConfig;
  conversation: ConversationConfig;
  databasePath: string;
  internalApi: InternalApiConfig;
  feishu: {
    appId: string;
    appSecret: string;
    domain: "feishu" | "lark";
    botOpenId: string | undefined;
  };
  ollama: {
    url: string | undefined;
    apiKey: string | undefined;
  };
  reranker: {
    url: string | undefined;
    apiKey: string | undefined;
  };
  github: {
    token: string | undefined;
  };
};

/** Reads `.env` from disk and overlays it on `baseEnv` so hot-reloads pick up edits made to `.env`. */
export function loadFreshEnvironment(
  baseEnv: NodeJS.ProcessEnv = process.env,
  envFilePath = resolve(".env"),
): NodeJS.ProcessEnv {
  if (!existsSync(envFilePath)) {
    return { ...baseEnv };
  }
  const parsed = parseDotEnv(readFileSync(envFilePath, "utf8"));
  return { ...baseEnv, ...parsed };
}

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): Config {
  const configPath = resolve(environment.CONFIG_PATH ?? "config.yaml");
  const file = configFileSchema.parse(parseYaml(readFileSync(configPath, "utf8")));
  const env = environmentSchema.parse(environment);

  if (file.bot.chatProvider === "ollama" && !env.OLLAMA_URL) {
    throw new Error('OLLAMA_URL is required when bot.chatProvider is "ollama"');
  }

  return {
    ownerOpenId: file.owner.openId,
    repositories: file.repositories,
    chatProvider: file.bot.chatProvider,
    chatModel: file.bot.chatModel,
    embeddingModel: file.bot.embeddingModel,
    rerankerModel: file.bot.rerankerModel,
    contextTokens: file.bot.contextTokens,
    codebuddy: file.bot.codebuddy,
    rateLimit: file.rateLimit,
    memory: file.memory,
    prompts: file.prompts,
    conversation: file.conversation,
    databasePath: file.storage.database,
    internalApi: {
      port: env.BOT_INTERNAL_PORT ?? 3801,
      secret: env.INTERNAL_API_SECRET?.trim() ? env.INTERNAL_API_SECRET.trim() : undefined,
    },
    feishu: {
      appId: env.FEISHU_APP_ID,
      appSecret: env.FEISHU_APP_SECRET,
      domain: env.FEISHU_DOMAIN,
      botOpenId: env.FEISHU_BOT_OPEN_ID,
    },
    ollama: {
      url: env.OLLAMA_URL,
      apiKey: env.OLLAMA_API_KEY?.trim() ? env.OLLAMA_API_KEY.trim() : undefined,
    },
    reranker: {
      url: env.RERANKER_URL,
      apiKey: env.RERANKER_API_KEY?.trim() ? env.RERANKER_API_KEY.trim() : undefined,
    },
    github: {
      token: env.GITHUB_TOKEN?.trim() ? env.GITHUB_TOKEN.trim() : undefined,
    },
  };
}
