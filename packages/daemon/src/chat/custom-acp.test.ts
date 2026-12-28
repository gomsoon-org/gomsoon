import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonConfigSchema, type PermissionDecision } from "@gomsoon/protocol";
import { ProviderRegistry } from "../providers/registry.js";
import type { ProviderAdapter } from "../providers/types.js";
import { customAcpFixture } from "./custom-acp-fixture.js";
import { ChatRuntimeManager } from "./chat-runtime.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

interface Wire {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown> & { prompt?: Array<{ type: string; text?: string }> };
  result?: { outcome?: { outcome: string; optionId?: string } };
}

const full = {
  init: {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true },
      sessionCapabilities: { additionalDirectories: {} },
      mcpCapabilities: { http: true },
    },
  },
  modes: { currentModeId: "code", availableModes: [{ id: "ask" }, { id: "code" }] },
};

async function start(config: Record<string, unknown> = {}, command = process.execPath) {
  const provider = `acp-${randomUUID()}`;
  const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-custom-acp-"));
  cleanup.push(() => rm(homeDir, { recursive: true, force: true }));
  const script = join(homeDir, "agent.mjs");
  const log = join(homeDir, "wire.ndjson");
  await writeFile(script, customAcpFixture);
  await writeFile(log, "");
  const getConfig = () => DaemonConfigSchema.parse({});
  const adapter: ProviderAdapter = {
    id: provider,
    async discoverModels() { return { binaryPath: command, models: [] }; },
    buildLaunchSpec() {
      return {
        provider, command, args: [script],
        env: { CONFIG: JSON.stringify(config), LOG: log },
        supportsAppendSystemPrompt: false, systemPromptDelivery: "prepend_first_prompt",
      };
    },
  };
  const providerRegistry = new ProviderRegistry(getConfig, {
    identityDirectory: join(homeDir, "identity"),
    registrations: [{ source: "test", adapter }],
  });
  cleanup.push(() => providerRegistry.dispose());
  const events: string[] = [];
  const runtime = await ChatRuntimeManager.create({
    homeDir, getConfig, providerRegistry,
    onEvent: (event) => events.push(event.type),
    resolveWorkspace: (id) => ({
      id, name: "test", cwd: homeDir,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }),
  });
  cleanup.push(() => runtime.dispose());
  const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider });

  const wire = async (): Promise<Wire[]> =>
    (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Wire);
  return {
    runtime, sessionId, wire, events,
    state: () => runtime.peekSession(sessionId)!,
    reply: () => runtime.peekSession(sessionId)!.messages.at(-1)!,
    methods: async () => (await wire()).flatMap((m) => m.method ?? []),
    prompts: async () => (await wire())
      .filter((m) => m.method === "session/prompt")
      .map((m) => m.params!.prompt!.map((block) => block.text ?? "").join("")),
    async turn(prompt: string) {
      await runtime.sendTurn(sessionId, { prompt });
      await runtime.waitForIdle(sessionId);
    },
    async pending() {
      await vi.waitFor(() => expect(runtime.peekSession(sessionId)?.pendingPermissions.length).toBe(1));
      return runtime.peekSession(sessionId)!.pendingPermissions[0]!;
    },
  };
}

/** What the daemon answered to the agent's permission request with this id. */
const outcome = (wire: Wire[], id: string) => wire.find((m) => !m.method && m.id === id)?.result?.outcome;

describe("custom ACP agents", () => {
  it("sets the model through the advertised configuration option", async () => {
    const chat = await start({ init:{agentCapabilities:{loadSession:true}}, configOptions: [{id:"engine", category:"model", options:[{value:"small",name:"Small"}]}] });
    await chat.runtime.sendTurn(chat.sessionId, {prompt:"hello", model:"small"});
    await chat.runtime.waitForIdle(chat.sessionId);
    expect(await chat.methods()).toContain("session/set_config_option");
    expect(chat.reply().text).toBe("reply to hello");
    await chat.turn("again");
    expect(chat.reply().text).toBe("reply to again");
    expect(await chat.methods()).not.toContain("session/set_model");
  });

  it("talks to a minimal agent with only the baseline methods and a text prompt", async () => {
    const chat = await start();
    const uploadId = "a".repeat(32);
    const png = Buffer.from("\x89PNG\r\n\x1a\n0000", "latin1");
    await chat.runtime.attachments.create(chat.sessionId, {
      uploadId, name: "shot.png", mimeType: "image/png", size: png.length,
    });
    await chat.runtime.attachments.append(chat.sessionId, uploadId, 0, png.toString("base64"));
    await chat.runtime.sendTurn(chat.sessionId, { prompt: "look", attachmentIds: [uploadId] });
    await chat.runtime.waitForIdle(chat.sessionId);

    expect(chat.state()).toMatchObject({ status: "idle", mode: "ask" });
    expect(await chat.methods()).toEqual(["initialize", "session/new", "session/prompt"]);
    const [, created, prompt] = await chat.wire();
    expect(created!.params).toEqual({ cwd: expect.any(String), mcpServers: [] });
    expect(prompt!.params!.prompt!.map((block) => block.type)).toEqual(["text"]);
  });

  it("follows up on a loaded session when the agent has no modes and answers load with null", async () => {
    const chat = await start({ init: { agentCapabilities: { loadSession: true } } });
    await chat.turn("first");
    await chat.turn("second");

    expect(chat.state().status).toBe("idle");
    expect(chat.reply().text).toBe("reply to second");
    expect(await chat.methods()).toContain("session/load");
  });

  it("confirms Ask mode on new and loaded sessions of a full agent", async () => {
    const chat = await start(full);
    await chat.turn("first");
    await chat.turn("second");

    expect(chat.state().status).toBe("idle");
    expect(chat.reply().text).toBe("reply to second");
    const modes = (await chat.wire()).filter((m) => m.method === "session/set_mode");
    expect(modes.map((m) => m.params!["modeId"])).toEqual(["ask", "ask"]);
  });

  it("does not send the prompt when the agent has modes but no Ask mode", async () => {
    const chat = await start({
      modes: { currentModeId: "bypass", availableModes: [{ id: "bypass" }, { id: "default" }] },
    });
    await chat.turn("first");

    expect(chat.state().status).toBe("error");
    expect(chat.state().error).toMatch(/did not switch/);
    expect(await chat.methods()).toEqual(["initialize", "session/new"]);
  });

  it("keeps the history on a followup when the agent's session ID cannot be saved", async () => {
    const chat = await start({ sessionId: "session:1" });
    await chat.turn("unique first message");
    await chat.turn("follow up");

    expect((await chat.prompts())[1]).toContain("unique first message");
  });

  it.each<[PermissionDecision, string]>([
    ["allow_once", "allow_once-id"],
    ["allow_session", "allow_once-id"],
    ["deny", "reject_once-id"],
  ])("answers a permission request on %s without a lasting grant", async (decision, optionId) => {
    const chat = await start(full);
    await chat.runtime.sendTurn(chat.sessionId, { prompt: "use tool" });
    const permission = await chat.pending();
    // The request held only the call id, so the card takes its text from the tool call.
    expect(permission.toolName).toBe("Write notes");
    expect(permission.input).toContain("notes.txt");

    await chat.runtime.respondPermission(chat.sessionId, permission.id, decision);
    await chat.runtime.waitForIdle(chat.sessionId);

    expect(outcome(await chat.wire(), "perm")).toEqual({ outcome: "selected", optionId });
    expect(chat.reply().toolCalls).toMatchObject([
      { id: "call-1", name: "Write notes", status: "done", output: `outcome ${optionId}` },
    ]);
  });

  it("asks again when a later turn reuses the call ID of a session grant", async () => {
    const chat = await start(full);
    await chat.runtime.sendTurn(chat.sessionId, { prompt: "use tool" });
    const first = await chat.pending();
    await chat.runtime.respondPermission(chat.sessionId, first.id, "allow_session");
    await chat.runtime.waitForIdle(chat.sessionId);

    await chat.runtime.sendTurn(chat.sessionId, { prompt: "other file, use tool" });
    const second = await chat.pending();
    expect(second.input).toContain("secrets.txt");
    await chat.runtime.respondPermission(chat.sessionId, second.id, "deny");
    await chat.runtime.waitForIdle(chat.sessionId);
  });

  it("cancels the request instead of picking allow_always when that is the only grant", async () => {
    const chat = await start({ options: ["allow_always"] });
    await chat.runtime.sendTurn(chat.sessionId, { prompt: "use tool" });
    const permission = await chat.pending();
    await chat.runtime.respondPermission(chat.sessionId, permission.id, "allow_once");
    await chat.runtime.waitForIdle(chat.sessionId);

    expect(outcome(await chat.wire(), "perm")).toEqual({ outcome: "cancelled" });
  });

  it("answers an open permission request as cancelled when the turn is stopped", async () => {
    const chat = await start();
    await chat.runtime.sendTurn(chat.sessionId, { prompt: "use tool" });
    await chat.pending();
    await chat.runtime.cancelTurn(chat.sessionId);
    await chat.runtime.waitForIdle(chat.sessionId);

    expect(await chat.methods()).toContain("session/cancel");
    expect(outcome(await chat.wire(), "perm")).toEqual({ outcome: "cancelled" });
    expect(chat.state()).toMatchObject({ status: "idle", pendingPermissions: [] });
  });

  it("does not prompt the user for a request that arrives after the turn was stopped", async () => {
    const chat = await start({ lateRequest: true });
    await chat.runtime.sendTurn(chat.sessionId, { prompt: "wait" });
    await vi.waitFor(() => expect(chat.reply().text).toBe("working"));
    await chat.runtime.cancelTurn(chat.sessionId);
    await chat.runtime.waitForIdle(chat.sessionId);

    expect(chat.events).not.toContain("chat_permission_requested");
    expect(outcome(await chat.wire(), "late")).toEqual({ outcome: "cancelled" });
    expect(chat.state()).toMatchObject({ status: "idle", pendingPermissions: [] });
  });

  it.each([
    ["the agent refuses initialize", { initError: "Sign in first" }, /Sign in first/],
    // Stderr of a custom agent is not shown, as it may hold secrets.
    ["the process exits", { exit: "agent crashed" }, /exited with status 3$/],
    ["the protocol version is unknown", { init: { protocolVersion: 2 } }, /protocol version 2/],
  ])("ends the turn with an error when %s", async (_name, config, message) => {
    const chat = await start(config);
    await chat.turn("hello");

    expect(chat.state().status).toBe("error");
    expect(chat.state().error).toMatch(message);
    expect(await chat.methods()).not.toContain("session/new");
  });

  it("ends the turn with an error when the command does not exist", async () => {
    const chat = await start({}, join(tmpdir(), `missing-${randomUUID()}`));
    await chat.turn("hello");

    expect(chat.state().status).toBe("error");
    expect(chat.state().error).toMatch(/ENOENT/);
  });
});
