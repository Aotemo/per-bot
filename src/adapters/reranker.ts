import type { RerankerPort, RerankResult } from "../ports/reranker";

export type HttpRerankerOptions = {
  /** Reranker endpoint URL (e.g. https://api.siliconflow.cn/v1/rerank, http://127.0.0.1:8080/rerank, or Kaggle proxy URL/api/rerank). */
  url: string;
  /** Model name passed to OpenAI/Cohere-compatible rerank APIs (default: BAAI/bge-reranker-v2-m3). */
  model: string;
  /** Optional Bearer token for authenticated rerank endpoints. */
  apiKey?: string;
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const HEALTH_CHECK_TIMEOUT_MS = 5_000;

function resolveRerankEndpoint(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  const parsed = new URL(trimmed);
  if (parsed.pathname === "" || parsed.pathname === "/") {
    return `${trimmed}/v1/rerank`;
  }
  return trimmed;
}

type StandardRerankResponse = {
  results?: Array<{
    index?: number;
    relevance_score?: number;
    score?: number;
  }>;
};

type TeiRerankItem = {
  index?: number;
  score?: number;
  relevance_score?: number;
};

function parseRerankResponse(payload: unknown, documentCount: number): RerankResult[] {
  let rawItems: TeiRerankItem[] = [];
  if (Array.isArray(payload)) {
    rawItems = payload as TeiRerankItem[];
  } else if (
    typeof payload === "object" &&
    payload !== null &&
    Array.isArray((payload as StandardRerankResponse).results)
  ) {
    rawItems = (payload as StandardRerankResponse).results ?? [];
  }

  const parsed: RerankResult[] = [];
  for (const item of rawItems) {
    if (
      typeof item.index !== "number" ||
      !Number.isInteger(item.index) ||
      item.index < 0 ||
      item.index >= documentCount
    ) {
      continue;
    }
    const score =
      typeof item.relevance_score === "number"
        ? item.relevance_score
        : typeof item.score === "number"
          ? item.score
          : null;
    if (score === null || !Number.isFinite(score)) {
      continue;
    }
    parsed.push({ index: item.index, score });
  }

  return parsed.sort((a, b) => b.score - a.score);
}

/**
 * HTTP adapter compatible with Cohere/SiliconFlow/Jina/vLLM/Xinference (`/v1/rerank`),
 * HuggingFace TEI (`/rerank`), and our Kaggle proxy (`/api/rerank`) running BAAI/bge-reranker-v2-m3.
 */
export function createHttpReranker(options: HttpRerankerOptions): RerankerPort {
  const endpoint = resolveRerankEndpoint(options.url);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const authHeaders: Record<string, string> = options.apiKey
    ? { authorization: `Bearer ${options.apiKey}` }
    : {};

  async function callRerank(
    query: string,
    documents: string[],
    topN: number,
    timeout: number,
  ): Promise<RerankResult[]> {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...authHeaders,
      },
      body: JSON.stringify({
        model: options.model,
        query,
        documents,
        texts: documents,
        top_n: topN,
        return_documents: false,
      }),
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      throw new Error(`Reranker failed with HTTP ${response.status}: ${await response.text()}`);
    }
    const payload = (await response.json()) as unknown;
    return parseRerankResponse(payload, documents.length);
  }

  return {
    async rerank(query: string, documents: string[], topN?: number): Promise<RerankResult[]> {
      if (documents.length === 0) {
        return [];
      }
      const limit = Math.min(Math.max(topN ?? documents.length, 1), documents.length);
      const ranked = await callRerank(query, documents, limit, timeoutMs);
      return ranked.slice(0, limit);
    },

    async healthCheck(): Promise<boolean> {
      try {
        const res = await callRerank("health check", ["health check"], 1, HEALTH_CHECK_TIMEOUT_MS);
        return res.length > 0;
      } catch {
        return false;
      }
    },
  };
}
