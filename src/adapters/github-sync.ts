import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  extractDocumentText,
  isIndexableTextContent,
  isRepositoryProseDoc,
  MAX_INDEXABLE_FILE_BYTES,
  shouldIndexRepositoryPath,
} from "../knowledge/documents";
import type {
  GrepMatch,
  GrepOptions,
  GrepResult,
  ReadRepoFileResult,
  RepositorySyncPort,
  RepositorySyncResult,
  SyncedFile,
} from "../ports/repository-sync";

const execFileAsync = promisify(execFile);

const MAX_LIST_FILES = 200;
const DEFAULT_MAX_GREP_MATCHES = 40;
const MAX_GREP_LINE_CHARS = 240;
const MAX_READ_LINES = 150;

export type GitRepositorySyncOptions = {
  cloneRoot: string;
  githubToken?: string;
  resolveCloneUrl?: (repository: string) => string;
};

export function createGitRepositorySync(options: GitRepositorySyncOptions): RepositorySyncPort {
  const resolveUrl =
    options.resolveCloneUrl ?? ((repository: string) => `https://github.com/${repository}.git`);

  const secrets: string[] = [];
  // Never prompt for credentials: a background sync would hang forever.
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (options.githubToken) {
    const basicAuth = Buffer.from(`x-access-token:${options.githubToken}`).toString("base64");
    secrets.push(options.githubToken, basicAuth);
    // Passed through the environment rather than argv so it is not visible in `ps` or in
    // Node's "Command failed" errors, and is never written into the clone's .git/config.
    gitEnv.GIT_CONFIG_COUNT = "1";
    gitEnv.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
    gitEnv.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basicAuth}`;
  }

  function repoPaths(repository: string): { repoDir: string; shaMarkerPath: string } {
    const safeDirName = repository.replace(/[^a-zA-Z0-9._-]/g, "_");
    return {
      repoDir: join(options.cloneRoot, safeDirName),
      shaMarkerPath: join(options.cloneRoot, `${safeDirName}.last_sha`),
    };
  }

  async function git(args: string[], cwd?: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync("git", args, {
        cwd,
        env: gitEnv,
        maxBuffer: 10 * 1024 * 1024,
      });
      return stdout.trim();
    } catch (error) {
      // Rethrow without the original error, whose cmd/stack could carry credentials.
      const stderr =
        typeof error === "object" && error !== null && "stderr" in error
          ? String(error.stderr).trim()
          : String(error);
      const redacted = secrets.reduce((text, secret) => text.replaceAll(secret, "***"), stderr);
      throw new Error(`git ${args[0]} failed: ${redacted}`);
    }
  }

  async function getBranch(repoDir: string): Promise<string> {
    return (await git(["rev-parse", "--abbrev-ref", "HEAD"], repoDir)) || "main";
  }

  function ensureClonedRepo(repository: string): string {
    const { repoDir } = repoPaths(repository);
    if (!existsSync(join(repoDir, ".git"))) {
      throw new Error(`Repository ${repository} is not synced locally yet.`);
    }
    return repoDir;
  }

  return {
    async sync(
      repository: string,
      syncOptions: { deferMarkerCommit?: boolean } = {},
    ): Promise<RepositorySyncResult> {
      mkdirSync(options.cloneRoot, { recursive: true });
      const { repoDir, shaMarkerPath } = repoPaths(repository);

      if (!existsSync(join(repoDir, ".git"))) {
        await git(["clone", "--quiet", resolveUrl(repository), repoDir]);
      } else {
        const currentBranch = await getBranch(repoDir);
        await git(["fetch", "--quiet", "--prune", "origin"], repoDir);
        try {
          await git(["reset", "--hard", `origin/${currentBranch}`], repoDir);
        } catch {
          await git(["pull", "--ff-only", "--quiet"], repoDir);
        }
      }

      const branch = await getBranch(repoDir);
      const headSha = await git(["rev-parse", "HEAD"], repoDir);
      const prevSha = existsSync(shaMarkerPath) ? readFileSync(shaMarkerPath, "utf8").trim() : null;

      const changedPaths = new Set<string>();
      const deletedFiles: string[] = [];

      // Only prose docs (.md/.txt/.pdf) are returned for vector/FTS indexing; source code stays
      // on disk in the local clone and is queried directly via grep/list/read tools.
      let usedIncrementalDiff = false;
      if (prevSha && prevSha !== headSha) {
        try {
          const diff = await git(["diff", "--name-status", prevSha, headSha], repoDir);
          usedIncrementalDiff = true;
          for (const line of diff.split("\n")) {
            if (!line.trim()) {
              continue;
            }
            const parts = line.split("\t");
            const status = parts[0] ?? "";
            if (status.startsWith("R") && parts[1] && parts[2]) {
              deletedFiles.push(parts[1]);
              if (isRepositoryProseDoc(parts[2])) {
                changedPaths.add(parts[2]);
              }
            } else if (status === "D" && parts[1]) {
              deletedFiles.push(parts[1]);
            } else if (parts[1] && isRepositoryProseDoc(parts[1])) {
              changedPaths.add(parts[1]);
            }
          }
        } catch {
          // prevSha may no longer exist after a remote force-push; fall back to full file listing.
          usedIncrementalDiff = false;
        }
      }

      if (!prevSha || (prevSha !== headSha && !usedIncrementalDiff)) {
        const listed = await git(["ls-files"], repoDir);
        for (const line of listed.split("\n")) {
          const path = line.trim();
          if (path && isRepositoryProseDoc(path)) {
            changedPaths.add(path);
          }
        }
      }

      const changedFiles: SyncedFile[] = [];
      for (const relPath of changedPaths) {
        const fullPath = join(repoDir, relPath);
        if (!existsSync(fullPath)) {
          continue;
        }
        const buffer = readFileSync(fullPath);
        if (buffer.byteLength > MAX_INDEXABLE_FILE_BYTES) {
          continue;
        }
        const content = extractDocumentText(relPath, buffer);
        if (!isIndexableTextContent(content)) {
          continue;
        }
        changedFiles.push({
          path: relPath,
          content,
        });
      }

      const commitSyncState = () => {
        writeFileSync(shaMarkerPath, headSha, "utf8");
      };
      if (!syncOptions.deferMarkerCommit) {
        commitSyncState();
      }

      return { branch, changedFiles, deletedFiles, commitSyncState };
    },

    removeClone(repository: string) {
      const { repoDir, shaMarkerPath } = repoPaths(repository);
      if (existsSync(repoDir)) {
        rmSync(repoDir, { recursive: true, force: true });
      }
      if (existsSync(shaMarkerPath)) {
        rmSync(shaMarkerPath, { force: true });
      }
    },

    async listFiles(repository: string, pathPrefix?: string) {
      const repoDir = ensureClonedRepo(repository);
      const branch = await getBranch(repoDir);
      const listed = await git(["ls-files"], repoDir);
      const prefix = pathPrefix?.trim().replace(/\\/g, "/").replace(/^\/+/, "") ?? "";
      const all: string[] = [];
      for (const raw of listed.split("\n")) {
        const relPath = raw.trim();
        if (!relPath || !shouldIndexRepositoryPath(relPath)) {
          continue;
        }
        if (prefix && !relPath.startsWith(prefix)) {
          continue;
        }
        all.push(relPath);
      }
      const truncated = all.length > MAX_LIST_FILES;
      return {
        branch,
        files: truncated ? all.slice(0, MAX_LIST_FILES) : all,
        truncated,
      };
    },

    async grep(
      repository: string,
      query: string,
      grepOptions: GrepOptions = {},
    ): Promise<GrepResult> {
      const repoDir = ensureClonedRepo(repository);
      const branch = await getBranch(repoDir);
      const pattern = query.trim();
      if (!pattern) {
        return { branch, matches: [], truncated: false };
      }

      const maxMatches = Math.min(
        Math.max(grepOptions.maxMatches ?? DEFAULT_MAX_GREP_MATCHES, 1),
        100,
      );
      const args = [
        "grep",
        "-n",
        "-I",
        "--no-color",
        "-i",
        grepOptions.isRegex ? "-E" : "-F",
        "-e",
        pattern,
        "--",
      ];
      const prefix = grepOptions.pathPrefix?.trim().replace(/\\/g, "/").replace(/^\/+/, "");
      if (prefix && !prefix.includes("..")) {
        args.push(prefix);
      }

      let stdout = "";
      try {
        const res = await execFileAsync("git", args, {
          cwd: repoDir,
          env: gitEnv,
          maxBuffer: 10 * 1024 * 1024,
        });
        stdout = res.stdout;
      } catch (error) {
        // git grep exits with status 1 when no lines match.
        const exitCode =
          typeof error === "object" && error !== null && "code" in error ? error.code : null;
        if (exitCode === 1) {
          return { branch, matches: [], truncated: false };
        }
        const stderr =
          typeof error === "object" && error !== null && "stderr" in error
            ? String(error.stderr).trim()
            : String(error);
        const redacted = secrets.reduce((text, secret) => text.replaceAll(secret, "***"), stderr);
        throw new Error(`git grep failed: ${redacted}`);
      }

      const matches: GrepMatch[] = [];
      let truncated = false;
      for (const rawLine of stdout.split("\n")) {
        if (!rawLine) continue;
        const firstColon = rawLine.indexOf(":");
        if (firstColon <= 0) continue;
        const secondColon = rawLine.indexOf(":", firstColon + 1);
        if (secondColon <= firstColon + 1) continue;

        const relPath = rawLine.slice(0, firstColon);
        if (!shouldIndexRepositoryPath(relPath)) {
          continue;
        }
        const lineNum = Number.parseInt(rawLine.slice(firstColon + 1, secondColon), 10);
        if (!Number.isInteger(lineNum) || lineNum <= 0) {
          continue;
        }
        let text = rawLine.slice(secondColon + 1).trimEnd();
        if (text.length > MAX_GREP_LINE_CHARS) {
          text = `${text.slice(0, MAX_GREP_LINE_CHARS)}...`;
        }
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
        matches.push({
          repository,
          branch,
          path: relPath,
          line: lineNum,
          text,
        });
      }

      return { branch, matches, truncated };
    },

    async readFile(
      repository: string,
      filePath: string,
      readOptions: { startLine?: number; endLine?: number } = {},
    ): Promise<ReadRepoFileResult> {
      const repoDir = ensureClonedRepo(repository);
      const branch = await getBranch(repoDir);
      const cleaned = filePath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
      if (!cleaned || cleaned.startsWith(".git/") || cleaned === ".git") {
        throw new Error(`Invalid repository file path: ${filePath}`);
      }

      const rootResolved = resolve(repoDir);
      const targetResolved = resolve(rootResolved, cleaned);
      if (!targetResolved.startsWith(`${rootResolved}${sep}`)) {
        throw new Error(`Path escapes repository root: ${filePath}`);
      }
      if (!existsSync(targetResolved) || !statSync(targetResolved).isFile()) {
        throw new Error(`File not found in ${repository}: ${cleaned}`);
      }

      const buffer = readFileSync(targetResolved);
      if (buffer.byteLength > MAX_INDEXABLE_FILE_BYTES) {
        throw new Error(`File too large to read directly: ${cleaned}`);
      }
      const rawText = extractDocumentText(cleaned, buffer);
      if (rawText.includes("\0")) {
        throw new Error(`Binary file cannot be read as text: ${cleaned}`);
      }

      const lines = rawText.replace(/\r\n/g, "\n").split("\n");
      const totalLines = lines.length;
      const startLine = Math.max(1, Math.min(Math.floor(readOptions.startLine ?? 1), totalLines));
      const requestedEnd =
        readOptions.endLine !== undefined
          ? Math.floor(readOptions.endLine)
          : startLine + MAX_READ_LINES - 1;
      const endLine = Math.max(
        startLine,
        Math.min(requestedEnd, startLine + MAX_READ_LINES - 1, totalLines),
      );

      const numbered = lines
        .slice(startLine - 1, endLine)
        .map((line, idx) => `${startLine + idx} | ${line}`)
        .join("\n");

      return {
        repository,
        branch,
        path: cleaned,
        startLine,
        endLine,
        totalLines,
        content: numbered,
      };
    },
  };
}
