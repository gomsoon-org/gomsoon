import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchCommit, latestCommit, parseSource } from "./source.js";

describe("parseSource", () => {
  it.each([
    "owner-a/word-count",
    "github.com/owner-a/word-count",
    "https://github.com/owner-a/word-count",
    "https://github.com/owner-a/word-count.git",
    "https://github.com/owner-a/word-count/",
  ])("reads %j as a GitHub repository", (input) => {
    expect(parseSource(input)).toEqual({
      kind: "github",
      repository: "owner-a/word-count",
      url: "https://github.com/owner-a/word-count.git",
    });
  });

  it("reads an absolute path as a folder", () => {
    expect(parseSource("  /tmp/plugins/word-count ")).toEqual({
      kind: "folder",
      path: "/tmp/plugins/word-count",
    });
  });

  it("expands the home folder", () => {
    expect(parseSource("~/plugins/word-count", "/Users/someone")).toEqual({
      kind: "folder",
      path: "/Users/someone/plugins/word-count",
    });
  });

  it.each([
    "",
    "word-count",
    "./word-count",
    "-x/repo",
    "owner/-x",
    "owner/..",
    "owner/repo/extra",
    "https://example.com/owner/repo",
    "file:///tmp/repo",
    "ext::sh -c id",
  ])("refuses %j", (input) => {
    expect(() => parseSource(input)).toThrow("GitHub owner/repository or a folder path");
  });
});

describe("fetching a plugin repository", () => {
  let dir: string;
  let repo: string;
  let url: string;

  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=t@example.com", ...args], {
      encoding: "utf8",
    }).trim();

  const commit = async (content: string, message: string) => {
    await writeFile(path.join(repo, "plugin.txt"), content);
    git("add", "-A");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };

  beforeEach(async () => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    dir = await mkdtemp(path.join(os.tmpdir(), "gomsoon-plugin-source-"));
    repo = path.join(dir, "repo");
    await mkdir(repo);
    git("init", "-q");
    url = pathToFileURL(repo).href;
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  it("fetches the files of one commit and says which commit it was", async () => {
    const sha = await commit("one", "First version");
    const dest = path.join(dir, "out");
    const fetched = await fetchCommit(url, sha, dest);
    expect(fetched.commit).toBe(sha);
    expect(fetched.subject).toBe("First version");
    expect(Number.isNaN(Date.parse(fetched.committedAt))).toBe(false);
    await expect(readFile(path.join(dest, "plugin.txt"), "utf8")).resolves.toBe("one");
    expect(existsSync(path.join(dest, ".git"))).toBe(false);
  });

  it("keeps the asked commit after the branch moves on", async () => {
    const first = await commit("one", "First");
    const second = await commit("two", "Second");
    await expect(latestCommit(url)).resolves.toBe(second);
    const dest = path.join(dir, "out");
    await expect(fetchCommit(url, first, dest)).resolves.toMatchObject({ commit: first });
    await expect(readFile(path.join(dest, "plugin.txt"), "utf8")).resolves.toBe("one");
  });

  it("does not run the hooks of the Mac's git setup", async () => {
    const sha = await commit("one", "First");
    const hooks = path.join(dir, "hooks");
    const marker = path.join(dir, "hook-ran");
    await mkdir(hooks);
    await writeFile(path.join(hooks, "post-checkout"), `#!/bin/sh\ntouch "${marker}"\n`);
    await chmod(path.join(hooks, "post-checkout"), 0o755);
    const config = path.join(dir, "gitconfig");
    await writeFile(config, `[core]\n\thooksPath = ${hooks}\n`);
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    await fetchCommit(url, sha, path.join(dir, "out"));
    expect(existsSync(marker)).toBe(false);
  });

  it("reads the commit although the Mac's git setup prints signatures", async () => {
    const key = path.join(dir, "key");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    await writeFile(path.join(repo, "plugin.txt"), "one");
    git("add", "-A");
    git("-c", "gpg.format=ssh", "-c", `user.signingkey=${key}`, "commit", "-q", "-S", "-m", "Signed");
    const sha = git("rev-parse", "HEAD");
    const config = path.join(dir, "gitconfig");
    await writeFile(config, "[log]\n\tshowSignature = true\n");
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    await expect(fetchCommit(url, sha, path.join(dir, "out"))).resolves.toMatchObject({ commit: sha, subject: "Signed" });
  });

  it("says what git found wrong, not just its last line", async () => {
    await expect(latestCommit(pathToFileURL(path.join(dir, "missing")).href)).rejects.toThrow(
      /does not appear to be a git repository/,
    );
  });

  it("leaves nothing behind when the fetch fails", async () => {
    await commit("one", "First");
    const dest = path.join(dir, "out");
    await expect(fetchCommit(url, "0".repeat(40), dest)).rejects.toThrow("Could not download");
    expect(existsSync(dest)).toBe(false);
  });

  it("refuses a destination that already exists, and keeps it", async () => {
    const sha = await commit("one", "First");
    const dest = path.join(dir, "out");
    await mkdir(dest);
    await writeFile(path.join(dest, "keep.txt"), "mine");
    await expect(fetchCommit(url, sha, dest)).rejects.toThrow("already exists");
    await expect(readFile(path.join(dest, "keep.txt"), "utf8")).resolves.toBe("mine");
  });

  it("refuses something that is not a full commit id", async () => {
    await expect(fetchCommit(url, "--upload-pack=id", path.join(dir, "out"))).rejects.toThrow(
      "commit id",
    );
  });
});
