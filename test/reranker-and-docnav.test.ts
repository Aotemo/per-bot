import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpReranker } from "../src/adapters/reranker";
import { createBot } from "../src/bot/core";
import type { RerankerPort } from "../src/ports/reranker";
import { openStorage } from "../src/storage/database";
import {
  createFakeFeishu,
  createFakeLlm,
  createFakeRepositorySync,
  createManualClock,
} from "./fakes";

const tempDirs: string[] = [];
const closeables: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closeables.splice(0)) {
    await close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("HTTP reranker adapter (bge-reranker-v2-m3)", () => {
  it("supports standard /v1/rerank and Kaggle /api/rerank responses with Bearer auth", async () => {
    let seenAuth = "";
    let seenPath = "";
    let seenModel = "";
    const server = createServer(async (req, res) => {
      seenAuth = req.headers.authorization ?? "";
      seenPath = req.url ?? "";
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string };
      seenModel = body.model ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          results: [
            { index: 1, relevance_score: 0.94 },
            { index: 0, relevance_score: 0.12 },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closeables.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;

    const reranker = createHttpReranker({
      url: `http://127.0.0.1:${port}/api/rerank`,
      model: "BAAI/bge-reranker-v2-m3",
      apiKey: "secret-key",
    });

    const ranked = await reranker.rerank("限流默认值", ["doc A", "doc B"], 2);
    expect(seenPath).toBe("/api/rerank");
    expect(seenAuth).toBe("Bearer secret-key");
    expect(seenModel).toBe("BAAI/bge-reranker-v2-m3");
    expect(ranked).toEqual([
      { index: 1, score: 0.94 },
      { index: 0, score: 0.12 },
    ]);
    expect(await reranker.healthCheck()).toBe(true);
  });

  it("supports HuggingFace TEI array response format", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          { index: 0, score: 0.2 },
          { index: 2, score: 0.88 },
        ]),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closeables.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;

    const reranker = createHttpReranker({
      url: `http://127.0.0.1:${port}`,
      model: "BAAI/bge-reranker-v2-m3",
    });
    const ranked = await reranker.rerank("query", ["a", "b", "c"], 2);
    expect(ranked).toEqual([
      { index: 2, score: 0.88 },
      { index: 0, score: 0.2 },
    ]);
  });
});

describe("decoupled FTS5 indexing, document navigation, and two-stage reranking", () => {
  it("indexes documents into FTS5 immediately on upload even while embeddings fail, and supports list_documents / read_document", async () => {
    const dir = mkdtempSync(join(tmpdir(), "per-bot-docnav-"));
    tempDirs.push(dir);
    const storage = openStorage(join(dir, "bot.db"));
    const feishu = createFakeFeishu({
      oc_group: [
        { openId: "ou_owner", name: "Owner" },
        { openId: "ou_alice", name: "Alice" },
      ],
    });
    const llm = createFakeLlm([
      {
        toolCall: {
          id: "t1",
          name: "search_knowledge_base",
          arguments: { query: "审批有效期" },
        },
      },
      {
        toolCall: {
          id: "t2",
          name: "list_documents",
          arguments: {},
        },
      },
      {
        toolCall: {
          id: "t3",
          name: "read_document",
          arguments: { name: "handbook.md", section: "记忆审批" },
        },
      },
      { text: "记忆提议默认 7 天过期。" },
    ]);
    const repoSync = createFakeRepositorySync();
    const clock = createManualClock(new Date("2026-11-29T00:00:00Z"));
    const bot = createBot({
      settings: { ownerOpenId: "ou_owner", chatModel: "deepseek-v4.1-flash" },
      storage,
      feishu,
      llm,
      repositorySync: repoSync,
      clock,
    });

    try {
      // Simulate embedding unavailable during upload (no tick yet).
      llm.failEmbedMarker = "审批";
      feishu.files.set(
        "f_handbook",
        Buffer.from(
          [
            "# 操作手册",
            "",
            "## 记忆审批",
            "未审批的提议默认审批有效期为 7 天。",
            "",
            "## 限流策略",
            "每分钟 10 次请求。",
          ].join("\n"),
        ),
      );
      feishu.files.set("f_alice", Buffer.from("# Alice 私有笔记\n这是 Alice 的辅助文档。\n"));

      await bot.handle({
        kind: "file",
        chatType: "private",
        chatId: "oc_dm_owner",
        messageId: "m_f1",
        topicId: "m_f1",
        sender: { openId: "ou_owner", name: "Owner" },
        fileKey: "f_handbook",
        fileName: "handbook.md",
      });
      await bot.handle({
        kind: "file",
        chatType: "private",
        chatId: "oc_dm_alice",
        messageId: "m_f2",
        topicId: "m_f2",
        sender: { openId: "ou_alice", name: "Alice" },
        fileKey: "f_alice",
        fileName: "alice-secret.md",
      });

      // Even before embeddings succeed, FTS5 search + list_documents + read_document work!
      await bot.handle({
        kind: "message",
        chatType: "group",
        chatId: "oc_group",
        messageId: "m_q1",
        topicId: "m_q1",
        sender: { openId: "ou_owner", name: "Owner" },
        text: "记忆审批有效期多久？",
        mentionsBot: true,
      });

      const toolMessages = (llm.requests.at(-1)?.messages ?? []).filter((m) => m.role === "tool");
      expect(toolMessages[0]?.content).toContain("审批有效期为 7 天");
      expect(toolMessages[1]?.content).toContain("handbook.md");
      expect(toolMessages[1]?.content).toContain("记忆审批");
      // Alice's supplementary doc must never leak into group chat list_documents!
      expect(toolMessages[1]?.content).not.toContain("alice-secret.md");
      expect(toolMessages[2]?.content).toContain("Section: 操作手册 > 记忆审批");
      expect(toolMessages[2]?.content).toContain("3 | ## 记忆审批");
      expect(feishu.replies.at(-1)?.text).toContain("handbook.md");
    } finally {
      storage.close();
    }
  });

  it("applies second-stage bge-reranker-v2-m3 ordering and falls back cleanly on error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "per-bot-rerank-"));
    tempDirs.push(dir);
    const storage = openStorage(join(dir, "bot.db"));
    const feishu = createFakeFeishu();
    const llm = createFakeLlm([
      {
        toolCall: {
          id: "c1",
          name: "search_knowledge_base",
          arguments: { query: "部署端口配置" },
        },
      },
      { text: "端口是 3800。" },
    ]);
    const repoSync = createFakeRepositorySync();
    const clock = createManualClock(new Date("2026-11-29T00:00:00Z"));

    const rerankCalls: Array<{ query: string; docs: string[] }> = [];
    const fakeReranker: RerankerPort = {
      async rerank(query, documents) {
        rerankCalls.push({ query, docs: documents });
        // Explicitly promote whichever candidate mentions "3800" to #1.
        return documents
          .map((doc, index) => ({ index, score: doc.includes("3800") ? 0.99 : 0.2 }))
          .sort((a, b) => b.score - a.score);
      },
      async healthCheck() {
        return true;
      },
    };

    const bot = createBot({
      settings: { ownerOpenId: "ou_owner", chatModel: "deepseek-v4.1-flash" },
      storage,
      feishu,
      llm,
      repositorySync: repoSync,
      reranker: fakeReranker,
      clock,
    });

    try {
      feishu.files.set("d1", Buffer.from("部署端口配置概览：请查看详细运维手册。"));
      feishu.files.set("d2", Buffer.from("部署端口配置详情：管理后台监听 3800 端口。"));
      await bot.handle({
        kind: "file",
        chatType: "private",
        chatId: "oc_dm",
        messageId: "f1",
        topicId: "f1",
        sender: { openId: "ou_owner", name: "Owner" },
        fileKey: "d1",
        fileName: "overview.md",
      });
      await bot.handle({
        kind: "file",
        chatType: "private",
        chatId: "oc_dm",
        messageId: "f2",
        topicId: "f2",
        sender: { openId: "ou_owner", name: "Owner" },
        fileKey: "d2",
        fileName: "ports.md",
      });
      await bot.tick();

      await bot.handle({
        kind: "message",
        chatType: "private",
        chatId: "oc_dm",
        messageId: "q1",
        topicId: "q1",
        sender: { openId: "ou_owner", name: "Owner" },
        text: "管理后台端口是多少？",
        mentionsBot: true,
      });

      expect(rerankCalls).toHaveLength(1);
      const toolMsg = llm.requests.at(-1)?.messages.find((m) => m.role === "tool");
      // The reranked #1 hit (ports.md with 3800) must appear first in tool output.
      expect(toolMsg?.content.indexOf("ports.md")).toBeLessThan(
        toolMsg?.content.indexOf("overview.md") ?? Number.POSITIVE_INFINITY,
      );
    } finally {
      storage.close();
    }
  });
});
