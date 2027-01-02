import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { CustomAgents } from "../providers/custom.js";
import { createMemorySecretStore } from "../providers/custom-secrets.js";
import { ProviderRegistry } from "../providers/registry.js";
import { ChatRuntimeManager } from "./chat-runtime.js";
import { installHoplite, type HopliteFixtureConfig } from "./hoplite-fixture.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

interface Wire {
  id?: number | string;
  method?: string;
  launch?: string[];
  stopped?: string;
  env?: Record<string, string>;
  params?: { prompt?: { text?: string }[]; _meta?: unknown };
  result?: { outcome?: unknown };
}

async function start(
  config: HopliteFixtureConfig = {}, extraEnv: Record<string, string> = {}, savedEnv?: Record<string, string>,
) {
  const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-hoplite-"));
  cleanup.push(() => rm(homeDir, { recursive: true, force: true }));
  const cli = await installHoplite(homeDir, config);
  const baseEnv = { ...cli.env, ...extraEnv };
  const getConfig = () => DaemonConfigSchema.parse({});
  const agents = new CustomAgents(homeDir, createMemorySecretStore());
  const providerRegistry = new ProviderRegistry(getConfig, {
    baseEnv, identityDirectory: join(homeDir, "identity"),
  });
  cleanup.push(() => providerRegistry.dispose());
  const added = savedEnv
    ? agents.save({ name: "Mine", executable: cli.command, args: ["acp"], env: savedEnv, enabled: true }, providerRegistry)
    : agents.changeCatalog({ id: "hoplite" }, providerRegistry);
  if (added.status !== 200) throw new Error(added.message);
  const provider = added.agent.id;
  const open = () => ChatRuntimeManager.create({
    homeDir, getConfig, providerRegistry, baseEnv,
    resolveWorkspace: (id) => ({
      id, name: "test", cwd: homeDir,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }),
  });
  let runtime = await open();
  cleanup.push(() => runtime.dispose());
  const { sessionId } = await runtime.createSession({ workspaceId: "ws-1", provider });
  const wire = async () =>
    (await readFile(cli.wire, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Wire);
  const state = () => runtime.peekSession(sessionId)!;
  return {
    cli, agents, provider, providerRegistry, sessionId, wire, state, homeDir,
    get runtime() { return runtime; },
    reply: () => state().messages.at(-1)!.text,
    methods: async () => (await wire()).flatMap((m) => m.method ?? []),
    prompts: async () => (await wire()).filter((m) => m.method === "session/prompt"),
    send: (prompt: string) => runtime.sendTurn(sessionId, { prompt }),
    async turn(prompt: string) {
      await runtime.sendTurn(sessionId, { prompt });
      await runtime.waitForIdle(sessionId);
    },
    /** Stops the daemon during a turn and starts it again, with the service in the given state. */
    async interrupt(prompt: string, next: HopliteFixtureConfig) {
      await runtime.sendTurn(sessionId, { prompt });
      await until(() => expect(state().messages.at(-1)!.text).toBe("working"));
      await cli.configure(next);
      await runtime.dispose();
      runtime = await open();
      runtime.startRecovery();
      await until(() => expect(["idle", "error"]).toContain(state().status));
    },
    async restart() {
      await runtime.dispose();
      runtime = await open();
    },
  };
}

/** A busy computer needs more than the second that Vitest waits by default. */
const until = (check: () => void) => vi.waitFor(check, 15_000);
const promptText = (m: Wire) => m.params!.prompt!.map((block) => block.text ?? "").join("");

describe("Hoplite discovery", () => {
  it("finds the CLI in ~/.local/bin and lists the models of a pinned project", async () => {
    const chat = await start();
    expect(await chat.providerRegistry.discoverProvider(chat.provider)).toMatchObject({
      available: true, displayName: "Hoplite", accessModes: ["ask"], attachmentSupport: "none",
      models: [
        { id: "kimi-k3", isDefault: true, supportsReasoningEffort: false, reasoningLevels: [] },
        { id: "opus", isDefault: false },
      ],
    });
  });

  it("is available without models when only the chat's own repository can name the project", async () => {
    const chat = await start({ noProject: true });
    expect(await chat.providerRegistry.discoverProvider(chat.provider)).toMatchObject({ available: true, models: [] });
  });

  it("asks for `hoplite login` at once, and opens no browser", async () => {
    const chat = await start({ signedOut: true });
    const started = Date.now();
    expect(await chat.providerRegistry.discoverProvider(chat.provider)).toMatchObject({
      available: false, error: { code: "auth_required", message: expect.stringContaining("hoplite login") },
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    const [{ env }] = (await chat.wire()) as [Wire];
    expect(env).toMatchObject({ HOPLITE_BROWSER: "none" });
    // With it the CLI leaves a sign-in process behind.
    expect(env).not.toHaveProperty("NO_BROWSER");
  });

  it("notices a missing sign-in when the notice arrives in parts", async () => {
    const chat = await start({ signedOut: "split" });
    expect(await chat.providerRegistry.discoverProvider(chat.provider)).toMatchObject({
      available: false, error: { code: "auth_required" },
    });
    await chat.turn("hello");
    expect(chat.state()).toMatchObject({ status: "error", error: expect.stringContaining("hoplite login") });
  });

  it("opens no browser, whatever a custom agent has saved", async () => {
    const chat = await start({}, {}, { HOPLITE_BROWSER: "open", NO_BROWSER: "1", HOPLITE_PROJECT_ID: "p2" });
    await chat.turn("hello");
    const [{ env }] = (await chat.wire()) as [Wire];
    expect(env).toMatchObject({ HOPLITE_BROWSER: "none", HOPLITE_PROJECT_ID: "p2" });
    expect(env).not.toHaveProperty("NO_BROWSER");
  });

  it("explains a missing CLI and passes on why the project could not be opened", async () => {
    const chat = await start({ openError: { code: -32003, message: "Could not find the Hoplite project. Try again." } });
    expect(await chat.providerRegistry.discoverProvider(chat.provider)).toMatchObject({
      available: false, error: { message: expect.stringContaining("Could not find the Hoplite project") },
    });
    await rm(chat.cli.command);
    expect(await chat.providerRegistry.discoverProvider(chat.provider)).toMatchObject({
      available: false,
      error: { code: "binary_not_found", message: expect.stringContaining("@usehoplite/cli") },
    });
    await chat.turn("hello");
    expect(chat.state()).toMatchObject({ status: "error", error: expect.stringContaining("@usehoplite/cli") });
  });

  it("uses the host's Hoplite setup, but no API key from the environment", async () => {
    const chat = await start({}, {
      XDG_CONFIG_HOME: "/tmp/xdg", HOPLITE_PROJECT_ID: "project-1", HOPLITE_API_KEY: "hop_secret",
    });
    await chat.turn("hello");
    const [{ env, launch }] = (await chat.wire()) as [Wire];
    expect(launch).toEqual(["acp"]);
    expect(env).toMatchObject({ XDG_CONFIG_HOME: "/tmp/xdg", HOPLITE_PROJECT_ID: "project-1" });
    expect(env).not.toHaveProperty("HOPLITE_API_KEY");
  });
});

describe("Hoplite registration", () => {
  it("refuses a second entry for the same CLI, whichever way it was added first", async () => {
    const chat = await start();
    const manual = { name: "Mine", args: ["acp"], env: {}, enabled: true };
    for (const executable of ["hoplite", chat.cli.command]) {
      expect(chat.agents.save({ ...manual, executable }, chat.providerRegistry)).toMatchObject({ status: 409 });
    }
    // Another project is another agent.
    expect(chat.agents.save(
      { ...manual, executable: "hoplite", args: ["acp", "--project", "p2"] }, chat.providerRegistry,
    )).toMatchObject({ status: 200 });

    const home = await mkdtemp(join(tmpdir(), "gomsoon-hoplite-manual-"));
    cleanup.push(() => rm(home, { recursive: true, force: true }));
    const registry = new ProviderRegistry(() => DaemonConfigSchema.parse({}), { identityDirectory: join(home, "identity") });
    cleanup.push(() => registry.dispose());
    const agents = new CustomAgents(home);
    expect(agents.save({ ...manual, executable: chat.cli.command }, registry)).toMatchObject({ status: 200 });
    expect(agents.changeCatalog({ id: "hoplite" }, registry)).toMatchObject({ status: 409 });
    for (const executable of ["hoplite", "hplt"]) {
      expect(agents.save({ ...manual, executable }, registry)).toMatchObject({ status: 409 });
    }
  });

  it("still lets an entry from before the catalog one be edited", async () => {
    const chat = await start();
    const manual = { name: "Mine", executable: chat.cli.command, args: ["acp"], env: {}, enabled: true };
    const home = await mkdtemp(join(tmpdir(), "gomsoon-hoplite-both-"));
    cleanup.push(() => rm(home, { recursive: true, force: true }));
    const id = `acp-${randomUUID()}`;
    const saved = { ...manual, revision: 1, commandVersion: randomUUID() };
    await writeFile(join(home, "custom-agents.json"), JSON.stringify([
      { ...saved, id: `acp-${randomUUID()}`, catalogId: "hoplite", name: "Hoplite", executable: "hoplite" },
      { ...saved, id },
    ]));
    const agents = new CustomAgents(home);
    const registry = new ProviderRegistry(() => DaemonConfigSchema.parse({}), {
      identityDirectory: join(home, "identity"), registrations: agents.registrations(),
    });
    cleanup.push(() => registry.dispose());
    expect(agents.save({ ...manual, id, revision: 1, enabled: false }, registry)).toMatchObject({ status: 200 });
  });
});

describe("Hoplite chats", () => {
  it("compacts the original thread through the extension without sending a chat message", async () => {
    const chat = await start();
    await chat.turn("first");
    const usage = chat.state().contextUsage!;
    expect(usage.compact).toBe(true);
    await chat.runtime.updateSettings(chat.sessionId, { contextChange: { id: usage.id, value: "compact" } });
    await chat.runtime.waitForIdle(chat.sessionId);
    expect(await chat.methods()).toContain("_hoplite/thread/compact");
    expect(await chat.prompts()).toHaveLength(1);
    expect(chat.reply()).toBe("Context compacted.");
  });

  it("streams a reply, follows up on the same thread and keeps the history over a restart", async () => {
    const chat = await start();
    await chat.turn("first");
    expect(chat.reply()).toBe("new first");
    await chat.turn("second");
    expect(chat.reply()).toBe("resumed second");
    await chat.restart();
    await chat.turn("third");
    expect(chat.state().messages.map((m) => m.text)).toEqual([
      "first", "new first", "second", "resumed second", "third", "resumed third",
    ]);
    expect(chat.state().contextUsage).toMatchObject({ used: 48000, window: 262144 });
  });

  it.each([["deny", "rejected"], ["allow_once", "approved"]] as const)("sends %s to the agent", async (decision, text) => {
    const chat = await start();
    await chat.send("run a command");
    await until(() => expect(chat.state().pendingPermissions).toHaveLength(1));
    const [permission] = chat.state().pendingPermissions;
    expect(permission).toMatchObject({ command: "echo hi" });
    await chat.runtime.respondPermission(chat.sessionId, permission!.id, decision);
    await chat.runtime.waitForIdle(chat.sessionId);
    expect(chat.reply()).toBe(text);
  });

  it("never picks an answer to a question, and says where to answer it", async () => {
    const chat = await start();
    await chat.turn("ask me");
    expect((await chat.wire()).find((m) => m.id === "question")?.result?.outcome).toEqual({ outcome: "cancelled" });
    expect(chat.reply()).toContain("Which database?");
    expect(chat.reply()).toContain("SQLite: A local file");
    expect(chat.reply()).toContain("https://app.hoplite.example/threads/thread-1");
    expect(chat.reply()).not.toContain("Skip declines");
    expect(chat.reply()).toContain("answered in Hoplite");
    expect(chat.state().status).toBe("idle");
  });

  it("counts the questions when there are several", async () => {
    const chat = await start();
    await chat.turn("ask me");
    expect(chat.reply()).toContain("(1/2)");
  });

  it("takes down a permission that was decided in Hoplite", async () => {
    const chat = await start();
    await chat.send("decide elsewhere");
    await until(() => expect(chat.state().pendingPermissions).toHaveLength(1));
    await until(() => expect(chat.state()).toMatchObject({ status: "idle", pendingPermissions: [] }));
    expect(chat.reply()).toBe("approved in Hoplite");
    expect((await chat.wire()).find((m) => m.id === "withdrawn")?.result?.outcome).toEqual({ outcome: "cancelled" });
  });

  it("hides saved secrets in questions and failures", async () => {
    const chat = await start({ leak: " s3cret-value" }, {}, { MY_API_KEY: "s3cret-value" });
    await chat.turn("ask me");
    expect(chat.reply()).toContain("[REDACTED]");
    await chat.turn("no credits");
    expect(chat.state().error).toContain("[REDACTED]");
    expect(JSON.stringify(chat.state())).not.toContain("s3cret-value");
  });

  it("reports a failed run as an error", async () => {
    const chat = await start();
    await chat.turn("no credits");
    expect(chat.state()).toMatchObject({
      status: "error", error: expect.stringContaining("Add prepaid credits"),
    });
    await chat.turn("again");
    expect(chat.reply()).toBe("resumed again");
  });

  it("fails at once when the host is signed out, without sending the message", async () => {
    const chat = await start({ signedOut: true });
    await chat.turn("hello");
    expect(chat.state()).toMatchObject({ status: "error", error: expect.stringContaining("hoplite login") });
    expect(await chat.prompts()).toEqual([]);
  });

  it("says why the CLI exited, in the model list and in a chat", async () => {
    const noise = Array.from({ length: 40 }, (_, i) => `hoplite acp: line ${i}`).join("\n");
    const chat = await start({ crash: `${noise}\n\u001b[31mHoplite needs Node.js 22 or newer\u001b[0m` });
    expect(await chat.providerRegistry.discoverProvider(chat.provider)).toMatchObject({
      available: false, error: { message: expect.stringContaining("Hoplite needs Node.js 22 or newer") },
    });
    await chat.turn("hello");
    const { error } = chat.state();
    expect(error).toContain("exited with status 1");
    expect(error).toContain("Hoplite needs Node.js 22 or newer");
    expect(error).not.toContain("line 0\n");
    expect(error).not.toContain("\u001b");
  });

  it("does not repeat what the CLI wrote when the agent has saved secrets", async () => {
    const chat = await start({ crash: "bad key s3cret-value" }, {}, { MY_API_KEY: "s3cret-value" });
    await chat.turn("hello");
    expect(chat.state().error).toContain("exited with status 1");
    expect(chat.state().error).not.toContain("bad key");
    expect(JSON.stringify(await chat.providerRegistry.discoverProvider(chat.provider))).not.toContain("bad key");
  });

  it("names the missing project instead of the provider's internal ID", async () => {
    const chat = await start({ noProject: true });
    await chat.turn("hello");
    expect(chat.state().error).toMatch(/^No Hoplite project/);
  });
});

describe("Hoplite interruptions", () => {
  it.each(["lose connection", "lose process", "partial"])("does not send a message again after '%s'", async (prompt) => {
    const chat = await start();
    await chat.turn(prompt);
    expect(chat.state().status).toBe("error");
    expect(chat.state().error).toContain("https://app.hoplite.example/threads/thread-1");
    if (prompt === "partial") expect(chat.reply()).toBe("half a reply");
    await chat.turn("next");
    // The same thread, so its transcript is there, and the prompt holds the new message alone.
    expect(chat.reply()).toBe("resumed next");
    expect((await chat.prompts()).map(promptText)).toEqual([prompt, "next"]);
    expect(chat.state().messages).toHaveLength(4);
  });

  it("keeps the thread when it cannot be opened for now", async () => {
    const chat = await start();
    await chat.turn("first");
    await chat.cli.configure({ openError: { code: -32003, message: "Hoplite is not available" } });
    await chat.turn("second");
    expect(chat.state()).toMatchObject({ status: "error", error: expect.stringContaining("Hoplite is not available") });
    expect((await chat.methods()).filter((m) => m === "session/new")).toHaveLength(1);
    await chat.cli.configure({});
    await chat.turn("third");
    expect(chat.reply()).toBe("resumed third");
  });

  it("starts a thread with the conversation when the first one was never created", async () => {
    const chat = await start();
    await chat.turn("never arrives");
    expect(chat.state().status).toBe("error");
    await chat.turn("second");
    expect(chat.state().status).toBe("idle");
    expect(chat.reply()).not.toContain(chat.provider);
    expect(promptText((await chat.prompts()).at(-1)!)).toContain("never arrives");
  });

  it("joins a run that is still going, instead of starting another", async () => {
    const chat = await start();
    await chat.turn("lose process");
    await chat.cli.configure({ activeRun: { runId: "run-1", status: "running" } });
    await chat.turn("next");
    expect(chat.reply()).toBe("resumed next");
    expect((await chat.prompts()).at(-1)!.params!._meta).toMatchObject({ hoplite: { delivery: "steer" } });
  });

  const replay = [{ role: "user", text: "please wait" }, { role: "agent", text: "all done" }] as const;
  const lastRun = (status: string) => ({ runId: "run-1", status });

  it("shows the answer of a run that ended while the daemon was away, and sends nothing", async () => {
    const chat = await start();
    await chat.interrupt("please wait", { replay: [...replay], lastRun: lastRun("completed") });
    expect(chat.state().status).toBe("idle");
    expect(chat.reply()).toBe("all done");
    expect(await chat.prompts()).toHaveLength(1);
    await chat.cli.configure({});
    await chat.turn("next");
    expect(chat.reply()).toBe("resumed next");
  });

  it("follows a run that is still going after a restart, and sends nothing", async () => {
    const chat = await start();
    await chat.interrupt("please wait", {
      replay: [...replay].slice(0, 1), activeRun: lastRun("running"), follow: { text: "working, then done", status: "completed" },
    });
    expect(chat.state().status).toBe("idle");
    expect(chat.reply()).toBe("working, then done");
    expect(await chat.prompts()).toHaveLength(1);
  });

  it("says why a run that it follows failed", async () => {
    const chat = await start();
    await chat.interrupt("please wait", {
      replay: [replay[0]], activeRun: lastRun("running"),
      follow: { text: "Out of credits", status: "failed", failure: { title: "Out of credits", message: "Add prepaid credits." } },
    });
    expect(chat.state()).toMatchObject({ status: "error", error: expect.stringContaining("Add prepaid credits.") });
  });

  it("keeps another person's run out of the chat", async () => {
    const chat = await start();
    await chat.interrupt("please wait", {
      replay: [{ role: "user", text: "deploy", other: true }], activeRun: lastRun("running"), follow: { text: "deploying" },
    });
    expect(chat.state().status).toBe("error");
    expect(JSON.stringify(chat.state().messages)).not.toContain("deploying");
  });

  it("shows a finished answer although the chat's model was retired", async () => {
    const chat = await start();
    await chat.runtime.sendTurn(chat.sessionId, { prompt: "first", model: "opus" });
    await chat.runtime.waitForIdle(chat.sessionId);
    await chat.interrupt("please wait", { retiredModel: true, replay: [...replay], lastRun: lastRun("completed") });
    expect(chat.reply()).toBe("all done");
    expect((await chat.methods()).filter((m) => m === "session/set_config_option")).toHaveLength(2);
  });

  it("can stop a run that it follows", async () => {
    const chat = await start();
    await chat.send("please wait");
    await until(() => expect(chat.reply()).toBe("working"));
    await chat.cli.configure({ replay: [...replay].slice(0, 1), activeRun: lastRun("running"), follow: { text: "still working" } });
    await chat.restart();
    chat.runtime.startRecovery();
    await until(() => expect(chat.reply()).toBe("still working"));
    await chat.runtime.cancelTurn(chat.sessionId);
    await chat.runtime.waitForIdle(chat.sessionId);
    expect(await chat.wire()).toContainEqual({ stopped: "thread-1" });
    expect(chat.reply()).not.toContain("did not confirm");
  });

  it.each([
    ["the run failed", { replay: [...replay], lastRun: lastRun("failed") }, "The Hoplite run failed"],
    ["the message never arrived", { replay: [{ role: "user" as const, text: "please wait", other: true }], lastRun: lastRun("completed") }, "is not the last one"],
    ["someone wrote after the message", {
      replay: [replay[0], { role: "user" as const, text: "hold off", other: true }], lastRun: lastRun("cancelled"),
    }, "is not the last one"],
    ["Hoplite cannot tell", { replay: [...replay] }, "could not tell"],
  ])("sends nothing after a restart when %s", async (_, config, error) => {
    const chat = await start();
    await chat.interrupt("please wait", config);
    expect(chat.state()).toMatchObject({ status: "error", error: expect.stringContaining(error) });
    expect(chat.state().error).toContain("https://app.hoplite.example/threads/thread-1");
    expect(await chat.prompts()).toHaveLength(1);
  });

  it("continues a run that the restart itself stopped", async () => {
    const chat = await start();
    await chat.interrupt("please wait", { replay: [...replay].slice(0, 1), lastRun: lastRun("cancelled") });
    expect(chat.state().status).toBe("idle");
    expect(promptText((await chat.prompts()).at(-1)!)).toContain("Resume the interrupted task");
  });

  it("does not open another thread when a restart cannot find the interrupted one", async () => {
    const chat = await start();
    await chat.send("wait");
    await until(() => expect(chat.reply()).toBe("working"));
    await chat.cli.configure({ openError: { code: -32002, message: "Session not found." } });
    await chat.restart();
    chat.runtime.startRecovery();
    await until(() => expect(chat.state().status).toBe("error"));
    expect((await chat.methods()).filter((m) => m === "session/new")).toHaveLength(1);
    expect(await chat.prompts()).toHaveLength(1);
  });
});

describe("stopping a Hoplite run", () => {
  it("waits until the service has stopped it", async () => {
    const chat = await start();
    await chat.send("wait");
    await until(() => expect(chat.reply()).toBe("working"));
    await chat.runtime.cancelTurn(chat.sessionId);
    await chat.runtime.waitForIdle(chat.sessionId);
    expect(await chat.wire()).toContainEqual({ stopped: "thread-1" });
    expect(chat.state().status).toBe("idle");
    expect(chat.reply()).not.toContain("did not confirm");
  });

  it("says so when the service does not confirm the stop", async () => {
    const chat = await start({ ignoreCancel: true });
    await chat.send("wait");
    await until(() => expect(chat.reply()).toBe("working"));
    await chat.runtime.cancelTurn(chat.sessionId);
    await chat.runtime.waitForIdle(chat.sessionId);
    expect(chat.reply()).toContain("did not confirm the stop");
    expect(chat.reply()).toContain("https://app.hoplite.example/threads/thread-1");
  });

  it("says it once when a stop is asked for twice", async () => {
    const chat = await start({ ignoreCancel: true });
    await chat.send("wait");
    await until(() => expect(chat.reply()).toBe("working"));
    await Promise.all([chat.runtime.cancelTurn(chat.sessionId), chat.runtime.cancelTurn(chat.sessionId)]);
    await chat.runtime.waitForIdle(chat.sessionId);
    expect(chat.reply().split("did not confirm the stop")).toHaveLength(2);
  });
});
