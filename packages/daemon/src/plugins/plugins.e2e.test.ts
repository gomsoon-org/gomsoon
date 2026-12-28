import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ProviderConfigSchema, type ChatSessionState, type PluginSummary } from "@gomsoon/protocol";
import { startDaemon, type DaemonOptions, type RunningDaemon } from "../index.js";
import { PluginProcess } from "./process.js";

/**
 * A real daemon running real plugin processes. A fake Claude calls the tool named in a prompt of the
 * form `TOOL {"name":…,"args":…}` through the MCP server it was given.
 */
const EXAMPLES = fileURLToPath(new URL("../../../plugin-sdk/examples/", import.meta.url));

const FAKE_CLAUDE = `#!/usr/bin/env node
import readline from "node:readline";
const argv = process.argv.slice(2);
const server = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]).mcpServers.gomsoon;
const authorization = server.headers.Authorization.replace("\${GOMSOON_MCP_TOKEN}", process.env.GOMSOON_MCP_TOKEN);
const out = (m) => console.log(JSON.stringify(m));
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const { name, args } = JSON.parse(msg.message.content.slice(5));
  const res = await fetch(server.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.text();
  const data = body.startsWith("{") ? body : body.split("\\n").find((l) => l.startsWith("data: ")).slice(6);
  const answer = JSON.parse(data);
  out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: JSON.stringify(answer.result ?? answer.error) } } });
  out({ type: "result", subtype: "success", is_error: false });
});
`;

const roots: string[] = [];
const daemons: RunningDaemon[] = [];

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.close();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

async function start(options: Partial<DaemonOptions> = {}, env: NodeJS.ProcessEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), "gomsoon-plugins-"));
  roots.push(root);
  const claude = join(root, "fake-claude.mjs");
  await writeFile(claude, FAKE_CLAUDE, { mode: 0o755 });
  await mkdir(join(root, "repo"));
  const daemon = await startDaemon({
    homeDir: join(root, "home"),
    autoDiscoverDefaultAccounts: false,
    accountRoots: { homeDir: join(root, "userhome") },
    baseEnv: { ...process.env, ...env },
    scannerRoots: {
      claudeDir: join(root, "claude"),
      codexDir: join(root, "codex"),
      geminiDir: join(root, "gemini"),
    },
    config: {
      port: 0,
      catalogRefreshTimeoutMs: 1_000,
      providers: { claude: ProviderConfigSchema.parse({ command: claude }) },
    },
    pluginTiming: { stopStepMs: 300 },
    ...options,
  });
  daemons.push(daemon);

  const api = async <T = any>(method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const workspaceId = (await api("POST", "/api/workspaces", { cwd: join(root, "repo") })).body
    .workspace.id as string;

  const install = (source: string) =>
    api<{ plugin: PluginSummary; message?: string }>("POST", "/api/plugins", { source, turnOn: true });
  const plugin = async (id: string) =>
    (await api<{ plugin: PluginSummary }>("GET", `/api/plugins/${id}`)).body.plugin;
  const ask = (id: string, name: string, input?: unknown) =>
    api("POST", `/api/plugins/${id}/requests/${name}`, { input });

  /** Has an agent call a tool, and returns what it was told. */
  const callTool = async (name: string, args: unknown) => {
    const chat = (
      await api("POST", "/api/chat/sessions", { workspaceId, provider: "claude", mode: "auto" })
    ).body.session.sessionId as string;
    await api("POST", `/api/chat/sessions/${chat}/turns`, {
      prompt: `TOOL ${JSON.stringify({ name, args })}`,
    });
    const text = await eventually(async () => {
      const state = (await api("GET", `/api/chat/sessions/${chat}`)).body.session as ChatSessionState;
      const reply = state.messages.find((m) => m.role === "assistant" && !m.streaming && m.text);
      return reply?.text;
    });
    const result = JSON.parse(text) as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: result.isError === true, text: result.content[0]!.text };
  };

  /** A plugin written for one test. */
  const write = async (id: string, source: string, requirement = ">=0.1.0") => {
    const dir = join(root, "plugins-src", id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "gomsoon-plugin.json"),
      JSON.stringify({ id, requirements: { gomsoon: requirement } }),
    );
    await writeFile(join(dir, "daemon.ts"), source);
    return dir;
  };

  return { daemon, root, workspaceId, api, install, plugin, ask, callTool, write };
}

async function eventually<T>(probe: () => Promise<T | undefined | false>): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Connects, sends one line, and resolves with the line that comes back. */
function question(socketPath: string, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath, () => socket.write(`${text}\n`));
    let received = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => (received += chunk));
    socket.on("end", () => resolve(received.trimEnd()));
    socket.on("error", reject);
  });
}

describe("the example plugins", () => {
  it("adds a tool that an agent can call", async () => {
    const h = await start();
    const installed = await h.install(join(EXAMPLES, "word-count"));
    expect(installed.body.plugin).toMatchObject({ status: "running", tools: ["count_words"] });

    const answer = await h.callTool("count_words", { text: "one two  three" });
    expect(answer).toEqual({ isError: false, text: '{"words":3}' });
    expect((await h.ask("word-count", "last")).body).toEqual({ output: { words: 3 } });
  });

  it("waits on a local socket for an answer from its screen and returns it", async () => {
    const h = await start();
    await h.install(join(EXAMPLES, "ask-over-socket"));
    const socketPath = (await h.ask("ask-over-socket", "socket")).body.output as string;

    const reply = question(socketPath, "Deploy now?");
    const asked = await eventually(async () => {
      const list = (await h.ask("ask-over-socket", "questions")).body.output as Array<{
        id: string;
        question: string;
      }>;
      return list[0];
    });
    expect(asked.question).toBe("Deploy now?");
    await h.ask("ask-over-socket", "answer", { id: asked.id, answer: "not yet" });
    await expect(reply).resolves.toBe("not yet");
  });

  it("loses its tools and stops its background work when turned off, without a restart", async () => {
    const h = await start();
    await h.install(join(EXAMPLES, "word-count"));
    await h.install(join(EXAMPLES, "ask-over-socket"));
    const socketPath = (await h.ask("ask-over-socket", "socket")).body.output as string;
    const waiting = question(socketPath, "Still there?");
    expect(PluginProcess.alive).toBe(2);

    await h.api("POST", "/api/plugins/word-count/disable");
    await h.api("POST", "/api/plugins/ask-over-socket/disable");

    expect(PluginProcess.alive).toBe(0);
    // The open question is dropped, and nothing listens any more.
    await waiting.catch(() => {});
    await expect(question(socketPath, "Hello?")).rejects.toThrow(/ENOENT|ECONNREFUSED/);
    const call = await h.callTool("count_words", { text: "one" });
    expect(call.isError).toBe(true);
    expect((await h.ask("word-count", "last")).status).toBe(409);

    await h.api("POST", "/api/plugins/word-count/enable");
    expect((await h.callTool("count_words", { text: "one" })).text).toBe('{"words":1}');
  });
});

describe("a web page", () => {
  it("cannot install a plugin", async () => {
    const h = await start();
    const res = await fetch(`http://127.0.0.1:${h.daemon.port}/api/plugins`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://example.com" },
      body: JSON.stringify({ source: join(EXAMPLES, "word-count"), turnOn: true }),
    });
    expect(res.status).toBe(403);
    expect((await h.api("GET", "/api/plugins")).body).toMatchObject({ enabled: false, plugins: [] });
  });
});

describe("a plugin that needs a newer Gomsoon", () => {
  it("is not installed, and the reason is given", async () => {
    const h = await start({ appVersion: "0.1.0" });
    const refused = await h.install(await h.write("future", "export default () => {};", ">=9.0.0"));
    expect(refused.status).toBe(400);
    expect(refused.body.message).toBe("Needs Gomsoon 9.0.0 or newer. This Mac runs 0.1.0.");
  });

  it("is not loaded when an installed one starts to need it, and the list says why", async () => {
    const h = await start({ appVersion: "0.1.0" });
    const dir = await h.write("moving", "export default () => {};");
    await h.install(dir);
    await h.write("moving", "export default () => {};", ">=9.0.0");
    await h.api("POST", "/api/plugins/moving/reload");
    expect(await h.plugin("moving")).toMatchObject({
      status: "failed",
      error: "Needs Gomsoon 9.0.0 or newer. This Mac runs 0.1.0.",
    });
    expect(PluginProcess.alive).toBe(0);
  });
});

describe("a plugin that misbehaves", () => {
  const healthy = async (h: Awaited<ReturnType<typeof start>>) =>
    expect((await h.api("GET", "/api/workspaces")).status).toBe(200);

  it("throws or never finishes while it starts", async () => {
    const h = await start({ pluginTiming: { loadMs: 5_000, stopStepMs: 300 } });
    await h.install(await h.write("throws", "export default () => { throw new Error('no key'); };"));
    await h.install(await h.write("spins", "export default () => { for (;;) {} };"));
    expect(await h.plugin("throws")).toMatchObject({ status: "failed", error: "no key" });
    expect(await h.plugin("spins")).toMatchObject({
      status: "failed",
      error: "The plugin did not finish loading within 5 s",
    });
    expect(PluginProcess.alive).toBe(0);
    await healthy(h);
  }, 40_000);

  it("loops for ever inside a tool", async () => {
    const h = await start({ pluginTiming: { pingMs: 100, silenceMs: 5_000, stopStepMs: 300 } });
    await h.install(
      await h.write(
        "loops",
        `import { z } from "zod";
         export default (g) => g.tools.add({ name: "loop", description: "Loops", access: "read",
           input: z.object({}), run: () => { for (;;) {} } });`,
      ),
    );
    const answer = await h.callTool("loop", {});
    expect(answer.isError).toBe(true);
    expect(await h.plugin("loops")).toMatchObject({
      status: "failed",
      error: "The plugin stopped answering. See the plugin's log.",
      tools: [],
    });
    await eventually(async () => PluginProcess.alive === 0);
    await healthy(h);
  }, 40_000);

  it("ignores being turned off", async () => {
    const h = await start();
    const source = `
      export default () => {
        process.on("SIGTERM", () => {});
        setInterval(() => {}, 1000);
        return () => new Promise(() => {});
      };`;
    await h.install(await h.write("stubborn", source));
    await h.api("POST", "/api/plugins/stubborn/disable");
    expect(PluginProcess.alive).toBe(0);
    expect(await h.plugin("stubborn")).toMatchObject({ status: "disabled" });
  }, 20_000);

  it("exits, or runs out of memory, while running", async () => {
    // A small heap, so that the plugin runs out quickly.
    const h = await start({}, { NODE_OPTIONS: "--max-old-space-size=96" });
    await h.install(
      await h.write("leaves", "export default () => { setTimeout(() => process.exit(3), 200); };"),
    );
    await h.install(
      await h.write(
        "hoards",
        "export default () => { setTimeout(() => { const all = []; for (;;) all.push(new Array(1e5).fill(Math.random())); }, 200); };",
      ),
    );
    await eventually(async () => (await h.plugin("leaves")).status === "failed");
    await eventually(async () => (await h.plugin("hoards")).status === "failed");
    expect((await h.plugin("leaves")).error).toBe("The plugin exited with code 3. See the plugin's log.");
    expect((await h.plugin("hoards")).error).toMatch(/stopped by SIG|exited with code/);
    await healthy(h);
  }, 30_000);
});

describe("what a plugin can do", () => {
  const source = `
    export default (gomsoon) => {
      const seen = [];
      const prompt = 'TOOL {"name":"list_workspaces","args":{}}';
      gomsoon.on("agent.turn.finished", ({ agent, outcome }) => seen.push({ turn: agent.title, outcome }));
      gomsoon.on("schedule.run.finished", ({ name, outcome }) => seen.push({ schedule: name, outcome }));
      gomsoon.requests.handle("seen", () => seen);
      gomsoon.requests.handle("do", async (directory) => {
        const [workspace] = await gomsoon.workspaces.list();
        const added = await gomsoon.workspaces.add({ directory: workspace.directory });
        const providers = await gomsoon.providers.list();
        const agent = await gomsoon.agents.start({ directory, prompt, title: "From a plugin" });
        await gomsoon.storage.set("last-agent", { id: agent.id });
        return {
          same: added.id === workspace.id,
          providers: providers.map((p) => p.id),
          agent: { mode: agent.mode, directory: agent.directory },
          listed: (await gomsoon.agents.list()).some((a) => a.id === agent.id),
          saved: (await gomsoon.storage.get("last-agent")).id === agent.id,
          notified: (await gomsoon.notify({ title: "Started", body: "An agent", agentId: agent.id })).status,
        };
      });
    };`;

  it("lists, starts agents, keeps data, notifies and hears about turns and schedule runs", async () => {
    const h = await start();
    await h.install(await h.write("busy", source));

    const done = await h.ask("busy", "do", join(h.root, "repo"));
    expect(done.status).toBe(200);
    expect(done.body.output).toMatchObject({
      same: true,
      agent: { mode: "review" },
      listed: true,
      saved: true,
    });
    expect(done.body.output.providers).toContain("claude");
    expect(["sent", "not_sent", "suppressed"]).toContain(done.body.output.notified);

    const schedule = await h.api("POST", "/api/schedules", {
      name: "Nightly",
      prompt: 'TOOL {"name":"list_workspaces","args":{}}',
      cwd: join(h.root, "repo"),
      provider: "claude",
      cron: "0 9 1 * *",
      timeZone: "UTC",
    });
    await h.api("POST", `/api/schedules/${schedule.body.schedule.id}/run`);

    const seen = await eventually(async () => {
      const list = (await h.ask("busy", "seen")).body.output as Array<Record<string, string>>;
      return list.some((e) => e["schedule"] === "Nightly") && list;
    });
    expect(seen).toContainEqual({ turn: "From a plugin", outcome: "completed" });
    expect(seen).toContainEqual({ schedule: "Nightly", outcome: "succeeded" });
  }, 20_000);

  it("tells the app to read the list again when agent tools are switched", async () => {
    const { daemon } = await start();
    const ws = new WebSocket(`ws://${daemon.host}:${daemon.port}/ws`);
    const types: string[] = [];
    ws.addEventListener("message", (event) => types.push(JSON.parse(String(event.data)).type));
    await new Promise((resolve) => ws.addEventListener("open", resolve));
    await daemon.updateConfig({ agentTools: { enabled: false } });
    await expect.poll(() => types).toContain("plugins_updated");
    ws.close();
  });
});

const registration = `let cleaning = false;
export default g => g.providers.add({
  version: 1, id: "sample-agent", capabilities: { stream: true, permission: true, cancel: true },
  async run(turn) {
    if (process.env.INHERITED !== "yes" || process.env.UNRELATED || JSON.stringify(turn).includes("other-secret")) throw Error("environment");
    turn.write("start " + turn.prompt);
    if (turn.prompt === "stuck") return new Promise(() => {});
    if (turn.prompt === "crash") process.exit(1);
    if (cleaning) throw Error("overlapping turns");
    if (turn.prompt === "wait") {
      cleaning = true;
      await new Promise(resolve => turn.signal.addEventListener("abort", () => setTimeout(resolve, 150)));
      cleaning = false;
      return;
    }
    turn.write(await turn.requestPermission("edit", { file: turn.prompt }) ? " allowed" : " denied");
  }
})`;

it("streams plugin turns, asks, cancels and recovers history after failure and removal", async () => {
  const h = await start({ config: { port: 0, providers: {
    claude: ProviderConfigSchema.parse({ env: { UNRELATED: "other-secret" } }),
  } } }, { INHERITED: "yes" });
  const dir = await h.write("sample", registration);
  const installed = (await h.install(dir)).body.plugin;
  expect(installed.status, installed.error ?? "").toBe("running");
  const provider = "sample-agent";
  const made = await h.api("POST", "/api/chat/sessions", { workspaceId: h.workspaceId, provider });
  const path = "/api/chat/sessions/" + made.body.session.sessionId;
  const state = async () => (await h.api("GET", path)).body.session as ChatSessionState;
  const send = async (prompt: string) => (await h.api("POST", path + "/turns", { prompt })).status;
  const idle = () => eventually(async () => !(await state()).activeTurnId);
  for (const decision of ["allow_once", "deny"]) {
    expect(await send(decision)).toBe(202);
    const req = await eventually(async () => (await state()).pendingPermissions[0]);
    expect((await state()).messages.at(-1)?.text).toBe("start " + decision);
    await h.api("POST", path + "/permissions/" + req.id, { decision });
    await idle();
    expect((await state()).messages.at(-1)?.text).toContain(decision === "deny" ? "denied" : "allowed");
  }
  expect(await send("wait")).toBe(202);
  await eventually(async () => (await state()).messages.at(-1)?.text === "start wait");
  await h.api("POST", path + "/cancel");
  await idle();
  expect(await send("after-stop")).toBe(202);
  const follow = await eventually(async () => {
    const chat = await state();
    if (chat.status === "error") throw Error(chat.messages.at(-1)?.text);
    return chat.pendingPermissions[0];
  });
  await h.api("POST", path + "/permissions/" + follow.id, { decision: "allow_once" });
  await idle();
  expect(await send("crash")).toBe(202);
  await eventually(async () => (await h.plugin("sample")).status === "failed");
  await idle();
  await h.api("POST", "/api/plugins/sample/reload");
  for (const action of ["disable", "remove"]) {
    expect(await send(action)).toBe(202);
    await eventually(async () => (await state()).pendingPermissions[0]);
    if (action === "disable") await h.api("POST", "/api/plugins/sample/disable");
    else await h.api("DELETE", "/api/plugins/sample");
    await idle();
    expect((await state()).pendingPermissions).toEqual([]);
    expect(await send("blocked")).not.toBe(202);
    if (action === "disable") await h.api("POST", "/api/plugins/sample/enable");
  }
  expect((await h.install(await h.write("different", registration))).body.plugin.status).toBe("failed");
  expect((await h.install(dir)).body.plugin.status).toBe("running");
  expect((await state()).messages.some(m => m.text === "start allow_once allowed")).toBe(true);
  expect(await send("back")).toBe(202);
  const back = await eventually(async () => (await state()).pendingPermissions[0]);
  await h.api("POST", path + "/permissions/" + back.id, { decision: "allow_once" });
  await idle();
  expect((await state()).messages.at(-1)?.text).toBe("start back allowed");
  expect(await send("stuck")).toBe(202);
  await eventually(async () => (await state()).messages.at(-1)?.text === "start stuck");
  await h.api("POST", path + "/cancel");
  await eventually(async () => (await h.plugin("sample")).status === "failed");
  await idle();
}, 30000);

it.each(['id: "codex"', 'version: 2'])("rejects incompatible plugin registrations: %s", async (field) => {
  const h = await start();
  const source = registration.replace('version: 1, id: "sample-agent"', field.startsWith("id")
    ? "version: 1, " + field : field + ', id: "sample-agent"');
  expect((await h.install(await h.write("invalid", source))).body.plugin.status).toBe("failed");
});
