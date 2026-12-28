import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { ProviderRegistry } from "../providers/registry.js";
import type { ProviderAdapter } from "../providers/types.js";
import { registeredFixture } from "./registered-fixture.js";
import { ChatRuntimeManager } from "./chat-runtime.js";

const provider = "test-5";
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function setup(loadSession = true) {
  const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-registered-"));
  cleanup.push(() => rm(homeDir, { recursive: true, force: true }));
  const script = join(homeDir, "fixture.mjs");
  await writeFile(script, registeredFixture);
  const getConfig = () => DaemonConfigSchema.parse({});
  const adapter: ProviderAdapter = {
    id: provider,
    async discoverModels() { return { binaryPath: process.execPath, models: [] }; },
    buildLaunchSpec(options) {
      expect(options).toMatchObject({ modeId: "ask", model: "test-model" });
      return {
        provider, command: process.execPath, args: [script, "custom-acp"], env: { TEST_PROVIDER: "yes", LOAD_SESSION: String(loadSession) },
        model: options.model, modeId: "confirm", supportsAppendSystemPrompt: false,
        systemPromptDelivery: "prepend_first_prompt",
      };
    },
  };
  return async (registered = true, source = "test") => {
    const providerRegistry = new ProviderRegistry(getConfig, {
      identityDirectory: join(homeDir, source),
      registrations: registered ? [{ source, adapter }] : [],
    });
    cleanup.push(() => providerRegistry.dispose());
    const runtime = await ChatRuntimeManager.create({
      homeDir, getConfig, providerRegistry,
      resolveWorkspace: (id) => ({
        id, name: "test", cwd: homeDir, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      }),
    });
    cleanup.push(() => runtime.dispose());
    return runtime;
  };
}

const request = { workspaceId: "ws-1", provider, model: "test-model" };
it("recovers an interrupted registered ACP turn on the same native session after restart", async () => {
  const start = await setup();
  const runtime = await start();
  const { sessionId } = await runtime.createSession(request);
  await runtime.sendTurn(sessionId, { prompt: "hang" });
  await vi.waitFor(() => expect(runtime.peekSession(sessionId)?.messages.at(-1)?.text).toBe("new hang"), 5000);
  await expect(runtime.sendTurn(sessionId, {
    prompt: "switch", provider: "missing", behavior: "queue",
  })).rejects.toThrow(/missing/);
  expect(runtime.peekSession(sessionId)?.queue?.length ?? 0).toBe(0);
  await runtime.dispose();
  const restarted = await start();
  restarted.startRecovery();
  await restarted.waitForIdle(sessionId);
  const state = await restarted.getSession(sessionId);
  expect(state).toMatchObject({ provider, nativeId: "native-5", status: "idle", mode: "ask" });
  expect(state?.messages[1]).toMatchObject({ provider, text: "new hang", interrupted: true });
  expect(state?.messages.at(-1)?.text).toContain("resumed Resume the interrupted task");
});

it("keeps history readable without the registration and rejects sends before changing the chat", async () => {
  const start = await setup();
  const runtime = await start();
  const { sessionId } = await runtime.createSession(request);
  await runtime.sendTurn(sessionId, { prompt: "first" });
  await runtime.waitForIdle(sessionId);
  await runtime.dispose();
  const missing = await start(false);
  const before = await missing.getSession(sessionId);
  expect(before?.messages.at(-1)).toMatchObject({ provider, text: "new first" });
  await expect(missing.createSession(request)).rejects.toThrow(/test-5/);
  await expect(missing.sendTurn(sessionId, { prompt: "second" })).rejects.toThrow(/test-5/);
  expect(await missing.getSession(sessionId)).toEqual(before);
  await missing.dispose();
  const back = await start();
  await back.sendTurn(sessionId, { prompt: "third" });
  await back.waitForIdle(sessionId);
  expect(back.peekSession(sessionId)?.messages.at(-1)).toMatchObject({ provider, text: "resumed third" });
});

it("sends history to the same adapter when it lacks native session loading", async () => {
  const start = await setup(false);
  const runtime = await start();
  await expect(runtime.createSession({ ...request, mode: "plan" })).rejects.toThrow(/Ask mode/);
  const { sessionId } = await runtime.createSession(request);
  for (const prompt of ["unique first message", "follow up"]) {
    await runtime.sendTurn(sessionId, { prompt });
    await runtime.waitForIdle(sessionId);
  }
  const answer = runtime.peekSession(sessionId)?.messages.at(-1)?.text;
  expect(answer).toContain("unique first message");
  expect(answer).toContain("follow up");
});

it("refuses a different owner when only the chat files are restored", async () => {
  const start = await setup();
  const original = await start();
  const { sessionId } = await original.createSession(request);
  await original.dispose();
  const other = await start(true, "other");
  await expect(other.sendTurn(sessionId, { prompt: "secret" })).rejects.toThrow(/test-5/);
  expect(other.peekSession(sessionId)?.messages).toEqual([]);
});

it("holds interrupted work for manual recovery when the adapter is absent", async () => {
  const start = await setup();
  const original = await start();
  const { sessionId } = await original.createSession(request);
  await original.sendTurn(sessionId, { prompt: "hang" });
  await vi.waitFor(() => expect(original.peekSession(sessionId)?.messages.at(-1)?.text).toBe("new hang"));
  await original.sendTurn(sessionId, { prompt: "queued", behavior: "queue" });
  await original.dispose();
  const missing = await start(false);
  missing.startRecovery();
  await vi.waitFor(() => expect(missing.peekSession(sessionId)?.restartRecovery).toBe("manual"));
  await expect(missing.followUp(sessionId, { action: "resume" })).rejects.toThrow(/test-5/);
  expect(missing.peekSession(sessionId)?.queue).toMatchObject([{ prompt: "queued" }]);
  expect(missing.peekSession(sessionId)?.messages.at(-1)).toMatchObject({ provider, text: "new hang", interrupted: true });
});
