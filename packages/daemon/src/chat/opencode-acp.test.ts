import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonConfigSchema, type PermissionDecision } from "@gomsoon/protocol";
import { OPENCODE_START_TIMEOUT_MS, withOpenCode } from "../providers/opencode.js";
import { ProviderRegistry } from "../providers/registry.js";
import { ChatRuntimeManager } from "./chat-runtime.js";
import { opencodeFixture } from "./opencode-fixture.js";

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

async function start(env: Record<string, string> = {}, catalogRefreshTimeoutMs?: number) {
  const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-opencode-acp-"));
  cleanup.push(() => rm(homeDir, { recursive: true, force: true }));
  const script = join(homeDir, "opencode.mjs");
  const log = join(homeDir, "wire.ndjson");
  const ran = join(homeDir, "ran");
  await writeFile(script, opencodeFixture);
  await writeFile(log, "");
  const live = { ...env };
  const getConfig = () =>
    DaemonConfigSchema.parse({
      ...(catalogRefreshTimeoutMs ? { catalogRefreshTimeoutMs } : {}),
      providers: {
        opencode: {
          command: [process.execPath, script],
          env: { OPENCODE_LOG: log, OPENCODE_RAN: ran, ...live },
        },
      },
    });
  const identityDirectory = join(homeDir, "identity");
  const providerRegistry = new ProviderRegistry(getConfig, {
    identityDirectory,
    registrations: withOpenCode([], identityDirectory),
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
    (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Wire);
  return {
    runtime,
    env: live,
    wire,
    ran: () => existsSync(ran),
    methods: async () => (await wire()).flatMap((m) => m.method ?? []),
    options: async (configId: string) =>
      (await wire())
        .filter((m) => m.method === "session/set_config_option" && m.params?.["configId"] === configId)
        .map((m) => m.params?.["value"]),
    async create(mode?: "plan" | "ask" | "auto", model?: string) {
      return (await runtime.createSession({ workspaceId: "ws-1", provider: "opencode", mode, model })).sessionId;
    },
    async turn(sessionId: string, prompt: string) {
      await runtime.sendTurn(sessionId, { prompt });
      await runtime.waitForIdle(sessionId);
    },
    state: (sessionId: string) => runtime.peekSession(sessionId)!,
    reply: (sessionId: string) => runtime.peekSession(sessionId)!.messages.at(-1)!,
  };
}

describe.each([
  ["OpenCode 2", {}],
  ["OpenCode 1", { OPENCODE_FIXTURE_V1: "1" }],
] as [string, Record<string, string>][])("%s over ACP", (_name, version) => {
  it("refuses a successful response naming the wrong model", async () => {
    const chat = await start({ ...version, STICKY_MODEL: "1" });
    const id = await chat.create("ask", "beta/shared-model");
    await chat.turn(id, "hello");
    expect(await chat.methods()).not.toContain("session/prompt");
    expect(chat.state(id).error).toMatch(/model/);
  });

  it("requires an acknowledged model even without an effort", async () => {
    const chat = await start({ ...version, EMPTY_MODEL_RESPONSE: "1" });
    const id = await chat.create("ask", "beta/shared-model");
    await chat.turn(id, "hello");
    expect(await chat.methods()).not.toContain("session/prompt");
  });

  it("never applies the previous model's choices after an incomplete switch", async () => {
    const chat = await start({ ...version, EMPTY_MODEL_RESPONSE: "1" });
    const id = await chat.create("ask", "beta/shared-model");
    await chat.runtime.sendTurn(id, { prompt: "hello", reasoningEffort: "low" });
    await chat.runtime.waitForIdle(id);
    expect(await chat.methods()).not.toContain("session/prompt");
    expect(await chat.options("effort")).toEqual([]);
  });

  it("sets the vendor effort on each turn after selecting a model", async () => {
    const chat = await start(version);
    const id = await chat.create("ask", "beta/shared-model");
    await chat.runtime.sendTurn(id, { prompt: "hello", reasoningEffort: "low" });
    await chat.runtime.waitForIdle(id);
    await chat.turn(id, "again");
    expect(await chat.options("effort")).toEqual(["low", "low"]);
    expect(chat.reply(id).text).toContain("again");
  });

  it("withholds the prompt when the vendor ignores an effort change", async () => {
    const chat = await start({ ...version, OPENCODE_STICKY_EFFORT: "1" });
    const id = await chat.create();
    await chat.runtime.sendTurn(id, { prompt: "hello", reasoningEffort: "low" });
    await chat.runtime.waitForIdle(id);
    expect(chat.state(id).error).toMatch(/effort/i);
    expect(await chat.methods()).not.toContain("session/prompt");
  });

  it("distinguishes native compaction from a user command", async () => {
    const chat = await start({ ...version, OPENCODE_LISTS_COMPACT: "1" });
    const id = await chat.create();
    await chat.turn(id, "hello");
    const usage = chat.state(id).contextUsage!;
    expect(usage.compact).toBe(!version["OPENCODE_FIXTURE_V1"]);
    if (!usage.compact) return;
    await chat.runtime.updateSettings(id, { contextChange: { id: usage.id, value: "compact" } });
    await chat.runtime.waitForIdle(id);
    expect(chat.reply(id).text).toContain("/compact");
    expect(await chat.methods()).toContain("session/load");
  });

  it("streams a reply, resumes the same session on a follow-up, and records usage", async () => {
    const chat = await start(version);
    const sessionId = await chat.create("ask", "beta/shared-model");
    await chat.turn(sessionId, "first");
    expect(chat.reply(sessionId).text).toBe("opencode[beta/shared-model|build]:first");
    expect(chat.state(sessionId).contextUsage).toMatchObject({ used: 1200, window: 128000 });

    await chat.turn(sessionId, "second");
    expect(chat.reply(sessionId).text).toBe("opencode[beta/shared-model|build]:second");
    const methods = await chat.methods();
    expect(methods.filter((m) => m === "session/new")).toHaveLength(1);
    expect(methods.filter((m) => m === "session/load")).toHaveLength(1);
    expect(await chat.options("model")).toEqual(["beta/shared-model", "beta/shared-model"]);
  });

  it.each<[PermissionDecision, string, boolean]>([
    ["allow_once", "once", true],
    ["allow_session", "once", true],
    ["deny", "reject", false],
  ])("asks before a command that OpenCode would run by itself, and honors %s", async (decision, optionId, runs) => {
    const chat = await start(version);
    const sessionId = await chat.create("ask");
    await chat.runtime.sendTurn(sessionId, { prompt: "use-tool" });
    await vi.waitFor(() => expect(chat.state(sessionId).pendingPermissions).toHaveLength(1));
    expect(chat.ran()).toBe(false);
    const permission = chat.state(sessionId).pendingPermissions[0]!;
    expect(permission.command).toBe("touch marker");
    await chat.runtime.respondPermission(sessionId, permission.id, decision);
    await chat.runtime.waitForIdle(sessionId);

    const answer = (await chat.wire()).find((m) => !m.method && m.id === "perm-1");
    expect(answer?.result?.outcome).toEqual({ outcome: "selected", optionId });
    expect(chat.ran()).toBe(runs);
    expect(chat.state(sessionId).status).toBe("idle");
    if (runs) expect(chat.reply(sessionId).toolCalls[0]).toMatchObject({ status: "done", output: "command output" });
  });

  it("asks before commands in Plan, and runs them unasked only in Allow all", async () => {
    const chat = await start(version);
    const plan = await chat.create("plan");
    await chat.runtime.sendTurn(plan, { prompt: "use-tool" });
    await vi.waitFor(() => expect(chat.state(plan).pendingPermissions).toHaveLength(1));
    await chat.runtime.respondPermission(plan, chat.state(plan).pendingPermissions[0]!.id, "deny");
    await chat.runtime.waitForIdle(plan);
    expect(chat.ran()).toBe(false);

    const auto = await chat.create("auto");
    await chat.turn(auto, "use-tool");
    expect(chat.reply(auto).text).toBe("tool:unasked");
    expect(chat.ran()).toBe(true);
  });

  it("leaves the plan agent when a chat goes from Plan back to Ask", async () => {
    const chat = await start(version);
    const sessionId = await chat.create("plan");
    await chat.turn(sessionId, "look");
    expect(chat.reply(sessionId).text).toBe("opencode[alpha/shared-model|plan]:look");
    chat.env["OPENCODE_START_MODE"] = "plan"; // A loaded session reports the agent it last ran on.
    await chat.runtime.updateSettings(sessionId, { mode: "ask" });
    await chat.turn(sessionId, "do");
    expect(chat.reply(sessionId).text).toBe("opencode[alpha/shared-model|build]:do");
  });

  it.each(["plan", "ask", "auto"] as const)("sends nothing in %s when OpenCode did not load the policy", async (mode) => {
    const chat = await start({ ...version, OPENCODE_IGNORE_PLUGINS: "1" });
    const sessionId = await chat.create(mode);
    await chat.turn(sessionId, "use-tool");
    expect(chat.state(sessionId).status).toBe("error");
    expect(chat.state(sessionId).error).toMatch(/did not switch to the permission/);
    expect(await chat.methods()).not.toContain("session/prompt");
  });

  it("sends nothing when OpenCode keeps another agent than the plan agent", async () => {
    const chat = await start({ ...version, OPENCODE_STICKY_MODE: "1" });
    const sessionId = await chat.create("plan");
    await chat.turn(sessionId, "hello");
    expect(chat.state(sessionId).error).toMatch(/did not switch to the permission/);
    expect(await chat.methods()).not.toContain("session/prompt");
  });

  it("stops an active turn and accepts the next message", async () => {
    const chat = await start(version);
    const sessionId = await chat.create("ask");
    await chat.runtime.sendTurn(sessionId, { prompt: "hang" });
    await vi.waitFor(() => expect(chat.reply(sessionId).text).toBe("working..."));
    await chat.runtime.cancelTurn(sessionId);
    await chat.runtime.waitForIdle(sessionId);
    expect(await chat.methods()).toContain("session/cancel");
    await chat.turn(sessionId, "again");
    expect(chat.reply(sessionId).text).toContain("]:again");
  });

  it("answers a message that starts with a path", async () => {
    const chat = await start(version);
    const sessionId = await chat.create("ask");
    await chat.turn(sessionId, "/Users/dev/app is broken");
    expect(chat.reply(sessionId).text).toContain("/Users/dev/app is broken");
  });

  // A command's template can hold shell commands, which OpenCode runs without asking.
  it("runs OpenCode's commands only in Allow all", async () => {
    const chat = await start(version);
    for (const mode of ["ask", "plan"] as const) {
      const guarded = await chat.create(mode);
      await chat.turn(guarded, "/review main");
      expect(chat.state(guarded).error).toMatch(/\/review.*Allow all/);
    }
    expect(await chat.methods()).not.toContain("session/prompt");
    const free = await chat.create("auto");
    await chat.turn(free, "/review main");
    expect(chat.reply(free).text).toBe("opencode[alpha/shared-model|build]:/review main");
  });

  it("sends /compact in Ask unless it is a command of the user's own", async () => {
    const chat = await start({ ...version, OPENCODE_LISTS_COMPACT: "1" });
    const sessionId = await chat.create("ask");
    await chat.turn(sessionId, "/compact");
    if (version["OPENCODE_FIXTURE_V1"]) expect(chat.state(sessionId).error).toMatch(/\/compact.*Allow all/);
    else expect(chat.reply(sessionId).text).toBe("opencode[alpha/shared-model|build]:/compact");
  });

  it("reports failed turns with OpenCode's reason", async () => {
    const chat = await start(version);
    const failure = async (prompt: string) => {
      const sessionId = await chat.create("ask");
      await chat.turn(sessionId, prompt);
      expect(chat.state(sessionId).status).toBe("error");
      return chat.state(sessionId).error;
    };
    expect(await failure("bad-key")).toMatch(
      version["OPENCODE_FIXTURE_V1"] ? /^Invalid API key$/ : /opencode auth login/,
    );
    expect(await failure("no-quota")).toBe("You have run out of credits");
    expect(await failure("crash")).toContain("server exited unexpectedly");
  });

  it("starts a new session with the earlier messages when the saved one is gone", async () => {
    const chat = await start(version);
    const sessionId = await chat.create("ask");
    await chat.turn(sessionId, "remember blue");
    chat.env["OPENCODE_LOAD_MISSING"] = "1";
    await chat.turn(sessionId, "which color?");
    expect(chat.reply(sessionId).text).toContain("remember blue");
    expect(chat.reply(sessionId).text).toContain("which color?");
  });
});

it("refuses a model OpenCode does not have instead of running another one", async () => {
  const chat = await start();
  const sessionId = await chat.create("ask", "gamma/shared-model");
  await chat.turn(sessionId, "hello");
  expect(chat.state(sessionId).error).toMatch(/OpenCode did not accept the model gamma\/shared-model/);
  expect(await chat.methods()).not.toContain("session/prompt");
});

it("waits longer than a catalog refresh for the first start, when OpenCode 1 installs its plugin package", async () => {
  const chat = await start({ OPENCODE_INIT_DELAY: "1500" }, 1000);
  const sessionId = await chat.create("ask");
  await chat.turn(sessionId, "hello");
  expect(chat.reply(sessionId).text).toContain("]:hello");
});

it("explains the package installation when the first start takes too long", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
    realSetTimeout(run, ms === OPENCODE_START_TIMEOUT_MS ? 300 : ms)) as typeof setTimeout);
  cleanup.push(async () => spy.mockRestore());
  const chat = await start({ OPENCODE_INIT_DELAY: "20000" });
  const sessionId = await chat.create("ask");
  await chat.turn(sessionId, "hello");
  expect(chat.state(sessionId).error).toMatch(/OpenCode did not start in time.*installs a package/);
});

it("stops a turn that is still waiting for OpenCode to start", async () => {
  const chat = await start({ OPENCODE_INIT_DELAY: "20000" });
  const sessionId = await chat.create("ask");
  await chat.runtime.sendTurn(sessionId, { prompt: "hello" });
  await vi.waitFor(async () => expect(await chat.methods()).toContain("initialize"), 5000);
  await chat.runtime.cancelTurn(sessionId);
  await chat.runtime.waitForIdle(sessionId);
  expect(chat.state(sessionId).status).toBe("idle");
  expect(await chat.methods()).not.toContain("session/prompt");
});
