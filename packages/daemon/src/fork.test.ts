import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { ChatRuntimeManager } from "./chat/chat-runtime.js";
import { headAt } from "./chat/fork.js";
import { startDaemon } from "./index.js";
import { registeredFixture } from "./chat/registered-fixture.js";
import { runGit } from "./git/run-git.js";

it("forks an earlier reply while the source runs, then forks the dirty worktree again", async () => {
  const root = await mkdtemp(join(tmpdir(), "fork-api-"));
  const homeDir = join(root, "home");
  const source = join(root, "source");
  await mkdir(source);
  const daemon = await startDaemon({
    homeDir,
    config: { host: "127.0.0.1", port: 0 },
    autoDiscoverDefaultAccounts: false,
  });
  async function call(path: string, body?: object) {
    const res = await fetch(`http://127.0.0.1:${daemon.port}/api/${path}`, {
      headers: { "content-type": "application/json" },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    const data = await res.json();
    expect(res.ok, JSON.stringify(data)).toBe(true);
    return data;
  }
  try {
    const script = join(homeDir, "fixture.mjs");
    await writeFile(script, registeredFixture.replace('"confirm"', '"ask"'));
    const { agents } = await call("custom-agents", {
      name: "Local",
      executable: process.execPath,
      args: [script, "custom-acp"],
      enabled: true,
      env: { TEST_PROVIDER: "yes" },
    });
    const git = async (...args: string[]) => {
      const result = await runGit(source, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        ...args,
      ]);
      expect(result.exitCode, result.stderr).toBe(0);
    };
    await git("init", "-q");
    const file = join(source, "draft");
    const save = async (version: string) => {
      await writeFile(file, version);
      await git("add", "draft");
      await git("commit", "-m", "test(fork): save " + version);
    };
    await save("first");
    const { workspace } = await call("workspaces", { cwd: source });
    const { session } = await call("chat/sessions", { workspaceId: workspace.id, provider: agents[0].id });
    const chat = "chat/sessions/" + session.sessionId;
    await call(chat + "/turns", { prompt: "keep" });
    await vi.waitFor(async () => expect((await call(chat)).session.status).toBe("idle"), { timeout: 5000 });
    const messageId = (await call(chat)).session.messages[1].id;
    await save("second");
    await writeFile(file, "unsaved");
    await call(chat + "/turns", { prompt: "hang" });
    const fork = async (url: string) => {
      const preview = await call(url + "/fork-preview", { messageId });
      expect(preview.fallback).toBe(false);
      const body = { messageId, preview, requestId: crypto.randomUUID() };
      if (url === chat) {
        const fail = vi.spyOn(ChatRuntimeManager.prototype, "createSession").mockRejectedValueOnce(new Error("disk full"));
        try {
          const response = await fetch(`http://127.0.0.1:${daemon.port}/api/${url}/fork`, {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
          });
          expect(response.status).toBe(409);
          expect(fail).toHaveBeenCalledOnce();
        } finally { fail.mockRestore(); }
      }
      const child = (await call(url + "/fork", body)).session;
      if (url === chat) expect((await call("workspaces")).workspaces).toHaveLength(2);
      expect((await call(url + "/fork", body)).session.sessionId).toBe(child.sessionId);
      expect(child.messages).toHaveLength(2);
      expect(await readFile(join(child.cwd, "draft"), "utf8")).toBe("first");
      return child;
    };
    const child = await fork(chat);
    await writeFile(join(child.cwd, "draft"), "fork");
    const nested = await fork("chat/sessions/" + child.sessionId);
    expect(new Set([source, child.cwd, nested.cwd]).size).toBe(3);
    expect(await readFile(file, "utf8")).toBe("unsaved");
    expect(await readFile(join(child.cwd, "draft"), "utf8")).toBe("fork");
    expect((await call(chat)).session.status).toBe("running");
  } finally {
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

it("resolves headAt across unborn, loose, packed, detached, and worktree repositories", async () => {
  const root = await mkdtemp(join(tmpdir(), "head-at-"));
  const repo = join(root, "repo");
  const wt = join(root, "wt");
  await mkdir(repo);
  const git = async (cwd: string, ...args: string[]) => {
    const result = await runGit(cwd, [
      "-c", "user.name=Test",
      "-c", "user.email=test@example.org",
      ...args,
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  try {
    await git(repo, "init", "-q");
    expect(await headAt(repo)).toBeUndefined();

    await writeFile(join(repo, "a.txt"), "one");
    await git(repo, "add", "a.txt");
    await git(repo, "commit", "-m", "test: initial commit");
    const firstSha = await git(repo, "rev-parse", "HEAD");
    expect(await headAt(repo)).toBe(firstSha);

    await git(repo, "pack-refs", "--all", "--prune");
    expect(await headAt(repo)).toBe(firstSha);

    await git(repo, "worktree", "add", "-q", "-b", "feature", wt);
    expect(await headAt(wt)).toBe(firstSha);

    await git(wt, "checkout", "-q", "--detach", firstSha);
    expect(await headAt(wt)).toBe(firstSha);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
