export type RerankResult = {
  index: number;
  score: number;
};

/**
 * Second-stage cross-encoder reranker (e.g. BAAI/bge-reranker-v2-m3).
 * Scores (query, document) pairs jointly for much higher top-K precision than bi-encoder vectors alone.
 */
export type RerankerPort = {
  rerank(query: string, documents: string[], topN?: number): Promise<RerankResult[]>;
  healthCheck(): Promise<boolean>;
};
