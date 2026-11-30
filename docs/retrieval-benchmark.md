# 知识库检索架构升级与模型对比评测记录

本文档记录 `per_bot` 知识库（Knowledge Base）从「固定 40 行纯向量切片」升级为「结构感知切片 + FTS5/向量混合召回 + Cross-Encoder 精排 + 文档导航 + 代码直接 grep」的完整对比实验、调优过程、显存测算与可复现验证方法。

相关架构决策见 [ADR-0004](adr/0004-hybrid-document-retrieval-and-code-grep.md)。

---

## 1. 检索链路演进概览

| 阶段 | 代码文件处理 | 文本文档切片 | 召回与精排 | 文档通读能力 |
| :--- | :--- | :--- | :--- | :--- |
| **旧版（Baseline）** | 全量切片算向量（含 `package-lock.json` 等噪音，单文件曾占 55.8% 分块） | 固定 40 行 / 重叠 5 行，无上下文头 | 纯 `sqlite-vec` 余弦距离 Top-5 | 无 |
| **当前方案** | 留在本地 `data/repos/`，不进向量库；模型直接调用 `list_repo_files` / `grep_code` / `read_repo_file` | Markdown 标题栈 / 段落 / 字符+行数双预算（1500 字 / 50 行 / 200 字重叠）+ `File`/`Section` 上下文头 | FTS5 入库同步构建 + 向量异步补齐；一阶段 RRF（`w_vec=1.0, w_fts=0.35`）+ 二阶段 `bge-reranker-v2-m3` 精排 + 相邻块合并 | 新增 `list_documents`（含标题大纲）与 `read_document`（支持按章节/行号通读） |

---

## 2. 实验环境与评测口径

- **硬件环境**：Linux x86_64，NVIDIA GeForce RTX 4060（8188 MiB VRAM，桌面常驻约 1.63 GiB，实际可用约 6.0 GiB），31 GiB RAM。
- **运行服务**：
  - Embedding：本地 Ollama `v0.40.19`（`http://127.0.0.1:11434`），测试 `bge-m3:latest`（689 MB GPU）与 `qwen3-embedding:0.6b`（639 MB GGUF）。
  - Reranker：本地服务 `scripts/reranker/serve.py`（PyTorch CUDA FP16），测试 `BAAI/bge-reranker-v2-m3`（CrossEncoder）与 `Qwen/Qwen3-Reranker-0.6B`（CausalLM yes/no logit）。
- **评测脚本**：`scripts/eval-retrieval.ts`
- **判定标准（段落级精确命中）**：不仅要求命中目标文档，还要求返回分块的行号范围 `[startLine, endLine]` 与人工标注的标准答案行号区间有重叠才算命中。
- **指标定义**：
  - `Hit@K`：前 K 条结果中至少包含 1 条正确段落的题目比例（`Hit@1` 等价于 `P@1`）。
  - `MRR@5`：首个正确段落排名倒数的均值（排名第 1 记 `1.0`，第 2 记 `0.5`，未进 Top-5 记 `0`）。
  - `P@3`：Top-3 返回结果中相关段落的占比。

---

## 3. 第一轮消融实验：四阶段链路验证与 RRF 权重问题发现

- **测试集**：24 题（覆盖中文长文档 `迁移skill.md` / `效果度量.md`、跨语言中文问英文 ADR/Glossary、精确术语/命令）。
- **参数**：`FTS_RRF_WEIGHT = 0.8`（初始值），模型 `bge-m3` + `BAAI/bge-reranker-v2-m3`。

| 检索方案 | 分块数 | Hit@1 (P@1) | Hit@3 | Hit@5 | MRR@5 | P@3 | 平均耗时 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **G1：旧版 40 行切块 + 纯向量** | 25 | 87.5% | 95.8% | 100.0% | 0.913 | 40.3% | 261ms |
| **G2：新版结构切块 + 上下文头 + 纯向量** | 59 | 79.2% | 100.0% | 100.0% | 0.875 | 44.4% | 261ms |
| **G3：新版结构切块 + 向量 + FTS5 + RRF (`w=0.8`)** | 59 | 75.0% | 95.8% | 95.8% | 0.847 | 43.1% | 262ms |
| **G4：G3 + `bge-reranker-v2-m3` 精排** | 59 | **100.0%** | **100.0%** | **100.0%** | **1.000** | **48.6%** | 704ms |

**关键发现**：
1. `bge-reranker-v2-m3` 将 Hit@1 从 `87.5%` 提升至 `100.0%`（24/24 全中第 1 名），且有效区分近义干扰（如 `AGENTS.md`/`CLAUDE.md` 顺带提及 `ready-for-agent` 时，仅 Reranker 将定义表所在的 `triage-labels.md` 排到第 1）。
2. **发现缺陷**：`FTS_RRF_WEIGHT = 0.8` 过高。在跨语言题（中文问英文 `ADR-0003`）中，中文 query 里的「知识库 / 检索」在中文文档中高频命中 BM25，导致 G3 把原本向量排第 1 的英文 ADR 挤出了 Top-5（`Hit@5` 降为 `95.8%`）。据此将 `src/bot/core.ts` 中的 `FTS_RRF_WEIGHT` 下调为 **`0.35`**。

---

## 4. 第二轮横向对比：BGE-M3 vs Qwen3-0.6B（9 组流水线）

- **测试集**：扩充至 **30 题**（基于仓库及本地 10 篇文档，新增 10 道高难无词面重叠同义改写题与近义干扰题）。
- **参数**：调优后 `FTS_RRF_WEIGHT = 0.35`。

| 组合 | Hit@1 (P@1) | Hit@3 | Hit@5 | MRR@5 | P@3 | 平均耗时 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `1. BGE_Legacy`（旧版 40 行 + `bge-m3`） | 76.7% | 90.0% | 96.7% | 0.844 | 35.6% | 11ms |
| `2. BGE_StructVec`（结构切块 + `bge-m3`） | 73.3% | 96.7% | **100.0%** | 0.836 | 42.2% | 11ms |
| `3. BGE_HybridRRF`（`bge-m3` + FTS5 `w=0.35`） | 60.0% | 90.0% | **100.0%** | 0.749 | 41.1% | 12ms |
| **`4. BGE_Hybrid + BGE-Reranker-v2-m3`**（推荐默认） | **96.7%** | **100.0%** | **100.0%** | **0.983** | 46.7% | **460ms** |
| `5. BGE_Hybrid + Qwen3-Reranker-0.6B` | **96.7%** | **100.0%** | **100.0%** | 0.978 | **47.8%** | 684ms |
| `6. Qwen3_StructVec`（结构切块 + `qwen3-embedding:0.6b`） | 76.7% | 96.7% | **100.0%** | 0.858 | 43.3% | 200ms |
| `7. Qwen3_HybridRRF`（`qwen3-embedding:0.6b` + FTS5 `w=0.35`） | 66.7% | 86.7% | **100.0%** | 0.778 | 40.0% | 201ms |
| `8. Qwen3_Hybrid + BGE-Reranker-v2-m3` | **96.7%** | **100.0%** | **100.0%** | **0.983** | 46.7% | 631ms |
| `9. Qwen3_Hybrid + Qwen3-Reranker-0.6B` | **96.7%** | **100.0%** | **100.0%** | 0.978 | **47.8%** | 812ms |

### 关键结论

1. **RRF 权重调优生效**：`FTS_RRF_WEIGHT = 0.35` 后，所有新版组合（2–9）全部达到 **`Hit@5 = 100.0%`**（零漏召回）；旧版 40 行切块在高难改写题 Q17（外部 PR 是否作为需求分流入口）上直接漏召回，而结构切块全部第 1 名命中。
2. **Embedding 对比（`bge-m3` vs `qwen3-embedding:0.6b`）**：
   - 仅看一阶段纯向量时，`qwen3-embedding:0.6b` 精度小幅领先（`Hit@1` 76.7% vs 73.3%，`MRR@5` 0.858 vs 0.836），但单次嵌入慢约 18 倍（200ms vs 11ms）。
   - 接上二阶段 Reranker 后，两者最终精度**完全打平**（组合 4 与组合 8 同为 `96.7% / 100% / 0.983`），但 `bge-m3` 端到端快 170ms。
3. **Reranker 对比（`bge-reranker-v2-m3` vs `Qwen3-Reranker-0.6B`）**：
   - 同为 0.6B 级模型，精度基本持平（均 29/30 第 1 名）：`bge-reranker-v2-m3` 的 `MRR@5` 略高（0.983 vs 0.978）且更快（460ms vs 684ms）；`Qwen3-Reranker-0.6B` 的 `P@3` 略高（47.8% vs 46.7%）。
4. **Qwen3-Reranker 工程实现要点**：
   - `Qwen3-Reranker` 是 CausalLM 而非 BERT CrossEncoder，必须通过官方 yes/no token 的最后一位 logits 做 softmax 打分。
   - 必须开启 `use_cache=False` 与 `logits_to_keep=1`：Qwen3 词表高达 151,936，不设 `logits_to_keep=1` 时单次前向会对全序列计算 `lm_head` 导致瞬时申请 >1.04 GB 显存而 OOM；开启后仅需 ~1.2 MB（已固化在 `scripts/reranker/serve.py`）。

---

## 5. 显存需求与选型建议

| 方案 | 精度 / 量化 | 两者同驻显存（含推理） | 适用环境与建议 |
| :--- | :--- | :---: | :--- |
| **`bge-m3` + `bge-reranker-v2-m3`**（当前主力） | Q4/GGUF + FP16 | **~2.5 – 2.8 GB**（RTX 4060 含桌面总占 ~4.5 GB） | **8 GB 显卡最优主力**：精度 96.7% Hit@1 / 0.983 MRR，速度最快（460ms） |
| `qwen3-embedding:0.6b` + `Qwen3-Reranker-0.6B` | Q8/GGUF + FP16 | ~2.5 – 3.0 GB | 精度与 BGE-M3 持平，但耗时约慢 1.7x；若仅用纯向量不挂 Reranker 可考虑 `qwen3-embedding:0.6b` |
| `Qwen3-Embedding-4B` + `Qwen3-Reranker-4B` | FP16 / BF16 | **~17 – 19 GB** | 需 24 GB 显存（RTX 3090/4090、L4、Kaggle T4×2）或云端 API |
| `Qwen3-Embedding-4B` + `Qwen3-Reranker-4B` | 8-bit（Q8_0 / INT8） | **~9.5 – 10.5 GB** | 需 12–16 GB 显存 |
| `Qwen3-Embedding-4B` + `Qwen3-Reranker-4B` | 4-bit（Q4_K_M / NF4） | **~5.5 – 6.5 GB** | 8 GB 桌面卡（可用 ~6 GB）边缘易 OOM；若想在 8 GB 卡尝试 4B，建议**只升单侧**（例如 `bge-m3` + `Qwen3-Reranker-4B 4-bit` ≈ 3.9 GB） |

---

## 6. 复现与验证步骤

### 6.1 启动本地服务
```bash
# 1. 启动本地 Ollama（确保已导入 bge-m3；如需横向对比可再导入 qwen3-embedding:0.6b）
OLLAMA_HOST=127.0.0.1:11434 OLLAMA_KEEP_ALIVE=-1 ollama serve

# 2. 启动主 Reranker（bge-reranker-v2-m3，端口 8088）
~/.local/per-bot-reranker/bin/python scripts/reranker/serve.py

# 3.（可选）同时启动 Qwen3-Reranker-0.6B 做横向对比（端口 8089）
PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True \
  RERANKER_PORT=8089 \
  RERANKER_MODEL=Qwen/Qwen3-Reranker-0.6B \
  ~/.local/per-bot-reranker/bin/python scripts/reranker/serve.py
```

### 6.2 运行评测脚本
```bash
# 确保 .env 已配置 OLLAMA_URL=http://127.0.0.1:11434 与 RERANKER_URL=http://127.0.0.1:8088/v1/rerank
npx tsx scripts/eval-retrieval.ts
```

脚本会自动检测本地可用的 Embedding 与 Reranker 模型，并基于 `data/per_bot.db` 中的现有文档输出全量对比指标表与逐题排名差异。
