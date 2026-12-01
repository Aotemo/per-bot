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
      {
        text: JSON.stringify({
          proposals: [
            {
              speakerOpenId: "ou_owner",
              op: "add",
              memoryId: null,
              fact: "drinks black coffee",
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

      // Re-running extraction with the exact same fact deduplicates against existing pending proposals.
      const extractedAgain = await bot.extractConversation("t1");
      expect(extractedAgain.proposalsCreated).toBe(0);

      const debug = await bot.debugSearch("Hello");
      expect(debug.query).toBe("Hello");
      expect(debug.finalHits.length).toBeGreaterThanOrEqual(1);
    } finally {
      storage.close();
    }
  });

  it("persists escalations, handles /help, deduplicates proposals, and prunes removed repos", async () => {
    const { bot, feishu, repositorySync, storage } = createHarness([
      {
        toolCall: {
          id: "c1",
          name: "escalate_to_owner",
          arguments: { reason: "No SLA doc exists" },
        },
      },
      { text: "I have notified the Owner." },
    ]);
    try {
      await bot.handle({
        kind: "message",
        chatType: "private",
        chatId: "oc_dm",
        messageId: "m_help",
        topicId: "m_help",
        sender: { openId: "ou_owner", name: "Owner" },
        text: "/help",
        mentionsBot: true,
      });
      expect(feishu.replies[0]?.text).toContain("/remember");

      await bot.handle({
        kind: "message",
        chatType: "private",
        chatId: "oc_dm",
        messageId: "m_esc",
        topicId: "m_esc",
        sender: { openId: "ou_owner", name: "Owner" },
        text: "What is our SLA?",
        mentionsBot: true,
      });
      const escRows = storage.db
        .prepare("SELECT question, reason, status FROM escalations")
        .all() as Array<{ question: string; reason: string; status: string }>;
      expect(escRows).toEqual([
        { question: "What is our SLA?", reason: "No SLA doc exists", status: "open" },
      ]);

      // Sync a repo, then remove it from settings -> its documents & sync state are pruned.
      repositorySync.changedFiles = [{ path: "README.md", content: "# Old repo" }];
      await bot.syncRepositoriesNow();
      expect(
        (
          storage.db
            .prepare("SELECT COUNT(*) AS c FROM documents WHERE kind = 'repository'")
            .get() as { c: number }
        ).c,
      ).toBe(1);

      bot.reload({
        settings: {
          ownerOpenId: "ou_owner",
          chatModel: "qwen3:14b",
          repositories: [],
        },
      });
      await bot.syncRepositoriesNow();
      expect(
        (
          storage.db
            .prepare("SELECT COUNT(*) AS c FROM documents WHERE kind = 'repository'")
            .get() as { c: number }
        ).c,
      ).toBe(0);
    } finally {
      storage.close();
    }
  });

  it("exposes read_feishu_doc tool, caches cloud doc reads, reads sections, and cites the Feishu URL", async () => {
    const { bot, feishu, llm, storage } = createHarness([
      {
        toolCall: {
          id: "c1",
          name: "read_feishu_doc",
          arguments: {
            url: "https://demo.feishu.cn/docx/Spec123",
            section: "部署步骤",
          },
        },
      },
      { text: "部署只需要运行 npm start 即可。" },
    ]);
    let fetchCount = 0;
    feishu.readCloudDoc = async (url) => {
      fetchCount += 1;
      return {
        title: "运维手册",
        docType: "docx",
        token: "Spec123",
        url,
        content: "# 运维手册\n\n## 背景\n介绍。\n\n## 部署步骤\n1. 安装依赖\n2. 运行 npm start\n",
      };
    };
    try {
      await bot.handle({
        kind: "message",
        chatType: "private",
        chatId: "oc_dm",
        messageId: "m_doc",
        topicId: "m_doc",
        sender: { openId: "ou_owner", name: "Owner" },
        text: "帮我看下这个文档的部署步骤 https://demo.feishu.cn/docx/Spec123",
        mentionsBot: true,
      });

      expect(fetchCount).toBe(1);
      expect(llm.requests[0]?.tools.some((t) => t.name === "read_feishu_doc")).toBe(true);
      const toolMsg = llm.requests[1]?.messages.find((m) => m.role === "tool");
      expect(toolMsg?.content).toContain("运维手册");
      expect(toolMsg?.content).toContain("运行 npm start");
      expect(feishu.replies[0]?.text).toContain("https://demo.feishu.cn/docx/Spec123");
    } finally {
      storage.close();
    }
  });

  it("handles /import command for Owner (public KB) and non-Owner (supplementary + promote card) with re-import overwrite", async () => {
    const { bot, feishu, storage } = createHarness();
    feishu.groupMembers.set("oc_group", [{ openId: "ou_alice", name: "Alice" }]);
    let version = 1;
    feishu.readCloudDoc = async (url) => ({
      title: "上线规范",
      docType: "docx",
      token: "DeployDoc1",
      url,
      content: `# 上线规范 v${version}\n\n每周二和周四发布。`,
    });
    try {
      // Owner /import stores as owner document in KB.
      await bot.handle({
        kind: "message",
        chatType: "private",
        chatId: "oc_dm",
        messageId: "m_imp1",
        topicId: "m_imp1",
        sender: { openId: "ou_owner", name: "Owner" },
        text: "/import 上线规范 (https://demo.feishu.cn/docx/DeployDoc1)",
        mentionsBot: true,
      });
      expect(feishu.replies[0]?.text).toContain("上线规范.md");

      // Re-importing refreshes content without duplicating rows.
      version = 2;
      await bot.handle({
        kind: "message",
        chatType: "private",
        chatId: "oc_dm",
        messageId: "m_imp2",
        topicId: "m_imp2",
        sender: { openId: "ou_owner", name: "Owner" },
        text: "/import https://demo.feishu.cn/docx/DeployDoc1",
        mentionsBot: true,
      });
      const ownerDocs = storage.db
        .prepare("SELECT kind, name, content FROM documents WHERE kind = 'owner'")
        .all() as Array<{ kind: string; name: string; content: string }>;
      expect(ownerDocs).toHaveLength(1);
      expect(ownerDocs[0]?.content).toContain("上线规范 v2");

      // Non-Owner /import stores as supplementary and sends promotion card to Owner.
      await bot.handle({
        kind: "message",
        chatType: "private",
        chatId: "oc_alice",
        messageId: "m_imp3",
        topicId: "m_imp3",
        sender: { openId: "ou_alice", name: "Alice" },
        text: "/import https://demo.feishu.cn/docx/DeployDoc1",
        mentionsBot: true,
      });
      expect(feishu.cards).toHaveLength(1);
      expect(feishu.cards[0]?.title).toBe("Promote Supplementary Document?");
      const suppDocs = storage.db
        .prepare("SELECT kind, card_id FROM documents WHERE kind = 'supplementary'")
        .all() as Array<{ kind: string; card_id: string | null }>;
      expect(suppDocs).toHaveLength(1);
      expect(suppDocs[0]?.card_id).toBe("card_1");
      await bot.processIndexJobsNow();
    } finally {
      storage.close();
    }
  });

  it("handles /clear command and rebuildConversationSummary", async () => {
    const { bot, feishu, storage } = createHarness([
      { text: "Hello there!" },
      { text: "User greeted the assistant." },
    ]);
    try {
      await bot.handle({
        kind: "message",
        chatType: "private",
        chatId: "oc_dm",
        messageId: "m1",
        topicId: "topic_clear",
        sender: { openId: "ou_owner", name: "Owner" },
        text: "Hi bot",
        mentionsBot: true,
      });

      const rebuilt = await bot.rebuildConversationSummary("topic_clear");
      expect(rebuilt.summary).toBe("User greeted the assistant.");
      expect(rebuilt.summaryUntilMessageId).not.toBeNull();

      await bot.handle({
        kind: "message",
        chatType: "private",
        chatId: "oc_dm",
        messageId: "m2",
        topicId: "topic_clear",
        sender: { openId: "ou_owner", name: "Owner" },
        text: "/clear",
        mentionsBot: true,
      });
      expect(feishu.replies.at(-1)?.text).toContain("已清空");

      const msgCount = (
        storage.db
          .prepare("SELECT COUNT(*) AS c FROM conversation_messages WHERE topic_id = ?")
          .get("topic_clear") as { c: number }
      ).c;
      const conv = storage.db
        .prepare("SELECT summary, summary_until_message_id FROM conversations WHERE topic_id = ?")
        .get("topic_clear") as { summary: string | null; summary_until_message_id: number | null };
      expect(msgCount).toBe(0);
      expect(conv.summary).toBeNull();
      expect(conv.summary_until_message_id).toBeNull();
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
        async rebuildConversationSummary() {
          return { summary: "Rebuilt summary", summaryUntilMessageId: 10 };
        },
        async importFeishuDocument(url) {
          return {
            documentId: 7,
            name: "架构文档.md",
            title: "架构文档",
            url,
            kind: "owner",
          };
        },
        async debugSearch(query) {
          return {
            query,
            ftsQuery: `"${query}"`,
            embedAvailable: true,
            rerankerConfigured: false,
            rerankerUsed: false,
            latencyMs: 3,
            vectorHits: [],
            ftsHits: [],
            rrfCandidates: [],
            rerankedHits: [],
            finalHits: [],
          };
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

    const reindexRes = await fetch(`${base}/internal/documents/reindex`, {
      method: "POST",
      headers,
    });
    expect(reindexRes.status).toBe(202);

    const debugRes = await (
      await fetch(`${base}/internal/knowledge/search-debug`, {
        method: "POST",
        headers,
        body: JSON.stringify({ query: "hello" }),
      })
    ).json();
    expect(debugRes).toMatchObject({ ok: true, query: "hello" });

    const importRes = await fetch(`${base}/internal/documents/import-feishu`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: "https://demo.feishu.cn/docx/Arch1" }),
    });
    expect(importRes.status).toBe(201);
    expect(await importRes.json()).toMatchObject({ ok: true, documentId: 7, name: "架构文档.md" });

    const rebuildRes = await fetch(`${base}/internal/conversations/t_1/rebuild-summary`, {
      method: "POST",
      headers,
    });
    expect(rebuildRes.status).toBe(200);
    expect(await rebuildRes.json()).toMatchObject({
      ok: true,
      summary: "Rebuilt summary",
      summaryUntilMessageId: 10,
    });
  });
});
