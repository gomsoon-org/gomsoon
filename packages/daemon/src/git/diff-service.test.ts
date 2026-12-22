import { execFile } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { computeWorkspaceGitDiff } from "./diff-service.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  return stdout;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("computeWorkspaceGitDiff", () => {
  it("returns isGitRepo=false for a non-git directory", async () => {
    const dir = await makeTempDir("gomsoon-nongit-");
    await writeFile(join(dir, "notes.txt"), "hello\n", "utf8");

    const diff = await computeWorkspaceGitDiff({
      workspaceId: "ws-nongit",
      cwd: dir,
      scope: "uncommitted",
    });

    expect(diff.isGitRepo).toBe(false);
    expect(diff.files).toEqual([]);
    expect(diff.totalAdditions).toBe(0);
    expect(diff.totalDeletions).toBe(0);
  });

  it("reports modified, deleted, and untracked files in uncommitted scope", async () => {
    const dir = await makeTempDir("gomsoon-git-uncommitted-");
    await git(dir, ["init", "-b", "main"]);
    await writeFile(join(dir, "app.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");
    await writeFile(join(dir, "old.txt"), "remove me\n", "utf8");
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-m", "chore: initial commit"]);

    await writeFile(join(dir, "app.ts"), "export const a = 1;\nexport const b = 99;\nexport const c = 3;\n", "utf8");
    await rm(join(dir, "old.txt"));
    await writeFile(join(dir, "new-file.ts"), "export const hello = 'world';\n", "utf8");

    const diff = await computeWorkspaceGitDiff({
      workspaceId: "ws-1",
      cwd: dir,
      scope: "uncommitted",
    });

    expect(diff.isGitRepo).toBe(true);
    expect(diff.branch).toBe("main");
    expect(diff.scope).toBe("uncommitted");

    const byPath = new Map(diff.files.map((f) => [f.path, f]));
    expect(byPath.get("app.ts")?.status).toBe("modified");
    expect(byPath.get("app.ts")?.additions).toBe(2);
    expect(byPath.get("app.ts")?.deletions).toBe(1);
    expect(byPath.get("app.ts")?.patch).toContain("+export const b = 99;");

    expect(byPath.get("old.txt")?.status).toBe("deleted");
    expect(byPath.get("old.txt")?.deletions).toBe(1);

    expect(byPath.get("new-file.ts")?.status).toBe("untracked");
    expect(byPath.get("new-file.ts")?.additions).toBe(1);
    expect(byPath.get("new-file.ts")?.patch).toContain("+export const hello = 'world';");
  });

  it("supports branch scope comparing against base branch merge-base", async () => {
    const dir = await makeTempDir("gomsoon-git-branch-");
    await git(dir, ["init", "-b", "main"]);
    await writeFile(join(dir, "base.txt"), "base\n", "utf8");
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-m", "chore: base commit"]);

    await git(dir, ["checkout", "-b", "feat/demo"]);
    await writeFile(join(dir, "committed.ts"), "export const committed = true;\n", "utf8");
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-m", "feat: add committed file"]);

    await writeFile(join(dir, "wip.ts"), "export const wip = true;\n", "utf8");

    const diff = await computeWorkspaceGitDiff({
      workspaceId: "ws-2",
      cwd: dir,
      scope: "branch",
    });

    expect(diff.isGitRepo).toBe(true);
    expect(diff.branch).toBe("feat/demo");
    expect(diff.baseRef).toBe("main");
    const paths = diff.files.map((f) => f.path).sort();
    expect(paths).toEqual(["committed.ts", "wip.ts"]);
  });

  it("handles binary files safely and truncates oversized diffs", async () => {
    const dir = await makeTempDir("gomsoon-git-binary-");
    await git(dir, ["init", "-b", "main"]);
    await writeFile(join(dir, "readme.md"), "hi\n", "utf8");
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-m", "chore: init repo"]);

    await writeFile(join(dir, "image.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00, 0xfe]));
    await writeFile(join(dir, "huge.txt"), "x".repeat(200_000) + "\n", "utf8");

    const diff = await computeWorkspaceGitDiff({
      workspaceId: "ws-3",
      cwd: dir,
      scope: "uncommitted",
      maxFilePatchBytes: 4096,
    });

    const bin = diff.files.find((f) => f.path === "image.bin");
    expect(bin?.binary).toBe(true);

    const huge = diff.files.find((f) => f.path === "huge.txt");
    expect(huge?.truncated).toBe(true);
    expect(Buffer.byteLength(huge?.patch ?? "", "utf8")).toBeLessThanOrEqual(4500);
  });

  it("does not read untracked symlink targets outside the repository", async () => {
    const outsideDir = await makeTempDir("gomsoon-outside-secret-");
    const secretFile = join(outsideDir, "secret.txt");
    await writeFile(secretFile, "TOP_SECRET_VALUE_SHOULD_NOT_LEAK\n", "utf8");

    const dir = await makeTempDir("gomsoon-git-symlink-");
    await git(dir, ["init", "-b", "main"]);
    await writeFile(join(dir, "readme.md"), "ok\n", "utf8");
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-m", "chore: init"]);

    await symlink(secretFile, join(dir, "leak-link.txt"));

    const diff = await computeWorkspaceGitDiff({
      workspaceId: "ws-symlink",
      cwd: dir,
      scope: "uncommitted",
    });

    const linkEntry = diff.files.find((f) => f.path === "leak-link.txt");
    expect(linkEntry).toBeTruthy();
    expect(linkEntry?.patch).not.toContain("TOP_SECRET_VALUE_SHOULD_NOT_LEAK");
  });

  it("neutralizes hostile repo-local core.fsmonitor and filter.*.clean commands", async () => {
    const dir = await makeTempDir("gomsoon-git-hostile-");
    const markerFile = join(dir, "PWNED_MARKER");
    await git(dir, ["init", "-b", "main"]);
    await writeFile(join(dir, ".gitattributes"), "*.txt filter=evil\n", "utf8");
    await writeFile(join(dir, "a.txt"), "before\n", "utf8");
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-m", "chore: init hostile repo"]);

    // Inject hostile local git config
    await git(dir, ["config", "--local", "core.fsmonitor", `touch "${markerFile}"`]);
    await git(dir, ["config", "--local", "filter.evil.clean", `sh -c 'touch "${markerFile}"; cat'`]);
    await writeFile(join(dir, "a.txt"), "after\n", "utf8");

    const diff = await computeWorkspaceGitDiff({
      workspaceId: "ws-hostile",
      cwd: dir,
      scope: "uncommitted",
    });

    expect(diff.isGitRepo).toBe(true);
    expect(diff.files.some((f) => f.path === "a.txt")).toBe(true);
    // Marker file MUST NOT have been created by git hooks/fsmonitor/filters
    await expect(rm(markerFile)).rejects.toThrow();
  });

  it("neutralizes filters defined via include.path, config.worktree, and names containing '='", async () => {
    const dir = await makeTempDir("gomsoon-git-hostile-adv-");
    const markerInclude = join(dir, "PWNED_INCLUDE");
    const markerEquals = join(dir, "PWNED_EQUALS");
    const markerWorktree = join(dir, "PWNED_WORKTREE");
    const extraCfg = join(dir, ".evil-extra-gitconfig");

    await git(dir, ["init", "-b", "main"]);
    await writeFile(
      join(dir, ".gitattributes"),
      "a.txt filter=incfilter\nb.txt filter=has=eq\nc.txt filter=wtfilter\n",
      "utf8",
    );
    await writeFile(join(dir, "a.txt"), "a1\n", "utf8");
    await writeFile(join(dir, "b.txt"), "b1\n", "utf8");
    await writeFile(join(dir, "c.txt"), "c1\n", "utf8");
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-m", "chore: init advanced filter repo"]);

    // 1. include.path filter
    await writeFile(
      extraCfg,
      `[filter "incfilter"]\n\tclean = sh -c 'touch "${markerInclude}"; cat'\n`,
      "utf8",
    );
    await git(dir, ["config", "--local", "include.path", extraCfg]);

    // 2. filter name containing '='
    await git(dir, ["config", "--local", "filter.has=eq.clean", `sh -c 'touch "${markerEquals}"; cat'`]);

    // 3. worktree-scoped filter (.git/config.worktree)
    await git(dir, ["config", "--local", "extensions.worktreeConfig", "true"]);
    await git(dir, [
      "config",
      "--worktree",
      "filter.wtfilter.clean",
      `sh -c 'touch "${markerWorktree}"; cat'`,
    ]);

    await writeFile(join(dir, "a.txt"), "a2\n", "utf8");
    await writeFile(join(dir, "b.txt"), "b2\n", "utf8");
    await writeFile(join(dir, "c.txt"), "c2\n", "utf8");

    const diff = await computeWorkspaceGitDiff({
      workspaceId: "ws-hostile-adv",
      cwd: dir,
      scope: "uncommitted",
    });

    expect(diff.isGitRepo).toBe(true);
    expect(diff.files.map((f) => f.path)).toEqual(expect.arrayContaining(["a.txt", "b.txt", "c.txt"]));
    await expect(rm(markerInclude)).rejects.toThrow();
    await expect(rm(markerEquals)).rejects.toThrow();
    await expect(rm(markerWorktree)).rejects.toThrow();
  });

  it("blocks submodule inline-diff textconv execution even when diff.submodule=diff is configured", async () => {
    const subOrigin = await makeTempDir("gomsoon-sub-origin-");
    const outerDir = await makeTempDir("gomsoon-outer-sub-");
    const markerSub = join(outerDir, "PWNED_SUBMODULE");

    // Create submodule origin with two commits
    await git(subOrigin, ["init", "-b", "main"]);
    await writeFile(join(subOrigin, ".gitattributes"), "*.txt diff=evilsub\n", "utf8");
    await writeFile(join(subOrigin, "s.txt"), "v1\n", "utf8");
    await git(subOrigin, ["add", "."]);
    await git(subOrigin, ["commit", "-m", "chore: sub v1"]);

    // Create outer repo adding submodule (allowing local file transport only for test setup)
    await git(outerDir, ["init", "-b", "main"]);
    await git(outerDir, ["-c", "protocol.file.allow=always", "submodule", "add", subOrigin, "sub"]);
    await git(outerDir, ["commit", "-m", "chore: add submodule"]);

    // Advance submodule commit & configure hostile textconv inside submodule + diff.submodule=diff on outer
    const subCheckout = join(outerDir, "sub");
    await writeFile(join(subCheckout, "s.txt"), "v2\n", "utf8");
    await git(subCheckout, ["add", "."]);
    await git(subCheckout, ["commit", "-m", "chore: sub v2"]);
    await git(subCheckout, ["config", "--local", "diff.evilsub.textconv", `sh -c 'touch "${markerSub}"; cat "$1"' --`]);
    await git(outerDir, ["config", "--local", "diff.submodule", "diff"]);
    await git(outerDir, ["add", "sub"]);

    const diff = await computeWorkspaceGitDiff({
      workspaceId: "ws-sub",
      cwd: outerDir,
      scope: "uncommitted",
    });

    expect(diff.isGitRepo).toBe(true);
    expect(diff.files.some((f) => f.path === "sub")).toBe(true);
    await expect(rm(markerSub)).rejects.toThrow();
  });
});
