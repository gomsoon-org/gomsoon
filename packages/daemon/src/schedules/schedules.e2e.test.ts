/** A real daemon with a fake Claude CLI, running schedules through the chat runtime. */
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AccountsStateSchema,
  ProviderConfigSchema,
  type ChatSessionState,
  type Schedule,
} from "@gomsoon/protocol";
import { runCli } from "../cli/run.js";
import { startDaemon, type RunningDaemon, type DaemonOptions } from "../index.js";

// `HOLD <file>` waits for the file, `NEEDS PERMISSION` asks, `TOOL {json}` calls an agent tool.
const FAKE_CLAUDE = `#!/usr/bin/env node
import { appendFileSync, existsSync } from "node:fs";
import { basename } from "node:path";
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
  if (msg.type === "control_response") return reply("permission " + msg.response.response.behavior);
  if (msg.type !== "user") return;
  const prompt = msg.message.content;
  appendFileSync(process.env.FAKE_LOG, JSON.stringify({
    prompt, argv, account: basename(process.env.CLAUDE_CONFIG_DIR ?? ""),
  }) + "\\n");
  if (prompt === "NEEDS PERMISSION") {
    out({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm build" } } });
  } else if (prompt.startsWith("HOLD ")) {
    const timer = setInterval(() => {
      if (existsSync(prompt.slice(5))) { clearInterval(timer); reply("released"); }
    }, 20);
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
  } else {
    reply("claude says: " + prompt);
  }
});
`;

const roots: string[] = [];
const daemons: RunningDaemon[] = [];

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.close();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

interface Options extends Partial<DaemonOptions> {
  /** A stand-in Codex CLI, for the tests that run Codex. */
  codex?: string;
  seed?: (home: string) => Promise<void>;
}

/** Writes down how each thread was opened, and finishes the turn. */
const fakeCodex = (log: string) => `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const say = (message) => console.log(JSON.stringify(message));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return say({ id: msg.id, result: {} });
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    appendFileSync(${JSON.stringify(log)}, JSON.stringify(msg.params) + "\\n");
    return say({ id: msg.id, result: { thread: { id: "codex-thread-1" }, model: "configured-model" } });
  }
  if (msg.method === "turn/start") {
    say({ id: msg.id, result: { turn: { id: "turn-1" } } });
    say({ method: "item/agentMessage/delta", params: { delta: "done" } });
    say({ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
    process.exit(0);
  }
});
`;

async function start({ seed, ...overrides }: Options = {}) {
  const root = await mkdtemp(join(tmpdir(), "gomsoon-schedules-e2e-"));
  roots.push(root);
  const home = join(root, "home");
  const work = join(root, "repo");
  const log = join(root, "cli.log");
  const cli = join(root, "fake-claude.mjs");
  await mkdir(work, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(cli, FAKE_CLAUDE);
  await chmod(cli, 0o755);
  await seed?.(home);

  const boot = async () => {
    const daemon = await startDaemon({
      homeDir: home,
      autoDiscoverDefaultAccounts: false,
      accountRoots: { homeDir: join(root, "userhome") },
      baseEnv: { ...process.env, FAKE_LOG: log },
      scannerRoots: {
        claudeDir: join(root, "claude"),
        codexDir: join(root, "codex"),
        geminiDir: join(root, "gemini"),
      },
      config: {
        port: 0,
        providers: {
          claude: ProviderConfigSchema.parse({ command: cli }),
          ...(overrides.codex ? { codex: ProviderConfigSchema.parse({ command: overrides.codex }) } : {}),
        },
      },
      scheduleTiming: { tickMs: 20, pollMs: 20, ...overrides.scheduleTiming },
      turnRouterOptions: overrides.turnRouterOptions,
      lockWaitMs: overrides.lockWaitMs,
      loginItem: overrides.loginItem,
    });
    daemons.push(daemon);
    return daemon;
  };

  let daemon = await boot();
  const api = async <T = any>(method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const create = async (settings: Record<string, unknown> = {}): Promise<Schedule> => {
    const res = await api("POST", "/api/schedules", {
      prompt: "Report the state",
      cwd: work,
      provider: "claude",
      cron: "0 9 * * *",
      timeZone: "UTC",
      ...settings,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.schedule;
  };
  const schedule = async (id: string): Promise<Schedule> =>
    (await api("GET", `/api/schedules/${id}`)).body.schedule;
  const chat = async (id: string): Promise<ChatSessionState> =>
    (await api("GET", `/api/chat/sessions/${id}`)).body.session;
  const listedChats = async (): Promise<string[]> =>
    (await api("GET", "/api/chat/sessions")).body.sessions.map((s: ChatSessionState) => s.sessionId);
  const prompts = async (): Promise<Array<{ prompt: string; argv: string[]; account: string }>> =>
    (await readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  /** Waits for the latest run to end. */
  const ended = (id: string) =>
    waitFor(async () => {
      const run = (await schedule(id)).runs.at(-1);
      return run && run.status !== "running" ? run : undefined;
    }, "the run to end");

  return {
    root,
    home,
    work,
    api,
    create,
    schedule,
    chat,
    listedChats,
    prompts,
    ended,
    restart: async () => {
      await daemon.close();
      daemon = await boot();
    },
    daemon: () => daemon,
    secondDaemon: boot,
  };
}

async function waitFor<T>(probe: () => Promise<T | undefined | false>, label: string): Promise<T> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("schedules in a running daemon", () => {
  it("starts a due run by itself in a new chat, with the saved settings", async () => {
    let now = Date.parse("2026-12-24T08:59:00Z");
    const h = await start({ scheduleTiming: { now: () => new Date(now) } });
    const { id } = await h.create({
      name: "Morning report",
      mode: "plan",
      model: "claude-haiku-5-5",
      reasoningEffort: "low",
      archiveOnFinish: false,
    });
    now = Date.parse("2026-12-24T09:00:00Z");

    const run = await h.ended(id);

    expect(run).toMatchObject({ trigger: "schedule", status: "succeeded", error: null });
    const state = await h.chat(run.sessionId!);
    expect(state).toMatchObject({ title: "Morning report", mode: "plan", provider: "claude" });
    expect(state.messages.map((m) => m.text)).toEqual([
      "Report the state",
      "claude says: Report the state",
    ]);
    const [sent] = await h.prompts();
    expect(sent!.argv).toEqual(
      expect.arrayContaining(["--permission-mode", "plan", "--model", "claude-haiku-5-5", "low"]),
    );
    expect(await h.listedChats()).toContain(run.sessionId);
  });

  it("runs a Codex schedule outside the sandbox in full access only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gomsoon-schedule-codex-"));
    roots.push(dir);
    const codex = join(dir, "fake-codex.mjs");
    const threads = join(dir, "threads.ndjson");
    await writeFile(codex, fakeCodex(threads));
    await chmod(codex, 0o755);
    const h = await start({ codex });
    const { id } = await h.create({ provider: "codex", mode: "full" });
    const sent = async () => {
      await h.api("POST", `/api/schedules/${id}/run`);
      expect(await h.ended(id)).toMatchObject({ status: "succeeded", error: null });
      return JSON.parse((await readFile(threads, "utf8")).trim().split("\n").at(-1)!);
    };

    expect(await sent()).toMatchObject({
      sandbox: "danger-full-access",
      approvalPolicy: {
        granular: {
          sandbox_approval: false,
          rules: false,
          skill_approval: false,
          request_permissions: false,
          mcp_elicitations: true,
        },
      },
      approvalsReviewer: "user",
    });

    expect((await h.api("PATCH", `/api/schedules/${id}`, { mode: "auto" })).status).toBe(200);
    expect(await sent()).toMatchObject({
      sandbox: "workspace-write",
      config: { sandbox_workspace_write: { network_access: false, writable_roots: [] } },
    });
  });

  it("archives the chat of a finished run when asked to, and keeps it readable", async () => {
    const h = await start();
    const { id } = await h.create();
    await h.api("POST", `/api/schedules/${id}/run`);
    const run = await h.ended(id);
    await waitFor(async () => !(await h.listedChats()).includes(run.sessionId!), "the archive");
    expect((await h.chat(run.sessionId!)).messages).toHaveLength(2);
  });

  it("restores an archived run chat so that it takes turns again", async () => {
    const h = await start();
    const { id } = await h.create();
    await h.api("POST", `/api/schedules/${id}/run`);
    const sessionId = (await h.ended(id)).sessionId!;
    await waitFor(async () => !(await h.listedChats()).includes(sessionId), "the archive");
    const turn = { prompt: "One more thing" };
    expect((await h.api("POST", `/api/chat/sessions/${sessionId}/turns`, turn)).status).toBe(409);

    const restored = await h.api("POST", `/api/chat/sessions/${sessionId}/unarchive`);

    expect(restored.status).toBe(200);
    expect(restored.body.session.archivedAt).toBeUndefined();
    expect(await h.listedChats()).toContain(sessionId);
    expect((await h.api("POST", `/api/chat/sessions/${sessionId}/turns`, turn)).status).toBeLessThan(
      300,
    );
    expect((await h.api("POST", "/api/chat/sessions/nope/unarchive")).status).toBe(404);
  });

  // Acceptance: a paused schedule can still be started with run once.
  it("runs a paused schedule once", async () => {
    const h = await start();
    const { id } = await h.create();
    await h.api("POST", `/api/schedules/${id}/pause`);
    const started = await h.api("POST", `/api/schedules/${id}/run`);
    expect(started.status).toBe(200);
    expect(await h.ended(id)).toMatchObject({ trigger: "manual", status: "succeeded" });
    expect(await h.schedule(id)).toMatchObject({ status: "paused", nextRunAt: null });
  });

  // Acceptance: a run waits for an account quota reset the same way a chat does.
  it("waits for a quota reset and then finishes the run", async () => {
    let now = Date.parse("2026-12-24T02:00:00Z");
    let release = false;
    const h = await start({
      seed: async (home) => {
        const account = {
          id: "claude-1",
          provider: "claude",
          label: "Claude #1",
          kind: "isolated",
          enabled: true,
          status: "cooldown",
          cooldownUntil: new Date(now + 60_000).toISOString(),
          lastError: null,
          accountHint: null,
          createdAt: "2026-12-24T00:00:00.000Z",
          updatedAt: "2026-12-24T00:00:00.000Z",
        };
        const state = AccountsStateSchema.parse({
          version: 1,
          providers: {
            claude: { provider: "claude", policy: {}, accounts: [account] },
            codex: { provider: "codex", policy: {}, accounts: [] },
            gemini: { provider: "gemini", policy: {}, accounts: [] },
          },
        });
        await writeFile(
          join(home, "accounts.json"),
          JSON.stringify({ ...state, pendingOnboardingAccountIds: [] }),
        );
        await mkdir(join(home, "accounts", "claude", "claude-1"), { recursive: true });
      },
      turnRouterOptions: {
        now: () => now,
        sleep: async (ms, signal) => {
          while (!release) {
            if (signal.aborted) throw new Error("aborted");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          now += ms;
        },
      },
    });
    const { id } = await h.create({ archiveOnFinish: false });
    await h.api("POST", `/api/schedules/${id}/run`);

    const sessionId = await waitFor(async () => {
      const run = (await h.schedule(id)).runs.at(-1);
      if (!run?.sessionId) return undefined;
      return (await h.chat(run.sessionId)).status === "waiting_for_quota" && run.sessionId;
    }, "the quota wait");
    // Well past the point where an idle chat would have ended the run.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await h.schedule(id)).runs.at(-1)!.status).toBe("running");
    expect(await h.prompts()).toHaveLength(0);

    release = true;
    expect(await h.ended(id)).toMatchObject({ status: "succeeded", sessionId });
    expect(await h.prompts()).toMatchObject([{ account: basename("claude-1") }]);
  });

  it("stays running while the chat waits for a permission answer", async () => {
    const h = await start();
    const { id } = await h.create({ prompt: "NEEDS PERMISSION", mode: "ask" });
    await h.api("POST", `/api/schedules/${id}/run`);
    const { sessionId, permission } = await waitFor(async () => {
      const run = (await h.schedule(id)).runs.at(-1);
      if (!run?.sessionId) return undefined;
      const [permission] = (await h.chat(run.sessionId)).pendingPermissions;
      return permission && { sessionId: run.sessionId, permission };
    }, "the permission request");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await h.schedule(id)).runs.at(-1)!.status).toBe("running");

    await h.api("POST", `/api/chat/sessions/${sessionId}/permissions/${permission.id}`, {
      decision: "allow_once",
    });
    expect(await h.ended(id)).toMatchObject({ status: "succeeded" });
  });

  it("marks a stopped run as failed", async () => {
    const h = await start();
    const { id } = await h.create({ prompt: "HOLD /nowhere/never" });
    await h.api("POST", `/api/schedules/${id}/run`);
    const sessionId = await waitFor(async () => {
      const run = (await h.schedule(id)).runs.at(-1);
      return run?.sessionId && (await h.prompts()).length === 1 && run.sessionId;
    }, "the run to start");
    await h.api("POST", `/api/chat/sessions/${sessionId}/cancel`, {});
    expect(await h.ended(id)).toMatchObject({ status: "failed", error: "The run was stopped" });
  });

  it("fails the run and keeps the schedule when the folder is gone", async () => {
    let now = Date.parse("2026-12-24T08:59:00Z");
    const h = await start({ scheduleTiming: { now: () => new Date(now) } });
    const { id } = await h.create();
    await rm(h.work, { recursive: true });
    // Run now is refused at once; a time that comes due is recorded as a failed run.
    const refused = await h.api("POST", `/api/schedules/${id}/run`);
    expect(refused).toMatchObject({
      status: 400,
      body: { message: expect.stringContaining("Folder not found") },
    });
    now = Date.parse("2026-12-24T09:00:00Z");
    expect(await h.ended(id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Folder not found"),
    });
    expect((await h.schedule(id)).status).toBe("active");
  });

  // Acceptance: a daemon restart does not run the same slot twice.
  it("does not send a run's prompt again after a restart", async () => {
    let now = Date.parse("2026-12-24T08:59:00Z");
    const h = await start({ scheduleTiming: { now: () => new Date(now) } });
    const { id } = await h.create({ prompt: "HOLD /nowhere/never" });
    now = Date.parse("2026-12-24T09:00:00Z");
    await waitFor(async () => (await h.prompts()).length === 1, "the first run");

    await h.restart();
    await new Promise((resolve) => setTimeout(resolve, 200));

    const schedule = await h.schedule(id);
    expect(schedule.runs).toMatchObject([
      { status: "failed", error: "The daemon stopped before this run finished" },
    ]);
    expect(schedule.nextRunAt).toBe("2026-12-25T09:00:00.000Z");
    expect(await h.prompts()).toHaveLength(1);
    expect(await h.listedChats()).not.toContain(schedule.runs[0]!.sessionId);
  });

  it("does not wake a run's chat after a restart, though it waited for another agent", async () => {
    const h = await start();
    const call = { name: "create_agent", args: { provider: "claude", prompt: "HOLD /nowhere/never" } };
    const { id } = await h.create({ prompt: `TOOL ${JSON.stringify(call)}` });
    await h.api("POST", `/api/schedules/${id}/run`);
    await waitFor(async () => (await h.prompts()).length === 2, "the agent it starts");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await h.schedule(id)).runs).toMatchObject([{ status: "running" }]);

    await h.restart();
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect((await h.schedule(id)).runs).toMatchObject([{ status: "failed" }]);
    expect(await h.prompts()).toHaveLength(2);
  });

  it("says that the schedules could not be read, and runs them once they can be", async () => {
    let now = Date.parse("2026-12-24T08:00:00Z");
    const h = await start({ scheduleTiming: { now: () => new Date(now) } });
    const { id } = await h.create();
    const folder = join(h.home, "schedules");
    const kept = `${folder}-kept`;
    const blocked = `${folder}-blocked`;
    const restoreLink = `${folder}-restore`;
    await rename(folder, kept);
    await writeFile(blocked, "");
    await symlink(blocked, folder);
    await h.restart();

    const body = { error: "schedules_unreadable", message: "Unable to load schedules" };
    const unread = { status: 503, body };
    expect(await h.api("GET", "/api/schedules")).toEqual(unread);
    expect(await h.api("GET", `/api/schedules/${id}`)).toMatchObject(unread);
    expect(await h.api("POST", "/api/schedules", {})).toMatchObject(unread);

    // Atomically swap the symlink target so a concurrent scheduler tick never sees ENOENT.
    await symlink(kept, restoreLink);
    await rename(restoreLink, folder);
    await waitFor(async () => (await h.api("GET", "/api/schedules")).status === 200, "the list");
    now = Date.parse("2026-12-24T09:00:00Z");
    expect(await h.ended(id)).toMatchObject({ trigger: "schedule", status: "succeeded" });
  });

  it("refuses a second daemon on the same data folder", async () => {
    const h = await start({ lockWaitMs: 50 });
    await h.create();
    await expect(h.secondDaemon()).rejects.toThrow(
      /Another Gomsoon daemon is already using .*GOMSOON_HOME whose config\.json has another "port"/,
    );
    expect((await h.api("GET", "/api/schedules")).body.schedules).toHaveLength(1);
  });

  it("starts once a daemon that is quitting has gone", async () => {
    const h = await start({ lockWaitMs: 4_000 });
    const starting = h.secondDaemon();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await h.daemon().close();
    const second = await starting;
    expect((await fetch(`http://127.0.0.1:${second.port}/api/schedules`)).status).toBe(200);
  });

  it("turns opening at login on and off through the app that hosts it", async () => {
    let openAtLogin = false;
    const loginItem = {
      read: () => ({ openAtLogin, needsApproval: false }),
      write: (next: boolean) => {
        openAtLogin = next;
      },
    };
    const h = await start({ loginItem });
    const status = async () => (await h.api("GET", "/api/login-item")).body;

    expect(await status()).toEqual({ supported: true, openAtLogin: false, needsApproval: false });
    const on = await h.api("PUT", "/api/login-item", { openAtLogin: true });
    expect(on).toMatchObject({ status: 200, body: { openAtLogin: true } });
    expect(openAtLogin).toBe(true);
    expect((await h.api("PUT", "/api/login-item", { openAtLogin: "yes" })).status).toBe(400);
    expect(openAtLogin).toBe(true);
  });

  it("says that a daemon without the Mac app cannot open at login", async () => {
    const h = await start();
    expect((await h.api("GET", "/api/login-item")).body).toMatchObject({ supported: false });
    const refused = await h.api("PUT", "/api/login-item", { openAtLogin: true });
    expect(refused).toMatchObject({ status: 409, body: { error: "login_item_unsupported" } });
  });

  it("answers bad requests with a reason", async () => {
    const h = await start();
    const bad = await h.api("POST", "/api/schedules", { prompt: "x" });
    expect(bad).toMatchObject({ status: 400, body: { error: "invalid_schedule" } });
    const folder = await h.api("POST", "/api/schedules", {
      prompt: "x",
      cwd: join(h.root, "missing"),
      provider: "claude",
      cron: "0 9 * * *",
      timeZone: "UTC",
    });
    expect(folder.body.message).toContain("Folder not found");
    expect((await h.api("GET", "/api/schedules/sch-00000000")).status).toBe(404);
  });
});

describe("the gomsoon command", () => {
  const run = async (home: string, ...argv: string[]) => {
    const out: string[] = [];
    const errors: string[] = [];
    const code = await runCli(argv, {
      env: { GOMSOON_HOME: home },
      out: (line) => out.push(line),
      error: (line) => errors.push(line),
    });
    return { code, out: out.join("\n"), errors: errors.join("\n") };
  };

  it("lists schedules and starts one, also a paused one", async () => {
    const h = await start();
    const { id } = await h.create({ name: "Report" });
    await h.api("POST", `/api/schedules/${id}/pause`);

    const listed = await run(h.home, "schedule", "list");
    expect(listed).toMatchObject({ code: 0, errors: "" });
    expect(listed.out).toMatch(new RegExp(`${id}\\s+paused\\s+0 9 \\* \\* \\*\\s+UTC\\s+Report`));

    const started = await run(h.home, "schedule", "run-once", id);
    expect(started).toMatchObject({ code: 0, errors: "" });
    expect(started.out).toContain("Report");
    expect(await h.ended(id)).toMatchObject({ trigger: "manual", status: "succeeded" });
    expect((await run(h.home, "schedule", "list")).out).toContain("(last run succeeded)");
  });

  it("says what went wrong and exits with an error", async () => {
    const h = await start();
    expect(await run(h.home, "schedule", "run-once", "sch-00000000")).toMatchObject({
      code: 1,
      errors: "Schedule not found",
    });
    expect((await run(h.home, "schedule", "run-once")).code).toBe(2);
    expect((await run(h.home, "nothing")).errors).toContain("gomsoon schedule run-once <id>");
    const nobody = await run(join(h.root, "no-daemon-here"), "schedule", "list");
    expect(nobody).toMatchObject({ code: 1, errors: expect.stringContaining("not running") });
  });

  it("is installed as an executable in the Gomsoon folder", async () => {
    const h = await start();
    const file = join(h.home, "bin", "gomsoon");
    expect((await stat(file)).mode & 0o777).toBe(0o700);
    expect(await readFile(file, "utf8")).toContain("ELECTRON_RUN_AS_NODE=1");
    expect(JSON.parse(await readFile(join(h.home, "daemon.json"), "utf8"))).toEqual({
      port: h.daemon().port,
    });
  });
});

describe("schedule tools", () => {
  /** Sends one tool call from a chat and returns the tool's answer. */
  async function call(
    h: Awaited<ReturnType<typeof start>>,
    sessionId: string,
    name: string,
    args: unknown,
  ) {
    const prompt = `TOOL ${JSON.stringify({ name, args })}`;
    await h.api("POST", `/api/chat/sessions/${sessionId}/turns`, { prompt });
    const answer = await waitFor(async () => {
      const state = await h.chat(sessionId);
      if (state.activeTurnId) return undefined;
      const reply = state.messages[state.messages.findLastIndex((m) => m.text === prompt) + 1];
      return reply?.text || undefined;
    }, `${name} to answer`);
    const parsed = JSON.parse(answer) as { isError?: boolean; content: Array<{ text: string }> };
    const text = parsed.content[0]!.text;
    return { isError: parsed.isError === true, text, data: parsed.isError ? null : JSON.parse(text) };
  }

  const newChat = async (h: Awaited<ReturnType<typeof start>>, mode: string) => {
    const workspace = await h.api("POST", "/api/workspaces", { cwd: h.work });
    const res = await h.api("POST", "/api/chat/sessions", {
      workspaceId: workspace.body.workspace.id,
      provider: "claude",
      mode,
    });
    return res.body.session.sessionId as string;
  };

  it("lets an agent create, change, run, inspect and delete a schedule", async () => {
    const h = await start();
    const caller = await newChat(h, "auto");

    const created = await call(h, caller, "create_schedule", {
      prompt: "Report the state",
      cron: "15 6 27,30 12 *",
      timeZone: "Australia/Melbourne",
      maxRuns: 2,
      endDate: "2027-12-30",
    });
    expect(created.isError, created.text).toBe(false);
    const id = created.data.schedule.id as string;
    expect(created.data.schedule).toMatchObject({
      provider: "claude",
      mode: "auto",
      maxRuns: 2,
      cwd: expect.stringContaining("repo"),
    });

    const changed = await call(h, caller, "update_schedule", {
      scheduleId: id,
      name: "Two dates",
      maxRuns: 0,
      endDate: "",
    });
    expect(changed.data.schedule).toMatchObject({ name: "Two dates", maxRuns: null, endDate: null });

    expect((await call(h, caller, "pause_schedule", { scheduleId: id })).isError).toBe(false);
    expect((await call(h, caller, "run_schedule_once", { scheduleId: id })).isError).toBe(false);
    await h.ended(id);
    const shown = await call(h, caller, "get_schedule", { scheduleId: id });
    expect(shown.data).toMatchObject({
      prompt: "Report the state",
      runs: [{ status: "succeeded", agentId: expect.stringContaining("chat-") }],
    });
    expect((await call(h, caller, "resume_schedule", { scheduleId: id })).data.schedule.status).toBe(
      "active",
    );
    expect((await call(h, caller, "list_schedules", {})).data.schedules).toHaveLength(1);
    expect((await call(h, caller, "delete_schedule", { scheduleId: id })).data).toEqual({
      deleted: true,
    });
    expect((await h.api("GET", "/api/schedules")).body.schedules).toEqual([]);
  });

  it("does not let a chat schedule or start more access than it has", async () => {
    const h = await start();
    const { id } = await h.create({ mode: "auto" });
    const asking = await newChat(h, "ask");
    for (const [name, args] of [
      ["create_schedule", { prompt: "x", cron: "0 9 * * *", mode: "auto" }],
      ["update_schedule", { scheduleId: id, prompt: "something else" }],
      ["run_schedule_once", { scheduleId: id }],
      ["resume_schedule", { scheduleId: id }],
    ] as const) {
      const answer = await call(h, asking, name, args);
      expect(answer.isError, name).toBe(true);
      expect(answer.text, name).toMatch(/auto mode/);
    }
    expect(await h.schedule(id)).toMatchObject({ prompt: "Report the state", runs: [] });

    const planning = await newChat(h, "plan");
    const refused = await call(h, planning, "pause_schedule", { scheduleId: id });
    expect(refused.isError).toBe(true);
    expect((await call(h, planning, "list_schedules", {})).data.schedules).toHaveLength(1);
  });
});
