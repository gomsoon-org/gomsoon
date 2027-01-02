import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { startDaemon } from "./index.js";
import { createMemorySecretStore } from "./providers/custom-secrets.js";
import { registeredFixture } from "./chat/registered-fixture.js";

it("keeps custom commands local, stops disabled agents and preserves history across restart", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "agent-test-"));
  const customAgentSecretStore = createMemorySecretStore();
  const start = () =>
    startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0 },
      autoDiscoverDefaultAccounts: false,
      customAgentSecretStore,
    });
  let daemon = await start();
  const call = (path: string, body?: object, origin?: string) =>
    fetch(`http://127.0.0.1:${daemon.port}/api/${path}`, {
      headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
  try {
    const script = join(homeDir, "fixture.mjs");
    await writeFile(script, registeredFixture.replace('"confirm"', '"ask"'));
    const data = {
      name: "Local",
      executable: process.execPath,
      args: [script, "custom-acp"],
      enabled: true,
      env: { TEST_PROVIDER: "yes", API_KEY: "hidden-value" },
    };
    const path = "custom-agents";
    expect((await call(path, data, "https://invalid.example")).status).toBe(403);
    const created = await call(path, data);
    expect(created.status).toBe(200);
    const {
      agents: [agent],
    } = await created.json();
    expect(agent.env.API_KEY).toBeNull();
    expect((await stat(join(homeDir, "custom-agents.json"))).mode & 0o777).toBe(0o600);
    const models = () => call("providers/" + agent.id + "/models").then((r) => r.json());
    expect(await models()).toMatchObject({
      available: true,
      displayName: "Local",
      binaryPath: null,
      models: [],
      attachmentSupport: "none",
    });
    expect(JSON.stringify(await models())).not.toContain(script);
    const full = join(homeDir, "full.mjs");
    await writeFile(
      full,
      registeredFixture
        .replace("agentCapabilities: {", "agentCapabilities: { promptCapabilities: {image:true},")
        .replace("modes: {}", 'models: {availableModels:[{modelId:"code"}]}'),
    );
    const added = await call(path, { ...data, name: "Full", args: [full, "custom-acp"] });
    const second = (await added.json()).agents[1];
    expect(await (await call("providers/" + second.id + "/models")).json()).toMatchObject({
      models: [{ id: "code", provider: second.id }],
      attachmentSupport: "images",
    });
    expect((await call(path, { ...agent, revision: 99 })).status).toBe(409);
    const { session } = await (await call("chat/sessions", { workspaceId: null, provider: agent.id })).json();
    const chat = "chat/sessions/" + session.sessionId;
    const state = async () => (await (await call(chat)).json()).session;
    const send = () => call(chat + "/turns", { prompt: "hang" });
    expect((await send()).ok).toBe(true);
    await vi.waitFor(async () => expect((await state()).messages.at(-1).text).toBe("new hang"), {
      timeout: 5000,
    });
    expect((await call(path, { ...agent, enabled: false })).ok).toBe(true);
    expect((await call(path, agent)).status).toBe(409);
    await vi.waitFor(async () => expect((await state()).status).not.toBe("running"), { timeout: 5000 });
    expect((await send()).ok).toBe(false);
    await daemon.close();
    daemon = await start();
    expect((await state()).messages.some((m: { text: string }) => m.text.includes("new hang"))).toBe(true);
    expect((await models()).enabled).toBe(false);
    expect((await call(path, { ...agent, revision: 2, executable: "missing-acp-91" })).ok).toBe(true);
    expect(await models()).toMatchObject({ available: false, error: { code: "binary_not_found" } });
    expect((await call(path, { ...agent, revision: 3 })).ok).toBe(true);
    const blocked = await send();
    expect(blocked.status).toBe(409);
    const { commandVersion } = await blocked.json();
    expect(commandVersion).toBeTruthy();
    expect((await call(chat + "/turns", { prompt: "hello", confirmedCommand: commandVersion })).ok).toBe(
      true,
    );
    await vi.waitFor(async () => expect((await state()).status).toBe("idle"), { timeout: 5000 });
    expect((await call(chat + "/turns", { prompt: "again" })).ok).toBe(true);
    await vi.waitFor(async () => expect((await state()).status).toBe("idle"));
    expect((await call(path, { ...agent, revision: 4, env: { ...agent.env, PATH: homeDir } })).ok).toBe(true);
    expect((await send()).status).toBe(409);
  } finally {
    await daemon.close();
    await rm(homeDir, { recursive: true, force: true });
  }
}, 20000);
