#!/usr/bin/env python3
"""Minimal local Reranker HTTP service for per_bot.

Supports both:
  1. Standard Cross-Encoder models (e.g. BAAI/bge-reranker-v2-m3)
  2. Qwen3-Reranker CausalLM models (e.g. Qwen/Qwen3-Reranker-0.6B / 4B)
     using the official yes/no token log-probability scoring prompt.

Environment variables:
  RERANKER_HOST     Bind host (default: 127.0.0.1)
  RERANKER_PORT     Bind port (default: 8088)
  RERANKER_MODEL    HuggingFace model ID (default: BAAI/bge-reranker-v2-m3)
  RERANKER_API_KEY  Optional Bearer token
"""

import json
import os
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import torch
from sentence_transformers import CrossEncoder
from transformers import AutoModelForCausalLM, AutoTokenizer

HOST = os.environ.get("RERANKER_HOST", "127.0.0.1")
PORT = int(os.environ.get("RERANKER_PORT", "8088"))
MODEL_ID = os.environ.get("RERANKER_MODEL", "BAAI/bge-reranker-v2-m3")
API_KEY = os.environ.get("RERANKER_API_KEY", "").strip()

DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
MODEL_LOCK = threading.Lock()

QWEN3_INSTRUCT = "Given a web search query, retrieve relevant passages that answer the query"
QWEN3_PREFIX = (
    "<|im_start|>system\n"
    'Judge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be "yes" or "no".<|im_end|>\n'
    "<|im_start|>user\n"
)
QWEN3_SUFFIX = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"


class Qwen3RerankerBackend:
    def __init__(self, model_id: str, device: str) -> None:
        self.device = device
        self.tokenizer = AutoTokenizer.from_pretrained(model_id, padding_side="left")
        dtype = torch.float16 if device == "cuda" else torch.float32
        self.model = AutoModelForCausalLM.from_pretrained(model_id, dtype=dtype).to(device).eval()
        self.token_false_id = self.tokenizer.convert_tokens_to_ids("no")
        self.token_true_id = self.tokenizer.convert_tokens_to_ids("yes")
        self.prefix_tokens = self.tokenizer.encode(QWEN3_PREFIX, add_special_tokens=False)
        self.suffix_tokens = self.tokenizer.encode(QWEN3_SUFFIX, add_special_tokens=False)
        self.max_length = 2048
        self.score("warm up", ["warm up"])

    def _format_pair(self, query: str, doc: str) -> str:
        return f"<Instruct>: {QWEN3_INSTRUCT}\n<Query>: {query}\n<Document>: {doc}"

    @torch.inference_mode()
    def score(self, query: str, documents: list[str]) -> list[float]:
        if not documents:
            return []
        probs: list[float] = []
        batch_size = 4
        max_body = self.max_length - len(self.prefix_tokens) - len(self.suffix_tokens)
        for start in range(0, len(documents), batch_size):
            batch_docs = documents[start : start + batch_size]
            pairs = [self._format_pair(query, d) for d in batch_docs]
            encoded = self.tokenizer(
                pairs,
                padding=False,
                truncation="longest_first",
                return_attention_mask=False,
                max_length=max_body,
            )
            for i, ids in enumerate(encoded["input_ids"]):
                encoded["input_ids"][i] = self.prefix_tokens + ids + self.suffix_tokens
            padded = self.tokenizer.pad(
                encoded,
                padding=True,
                return_tensors="pt",
            ).to(self.device)
            logits = self.model(**padded, use_cache=False, logits_to_keep=1).logits[:, -1, :]
            true_logits = logits[:, self.token_true_id]
            false_logits = logits[:, self.token_false_id]
            stacked = torch.stack([false_logits, true_logits], dim=1)
            batch_probs = torch.softmax(stacked.float(), dim=1)[:, 1].tolist()
            probs.extend(float(p) for p in batch_probs)
        return probs


class CrossEncoderBackend:
    def __init__(self, model_id: str, device: str) -> None:
        kwargs: dict = {
            "max_length": 1024,
            "device": device,
            "activation_fn": torch.nn.Sigmoid(),
        }
        if device == "cuda":
            kwargs["model_kwargs"] = {"dtype": torch.float16}
        self.model = CrossEncoder(model_id, **kwargs)
        self.model.predict([("warm up", "warm up")])

    def score(self, query: str, documents: list[str]) -> list[float]:
        if not documents:
            return []
        pairs = [(query, doc) for doc in documents]
        vals = self.model.predict(pairs, batch_size=16, show_progress_bar=False)
        return [float(v) for v in vals]


def load_backend():
    started = time.time()
    is_qwen3 = "qwen3-reranker" in MODEL_ID.lower()
    kind = "Qwen3-CausalLM" if is_qwen3 else "CrossEncoder"
    print(f"Loading {MODEL_ID} ({kind}) on {DEVICE}...", flush=True)
    backend = (
        Qwen3RerankerBackend(MODEL_ID, DEVICE)
        if is_qwen3
        else CrossEncoderBackend(MODEL_ID, DEVICE)
    )
    print(f"Loaded {MODEL_ID} ({kind}) on {DEVICE} in {time.time() - started:.1f}s", flush=True)
    return backend


def main() -> None:
    backend = load_backend()
    expected_auth = f"Bearer {API_KEY}" if API_KEY else ""

    class Handler(BaseHTTPRequestHandler):
        def _send_json(self, status: int, data: dict) -> None:
            payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("content-type", "application/json; charset=utf-8")
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def _check_auth(self) -> bool:
            if not expected_auth:
                return True
            if secrets.compare_digest(self.headers.get("authorization", ""), expected_auth):
                return True
            self._send_json(401, {"error": "Unauthorized"})
            return False

        def do_GET(self) -> None:
            if self.path == "/health":
                self._send_json(200, {"ok": True, "model": MODEL_ID, "device": DEVICE})
                return
            self._send_json(404, {"error": "Not found"})

        def do_POST(self) -> None:
            if not self._check_auth():
                return
            if self.path not in ("/v1/rerank", "/rerank", "/api/rerank"):
                self._send_json(404, {"error": "Not found"})
                return
            try:
                length = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(length) if length else b"{}"
                req = json.loads(body.decode("utf-8"))
                query = str(req.get("query", ""))
                docs = [str(d) for d in (req.get("documents") or req.get("texts") or [])]
                top_n = req.get("top_n", len(docs))
                with MODEL_LOCK:
                    probs = backend.score(query, docs)
                scored = [
                    {"index": idx, "relevance_score": prob}
                    for idx, prob in enumerate(probs)
                ]
                scored.sort(key=lambda item: item["relevance_score"], reverse=True)
                limit = min(max(int(top_n or len(docs)), 1), max(1, len(docs)))
                self._send_json(200, {"model": MODEL_ID, "results": scored[:limit]})
            except Exception as exc:
                self._send_json(400, {"error": str(exc)})

        def log_message(self, format: str, *args) -> None:
            pass

    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"per_bot reranker listening on http://{HOST}:{PORT}/v1/rerank ({MODEL_ID} on {DEVICE})", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
