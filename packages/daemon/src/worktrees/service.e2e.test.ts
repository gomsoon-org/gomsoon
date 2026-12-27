/**
 * Worktree workspaces through a running daemon: the HTTP routes and the agent tools, with a fake
 * Claude and real git on throwaway repositories.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ProviderConfigSchema, type ChatSessionState, type WorkspaceRecord } from "@gomsoon/protocol";
import { startDaemon, type RunningDaemon } from "../index.js";
import {
  commit,
  git,
  makeSandbox,
  shimGit,
  useTestGitConfig,
  write,
  type Sandbox,
} from "./test-support.js";

/**
 * `WRITE <file> <text>` writes in the chat's folder once `<file>.go` exists beside the sandbox,
 * `HOLD` never answers, and `TOOL {"name":…,"args":…}` calls an agent tool.
 */
const FAKE_CLAUDE = `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
const argv = process.argv.slice(2);
const at = argv.indexOf("--mcp-config");
const server = at >= 0 ? JSON.parse(argv[at + 1]).mcpServers.gomsoon : null;
const out = (m) => console.log(JSON.stringify(m));
const reply = (text) => {
  out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  out({ type: "result", subtype: "success", is_error: false });
};
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  if (argv.includes("--no-session-persistence")) {
    const account = process.env.CLAUDE_CONFIG_DIR ?? "default";
    appendFileSync(fileURLToPath(import.meta.url) + ".requests", JSON.stringify({ account, line, tools: !!process.env.GOMSOON_MCP_TOKEN }) + "\\n");
    if (line.includes("fix the login page")) out({branch:"fix-login", title:"Fix login"});
    else if (line.includes("another login")) out({title:"Review login"});
    else process.exitCode = 1;
    return;
  }
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const prompt = msg.message.content;
  if (prompt.startsWith("TOOL ")) {
    const { name, args } = JSON.parse(prompt.slice(5));
    const authorization = server.headers.Authorization.replace("\${GOMSOON_MCP_TOKEN}", process.env.GOMSOON_MCP_TOKEN);
    const res = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = await res.text();
    const data = body.startsWith("{") ? body : body.split("\\n").find((l) => l.startsWith("data: ")).slice(6);
    const answer = JSON.parse(data);
    return reply(JSON.stringify(answer.result ?? answer.error));
  }
  if (prompt.startsWith("WRITE ")) {
    const [, gate, file, ...text] = prompt.split(" ");
    const timer = setInterval(() => {
      if (!existsSync(gate)) return;
      clearInterval(timer);
      writeFileSync(file, text.join(" ") + "\\n");
      reply("written");
    }, 20);
    return;
  }
  if (prompt !== "HOLD") reply("claude says: " + prompt);
});
`;

let restoreEnv: () => void;
let sandbox: Sandbox;
let daemon: RunningDaemon;
let home: string;
let shop: string;

beforeAll(() => {
  restoreEnv = useTestGitConfig();
});
afterAll(() => restoreEnv());

async function boot(): Promise<RunningDaemon> {
  const cli = join(sandbox.dir, "fake-claude.mjs");
  writeFileSync(cli, FAKE_CLAUDE);
  chmodSync(cli, 0o755);
  return startDaemon({
    homeDir: home,
    autoDiscoverDefaultAccounts: false,
    accountRoots: { homeDir: join(sandbox.dir, "userhome") },
    scannerRoots: {
      claudeDir: join(sandbox.dir, "claude"),
      codexDir: join(sandbox.dir, "codex"),
      geminiDir: join(sandbox.dir, "gemini"),
    },
    config: {
      port: 0,
      catalogRefreshTimeoutMs: 3_000,
      providers: { claude: ProviderConfigSchema.parse({ command: cli }) },
    },
  });
}

const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as any };
};

beforeEach(async () => {
  sandbox = makeSandbox();
  home = join(sandbox.dir, "home");
  daemon = await boot();
  shop = (await api("POST", "/api/workspaces", { cwd: sandbox.repo })).body.workspace.id;
});
afterEach(async () => {
  await daemon.close();
  sandbox.remove();
});

async function newWorktree(name?: string, extra: Record<string, unknown> = {}): Promise<WorkspaceRecord> {
  const res = await api("POST", `/api/workspaces/${shop}/worktrees`, {
    branch: { kind: "new", ...(name ? { name } : {}), ...extra },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.workspace;
}

const listed = async (): Promise<WorkspaceRecord[]> =>
  (await api("GET", "/api/workspaces")).body.workspaces;

async function waitFor<T>(probe: () => Promise<T | undefined | false>, label: string, timeout = 10_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function chatIn(workspaceId: string): Promise<string> {
  const res = await api("POST", "/api/chat/sessions", { workspaceId, provider: "claude", mode: "auto" });
  return res.body.session.sessionId;
}
const session = async (id: string): Promise<ChatSessionState> =>
  (await api("GET", `/api/chat/sessions/${id}`)).body.session;
const say = async (id: string, prompt: string) =>
  expect((await api("POST", `/api/chat/sessions/${id}/turns`, { prompt })).status).toBe(202);
const idle = (id: string) => waitFor(async () => (await session(id)).status === "idle", "the turn");

async function callTool(caller: string, name: string, args: unknown = {}) {
  await idle(caller);
  const prompt = `TOOL ${JSON.stringify({ name, args })}`;
  await say(caller, prompt);
  const answer = await waitFor(async () => {
    const { messages } = await session(caller);
    const at = messages.findLastIndex((m) => m.text === prompt);
    const reply = messages[at + 1];
    return reply && !reply.streaming && reply.text;
  }, `${name} to answer`);
  const parsed = JSON.parse(answer) as { isError?: boolean; content: Array<{ text: string }> };
  const text = parsed.content[0]!.text;
  return { isError: parsed.isError === true, text, data: parsed.isError ? null : JSON.parse(text) };
}

const removal = async (id: string) => (await api("GET", `/api/workspaces/${id}/removal`)).body;
const archive = (id: string, body: unknown = {}) => api("POST", `/api/workspaces/${id}/archive`, body);

describe("worktree workspaces", () => {
  it("uses the main folder only for the draft that selected it", async () => {
    const draft = async () => (await api("POST", "/api/chat/sessions", {
      workspaceId: shop, provider: "claude", newWorktreeOnSend: true,
    })).body.session.sessionId;
    const id = await draft();
    const turns = `/api/chat/sessions/${id}/turns`;
    const gate = join(sandbox.dir, "start");
    writeFileSync(gate, "");
    const send = (workspaceId: string) => api("POST", turns, {
      prompt: `WRITE ${gate} here.txt main`, firstFolder: { target: "main", workspaceId },
    });
    expect((await send("another-workspace")).status).toBe(409);
    expect((await session(id)).newWorktreeOnSend).toBe(true);
    expect((await send(shop)).status).toBe(202);
    await idle(id);
    expect(readFileSync(join(sandbox.repo, "here.txt"), "utf8")).toBe("main\n");
    expect((await session(id)).newWorktreeOnSend).toBeUndefined();
    expect((await send(shop)).status).toBe(409);
    await say(id, "continue");
    await idle(id);
    expect((await session(id)).workspaceId).toBe(shop);
    expect(await listed()).toHaveLength(1);
    expect((await session(await draft())).newWorktreeOnSend).toBe(true);
  }, 25_000);

  it("waits for the first valid message and runs both turns in one new worktree", async () => {
    const draft = async () => (await api("POST", "/api/chat/sessions", {
      workspaceId: shop, provider: "claude", newWorktreeOnSend: true,
    })).body.session.sessionId;
    const before = git(sandbox.repo, "worktree", "list", "--porcelain");
    const abandoned = await draft();
    const id = await draft();
    const turns = `/api/chat/sessions/${id}/turns`;
    expect((await api("POST", turns, { prompt: "   " })).status).toBe(400);
    expect(git(sandbox.repo, "worktree", "list", "--porcelain")).toBe(before);
    await daemon.close();
    daemon = await boot();
    expect((await session(id)).newWorktreeOnSend).toBe(true);
    expect(await listed()).toHaveLength(1);

    const restoreGit = shimGit(sandbox.dir, "worktree add", "exit 1");
    try {
      expect((await api("POST", turns, { prompt: "try" })).status).toBe(409);
      expect((await session(id)).messages).toEqual([]);
      expect((await session(id)).newWorktreeOnSend).toBe(true);
      expect(await listed()).toHaveLength(1);
    } finally {
      restoreGit();
    }

    const gate = join(sandbox.dir, "go");
    writeFileSync(gate, "");
    const send = () => api("POST", turns, { prompt: `WRITE ${gate} first.txt test`, firstFolder: { target: "worktree", workspaceId: shop } });
    const responses = await Promise.all([send(), send()]);
    expect(responses.map(r => r.status).sort()).toEqual([202, 409]);
    await idle(id);
    const first = await session(id);
    expect(first.workspaceId).not.toBe(shop);
    expect(first.projectId).toBe(first.workspaceId);
    expect(first.newWorktreeOnSend).toBeUndefined();
    expect(readFileSync(join(first.cwd, "first.txt"), "utf8")).toBe("test\n");
    expect(existsSync(join(sandbox.repo, "first.txt"))).toBe(false);
    await say(id, "continue");
    await idle(id);
    expect((await session(id)).workspaceId).toBe(first.workspaceId);
    expect((await session(abandoned)).workspaceId).toBe(shop);
    expect(await listed()).toHaveLength(2);
  }, 25_000);

  it("lets two agents change the same file at once in separate worktrees", async () => {
    const [one, two] = [await newWorktree("feat/one"), await newWorktree("feat/two")];
    expect([one.git?.branch, two.git?.branch]).toEqual(["feat/one", "feat/two"]);
    expect(one.git?.repositoryId).toBe((await listed())[0]!.git?.repositoryId);

    const gate = join(sandbox.dir, "go");
    const [first, second] = [await chatIn(one.id), await chatIn(two.id)];
    await say(first, `WRITE ${gate} cart.ts from the first agent`);
    await say(second, `WRITE ${gate} cart.ts from the second agent`);
    await waitFor(async () => {
      const states = [await session(first), await session(second)];
      return states.every((s) => s.status === "running");
    }, "both turns to run");
    writeFileSync(gate, "");
    await Promise.all([idle(first), idle(second)]);

    expect(readFileSync(join(one.cwd, "cart.ts"), "utf8")).toBe("from the first agent\n");
    expect(readFileSync(join(two.cwd, "cart.ts"), "utf8")).toBe("from the second agent\n");
    expect(git(sandbox.repo, "status", "--porcelain").trim()).toBe("");
  }, 30_000);

  it("renames the suggested branch from the first chat and keeps the checkout in place", async () => {
    const made = await newWorktree(undefined, { suggestedName: "quiet-seoul" });
    expect(made.git?.branch).toBe("quiet-seoul");
    await daemon.close();
    const now = new Date().toISOString();
    const accounts = ["first", "backup"].map((id) => ({
      id, provider: "claude", kind: "isolated", label: id, createdAt: now, updatedAt: now,
    }));
    write(home, "accounts.json", JSON.stringify({ version: 1, providers: { claude: { provider: "claude", accounts } } }));
    daemon = await boot();
    const first = await chatIn(made.id);
    await say(first, "fix the login page");
    await idle(first);
    await waitFor(async () => {
      const current = (await listed()).find((w) => w.id === made.id);
      return current?.git?.branch === "fix-login" && current.name === "fix-login";
    }, "rename");
    expect((await listed()).find((w) => w.id === made.id)?.name).toBe("fix-login");
    expect(git(made.cwd, "branch", "--show-current").trim()).toBe("fix-login");
    expect(git(made.cwd, "branch", "--list", "quiet-seoul")).toBe("");
    expect((await session(first)).messages.at(-1)?.text).toBe("claude says: fix the login page");
    const next = await chatIn(made.id);
    await say(next, "another login");
    await idle(next);
    await waitFor(async () => (await session(next)).title === "Review login", "next title");
    expect((await session(first)).title).toBe("Fix login");
    const requests = readFileSync(join(sandbox.dir, "fake-claude.mjs.requests"), "utf8").trim().split("\n");
    expect(requests).toHaveLength(2);
    expect((await session(first)).activeAccountId).toBe("first");
    expect(JSON.parse(requests[0]!)).toEqual({
      line: expect.stringContaining("fix the login page"),
      account: join(home, "accounts", "claude", "first"),
      tools: false,
    });
  }, 25_000);

  it("does not retry a failed naming request on a later chat after restart", async () => {
    const made = await newWorktree();
    const chat = await chatIn(made.id);
    await say(chat, "name generation fails");
    await idle(chat);
    const log = join(sandbox.dir, "fake-claude.mjs.requests");
    await waitFor(async () => existsSync(log), "first request");
    await daemon.close();
    daemon = await boot();
    const later = await chatIn(made.id);
    await say(later, "fix the login page");
    await idle(later);
    expect((await listed()).find((w) => w.id === made.id)?.pendingBranch).toBeUndefined();
    expect(git(made.cwd, "branch", "--show-current").trim()).toBe(made.git?.branch);
    await waitFor(async () => (await session(later)).title === "Fix login", "title only");
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
  }, 20_000);

  it("never submits a typed name for replacement even if it looks generated", async () => {
    const made = await newWorktree("quiet-seoul");
    const chat = await chatIn(made.id);
    await say(chat, "fix login");
    await idle(chat);
    await daemon.close();
    daemon = await boot();
    expect((await listed()).find((w) => w.id === made.id)?.pendingBranch).toBeUndefined();
    expect(git(made.cwd, "branch", "--show-current").trim()).toBe("quiet-seoul");
  });

  it("names a branch when none is given", async () => {
    const made = await newWorktree();
    expect(made.git?.branch).toMatch(/^[a-z]+-[a-z]+$/);
    expect(made.name).toBe(made.git?.branch);
    expect(made.cwd.startsWith(join(realpathSync(home), "worktrees") + "/")).toBe(true);
    const options = await api("GET", `/api/workspaces/${made.id}/worktrees`);
    expect(options.body.suggestedName).toMatch(/^[a-z]+-[a-z]+$/);
    expect(options.body.local).not.toContain(options.body.suggestedName);
  });

  it.each([
    ["uncommitted work", (folder: string) => write(folder, "idea.md", "mine\n"), { untracked: ["idea.md"] }],
    ["an unpushed commit", (folder: string) => commit(folder, "cart.ts", "mine\n", "my commit"), {
      commits: { count: 1, subjects: ["my commit"] },
    }],
  ])("does not remove %s without confirmation", async (_name, work, shown) => {
    const made = await newWorktree("topic");
    work(made.cwd);

    const refused = await archive(made.id);
    expect(refused.status).toBe(409);
    expect(refused.body.removal).toMatchObject({ removesFolder: true, ...shown });
    expect(existsSync(made.cwd)).toBe(true);
    expect((await listed()).map((w) => w.id)).toContain(made.id);

    // A confirmation of something else does not count.
    write(made.cwd, "later.md", "newer\n");
    expect((await archive(made.id, { confirm: refused.body.removal.confirmation })).status).toBe(409);
    expect(existsSync(join(made.cwd, "later.md"))).toBe(true);

    const confirm = (await removal(made.id)).confirmation;
    expect((await archive(made.id, { confirm })).body).toMatchObject({ removedFolder: true });
    expect(existsSync(made.cwd)).toBe(false);
    expect((await listed()).map((w) => w.id)).toEqual([shop]);
    expect(git(sandbox.repo, "branch", "--list", "topic").trim()).toBe("topic");
  });

  it("removes a worktree with nothing to lose straight away", async () => {
    const made = await newWorktree("topic");
    write(made.cwd, ".env", "KEY=1\n");
    const session1 = await chatIn(made.id);
    expect((await archive(made.id)).body).toMatchObject({ status: "archived", removedFolder: true });
    expect(existsSync(made.cwd)).toBe(false);
    const chats = (await api("GET", "/api/chat/sessions")).body.sessions as ChatSessionState[];
    expect(chats.map((s) => s.sessionId)).not.toContain(session1);
  });

  it("asks before stopping a running agent and terminal, then stops them", async () => {
    const made = await newWorktree("topic");
    const busy = await chatIn(made.id);
    await say(busy, "HOLD");
    const terminal = await api("POST", "/api/terminals", { workspaceId: made.id });
    expect(terminal.status).toBe(201);

    const refused = await archive(made.id);
    expect(refused.status).toBe(409);
    expect(refused.body.removal).toMatchObject({ runningChats: 1, runningTerminals: 1, chats: 1 });
    expect((await session(busy)).status).toBe("running");

    const done = await archive(made.id, { confirm: refused.body.removal.confirmation });
    expect(done.body).toMatchObject({ removedFolder: true });
    expect(daemon.listTerminals(made.id)).toEqual([]);
    expect(existsSync(made.cwd)).toBe(false);
  }, 30_000);

  it("starts nothing new in a folder while it is being removed", async () => {
    const made = await newWorktree("topic");
    const chat = await chatIn(made.id);
    const started = join(sandbox.dir, "removing");
    const undo = shimGit(sandbox.dir, "worktree remove", `touch '${started}'; sleep 1`);
    try {
      const confirm = (await removal(made.id)).confirmation;
      const removing = archive(made.id, { confirm });
      await waitFor(async () => existsSync(started), "git to start removing");

      const attempts = await Promise.all([
        api("POST", "/api/terminals", { workspaceId: made.id }),
        api("POST", `/api/chat/sessions/${chat}/turns`, { prompt: "HOLD" }),
        api("POST", "/api/chat/sessions", { workspaceId: made.id, provider: "claude" }),
        api("POST", "/api/workspaces", { cwd: made.cwd }),
      ]);
      expect(attempts.map((a) => a.status)).toEqual([400, 409, 404, 400]);
      // Still listed, so that quitting now would not lose sight of the folder.
      expect((await listed()).map((w) => w.id)).toContain(made.id);
      // And that must not read as done.
      expect((await api("GET", `/api/workspaces/${made.id}/removal`)).status).toBe(409);
      expect(existsSync(made.cwd), "the attempts came too late to show anything").toBe(true);
      expect((await removing).body).toMatchObject({ removedFolder: true });
      expect((await listed()).map((w) => w.id)).not.toContain(made.id);
      expect(daemon.listTerminals(made.id)).toEqual([]);
    } finally {
      undo();
    }
  }, 30_000);

  it("does not archive a worktree that is still being set up", async () => {
    write(sandbox.repo, ".worktreeinclude", ".env\n");
    write(sandbox.repo, ".env", "KEY=1\n");
    const undo = shimGit(sandbox.dir, "ls-files -z --others", "sleep 1");
    try {
      const creating = api("POST", `/api/workspaces/${shop}/worktrees`, {
        branch: { kind: "new", name: "topic" },
      });
      const id = await waitFor(
        async () => (await listed()).find((w) => w.name === "topic")?.id,
        "the workspace to be listed",
      );
      expect((await archive(id)).status).toBe(409);
      expect((await creating).status).toBe(201);
    } finally {
      undo();
    }
  }, 30_000);

  it("says so when a listed file could not be copied, and keeps the worktree", async () => {
    write(sandbox.repo, ".worktreeinclude", ".env\n");
    write(sandbox.repo, ".env", "KEY=1\n");
    const undo = shimGit(sandbox.dir, "ls-files -z --others", "exit 128");
    try {
      const res = await api("POST", `/api/workspaces/${shop}/worktrees`, {
        branch: { kind: "new", name: "topic" },
      });
      expect(res.status).toBe(201);
      expect(res.body.warnings.join()).toContain("not copied");
      expect((await listed()).map((w) => w.id)).toContain(res.body.workspace.id);
    } finally {
      undo();
    }
  });

  it("leaves no worktree or branch behind when the workspace cannot be recorded", async () => {
    // A folder where the list is kept makes saving it fail.
    rmSync(join(home, "workspaces.json"));
    mkdirSync(join(home, "workspaces.json", "in-the-way"), { recursive: true });
    const res = await api("POST", `/api/workspaces/${shop}/worktrees`, {
      branch: { kind: "new", name: "topic" },
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(git(sandbox.repo, "worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(git(sandbox.repo, "branch", "--list", "topic").trim()).toBe("");
    const folders = readdirSync(join(home, "worktrees"));
    expect(folders.flatMap((folder) => readdirSync(join(home, "worktrees", folder)))).toEqual([]);
  });

  it("starts setup commands once when allowed twice at once", async () => {
    commit(sandbox.repo, "gomsoon.json", JSON.stringify({ worktree: { setup: "sleep 30" } }));
    git(sandbox.repo, "push", "-q", "origin", "main");
    const first = await api("POST", `/api/workspaces/${shop}/worktrees`, {
      branch: { kind: "new", name: "one" },
    });
    const { id } = first.body.workspace;
    const decision = { hash: first.body.setup.hash, run: true };
    const answers = await Promise.all([
      api("POST", `/api/workspaces/${id}/setup`, decision),
      api("POST", `/api/workspaces/${id}/setup`, decision),
    ]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(daemon.listTerminals(id)).toHaveLength(1);
  });

  it("explains a branch whose worktree folder was deleted", async () => {
    const outside = join(sandbox.dir, "by-hand");
    git(sandbox.repo, "worktree", "add", "-q", "-b", "by-hand", outside);
    rmSync(outside, { recursive: true });
    const res = await api("POST", `/api/workspaces/${shop}/worktrees`, {
      branch: { kind: "existing", name: "by-hand" },
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain("git worktree prune");
  });

  it("leaves the terminals of a plain folder alone", async () => {
    expect((await api("POST", "/api/terminals", { workspaceId: shop })).status).toBe(201);
    expect(await removal(shop)).toMatchObject({ runningTerminals: 0, needsConfirmation: false });
    expect((await archive(shop)).status).toBe(200);
    expect(daemon.listTerminals(shop)).toHaveLength(1);
  });

  it("keeps the name of a workspace an agent only reopens", async () => {
    const made = await newWorktree("topic");
    const caller = await chatIn(shop);
    const again = await callTool(caller, "create_workspace", {
      worktree: true,
      existingBranch: "topic",
      name: "Renamed",
    });
    expect(again.isError, again.text).toBe(false);
    expect((await listed()).find((w) => w.id === made.id)?.name).toBe("topic");
  }, 30_000);

  it("counts and stops what still runs in a folder that was taken off the list", async () => {
    const made = await newWorktree("topic");
    mkdirSync(join(made.cwd, "web"));
    const sub = (await api("POST", "/api/workspaces", { cwd: join(made.cwd, "web") })).body.workspace;
    const chat = await chatIn(sub.id);
    expect((await archive(sub.id)).status).toBe(200);
    // Its chat and a terminal can still be started again.
    await say(chat, "HOLD");
    expect((await api("POST", "/api/terminals", { workspaceId: sub.id })).status).toBe(201);

    const refused = await archive(made.id);
    expect(refused.status).toBe(409);
    expect(refused.body.removal).toMatchObject({ runningChats: 1, runningTerminals: 1 });
    await archive(made.id, { confirm: refused.body.removal.confirmation });
    expect(existsSync(made.cwd)).toBe(false);
    expect(daemon.listTerminals(sub.id)).toEqual([]);
    const chats = (await api("GET", "/api/chat/sessions")).body.sessions as ChatSessionState[];
    expect(chats.map((s) => s.sessionId)).not.toContain(chat);
  }, 30_000);

  it("opens a worktree made elsewhere and never removes it", async () => {
    const outside = join(sandbox.dir, "by-hand");
    git(sandbox.repo, "worktree", "add", "-q", "-b", "by-hand", outside);
    const options = (await api("GET", `/api/workspaces/${shop}/worktrees`)).body;
    expect(options.worktrees).toEqual([{ path: outside, branch: "by-hand" }]);

    const opened = (await api("POST", "/api/workspaces", { cwd: outside })).body.workspace;
    const archived = await chatIn(opened.id);
    expect(await removal(opened.id)).toMatchObject({ removesFolder: false, needsConfirmation: false });
    expect((await archive(opened.id)).body).toMatchObject({ removedFolder: false });
    expect(existsSync(join(outside, "cart.ts"))).toBe(true);
    expect((await listed()).map((w) => w.id)).toEqual([shop]);
    expect((await api("GET", "/api/archived-workspaces")).body.workspaces[0].sessionIds).toEqual([archived]);
    expect((await api("POST", `/api/workspaces/${opened.id}/restore`, {})).status).toBe(200);
    expect((await listed()).some(w => w.cwd === outside)).toBe(true);
  });

  it("opens the folder that already has the branch instead of making another", async () => {
    const made = await newWorktree("topic");
    const again = await api("POST", `/api/workspaces/${shop}/worktrees`, {
      branch: { kind: "existing", name: "topic" },
    });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ created: false, workspace: { id: made.id } });
  });

  it("keeps a folder it cannot account for and only takes it off the list", async () => {
    const made = await newWorktree("topic");
    git(sandbox.repo, "worktree", "lock", made.cwd);
    const refused = await archive(made.id);
    expect(refused.body.removal).toMatchObject({ removesFolder: false, needsConfirmation: true });
    expect(refused.body.removal.keptReason).toContain("locked");
    const done = await archive(made.id, { confirm: refused.body.removal.confirmation });
    expect(done.body).toMatchObject({ removedFolder: false });
    expect(existsSync(join(made.cwd, "cart.ts"))).toBe(true);
  });

  it("follows the branch checked out in a workspace", async () => {
    const made = await newWorktree("topic");
    git(made.cwd, "checkout", "-q", "-b", "moved");
    expect((await listed()).find((w) => w.id === made.id)?.git?.branch).toBe("moved");
  });

  it("still knows its worktrees after a restart", async () => {
    const made = await newWorktree("topic");
    await daemon.close();
    daemon = await boot();
    expect(await removal(made.id)).toMatchObject({ removesFolder: true, needsConfirmation: false });
  });

  it("lets agents skip invalid cleanup config but never treats it as approved", async () => {
    commit(sandbox.repo, "gomsoon.json", JSON.stringify({ worktree: { teardown: 42 } }));
    git(sandbox.repo, "push", "-q", "origin", "main");
    const { id } = await newWorktree("invalid");
    const shown = await removal(id);
    expect(shown.teardown.error).toContain("Cannot read cleanup commands");
    expect((await archive(id, { confirm: shown.confirmation, teardown: "run" })).status).toBe(409);
    const answer = await callTool(await chatIn(shop), "archive_workspace", { workspaceId: id });
    expect(answer.data).toMatchObject({ archived: true, removedFolder: true });
  });

  it("asks before cleanup, remembers only that list and lets agents skip unknown commands", async () => {
    const command = 'echo "$GOMSOON_BRANCH_NAME" >> "$GOMSOON_SOURCE_CHECKOUT_PATH/log"';
    const config = (teardown: string) => JSON.stringify({ worktree: { teardown } });
    const log = join(sandbox.repo, "log");
    commit(sandbox.repo, "gomsoon.json", config(command));
    git(sandbox.repo, "push", "-q", "origin", "main");
    const caller = await chatIn(shop);
    const byAgent = (workspaceId: string) => callTool(caller, "archive_workspace", { workspaceId });
    const unknown = await newWorktree("unknown");
    expect((await byAgent(unknown.id)).data.removedFolder).toBe(true);
    expect(existsSync(log)).toBe(false);

    const first = await newWorktree("first");
    const shown = await removal(first.id);
    expect(shown).toMatchObject({ needsConfirmation: true, teardown: { commands: [command] } });
    const allow = { confirm: shown.confirmation, teardown: "run" };
    expect((await archive(first.id, { confirm: shown.confirmation })).status).toBe(409);
    write(first.cwd, "gomsoon.json", config(command + " # changed"));
    expect((await archive(first.id, allow)).status).toBe(409);
    expect(existsSync(log)).toBe(false);
    write(first.cwd, "gomsoon.json", config(command));
    expect((await archive(first.id, allow)).body.removedFolder).toBe(true);
    const second = await newWorktree("second");
    expect((await byAgent(second.id)).data.removedFolder).toBe(true);
    expect(readFileSync(log, "utf8")).toBe("first\nsecond\n");
  }, 30_000);

  it("keeps the folder after a failed command until a fresh explicit skip", async () => {
    const commands = ["exit 7", 'touch "$GOMSOON_SOURCE_CHECKOUT_PATH/late"'];
    commit(sandbox.repo, "gomsoon.json", JSON.stringify({ worktree: { teardown: commands } }));
    git(sandbox.repo, "push", "-q", "origin", "main");
    const { id, cwd } = await newWorktree("failure");
    const confirm = (await removal(id)).confirmation;
    const failed = await archive(id, { confirm, teardown: "run" });
    expect(failed.body.message).toContain("exit 7");
    expect(existsSync(join(sandbox.repo, "late"))).toBe(false);
    expect((await archive(id, { confirm, teardown: "skip" })).status).toBe(409);
    const caller = await chatIn(shop);
    const forced = await callTool(caller, "archive_workspace", { workspaceId: id, force: true });
    expect(forced.isError).toBe(true);
    expect(existsSync(cwd)).toBe(true);
    await daemon.close();
    daemon = await boot();
    const next = await removal(id);
    expect(next.teardown.commands).toEqual(commands);
    expect(next.teardown.error).toContain("exit 7");
    expect((await archive(id, { confirm: next.confirmation, teardown: "skip" })).body.removedFolder).toBe(true);
    expect(existsSync(cwd)).toBe(false);
  }, 30_000);

  it("does not replay successful cleanup if it leaves new work to confirm", async () => {
    const commands = ['echo once >> new-work'];
    commit(sandbox.repo, "gomsoon.json", JSON.stringify({ worktree: { teardown: commands } }));
    git(sandbox.repo, "push", "-q", "origin", "main");
    const { id, cwd } = await newWorktree("new-work");
    const confirm = (await removal(id)).confirmation;
    const decision = { confirm, teardown: "run" };
    expect((await archive(id, decision)).status).toBe(409);
    expect((await archive(id, decision)).status).toBe(409);
    expect(readFileSync(join(cwd, "new-work"), "utf8")).toBe("once\n");
    const next = await removal(id);
    expect(next.untracked).toContain("new-work");
    expect((await archive(id, { confirm: next.confirmation, teardown: "skip" })).status).toBe(200);
  });

  it("asks before running a repository's setup commands, once per list", async () => {
    commit(sandbox.repo, "gomsoon.json", JSON.stringify({ worktree: { setup: ["touch $GOMSOON_WORKTREE_PATH/ready"] } }));
    write(sandbox.repo, ".worktreeinclude", ".env\n");
    write(sandbox.repo, ".env", "KEY=1\n");
    git(sandbox.repo, "push", "-q", "origin", "main");

    const first = await api("POST", `/api/workspaces/${shop}/worktrees`, {
      branch: { kind: "new", name: "one" },
    });
    expect(first.body.setup).toMatchObject({
      status: "needs_approval",
      commands: ["touch $GOMSOON_WORKTREE_PATH/ready"],
    });
    const { cwd, id } = first.body.workspace;
    expect(readFileSync(join(cwd, ".env"), "utf8")).toBe("KEY=1\n");
    expect(existsSync(join(cwd, "ready"))).toBe(false);

    const stale = await api("POST", `/api/workspaces/${id}/setup`, { hash: "other", run: true });
    expect(stale.status).toBe(409);
    const allowed = await api("POST", `/api/workspaces/${id}/setup`, {
      hash: first.body.setup.hash,
      run: true,
    });
    expect(allowed.body.setup.status).toBe("running");
    expect(daemon.listTerminals(id)).toContainEqual(
      expect.objectContaining({ id: allowed.body.setup.terminalId, purpose: "setup" }),
    );
    await waitFor(async () => existsSync(join(cwd, "ready")), "the setup command");

    const second = await api("POST", `/api/workspaces/${shop}/worktrees`, {
      branch: { kind: "new", name: "two" },
    });
    expect(second.body.setup.status).toBe("running");
    await waitFor(async () => existsSync(join(second.body.workspace.cwd, "ready")), "the setup command");

    commit(sandbox.repo, "gomsoon.json", JSON.stringify({ worktree: { setup: "touch other" } }));
    const third = await api("POST", `/api/workspaces/${shop}/worktrees`, {
      branch: { kind: "new", name: "three", base: "main" },
    });
    expect(third.body.setup).toMatchObject({ status: "needs_approval", commands: ["touch other"] });
  }, 30_000);

  it("lets an agent make a worktree, and refuses to delete its work unless forced", async () => {
    const caller = await chatIn(shop);
    const made = await callTool(caller, "create_workspace", { worktree: true, branch: "agent/task" });
    expect(made.data.workspace).toMatchObject({ branch: "agent/task", worktree: true });
    const { id, path } = made.data.workspace;
    expect((await callTool(caller, "list_workspaces")).text).toContain("agent/task");

    write(path, "idea.md", "mine\n");
    const refused = await callTool(caller, "archive_workspace", { workspaceId: id });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("1 untracked file");
    expect(existsSync(join(path, "idea.md"))).toBe(true);

    const forced = await callTool(caller, "archive_workspace", { workspaceId: id, force: true });
    expect(forced.data).toMatchObject({ archived: true, removedFolder: true });
    expect(existsSync(path)).toBe(false);
  }, 30_000);

  it("does not let an agent remove a worktree it cannot account for, even forced", async () => {
    const made = await newWorktree("topic");
    git(sandbox.repo, "worktree", "lock", made.cwd);
    const caller = await chatIn(shop);
    const forced = await callTool(caller, "archive_workspace", { workspaceId: made.id, force: true });
    expect(forced.data).toMatchObject({ removedFolder: false });
    expect(existsSync(join(made.cwd, "cart.ts"))).toBe(true);
  }, 30_000);

  it("tells a schedule whose folder was removed", async () => {
    const made = await newWorktree("topic");
    const planned = await api("POST", "/api/schedules", {
      prompt: "Report",
      cwd: made.cwd,
      provider: "claude",
      cron: "0 9 1 * *",
      timeZone: "UTC",
    });
    expect(planned.status).toBe(201);
    await archive(made.id);
    const run = await api("POST", `/api/schedules/${planned.body.schedule.id}/run`);
    expect(run.status).toBe(400);
    expect(run.body.message).toContain("Folder not found");
    expect(existsSync(made.cwd)).toBe(false);
  }, 30_000);
});

describe("sidebar archive", () => {
  const action = (name: string, body: object) => api("POST", "/api/archive/" + name, body);
  it("keeps sibling chats, allows undo and restores a cleaned checkout after restart", async () => {
    const tree = await newWorktree("archive-one");
    const first = await chatIn(tree.id);
    const sessionId = await chatIn(tree.id);
    expect((await action("chat", { sessionId: first })).status).toBe(200);
    expect((await session(sessionId)).archivedAt).toBeFalsy();
    expect((await action("chat", { sessionId })).status).toBe(200);
    expect(existsSync(tree.cwd)).toBe(true);
    expect((await action("restore", { sessionId })).status).toBe(200);
    await new Promise(resolve => setTimeout(resolve, 10500));
    expect(existsSync(tree.cwd)).toBe(true);
    await action("chat", { sessionId });
    await daemon.close();
    daemon = await boot();
    await waitFor(async () => !existsSync(tree.cwd), "cleanup after undo window", 25000);
    await daemon.close();
    daemon = await boot();
    expect((await action("restore", { sessionId: first })).status).toBe(200);
    expect(git(tree.cwd, "branch", "--show-current").trim()).toBe("archive-one");
    expect((await session(first)).archivedAt).toBeFalsy();
  }, 60_000);

  it("checks project impact again and protects local files and the main checkout", async () => {
    const tree = await newWorktree("archive-two");
    const sessionId = await chatIn(tree.id);
    const main = await chatIn(shop);
    const workspaceIds = [shop, tree.id];
    const preview = async () => (await action("preview", { workspaceIds })).body;
    const before = await preview();
    expect(before).toMatchObject({ chats: 2, remove: 1 });
    writeFileSync(join(tree.cwd, "private.txt"), "mine");
    expect((await action("remove", { workspaceIds, token: before.token })).status).toBe(409);
    const after = await preview();
    expect(after).toMatchObject({ keep: 1, remove: 0 });
    expect((await action("remove", { workspaceIds, token: after.token })).status).toBe(200);
    expect(await listed()).toHaveLength(0);
    expect(existsSync(sandbox.repo)).toBe(true);
    expect(readFileSync(join(tree.cwd, "private.txt"), "utf8")).toBe("mine");
    expect((await session(main)).archivedAt).toBeTruthy();
    expect((await action("restore", { sessionId })).status).toBe(200);
    expect((await listed()).some(w => w.id === tree.id)).toBe(true);
  });

  it("releases only clean project checkouts and refuses a replacement directory", async () => {
    const clean = await newWorktree("clean");
    const kept = await newWorktree("kept");
    writeFileSync(join(kept.cwd, ".env"), "local");
    const sessionId = await chatIn(clean.id);
    const workspaceIds = [shop, clean.id, kept.id];
    const preview = await action("preview", { workspaceIds });
    expect(preview.body).toMatchObject({ remove: 1, keep: 1 });
    expect((await action("remove", { workspaceIds, token: preview.body.token })).status).toBe(200);
    expect(existsSync(clean.cwd)).toBe(false);
    expect(readFileSync(join(kept.cwd, ".env"), "utf8")).toBe("local");
    mkdirSync(clean.cwd);
    writeFileSync(join(clean.cwd, "other"), "unrelated");
    expect((await action("restore", { sessionId })).status).toBe(409);
    expect(readFileSync(join(clean.cwd, "other"), "utf8")).toBe("unrelated");
    expect((await session(sessionId)).archivedAt).toBeTruthy();
  }, 60_000);

  it("requires consent before stopping a running chat", async () => {
    const sessionId = await chatIn(shop);
    await say(sessionId, "HOLD");
    expect((await action("chat", { sessionId })).status).toBe(409);
    expect((await action("chat", { sessionId, stop: true })).status).toBe(200);
    expect((await session(sessionId)).archivedAt).toBeTruthy();
  });
});
it("browses folders on this host and offers commands and files only for the chosen chat", async () => {
  const root = join(sandbox.dir, "userhome");
  mkdirSync(join(root, "My Projects"), { recursive: true });
  writeFileSync(join(root, "private.txt"), "not a directory");
  const folders = await api("GET", "/api/folders");
  expect(folders.status).toBe(200);
  expect(folders.body.folders).toContain(join(root, "My Projects"));
  expect(folders.body.folders).not.toContain(join(root, "private.txt"));
  expect((await api("GET", "/api/folders?path=relative")).status).toBe(400);
  const added = await api("POST", "/api/workspaces", { cwd: sandbox.repo });
  expect(added.body.workspace.git).toMatchObject({ root: true, linked: false });
  const chat = (await api("POST", "/api/chat/sessions", { workspaceId: shop, provider: "claude" })).body.session;
  const url = "/api/chat/sessions/" + chat.sessionId + "/suggestions?";
  write(root, ".claude/skills/check/SKILL.md", "---\nname: check\ndescription: Run checks\n---\nprivate");
  write(sandbox.repo, ".claude/commands/clean.md", "Do work");
  write(sandbox.repo, ".claude/skills/hidden/SKILL.md", "---\nuser-invocable: false\n---\n");
  write(sandbox.repo, "src/demo file.ts", "private");
  const commands = await api("GET", url + "provider=claude&kind=slash");
  expect(commands.body.items).toEqual([
    { kind: "skill", name: "check", description: "Run checks" },
    { kind: "command", name: "clean" },
  ]);
  expect((await api("GET", url + "provider=codex&kind=slash")).body.items).toEqual([]);
  expect((await api("GET", url + "kind=file&q=demo")).body.items).toEqual([{ kind: "file", name: "src/demo file.ts" }]);
  expect((await api("GET", "/api/chat/sessions/missing/suggestions?kind=file")).status).toBe(404);
});

describe("Archived tasks", () => {
  it("reopens only the conversations archived with the checkout after restart", async () => {
    const made = await newWorktree("restore-topic");
    const separate = await chatIn(made.id);
    await api("POST", `/api/chat/sessions/${separate}/archive`, {});
    const first = await chatIn(made.id);
    await say(first, "hello");
    await idle(first);
    const second = await chatIn(made.id);
    expect((await archive(made.id)).body.removedFolder).toBe(true);
    await daemon.close();
    daemon = await boot();
    const row = (await api("GET", "/api/archived-workspaces")).body.workspaces[0];
    expect(row.sessionIds.sort()).toEqual([first, second].sort());
    expect((await session(first)).messages.length).toBeGreaterThan(0);
    expect(existsSync(made.cwd)).toBe(false);
    const restore = () => api("POST", `/api/workspaces/${made.id}/restore`, {});
    mkdirSync(made.cwd, { recursive: true });
    expect((await restore()).status).toBe(409);
    expect((await session(first)).archivedAt).toBeTruthy();
    rmSync(made.cwd, { recursive: true });
    const restored = await restore();
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(git(made.cwd, "branch", "--show-current").trim()).toBe("restore-topic");
    expect((await session(first)).archivedAt).toBeFalsy();
    expect((await session(second)).archivedAt).toBeFalsy();
    expect((await session(separate)).archivedAt).toBeTruthy();
    expect((await restore()).status).toBe(409);
  }, 30000);
});

it("keeps a missing branch archived and restores the folder alone for an independent chat", async () => {
  const made = await newWorktree("missing-topic");
  const chat = await chatIn(made.id);
  expect((await archive(made.id)).body.removedFolder).toBe(true);
  git(sandbox.repo, "branch", "-D", "missing-topic");
  const path = `/api/workspaces/${made.id}/restore`;
  expect((await api("POST", path, {})).status).toBe(409);
  expect(existsSync(made.cwd)).toBe(false);
  expect((await session(chat)).archivedAt).toBeTruthy();
  git(sandbox.repo, "branch", "missing-topic", "main");
  expect((await api("POST", path + "-folder", {})).status).toBe(200);
  expect((await session(chat)).archivedAt).toBeTruthy();
  expect(existsSync(join(made.cwd, "cart.ts"))).toBe(true);
}, 30000);
