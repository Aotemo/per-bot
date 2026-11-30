import { extname } from "node:path";

export type StructuredChunk = {
  /** Clean verbatim slice from the source document. */
  content: string;
  /** Contextualized text (with File / Section header) used for embeddings. */
  embeddingText: string;
  /** 1-based inclusive start line in the source document. */
  startLine: number;
  /** 1-based inclusive end line in the source document. */
  endLine: number;
  /** Optional heading breadcrumb (Markdown) or top-level symbol name (code). */
  sectionPath: string | null;
};

export type ChunkDocumentOptions = {
  content: string;
  fileName: string;
  /** Preferred display label for contextual headers (e.g. `Aotemo/per-bot/src/config.ts`). */
  docLabel?: string;
  maxChars?: number;
  maxLines?: number;
  overlapChars?: number;
  hardMaxChars?: number;
};

const DEFAULT_MAX_CHARS = 1500;
const DEFAULT_MAX_LINES = 50;
const DEFAULT_OVERLAP_CHARS = 200;
const DEFAULT_HARD_MAX_CHARS = 2400;

const MARKDOWN_EXTENSIONS = new Set([".md", ".mdx", ".markdown"]);
const CODE_EXTENSIONS = new Set([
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
]);

type LineSpan = {
  startLine: number; // 1-based inclusive
  endLine: number; // 1-based inclusive
  text: string;
  sectionPath: string | null;
};

/**
 * Format-aware, character-budgeted structural chunker with contextual embedding headers.
 * Preserves exact 1-based line numbers for GitHub citations.
 */
export function chunkDocument(options: ChunkDocumentOptions): StructuredChunk[] {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const overlapChars = Math.min(
    options.overlapChars ?? DEFAULT_OVERLAP_CHARS,
    Math.floor(maxChars / 3),
  );
  const hardMaxChars = Math.max(options.hardMaxChars ?? DEFAULT_HARD_MAX_CHARS, maxChars);
  const docLabel = options.docLabel ?? options.fileName;

  const normalized = options.content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.trim().length === 0) {
    return [];
  }
  const lines = normalized.replace(/\n$/, "").split("\n");
  const ext = extname(options.fileName).toLowerCase();

  let rawSpans: LineSpan[];
  if (MARKDOWN_EXTENSIONS.has(ext)) {
    rawSpans = chunkMarkdownLines(lines, maxChars, maxLines, overlapChars, hardMaxChars);
  } else if (CODE_EXTENSIONS.has(ext)) {
    rawSpans = chunkCodeLines(lines, ext, maxChars, maxLines, overlapChars, hardMaxChars);
  } else {
    rawSpans = chunkPlainLines(lines, maxChars, maxLines, overlapChars, hardMaxChars);
  }

  const results: StructuredChunk[] = [];
  for (const span of rawSpans) {
    const trimmed = span.text.trim();
    if (!trimmed) {
      continue;
    }
    const subParts = splitOversizedText(trimmed, hardMaxChars, overlapChars);
    for (const part of subParts) {
      results.push({
        content: part,
        embeddingText: formatEmbeddingText(docLabel, span.sectionPath, part),
        startLine: span.startLine,
        endLine: span.endLine,
        sectionPath: span.sectionPath,
      });
    }
  }
  return results;
}

export function formatEmbeddingText(
  docLabel: string,
  sectionPath: string | null,
  content: string,
): string {
  const headerLines = [`File: ${docLabel}`];
  if (sectionPath) {
    headerLines.push(`Section: ${sectionPath}`);
  }
  return `${headerLines.join("\n")}\n\n${content}`;
}

/* -------------------------------------------------------------------------- */
/*                               Markdown Chunker                             */
/* -------------------------------------------------------------------------- */

type MarkdownBlock = {
  startLine: number;
  endLine: number;
  lines: string[];
  sectionPath: string | null;
  isHeadingOnly: boolean;
};

function chunkMarkdownLines(
  lines: string[],
  maxChars: number,
  maxLines: number,
  overlapChars: number,
  hardMaxChars: number,
): LineSpan[] {
  const blocks: MarkdownBlock[] = [];
  const headingStack: Array<{ level: number; text: string }> = [];

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  let currentLines: string[] = [];
  let currentStart = 1;
  let currentSection: string | null = null;
  let currentIsHeadingOnly = false;

  const currentBreadcrumb = (): string | null =>
    headingStack.length > 0 ? headingStack.map((h) => h.text).join(" > ") : null;

  const flushBlock = (endLine: number) => {
    if (currentLines.length === 0) {
      return;
    }
    if (currentLines.some((l) => l.trim().length > 0)) {
      blocks.push({
        startLine: currentStart,
        endLine,
        lines: currentLines,
        sectionPath: currentSection,
        isHeadingOnly: currentIsHeadingOnly,
      });
    }
    currentLines = [];
    currentIsHeadingOnly = false;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch?.[1]) {
      const marker = fenceMatch[1];
      if (!inFence) {
        if (currentLines.length > 0 && !currentIsHeadingOnly) {
          flushBlock(lineNo - 1);
          currentStart = lineNo;
          currentSection = currentBreadcrumb();
        } else if (currentLines.length === 0) {
          currentStart = lineNo;
          currentSection = currentBreadcrumb();
        }
        inFence = true;
        fenceChar = marker[0] ?? "`";
        fenceLen = marker.length;
        currentLines.push(line);
        currentIsHeadingOnly = false;
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed === marker) {
        currentLines.push(line);
        inFence = false;
        flushBlock(lineNo);
        continue;
      }
    }

    if (inFence) {
      currentLines.push(line);
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (headingMatch?.[1] && headingMatch[2]) {
      flushBlock(lineNo - 1);
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      while (headingStack.length > 0) {
        const top = headingStack.at(-1);
        if (top && top.level >= level) {
          headingStack.pop();
        } else {
          break;
        }
      }
      headingStack.push({ level, text: title });
      currentStart = lineNo;
      currentSection = currentBreadcrumb();
      currentLines = [line];
      currentIsHeadingOnly = true;
      continue;
    }

    if (trimmed === "") {
      if (currentIsHeadingOnly) {
        // Keep heading glued to its following paragraph/block.
        currentLines.push(line);
      } else {
        flushBlock(lineNo - 1);
      }
      continue;
    }

    if (currentLines.length === 0) {
      currentStart = lineNo;
      currentSection = currentBreadcrumb();
    }
    currentLines.push(line);
    currentIsHeadingOnly = false;
  }
  flushBlock(lines.length);

  return packBlocksBySection(blocks, maxChars, maxLines, overlapChars, hardMaxChars);
}

/* -------------------------------------------------------------------------- */
/*                                 Code Chunker                               */
/* -------------------------------------------------------------------------- */

type SymbolDetector = (line: string) => string | null;

function getSymbolDetector(ext: string): SymbolDetector {
  switch (ext) {
    case ".ts":
    case ".tsx":
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return (line) => {
        const m =
          /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
            line,
          );
        if (m?.[1] && m[2]) {
          return `${m[1]} ${m[2]}`;
        }
        const constFn =
          /^export\s+(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\(|function\b)/.exec(
            line,
          );
        return constFn?.[1] ? `const ${constFn[1]}` : null;
      };
    case ".go":
      return (line) => {
        const fn = /^func\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
        if (fn?.[1]) return `func ${fn[1]}`;
        const ty = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(line);
        return ty?.[1] ? `type ${ty[1]}` : null;
      };
    case ".py":
      return (line) => {
        const m = /^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
        return m?.[1] && m[2] ? `${m[1]} ${m[2]}` : null;
      };
    case ".rs":
      return (line) => {
        const m =
          /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|impl|mod)\s+([A-Za-z_][A-Za-z0-9_:<>]*)/.exec(
            line,
          );
        return m?.[1] && m[2] ? `${m[1]} ${m[2]}` : null;
      };
    default:
      return (line) => {
        const m =
          /^(?:public|private|protected|internal|export|static|async|final|abstract|\s)*(class|interface|struct|enum|func|fn|def|function)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
            line,
          );
        return m?.[1] && m[2] ? `${m[1]} ${m[2]}` : null;
      };
  }
}

function isCommentLine(line: string, ext: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (ext === ".py" || ext === ".rb" || ext === ".sh" || ext === ".bash" || ext === ".zsh") {
    return trimmed.startsWith("#") || trimmed.startsWith("@");
  }
  if (ext === ".sql") {
    return trimmed.startsWith("--") || trimmed.startsWith("/*") || trimmed.startsWith("*");
  }
  return (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("*/") ||
    trimmed.startsWith("@") ||
    trimmed.startsWith("#[")
  );
}

function chunkCodeLines(
  lines: string[],
  ext: string,
  maxChars: number,
  maxLines: number,
  overlapChars: number,
  hardMaxChars: number,
): LineSpan[] {
  const detect = getSymbolDetector(ext);
  type CodeUnit = { startLine: number; endLine: number; lines: string[]; symbol: string | null };

  // First pass: locate top-level symbol starts (only non-indented lines) and pull leading doc-comments.
  const symbolStarts: Array<{ index: number; symbol: string }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/^\s/.test(line)) {
      continue;
    }
    const sym = detect(line);
    if (sym) {
      let startIdx = i;
      while (startIdx > 0 && isCommentLine(lines[startIdx - 1] ?? "", ext)) {
        const prevAnchor = symbolStarts.at(-1);
        if (prevAnchor && startIdx - 1 <= prevAnchor.index) {
          break;
        }
        startIdx -= 1;
      }
      symbolStarts.push({ index: startIdx, symbol: sym });
    }
  }

  if (symbolStarts.length === 0) {
    return chunkPlainLines(lines, maxChars, maxLines, overlapChars, hardMaxChars);
  }

  const units: CodeUnit[] = [];
  const firstStart = symbolStarts[0]?.index ?? 0;
  if (firstStart > 0) {
    const preamble = lines.slice(0, firstStart);
    if (preamble.some((l) => l.trim().length > 0)) {
      units.push({
        startLine: 1,
        endLine: firstStart,
        lines: preamble,
        symbol: "imports / header",
      });
    }
  }

  for (let s = 0; s < symbolStarts.length; s += 1) {
    const current = symbolStarts[s];
    if (!current) continue;
    const next = symbolStarts[s + 1];
    const endIdx = next ? next.index : lines.length;
    const slice = lines.slice(current.index, endIdx);
    if (slice.some((l) => l.trim().length > 0)) {
      units.push({
        startLine: current.index + 1,
        endLine: endIdx,
        lines: slice,
        symbol: current.symbol,
      });
    }
  }

  // Pack small adjacent units together up to maxChars; split large units by blank lines / line budget.
  const spans: LineSpan[] = [];
  let accLines: string[] = [];
  let accStart = 1;
  let accEnd = 1;
  let accSymbols: string[] = [];
  let accChars = 0;

  const flushAcc = () => {
    if (accLines.length === 0) return;
    const section = accSymbols.length > 0 ? accSymbols.join(", ") : null;
    spans.push({
      startLine: accStart,
      endLine: accEnd,
      text: accLines.join("\n"),
      sectionPath: section,
    });
    accLines = [];
    accSymbols = [];
    accChars = 0;
  };

  for (const unit of units) {
    const unitText = unit.lines.join("\n");
    const unitLen = unitText.length;

    if (unitLen > maxChars || unit.lines.length > maxLines) {
      flushAcc();
      spans.push(
        ...splitLargeLineBlock(
          unit.lines,
          unit.startLine,
          unit.symbol,
          maxChars,
          maxLines,
          overlapChars,
          hardMaxChars,
        ),
      );
      continue;
    }

    if (
      accLines.length > 0 &&
      (accChars + unitLen + 1 > maxChars || accLines.length + unit.lines.length > maxLines)
    ) {
      flushAcc();
    }

    if (accLines.length === 0) {
      accStart = unit.startLine;
    }
    accEnd = unit.endLine;
    accLines.push(...unit.lines);
    accChars += unitLen + 1;
    if (unit.symbol && !accSymbols.includes(unit.symbol)) {
      accSymbols.push(unit.symbol);
    }
  }
  flushAcc();

  return spans;
}

/* -------------------------------------------------------------------------- */
/*                         Plain Text / Config Chunker                        */
/* -------------------------------------------------------------------------- */

function chunkPlainLines(
  lines: string[],
  maxChars: number,
  maxLines: number,
  overlapChars: number,
  hardMaxChars: number,
): LineSpan[] {
  const blocks: MarkdownBlock[] = [];
  let currentLines: string[] = [];
  let currentStart = 1;

  const flush = (endLine: number) => {
    if (currentLines.length === 0) return;
    if (currentLines.some((l) => l.trim().length > 0)) {
      blocks.push({
        startLine: currentStart,
        endLine,
        lines: currentLines,
        sectionPath: null,
        isHeadingOnly: false,
      });
    }
    currentLines = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      flush(lineNo - 1);
      continue;
    }
    if (currentLines.length === 0) {
      currentStart = lineNo;
    }
    currentLines.push(line);
  }
  flush(lines.length);

  return packBlocksBySection(blocks, maxChars, maxLines, overlapChars, hardMaxChars);
}

/* -------------------------------------------------------------------------- */
/*                              Shared Helpers                                */
/* -------------------------------------------------------------------------- */

function packBlocksBySection(
  blocks: MarkdownBlock[],
  maxChars: number,
  maxLines: number,
  overlapChars: number,
  hardMaxChars: number,
): LineSpan[] {
  const spans: LineSpan[] = [];
  let accBlocks: MarkdownBlock[] = [];
  let accSection: string | null = null;
  let accChars = 0;
  let accLines = 0;

  const flush = () => {
    if (accBlocks.length === 0) return;
    const first = accBlocks[0];
    const last = accBlocks.at(-1);
    if (!first || !last) return;
    const text = accBlocks.map((b) => b.lines.join("\n")).join("\n\n");
    spans.push({
      startLine: first.startLine,
      endLine: last.endLine,
      text,
      sectionPath: accSection,
    });
    accBlocks = [];
    accChars = 0;
    accLines = 0;
  };

  for (const block of blocks) {
    const blockText = block.lines.join("\n");
    const blockLen = blockText.length;

    const sectionChanged = accBlocks.length > 0 && block.sectionPath !== accSection;
    if (sectionChanged) {
      flush();
    }

    if (blockLen > maxChars || block.lines.length > maxLines) {
      flush();
      spans.push(
        ...splitLargeLineBlock(
          block.lines,
          block.startLine,
          block.sectionPath,
          maxChars,
          maxLines,
          overlapChars,
          hardMaxChars,
        ),
      );
      accSection = block.sectionPath;
      continue;
    }

    if (
      accBlocks.length > 0 &&
      (accChars + blockLen + 2 > maxChars || accLines + block.lines.length > maxLines)
    ) {
      const prevBlocks = accBlocks;
      flush();
      // Keep trailing overlap block if small enough and in the same section.
      const tail = prevBlocks.at(-1);
      if (tail && tail.sectionPath === block.sectionPath) {
        const tailLen = tail.lines.join("\n").length;
        if (
          tailLen <= overlapChars &&
          tailLen + blockLen + 2 <= maxChars &&
          tail.lines.length + block.lines.length <= maxLines
        ) {
          accBlocks = [tail];
          accSection = block.sectionPath;
          accChars = tailLen;
          accLines = tail.lines.length;
        }
      }
    }

    if (accBlocks.length === 0) {
      accSection = block.sectionPath;
    }
    accBlocks.push(block);
    accChars += blockLen + 2;
    accLines += block.lines.length;
  }
  flush();

  return spans;
}

function splitLargeLineBlock(
  lines: string[],
  baseStartLine: number,
  sectionPath: string | null,
  maxChars: number,
  maxLines: number,
  overlapChars: number,
  _hardMaxChars: number,
): LineSpan[] {
  const spans: LineSpan[] = [];
  const maxOverlapLines = Math.max(1, Math.min(8, Math.floor(maxLines / 6)));
  let start = 0;
  while (start < lines.length) {
    let chars = 0;
    let end = start;
    while (end < lines.length) {
      const lineLen = (lines[end] ?? "").length + 1;
      if (end > start && (chars + lineLen > maxChars || end - start >= maxLines)) {
        break;
      }
      chars += lineLen;
      end += 1;
    }
    const slice = lines.slice(start, end);
    if (slice.some((l) => l.trim().length > 0)) {
      spans.push({
        startLine: baseStartLine + start,
        endLine: baseStartLine + end - 1,
        text: slice.join("\n"),
        sectionPath,
      });
    }
    if (end >= lines.length) {
      break;
    }
    // Step back by overlapChars / maxOverlapLines for context continuity.
    let overlapCount = 0;
    let overlapLines = 0;
    let nextStart = end;
    while (nextStart > start + 1 && overlapCount < overlapChars && overlapLines < maxOverlapLines) {
      nextStart -= 1;
      overlapCount += (lines[nextStart] ?? "").length + 1;
      overlapLines += 1;
    }
    start = nextStart > start ? nextStart : end;
  }
  return spans;
}

function splitOversizedText(text: string, hardMaxChars: number, overlapChars: number): string[] {
  if (text.length <= hardMaxChars) {
    return [text];
  }
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let end = Math.min(text.length, cursor + hardMaxChars);
    if (end < text.length) {
      const windowStart = Math.max(cursor + Math.floor(hardMaxChars * 0.6), cursor + 1);
      const slice = text.slice(windowStart, end);
      const breakIdx = Math.max(
        slice.lastIndexOf("\n"),
        slice.lastIndexOf("。"),
        slice.lastIndexOf("！"),
        slice.lastIndexOf("？"),
        slice.lastIndexOf(". "),
        slice.lastIndexOf(" "),
      );
      if (breakIdx >= 0) {
        end = windowStart + breakIdx + 1;
      }
    }
    const part = text.slice(cursor, end).trim();
    if (part) {
      parts.push(part);
    }
    if (end >= text.length) {
      break;
    }
    cursor = Math.max(end - overlapChars, cursor + 1);
  }
  return parts;
}

/* -------------------------------------------------------------------------- */
/*                      FTS5 Bilingual + Code Normalizer                      */
/* -------------------------------------------------------------------------- */

const CJK_RUN_REGEX = /[\u3400-\u9fff\uf900-\ufaff]+/g;
const IDENTIFIER_REGEX = /[A-Za-z0-9_./:-]+/g;

/**
 * Normalizes text for SQLite FTS5 `unicode61` so Chinese substrings (via CJK bigrams/unigrams),
 * camelCase/snake_case code identifiers, and file paths all match reliably.
 */
export function normalizeForFts(text: string): string {
  const tokens: string[] = [];

  for (const match of text.matchAll(IDENTIFIER_REGEX)) {
    const raw = match[0];
    if (!raw) continue;
    const lower = raw.toLowerCase();
    tokens.push(lower);
    const splitParts = raw
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[^A-Za-z0-9]+/)
      .map((p) => p.toLowerCase())
      .filter((p) => p.length > 0);
    if (splitParts.length > 1) {
      tokens.push(...splitParts);
    }
  }

  for (const match of text.matchAll(CJK_RUN_REGEX)) {
    const run = match[0];
    if (!run) continue;
    const chars = Array.from(run);
    if (chars.length === 1) {
      tokens.push(run);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      tokens.push(`${chars[i]}${chars[i + 1]}`);
    }
    // Include single characters for short runs so 1-char terms can still match.
    if (chars.length <= 4) {
      tokens.push(...chars);
    }
  }

  return tokens.join(" ");
}

/** Builds a safe FTS5 MATCH query from arbitrary user text (never throws syntax errors). */
export function buildFtsQuery(query: string): string | null {
  const normalized = normalizeForFts(query);
  if (!normalized) {
    return null;
  }
  const unique = [...new Set(normalized.split(/\s+/).filter((t) => t.length > 0))].slice(0, 24);
  if (unique.length === 0) {
    return null;
  }
  return unique.map((t) => `"${t.replaceAll('"', '""')}"`).join(" OR ");
}

export type DocumentHeading = {
  level: number;
  title: string;
  breadcrumb: string;
  startLine: number;
  endLine: number;
};

/**
 * Extracts Markdown heading structure (ignoring headings inside fenced code blocks)
 * with exact 1-based start/end line ranges for Agentic document navigation.
 */
export function extractMarkdownHeadings(content: string): DocumentHeading[] {
  const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const raw: Array<{ level: number; title: string; breadcrumb: string; startLine: number }> = [];
  const stack: Array<{ level: number; title: string }> = [];

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch?.[1]) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0] ?? "`";
        fenceLen = marker.length;
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed === marker) {
        inFence = false;
        continue;
      }
    }
    if (inFence) continue;

    const match = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (match?.[1] && match[2]) {
      const level = match[1].length;
      const title = match[2].trim();
      while (stack.length > 0) {
        const top = stack.at(-1);
        if (top && top.level >= level) {
          stack.pop();
        } else {
          break;
        }
      }
      stack.push({ level, title });
      raw.push({
        level,
        title,
        breadcrumb: stack.map((h) => h.title).join(" > "),
        startLine: i + 1,
      });
    }
  }

  return raw.map((heading, idx) => {
    let endLine = lines.length;
    for (let next = idx + 1; next < raw.length; next += 1) {
      const candidate = raw[next];
      if (candidate && candidate.level <= heading.level) {
        endLine = candidate.startLine - 1;
        break;
      }
    }
    return {
      ...heading,
      endLine: Math.max(heading.startLine, endLine),
    };
  });
}

/** Finds the best matching Markdown section range by title or breadcrumb substring. */
export function findMarkdownSectionRange(
  content: string,
  sectionQuery: string,
): DocumentHeading | null {
  const needle = sectionQuery.trim().toLowerCase();
  if (!needle) return null;
  const headings = extractMarkdownHeadings(content);
  const exact = headings.find(
    (h) => h.title.toLowerCase() === needle || h.breadcrumb.toLowerCase() === needle,
  );
  if (exact) return exact;
  return (
    headings.find(
      (h) => h.title.toLowerCase().includes(needle) || h.breadcrumb.toLowerCase().includes(needle),
    ) ?? null
  );
}
