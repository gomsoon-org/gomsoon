import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonConfigSchema, type PermissionDecision } from "@gomsoon/protocol";
import { copilotAdapter } from "../providers/copilot.js";
import { ProviderRegistry } from "../providers/registry.js";
import { copilotFixture } from "./copilot-fixture.js";
import { ChatRuntimeManager } from "./chat-runtime.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

interface Wire {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: { outcome?: { outcome: string; optionId?: string } };
}

async function start(envOverrides: Record<string, string> = {}) {
  const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-copilot-acp-"));
  cleanup.push(() => rm(homeDir, { recursive: true, force: true }));
  const script = join(homeDir, "copilot.mjs");
  const log = join(homeDir, "wire.ndjson");
  await writeFile(script, copilotFixture);
  await writeFile(log, "");

  const getConfig = () =>
    DaemonConfigSchema.parse({
      providers: {
        copilot: {
          command: [process.execPath, script],
          env: { COPILOT_LOG: log, ...envOverrides },
        },
      },
    });

  const providerRegistry = new ProviderRegistry(getConfig, {
    identityDirectory: join(homeDir, "identity"),
    registrations: [{ source: "gomsoon:copilot", adapter: copilotAdapter }],
  });
  cleanup.push(() => providerRegistry.dispose());

  const runtime = await ChatRuntimeManager.create({
    homeDir,
    getConfig,
    providerRegistry,
    resolveWorkspace: (id) => ({
      id,
      name: "test",
      cwd: homeDir,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  });
  cleanup.push(() => runtime.dispose());

  const wire = async (): Promise<Wire[]> =>
    (await readFile(log, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Wire);

  return {
    runtime,
    wire,
    methods: async () => (await wire()).flatMap((m) => m.method ?? []),
    async create(mode?: "plan" | "ask" | "auto", model?: string) {
      const { sessionId } = await runtime.createSession({
        workspaceId: "ws-1",
        provider: "copilot",
        mode,
        model,
      });
      return sessionId;
    },
    async turn(sessionId: string, prompt: string, model?: string) {
      await runtime.sendTurn(sessionId, { prompt, model });
      await runtime.waitForIdle(sessionId);
    },
    state: (sessionId: string) => runtime.peekSession(sessionId)!,
    reply: (sessionId: string) => runtime.peekSession(sessionId)!.messages.at(-1)!,
  };
}

describe("GitHub Copilot ACP runtime", () => {
  it("streams replies, resumes via session/load on follow-ups, and records usage without compact", async () => {
    const chat = await start();
    const sessionId = await chat.create("ask", "gpt-5");

    await chat.turn(sessionId, "first message");
    expect(chat.state(sessionId).status).toBe("idle");
    expect(chat.reply(sessionId).text).toBe("copilot[gpt-5|off]:first message");
    expect(chat.state(sessionId).contextUsage).toMatchObject({
      used: 1200,
      window: 128000,
      compact: false,
      choices: [],
    });

    await chat.turn(sessionId, "second message");
    expect(chat.state(sessionId).status).toBe("idle");
    expect(chat.reply(sessionId).text).toBe("copilot[gpt-5|off]:second message");

    const wire = await chat.wire();
    expect(wire.map((m) => m.method)).toContain("session/load");
    const modeCalls = wire.filter((m) => m.method === "session/set_mode");
    expect(modeCalls.map((m) => m.params?.["modeId"])).toEqual([
      "https://agentclientprotocol.com/protocol/session-modes#agent",
      "https://agentclientprotocol.com/protocol/session-modes#agent",
    ]);
  });

  it("maps plan, ask, and auto modes to Copilot ACP modes and allow_all", async () => {
    const chat = await start({ COPILOT_INITIAL_ALLOW_ALL: "1" });
    const planSession = await chat.create("plan");
    await chat.turn(planSession, "inspect");
    expect(chat.reply(planSession).text).toContain("|off]:inspect");

    const autoSession = await chat.create("auto");
    await chat.turn(autoSession, "apply");
    expect(chat.reply(autoSession).text).toContain("|on]:apply");

    const wire = await chat.wire();
    const modeCalls = wire
      .filter((m) => m.method === "session/set_mode")
      .map((m) => m.params?.["modeId"]);
    expect(modeCalls).toEqual([
      "https://agentclientprotocol.com/protocol/session-modes#plan",
      "https://agentclientprotocol.com/protocol/session-modes#agent",
    ]);
    const allowAllCalls = wire
      .filter((m) => m.method === "session/set_config_option" && m.params?.["configId"] === "allow_all")
      .map((m) => m.params?.["value"]);
    expect(allowAllCalls).toEqual(["off", "on"]);
  });

  it("fails closed when auto mode is requested but allow_all is not offered", async () => {
    const chat = await start({ COPILOT_NO_ALLOW_ALL: "1" });
    const sessionId = await chat.create("auto");
    await chat.turn(sessionId, "do not send");

    expect(chat.state(sessionId).status).toBe("error");
    expect(chat.state(sessionId).error).toMatch(/did not switch/i);
    expect(await chat.methods()).not.toContain("session/prompt");
  });

  it.each<[PermissionDecision, string]>([
    ["allow_once", "allow_once-id"],
    ["allow_session", "allow_once-id"],
    ["deny", "reject_once-id"],
  ])("honors permission decision %s without delegating allow_always", async (decision, optionId) => {
    const chat = await start();
    const sessionId = await chat.create("ask");

    await chat.runtime.sendTurn(sessionId, { prompt: "use-tool" });
    await vi.waitFor(() => expect(chat.state(sessionId).pendingPermissions).toHaveLength(1));
    const perm = chat.state(sessionId).pendingPermissions[0]!;
    await chat.runtime.respondPermission(sessionId, perm.id, decision);
    await chat.runtime.waitForIdle(sessionId);

    const wire = await chat.wire();
    const reply = wire.find((m) => !m.method && m.id === "perm-1");
    expect(reply?.result?.outcome).toEqual({ outcome: "selected", optionId });
    expect(chat.reply(sessionId).text).toBe("tool:" + optionId);
  });

  it("stops an active turn cleanly on cancel", async () => {
    const chat = await start();
    const sessionId = await chat.create("ask");

    await chat.runtime.sendTurn(sessionId, { prompt: "hang" });
    await vi.waitFor(() => expect(chat.reply(sessionId).text).toBe("working..."));
    await chat.runtime.cancelTurn(sessionId);
    await chat.runtime.waitForIdle(sessionId);

    expect(await chat.methods()).toContain("session/cancel");
    expect(chat.state(sessionId).status).toBe("idle");
  });

  it("reports a signed-out Copilot CLI clearly on session/new and on session/load without falling back", async () => {
    const fresh = await start({ COPILOT_SESSION_AUTH_ERROR: "1" });
    const freshId = await fresh.create("ask");
    await fresh.turn(freshId, "hello");
    expect(fresh.state(freshId).status).toBe("error");
    expect(fresh.state(freshId).error).toMatch(/not signed in|sign in/i);

    let env: Record<string, string> = {};
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-copilot-load-auth-"));
    cleanup.push(() => rm(homeDir, { recursive: true, force: true }));
    const script = join(homeDir, "copilot.mjs");
    const log = join(homeDir, "wire.ndjson");
    await writeFile(script, copilotFixture);
    await writeFile(log, "");
    const getConfig = () =>
      DaemonConfigSchema.parse({
        providers: { copilot: { command: [process.execPath, script], env: { COPILOT_LOG: log, ...env } } },
      });
    const registry = new ProviderRegistry(getConfig, {
      identityDirectory: join(homeDir, "identity"),
      registrations: [{ source: "gomsoon:copilot", adapter: copilotAdapter }],
    });
    cleanup.push(() => registry.dispose());
    const runtime = await ChatRuntimeManager.create({
      homeDir,
      getConfig,
      providerRegistry: registry,
      resolveWorkspace: (id) => ({
        id,
        name: "test",
        cwd: homeDir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    });
    cleanup.push(() => runtime.dispose());
    const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider: "copilot", mode: "ask" });
    await runtime.sendTurn(sessionId, { prompt: "first" });
    await runtime.waitForIdle(sessionId);
    expect(runtime.peekSession(sessionId)!.status).toBe("idle");

    env = { COPILOT_LOAD_AUTH_ERROR: "1" };
    await runtime.sendTurn(sessionId, { prompt: "second" });
    await runtime.waitForIdle(sessionId);
    expect(runtime.peekSession(sessionId)!.status).toBe("error");
    expect(runtime.peekSession(sessionId)!.error).toMatch(/not signed in|sign in/i);
    const methods = (await readFile(log, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as Wire).method);
    expect(methods.filter((m) => m === "session/new")).toHaveLength(1);
  });

  it("fails closed when set_config_option returns allow_all still off in auto mode", async () => {
    const chat = await start({ COPILOT_ALLOW_ALL_STICKY_OFF: "1" });
    const sessionId = await chat.create("auto");
    await chat.turn(sessionId, "should not run");

    expect(chat.state(sessionId).status).toBe("error");
    expect(chat.state(sessionId).error).toMatch(/did not switch/i);
    expect(await chat.methods()).not.toContain("session/prompt");
  });

  it("resets allow_all to off and fails closed if rejected when resuming without configOptions", async () => {
    const chat = await start({
      COPILOT_LOAD_OMITS_CONFIG: "1",
      COPILOT_REJECT_ALLOW_ALL_OFF: "1",
    });
    const sessionId = await chat.create("auto");
    await chat.turn(sessionId, "first in auto");
    expect(chat.state(sessionId).status).toBe("idle");

    await chat.runtime.updateSettings(sessionId, { mode: "ask" });
    await chat.turn(sessionId, "second in ask");
    expect(chat.state(sessionId).status).toBe("error");
    expect(chat.state(sessionId).error).toMatch(/did not switch/i);
  });

  it("reports prompt errors and mid-turn crashes without mislabeling them as signed-out", async () => {
    const promptErr = await start({ COPILOT_PROMPT_ERROR: "1" });
    const errId = await promptErr.create("ask");
    await promptErr.turn(errId, "too long");
    expect(promptErr.state(errId).status).toBe("error");
    expect(promptErr.state(errId).error).toContain("Token limit exceeded");
    expect(promptErr.state(errId).error).not.toMatch(/not signed in/i);

    const crash = await start({ COPILOT_PROMPT_CRASH: "1" });
    const crashId = await crash.create("ask");
    await crash.turn(crashId, "boom");
    expect(crash.state(crashId).status).toBe("error");
    expect(crash.state(crashId).error).not.toMatch(/not signed in/i);
  });
});
