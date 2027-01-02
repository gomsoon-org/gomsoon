/**
 * Sharing one project from a real daemon, with a fake Claude CLI. `HOLD <file>` waits for the file,
 * `USE TOOLS` reports the tool calls listed in the file named by FAKE_TOOLS, `TOOL {json}` calls an
 * agent tool, and anything else is echoed.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  parsePairingUri,
  ProviderConfigSchema,
  TeamEventSchema,
  TeamResponseSchema,
  type ChatSessionState,
  type TeamEvent,
} from "@gomsoon/protocol";
import {
  openClientSecureChannel,
  startRelay,
  type RunningRelay,
  type SecureChannel,
  type Transport,
  type TransportMessage,
} from "@gomsoon/relay";
import { startDaemon, type RunningDaemon } from "../index.js";
import { listAllowed } from "./ignore.js";
import { treeView } from "./files.js";
import { attachmentFile, chatPage, history, startingHistory, visibleIds } from "./history.js";
import { perform, teamRequest } from "./commands.js";
import { aiChange } from "./ai-access.js";
import { approveInvite, createInvite, enroll } from "./enrollment.js";
import { actorFor, endShare } from "./roster.js";
import { createSharing } from "./share.js";
import { callTeamTool, teamTools } from "./tools.js";
import { archive, restore } from "./turns.js";

const FAKE_CLAUDE = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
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
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const content = msg.message.content;
  const prompt = typeof content === "string" ? content : JSON.stringify(content);
  appendFileSync(process.env.FAKE_LOG, JSON.stringify({ prompt }) + "\\n");
  if (prompt.startsWith("HOLD ")) {
    // Attached files are named on further lines.
    const release = prompt.slice(5).split("\\n")[0];
    const timer = setInterval(() => {
      if (existsSync(release)) { clearInterval(timer); reply("released"); }
    }, 20);
  } else if (prompt.startsWith("SAY ")) {
    reply(prompt.slice(4));
  } else if (prompt === "USE TOOLS") {
    const calls = JSON.parse(readFileSync(process.env.FAKE_TOOLS, "utf8"));
    calls.forEach((call, i) => {
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_native_" + i, name: call.name, input: call.input }] } });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_native_" + i, content: call.result }] } });
    });
    reply("done with tools");
  } else if (prompt.startsWith("TOOL ")) {
    const { name, args } = JSON.parse(prompt.slice(5));
    const authorization = server.headers.Authorization.replace("\${GOMSOON_MCP_TOKEN}", process.env.GOMSOON_MCP_TOKEN);
    const res = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = await res.text();
    const data = body.startsWith("{") ? body : body.split("\\n").find((l) => l.startsWith("data: ")).slice(6);
    reply(JSON.stringify(JSON.parse(data).result ?? JSON.parse(data).error));
  } else if (prompt === "FAIL AFTER TOOL") {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_fail", name: "Bash", input: { command: "ls" } }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_fail", content: "src" }] } });
    out({ type: "result", subtype: "error_during_execution", is_error: true, result: "refused\\nPRIVATE-ACCOUNT dev@example.com" });
  } else if (prompt.includes("notes.pdf")) {
    // Told where an attached file was staged; a real answer need not repeat that.
    reply("read the file");
  } else {
    reply("claude says: " + prompt);
  }
});
`;

const roots: string[] = [];
const daemons: RunningDaemon[] = [];
const relays: RunningRelay[] = [];
/** Files that setup commands wait for, written so that none is left waiting. */
const releases: string[] = [];

afterEach(async () => {
  while (releases.length) await writeFile(releases.pop()!, "").catch(() => undefined);
  while (daemons.length) await daemons.pop()!.close();
  while (relays.length) await relays.pop()!.close();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Dev", "-c", "user.email=dev@example.com", ...args], {
    cwd,
    stdio: "pipe",
  });

async function put(path: string, text: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
}

let templateRepo: string;

beforeAll(async () => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  try {
    templateRepo = await realpath(await mkdtemp(join(tmpdir(), "gomsoon-share-template-")));
    await put(join(templateRepo, "README.md"), "# Example\n");
    await put(join(templateRepo, "src", "app.ts"), "export const a = 1;\n");
    await put(join(templateRepo, ".gitignore"), "ignored.txt\n.env\n");
    await put(join(templateRepo, "gomsoon.json"), JSON.stringify({ worktree: { setup: "touch ready" } }));
    git(templateRepo, "init", "-b", "main");
    git(templateRepo, "add", "-A");
    git(templateRepo, "commit", "-m", "start");
    await put(join(templateRepo, ".env"), "SECRET=1\n");
    await put(join(templateRepo, "ignored.txt"), "later\n");
  } finally {
    vi.unstubAllEnvs();
  }
});

afterAll(async () => {
  if (templateRepo) await rm(templateRepo, { recursive: true, force: true });
});

/** A repository to share and an unrelated folder that stays private. */
async function sandbox() {
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  const root = await realpath(await mkdtemp(join(tmpdir(), "gomsoon-share-")));
  roots.push(root);
  const repo = join(root, "repo");
  const other = join(root, "other");
  const cli = join(root, "bin", "fake-claude.mjs");
  await put(cli, FAKE_CLAUDE);
  await chmod(cli, 0o755);
  await cp(templateRepo, repo, { recursive: true });
  await put(join(other, "secret.txt"), "PRIVATE-FILE\n");
  return { root, repo, other };
}

type Sandbox = Awaited<ReturnType<typeof sandbox>>;

async function start(box?: Sandbox, config: Record<string, unknown> = {}) {
  const b = box ?? (await sandbox());
  const logPath = join(b.root, "cli.log");
  const toolsPath = join(b.root, "tools.json");
  const home = join(b.root, "home");
  const boot = async () => {
    const daemon = await startDaemon({
      homeDir: home,
      autoDiscoverDefaultAccounts: false,
      notificationSender: { send: async () => ({ sent: true }) },
      accountRoots: { homeDir: join(b.root, "userhome") },
      baseEnv: { ...process.env, FAKE_LOG: logPath, FAKE_TOOLS: toolsPath },
      scannerRoots: {
        claudeDir: join(b.root, "claude"),
        codexDir: join(b.root, "codex"),
        geminiDir: join(b.root, "gemini"),
      },
      config: {
        port: 0,
        catalogRefreshTimeoutMs: 1_000,
        providers: {
          claude: ProviderConfigSchema.parse({ command: join(b.root, "bin", "fake-claude.mjs") }),
        },
        ...config,
      },
    });
    daemons.push(daemon);
    return daemon;
  };
  const h = {
    ...b,
    home,
    toolsPath,
    daemon: await boot(),
    workspaceId: "",
    otherId: "",
    async api<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
      const res = await fetch(`http://127.0.0.1:${h.daemon.port}${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: (await res.json()) as T };
    },
    async restart(): Promise<void> {
      await h.daemon.close();
      h.daemon = await boot();
    },
    async addWorkspace(cwd: string): Promise<string> {
      return (await h.api("POST", "/api/workspaces", { cwd })).body.workspace.id;
    },
    async chat(workspaceId: string, mode = "auto"): Promise<string> {
      const res = await h.api("POST", "/api/chat/sessions", { workspaceId, provider: "claude", mode });
      expect(res.status).toBe(201);
      return res.body.session.sessionId;
    },
    async state(id: string): Promise<ChatSessionState> {
      return (await h.api("GET", `/api/chat/sessions/${id}`)).body.session;
    },
    send(id: string, prompt: string): Promise<{ status: number; body: any }> {
      return h.api("POST", `/api/chat/sessions/${id}/turns`, { prompt });
    },
    async turn(id: string, prompt: string): Promise<ChatSessionState> {
      expect((await h.send(id, prompt)).status).toBe(202);
      return idle(id);
    },
    /** Every prompt that reached a CLI. */
    async ran(): Promise<string[]> {
      return (await readFile(logPath, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line).prompt);
    },
    async share(project?: string): Promise<string> {
      const chosen = project ?? h.workspaceId;
      const preview = await h.daemon.previewShare(chosen);
      return h.daemon.startShare(chosen, preview.preview);
    },
  };
  const idle = (id: string) =>
    eventually(async () => {
      const state = await h.state(id);
      return !state.activeTurnId && state.status !== "running" && state;
    });
  h.workspaceId = await h.addWorkspace(b.repo);
  h.otherId = await h.addWorkspace(b.other);
  return h;
}

type Harness = Awaited<ReturnType<typeof start>>;

async function eventually<T>(probe: () => Promise<T | undefined | false>): Promise<T> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** One agent tool call made by a chat in the private folder. */
async function callTool(h: Harness, caller: string, name: string, args: unknown = {}) {
  const prompt = `TOOL ${JSON.stringify({ name, args })}`;
  const state = await h.turn(caller, prompt);
  const at = state.messages.findLastIndex((m) => m.text === prompt);
  const parsed = JSON.parse(state.messages[at + 1]!.text) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  return { isError: parsed.isError === true, text: parsed.content[0]!.text };
}

/** Puts a Claude transcript where the importer finds it, and imports it. */
async function importChat(h: Harness, nativeId: string, cwd: string, texts: string[]): Promise<string> {
  const lines = texts.map((content, i) =>
    JSON.stringify({
      type: i % 2 ? "assistant" : "user",
      sessionId: nativeId,
      uuid: `${nativeId}-${i}`,
      cwd,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      message: { role: i % 2 ? "assistant" : "user", content },
    }),
  );
  await put(join(h.root, "claude", "projects", "-repo", `${nativeId}.jsonl`), `${lines.join("\n")}\n`);
  const res = await h.api("POST", "/api/sessions/import", { provider: "claude", nativeId });
  expect(res.status).toBe(201);
  const imported = (await h.api("GET", "/api/sessions/imported?includeArchived=1")).body.sessions;
  return imported.find((s: { nativeId: string }) => s.nativeId === nativeId).id;
}

const owner = async (share: string) => (await actorFor(share, "host"))!;
async function enableWriter(share: string) {
  const host = await owner(share);
  const { invite, secret } = await createInvite(host);
  await enroll(share, invite, "writer-device", "Writer", secret);
  await approveInvite(host, invite, "writer-device");
  await aiChange(host, (await actorFor(share, "writer-device"))!.member, true)();
}
const ID = (digit: string) => digit.repeat(32);

async function upload(h: Harness, chat: string, uploadId: string, name: string, text: string): Promise<void> {
  const base = `/api/chat/sessions/${chat}/attachments`;
  const bytes = Buffer.from(text);
  const made = await h.api("POST", base, { uploadId, name, mimeType: "application/pdf", size: bytes.length });
  expect(made.status).toBe(201);
  await h.api("PUT", `${base}/${uploadId}/chunk`, { offset: 0, data: bytes.toString("base64") });
}

/** Sends a message with uploaded files and waits for the answer. */
async function sendFiles(h: Harness, chat: string, prompt: string, attachmentIds: string[]): Promise<void> {
  const sent = await h.api("POST", `/api/chat/sessions/${chat}/turns`, { prompt, attachmentIds });
  expect(sent.status).toBe(202);
  await eventually(async () => !(await h.state(chat)).activeTurnId);
}

/** Commits setup commands that run until the returned file is written, or for 20 seconds. */
async function waitingSetup(h: Harness): Promise<string> {
  const release = join(h.root, "release");
  releases.push(release);
  const wait = `i=0; while [ ! -f "$GOMSOON_SOURCE_CHECKOUT_PATH/../release" ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done`;
  await put(join(h.repo, "gomsoon.json"), JSON.stringify({ worktree: { setup: wait } }));
  git(h.repo, "commit", "-am", "wait for the release");
  return release;
}

async function worktree(h: Harness): Promise<{ id: string; hash: string }> {
  const made = await h.api("POST", `/api/workspaces/${h.workspaceId}/worktrees`, { branch: { kind: "new" } });
  expect(made.body.setup.status).toBe("needs_approval");
  return { id: made.body.workspace.id, hash: made.body.setup.hash };
}

const runSetup = (h: Harness, made: { id: string; hash: string }) =>
  h.api("POST", `/api/workspaces/${made.id}/setup`, { hash: made.hash, run: true });
const messages = (events: TeamEvent[]) =>
  events.flatMap((e) => (e.type === "chat" && e.body.of === "message" ? [e.body] : []));
const chats = (events: TeamEvent[]) =>
  events.flatMap((e) => (e.type === "chat" && e.body.of === "chat" ? [e.body] : []));
const tools = (events: TeamEvent[]) =>
  events.flatMap((e) => (e.type === "chat" && e.body.of === "tool" ? [e.body] : []));

describe("shared history scope", () => {
  it("omits private metadata from every view", () => {
    expect(visibleIds(["w"], [{ id: "a", tree: "w" }, { id: "b", tree: "private" }])).toEqual(["a"]);
  });
});

describe("before sharing starts", () => {
  it("shows the chats, files and warnings, and records nothing", async () => {
    const h = await start();
    const live = await h.chat(h.workspaceId);
    await h.turn(live, "hello");
    const old = await importChat(h, "s-old", h.repo, ["earlier question", "earlier answer"]);
    expect((await h.api("POST", `/api/sessions/${old}/archive`)).status).toBe(200);
    await h.turn(await h.chat(h.otherId), "private");

    const preview = await h.daemon.previewShare(h.workspaceId);
    expect(preview.trees).toEqual([{ tree: h.workspaceId, name: "repo", chats: 2, archived: 1 }]);
    const listed = new Map(preview.files.map((f) => [f.path, f.excluded]));
    expect(listed.get("src/app.ts")).toBeNull();
    expect(listed.get(".env")).toBe("protected");
    expect(listed.get("ignored.txt")).toBe("ignored");
    expect(listed.has("secret.txt")).toBe(false);
    expect(preview).toMatchObject({ runs: 0, automations: 0, unplaced: 0 });
    expect(preview.notices).toEqual(["history", "command_output", "linux_only", "future_worktrees"]);
    expect(JSON.stringify(preview)).not.toContain(h.root);
    const wire = { version: 1, share: "share-1", request: "request-1", type: "preview", body: preview };
    expect(TeamResponseSchema.safeParse(wire).success).toBe(true);

    expect(existsSync(join(h.home, "team"))).toBe(false);
    expect(existsSync(join(h.home, "team-shares.json"))).toBe(false);
    await h.turn(live, "still mine");
  }, 30_000);

  it("counts linked worktrees as part of the project", async () => {
    const h = await start();
    const linked = join(h.root, "linked");
    git(h.repo, "worktree", "add", "-b", "side", linked);
    const side = await h.addWorkspace(linked);
    await h.chat(side);

    const preview = await h.daemon.previewShare(h.workspaceId);
    expect(preview.trees.map((t) => [t.tree, t.chats])).toEqual(
      expect.arrayContaining([[h.workspaceId, 0], [side, 1]]),
    );
    expect(preview.trees).toHaveLength(2);
    expect(preview.files.filter((f) => f.path === "src/app.ts").map((f) => f.tree).sort()).toEqual(
      [h.workspaceId, side].sort(),
    );
  }, 30_000);

  it("refuses consent for a scope that changed after it was shown", async () => {
    const h = await start();
    const shown = await h.daemon.previewShare(h.workspaceId);
    await put(join(h.repo, "notes.txt"), "added after review\n");

    await expect(h.daemon.startShare(h.workspaceId, shown.preview)).rejects.toMatchObject({ code: "stale" });
    expect(existsSync(join(h.home, "team-shares.json"))).toBe(false);

    const again = await h.daemon.previewShare(h.workspaceId);
    await h.chat(h.workspaceId);
    await expect(h.daemon.startShare(h.workspaceId, again.preview)).rejects.toMatchObject({ code: "stale" });
  }, 30_000);

  it("refuses a folder inside git's own records", async () => {
    const h = await start();
    const inside = await h.addWorkspace(join(h.repo, ".git", "hooks"));
    await expect(h.daemon.previewShare(inside)).rejects.toMatchObject({ code: "unsupported" });

    const bare = join(h.root, "bare.git");
    git(h.root, "init", "--bare", bare);
    const below = await h.addWorkspace(join(bare, "hooks"));
    await expect(h.daemon.previewShare(below)).rejects.toMatchObject({ code: "unsupported" });
    await expect(h.daemon.previewShare("no-such-project")).rejects.toMatchObject({ code: "not_found" });
  }, 30_000);
});

describe("starting to share", () => {
  it("cancels only the requested start while private work continues", async () => {
    const h = await start();
    const busy = await h.chat(h.workspaceId);
    const second = await h.chat(h.workspaceId);
    const release = join(h.root, "release");
    releases.push(release);
    const preview = await h.daemon.previewShare(h.workspaceId);
    expect((await h.send(busy, `HOLD ${release}`)).status).toBe(202);
    await eventually(async () => (await h.ran()).length === 1);
    const desk = h.daemon.team.owner;
    const message = { version: 1, share: "unshared", request: "start-a", action: "share",
      body: { op: "start", project: h.workspaceId, preview: preview.preview } };
    const pending = desk.request(message);
    const edit = () => h.api("PATCH", `/api/chat/sessions/${second}`, { mode: "auto" });
    await eventually(async () => (await edit()).status === 409);
    expect(desk.cancelStart("another")).toBe(false);
    expect((await edit()).status).toBe(409);
    expect(desk.cancelStart(message.request)).toBe(true);
    expect(await pending).toMatchObject([{ type: "error", body: { code: "interrupted" } }]);
    expect((await edit()).status).toBe(200);
    expect((await h.state(busy)).activeTurnId).toBeTruthy();
    await writeFile(release, "");
    await eventually(async () => !(await h.state(busy)).activeTurnId);
    expect(desk.shares()).toEqual([]);
    expect(await desk.request(message)).toMatchObject([{ type: "error", body: { code: "interrupted" } }]);
    const active = await h.share();
    expect(desk.cancelStart(message.request)).toBe(false);
    expect(desk.shares()).toMatchObject([{ share: active, ended: false }]);
  }, 30_000);

  it("lists covered workspaces for the owner without paths", async () => {
    const h = await start();
    const linked = join(h.root, "linked");
    git(h.repo, "worktree", "add", "-b", "side", linked);
    const side = await h.addWorkspace(linked);
    const share = await h.share();
    expect(h.daemon.team.owner.shares()).toEqual([
      { share, project: h.workspaceId, ended: false, policy: 0, covered: [side] },
    ]);
  });

  it("waits for a running turn to end and starts no new one meanwhile", async () => {
    const h = await start();
    const busy = await h.chat(h.workspaceId);
    const second = await h.chat(h.workspaceId);
    const release = join(h.root, "release");
    expect((await h.send(busy, `HOLD ${release}`)).status).toBe(202);
    await eventually(async () => (await h.ran()).length === 1);

    const preview = await h.daemon.previewShare(h.workspaceId);
    expect(preview.runs).toBe(1);
    let shared: string | undefined;
    const sharing = h.daemon.startShare(h.workspaceId, preview.preview).then((id) => (shared = id));
    // Saving the mode the chat already has changes nothing, and is refused once the start is under way.
    await eventually(async () => (await h.api("PATCH", `/api/chat/sessions/${second}`, { mode: "auto" })).status === 409);
    expect(await h.send(second, "too late")).toMatchObject({ status: 409, body: { error: "shared_project" } });
    expect(shared).toBeUndefined();

    await writeFile(release, "");
    await sharing;
    const events = await history(await owner(shared!), 0);
    expect(messages(events).map((m) => m.text)).toContain("released");
    expect(await h.ran()).not.toContain("too late");
  }, 30_000);

  it("holds the share while a schedule would still run on the project", async () => {
    const h = await start();
    const made = await h.api("POST", "/api/schedules", {
      prompt: "nightly",
      cwd: h.repo,
      provider: "claude",
      cron: "0 0 1 1 *",
      timeZone: "UTC",
    });
    expect(made.status).toBe(201);
    const id = made.body.schedule.id;

    const preview = await h.daemon.previewShare(h.workspaceId);
    expect(preview.automations).toBe(1);
    await expect(h.daemon.startShare(h.workspaceId, preview.preview)).rejects.toMatchObject({
      code: "unsupported",
    });
    await h.turn(await h.chat(h.workspaceId), "not shared yet");

    await h.api("POST", `/api/schedules/${id}/pause`);
    await h.share();
    const run = await h.api("POST", `/api/schedules/${id}/run`);
    expect(run.status).toBeGreaterThanOrEqual(400);
    const again = await h.api("POST", "/api/schedules", {
      prompt: "again",
      cwd: h.repo,
      provider: "claude",
      cron: "0 0 1 1 *",
      timeZone: "UTC",
    });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(await h.ran()).toEqual(["not shared yet"]);
  }, 30_000);

  it("waits for setup commands still running there, and starts no other meanwhile", async () => {
    const h = await start();
    const release = await waitingSetup(h);
    const first = await worktree(h);
    const second = await worktree(h);
    const chat = await h.chat(h.workspaceId);
    expect((await runSetup(h, first)).body.setup.status).toBe("running");

    const preview = await h.daemon.previewShare(h.workspaceId);
    expect(preview.runs).toBe(1);
    let shared: string | undefined;
    const sharing = h.daemon.startShare(h.workspaceId, preview.preview).then((id) => (shared = id));
    await eventually(async () => (await h.api("PATCH", `/api/chat/sessions/${chat}`, { mode: "auto" })).status === 409);
    expect((await runSetup(h, second)).status).toBe(409);
    expect(shared).toBeUndefined();

    await writeFile(release, "");
    await sharing;
    expect(shared).toBeDefined();
    expect((await runSetup(h, second)).status).toBe(409);
  }, 30_000);

  it("waits for setup in another worktree when only a folder of the repository is shared", async () => {
    const h = await start();
    const release = await waitingSetup(h);
    const made = await worktree(h);
    const below = await h.addWorkspace(join(h.repo, "src"));
    expect((await runSetup(h, made)).body.setup.status).toBe("running");

    const preview = await h.daemon.previewShare(below);
    expect(preview.runs).toBe(1);
    let shared: string | undefined;
    const sharing = h.daemon.startShare(below, preview.preview).then((id) => (shared = id));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(shared).toBeUndefined();

    await writeFile(release, "");
    await sharing;
    expect(shared).toBeDefined();
  }, 30_000);

  it("gives up waiting on setup commands that have not ended", async () => {
    const box = await sandbox();
    const at = new Date().toISOString();
    const setup = (folder: string) => ({ folder, repository: join(folder, ".git"), ended: new Promise<void>(() => {}) });
    const sharing = createSharing({
      homeDir: join(box.root, "home"),
      workspaces: {
        allWorkspaces: () => [{ id: "ws-1", name: "repo", cwd: box.repo, createdAt: at, updatedAt: at }],
        settled: async () => {},
      },
      chats: {
        list: () => [], read: async () => null, isBusy: () => false, isArchived: () => false,
        waitForIdle: async () => {}, activeTurn: () => null, setArchived: async () => true,
      },
      automations: async () => [],
      // The second runs in a project that has nothing to do with the shared one.
      setups: () => [setup(box.repo), setup(box.other)],
    });
    try {
      const preview = await sharing.preview("ws-1");
      expect(preview.runs).toBe(1);
      const started = expect(sharing.startShare("ws-1", preview.preview)).rejects.toMatchObject({
        code: "interrupted",
      });
      await eventually(async () => sharing.blocks(box.repo));
      sharing.abandon();
      await started;
      expect(sharing.blocks(box.repo)).toBe(false);
    } finally {
      await sharing.close();
    }
  }, 30_000);

  it("counts each file sent with a message in what the owner agrees to", async () => {
    const h = await start();
    const chat = await h.chat(h.workspaceId);
    await h.turn(chat, "hello");
    const before = await h.daemon.previewShare(h.workspaceId);
    expect(before.attachments).toEqual([]);

    await upload(h, chat, ID("1"), "notes.pdf", "PRIVATE-BYTES");
    await sendFiles(h, chat, "with a file", [ID("1")]);
    await expect(h.daemon.startShare(h.workspaceId, before.preview)).rejects.toMatchObject({ code: "stale" });
    expect(existsSync(join(h.home, "team-shares.json"))).toBe(false);

    const busy = await h.chat(h.workspaceId);
    const release = join(h.root, "release");
    await upload(h, busy, ID("2"), "held.pdf", "x");
    const sent = await h.api("POST", `/api/chat/sessions/${busy}/turns`, {
      prompt: `HOLD ${release}`, attachmentIds: [ID("2")],
    });
    expect(sent.status).toBe(202);
    const after = await h.daemon.previewShare(h.workspaceId);
    expect(after.attachments).toHaveLength(2);
    expect(after.attachments).toEqual(expect.arrayContaining([{
      tree: h.workspaceId, chat, attachment: expect.stringMatching(/^a-[0-9a-f]{32}$/), name: "notes.pdf",
      mimeType: "application/pdf", size: 13,
    }]));
    expect(JSON.stringify(after)).not.toContain(ID("1"));
    const wire = { version: 1, share: "share-1", request: "request-1", type: "preview", body: after };
    expect(TeamResponseSchema.safeParse(wire).success).toBe(true);

    // A reply that only finishes meanwhile changes nothing that was agreed to.
    const sharing = h.daemon.startShare(h.workspaceId, after.preview);
    await writeFile(release, "");
    const share = await sharing;
    const named = messages(await history(await owner(share), 0)).flatMap((m) => m.attachments ?? []);
    expect(named.map((file) => file.attachment).sort()).toEqual(after.attachments.map((f) => f.attachment).sort());
  }, 40_000);

  it("refuses consent when a file is sent while the history is being put together", async () => {
    const box = await sandbox();
    const at = new Date().toISOString();
    const state = {
      sessionId: "chat-1", cwd: box.repo, title: "Chat", transcriptTruncated: false,
      messages: [{ id: "m1", role: "user", text: "hi", timestamp: at, streaming: false, toolCalls: [] }],
    } as unknown as ChatSessionState;
    let asked = 0;
    const sharing = createSharing({
      homeDir: join(box.root, "home"),
      workspaces: {
        allWorkspaces: () => [{ id: "ws-1", name: "repo", cwd: box.repo, createdAt: at, updatedAt: at }],
        settled: async () => {},
      },
      chats: {
        list: () => [{ id: "chat-1", cwd: box.repo, archived: false }],
        read: async () => ({ state, truncated: false }),
        isBusy: () => false, isArchived: () => false, waitForIdle: async () => {}, activeTurn: () => null, setArchived: async () => true,
      },
      // Asked last: after the chats were read for the last time, on the third go.
      automations: async () => {
        if (++asked === 3) {
          state.messages.push({
            id: "m2", role: "user", text: "", timestamp: at, streaming: false, toolCalls: [],
            attachments: [{ id: ID("9"), name: "late.pdf", mimeType: "application/pdf", size: 1 }],
          });
        }
        return [];
      },
      setups: () => [],
    });
    try {
      const preview = await sharing.preview("ws-1");
      await expect(sharing.startShare("ws-1", preview.preview)).rejects.toMatchObject({ code: "stale" });
      expect(sharing.blocks(box.repo)).toBe(false);
    } finally {
      await sharing.close();
    }
  }, 30_000);

  it("takes only what was in the shared folder from a worktree that has gone", async () => {
    const h = await start();
    await put(join(h.repo, "docs", "note.md"), "note\n");
    git(h.repo, "add", "docs");
    git(h.repo, "commit", "-m", "docs");
    const made = await h.api("POST", `/api/workspaces/${h.workspaceId}/worktrees`, { branch: { kind: "new" } });
    const gone = made.body.workspace as { id: string; cwd: string };
    const below = await h.addWorkspace(join(h.repo, "src"));
    const said = async (workspaceId: string, prompt: string) => {
      const chat = await h.chat(workspaceId);
      await h.turn(chat, prompt);
      return chat;
    };
    await said(gone.id, "AT-ROOT");
    const inside = await said(await h.addWorkspace(join(gone.cwd, "src")), "in the target");
    await said(await h.addWorkspace(join(gone.cwd, "docs")), "IN-SIBLING");
    await rm(gone.cwd, { recursive: true, force: true });

    const preview = await h.daemon.previewShare(below);
    expect(preview.trees).toContainEqual(expect.objectContaining({ tree: gone.id, chats: 1 }));
    expect(preview.unplaced).toBe(2);
    const events = await history(await owner(await h.share(below)), 0);
    expect(chats(events).map((c) => c.chat)).toEqual([inside]);
    for (const secret of ["AT-ROOT", "IN-SIBLING"]) expect(JSON.stringify(events)).not.toContain(secret);
  }, 40_000);

  it("refuses consent when the repository was replaced since the preview", async () => {
    const h = await start();
    const shown = await h.daemon.previewShare(h.workspaceId);
    await rename(join(h.repo, ".git"), join(h.root, "old-git"));
    git(h.repo, "init", "-b", "main");
    git(h.repo, "add", "-A");
    git(h.repo, "commit", "-m", "another");
    await expect(h.daemon.startShare(h.workspaceId, shown.preview)).rejects.toMatchObject({ code: "stale" });
  }, 30_000);

  it("rejects a reused folder number after restart even when the path matches", async () => {
    const h = await start();
    const share = await h.share(h.otherId);
    const list = join(h.home, "team-shares.json");
    const scopes = JSON.parse(await readFile(list, "utf8"));
    expect(scopes[0].trees[0].birth).toMatch(/^\d+$/);
    // Simulate inode reuse without relying on the filesystem's allocator.
    scopes[0].trees[0].birth = "1";
    await writeFile(list, JSON.stringify(scopes));
    await h.restart();
    await expect(treeView(await owner(share), h.otherId)).rejects.toMatchObject({ code: "not_found" });

    // A share saved before birth times were recorded still recognizes its original folder.
    delete scopes[0].trees[0].birth;
    await writeFile(list, JSON.stringify(scopes));
    await h.restart();
    expect((await treeView(await owner(share), h.otherId)).root).toBe(h.other);
  });

  it("closes a tree whose folder or repository is no longer the one approved", async () => {
    const h = await start();
    const side = join(h.root, "side");
    git(h.repo, "worktree", "add", "-b", "side", side);
    const sideId = await h.addWorkspace(side);
    const share = await h.share();
    const plain = await h.share(h.otherId);
    const seen = async (of: string, tree: string) =>
      treeView(await owner(of), tree).then((view) => view.root, (error) => error.code as string);
    expect([await seen(share, h.workspaceId), await seen(share, sideId), await seen(plain, h.otherId)])
      .toEqual([h.repo, side, h.other]);

    // The approved worktree is removed and another made at the same path.
    git(h.repo, "worktree", "remove", "--force", side);
    git(h.repo, "worktree", "add", side, "side");
    expect(await seen(share, sideId)).toBe("not_found");

    await rename(h.other, `${h.other}-moved`);
    await put(join(h.other, "private.txt"), "PRIVATE");
    expect(await seen(plain, h.otherId)).toBe("not_found");
    await h.restart();
    expect([await seen(share, h.workspaceId), await seen(share, sideId), await seen(plain, h.otherId)])
      .toEqual([h.repo, "not_found", "not_found"]);

    await rename(h.repo, `${h.repo}-moved`);
    await put(join(h.repo, "private.txt"), "PRIVATE");
    git(h.repo, "init", "-b", "main");
    git(h.repo, "add", "-A");
    git(h.repo, "commit", "-m", "another project");
    expect(await seen(share, h.workspaceId)).toBe("not_found");
    const linked = join(h.root, "linked");
    git(h.repo, "worktree", "add", "-b", "linked", linked);
    expect(await seen(share, await h.addWorkspace(linked))).toBe("not_found");
    // Still nothing of the host's own runs where the shared project was.
    expect((await h.api("POST", "/api/chat/sessions", { workspaceId: h.workspaceId, provider: "claude" })).status)
      .toBe(409);
  }, 40_000);

  it("does not share a project twice or a folder that overlaps a shared one", async () => {
    const h = await start();
    const below = await h.addWorkspace(join(h.repo, "src"));
    await h.share();
    await expect(h.daemon.previewShare(h.workspaceId)).rejects.toMatchObject({ code: "not_allowed" });
    await expect(h.daemon.previewShare(below)).rejects.toMatchObject({ code: "not_allowed" });
    await h.share(h.otherId);
  }, 30_000);
});

describe("a start that does not finish", () => {
  it("is given up when the daemon closes, leaving the project private", async () => {
    const h = await start();
    const busy = await h.chat(h.workspaceId);
    expect((await h.send(busy, `HOLD ${join(h.root, "never")}`)).status).toBe(202);
    await eventually(async () => (await h.ran()).length === 1);
    const preview = await h.daemon.previewShare(h.workspaceId);
    const sharing = expect(h.daemon.startShare(h.workspaceId, preview.preview)).rejects.toMatchObject({
      code: "interrupted",
    });
    await eventually(async () => (await h.api("PATCH", `/api/chat/sessions/${busy}`, { mode: "auto" })).status === 409);

    await h.restart();
    await sharing;
    await h.turn(await h.chat(h.workspaceId), "private again");
  }, 30_000);

  /** The list of shared folders as a daemon stopped at that moment would have left it. */
  const leftOver = (h: Harness, unconfirmed: boolean) =>
    put(
      join(h.home, "team-shares.json"),
      JSON.stringify([
        { share: "share-cut", project: h.workspaceId, root: h.repo, repository: null, rel: "", trees: [], unconfirmed },
      ]),
    );

  it("opens a project again when no share was made", async () => {
    const h = await start();
    await leftOver(h, true);
    await h.restart();
    await h.turn(await h.chat(h.workspaceId), "mine");
  }, 30_000);

  it("keeps everything closed while a share's record is not on the list or cannot be checked", async () => {
    const h = await start();
    const share = await h.share();
    await enableWriter(share);
    const list = join(h.home, "team-shares.json");
    const saved = await readFile(list, "utf8");
    const status = async (workspaceId: string) =>
      (await h.api("POST", "/api/chat/sessions", { workspaceId, provider: "claude" })).status;
    const after = async (content: string | null) => {
      if (content === null) await rm(list);
      else await writeFile(list, content);
      await h.restart();
      return [await status(h.workspaceId), await status(h.otherId)];
    };

    expect(await after(null)).toEqual([409, 409]);
    await expect(h.daemon.previewShare(h.otherId)).rejects.toMatchObject({ code: "not_allowed" });
    expect(await after("[]")).toEqual([409, 409]);
    expect(await after(saved.replace(h.workspaceId, "another-project"))).toEqual([409, 409]);
    expect(await after(saved)).toEqual([409, 201]);

    const record = join(h.home, "team", `${share}.json`);
    const good = await readFile(record);
    await writeFile(record, "{ broken");
    expect(await after(saved)).toEqual([409, 409]);
    await writeFile(record, good);
    expect(await after(saved)).toEqual([409, 201]);

    // Once ended, a share needs no entry.
    await endShare(await owner(share));
    expect(await after("[]")).toEqual([201, 201]);
  }, 40_000);

  it("keeps a shared project closed when its record has gone or the list is damaged", async () => {
    const h = await start();
    const refused = async (workspaceId: string) =>
      (await h.api("POST", "/api/chat/sessions", { workspaceId, provider: "claude" })).status;

    await leftOver(h, false);
    await h.restart();
    expect(await refused(h.workspaceId)).toBe(409);
    expect(await refused(h.otherId)).toBe(201);

    await put(join(h.home, "team-shares.json"), "{ not a list");
    await h.restart();
    expect(await refused(h.otherId)).toBe(409);
    await expect(h.daemon.previewShare(h.otherId)).rejects.toMatchObject({ code: "not_allowed" });
  }, 30_000);
});

describe("after sharing starts", () => {
  it("lets the local owner continue and start chats while sharing with a reader", async () => {
    const h = await start();
    const chat = await h.chat(h.workspaceId);
    await h.turn(chat, "before");
    const share = await h.share();
    const host = await owner(share);
    const { invite, secret } = await createInvite(host);
    await enroll(share, invite, "reader-device", "Reader", secret);
    await approveInvite(host, invite, "reader-device");
    const reader = (await actorFor(share, "reader-device"))!;
    const release = join(h.root, "release");
    expect((await h.send(chat, `HOLD ${release}`)).status).toBe(202);
    await expect(aiChange(host, reader.member, true)()).rejects.toMatchObject({ code: "unavailable" });
    const teamTurn = teamRequest(host, {
      version: 1, share, request: "parallel", action: "send",
      body: { tree: h.workspaceId, chat: null, provider: "codex", text: "parallel", mode: "auto" },
    });
    await expect(perform(host, teamTurn, { event: () => {}, answer: () => {} }))
      .rejects.toMatchObject({ code: "unavailable" });
    await writeFile(release, "");
    await eventually(async () => !(await h.state(chat)).activeTurnId);
    await h.turn(chat, "continued");
    const added = await h.chat(h.workspaceId);
    await h.turn(added, "new local chat");
    const seen = await eventually(async () => {
      const events = await history(reader, 0);
      return messages(events).some(m => m.text === "claude says: new local chat") && events;
    });
    expect(messages(seen).map(m => m.text)).toEqual(expect.arrayContaining(["before", "continued", "new local chat"]));
    await h.restart();
    expect(await history(reader, 0)).toEqual(seen);
    await h.turn(added, "still local");
    await eventually(async () => messages(await history(reader, 0)).some(m => m.text === "claude says: still local"));
    await aiChange(host, reader.member, true)();
    expect((await h.send(chat, "unsafe")).status).toBe(409);
    await aiChange(host, reader.member, false)();
    expect((await h.send(chat, "still unsafe")).status).toBe(409);
  }, 30_000);

  it("keeps personal moves and deletions separate from shared chats", async () => {
    const h = await start();
    const shared = await h.chat(h.workspaceId);
    const other = await h.chat(h.otherId);
    await h.share();
    const move = async (id: string, projectId: string | null) => {
      const { body } = await h.api("GET", "/api/chat/sessions/" + id);
      return h.api("POST", "/api/chat/sessions/" + id + "/move", { projectId, revision: body.session.revision });
    };
    const refused = { status: 409, body: { error: "shared_project" } };
    expect(await move(other, h.workspaceId)).toMatchObject(refused);
    expect(await move(shared, null)).toMatchObject(refused);
    expect(await h.api("POST", "/api/chat/sessions/" + shared + "/delete", { trash: false })).toMatchObject(refused);
    expect((await move(other, null)).status).toBe(200);
  }, 30_000);

  it("runs no writable shared prompt with personal access, and leaves other work alone", async () => {
    const h = await start();
    const shared = await h.chat(h.workspaceId);
    await h.turn(shared, "before");
    const caller = await h.chat(h.otherId, "full");
    await enableWriter(await h.share());

    const turn = await h.send(shared, "after");
    expect(turn).toMatchObject({ status: 409, body: { error: "shared_project" } });
    const settings = await h.api("PATCH", `/api/chat/sessions/${shared}`, { mode: "full" });
    expect(settings).toMatchObject({ status: 409, body: { error: "shared_project" } });
    const created = await h.api("POST", "/api/chat/sessions", { workspaceId: h.workspaceId, provider: "claude" });
    expect(created).toMatchObject({ status: 409, body: { error: "shared_project" } });
    expect((await h.state(shared)).messages.map((m) => m.text)).toContain("before");

    // A folder below the project, another spelling of it, and a worktree made afterwards.
    const below = await h.api("POST", "/api/chat/sessions", {
      workspaceId: await h.addWorkspace(join(h.repo, "src")),
      provider: "claude",
    });
    expect(below.status).toBe(409);
    await symlink(h.repo, join(h.root, "alias"));
    const alias = await h.api("POST", "/api/chat/sessions", {
      workspaceId: await h.addWorkspace(join(h.root, "alias")),
      provider: "claude",
    });
    expect(alias.status).toBe(409);
    const later = join(h.root, "later");
    git(h.repo, "worktree", "add", "-b", "later", later);
    const linked = await h.api("POST", "/api/chat/sessions", {
      workspaceId: await h.addWorkspace(later),
      provider: "claude",
    });
    expect(linked.status).toBe(409);

    await put(
      join(h.root, "claude", "projects", "-repo", "s-late.jsonl"),
      `${JSON.stringify({ type: "user", sessionId: "s-late", cwd: h.repo, message: { role: "user", content: "late" } })}\n`,
    );
    const late = await h.api("POST", "/api/sessions/import", { provider: "claude", nativeId: "s-late" });
    expect(late.status).toBe(400);

    for (const [name, args] of [
      ["send_agent_message", { agentId: shared, prompt: "from a private chat" }],
      ["get_agent_activity", { agentId: shared }],
      ["get_agent_status", { agentId: shared }],
      ["create_agent", { provider: "claude", workspaceId: h.workspaceId, prompt: "from a private chat" }],
      ["create_terminal", { workspaceId: h.workspaceId }],
      ["archive_workspace", { workspaceId: h.workspaceId }],
      ["create_workspace", { path: h.repo, worktree: true }],
    ] as const) {
      const answer = await callTool(h, caller, name, args);
      expect(answer.isError, `${name}: ${answer.text}`).toBe(true);
      expect(answer.text, name).toMatch(/shared/i);
    }
    const listed = await callTool(h, caller, "list_agents");
    expect(listed.isError).toBe(false);
    expect(listed.text).not.toContain(shared);
    expect(listed.text).toContain(caller);

    const prompts = await h.ran();
    expect(prompts).not.toContain("after");
    expect(prompts).not.toContain("from a private chat");
    await h.turn(await h.chat(h.otherId), "unrelated");
    expect(await h.ran()).toContain("unrelated");
  }, 60_000);

  it("keeps writable shares closed after a restart and keeps the same history", async () => {
    const h = await start();
    const shared = await h.chat(h.workspaceId);
    await h.turn(shared, "before");
    const share = await h.share();
    await enableWriter(share);
    const before = await history(await owner(share), 0);

    await h.restart();
    expect((await h.send(shared, "after restart")).status).toBe(409);
    expect((await h.api("POST", "/api/chat/sessions", { workspaceId: h.workspaceId, provider: "claude" })).status).toBe(409);
    expect(await history(await owner(share), 0)).toEqual(before);
    await h.turn(await h.chat(h.otherId), "unrelated");
  }, 30_000);

  it("refuses a plugin that starts an agent in the shared project", async () => {
    const h = await start();
    const dir = join(h.root, "plugin-src", "starter");
    await put(join(dir, "gomsoon-plugin.json"), JSON.stringify({ id: "starter", requirements: { gomsoon: ">=0.1.0" } }));
    await put(
      join(dir, "daemon.ts"),
      `export default (gomsoon) => {
        gomsoon.requests.handle("start", async (directory) => {
          try {
            await gomsoon.agents.start({ directory, prompt: "from a plugin" });
            return "started";
          } catch (error) {
            return "refused";
          }
        });
      };`,
    );
    expect((await h.api("POST", "/api/plugins", { source: dir, turnOn: true })).status).toBeLessThan(300);
    await h.share();

    const asked = await h.api("POST", "/api/plugins/starter/requests/start", { input: h.repo });
    expect(asked.body).toEqual({ output: "refused" });
    expect(await h.ran()).not.toContain("from a plugin");
  }, 30_000);

  it("runs no setup command by itself in a shared project", async () => {
    const h = await start();
    const first = await h.api("POST", `/api/workspaces/${h.workspaceId}/worktrees`, { branch: { kind: "new" } });
    expect(first.body.setup.status).toBe("needs_approval");
    const hash = first.body.setup.hash;
    const allowed = await h.api("POST", `/api/workspaces/${first.body.workspace.id}/setup`, { hash, run: true });
    expect(allowed.body.setup.status).toBe("running");
    await eventually(async () => existsSync(join(first.body.workspace.cwd, "ready")));
    await h.share();

    const second = await h.api("POST", `/api/workspaces/${h.workspaceId}/worktrees`, { branch: { kind: "new" } });
    expect(second.status).toBe(201);
    expect(second.body.setup.status).toBe("needs_approval");
    const run = await h.api("POST", `/api/workspaces/${second.body.workspace.id}/setup`, { hash, run: true });
    expect(run.status).toBe(409);
    expect(existsSync(join(second.body.workspace.cwd, "ready"))).toBe(false);
  }, 30_000);

  it("keeps a paired phone out of the shared project", async () => {
    const box = await sandbox();
    const relay = await startRelay({ host: "127.0.0.1", port: 0 });
    relays.push(relay);
    const h = await start(box, { host: "127.0.0.1", relayUrl: `ws://${relay.host}:${relay.port}/relay` });
    const shared = await h.chat(h.workspaceId);
    const mine = await h.chat(h.otherId);
    await h.share();

    const offer = parsePairingUri(h.daemon.createPairingOffer().uri);
    await eventually(async () => h.daemon.getRelayStatus().status === "connected");
    const phone = await connectPhone(offer);
    await phone.send({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" });
    await phone.next((m) => m.type === "auth_ok");
    let seq = 0;
    const rpc = async (method: string, path: string, body?: unknown) => {
      const id = `rpc-${(seq += 1)}`;
      await phone.send({ type: "rpc_request", id, method, path, body });
      return phone.next((m) => m.type === "rpc_response" && m.id === id);
    };

    expect(await rpc("POST", `/api/chat/sessions/${shared}/turns`, { prompt: "phone" })).toMatchObject({
      status: 409,
      body: { error: "shared_project" },
    });
    expect(await rpc("POST", "/api/chat/sessions", { workspaceId: h.workspaceId, provider: "claude" })).toMatchObject({
      status: 409,
    });
    expect(await rpc("POST", `/api/chat/sessions/${mine}/turns`, { prompt: "phone private" })).toMatchObject({
      status: 202,
    });
    await eventually(async () => (await h.ran()).includes("phone private"));
    expect(await h.ran()).not.toContain("phone");
  }, 30_000);

  it("leaves archiving a shared chat to the team, from the desktop and a paired phone alike", async () => {
    const box = await sandbox();
    const relay = await startRelay({ host: "127.0.0.1", port: 0 });
    relays.push(relay);
    const h = await start(box, { host: "127.0.0.1", relayUrl: `ws://${relay.host}:${relay.port}/relay` });
    const linked = join(h.root, "linked");
    git(h.repo, "worktree", "add", "-b", "side", linked);
    const side = await h.addWorkspace(linked);
    const open = await h.chat(h.workspaceId);
    const covered = await h.chat(side);
    const mine = await h.chat(h.otherId);
    for (const id of [open, covered, mine]) await h.turn(id, "Hello");
    const imported = await importChat(h, "s-old", h.repo, ["question", "answer"]);
    const coveredImport = await importChat(h, "s-side", linked, ["question", "answer"]);
    const ownImport = await importChat(h, "s-mine", h.other, ["question", "answer"]);
    const share = await h.share();

    const offer = parsePairingUri(h.daemon.createPairingOffer().uri);
    await eventually(async () => h.daemon.getRelayStatus().status === "connected");
    const phone = await connectPhone(offer);
    await phone.send({ type: "pair_redeem", inviteToken: offer.inviteToken, deviceName: "Phone" });
    await phone.next((m) => m.type === "auth_ok");
    let seq = 0;
    const rpc = async (method: string, path: string) => {
      const id = `rpc-${(seq += 1)}`;
      await phone.send({ type: "rpc_request", id, method, path });
      return (await phone.next((m) => m.type === "rpc_response" && m.id === id)) as { status: number; body: any };
    };
    const archivedImports = async () => (await h.api("GET", "/api/sessions/imported?includeArchived=1")).body.sessions
      .filter((found: { archivedAt?: string | null }) => found.archivedAt).map((found: { id: string }) => found.id);

    const actor = await owner(share);
    const put = (tree: string, chat: string, action: "archive" | "restore") => ({
      version: 1 as const, share, request: `${action}-${chat}`, action, body: { tree, chat },
    });
    const refused = async () => {
      for (const call of [(path: string) => h.api("POST", path), (path: string) => rpc("POST", path)]) {
        for (const id of [imported, coveredImport]) {
          for (const action of ["archive", "unarchive"]) {
            expect(await call(`/api/sessions/${id}/${action}`))
              .toMatchObject({ status: 409, body: { error: "shared_project" } });
          }
        }
        for (const id of [open, covered]) {
          expect(await call(`/api/chat/sessions/${id}/unarchive`))
            .toMatchObject({ status: 409, body: { error: "shared_project" } });
        }
      }
    };
    await refused();
    expect(await archivedImports()).toEqual([]);

    // The team's own way still reaches them, and the personal one cannot undo it.
    expect(await archive(actor, put(h.workspaceId, open, "archive") as never)).toEqual({ archived: true });
    expect(await archive(actor, put(side, coveredImport, "archive") as never)).toEqual({ archived: true });
    await refused();
    expect(await h.state(open)).toMatchObject({ archivedAt: expect.any(String) });
    expect(await archivedImports()).toEqual([coveredImport]);
    await restore(actor, put(h.workspaceId, open, "restore") as never);
    await restore(actor, put(side, coveredImport, "restore") as never);
    expect((await h.state(open)).archivedAt).toBeUndefined();
    expect(await archivedImports()).toEqual([]);

    // What is private is controlled as before.
    for (const call of [(path: string) => h.api("POST", path), (path: string) => rpc("POST", path)]) {
      expect((await call(`/api/sessions/${ownImport}/archive`)).status).toBe(200);
      expect(await archivedImports()).toEqual([ownImport]);
      expect((await call(`/api/sessions/${ownImport}/unarchive`)).status).toBe(200);
      expect((await call(`/api/chat/sessions/${mine}/unarchive`)).status).toBe(200);
      expect((await call("/api/sessions/unknown/archive")).status).toBe(404);
    }
    expect(await archivedImports()).toEqual([]);
  }, 30_000);
});

describe("shared history", () => {
  it("carries the shared chats only, without host paths, native ids or management results", async () => {
    const h = await start();
    await h.turn(await h.chat(h.otherId), "PRIVATE-PAYLOAD");
    await importChat(h, "s-private", h.other, ["PRIVATE-IMPORT", "private answer"]);
    const old = await importChat(h, "s-old", h.repo, ["earlier question", "earlier answer"]);
    await h.api("POST", `/api/sessions/${old}/archive`);
    const shared = await h.chat(h.workspaceId);
    await put(
      h.toolsPath,
      JSON.stringify([
        { name: "Read", input: { file_path: join(h.repo, "src", "app.ts") }, result: "export const a = 1;" },
        { name: "Read", input: { file_path: join(h.other, "secret.txt") }, result: "PRIVATE-FILE" },
        { name: "Read", input: { file_path: join(h.repo, ".env") }, result: "SECRET=1" },
        { name: "Edit", input: { file_path: join(h.repo, "src", "..", "..", "other", "secret.txt") }, result: "PRIVATE-FILE" },
        { name: "Bash", input: { command: "ls src" }, result: "app.ts" },
        { name: "mcp__gomsoon__list_workspaces", input: {}, result: `[{"cwd":"${h.other}","name":"PRIVATE-WORKSPACE"}]` },
        { name: "Grep", input: { pattern: "x", path: h.other }, result: "PRIVATE-FILE" },
      ]),
    );
    await h.turn(shared, "USE TOOLS");
    for (const [n, prompt] of [["1", "with a file"], ["2", ""]] as const) {
      await upload(h, shared, ID(n), "notes.pdf", "PRIVATE-BYTES");
      await sendFiles(h, shared, prompt, [ID(n)]);
    }
    const share = await h.share();

    const events = await history(await owner(share), 0);
    for (const event of events) expect(TeamEventSchema.safeParse(event).success).toBe(true);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    const wire = JSON.stringify(events);
    for (const secret of [
      h.root, "PRIVATE", "SECRET=1", "s-old", "s-private", "toolu_native", "mcp__", h.otherId, ID("1"), ID("2"),
    ]) {
      expect(wire).not.toContain(secret);
    }
    expect(chats(events).map((c) => [c.chat, c.archived, c.truncated]).sort()).toEqual(
      [[old, true, false], [shared, false, false]].sort(),
    );
    expect(messages(events).map((m) => [m.role, m.text])).toEqual(
      expect.arrayContaining([
        ["user", "earlier question"],
        ["assistant", "earlier answer"],
        ["user", "USE TOOLS"],
        ["assistant", "done with tools"],
        ["user", "with a file"],
        // A message that was only a file is a message still.
        ["user", ""],
      ]),
    );
    const file = {
      attachment: expect.stringMatching(/^a-[0-9a-f]{32}$/), name: "notes.pdf", mimeType: "application/pdf", size: 13,
    };
    expect(messages(events).flatMap((m) => (m.attachments ? [[m.text, m.attachments]] : []))).toEqual([
      ["with a file", [file]],
      ["", [file]],
    ]);
    expect(tools(events).map((t) => [t.name, t.detail])).toEqual([
      ["Read", "src/app.ts\nexport const a = 1;"],
      ["Read", null],
      ["Read", null],
      ["Edit", null],
      ["Bash", "ls src\napp.ts"],
      ["External tool", null],
      ["Grep", null],
    ]);
    expect(await history(await owner(share), events.at(-1)!.seq)).toEqual([]);
    await expect(history({ ...(await owner(share)), epoch: 99 }, 0)).rejects.toMatchObject({ code: "not_allowed" });
  }, 40_000);

  it("hands an attached file out only by its reference, to a member, from its own chat", async () => {
    const h = await start();
    const chat = await h.chat(h.workspaceId);
    const second = await h.chat(h.workspaceId);
    await upload(h, chat, ID("1"), "notes.pdf", "PRIVATE-BYTES");
    await sendFiles(h, chat, "", [ID("1")]);
    await upload(h, second, ID("2"), "other.pdf", "x");
    await sendFiles(h, second, "another", [ID("2")]);
    await upload(h, chat, ID("3"), "draft.pdf", "never sent");
    const share = await h.share();

    const events = await history(await owner(share), 0);
    const said = messages(events).find((m) => m.chat === chat && m.role === "user")!;
    const { attachment } = said.attachments![0]!;
    expect(JSON.stringify(events)).not.toContain("draft.pdf");

    const hand = async (tree: string, from: string, ref: string) => attachmentFile(await owner(share), tree, from, ref);
    const found = await hand(h.workspaceId, chat, attachment);
    expect(found).toMatchObject({ name: "notes.pdf", mimeType: "application/pdf", size: 13 });
    expect(await readFile(found.path, "utf8")).toBe("PRIVATE-BYTES");
    for (const [tree, from, ref] of [
      [h.workspaceId, second, attachment],
      [h.otherId, chat, attachment],
      [h.workspaceId, chat, ID("1")],
      [h.workspaceId, chat, `a-${"0".repeat(32)}`],
    ] as const) {
      await expect(hand(tree, from, ref)).rejects.toMatchObject({ code: "not_found" });
    }
    await expect(
      attachmentFile({ ...(await owner(share)), epoch: 99 }, h.workspaceId, chat, attachment),
    ).rejects.toMatchObject({ code: "not_allowed" });

    await h.restart();
    expect(await hand(h.workspaceId, chat, attachment)).toEqual(found);
    // Swapped for a link to a private file of the very same size.
    await rm(found.path);
    await symlink(join(h.other, "secret.txt"), found.path);
    await expect(hand(h.workspaceId, chat, attachment)).rejects.toMatchObject({ code: "not_found" });
  }, 40_000);

  it("keeps a message whose file the host cannot vouch for, without naming the file", async () => {
    const h = await start();
    const chat = await h.chat(h.workspaceId);
    for (const [n, name] of [["1", "gone.pdf"], ["2", "linked.pdf"]] as const) {
      await upload(h, chat, ID(n), name, "PRIVATE-FILE\n");
      await sendFiles(h, chat, "", [ID(n)]);
    }
    const stored = (n: string, name: string) => join(h.home, "attachments", chat, ID(n), name);
    await rm(stored("1", "gone.pdf"));
    await rm(stored("2", "linked.pdf"));
    await symlink(join(h.other, "secret.txt"), stored("2", "linked.pdf"));
    const share = await h.share();

    const said = messages(await history(await owner(share), 0)).filter((m) => m.role === "user");
    expect(said.map((m) => [m.text, m.attachments])).toEqual([["", undefined], ["", undefined]]);
  }, 40_000);

  it("keeps the host's own error text out of history, whatever the turn did first", async () => {
    const h = await start();
    const chat = await h.chat(h.workspaceId);
    const failed = await h.turn(chat, "FAIL AFTER TOOL");
    expect(failed.messages.at(-1)).toMatchObject({ role: "assistant", hostError: true });
    expect(failed.messages.at(-1)!.text).toContain("PRIVATE-ACCOUNT");
    await h.restart();
    expect((await h.state(chat)).messages.at(-1)).toMatchObject({ hostError: true });

    const events = await history(await owner(await h.share()), 0);
    expect(JSON.stringify(events)).not.toContain("PRIVATE-ACCOUNT");
    expect(messages(events).map((m) => m.text)).toContain("Error: the reply failed");
  }, 30_000);

  it("keeps a reply that only happens to start like an error", async () => {
    const h = await start();
    const chat = await h.chat(h.workspaceId);
    await h.turn(chat, "SAY Error: handling is what we should fix");

    const events = await history(await owner(await h.share()), 0);
    expect(messages(events).filter((m) => m.role === "assistant").map((m) => m.text))
      .toEqual(["Error: handling is what we should fix"]);
  }, 30_000);

  it("puts one of the host's chats away for the team, and brings it back", async () => {
    const h = await start();
    const chat = await h.chat(h.workspaceId);
    await h.turn(chat, "Hello");
    const actor = await owner(await h.share());
    const message = { version: 1 as const, share: actor.share, request: "put-away" };
    const body = { tree: h.workspaceId, chat };

    expect(await archive(actor, { ...message, action: "archive", body })).toEqual({ archived: true });
    expect(await h.state(chat)).toMatchObject({ archivedAt: expect.any(String) });
    await restore(actor, { ...message, request: "bring-back", action: "restore", body });
    expect((await h.state(chat)).archivedAt).toBeUndefined();
  }, 30_000);

  it("replaces the host's error text in records made before it was marked", () => {
    const at = new Date().toISOString();
    const message = (id: string, role: "user" | "assistant", text: string, more: object = {}) =>
      ({ id, role, text, timestamp: at, streaming: false, toolCalls: [], ...more });
    const call = { id: "c", name: "Bash", summary: "ls", status: "done", input: "{}", output: "" };
    const state = {
      sessionId: "chat-1", cwd: "/Users/dev/app", title: "Chat",
      messages: [
        message("1", "assistant", "Error: PRIVATE one line", { toolCalls: [call] }),
        message("2", "assistant", "Error: first\nPRIVATE second line"),
        message("3", "assistant", "PRIVATE, worded otherwise", { hostError: true }),
        message("4", "user", "Error: typed by a person"),
        message("5", "assistant", "No error: all is well"),
      ],
    } as unknown as ChatSessionState;
    const tree = { tree: "ws-1", name: "app", state: "active" as const, folders: [], files: new Set<string>() };
    const events = startingHistory("share-1", "app", [tree], [
      { tree: "ws-1", state, archived: false, truncated: false, files: new Map() },
    ]);
    expect(messages(events).map((m) => m.text)).toEqual([
      "Error: the reply failed", "Error: the reply failed", "Error: the reply failed",
      "Error: typed by a person", "No error: all is well",
    ]);
    expect(JSON.stringify(events)).not.toContain("PRIVATE");
  });

  it("marks a chat whose start the host no longer has", async () => {
    const h = await start();
    const long = await importChat(h, "s-long", h.repo, Array.from({ length: 205 }, (_, i) => `line ${i}`));
    const share = await h.share();

    const events = await history(await owner(share), 0);
    expect(chats(events)).toMatchObject([{ chat: long, truncated: true }]);
    const rest = await history(await owner(share), events.at(-1)!.seq);
    const all = messages([...events, ...rest]);
    expect(all).toHaveLength(200);
    expect(all[0]!.text).toBe("line 5");
  }, 30_000);

  it("pages one chat and never mixes another into it", async () => {
    const h = await start();
    const one = await importChat(h, "s-one", h.repo, ["one a", "one b", "one c"]);
    const two = await importChat(h, "s-two", h.repo, ["two a", "two b"]);
    const actor = await owner(await h.share());

    const newest = await chatPage(actor, h.workspaceId, one, null, 2);
    expect(newest.items.map((i) => i.of === "message" && i.text)).toEqual(["one b", "one c"]);
    const older = await chatPage(actor, h.workspaceId, one, newest.next, 500);
    expect(older.items.map((i) => (i.of === "message" ? i.text : i.of))).toEqual(["chat", "one a"]);
    expect(older.next).toBeNull();
    for (const page of [newest, older]) {
      expect(page).toMatchObject({ tree: h.workspaceId, chat: one });
      for (const item of page.items) expect(item).toMatchObject({ tree: h.workspaceId, chat: one });
    }
    await expect(chatPage(actor, h.otherId, two, null, 10)).rejects.toMatchObject({ code: "not_found" });
    await expect(chatPage(actor, h.workspaceId, "no-such-chat", null, 10)).rejects.toMatchObject({
      code: "not_found",
    });
  }, 30_000);
});

describe("the host's record of a shared project", () => {
  it("gives the file rules the project's own folders, and worktrees made later", async () => {
    const h = await start();
    const actor = await owner(await h.share());
    expect(await listAllowed(actor, h.workspaceId)).toContain("src/app.ts");
    await expect(listAllowed(actor, h.otherId)).rejects.toMatchObject({ code: "not_found" });

    const later = join(h.root, "later");
    git(h.repo, "worktree", "add", "-b", "later", later);
    expect(await listAllowed(actor, await h.addWorkspace(later))).toContain("src/app.ts");
  }, 30_000);

  it("adds to the history a chat put away and a folder that has gone", async () => {
    const h = await start();
    const linked = join(h.root, "linked");
    git(h.repo, "worktree", "add", "-b", "side", linked);
    const side = await h.addWorkspace(linked);
    const old = await importChat(h, "s-old", h.repo, ["question", "answer"]);
    const actor = await owner(await h.share());
    const first = await history(actor, 0);

    expect((await h.api("POST", `/api/sessions/${old}/archive`)).status).toBe(409);
    // Put away on the host by something other than a team request: the history still picks it up.
    await h.daemon.archiveSession(old);
    await rm(linked, { recursive: true, force: true });
    const added = await history(actor, first.at(-1)!.seq);
    expect(added.map((e) => e.body)).toEqual([
      { of: "tree", tree: side, name: "linked", revision: 0, state: "removed" },
      expect.objectContaining({ of: "chat", chat: old, archived: true }),
    ]);
    expect(await history(actor, added.at(-1)!.seq)).toEqual([]);
  }, 30_000);
});

describe("shared tools", () => {
  it("list and read only the shared chats", async () => {
    const h = await start();
    const mine = await h.chat(h.otherId);
    await h.turn(mine, "PRIVATE-PAYLOAD");
    const shared = await h.chat(h.workspaceId);
    await h.turn(shared, "team question");
    const actor = await owner(await h.share());

    expect(teamTools(actor)).toEqual(["list_chats", "read_chat"]);
    const list = await callTeamTool(actor, "list_chats", {});
    expect(JSON.stringify(list)).toContain(shared);
    expect(JSON.stringify(list)).not.toContain(mine);
    expect(JSON.stringify(await callTeamTool(actor, "read_chat", { chat: shared }))).toContain("team question");
    await expect(callTeamTool(actor, "read_chat", { chat: mine })).rejects.toMatchObject({ code: "not_found" });
    for (const name of ["create_terminal", "list_workspaces", "send_agent_message"]) {
      await expect(callTeamTool(actor, name, {})).rejects.toMatchObject({ code: "not_allowed" });
    }
    const gone = { ...actor, epoch: actor.epoch + 1 };
    expect(teamTools(gone)).toEqual([]);
    await expect(callTeamTool(gone, "list_chats", {})).rejects.toMatchObject({ code: "not_allowed" });
  }, 30_000);
});

/** A phone on the other end of the relay: sends frames and waits for the ones it asks about. */
async function connectPhone(offer: { relayUrl: string; routeId: string; daemonPublicKey: string }) {
  const url = new URL(offer.relayUrl);
  url.searchParams.set("route", offer.routeId);
  url.searchParams.set("role", "client");
  const ws = new WebSocket(url.toString());
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const transport: Transport = {
    send: (data) => ws.send(typeof data === "string" ? data : Buffer.from(data as ArrayBuffer)),
    close: (code, reason) => ws.close(code, reason),
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.on("message", (raw, isBinary) => {
    const bytes = Buffer.from(raw as Buffer);
    transport.onmessage?.(
      isBinary ? (new Uint8Array(bytes).buffer as TransportMessage) : bytes.toString("utf8"),
    );
  });
  ws.on("close", (code, reason) => transport.onclose?.(code, reason.toString("utf8")));
  const received: Array<Record<string, unknown>> = [];
  const channel: SecureChannel = await openClientSecureChannel(transport, {
    daemonPublicKeyB64: offer.daemonPublicKey,
    handshakeRetryMs: 50,
    events: {
      onmessage: (data) => {
        if (typeof data === "string") received.push(JSON.parse(data));
      },
    },
  });
  await eventually(async () => channel.isOpen());
  return {
    send: (frame: unknown) => channel.send(JSON.stringify(frame)),
    next: (match: (frame: Record<string, unknown>) => boolean) =>
      eventually(async () => received.find(match)),
  };
}
