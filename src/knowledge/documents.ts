import { execFileSync } from "node:child_process";
import { basename, extname } from "node:path";
import { inflateSync } from "node:zlib";

export const MAX_INDEXABLE_FILE_BYTES = 512 * 1024;

const SUPPORTED_EXTENSIONS = new Set([
  // Markdown
  ".md",
  ".mdx",
  ".markdown",
  // Plain text & config
  ".txt",
  ".log",
  ".csv",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".xml",
  ".html",
  ".css",
  // Code
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".swift",
  ".scala",
  ".vue",
  ".svelte",
  // PDF
  ".pdf",
]);

const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "vendor",
  "third_party",
  "target",
  "bin",
  ".git",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "__pycache__",
  ".venv",
  "venv",
]);

const IGNORED_BASENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "npm-shrinkwrap.json",
  "go.sum",
  "cargo.lock",
  "gemfile.lock",
  "poetry.lock",
  "composer.lock",
  "pipfile.lock",
  "flake.lock",
  "uv.lock",
]);

const IGNORED_FILE_PATTERNS = [/\.min\.[^/]+$/i, /\.bundle\.[^/]+$/i, /\.map$/i, /\.snap$/i];

const REPOSITORY_PROSE_EXTENSIONS = new Set([".md", ".mdx", ".markdown", ".txt", ".pdf"]);

export type TextChunk = {
  content: string;
  startLine: number;
  endLine: number;
};

export function isSupportedFileName(fileName: string): boolean {
  const ext = extname(fileName).toLowerCase();
  return SUPPORTED_EXTENSIONS.has(ext);
}

/**
 * Returns whether a repository-relative path should be indexed into the Knowledge Base.
 * Filters out lockfiles, generated build directories, and minified bundles.
 */
export function shouldIndexRepositoryPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || !isSupportedFileName(normalized)) {
    return false;
  }
  const segments = normalized.split("/");
  for (let i = 0; i < segments.length - 1; i += 1) {
    const dir = (segments[i] ?? "").toLowerCase();
    if (IGNORED_DIRECTORIES.has(dir)) {
      return false;
    }
  }
  const base = basename(normalized).toLowerCase();
  if (IGNORED_BASENAMES.has(base)) {
    return false;
  }
  for (const pattern of IGNORED_FILE_PATTERNS) {
    if (pattern.test(base)) {
      return false;
    }
  }
  return true;
}

/**
 * Scheme A split: only repository prose documentation (.md/.txt/.pdf) is embedded into the
 * vector/FTS Knowledge Base; source code files stay on disk and are searched via git grep.
 */
export function isRepositoryProseDoc(relPath: string): boolean {
  if (!shouldIndexRepositoryPath(relPath)) {
    return false;
  }
  return REPOSITORY_PROSE_EXTENSIONS.has(extname(relPath).toLowerCase());
}

/** Rejects binary payloads, oversized blobs, or single-line minified bundles. */
export function isIndexableTextContent(content: string): boolean {
  if (!content || content.trim().length === 0) {
    return false;
  }
  if (Buffer.byteLength(content, "utf8") > MAX_INDEXABLE_FILE_BYTES) {
    return false;
  }
  if (content.includes("\0")) {
    return false;
  }
  const lines = content.split("\n");
  const avgLineLen = content.length / Math.max(1, lines.length);
  if (content.length > 4000 && avgLineLen > 600) {
    return false;
  }
  return true;
}

export function extractDocumentText(fileName: string, buffer: Buffer): string {
  const ext = extname(fileName).toLowerCase();
  if (ext === ".pdf") {
    return extractPdfText(buffer);
  }
  return buffer.toString("utf8");
}

function extractPdfText(buffer: Buffer): string {
  const raw = buffer.toString("latin1");
  if (!raw.startsWith("%PDF-")) {
    return buffer.toString("utf8");
  }

  // Prefer poppler's pdftotext when installed (handles CJK CIDFont, ToUnicode, and modern layouts).
  try {
    const extracted = execFileSync("pdftotext", ["-layout", "-", "-"], {
      input: buffer,
      maxBuffer: 10 * 1024 * 1024,
      stdio: ["pipe", "pipe", "ignore"],
    }).toString("utf8");
    if (extracted.trim().length > 0) {
      return extracted.trim();
    }
  } catch {
    // Fall back to lightweight stream parser when pdftotext is unavailable or PDF is synthetic.
  }

  const fragments: string[] = [];
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null = streamRegex.exec(raw);
  while (match !== null) {
    const streamData = match[1] ?? "";
    let decoded = streamData;
    try {
      decoded = inflateSync(Buffer.from(streamData, "latin1")).toString("latin1");
    } catch {
      // Stream may not be FlateDecode compressed; parse as-is.
    }
    extractTextOperators(decoded, fragments);
    match = streamRegex.exec(raw);
  }

  if (fragments.length === 0) {
    extractTextOperators(raw, fragments);
  }

  return fragments.length > 0 ? fragments.join("\n") : buffer.toString("utf8");
}

function extractTextOperators(source: string, out: string[]): void {
  const tjRegex = /\(([^()]*)\)\s*Tj/g;
  let match: RegExpExecArray | null = tjRegex.exec(source);
  while (match !== null) {
    const value = match[1]?.replace(/\\([()\\])/g, "$1").trim();
    if (value) {
      out.push(value);
    }
    match = tjRegex.exec(source);
  }
}

export function chunkText(text: string, maxLines = 40, overlapLines = 5): TextChunk[] {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\n$/, "");
  const lines = normalized.split("\n");
  if (lines.length === 0 || normalized.trim().length === 0) {
    return [];
  }

  const chunks: TextChunk[] = [];
  const step = Math.max(1, maxLines - overlapLines);
  for (let start = 0; start < lines.length; start += step) {
    const end = Math.min(lines.length, start + maxLines);
    const slice = lines.slice(start, end).join("\n").trim();
    if (slice.length > 0) {
      chunks.push({
        content: slice,
        startLine: start + 1,
        endLine: end,
      });
    }
    if (end >= lines.length) {
      break;
    }
  }
  return chunks;
}

export function serializeEmbedding(vector: number[]): Buffer {
  return Buffer.from(new Float32Array(vector).buffer);
}
