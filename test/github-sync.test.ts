import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGitRepositorySync } from "../src/adapters/github-sync";

const TOKEN = "ghp_secretTokenValue123";
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "per-bot-github-sync-"));
  tempDirs.push(dir);
  return dir;
}

describe("git repository sync", () => {
  it("keeps the GitHub token out of errors when git fails", async () => {
    const base = tempDir();
    const sync = createGitRepositorySync({
      cloneRoot: join(base, "clones"),
      githubToken: TOKEN,
      resolveCloneUrl: () => join(base, "missing-origin"),
    });

    const error = await sync.sync("owner/missing").then(
      () => null,
      (rejection: unknown) => rejection,
    );

    expect(error).toBeInstanceOf(Error);
    const serialized = JSON.stringify(error, Object.getOwnPropertyNames(error));
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain(Buffer.from(`x-access-token:${TOKEN}`).toString("base64"));
    expect((error as Error).message).toContain("git clone failed");
  });

  it("still clones when a token is configured", async () => {
    const base = tempDir();
    const origin = join(base, "origin");
    execFileSync("git", ["init", "-b", "main", origin]);
    execFileSync("git", ["-C", origin, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", origin, "config", "user.name", "Test"]);
    writeFileSync(join(origin, "README.md"), "# Demo\n");
    execFileSync("git", ["-C", origin, "add", "."]);
    execFileSync("git", ["-C", origin, "commit", "-m", "initial"]);

    const sync = createGitRepositorySync({
      cloneRoot: join(base, "clones"),
      githubToken: TOKEN,
      resolveCloneUrl: () => origin,
    });

    const result = await sync.sync("owner/demo");
    expect(result.changedFiles.map((file) => file.path)).toEqual(["README.md"]);
  });

  it("syncs only prose docs for indexing while supporting direct listFiles, grep, and readFile on code", async () => {
    const base = tempDir();
    const origin = join(base, "origin");
    execFileSync("git", ["init", "-b", "main", origin]);
    execFileSync("git", ["-C", origin, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", origin, "config", "user.name", "Test"]);
    writeFileSync(join(origin, "README.md"), "# Demo\n");
    writeFileSync(join(origin, "package-lock.json"), '{"name":"demo","secret":"ignored"}\n');
    writeFileSync(
      join(origin, "index.ts"),
      "export function computeAnswer(x: number) {\n  return x * 42;\n}\n",
    );
    execFileSync("git", ["-C", origin, "add", "."]);
    execFileSync("git", ["-C", origin, "commit", "-m", "initial"]);

    const sync = createGitRepositorySync({
      cloneRoot: join(base, "clones"),
      resolveCloneUrl: () => origin,
    });

    const synced = await sync.sync("owner/demo");
    expect(synced.changedFiles.map((f) => f.path)).toEqual(["README.md"]);

    const listed = await sync.listFiles?.("owner/demo");
    expect(listed?.files).toEqual(["README.md", "index.ts"]);

    const grepRes = await sync.grep?.("owner/demo", "computeAnswer");
    expect(grepRes?.matches).toHaveLength(1);
    expect(grepRes?.matches[0]).toMatchObject({ path: "index.ts", line: 1 });

    // Lockfiles are ignored by grep too.
    const lockGrep = await sync.grep?.("owner/demo", "ignored");
    expect(lockGrep?.matches).toHaveLength(0);

    const readRes = await sync.readFile?.("owner/demo", "index.ts", { startLine: 2, endLine: 3 });
    expect(readRes?.startLine).toBe(2);
    expect(readRes?.endLine).toBe(3);
    expect(readRes?.content).toContain("2 |   return x * 42;");

    await expect(sync.readFile?.("owner/demo", "../secret.txt")).rejects.toThrow(/escapes/);
  });

  it("recovers cleanly from remote force-push and supports deferred sha marker commit", async () => {
    const base = tempDir();
    const origin = join(base, "origin");
    execFileSync("git", ["init", "-b", "main", origin]);
    execFileSync("git", ["-C", origin, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", origin, "config", "user.name", "Test"]);
    writeFileSync(join(origin, "GUIDE.md"), "# Version 1\n");
    execFileSync("git", ["-C", origin, "add", "."]);
    execFileSync("git", ["-C", origin, "commit", "-m", "v1"]);

    const sync = createGitRepositorySync({
      cloneRoot: join(base, "clones"),
      resolveCloneUrl: () => origin,
    });

    // Deferred marker commit: not calling commitSyncState means next sync still sees GUIDE.md.
    const first = await sync.sync("owner/demo", { deferMarkerCommit: true });
    expect(first.changedFiles.map((f) => f.path)).toEqual(["GUIDE.md"]);
    const retry = await sync.sync("owner/demo", { deferMarkerCommit: true });
    expect(retry.changedFiles.map((f) => f.path)).toEqual(["GUIDE.md"]);
    retry.commitSyncState?.();

    // Rewrite history on origin (simulating force-push).
    writeFileSync(join(origin, "GUIDE.md"), "# Version 2 (amended)\n");
    execFileSync("git", ["-C", origin, "add", "."]);
    execFileSync("git", ["-C", origin, "commit", "--amend", "-m", "v2 amended"]);

    const afterForcePush = await sync.sync("owner/demo");
    expect(afterForcePush.changedFiles).toEqual([
      { path: "GUIDE.md", content: "# Version 2 (amended)\n" },
    ]);
  });
});
