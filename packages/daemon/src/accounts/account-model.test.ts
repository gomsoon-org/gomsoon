import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AccountsStateSchema,
  ProviderAccountSchema,
  ProviderConfigSchema,
  type ChatSessionState,
  type ProviderId,
} from "@gomsoon/protocol";
import { startDaemon, type RunningDaemon } from "../index.js";
import { toRemoteSession } from "../relay/remote-view.js";

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.close();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

const CLAUDE_SECRET = "fake-fake-fake-fake";

/** A Codex CLI whose second account has only the small model. The first one hits its limit. */
const fakeCodex = (turnLog: string) => `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import readline from "node:readline";
const account = basename(process.env.CODEX_HOME || "");
const say = (message) => console.log(JSON.stringify(message));
const models = account === "codex-2" ? ["small"] : ["big", "small"];
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (process.argv.includes("--print")) {
    if (msg.type !== "user") return;
    say({ type: "system", subtype: "init", session_id: "claude-1" });
    say({ type: "assistant", message: { content: [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "cat notes.txt" } },
      { type: "text", text: "claude answer" },
    ] } });
    say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "PINEAPPLE ${CLAUDE_SECRET}" }] } });
    say({ type: "result", subtype: "success", is_error: false, session_id: "claude-1" });
    process.exit(0);
  }
  if (msg.method === "initialize") return say({ id: msg.id, result: {} });
  if (msg.method === "model/list") {
    return say({ id: msg.id, result: { data: models.map((id) => ({ id, displayName: id, isDefault: id === models[0] })) } });
  }
  if (msg.method === "config/read") return say({ id: msg.id, result: { config: {} } });
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    return say({ id: msg.id, result: { thread: { id: "thread-" + account }, model: msg.params.model ?? models[0] } });
  }
  if (msg.method === "turn/start") {
    appendFileSync(${JSON.stringify(turnLog)}, JSON.stringify({ account, prompt: msg.params.input.map((i) => i.text ?? "").join("") }) + "\\n");
    say({ id: msg.id, result: { turn: { id: "t-1" } } });
    if (account === "codex-1") {
      say({ method: "item/agentMessage/delta", params: { delta: "Half an answer. " } });
      say({ method: "turn/completed", params: { turn: { status: "failed", error: { message: "Usage limit exceeded", codexErrorInfo: "usageLimitExceeded" } } } });
    } else {
      say({ method: "item/agentMessage/delta", params: { delta: "Done by " + account } });
      say({ method: "turn/completed", params: { turn: { status: "completed" } } });
    }
    process.exit(0);
  }
});
`;

async function setup(chosen: { model?: string; provider?: string } = { model: "big" }, logins = ["codex-1", "codex-2"]) {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-account-model-"));
  dirs.push(dir);
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  const turnLog = join(dir, "turns.ndjson");
  const cli = join(dir, "fake-codex.mjs");
  await mkdir(repo, { recursive: true });
  await writeFile(cli, fakeCodex(turnLog), "utf8");
  await chmod(cli, 0o755);

  const at = "2026-12-23T00:00:00.000Z";
  const account = (id: string, label: string) =>
    ProviderAccountSchema.parse({
      id,
      provider: "codex",
      label,
      kind: "isolated",
      enabled: true,
      status: "ready",
      cooldownUntil: null,
      lastError: null,
      accountHint: null,
      createdAt: at,
      updatedAt: at,
    });
  const pool = (provider: ProviderId, accounts: ReturnType<typeof account>[]) => ({
    provider,
    policy: {},
    accounts,
  });
  const state = AccountsStateSchema.parse({
    version: 1,
    providers: {
      claude: pool("claude", []),
      codex: pool(
        "codex",
        logins.map((id) => account(id, id === "codex-1" ? "First login" : "Spare login")),
      ),
      gemini: pool("gemini", []),
    },
  });
  for (const id of ["codex-1", "codex-2"]) {
    await mkdir(join(home, "accounts", "codex", id), { recursive: true });
  }
  await writeFile(
    join(home, "accounts.json"),
    JSON.stringify({ ...state, pendingOnboardingAccountIds: [] }),
    "utf8",
  );

  const daemon = await startDaemon({
    homeDir: home,
    autoDiscoverDefaultAccounts: false,
    config: {
      port: 0,
      providers: {
        codex: ProviderConfigSchema.parse({ command: cli }),
        claude: ProviderConfigSchema.parse({ command: cli }),
      },
      providerEnv: { claude: { ANTHROPIC_API_KEY: CLAUDE_SECRET } },
    },
  });
  daemons.push(daemon);

  const api = async <T>(path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`http://${daemon.host}:${daemon.port}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return (await res.json()) as T;
  };
  const { workspace } = await api<{ workspace: { id: string } }>("/api/workspaces", { cwd: repo });
  const { session } = await api<{ session: ChatSessionState }>("/api/chat/sessions", {
    workspaceId: workspace.id,
    provider: "codex",
    ...chosen,
  });
  const send = async (prompt: string, extra: Record<string, unknown> = {}) => {
    await api(`/api/chat/sessions/${session.sessionId}/turns`, { prompt, ...extra });
    for (let i = 0; i < 200; i += 1) {
      const now = await api<{ session: ChatSessionState }>(`/api/chat/sessions/${session.sessionId}`);
      if (now.session.status !== "running" && !now.session.activeTurnId) return now.session;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("The turn did not finish");
  };
  const turns = async () =>
    (await readFile(turnLog, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { account: string; prompt: string });
  const turnsBy = async () => (await turns()).map((turn) => turn.account);
  const patch = async (change: Record<string, unknown>) =>
    (
      await fetch(`http://${daemon.host}:${daemon.port}/api/chat/sessions/${session.sessionId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(change),
      })
    ).status;
  const start = (prompt: string) => api(`/api/chat/sessions/${session.sessionId}/turns`, { prompt });
  const current = async () =>
    (await api<{ session: ChatSessionState }>(`/api/chat/sessions/${session.sessionId}`)).session;
  return { send, turns, turnsBy, patch, start, current };
}

describe("a model the switched-to account does not have", () => {
  it("stops instead of using another model, keeps what was written, and works with another model", async () => {
    const { send, turnsBy } = await setup();

    const stopped = await send("first question");
    // The spare login never got the message.
    expect(await turnsBy()).toEqual(["codex-1"]);
    expect(stopped.status).toBe("error");
    expect(stopped.error).toContain("big is not available on the account in use");
    expect(stopped.error).toContain("small");
    expect(stopped.errorAccountLabel).toBe("Spare login");
    expect(stopped.model).toBe("big");
    expect(stopped.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "first question"],
      ["assistant", "Half an answer. "],
    ]);
    expect(stopped.accountSwitches?.at(-1)?.toAccountLabel).toBe("Spare login");

    // Account names stay on the Mac.
    const remote = toRemoteSession(stopped);
    expect(remote.errorAccountLabel).toBeUndefined();
    expect(JSON.stringify(remote)).not.toContain("Spare login");

    // The next message starts on the spare login without a switch event, and stops the same way.
    const again = await send("second question");
    expect(await turnsBy()).toEqual(["codex-1"]);
    expect(again.error).toContain("big is not available");
    expect(again.messages.at(-1)?.text).toContain("big is not available");

    const done = await send("second question", { model: "small" });
    expect(await turnsBy()).toEqual(["codex-1", "codex-2"]);
    expect(done.status).toBe("idle");
    expect(done.error).toBeNull();
    expect(done.errorAccountLabel).toBeUndefined();
    expect(done.messages.at(-1)?.text).toBe("Done by codex-2");
  });
});

describe("a chat that moved to another AI whose first account runs out", () => {
  it("hands the next account the old conversation too, without the old AI's secrets", async () => {
    const { send, turns } = await setup({ provider: "claude" });
    await send("read my notes");
    const done = await send("and now?", { provider: "codex", model: "small", mode: "edits", seen: { provider: "claude", mode: "review" } });
    expect(done).toMatchObject({ status: "idle", provider: "codex" });
    const sent = await turns();
    expect(sent.map((turn) => turn.account)).toEqual(["codex-1", "codex-2"]);
    for (const { prompt } of sent) {
      for (const part of ["read my notes", "claude answer", "PINEAPPLE", "and now?"]) expect(prompt).toContain(part);
      expect(prompt).not.toContain(CLAUDE_SECRET);
    }
    expect(sent[1]!.prompt).toContain("Half an answer.");
  });
});

describe("a chat that never picked a model", () => {
  it("does not finish on another account with another model", async () => {
    const { send, turnsBy } = await setup({});

    const stopped = await send("first question");
    expect(await turnsBy()).toEqual(["codex-1"]);
    expect(stopped.status).toBe("error");
    expect(stopped.error).toContain("big is not available on the account in use");
    expect(stopped.model).toBe("big");
  });
});

describe("a reply that waits for quota", () => {
  it("does not take a settings change it would not use", async () => {
    const { start, current, patch } = await setup({ model: "big" }, ["codex-1"]);
    await start("first question");
    for (let i = 0; i < 200 && (await current()).status !== "waiting_for_quota"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect((await current()).status).toBe("waiting_for_quota");
    expect(await patch({ mode: "plan" })).toBe(409);
    expect((await current()).mode).toBe("edits");
  });
});

/** A Gemini CLI that names no models and refuses the one it is asked for. */
const fakeGemini = (promptLog: string, refusal: { code: number; message: string }) => `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const say = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return say({ id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === "session/new") return say({ id: msg.id, result: { sessionId: "gem-1" } });
  if (msg.method === "session/set_model") return say({ id: msg.id, error: ${JSON.stringify(refusal)} });
  if (msg.method === "session/prompt") {
    appendFileSync(${JSON.stringify(promptLog)}, "prompt\\n");
    say({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } } } });
    say({ id: msg.id, result: { stopReason: "end_turn" } });
    process.exit(0);
  }
});
`;

describe("a Gemini CLI that refuses the model", () => {
  const run = async (accounts: boolean, refusal = { code: -32602, message: "unknown model" }) => {
    const dir = await mkdtemp(join(tmpdir(), "gomsoon-account-model-"));
    dirs.push(dir);
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    const promptLog = join(dir, "prompts.log");
    const cli = join(dir, "fake-gemini.mjs");
    await mkdir(repo, { recursive: true });
    await writeFile(cli, fakeGemini(promptLog, refusal), "utf8");
    await chmod(cli, 0o755);
    if (accounts) {
      const at = "2026-12-23T00:00:00.000Z";
      const state = AccountsStateSchema.parse({
        version: 1,
        providers: {
          claude: { provider: "claude", policy: {}, accounts: [] },
          codex: { provider: "codex", policy: {}, accounts: [] },
          gemini: {
            provider: "gemini",
            policy: {},
            accounts: [
              { id: "gemini-2", provider: "gemini", label: "Spare login", kind: "isolated", enabled: true, status: "ready", cooldownUntil: null, lastError: null, accountHint: null, createdAt: at, updatedAt: at },
            ],
          },
        },
      });
      await mkdir(join(home, "accounts", "gemini", "gemini-2"), { recursive: true });
      await writeFile(join(home, "accounts.json"), JSON.stringify({ ...state, pendingOnboardingAccountIds: [] }), "utf8");
    }
    const daemon = await startDaemon({
      homeDir: home,
      autoDiscoverDefaultAccounts: false,
      config: { port: 0, providers: { gemini: ProviderConfigSchema.parse({ command: cli }) } },
    });
    daemons.push(daemon);
    const api = async <T>(path: string, body?: unknown): Promise<T> => {
      const res = await fetch(`http://${daemon.host}:${daemon.port}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return (await res.json()) as T;
    };
    const { workspace } = await api<{ workspace: { id: string } }>("/api/workspaces", { cwd: repo });
    const { session } = await api<{ session: ChatSessionState }>("/api/chat/sessions", {
      workspaceId: workspace.id,
      provider: "gemini",
      model: "wanted",
    });
    await api(`/api/chat/sessions/${session.sessionId}/turns`, { prompt: "hi" });
    for (let i = 0; i < 200; i += 1) {
      const now = await api<{ session: ChatSessionState }>(`/api/chat/sessions/${session.sessionId}`);
      if (now.session.status !== "running" && !now.session.activeTurnId) {
        const prompts = await readFile(promptLog, "utf8").catch(() => "");
        return { session: now.session, prompted: prompts.length > 0 };
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("The turn did not finish");
  };

  it("stops on an account Gomsoon switched to, before sending the message", async () => {
    const { session, prompted } = await run(true);
    expect(prompted).toBe(false);
    expect(session.status).toBe("error");
    expect(session.error).toContain("wanted is not available on the account in use");
    expect(session.errorAccountLabel).toBe("Spare login");
  });

  it("does not blame the model when the login has expired", async () => {
    const { session, prompted } = await run(false, { code: 401, message: "Unauthorized" });
    expect(prompted).toBe(false);
    expect(session.status).toBe("error");
    expect(session.error).not.toContain("did not accept the model");
  });

  it("stops before sending the message when no account was switched", async () => {
    const { session, prompted } = await run(false);
    expect(prompted).toBe(false);
    expect(session.status).toBe("error");
    expect(session.error).toContain("did not accept the model wanted");
  });
});
