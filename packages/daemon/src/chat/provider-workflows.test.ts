import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountsStateSchema, DaemonConfigSchema, offeredModes, type PermissionMode } from "@gomsoon/protocol";
import { AccountManager } from "../accounts/manager.js";
import { CustomAgents } from "../providers/custom.js";
import { withOpenCode } from "../providers/opencode.js";
import { ProviderRegistry } from "../providers/registry.js";
import { ChatRuntimeManager } from "./chat-runtime.js";
import { customAcpFixture } from "./custom-acp-fixture.js";
import { opencodeFixture } from "./opencode-fixture.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

interface Message {
  method?: string;
  params?: { sessionId?: string; modeId?: string; prompt?: { text?: string }[] };
  result?: { outcome?: { outcome: string; optionId: string } };
}

// Add one fixture at a time. Expectations describe the CLI independently of the live catalog.
interface Fixture {
  name: string;
  script: string;
  modes: PermissionMode[];
  resume: boolean;
  account?: string;
  askMode?: string;
  tool: string;
  choices: { allow_once: string; deny: string };
  wait: string;
  authError: RegExp;
  disconnectError: RegExp;
  setup(home: string, command: [string, string], log: string): Promise<{
    provider: string;
    registry: ProviderRegistry;
    getConfig: () => ReturnType<typeof DaemonConfigSchema.parse>;
    accountManager?: AccountManager;
  }>;
}

const acp = {
  script: customAcpFixture,
  tool: "use tool",
  choices: { allow_once: "allow_once-id", deny: "reject_once-id" },
  wait: "wait",
  authError: /Authentication required/i,
  disconnectError: /exited with status 4/,
};

const fixtures: Fixture[] = [
  {
    ...acp,
    name: "Custom ACP",
    modes: ["ask"],
    resume: false,
    async setup(home, [executable, script], log) {
      const getConfig = () => DaemonConfigSchema.parse({});
      const registry = new ProviderRegistry(getConfig, { identityDirectory: join(home, "identity") });
      const saved = new CustomAgents(home).save({
        name: "Fixture", executable, args: [script], enabled: true, env: { LOG: log, CONFIG: JSON.stringify({ workflows: true }) },
      }, registry);
      if (saved.status !== 200) throw new Error(saved.message);
      return { provider: saved.agent.id, registry, getConfig };
    },
  },
  {
    name: "OpenCode",
    script: opencodeFixture,
    modes: ["plan", "ask", "auto"],
    resume: true,
    tool: "use-tool",
    choices: { allow_once: "once", deny: "reject" },
    wait: "hang",
    authError: /opencode auth login/,
    disconnectError: /server exited unexpectedly/,
    async setup(home, command, log) {
      const identityDirectory = join(home, "identity");
      const getConfig = () => DaemonConfigSchema.parse({
        providers: { opencode: { command, env: { OPENCODE_LOG: log } } },
      });
      const registry = new ProviderRegistry(getConfig, {
        identityDirectory, registrations: withOpenCode([], identityDirectory),
      });
      return { provider: "opencode", registry, getConfig };
    },
  },
  {
    ...acp,
    name: "Gemini with fallback disabled",
    account: "primary",
    askMode: "default",
    modes: ["plan", "ask", "edits", "auto"],
    resume: true,
    async setup(home, command, log) {
      const config = JSON.stringify({
        workflows: true,
        init: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
      });
      const getConfig = () => DaemonConfigSchema.parse({
        providers: { gemini: { command, env: { CONFIG: config, LOG: log } } },
      });
      const now = new Date().toISOString();
      const accounts = ["primary", "backup"].map(id => ({
        id, provider: "gemini", label: id, kind: "isolated", enabled: true, status: "ready",
        createdAt: now, updatedAt: now, cooldownUntil: null, lastError: null, accountHint: null,
      }));
      const state = AccountsStateSchema.parse({
        providers: { gemini: { provider: "gemini", accounts, policy: { autoFallbackEnabled: false } } },
      });
      await writeFile(join(home, "accounts.json"), JSON.stringify(state));
      const accountManager = await AccountManager.create({
        homeDir: home, getConfig, roots: { homeDir: home }, baseEnv: { HOME: home }, autoDiscoverOnStart: false,
      });
      return { provider: "gemini", registry: new ProviderRegistry(getConfig), getConfig, accountManager };
    },
  },
];

async function start(fixture: Fixture) {
  const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-workflows-"));
  cleanup.push(() => rm(homeDir, { recursive: true, force: true }));
  const script = join(homeDir, "agent.mjs");
  const log = join(homeDir, "wire.ndjson");
  await writeFile(script, fixture.script);
  await writeFile(log, "");
  const { provider, registry, getConfig, accountManager } = await fixture.setup(homeDir, [process.execPath, script], log);
  cleanup.push(() => registry.dispose());
  if (accountManager) cleanup.push(() => accountManager.dispose());
  const runtime = await ChatRuntimeManager.create({
    homeDir, getConfig, providerRegistry: registry, accountManager, baseEnv: { HOME: homeDir },
    resolveWorkspace: id => ({
      id, cwd: homeDir, name: "fixture", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }),
  });
  cleanup.push(() => runtime.dispose());
  const create = (mode: PermissionMode) => runtime.createSession({ workspaceId: "ws", provider, mode });
  const { sessionId } = await create("ask");
  const state = () => runtime.peekSession(sessionId)!;
  const send = (prompt: string) => runtime.sendTurn(sessionId, { prompt });
  const idle = () => runtime.waitForIdle(sessionId);
  return {
    provider, runtime, sessionId, create, state, send, idle,
    reply: () => state().messages.at(-1)!,
    async turn(prompt: string) { await send(prompt); await idle(); },
    async wire(): Promise<Message[]> {
      return (await readFile(log, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
    },
  };
}

describe.each(fixtures)("provider workflows: $name", fixture => {
  it("streams before completion, cancels and accepts another message", async () => {
    const chat = await start(fixture);
    await chat.send(fixture.wait);
    await vi.waitFor(() => expect(chat.reply().text).toMatch(/^working/), 3000);
    expect(chat.state().status).toBe("running");
    await chat.runtime.cancelTurn(chat.sessionId);
    await chat.idle();
    expect(chat.state()).toMatchObject({ status: "idle", pendingPermissions: [] });
    expect(await chat.wire()).toContainEqual(expect.objectContaining({ method: "session/cancel" }));
    await chat.turn("after stop");
    expect(chat.state().status).toBe("idle");
    expect(chat.reply().text).toContain("after stop");
  });

  it("continues with the native session or carries history in the prompt", async () => {
    const chat = await start(fixture);
    await chat.turn("first topic");
    expect(chat.reply().text).toContain("first topic");
    const nativeId = chat.state().nativeId;
    await chat.turn("follow up");
    expect(chat.state().status).toBe("idle");
    expect(chat.reply().text).toContain("follow up");
    expect(chat.reply().text).not.toContain("replayed");
    const wire = await chat.wire();
    const loads = wire.filter(m => m.method === "session/load");
    const prompts = wire.filter(m => m.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    if (fixture.resume) {
      expect(nativeId).toBeTruthy();
      expect(loads.map(m => m.params?.sessionId)).toEqual([nativeId]);
      expect(prompts[1]?.params?.sessionId).toBe(nativeId);
    } else {
      expect(loads).toEqual([]);
      expect(prompts[1]?.params?.prompt?.map(p => p.text).join("")).toContain("first topic");
    }
  });

  it.each(["allow_once", "deny"] as const)("forwards %s without a lasting grant", async decision => {
    const chat = await start(fixture);
    await chat.send(fixture.tool);
    await vi.waitFor(() => expect(chat.state().pendingPermissions).toHaveLength(1), 3000);
    await chat.runtime.respondPermission(chat.sessionId, chat.state().pendingPermissions[0]!.id, decision);
    await chat.idle();
    expect(chat.state()).toMatchObject({ status: "idle", mode: "ask", pendingPermissions: [] });
    expect((await chat.wire()).flatMap(m => m.result?.outcome ?? [])).toEqual([
      { outcome: "selected", optionId: fixture.choices[decision] },
    ]);
    expect(chat.reply().text).toContain(fixture.choices[decision]);
  });

  it("offers only supported modes and never promotes Plan to Ask", async () => {
    const chat = await start(fixture);
    expect(offeredModes(chat.provider)).toEqual(fixture.modes);
    if (fixture.modes.includes("plan")) {
      expect((await chat.create("plan")).mode).toBe("plan");
    } else {
      await expect(chat.create("plan")).rejects.toThrow(/only supports Ask/);
      expect(await chat.wire()).toEqual([]);
    }
  });

  it.each([
    ["bad-key", fixture.authError],
    ["crash", fixture.disconnectError],
  ] as const)("surfaces %s without a silent retry or account change", async (prompt, reason) => {
    const chat = await start(fixture);
    await chat.turn(prompt);
    expect(chat.state()).toMatchObject({ provider: chat.provider, status: "error", mode: "ask", pendingPermissions: [] });
    expect(chat.state().error).toMatch(reason);
    expect(chat.state().accountSwitches ?? []).toEqual([]);
    expect(chat.state().activeAccountId ?? null).toBe(fixture.account ?? null);
    const wire = await chat.wire();
    expect(wire.filter(m => m.method === "session/prompt")).toHaveLength(1);
    expect(wire.filter(m => m.method === "initialize")).toHaveLength(1);
    const modes = wire.filter(m => m.method === "session/set_mode").map(m => m.params?.modeId);
    expect(modes).toEqual(fixture.askMode ? [fixture.askMode] : []);
  });
});
