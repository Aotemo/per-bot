import "dotenv/config";
import Database from "better-sqlite3";
import { load as loadSqliteVec } from "sqlite-vec";
import { createOllamaLlm } from "../src/adapters/ollama";
import { createHttpReranker } from "../src/adapters/reranker";
import { loadConfig } from "../src/config";
import {
  buildFtsQuery,
  chunkDocument,
  formatEmbeddingText,
  normalizeForFts,
} from "../src/knowledge/chunker";
import { chunkText, serializeEmbedding } from "../src/knowledge/documents";
import type { RerankerPort } from "../src/ports/reranker";

const FTS_RRF_WEIGHT = 0.35;

type EvalCase = {
  id: string;
  category: "zh-long" | "cross-lingual" | "exact-term" | "hard-paraphrase";
  query: string;
  expectedDoc: string;
  expectedLines: [number, number];
};

const ALL_EVAL_CASES: EvalCase[] = [
  // Chinese long-document queries (迁移skill.md)
  {
    id: "Q01",
    category: "zh-long",
    query: "长尾页面迁移为什么不能只写一段 Prompt 而要做成 Skill？",
    expectedDoc: "迁移skill.md",
    expectedLines: [22, 35],
  },
  {
    id: "Q02",
    category: "zh-long",
    query: "AI 和确定性脚本在页面迁移中是如何分工的？",
    expectedDoc: "迁移skill.md",
    expectedLines: [36, 49],
  },
  {
    id: "Q03",
    category: "zh-long",
    query: "Guardian 五级配置分析难在哪里，怎么决定修改哪一层？",
    expectedDoc: "迁移skill.md",
    expectedLines: [50, 68],
  },
  {
    id: "Q04",
    category: "zh-long",
    query: "为什么全仓库搜索 task 名还不够？",
    expectedDoc: "迁移skill.md",
    expectedLines: [69, 80],
  },
  {
    id: "Q05",
    category: "zh-long",
    query: "页面迁移 Payload 对比怎么避免误报和漏报？",
    expectedDoc: "迁移skill.md",
    expectedLines: [111, 127],
  },
  {
    id: "Q06",
    category: "zh-long",
    query: "自动点击提交验收时如何避免把测试数据写入真实业务？",
    expectedDoc: "迁移skill.md",
    expectedLines: [154, 165],
  },
  {
    id: "Q07",
    category: "zh-long",
    query: "独立 Agent 做代码审查真的能提高可靠性吗？",
    expectedDoc: "迁移skill.md",
    expectedLines: [142, 153],
  },
  {
    id: "Q08",
    category: "zh-long",
    query: "已有迁移知识怎么检索，如何避免参考错历史实现？",
    expectedDoc: "迁移skill.md",
    expectedLines: [81, 95],
  },

  // Hard paraphrase / zero-lexical-overlap / buried-detail queries
  {
    id: "Q09",
    category: "hard-paraphrase",
    query: "登录失效或者只测了一半数据时，批量流程为什么不能直接当成迁移成功跳过？",
    expectedDoc: "迁移skill.md",
    expectedLines: [96, 108],
  },
  {
    id: "Q10",
    category: "hard-paraphrase",
    query: "界面上按钮明明置灰点了没反应，怎么确认底层不会通过其他链路误提交？",
    expectedDoc: "迁移skill.md",
    expectedLines: [128, 139],
  },
  {
    id: "Q11",
    category: "hard-paraphrase",
    query: "为什么只统计写代码变快了会夸大 AI 迁移工具的实际效率收益？",
    expectedDoc: "迁移skill.md",
    expectedLines: [166, 174],
  },
  {
    id: "Q12",
    category: "hard-paraphrase",
    query: "剩余流量只占两成但页面数量却占八成，这种长尾瓶颈是怎么形成的？",
    expectedDoc: "迁移skill.md",
    expectedLines: [1, 20],
  },
  {
    id: "Q13",
    category: "hard-paraphrase",
    query: "为什么不把记忆分成公开和私密两个等级来管理？",
    expectedDoc: "Aotemo/per-bot/docs/adr/0001-public-memory-with-owner-approval.md",
    expectedLines: [5, 9],
  },
  {
    id: "Q14",
    category: "hard-paraphrase",
    query: "为什么不把用户发来的消息先排队等着模型恢复后再回复？",
    expectedDoc: "Aotemo/per-bot/docs/adr/0002-ollama-on-colab-without-fallback.md",
    expectedLines: [5, 11],
  },
  {
    id: "Q15",
    category: "hard-paraphrase",
    query: "某个模型就算量化成 2-bit 也需要 45GB 内存和 60 多 GB 下载量，是哪个方案？",
    expectedDoc: "Aotemo/per-bot/docs/adr/0002-ollama-on-colab-without-fallback.md",
    expectedLines: [8, 12],
  },
  {
    id: "Q16",
    category: "hard-paraphrase",
    query: "给机器人起术语时，不能把 Owner 叫成 Admin 或 master，这个规范写在哪里？",
    expectedDoc: "Aotemo/per-bot/GLOSSARY.md",
    expectedLines: [14, 26],
  },
  {
    id: "Q17",
    category: "hard-paraphrase",
    query: "这个仓库是否把外部提的 Pull Request 当作需求分流入口？",
    expectedDoc: "Aotemo/per-bot/docs/agents/issue-tracker.md",
    expectedLines: [21, 32],
  },
  {
    id: "Q18",
    category: "hard-paraphrase",
    query: "怎么判断一个任务是不是还被别的未关闭 Issue 卡住、能不能开工？",
    expectedDoc: "Aotemo/per-bot/docs/agents/issue-tracker.md",
    expectedLines: [11, 14],
  },

  // Cross-lingual queries (Chinese -> English docs)
  {
    id: "Q19",
    category: "cross-lingual",
    query: "为什么所有记忆都设计成公开的并且必须由 Owner 审批？未审批多久过期？",
    expectedDoc: "Aotemo/per-bot/docs/adr/0001-public-memory-with-owner-approval.md",
    expectedLines: [1, 14],
  },
  {
    id: "Q20",
    category: "cross-lingual",
    query: "为什么放弃了云端 DeepSeek 回退模型以及 qwen3:14b？",
    expectedDoc: "Aotemo/per-bot/docs/adr/0002-ollama-on-colab-without-fallback.md",
    expectedLines: [1, 18],
  },
  {
    id: "Q21",
    category: "cross-lingual",
    query: "为什么知识库检索设计成模型主动调用的工具，而不是每轮对话自动检索？",
    expectedDoc: "Aotemo/per-bot/docs/adr/0003-retrieval-as-a-tool.md",
    expectedLines: [1, 9],
  },
  {
    id: "Q22",
    category: "cross-lingual",
    query: "Supplementary Document 和 Promotion 在术语表里分别是什么意思？",
    expectedDoc: "Aotemo/per-bot/GLOSSARY.md",
    expectedLines: [35, 48],
  },
  {
    id: "Q23",
    category: "cross-lingual",
    query: "探索代码库之前如果 GLOSSARY.md 或 docs/adr 不存在应该怎么处理？",
    expectedDoc: "Aotemo/per-bot/docs/agents/domain.md",
    expectedLines: [5, 15],
  },
  {
    id: "Q24",
    category: "cross-lingual",
    query: "当代码实现和 ADR 决定发生冲突时 agent 应该怎么做？",
    expectedDoc: "Aotemo/per-bot/docs/agents/domain.md",
    expectedLines: [45, 52],
  },

  // Exact terminology / command / identifier queries (with near-duplicate distractors!)
  {
    id: "Q25",
    category: "exact-term",
    query: "gh issue create --blocked-by 原生依赖和 database id 怎么查？",
    expectedDoc: "Aotemo/per-bot/docs/agents/issue-tracker.md",
    expectedLines: [10, 16],
  },
  {
    id: "Q26",
    category: "exact-term",
    query: "ready-for-agent 和 needs-info 标签分别代表什么含义？",
    expectedDoc: "Aotemo/per-bot/docs/agents/triage-labels.md",
    expectedLines: [5, 13],
  },
  {
    id: "Q27",
    category: "exact-term",
    query: "wayfinder:map 的 Frontier query 和 Claim 怎么操作？",
    expectedDoc: "Aotemo/per-bot/docs/agents/issue-tracker.md",
    expectedLines: [41, 51],
  },
  {
    id: "Q28",
    category: "exact-term",
    query: "escalate_to_owner 为什么不用相似度阈值触发？",
    expectedDoc: "Aotemo/per-bot/docs/adr/0003-retrieval-as-a-tool.md",
    expectedLines: [1, 9],
  },
  {
    id: "Q29",
    category: "exact-term",
    query: "Allowed Group 和 Conversation 在 GLOSSARY 里的正式定义是什么？",
    expectedDoc: "Aotemo/per-bot/GLOSSARY.md",
    expectedLines: [23, 54],
  },
  {
    id: "Q30",
    category: "exact-term",
    query: "reviewing、reviewed、terminated 状态矩阵怎么建？",
    expectedDoc: "迁移skill.md",
    expectedLines: [128, 140],
  },
];

type StoredDoc = {
  id: number;
  name: string;
  file_path: string | null;
  content: string;
};

type Candidate = {
  chunkId: number;
  docName: string;
  sectionPath: string | null;
  content: string;
  startLine: number;
  endLine: number;
  score: number;
};

function isRelevant(hit: Candidate, c: EvalCase): boolean {
  if (hit.docName !== c.expectedDoc) return false;
  const [expStart, expEnd] = c.expectedLines;
  return hit.startLine <= expEnd && hit.endLine >= expStart;
}

function createEvalDb(): Database.Database {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  db.exec(`
    CREATE TABLE chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_name TEXT NOT NULL,
      section_path TEXT,
      content TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      embedding BLOB NOT NULL
    );
    CREATE VIRTUAL TABLE chunks_fts USING fts5(
      search_text,
      chunk_id UNINDEXED,
      tokenize = 'unicode61'
    );
  `);
  return db;
}

async function embedAll(
  embedFn: (texts: string[]) => Promise<number[][]>,
  texts: string[],
): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += 16) {
    out.push(...(await embedFn(texts.slice(i, i + 16))));
  }
  return out;
}

type IndexBundle = {
  db: Database.Database;
  embed: (texts: string[]) => Promise<number[][]>;
  qVec: Database.Statement<
    [Buffer],
    {
      id: number;
      doc_name: string;
      section_path: string | null;
      content: string;
      start_line: number;
      end_line: number;
      distance: number;
    }
  >;
  qFts: Database.Statement<
    [string],
    {
      id: number;
      doc_name: string;
      section_path: string | null;
      content: string;
      start_line: number;
      end_line: number;
      bm25_rank: number;
    }
  >;
  chunkCount: number;
};

async function buildBundle(
  docs: StoredDoc[],
  mode: "legacy" | "structured",
  embedFn: (texts: string[]) => Promise<number[][]>,
): Promise<IndexBundle> {
  const db = createEvalDb();
  const items: Array<{
    docName: string;
    sectionPath: string | null;
    content: string;
    embedText: string;
    startLine: number;
    endLine: number;
  }> = [];

  for (const doc of docs) {
    if (mode === "legacy") {
      for (const c of chunkText(doc.content, 40, 5)) {
        items.push({
          docName: doc.name,
          sectionPath: null,
          content: c.content,
          embedText: c.content,
          startLine: c.startLine,
          endLine: c.endLine,
        });
      }
    } else {
      for (const c of chunkDocument({
        content: doc.content,
        fileName: doc.file_path ?? doc.name,
        docLabel: doc.name,
      })) {
        items.push({
          docName: doc.name,
          sectionPath: c.sectionPath,
          content: c.content,
          embedText: c.embeddingText,
          startLine: c.startLine,
          endLine: c.endLine,
        });
      }
    }
  }

  const vecs = await embedAll(
    embedFn,
    items.map((i) => i.embedText),
  );
  const ins = db.prepare(
    "INSERT INTO chunks (doc_name, section_path, content, start_line, end_line, embedding) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const insFts = db.prepare("INSERT INTO chunks_fts (search_text, chunk_id) VALUES (?, ?)");
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const vec = vecs[i];
    if (item && vec) {
      const res = ins.run(
        item.docName,
        item.sectionPath,
        item.content,
        item.startLine,
        item.endLine,
        serializeEmbedding(vec),
      );
      if (mode === "structured") {
        insFts.run(normalizeForFts(item.embedText), Number(res.lastInsertRowid));
      }
    }
  }

  return {
    db,
    embed: embedFn,
    chunkCount: items.length,
    qVec: db.prepare(
      "SELECT id, doc_name, section_path, content, start_line, end_line, vec_distance_cosine(embedding, ?) AS distance FROM chunks ORDER BY distance ASC LIMIT 20",
    ),
    qFts: db.prepare(
      `SELECT c.id, c.doc_name, c.section_path, c.content, c.start_line, c.end_line, bm25(chunks_fts) AS bm25_rank
       FROM chunks_fts f
       JOIN chunks c ON c.id = f.chunk_id
       WHERE chunks_fts MATCH ?
       ORDER BY bm25_rank ASC
       LIMIT 20`,
    ),
  };
}

function fuseRrf(vecHits: Candidate[], bundle: IndexBundle, query: string): Candidate[] {
  const ftsQuery = buildFtsQuery(query);
  const ftsRows = ftsQuery ? bundle.qFts.all(ftsQuery) : [];
  const byId = new Map<number, Candidate>();
  vecHits.forEach((hit, idx) => {
    byId.set(hit.chunkId, { ...hit, score: 1.0 / (60 + idx + 1) });
  });
  ftsRows.forEach((r, idx) => {
    const add = FTS_RRF_WEIGHT / (60 + idx + 1);
    const existing = byId.get(r.id);
    if (existing) {
      existing.score += add;
    } else {
      byId.set(r.id, {
        chunkId: r.id,
        docName: r.doc_name,
        sectionPath: r.section_path,
        content: r.content,
        startLine: r.start_line,
        endLine: r.end_line,
        score: add,
      });
    }
  });
  return [...byId.values()].sort((a, b) => b.score - a.score).slice(0, 20);
}

async function rerankHits(
  reranker: RerankerPort,
  query: string,
  candidates: Candidate[],
): Promise<Candidate[]> {
  if (candidates.length <= 1) return candidates;
  const ranked = await reranker.rerank(
    query,
    candidates.map((hit) => formatEmbeddingText(hit.docName, hit.sectionPath, hit.content)),
    12,
  );
  return ranked
    .map((r) => {
      const hit = candidates[r.index];
      return hit ? { ...hit, score: r.score } : null;
    })
    .filter((x): x is Candidate => x !== null);
}

async function main() {
  const config = loadConfig();
  if (!config.ollama.url) {
    throw new Error("OLLAMA_URL must be configured.");
  }
  const ollamaBase = config.ollama.url;

  const sourceDb = new Database(config.databasePath, { readonly: true });
  const docs = sourceDb
    .prepare<[], StoredDoc>("SELECT id, name, file_path, content FROM documents ORDER BY id ASC")
    .all();
  sourceDb.close();

  const presentNames = new Set(docs.map((d) => d.name));
  const cases = ALL_EVAL_CASES.filter((c) => presentNames.has(c.expectedDoc));
  console.log(
    `Loaded ${docs.length} documents, running ${cases.length} passage-level queries (FTS_RRF_WEIGHT=${FTS_RRF_WEIGHT})`,
  );

  const bgeLlm = createOllamaLlm({
    baseUrl: ollamaBase,
    embeddingModel: "bge-m3",
    contextTokens: config.contextTokens,
    ...(config.ollama.apiKey ? { apiKey: config.ollama.apiKey } : {}),
  });

  // Check if qwen3-embedding:0.6b is available in Ollama.
  const qwenEmbLlm = createOllamaLlm({
    baseUrl: ollamaBase,
    embeddingModel: "qwen3-embedding:0.6b",
    contextTokens: config.contextTokens,
    ...(config.ollama.apiKey ? { apiKey: config.ollama.apiKey } : {}),
  });
  let hasQwenEmbed = false;
  try {
    const probe = await qwenEmbLlm.embed(["ping"]);
    hasQwenEmbed = probe.length === 1;
  } catch {
    hasQwenEmbed = false;
  }

  const bgeRerankerUrl = process.env.BGE_RERANKER_URL ?? config.reranker.url ?? "";
  const bgeReranker = bgeRerankerUrl
    ? createHttpReranker({ url: bgeRerankerUrl, model: "BAAI/bge-reranker-v2-m3" })
    : undefined;
  const hasBgeReranker = bgeReranker ? await bgeReranker.healthCheck() : false;

  const qwenRerankerUrl = process.env.QWEN3_RERANKER_URL ?? "http://127.0.0.1:8089/v1/rerank";
  const qwenReranker = createHttpReranker({
    url: qwenRerankerUrl,
    model: "Qwen/Qwen3-Reranker-0.6B",
  });
  const hasQwenReranker = await qwenReranker.healthCheck();

  console.log(
    `Models -> bge-m3: OK | qwen3-embedding:0.6b: ${hasQwenEmbed ? "OK" : "OFF"} | bge-reranker-v2-m3: ${hasBgeReranker ? "OK" : "OFF"} | Qwen3-Reranker-0.6B: ${hasQwenReranker ? "OK" : "OFF"}`,
  );

  const bgeLegacy = await buildBundle(docs, "legacy", (t) => bgeLlm.embed(t));
  const bgeStruct = await buildBundle(docs, "structured", (t) => bgeLlm.embed(t));
  const qwenStruct = hasQwenEmbed
    ? await buildBundle(docs, "structured", (t) => qwenEmbLlm.embed(t))
    : null;

  console.log(
    `Chunks -> Legacy(40L): ${bgeLegacy.chunkCount} | Structured: ${bgeStruct.chunkCount}\n`,
  );

  const pipelineIds: string[] = ["1_BGE_Legacy", "2_BGE_StructVec", "3_BGE_HybridRRF"];
  if (hasBgeReranker) pipelineIds.push("4_BGE_Hybrid+BGERerank");
  if (hasQwenReranker) pipelineIds.push("5_BGE_Hybrid+Qwen3Rerank");
  if (qwenStruct) {
    pipelineIds.push("6_Qwen3_StructVec", "7_Qwen3_HybridRRF");
    if (hasBgeReranker) pipelineIds.push("8_Qwen3_Hybrid+BGERerank");
    if (hasQwenReranker) pipelineIds.push("9_Qwen3_Hybrid+Qwen3Rerank");
  }

  type Stat = {
    hit1: number;
    hit3: number;
    hit5: number;
    mrr5: number;
    p3Sum: number;
    latencyMs: number;
  };
  const stats = new Map<string, Stat>();
  for (const id of pipelineIds) {
    stats.set(id, { hit1: 0, hit3: 0, hit5: 0, mrr5: 0, p3Sum: 0, latencyMs: 0 });
  }

  const diffs: Array<{
    id: string;
    cat: string;
    query: string;
    ranks: Record<string, number | null>;
  }> = [];

  for (const c of cases) {
    const tBge0 = performance.now();
    const [bgeVec] = await bgeLlm.embed([c.query]);
    const bgeEmbedMs = performance.now() - tBge0;
    if (!bgeVec) continue;
    const bgeBuf = serializeEmbedding(bgeVec);

    const t1 = performance.now();
    const bgeLegHits: Candidate[] = bgeLegacy.qVec.all(bgeBuf).map((r) => ({
      chunkId: r.id,
      docName: r.doc_name,
      sectionPath: r.section_path,
      content: r.content,
      startLine: r.start_line,
      endLine: r.end_line,
      score: 1 - r.distance,
    }));
    const lat1 = bgeEmbedMs + (performance.now() - t1);

    const t2 = performance.now();
    const bgeStructHits: Candidate[] = bgeStruct.qVec.all(bgeBuf).map((r) => ({
      chunkId: r.id,
      docName: r.doc_name,
      sectionPath: r.section_path,
      content: r.content,
      startLine: r.start_line,
      endLine: r.end_line,
      score: 1 - r.distance,
    }));
    const lat2 = bgeEmbedMs + (performance.now() - t2);

    const t3 = performance.now();
    const bgeRrfHits = fuseRrf(bgeStructHits, bgeStruct, c.query);
    const lat3 = lat2 + (performance.now() - t3);

    const runResults = new Map<string, { hits: Candidate[]; lat: number }>([
      ["1_BGE_Legacy", { hits: bgeLegHits, lat: lat1 }],
      ["2_BGE_StructVec", { hits: bgeStructHits, lat: lat2 }],
      ["3_BGE_HybridRRF", { hits: bgeRrfHits, lat: lat3 }],
    ]);

    if (bgeReranker && hasBgeReranker) {
      const t4 = performance.now();
      const hits = await rerankHits(bgeReranker, c.query, bgeRrfHits);
      runResults.set("4_BGE_Hybrid+BGERerank", { hits, lat: lat3 + (performance.now() - t4) });
    }
    if (hasQwenReranker) {
      const t5 = performance.now();
      const hits = await rerankHits(qwenReranker, c.query, bgeRrfHits);
      runResults.set("5_BGE_Hybrid+Qwen3Rerank", { hits, lat: lat3 + (performance.now() - t5) });
    }

    if (qwenStruct) {
      const tQ0 = performance.now();
      const [qVec] = await qwenEmbLlm.embed([c.query]);
      const qEmbedMs = performance.now() - tQ0;
      if (qVec) {
        const qBuf = serializeEmbedding(qVec);
        const t6 = performance.now();
        const qStructHits: Candidate[] = qwenStruct.qVec.all(qBuf).map((r) => ({
          chunkId: r.id,
          docName: r.doc_name,
          sectionPath: r.section_path,
          content: r.content,
          startLine: r.start_line,
          endLine: r.end_line,
          score: 1 - r.distance,
        }));
        const lat6 = qEmbedMs + (performance.now() - t6);

        const t7 = performance.now();
        const qRrfHits = fuseRrf(qStructHits, qwenStruct, c.query);
        const lat7 = lat6 + (performance.now() - t7);

        runResults.set("6_Qwen3_StructVec", { hits: qStructHits, lat: lat6 });
        runResults.set("7_Qwen3_HybridRRF", { hits: qRrfHits, lat: lat7 });

        if (bgeReranker && hasBgeReranker) {
          const t8 = performance.now();
          const hits = await rerankHits(bgeReranker, c.query, qRrfHits);
          runResults.set("8_Qwen3_Hybrid+BGERerank", {
            hits,
            lat: lat7 + (performance.now() - t8),
          });
        }
        if (hasQwenReranker) {
          const t9 = performance.now();
          const hits = await rerankHits(qwenReranker, c.query, qRrfHits);
          runResults.set("9_Qwen3_Hybrid+Qwen3Rerank", {
            hits,
            lat: lat7 + (performance.now() - t9),
          });
        }
      }
    }

    const rowRanks: Record<string, number | null> = {};
    for (const id of pipelineIds) {
      const res = runResults.get(id);
      const s = stats.get(id);
      if (!res || !s) continue;
      const top5 = res.hits.slice(0, 5);
      const firstIdx = top5.findIndex((h) => isRelevant(h, c));
      const rank = firstIdx >= 0 ? firstIdx + 1 : null;
      rowRanks[id] = rank;
      s.latencyMs += res.lat;
      if (rank === 1) s.hit1 += 1;
      if (rank !== null && rank <= 3) s.hit3 += 1;
      if (rank !== null && rank <= 5) {
        s.hit5 += 1;
        s.mrr5 += 1 / rank;
      }
      const relTop3 = res.hits.slice(0, 3).filter((h) => isRelevant(h, c)).length;
      s.p3Sum += relTop3 / Math.min(3, Math.max(1, res.hits.length));
    }
    diffs.push({ id: c.id, cat: c.category, query: c.query, ranks: rowRanks });
  }

  const n = cases.length;
  const pct = (v: number) => `${((v / n) * 100).toFixed(1)}%`;

  console.log(`=== Overall Retrieval Benchmark (N=${n} passage-level queries) ===`);
  console.table(
    pipelineIds.map((id) => {
      const s = stats.get(id);
      return {
        Pipeline: id,
        "Hit@1 (P@1)": pct(s?.hit1 ?? 0),
        "Hit@3": pct(s?.hit3 ?? 0),
        "Hit@5": pct(s?.hit5 ?? 0),
        "MRR@5": ((s?.mrr5 ?? 0) / n).toFixed(3),
        "P@3": `${(((s?.p3Sum ?? 0) / n) * 100).toFixed(1)}%`,
        "Avg Latency": `${Math.round((s?.latencyMs ?? 0) / n)}ms`,
      };
    }),
  );

  console.log(
    "\n=== Queries Where Pipelines Differ (first relevant rank in Top-5; '-' = miss) ===",
  );
  for (const row of diffs) {
    const vals = pipelineIds.map((id) => row.ranks[id]);
    if (!vals.every((v) => v === vals[0])) {
      const summary = pipelineIds
        .map((id) => `${id.slice(0, 1)}:${row.ranks[id] ?? "-"}`)
        .join(" ");
      console.log(`${row.id} [${row.cat}] ${summary}  — ${row.query}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
