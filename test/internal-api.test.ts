import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBot } from "../src/bot/core";
import { type InternalApiServer, startInternalApiServer } from "../src/internal-api";
import { openStorage } from "../src/storage/database";
import {
  createFakeFeishu,
  createFakeLlm,
  createFakeRepositorySync,
  createManualClock,
  type ScriptedReply,
} from "./fakes";

const tempDirs: string[] = [];
const openServers: InternalApiServer[] = [];

afterEach(async () => {
  for (const server of openServers.splice(0)) {
    await server.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness(script: ScriptedReply[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "per-bot-internal-"));
  tempDirs.push(dir);
  const storage = openStorage(join(dir, "bot.db"));
  const feishu = createFakeFeishu();
  const llm = createFakeLlm(script);
  const repositorySync = createFakeRepositorySync();
  const clock = createManualClock(new Date("2026-11-29T00:00:00Z"));
  const bot = createBot({
    settings: {
      ownerOpenId: "ou_owner",
      chatModel: "qwen3:14b",
      repositories: ["Aotemo/per-bot"],
    },
    storage,
    feishu,
    llm,
    repositorySync,
    clock,
  });
  return { storage, feishu, llm, repositorySync, clock, bot };
}

describe("bot control methods", () => {
  it("hot-reloads settings and prompts via bot.reload", async () => {
    const { bot, llm, feishu, storage } = createHarness([{ text: "Hi!" }]);
    try {
      bot.reload({
        settings: {
          ownerOpenId: "ou_owner",
          chatModel: "deepseek-v4.1-flash",
          prompts: {
            system: "CUSTOM SYSTEM PROMPT",
            extraction: "CUSTOM EXTRACTION PROMPT",
            summary: "CUSTOM SUMMARY PROMPT",
          },
        },
      });
      await bot.handle({
        kind: "message",
        chatType: "private",
        chatId: "oc_dm",
        messageId: "m1",
        topicId: "m1",
        sender: { openId: "ou_owner", name: "Owner" },
        text: "hello",
        mentionsBot: true,
      });
      expect(llm.requests[0]?.model).toBe("deepseek-v4.1-flash");
      expect(llm.requests[0]?.messages[0]?.content).toContain("CUSTOM SYSTEM PROMPT");
      expect(feishu.replies).toHaveLength(1);
    } finally {
      storage.close();
    }
  });

  it("syncs Feishu proposal card after proposal is resolved directly in SQLite", async () => {
    const { bot, feishu, storage } = createHarness();
    try {
      await bot.handle({
        kind: "message",
        chatType: "private",
        chatId: "oc_dm",
        messageId: "m1",
        topicId: "m1",
        sender: { openId: "ou_owner", name: "Owner" },
        text: "/remember I prefer dark mode",
        mentionsBot: true,
      });
      expect(feishu.cards).toHaveLength(1);

      // Simulate Go admin approving the proposal directly in SQLite.
      storage.db
        .prepare("UPDATE memory_proposals SET status = 'accepted', resolved_at = ? WHERE id = 1")
        .run(Date.now());

      const synced = await bot.syncProposalCard(1);
      expect(synced).toBe(true);
      expect(feishu.cards[0]?.title).toBe("Memory Proposals Reviewed");
      expect(feishu.cards[0]?.items).toHaveLength(0);
    } finally {
      storage.close();
    }
  });

  it("triggers immediate repository sync and single-topic memory extraction", async () => {
    const { bot, repositorySync, storage } = createHarness([
      { text: "Noted!" },
      {
        text: JSON.stringify({
          proposals: [
            {
              speakerOpenId: "ou_owner",
              op: "add",
              memoryId: null,
              fact: "Drinks black coffee",
            },
          ],
        }),
      },
    ]);
    try {
      repositorySync.branch = "main";
      repositorySync.changedFiles = [{ path: "README.md", content: "# Hello" }];
      repositorySync.deletedFiles = [];
      const syncResult = await bot.syncRepositoriesNow();
      expect(syncResult.synced).toEqual(["Aotemo/per-bot"]);
      expect(syncResult.failures).toEqual([]);

      // Seed a conversation and extract on demand without waiting for idle window.
      await bot.handle({
        kind: "message",
        chatType: "private",
        chatId: "oc_dm",
        messageId: "t1",
        topicId: "t1",
        sender: { openId: "ou_owner", name: "Owner" },
        text: "I always drink black coffee.",
        mentionsBot: true,
      });

      const extracted = await bot.extractConversation("t1");
      expect(extracted.proposalsCreated).toBe(1);
    } finally {
      storage.close();
    }
  });
});

describe("internal control API server", () => {
  it("enforces optional secret and routes control endpoints", async () => {
    let reloaded = false;
    const server = await startInternalApiServer({
      port: 0,
      secret: "top-secret",
      handlers: {
        getHealth: () => ({
          chatProvider: "codebuddy-cli",
          chatModel: "deepseek-v4.1-flash",
          embeddingModel: "bge-m3",
          queueDepth: 0,
          tickRunning: false,
          lastTickAt: 12345,
        }),
        async reloadConfig() {
          reloaded = true;
          return {
            chatProvider: "ollama",
            chatModel: "qwen3:14b",
            embeddingModel: "bge-m3",
          };
        },
        async syncProposalCard(id) {
          return id === 42;
        },
        async syncRepositories() {
          return { synced: ["Aotemo/per-bot"], failures: [] };
        },
        async reindexDocuments() {},
        async extractConversation() {
          return { proposalsCreated: 2 };
        },
        async testConnection(req) {
          return { ok: true, message: `tested ${req.target}`, latencyMs: 5 };
        },
      },
    });
    openServers.push(server);

    const base = `http://127.0.0.1:${server.port}`;
    const unauth = await fetch(`${base}/internal/health`);
    expect(unauth.status).toBe(401);

    const headers = { "x-internal-secret": "top-secret", "content-type": "application/json" };

    const health = await (await fetch(`${base}/internal/health`, { headers })).json();
    expect(health).toMatchObject({ ok: true, chatModel: "deepseek-v4.1-flash", lastTickAt: 12345 });

    const reloadRes = await (
      await fetch(`${base}/internal/reload-config`, { method: "POST", headers })
    ).json();
    expect(reloaded).toBe(true);
    expect(reloadRes).toMatchObject({ ok: true, chatProvider: "ollama" });

    const syncCard = await (
      await fetch(`${base}/internal/proposals/42/sync-card`, { method: "POST", headers })
    ).json();
    expect(syncCard).toEqual({ ok: true, synced: true });

    const testRes = await (
      await fetch(`${base}/internal/test-connection`, {
        method: "POST",
        headers,
        body: JSON.stringify({ target: "ollama" }),
      })
    ).json();
    expect(testRes).toEqual({ ok: true, message: "tested ollama", latencyMs: 5 });

    const badTest = await fetch(`${base}/internal/test-connection`, {
      method: "POST",
      headers,
      body: JSON.stringify({ target: "unknown" }),
    });
    expect(badTest.status).toBe(400);
  });
});
