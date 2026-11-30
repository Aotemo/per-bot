# Hybrid Knowledge Base retrieval with direct grep for Repository code

Prose documents in the Knowledge Base (Owner Documents, Promoted documents, Supplementary Documents, and Repository Markdown/TXT/PDF files) use format-aware structural chunking, decoupled SQLite FTS5 + `sqlite-vec` hybrid recall (`FTS_RRF_WEIGHT = 0.35`), Agentic navigation (`list_documents` / `read_document`), and an optional second-stage cross-encoder reranker (`BAAI/bge-reranker-v2-m3`). Source code files inside cloned Repositories are no longer embedded into `document_chunks`; instead, the model searches and reads them directly on disk via `list_repo_files`, `grep_code`, and `read_repo_file`.

## Considered Options

- **Keep fixed 40-line chunking and embed Repository source code**: rejected; lockfiles (`package-lock.json`) dominated over half of all chunks, fixed line windows broke semantic boundaries and missed high-paraphrase queries, and code queries failed whenever the embedding service was offline.
- **Pure vector + FTS5 with high lexical weight (`FTS_RRF_WEIGHT = 0.8`) without reranker**: rejected as the primary ranking stage; high BM25 weight allowed Chinese keyword frequency to push cross-lingual English ADR hits out of Top-5 (`Hit@5 = 95.8%`). Lowering `FTS_RRF_WEIGHT` to `0.35` restored `Hit@5 = 100.0%` while preserving lexical recall when embeddings are offline.
- **`qwen3-embedding:0.6b` + `Qwen/Qwen3-Reranker-0.6B` instead of BGE-M3**: benchmarked head-to-head on 30 passage-level queries (see `docs/retrieval-benchmark.md`). Pure-vector `qwen3-embedding:0.6b` slightly outperformed `bge-m3` (`Hit@1 76.7%` vs `73.3%`, `MRR@5 0.858` vs `0.836`), but once paired with a reranker both reached identical `Hit@1 = 96.7%` and `Hit@3 = 100.0%` while `bge-m3 + bge-reranker-v2-m3` ran nearly 2x faster (`460ms` vs `812ms`) with lower VRAM usage.
- **`Qwen3-Embedding-4B` + `Qwen3-Reranker-4B` locally on an 8 GB GPU**: rejected for local co-residency; FP16 requires ~17–19 GB VRAM and even 4-bit quantization (~5.5–6.5 GB) leaves too little headroom alongside desktop GPU usage (~1.6 GB on RTX 4060 8 GB).

## Consequences

- `bge-m3` + `BAAI/bge-reranker-v2-m3` is the default local stack (`Hit@1 = 96.7%`, `Hit@3 = 100.0%`, `MRR@5 = 0.983`, `~460ms` average latency, ~4.5 GB total VRAM on RTX 4060).
- FTS5 chunks are written synchronously on document ingest and startup `tick`, so Knowledge Base search and `list_documents` / `read_document` work immediately even when Ollama is offline; vector embeddings backfill asynchronously.
- Repository source code queries have zero embedding cost, work offline, and produce exact GitHub `#Lstart-Lend` citations.
- Switching to `qwen3-embedding` or `Qwen3-Reranker` (0.6B or 4B via API/larger GPU) requires only updating config via `config.yaml` / `.env` or the Web Admin UI and rebuilding document indexes.
