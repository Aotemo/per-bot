import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBot } from "../src/bot/core";
import { buildFtsQuery, chunkDocument, normalizeForFts } from "../src/knowledge/chunker";
import { isIndexableTextContent, shouldIndexRepositoryPath } from "../src/knowledge/documents";
import { openStorage } from "../src/storage/database";
import {
  createFakeFeishu,
  createFakeLlm,
  createFakeRepositorySync,
  createManualClock,
} from "./fakes";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("repository noise filtering", () => {
  it("excludes lockfiles, generated directories, and minified bundles", () => {
    expect(shouldIndexRepositoryPath("package-lock.json")).toBe(false);
    expect(shouldIndexRepositoryPath("web/package-lock.json")).toBe(false);
    expect(shouldIndexRepositoryPath("admin/go.sum")).toBe(false);
    expect(shouldIndexRepositoryPath("dist/assets/index.js")).toBe(false);
    expect(shouldIndexRepositoryPath("admin/internal/server/dist/index.html")).toBe(false);
    expect(shouldIndexRepositoryPath("node_modules/foo/index.ts")).toBe(false);
    expect(shouldIndexRepositoryPath("public/app.min.js")).toBe(false);
    expect(shouldIndexRepositoryPath("src/bot/core.ts")).toBe(true);
    expect(shouldIndexRepositoryPath("docs/adr/0001-public-memory.md")).toBe(true);
    expect(shouldIndexRepositoryPath("admin/internal/db/store.go")).toBe(true);
  });

  it("rejects binary and minified single-line content", () => {
    expect(isIndexableTextContent("hello\0world")).toBe(false);
    expect(isIndexableTextContent("x".repeat(5000))).toBe(false);
    expect(isIndexableTextContent("const x = 1;\nconst y = 2;\n")).toBe(true);
  });
});

describe("structural chunkDocument", () => {
  it("tracks Markdown heading breadcrumbs and ignores # comments inside fenced code blocks", () => {
    const md = [
      "# Guide",
      "",
      "Intro paragraph.",
      "",
      "## Setup",
      "",
      "```bash",
      "# this is a shell comment, not a markdown heading",
      "npm install",
      "```",
      "",
      "### Advanced",
      "",
      "Final details here.",
    ].join("\n");

    const chunks = chunkDocument({
      content: md,
      fileName: "GUIDE.md",
      docLabel: "Aotemo/per-bot/GUIDE.md",
      maxChars: 120,
      overlapChars: 20,
    });

    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks[0]?.sectionPath).toBe("Guide");
    expect(chunks[0]?.embeddingText).toContain("File: Aotemo/per-bot/GUIDE.md");
    expect(chunks[0]?.embeddingText).toContain("Section: Guide");

    const setupChunk = chunks.find((c) => c.content.includes("npm install"));
    expect(setupChunk?.sectionPath).toBe("Guide > Setup");
    expect(setupChunk?.content).toContain("# this is a shell comment");

    const advChunk = chunks.find((c) => c.content.includes("Final details"));
    expect(advChunk?.sectionPath).toBe("Guide > Setup > Advanced");
    expect(advChunk?.startLine).toBeGreaterThan(10);
  });

  it("splits TypeScript/Go code along top-level symbol boundaries with attached doc comments", () => {
    const tsCode = [
      'import { foo } from "./foo";',
      "",
      "/** Computes alpha value. */",
      "export function computeAlpha(x: number): number {",
      ...Array.from({ length: 18 }, (_, i) => `  const a${i} = x + ${i};`),
      "  return a0;",
      "}",
      "",
      "// Computes beta value.",
      "export function computeBeta(y: number): number {",
      ...Array.from({ length: 18 }, (_, i) => `  const b${i} = y * ${i};`),
      "  return b0;",
      "}",
    ].join("\n");

    const chunks = chunkDocument({
      content: tsCode,
      fileName: "math.ts",
      docLabel: "src/math.ts",
      maxChars: 500,
      overlapChars: 60,
    });

    const alphaChunk = chunks.find((c) => c.content.includes("computeAlpha"));
    const betaChunk = chunks.find((c) => c.content.includes("computeBeta"));
    expect(alphaChunk?.sectionPath).toContain("function computeAlpha");
    expect(alphaChunk?.content).toContain("Computes alpha value.");
    expect(betaChunk?.sectionPath).toContain("function computeBeta");
    expect(betaChunk?.content).toContain("Computes beta value.");
    expect(betaChunk?.startLine).toBeGreaterThan(alphaChunk?.endLine ?? 0);
  });

  it("respects hard character limits on oversized single-line paragraphs", () => {
    const longParagraph = Array.from(
      { length: 40 },
      (_, i) => `这是第${i + 1}段很长的中文技术说明文档内容。`,
    ).join("");
    const chunks = chunkDocument({
      content: longParagraph,
      fileName: "notes.txt",
      maxChars: 300,
      hardMaxChars: 350,
      overlapChars: 50,
    });
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.content.length).toBeLessThanOrEqual(350);
      expect(chunk.startLine).toBe(1);
      expect(chunk.endLine).toBe(1);
    }
  });
});

describe("FTS5 bilingual and code normalizer + hybrid search", () => {
  it("normalizes Chinese bigrams and camelCase/snake_case identifiers", () => {
    const normalized = normalizeForFts("如何配置 per_bot 限流 syncProposalCard");
    expect(normalized).toContain("限流");
    expect(normalized).toContain("syncproposalcard");
    expect(normalized).toContain("proposal");
    expect(normalized).toContain("per");
    expect(buildFtsQuery("syncProposalCard 限流")).toContain('"proposal"');
    expect(buildFtsQuery("syncProposalCard 限流")).toContain('"限流"');
  });

  it("falls back to FTS5 lexical search when embedding service is offline and prunes ignored repo docs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "per-bot-hybrid-"));
    tempDirs.push(dir);
    const storage = openStorage(join(dir, "bot.db"));
    const feishu = createFakeFeishu();
    const llm = createFakeLlm([
      {
        toolCall: {
          id: "c1",
          name: "search_knowledge_base",
          arguments: { query: "syncProposalCard 限流" },
        },
      },
      { text: "Found via hybrid FTS5 fallback." },
    ]);
    const repoSync = createFakeRepositorySync();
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
      repositorySync: repoSync,
      clock,
    });

    try {
      // Seed stale lockfile and code docs to verify Scheme A pruning during sync.
      storage.db
        .prepare(
          `INSERT INTO documents (kind, name, uploader_open_id, repo_name, repo_branch, file_path, content, status, created_at, updated_at)
           VALUES
             ('repository', 'Aotemo/per-bot/package-lock.json', 'ou_owner', 'Aotemo/per-bot', 'main', 'package-lock.json', '{}', 'indexed', 1, 1),
             ('repository', 'Aotemo/per-bot/src/legacy.ts', 'ou_owner', 'Aotemo/per-bot', 'main', 'src/legacy.ts', 'export const x = 1;', 'indexed', 1, 1)`,
        )
        .run();

      repoSync.branch = "main";
      repoSync.changedFiles = [
        {
          path: "docs/guide.md",
          content: "# Architecture\n\n## syncProposalCard\n\n限流与卡片同步说明。\n",
        },
      ];
      await bot.syncRepositoriesNow();

      const prunedCount = storage.db
        .prepare(
          "SELECT COUNT(*) AS c FROM documents WHERE file_path IN ('package-lock.json', 'src/legacy.ts')",
        )
        .get() as { c: number };
      expect(prunedCount.c).toBe(0);

      // Make embedding fail while chat still succeeds -> FTS5 should still find the doc chunk!
      llm.failEmbedMarker = "syncProposalCard";
      await bot.handle({
        kind: "message",
        chatType: "private",
        chatId: "oc_dm",
        messageId: "m1",
        topicId: "m1",
        sender: { openId: "ou_owner", name: "Owner" },
        text: "Where is syncProposalCard documented?",
        mentionsBot: true,
      });

      const toolMessage = llm.requests[1]?.messages.find((m) => m.role === "tool");
      expect(toolMessage?.content).toContain("syncProposalCard");
      expect(toolMessage?.content).toContain("Section: Architecture > syncProposalCard");
    } finally {
      storage.close();
    }
  });
});
