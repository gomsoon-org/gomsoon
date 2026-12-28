import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonConfigSchema, type PermissionDecision, type PermissionMode } from "@gomsoon/protocol";
import { fxAdapter } from "../providers/fx.js";
import { ProviderRegistry } from "../providers/registry.js";
import { ChatRuntimeManager } from "./chat-runtime.js";
import { fxFixture } from "./fx-fixture.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

interface Wire {
  args?: string[];
  id?: number;
  method?: string;
  result?: { outcome?: unknown };
}

async function start(fixture = fxFixture) {
  const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-fx-acp-"));
  cleanup.push(() => rm(homeDir, { recursive: true, force: true }));
  const script = join(homeDir, "fx.mjs");
  const log = join(homeDir, "wire.ndjson");
  await writeFile(script, fixture);
  await writeFile(log, "");
  const env: Record<string, string> = {};
  const getConfig = () =>
    DaemonConfigSchema.parse({
      providers: { fx: { command: [process.execPath, script], env: { FX_LOG: log, ...env } } },
    });
  const providerRegistry = new ProviderRegistry(getConfig, {
    identityDirectory: join(homeDir, "identity"),
    registrations: [{ source: "gomsoon:fx", adapter: fxAdapter }],
  });
  cleanup.push(() => providerRegistry.dispose());
  const now = new Date().toISOString();
  const runtime = await ChatRuntimeManager.create({
    homeDir,
    getConfig,
    providerRegistry,
    resolveWorkspace: (id) => ({ id, name: "test", cwd: homeDir, createdAt: now, updatedAt: now }),
  });
  cleanup.push(() => runtime.dispose());
  const wire = async () =>
    (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Wire);
  return {
    env,
    runtime,
    wire,
    methods: async () => (await wire()).flatMap((m) => m.method ?? []),
    modes: async () => (await wire()).flatMap((m) => m.args?.at(-1) ?? []),
    create: async (mode?: PermissionMode, model?: string) =>
      (await runtime.createSession({ workspaceId: "ws-1", provider: "fx", mode, model })).sessionId,
    async turn(sessionId: string, prompt: string) {
      await runtime.sendTurn(sessionId, { prompt });
      await runtime.waitForIdle(sessionId);
    },
    state: (sessionId: string) => runtime.peekSession(sessionId)!,
    reply: (sessionId: string) => runtime.peekSession(sessionId)!.messages.at(-1)!.text,
  };
}

describe("fx ACP runtime", () => {
  it("streams a reply, resumes the session for a follow-up and records usage", async () => {
    const chat = await start();
    const id = await chat.create("ask", "m2");
    await chat.turn(id, "first");
    expect(chat.reply(id)).toBe("fx[m2|ask]:first");
    expect(chat.state(id).contextUsage).toMatchObject({ used: 105, window: 32768, compact: false });
    await chat.turn(id, "second");
    expect(chat.reply(id)).toBe("fx[m2|ask]:second");
    const methods = await chat.methods();
    expect(methods.filter((m) => m === "session/new")).toHaveLength(1);
    expect(methods.filter((m) => m === "session/load")).toHaveLength(1);
  });

  it("applies each access mode per launch and never writes it to the user's fx settings", async () => {
    const chat = await start();
    const id = await chat.create();
    expect(chat.state(id).mode).toBe("review");
    await chat.turn(id, "one");
    await chat.runtime.updateSettings(id, { mode: "ask" });
    await chat.turn(id, "two");
    await chat.runtime.updateSettings(id, { mode: "auto" });
    await chat.turn(id, "three");
    expect(chat.reply(id)).toBe("fx[m1|full-access]:three");
    expect(await chat.modes()).toEqual(["auto", "ask", "full-access"]);
    expect(await chat.methods()).not.toContain("session/set_mode");
  });

  it("sends nothing when fx starts in another mode", async () => {
    const chat = await start();
    chat.env.FX_IGNORE_MODE = "1";
    const id = await chat.create("ask");
    await chat.turn(id, "do not send");
    expect(chat.state(id)).toMatchObject({ status: "error", error: expect.stringMatching(/did not switch/) });
    expect(await chat.methods()).not.toContain("session/prompt");
  });

  it.each<[PermissionMode, PermissionDecision, string]>([
    ["ask", "allow_once", "allow_once"],
    ["ask", "allow_session", "allow_once"],
    ["ask", "deny", "reject_once"],
    ["review", "deny", "reject_once"],
  ])("in %s mode answers %s with %s", async (mode, decision, optionId) => {
    const chat = await start();
    const id = await chat.create(mode);
    await chat.runtime.sendTurn(id, { prompt: "use-tool" });
    await vi.waitFor(() => expect(chat.state(id).pendingPermissions).toHaveLength(1), 10_000);
    expect(chat.state(id).pendingPermissions[0]).toMatchObject({ command: "touch a.txt" });
    await chat.runtime.respondPermission(id, chat.state(id).pendingPermissions[0]!.id, decision);
    await chat.runtime.waitForIdle(id);
    expect((await chat.wire()).find((m) => m.result)?.result?.outcome).toEqual({ outcome: "selected", optionId });
    expect(chat.reply(id)).toContain("tool:" + optionId);
  });

  it("stops an active turn", async () => {
    const chat = await start();
    const id = await chat.create("ask");
    await chat.runtime.sendTurn(id, { prompt: "hang" });
    await vi.waitFor(() => expect(chat.reply(id)).toBe("working..."), 10_000);
    await chat.runtime.cancelTurn(id);
    await chat.runtime.waitForIdle(id);
    expect(await chat.methods()).toContain("session/cancel");
    expect(chat.state(id).status).toBe("idle");
  });

  it("reports failed turns and keeps the session when the user signed out", async () => {
    const chat = await start();
    const id = await chat.create("ask");
    await chat.turn(id, "first");
    await chat.turn(id, "fail");
    expect(chat.state(id).error).toContain("The model request failed");
    await chat.turn(id, "crash");
    expect(chat.state(id).error).toContain("lost the model");
    chat.env.FX_SIGNED_OUT = "1";
    await chat.turn(id, "signed out");
    expect(chat.state(id).error).toContain("fx login");
    delete chat.env.FX_SIGNED_OUT;
    await chat.turn(id, "back");
    expect(chat.reply(id)).toBe("fx[m1|ask]:back");
    expect((await chat.methods()).filter((m) => m === "session/new")).toHaveLength(1);
  });

  it("keeps the session when another fx process is using it", async () => {
    const chat = await start();
    const id = await chat.create("ask");
    await chat.turn(id, "first");
    chat.env.FX_BUSY = "1";
    await chat.turn(id, "busy");
    expect(chat.state(id)).toMatchObject({ status: "error", error: expect.stringContaining("Session is busy") });
    delete chat.env.FX_BUSY;
    await chat.turn(id, "free");
    expect(chat.reply(id)).toBe("fx[m1|ask]:free");
    expect((await chat.methods()).filter((m) => m === "session/new")).toHaveLength(1);
  });

  it("does not run a turn with an fx executable that is not the coding agent", async () => {
    const chat = await start('console.log("Usage: fx [flags] [code...]");');
    const id = await chat.create("ask");
    await chat.turn(id, "hello");
    expect(chat.state(id).error).toContain("https://fx.sh");
  });
});
