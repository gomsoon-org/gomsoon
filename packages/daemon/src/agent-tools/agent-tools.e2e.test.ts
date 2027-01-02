import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AccountsStateSchema,
  ProviderConfigSchema,
  type ChatSessionState,
} from "@gomsoon/protocol";
import { startDaemon, type RunningDaemon } from "../index.js";

/**
 * A real daemon with fake provider CLIs. A prompt of the form `TOOL {"name":…,"args":…}` makes the
 * fake Claude call that tool through the MCP server it was given and answer with the result.
 */
/** The MCP client the fake CLIs share. */
const MCP_CLIENT = `
const callMcp = async (url, authorization, name, args) => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.text();
  const data = body.startsWith("{") ? body : body.split("\\n").find((l) => l.startsWith("data: ")).slice(6);
  const answer = JSON.parse(data);
  return JSON.stringify(answer.result ?? answer.error);
};
`;

const FAKE_CLAUDE = `#!/usr/bin/env node
import { appendFileSync, existsSync } from "node:fs";
import readline from "node:readline";
const argv = process.argv.slice(2);
// The standalone title process has no MCP server and is not a chat launch.
if (argv.includes("--no-session-persistence")) process.exit(0);
const at = argv.indexOf("--mcp-config");
const config = at >= 0 ? JSON.parse(argv[at + 1]) : null;
const server = config?.mcpServers?.gomsoon ?? null;
const token = process.env.GOMSOON_MCP_TOKEN ?? null;
const sessionId = process.env.GOMSOON_SESSION_ID ?? null;
const workspaceId = process.env.GOMSOON_WORKSPACE_ID ?? null;
const confirmToken = process.env.GOMSOON_CONFIRM_TOKEN ?? null;
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cli: "claude", argv, token, sessionId, workspaceId, confirmToken, url: server?.url ?? null }) + "\\n");
const out = (m) => console.log(JSON.stringify(m));
const reply = (text) => {
  out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  out({ type: "result", subtype: "success", is_error: false });
};
${MCP_CLIENT}let canceled = false;
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "control_response") {
    const body = msg.response?.response ?? {};
    if ("action" in body) return reply(JSON.stringify(body));
    return reply("permission " + body.behavior);
  }
  if (msg.type !== "user") return;
  const prompt = msg.message.content;
  if (prompt.startsWith("TOOL ")) {
    const { name, args } = JSON.parse(prompt.slice(5));
    const authorization = server.headers.Authorization.replace("\${GOMSOON_MCP_TOKEN}", token);
    reply(await callMcp(server.url, authorization, name, args));
  } else if (prompt === "NEEDS PERMISSION") {
    out({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm build" } } });
  } else if (prompt.startsWith("ELICIT ")) {
    const kind = prompt.slice(7);
    const reqId = "elicit-1";
    out({
      type: "control_request",
      request_id: reqId,
      request: {
        subtype: "elicitation",
        mcp_server_name: kind === "OTHER" ? "other_server" : "google_helper",
        mode: kind === "URL" ? "url" : "form",
        message: "Update sheet",
        requested_schema: {
          type: "object",
          required: ["approval_choice"],
          properties: {
            approval_choice: {
              type: "string",
              title: "Allow this change?",
              enum: ["ALLOW_ONCE", kind === "ALWAYS" ? "ALWAYS" : "DENY_ONCE"],
              enumNames: ["Allow once", "Deny"],
            },
          },
        },
      },
    });
    if (kind === "CANCEL") {
      setTimeout(() => {
        if (canceled) return;
        canceled = true;
        out({ type: "control_cancel_request", request_id: reqId });
        setTimeout(() => reply("canceled"), 60);
      }, 150);
    }
  } else if (prompt.startsWith("HOLD ")) {
    const release = prompt.slice(5);
    const timer = setInterval(() => {
      if (existsSync(release)) { clearInterval(timer); reply("released"); }
    }, 20);
  } else {
    reply("claude says: " + prompt);
  }
});
`;

const FAKE_CODEX = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const out = (m) => console.log(JSON.stringify(m));
const record = (entry) => appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cli: "codex", ...entry }) + "\\n");
const say = (delta) => {
  out({ method: "item/agentMessage/delta", params: { delta } });
  out({ method: "turn/completed", params: { turn: { status: "completed" } } });
};
${MCP_CLIENT}
let server;
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.method && msg.id === "form") return say(JSON.stringify(msg.result ?? msg.error));
  if (msg.method === undefined && msg.id === "ask-1") return say("approval " + msg.result?.action);
  if (msg.method === "initialize") return out({ id: msg.id, result: {} });
  if (msg.method === "model/list") return out({ id: msg.id, result: { data: [] } });
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    server = msg.params.config?.["mcp_servers.gomsoon"];
    record({ method: msg.method, params: msg.params, token: process.env.GOMSOON_MCP_TOKEN ?? null });
    return out({ id: msg.id, result: { thread: { id: "codex-thread-1" } } });
  }
  if (msg.method === "turn/start") {
    record({ method: msg.method, params: msg.params });
    out({ id: msg.id, result: { turn: { id: "t1" } } });
    const prompt = msg.params.input[0].text;
    if (prompt.startsWith("TOOL ")) {
      const { name, args } = JSON.parse(prompt.slice(5));
      return say(await callMcp(server.url, "Bearer " + process.env.GOMSOON_MCP_TOKEN, name, args));
    }
    if (prompt.startsWith("FORM ")) {
      return out({ id: "form", method: "mcpServer/elicitation/request", params: {
        threadId: "codex-thread-1", turnId: prompt.endsWith("STALE") ? "old" : "t1",
        serverName: prompt === "FORM OTHER" ? "other_server" : "google_helper", mode: "form",
        _meta: prompt.endsWith("MIXED") ? { codex_approval_kind: "mcp_tool_call" } : null,
        message: "Update sheet", requestedSchema: { type: "object", required: ["approval_choice"],
          properties: { approval_choice: { type: "string", title: "Allow this change?",
            enum: ["ALLOW_ONCE", prompt === "FORM ALWAYS" ? "ALWAYS" : "DENY_ONCE"], enumNames: ["Allow once", "Deny"] } } },
      } });
    }
    if (prompt.startsWith("APPROVE ")) {
      return out({
        id: "ask-1",
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "codex-thread-1",
          serverName: prompt.slice(8),
          message: "Allow this tool?",
          mode: "form",
          requestedSchema: { type: "object", properties: {} },
          _meta: { codex_approval_kind: "mcp_tool_call", tool_params: { q: 1 } },
        },
      });
    }
    say("codex finished the job");
  }
});
`;

const FAKE_AGY = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { connect } from "node:net";
import readline from "node:readline";
const out = (m) => console.log(JSON.stringify({ jsonrpc: "2.0", ...m }));
const record = (entry) => appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cli: "agy", ...entry }) + "\\n");
const askConfirmSocket = (payload, dropAfterMs = 0) => new Promise((resolve) => {
  const sockPath = process.env.GOMSOON_CONFIRM_SOCKET;
  if (!sockPath) return resolve("no-socket");
  const s = connect(sockPath);
  let buf = "";
  s.setEncoding("utf8");
  s.once("connect", () => {
    s.write(JSON.stringify(payload) + "\\n");
    if (dropAfterMs > 0) setTimeout(() => s.destroy(), dropAfterMs);
  });
  s.on("data", (chunk) => { buf += chunk; });
  s.once("error", () => resolve("error"));
  s.once("close", () => resolve(buf.trim() || "closed"));
});
${MCP_CLIENT}
if (process.argv[2] === "models") {
  console.log("gemini-4-neon-high\\tGemini Neon (High)\\ngemini-4-neon-low\\tGemini Neon (Low)");
  process.exit(0);
}
let server;
let promptId;
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return out({ id: msg.id, result: { agentCapabilities: { mcpCapabilities: { http: !process.env.FAKE_NO_HTTP } } } });
  }
  if (msg.method === "session/new") {
    server = msg.params.mcpServers[0];
    record({ method: msg.method, params: msg.params });
    return out({ id: msg.id, result: { sessionId: "agy-1" } });
  }
  if (msg.method === "session/set_model") {
    record({ method: msg.method, params: msg.params });
    return out({ id: msg.id, error: { code: -32602, message: "no such model" } });
  }
  if (msg.method === undefined && msg.id === "ask-1") {
    const text = "permission " + (msg.result.outcome.optionId ?? msg.result.outcome.outcome);
    out({ method: "session/update", params: { sessionId: "agy-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    return out({ id: promptId, result: {} });
  }
  if (msg.method === "session/prompt") {
    const prompt = msg.params.prompt[0].text;
    if (prompt.startsWith("ASK ")) {
      promptId = msg.id;
      const options = [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ];
      return out({ id: "ask-1", method: "session/request_permission", params: { sessionId: "agy-1", toolCall: JSON.parse(prompt.slice(4)), options } });
    }
    if (prompt.startsWith("TOOL ")) {
      const { name, args } = JSON.parse(prompt.slice(5));
      const text = await callMcp(server.url, server.headers[0].value, name, args);
      out({ method: "session/update", params: { sessionId: "agy-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    }
    if (prompt.startsWith("CONFIRM ")) {
      const mode = prompt.slice(8);
      const token = mode === "BAD_TOKEN" ? "0".repeat(64) : (process.env.GOMSOON_CONFIRM_TOKEN ?? "");
      const text = await askConfirmSocket({
        sessionId: process.env.GOMSOON_SESSION_ID ?? "",
        token,
        toolName: "MCP google_helper",
        message: "Create calendar event",
        question: "Allow this exact request once?",
      }, mode === "DROP" ? 150 : 0);
      out({ method: "session/update", params: { sessionId: "agy-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    }
    return out({ id: msg.id, result: {} });
  }
});
`;

interface Harness {
  daemon: RunningDaemon;
  root: string;
  workDir: string;
  log: () => Promise<Array<Record<string, any>>>;
  api: <T = any>(method: string, path: string, body?: unknown) => Promise<{ status: number; body: T }>;
  workspaceId: string;
  restart: () => Promise<void>;
}

const roots: string[] = [];
const daemons: RunningDaemon[] = [];

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.close();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

async function start(seed?: (root: string) => Promise<void>): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "gomsoon-agent-tools-"));
  roots.push(root);
  const bin = join(root, "bin");
  const workDir = join(root, "repo");
  const logPath = join(root, "cli.log");
  await mkdir(bin, { recursive: true });
  await mkdir(workDir, { recursive: true });
  await writeFile(join(bin, "fake-claude.mjs"), FAKE_CLAUDE, { mode: 0o755 });
  await writeFile(join(bin, "fake-codex.mjs"), FAKE_CODEX, { mode: 0o755 });
  await writeFile(join(bin, "agy"), FAKE_AGY, { mode: 0o755 });
  // The fake `agy` has no extension, so Node needs to be told it is a module.
  await writeFile(join(bin, "package.json"), '{"type":"module"}');
  await seed?.(root);

  const boot = async (): Promise<RunningDaemon> => {
    const daemon = await startDaemon({
      homeDir: join(root, "home"),
      autoDiscoverDefaultAccounts: false,
      notificationSender: { send: async () => ({ sent: true }) },
      accountRoots: { homeDir: join(root, "userhome") },
      baseEnv: { ...process.env, PATH: `${bin}${delimiter}${process.env["PATH"]}`, FAKE_LOG: logPath },
      scannerRoots: {
        claudeDir: join(root, "claude"),
        codexDir: join(root, "codex"),
        geminiDir: join(root, "gemini"),
      },
      config: {
        port: 0,
        // The fake CLIs do not answer catalog lookups.
        catalogRefreshTimeoutMs: 3_000,
        providers: {
          claude: ProviderConfigSchema.parse({ command: join(bin, "fake-claude.mjs") }),
          codex: ProviderConfigSchema.parse({ command: join(bin, "fake-codex.mjs") }),
        },
      },
    });
    daemons.push(daemon);
    return daemon;
  };

  const harness = {
    daemon: await boot(),
    root,
    workDir,
    workspaceId: "",
    log: async () =>
      (await readFile(logPath, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    api: async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${harness.daemon.port}${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: (await res.json()) as any };
    },
    restart: async () => {
      await harness.daemon.close();
      harness.daemon = await boot();
    },
  };
  const created = await harness.api("POST", "/api/workspaces", { cwd: workDir });
  harness.workspaceId = created.body.workspace.id;
  return harness;
}

async function waitFor<T>(probe: () => Promise<T | undefined | false>, label: string): Promise<T> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function chat(h: Harness, provider: string, mode = "auto"): Promise<string> {
  const res = await h.api("POST", "/api/chat/sessions", {
    workspaceId: h.workspaceId,
    provider,
    mode,
  });
  return res.body.session.sessionId;
}

async function session(h: Harness, id: string): Promise<ChatSessionState> {
  return (await h.api("GET", `/api/chat/sessions/${id}`)).body.session;
}

async function idle(h: Harness, id: string): Promise<ChatSessionState> {
  return waitFor(async () => {
    const state = await session(h, id);
    return (state.status === "idle" || state.status === "error") && !state.activeTurnId && state;
  }, `${id} to be idle`);
}

/** Runs one turn in which the caller calls one tool, and returns the tool's answer. */
async function callTool(h: Harness, callerId: string, name: string, args: unknown = {}) {
  await idle(h, callerId);
  const sent = await h.api("POST", `/api/chat/sessions/${callerId}/turns`, {
    prompt: `TOOL ${JSON.stringify({ name, args })}`,
  });
  expect(sent.status).toBe(202);
  const prompt = `TOOL ${JSON.stringify({ name, args })}`;
  const answer = await waitFor(async () => {
    const state = await session(h, callerId);
    const at = state.messages.findLastIndex((m) => m.text === prompt);
    const reply = state.messages[at + 1];
    return reply && !reply.streaming && reply.text && reply.text;
  }, `${name} to answer`);
  const parsed = JSON.parse(answer) as { isError?: boolean; content: Array<{ text: string }> };
  const text = parsed.content[0]!.text;
  return { isError: parsed.isError === true, text, data: parsed.isError ? null : JSON.parse(text) };
}

const notes = (state: ChatSessionState) =>
  state.messages.filter((m) => m.role === "user" && m.text.startsWith("[Gomsoon]"));

async function mcp(h: Harness, headers: Record<string, string>, method = "tools/list", params?: unknown) {
  return fetch(`http://127.0.0.1:${h.daemon.port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

describe("built-in agent tools", () => {
  it("lets a Claude agent start a Codex agent with a model and effort and read its answer", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const created = await callTool(h, caller, "create_agent", {
      provider: "codex",
      model: "gpt-test",
      effort: "high",
      prompt: "do the job",
    });
    expect(created.isError).toBe(false);
    const childId = created.data.agentId as string;

    const note = await waitFor(async () => notes(await session(h, caller))[0], "finish message");
    expect(note.text).toContain(childId);
    expect(note.text).toContain("finished");
    expect(note.text).toContain("codex finished the job");

    const runs = await h.log();
    const thread = runs.find((r) => r["cli"] === "codex" && r["method"] === "thread/start")!;
    const turn = runs.find((r) => r["cli"] === "codex" && r["method"] === "turn/start")!;
    expect(thread["params"].model).toBe("gpt-test");
    expect(turn["params"].effort).toBe("high");
    expect(thread["params"].config["mcp_servers.gomsoon"].url).toContain("/mcp");
    expect(thread["token"]).toEqual(expect.any(String));
    expect(thread["token"]).not.toBe(runs.find((r) => r["cli"] === "claude")!["token"]);

    expect((await session(h, childId)).parentSessionId).toBe(caller);
    const listed = await callTool(h, caller, "get_agent_activity", { agentId: childId });
    expect(listed.text).toContain("codex finished the job");
  });

  it("keeps the user's MCP servers and passes the token only in the environment", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    await callTool(h, caller, "list_agents");
    const run = (await h.log()).find((r) => r["cli"] === "claude")!;
    expect(run["argv"]).not.toContain("--strict-mcp-config");
    expect(run["argv"].join(" ")).not.toContain(run["token"]);
  });

  it("gives Antigravity the server through ACP", async () => {
    const h = await start();
    const agy = await chat(h, "antigravity");
    await h.api("POST", `/api/chat/sessions/${agy}/turns`, { prompt: "hello" });
    await idle(h, agy);
    const run = (await h.log()).find((r) => r["cli"] === "agy")!;
    expect(run["params"].mcpServers).toEqual([
      {
        type: "http",
        name: "gomsoon",
        url: expect.stringContaining("/mcp"),
        headers: [{ name: "Authorization", value: expect.stringMatching(/^Bearer \S{32,}$/) }],
      },
    ]);
  });

  it("accepts a token only while its turn runs and until its agent is archived", async () => {
    const h = await start();
    const holder = await chat(h, "claude");
    const other = await chat(h, "claude");
    const release = join(h.root, "release");
    await h.api("POST", `/api/chat/sessions/${holder}/turns`, { prompt: `HOLD ${release}` });
    const token = await waitFor(
      async () => (await h.log()).find((r) => r["cli"] === "claude")?.["token"] as string,
      "token",
    );
    const bearer = { authorization: `Bearer ${token}` };
    expect((await mcp(h, bearer)).status).toBe(200);
    expect((await mcp(h, {})).status).toBe(401);
    expect((await mcp(h, { authorization: "Bearer nope" })).status).toBe(401);
    // No page may call it, not even the daemon's own.
    const ownPage = `http://127.0.0.1:${h.daemon.port}`;
    expect((await mcp(h, { ...bearer, origin: ownPage })).status).toBe(403);

    // The token ends with its turn, without any archiving.
    await writeFile(release, "");
    await idle(h, holder);
    expect((await mcp(h, bearer)).status).toBe(401);

    await rm(release);
    await h.api("POST", `/api/chat/sessions/${holder}/turns`, { prompt: `HOLD ${release}` });
    const tokens = async () => (await h.log()).filter((r) => r["cli"] === "claude");
    const second = await waitFor(async () => (await tokens())[1]?.["token"] as string, "token");
    const next = { authorization: `Bearer ${second}` };
    expect((await mcp(h, next)).status).toBe(200);
    await callTool(h, other, "archive_agent", { agentId: holder });
    expect((await mcp(h, next)).status).toBe(401);
    const listed = await h.api("GET", "/api/chat/sessions");
    expect(listed.body.sessions.map((s: ChatSessionState) => s.sessionId)).not.toContain(holder);
  });

  it("can be turned off in the daemon config", async () => {
    const h = await start();
    const patched = await h.api("PATCH", "/api/config", { agentTools: { enabled: false } });
    expect(patched.status).toBe(200);
    const caller = await chat(h, "claude");
    await h.api("POST", `/api/chat/sessions/${caller}/turns`, { prompt: "hello" });
    await idle(h, caller);
    const run = (await h.log()).find((r) => r["cli"] === "claude")!;
    expect(run["argv"]).not.toContain("--mcp-config");
    expect(run["token"]).toBeNull();

    await h.restart();
    expect(h.daemon.getRedactedConfig().agentTools.enabled).toBe(false);
  });

  it("asks before a change in ask mode and caps a new agent at the caller's mode", async () => {
    const h = await start();
    const caller = await chat(h, "claude", "ask");
    const args = { provider: "claude", prompt: "child work" };

    // A request that can never be allowed is refused without bothering the user.
    const over = await callTool(h, caller, "create_agent", { ...args, mode: "auto" });
    expect(over.isError).toBe(true);
    expect(over.text).toContain("ask mode");
    expect((await session(h, caller)).pendingPermissions).toEqual([]);

    const asked = callTool(h, caller, "create_agent", args);
    const pending = await waitFor(
      async () => (await session(h, caller)).pendingPermissions[0],
      "a permission prompt",
    );
    expect(pending.toolName).toBe("create_agent");
    await h.api("POST", `/api/chat/sessions/${caller}/permissions/${pending.id}`, {
      decision: "deny",
    });
    expect((await asked).text).toContain("denied");

    const planner = await chat(h, "claude", "plan");
    const blocked = await callTool(h, planner, "create_agent", { ...args, mode: "plan" });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("plan mode");
    expect((await callTool(h, planner, "list_agents")).isError).toBe(false);
    const usage = await callTool(h, planner, "get_usage");
    expect(usage.data).toMatchObject({ accounts: [], observedAt: expect.any(Number) });
  });

  it("answers permissions only for agents the caller started", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const stranger = await chat(h, "claude");
    const result = await callTool(h, caller, "respond_to_permission", {
      agentId: stranger,
      requestId: "perm-x",
      decision: "allow_once",
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("did not start");
  });

  it("confirms a whole chat tree, rejects stale consent and undoes only this archive", async () => {
    const h = await start();
    const root = await chat(h, "claude");
    const other = await chat(h, "claude");
    const create = async (from: string) => {
      const id = (await callTool(h, from, "create_agent", { provider: "claude", prompt: "go", notify: false })).data.agentId;
      await idle(h, id);
      await idle(h, from);
      return id as string;
    };
    const post = (path: string, body: object) => h.api("POST", "/api/archive/" + path, body);
    const preview = (sessionId: string) => post("tree-preview", { sessionId });
    const child = await create(root);
    const grandchild = await create(child);
    const old = await create(root);
    expect((await post("chat", { sessionId: old, stop: true })).status).toBe(200);
    expect((await preview(child)).body).toEqual({ tree: null });
    // A completed turn can still be draining its final notification after it reports idle.
    const settled = () => waitFor(async () => {
      const plan = (await preview(root)).body.tree;
      return plan?.running === 0 && plan;
    }, "agent turns to finish");
    const first = await settled();
    expect(first).toMatchObject({ chats: 3, running: 0 });
    const ids = [root, child, grandchild];
    for (let i = 0; i < 4; i++) ids.push(await create(root));
    const archive = (token: string) => post("tree", { sessionId: root, token });
    expect((await archive(first.token)).status).toBe(409);
    const next = await settled();
    await h.api("POST", `/api/chat/sessions/${grandchild}/turns`, { prompt: `HOLD ${join(h.root, "never")}` });
    expect((await archive(next.token)).status).toBe(409);
    const plan = (await preview(root)).body.tree;
    expect(plan).toMatchObject({ chats: 7, running: 1 });
    for (const id of ids) expect((await session(h, id)).archivedAt).toBeFalsy();
    const result = await archive(plan.token);
    expect(result.status).toBe(200);
    for (const id of ids) expect((await session(h, id)).archivedAt).toBeTruthy();
    expect((await session(h, other)).archivedAt).toBeFalsy();
    expect((await archive(plan.token)).status).toBe(409);
    expect((await post("tree-undo", { token: result.body.undo })).status).toBe(200);
    for (const id of ids) expect((await session(h, id)).archivedAt).toBeFalsy();
    expect((await session(h, old)).archivedAt).toBeTruthy();
    expect((await session(h, grandchild)).activeTurnId).toBeFalsy();
  }, 30_000);

  it("lets an agent answer for every agent below it, but not itself, above or beside", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const create = async (from: string) =>
      (await callTool(h, from, "create_agent", { provider: "claude", prompt: "go", notify: false }))
        .data.agentId as string;
    const child = await create(caller);
    await idle(h, child);
    const grandchild = await create(child);
    await idle(h, grandchild);
    const sibling = await create(caller);
    await idle(h, sibling);
    // A request that does not exist shows whether the caller got past the ownership check.
    const answer = async (from: string, agentId: string) =>
      (
        await callTool(h, from, "respond_to_permission", {
          agentId,
          requestId: "perm-x",
          decision: "allow_once",
        })
      ).text;
    expect(await answer(caller, child)).toContain("no longer waiting");
    expect(await answer(caller, grandchild)).toContain("no longer waiting");
    expect(await answer(child, child)).toContain("did not start");
    expect(await answer(grandchild, child)).toContain("did not start");
    expect(await answer(sibling, grandchild)).toContain("did not start");
  });

  it("delivers a saved message once, even when the daemon restarts before crossing it off", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    await idle(h, caller);
    const note = {
      id: "agentnote-00000000-0000-4000-8000-000000000000",
      watcherId: caller,
      agentId: "chat-gone",
      prompt: "[Gomsoon] Agent (chat-gone) finished.",
    };
    const save = async () => {
      await h.daemon.close();
      await writeFile(
        join(h.root, "home", "agent-tools.json"),
        JSON.stringify({ watches: [], outbox: [note] }),
      );
    };
    for (let round = 0; round < 2; round += 1) {
      await save();
      await h.restart();
      await waitFor(async () => notes(await session(h, caller)).length, "the message");
      await idle(h, caller);
    }
    expect(notes(await session(h, caller))).toHaveLength(1);
  });

  it("lets Codex auto call notify_user without approval", async () => {
    const h = await start();
    await h.api("PATCH", "/api/config", { notifications: { enabled: false } });
    const caller = await chat(h, "codex", "auto");
    const reply = await callTool(h, caller, "notify_user", { title: "Ready", body: "Done" });
    expect(reply.data).toEqual({ status: "suppressed", reason: "turned_off" });
  });

  it("asks before each Codex auto change and leaves no child when denied", async () => {
    const h = await start();
    const caller = await chat(h, "codex", "auto");
    const create = async (decision: "allow_once" | "deny") => {
      const result = callTool(h, caller, "create_agent", { provider: "claude", prompt: "child work" });
      const pending = await waitFor(
        async () => (await session(h, caller)).pendingPermissions[0],
        "Codex auto to ask before starting an agent",
      );
      expect(pending.toolName).toBe("create_agent");
      await h.api("POST", `/api/chat/sessions/${caller}/permissions/${pending.id}`, { decision });
      return result;
    };

    const created = await create("allow_once");
    expect(created.isError).toBe(false);
    expect((await session(h, created.data.agentId)).mode).toBe("auto");
    const note = await waitFor(async () => notes(await session(h, caller))[0], "finish message");
    expect(note.text).toContain("claude says: child work");

    const denied = await create("deny");
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("denied");
    const listed = await callTool(h, caller, "list_agents");
    expect(listed.data.agents.map((a: { agentId: string }) => a.agentId).sort()).toEqual(
      [caller, created.data.agentId].sort(),
    );
  });

  it.each([
    ["codex", "full"],
    ["antigravity", "auto"],
  ])("starts a child without asking in %s %s mode", async (provider, mode) => {
    const h = await start();
    const caller = await chat(h, provider, mode);
    const created = await callTool(h, caller, "create_agent", {
      provider: "claude",
      prompt: "child work",
    });
    expect(created.isError).toBe(false);
    const note = await waitFor(async () => notes(await session(h, caller))[0], "finish message");
    expect(note.text).toContain("claude says: child work");
  });

  it("tells a busy caller once, after its turn ends", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const childRelease = join(h.root, "child");
    const callerRelease = join(h.root, "caller");
    const created = await callTool(h, caller, "create_agent", {
      provider: "claude",
      prompt: `HOLD ${childRelease}`,
    });
    await idle(h, caller);
    await h.api("POST", `/api/chat/sessions/${caller}/turns`, { prompt: `HOLD ${callerRelease}` });
    await writeFile(childRelease, "");
    await idle(h, created.data.agentId);
    expect(notes(await session(h, caller))).toEqual([]);

    await writeFile(callerRelease, "");
    await waitFor(async () => notes(await session(h, caller))[0], "finish message");
    await idle(h, caller);
    expect(notes(await session(h, caller))).toHaveLength(1);
  });

  it("reports an agent that a restart cut off, once", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    await callTool(h, caller, "create_agent", {
      provider: "claude",
      prompt: `HOLD ${join(h.root, "never")}`,
    });
    await idle(h, caller);
    await h.restart();
    const note = await waitFor(async () => notes(await session(h, caller))[0], "the report");
    expect(note.text).toContain("interrupted by a daemon restart");
    await idle(h, caller);
    await h.restart();
    await idle(h, caller);
    expect(notes(await session(h, caller))).toHaveLength(1);
  });

  it("lets the caller answer the permission request of an agent it started", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const created = await callTool(h, caller, "create_agent", {
      provider: "claude",
      mode: "ask",
      prompt: "NEEDS PERMISSION",
    });
    const childId = created.data.agentId as string;
    const note = await waitFor(async () => notes(await session(h, caller))[0], "the question");
    expect(note.text).toContain("waiting for permission");
    expect(note.text).toContain("rm build");

    const pending = await callTool(h, caller, "list_pending_permissions");
    const [request] = pending.data.requests;
    expect(request).toMatchObject({ agentId: childId, toolName: "Bash" });
    await callTool(h, caller, "respond_to_permission", {
      agentId: childId,
      requestId: request.requestId,
      decision: "allow_once",
    });
    const child = await idle(h, childId);
    expect(child.messages.at(-1)!.text).toContain("permission allow");
  });

  it("archives its own chat after saving the answer and leaves its child running", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const release = join(h.root, "release");
    const child = await callTool(h, caller, "create_agent", {
      provider: "claude", prompt: `HOLD ${release}`,
    });
    const result = await callTool(h, caller, "archive_agent", { agentId: caller });
    expect(result.data).toEqual({ archiveAfterReply: true });
    await waitFor(async () => (await session(h, caller)).archivedAt, "self archive");
    const saved = await session(h, caller);
    expect(saved.activeTurnId).toBeFalsy();
    expect(saved.messages.at(-1)!.text).toContain("archiveAfterReply");
    await writeFile(release, "");
    expect((await idle(h, child.data.agentId)).messages.at(-1)!.text).toBe("released");
  });

  it("keeps self cancellation and plan-mode self archive blocked", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    expect((await callTool(h, caller, "cancel_agent", { agentId: caller })).text).toContain("own chat");
    const planner = await chat(h, "claude", "plan");
    expect((await callTool(h, planner, "archive_agent", { agentId: planner })).text).toContain("plan mode");
    expect((await session(h, planner)).archivedAt).toBeFalsy();
  });

  it("does not carry repeated self archive requests into queued work", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const turns = `/api/chat/sessions/${caller}/turns`;
    const release = join(h.root, "release");
    await h.api("POST", turns, { prompt: `HOLD ${release}` });
    const token = await waitFor(async () => (await h.log())[0]?.["token"] as string, "token");
    for (let i = 0; i < 2; i++) {
      const response = await mcp(h, { authorization: `Bearer ${token}` }, "tools/call", {
        name: "archive_agent", arguments: { agentId: caller },
      });
      expect(await response.text()).toContain("archiveAfterReply");
    }
    expect((await h.api("POST", turns, { prompt: "continue", behavior: "queue" })).status).toBe(202);
    await writeFile(release, "");
    await waitFor(async () => (await session(h, caller)).messages.at(-1)?.text === "claude says: continue", "queued reply");
    expect((await idle(h, caller)).archivedAt).toBeFalsy();
  });

  it("keeps the work of agents whose caller is archived", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const other = await chat(h, "claude");
    const release = join(h.root, "release");
    const created = await callTool(h, caller, "create_agent", {
      provider: "claude",
      prompt: `HOLD ${release}`,
    });
    await idle(h, caller);
    await callTool(h, other, "archive_agent", { agentId: caller });
    await writeFile(release, "");
    const child = await idle(h, created.data.agentId);
    expect(child.messages.at(-1)!.text).toBe("released");
    expect(notes(await session(h, caller))).toEqual([]);
  });

  it("requires fresh Google Helper consent even in full access", async () => {
    const h = await start();
    const caller = await chat(h, "codex", "full");
    const path = `/api/chat/sessions/${caller}`;
    for (const decision of ["allow_once", "deny", "allow_session", "legacy"]) {
      await h.api("POST", path + "/turns", { prompt: "FORM DENY_ONCE" });
      const pending = await waitFor(async () => {
        const state = await session(h, caller);
        if (state.status === "idle") throw new Error("Form answered without user input");
        return state.pendingPermissions[0];
      }, "user consent");
      expect(pending).toMatchObject({
        toolName: "MCP google_helper", confirmation: { message: "Update sheet", question: "Allow this change?" },
      });
      await h.api("POST", path + "/permissions/" + pending.id,
        decision === "legacy" ? { decision: "allow_once" } : { decision, confirmedForm: true });
      const reply = (await idle(h, caller)).messages.at(-1)!.text;
      expect(JSON.parse(reply)).toEqual(decision === "allow_once"
        ? { action: "accept", content: { approval_choice: "ALLOW_ONCE" } }
        : { action: "decline" });
    }
    for (const prompt of ["FORM ALWAYS", "FORM MIXED", "FORM STALE", "FORM OTHER"]) {
      await h.api("POST", path + "/turns", { prompt });
      expect(JSON.parse((await idle(h, caller)).messages.at(-1)!.text)).toEqual({ action: "decline" });
    }
    await h.api("POST", path + "/turns", { prompt: "APPROVE google_helper" });
    expect((await idle(h, caller)).messages.at(-1)!.text).toBe("approval accept");
  });

  it("requires fresh Google Helper consent for Claude even in auto mode and honors cancel", async () => {
    const h = await start();
    const caller = await chat(h, "claude", "auto");
    const path = `/api/chat/sessions/${caller}`;
    for (const decision of ["allow_once", "deny", "allow_session", "legacy"]) {
      await h.api("POST", path + "/turns", { prompt: "ELICIT VALID" });
      const pending = await waitFor(async () => {
        const state = await session(h, caller);
        if (state.status === "idle") throw new Error("Claude elicitation answered without user input");
        return state.pendingPermissions[0];
      }, "claude user consent");
      expect(pending).toMatchObject({
        toolName: "MCP google_helper",
        confirmation: { message: "Update sheet", question: "Allow this change?" },
      });
      await h.api(
        "POST",
        path + "/permissions/" + pending.id,
        decision === "legacy" ? { decision: "allow_once" } : { decision, confirmedForm: true },
      );
      const reply = (await idle(h, caller)).messages.at(-1)!.text;
      expect(JSON.parse(reply)).toEqual(
        decision === "allow_once"
          ? { action: "accept", content: { approval_choice: "ALLOW_ONCE" } }
          : { action: "decline" },
      );
    }
    for (const prompt of ["ELICIT ALWAYS", "ELICIT OTHER", "ELICIT URL"]) {
      await h.api("POST", path + "/turns", { prompt });
      expect(JSON.parse((await idle(h, caller)).messages.at(-1)!.text)).toEqual({ action: "decline" });
    }
    await h.api("POST", path + "/turns", { prompt: "ELICIT CANCEL" });
    await waitFor(async () => (await session(h, caller)).pendingPermissions[0], "claude cancelable consent");
    const afterCancel = await idle(h, caller);
    expect(afterCancel.messages.at(-1)!.text).toBe("canceled");
    expect(afterCancel.pendingPermissions).toEqual([]);
    const claudeLogs = (await h.log()).filter((e) => e.cli === "claude");
    expect(claudeLogs.every((e) => e.confirmToken === null)).toBe(true);
  });

  it("relays Antigravity local confirmation socket requests as one-time cards and withdraws on disconnect", async () => {
    const h = await start();
    const caller = await chat(h, "antigravity", "auto");
    const path = `/api/chat/sessions/${caller}`;
    for (const decision of ["allow_once", "deny", "allow_session", "legacy"]) {
      await h.api("POST", path + "/turns", { prompt: "CONFIRM OK" });
      const pending = await waitFor(async () => {
        const state = await session(h, caller);
        if (state.status === "idle") throw new Error("Socket confirmation answered without user input");
        return state.pendingPermissions[0];
      }, "antigravity socket consent");
      expect(pending).toMatchObject({
        toolName: "MCP google_helper",
        confirmation: { message: "Create calendar event", question: "Allow this exact request once?" },
      });
      await h.api(
        "POST",
        path + "/permissions/" + pending.id,
        decision === "legacy" ? { decision: "allow_once" } : { decision, confirmedForm: true },
      );
      const reply = (await idle(h, caller)).messages.at(-1)!.text;
      expect(JSON.parse(reply)).toEqual({ answer: decision === "allow_once" ? "allow" : "deny" });
    }
    await h.api("POST", path + "/turns", { prompt: "CONFIRM BAD_TOKEN" });
    expect((await idle(h, caller)).messages.at(-1)!.text).toBe("closed");

    await h.api("POST", path + "/turns", { prompt: "CONFIRM DROP" });
    await waitFor(async () => (await session(h, caller)).pendingPermissions[0], "dropped socket consent");
    const afterDrop = await idle(h, caller);
    expect(afterDrop.messages.at(-1)!.text).toBe("closed");
    expect(afterDrop.pendingPermissions).toEqual([]);
  });

  it("asks the user before Codex runs a tool of the user's own MCP server", async () => {
    const h = await start();
    const caller = await chat(h, "codex", "ask");
    const turns = `/api/chat/sessions/${caller}/turns`;
    await h.api("POST", turns, { prompt: "APPROVE mine" });
    const pending = await waitFor(
      async () => (await session(h, caller)).pendingPermissions[0],
      "a permission prompt",
    );
    expect(pending.toolName).toBe("MCP mine");
    await h.api("POST", `/api/chat/sessions/${caller}/permissions/${pending.id}`, {
      decision: "allow_once",
    });
    expect((await idle(h, caller)).messages.at(-1)!.text).toBe("approval accept");

    // The daemon's own tools are checked by the daemon, so Codex gets no prompt for them.
    await h.api("POST", turns, { prompt: "APPROVE gomsoon" });
    const state = await idle(h, caller);
    expect(state.messages.at(-1)!.text).toBe("approval accept");
  });

  it("hands an additional Claude account the user's own MCP servers", async () => {
    const h = await start(async (root) => {
      await mkdir(join(root, "userhome"), { recursive: true });
      await mkdir(join(root, "home"), { recursive: true });
      await writeFile(
        join(root, "userhome", ".claude.json"),
        JSON.stringify({
          mcpServers: {
            mine: { command: "my-server", env: { MODE: "fast", API_TOKEN: "sk-secret-value" } },
            port: { command: "my-server", args: ["--port", "3000"] },
            keyed: { command: "my-server", args: ["--api-key", "sk-secret-in-args"] },
            inline: { command: "my-server", args: ["--token=sk-secret-inline"] },
          },
        }),
      );
      const now = "2026-12-23T00:00:00.000Z";
      const account = {
        id: "claude-second",
        provider: "claude",
        label: "Second",
        kind: "isolated",
        createdAt: now,
        updatedAt: now,
      };
      await writeFile(
        join(root, "home", "accounts.json"),
        JSON.stringify(
          AccountsStateSchema.parse({
            version: 1,
            providers: {
              claude: { provider: "claude", accounts: [account] },
              codex: { provider: "codex" },
              gemini: { provider: "gemini" },
            },
          }),
        ),
      );
    });
    // The servers are the user's, so they stay when the built-in tools are off.
    await h.api("PATCH", "/api/config", { agentTools: { enabled: false } });
    const caller = await chat(h, "claude");
    await h.api("POST", `/api/chat/sessions/${caller}/turns`, { prompt: "hello" });
    await idle(h, caller);
    const run = (await h.log()).find((r) => r["cli"] === "claude")!;
    const argv = run["argv"] as string[];
    const config = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]!);
    expect(config.mcpServers).toEqual({
      mine: { command: "my-server", env: { MODE: "fast" } },
      port: { command: "my-server", args: ["--port", "3000"] },
    });
    expect(argv.join(" ")).not.toContain("sk-secret");
    expect(argv).not.toContain("--allowedTools");
  });

  /** A chat that was imported from a CLI, which the user can archive and bring back. */
  async function importedChat(h: Harness): Promise<string> {
    const res = await h.api("POST", "/api/sessions/import", {
      provider: "claude",
      nativeId: "s-import",
    });
    expect(res.status).toBe(201);
    return res.body.session.id;
  }

  const seedImport = async (root: string) => {
    await mkdir(join(root, "claude", "projects", "-repo"), { recursive: true });
    await writeFile(
      join(root, "claude", "projects", "-repo", "s-import.jsonl"),
      `${JSON.stringify({
        type: "user",
        sessionId: "s-import",
        cwd: join(root, "repo"),
        timestamp: "2026-12-22T06:00:00.000Z",
        message: { role: "user", content: "Earlier work" },
      })}\n`,
    );
  };

  it("sends nothing into an imported chat that the user archived", async () => {
    const h = await start(seedImport);
    const caller = await importedChat(h);
    const release = join(h.root, "release");
    await h.api("POST", `/api/chat/sessions/${caller}/turns`, { prompt: "hello" });
    const created = await callTool(h, caller, "create_agent", {
      provider: "claude",
      prompt: `HOLD ${release}`,
    });
    await idle(h, caller);
    expect((await h.api("POST", `/api/sessions/${caller}/archive`)).status).toBe(200);
    await writeFile(release, "");
    await idle(h, created.data.agentId);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(notes(await session(h, caller))).toEqual([]);
  });

  it("lets the user bring back an imported chat that an agent archived", async () => {
    const h = await start(seedImport);
    const imported = await importedChat(h);
    const other = await chat(h, "claude");
    await h.api("POST", `/api/chat/sessions/${imported}/turns`, { prompt: "hello" });
    await idle(h, imported);
    await callTool(h, other, "archive_agent", { agentId: imported });
    expect((await h.api("POST", `/api/sessions/${imported}/unarchive`)).status).toBe(200);
    const sent = await h.api("POST", `/api/chat/sessions/${imported}/turns`, { prompt: "again" });
    expect(sent.status).toBe(202);
  });

  it("reads the status of an imported chat that has not been opened", async () => {
    const h = await start(seedImport);
    const imported = await importedChat(h);
    const caller = await chat(h, "claude");
    const status = await callTool(h, caller, "get_agent_status", { agentId: imported });
    expect(status.isError).toBe(false);
    expect(status.data.agentId).toBe(imported);
  });

  it("shows what is being allowed when an agent in ask mode answers for another", async () => {
    const h = await start();
    const caller = await chat(h, "claude", "ask");
    const allow = async (toolName: string) => {
      const pending = await waitFor(async () => {
        return (await session(h, caller)).pendingPermissions.find((p) => p.toolName === toolName);
      }, `a prompt for ${toolName}`);
      await h.api("POST", `/api/chat/sessions/${caller}/permissions/${pending.id}`, {
        decision: "allow_once",
      });
      return pending;
    };
    const created = callTool(h, caller, "create_agent", {
      provider: "claude",
      prompt: "NEEDS PERMISSION",
    });
    await allow("create_agent");
    const childId = (await created).data.agentId as string;
    const request = await waitFor(
      async () => (await session(h, childId)).pendingPermissions[0],
      "the child's request",
    );
    await waitFor(async () => notes(await session(h, caller)).length, "the question");
    const answered = callTool(h, caller, "respond_to_permission", {
      agentId: childId,
      requestId: request.id,
      decision: "allow_once",
    });
    const prompt = await allow("respond_to_permission");
    expect(prompt.input).toContain("rm build");
    expect((await answered).isError).toBe(false);
  });

  it("passes the effort to Antigravity as part of the model ID", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const created = await callTool(h, caller, "create_agent", {
      provider: "antigravity",
      model: "gemini-4-neon",
      effort: "low",
      prompt: "work",
    });
    expect(created.data.warning).toBeUndefined();
    await idle(h, created.data.agentId);
    const asked = (await h.log()).find((r) => r["method"] === "session/set_model")!;
    expect(asked.params.modelId).toBe("gemini-4-neon-low");
  });

  it("says that Antigravity applies an effort only with a model", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const created = await callTool(h, caller, "create_agent", {
      provider: "antigravity",
      effort: "high",
      prompt: "work",
    });
    expect(created.data.warning).toContain("model");
  });

  it("says so when a provider takes no reasoning effort", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const created = await callTool(h, caller, "create_agent", {
      provider: "gemini",
      effort: "high",
      prompt: "work",
    });
    expect(created.data.warning).toContain("effort");
  });

  it("reads all of a long answer", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const created = await callTool(h, caller, "create_agent", {
      provider: "claude",
      prompt: `FIRST ${"narration ".repeat(3_000)}THE CONCLUSION`,
    });
    const agentId = created.data.agentId as string;
    const note = await waitFor(async () => notes(await session(h, caller))[0], "finish message");
    expect(note.text).toContain("THE CONCLUSION");

    const recent = await callTool(h, caller, "get_agent_activity", { agentId });
    const answer = recent.data.messages.at(-1);
    expect(answer.text).toContain("THE CONCLUSION");
    let offset: number | undefined = 0;
    let whole = "";
    while (offset !== undefined) {
      const page = await callTool(h, caller, "get_agent_activity", {
        agentId,
        messageId: answer.id,
        offset,
      });
      whole += page.data.text;
      offset = page.data.nextOffset;
    }
    expect(whole.startsWith("claude says: FIRST")).toBe(true);
    expect(whole.endsWith("THE CONCLUSION")).toBe(true);
  });

  it("refuses a request whose token ends while its body is still arriving", async () => {
    const h = await start();
    const holder = await chat(h, "claude");
    const release = join(h.root, "release");
    await h.api("POST", `/api/chat/sessions/${holder}/turns`, { prompt: `HOLD ${release}` });
    const token = await waitFor(
      async () => (await h.log()).find((r) => r["cli"] === "claude")?.["token"] as string,
      "token",
    );
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    let finish!: () => void;
    const status = new Promise<number>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: h.daemon.port,
          path: "/mcp",
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(body) },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.write(body.slice(0, 10));
      finish = () => req.end(body.slice(10));
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await writeFile(release, "");
    await idle(h, holder);
    finish();
    expect(await status).toBe(401);
  });

  it("trusts no server name for Codex approvals while the tools are off", async () => {
    const h = await start();
    await h.api("PATCH", "/api/config", { agentTools: { enabled: false } });
    const caller = await chat(h, "codex", "ask");
    await h.api("POST", `/api/chat/sessions/${caller}/turns`, { prompt: "APPROVE gomsoon" });
    const pending = await waitFor(
      async () => (await session(h, caller)).pendingPermissions[0],
      "a permission prompt",
    );
    expect(pending.toolName).toBe("MCP gomsoon");
    await h.api("POST", `/api/chat/sessions/${caller}/permissions/${pending.id}`, {
      decision: "deny",
    });
    await idle(h, caller);
  });

  /** The permission requests of Antigravity 1.6.1 and Gemini CLI 0.74.1 for an MCP tool. */
  const agyAsk = (server: string) => {
    const args = { Arguments: {}, ServerName: server, ToolName: "list_agents" };
    return { name: "call_mcp_tool", args, title: "MCP Tool list_agents", rawInput: args };
  };
  const geminiAsk = (server: string) => ({
    title: "list_agents",
    _meta: { "gemini-cli": { mcp: { server_name: server, tool_name: "list_agents" } } },
  });

  it.each([
    ["antigravity", agyAsk("gomsoon")],
    ["gemini", geminiAsk("gomsoon")],
  ])("leaves the question about its own tools to the daemon for %s", async (provider, toolCall) => {
    const h = await start();
    await h.api("PATCH", "/api/config", { providers: { gemini: { command: join(h.root, "bin", "agy") } } });
    const caller = await chat(h, provider, "ask");
    await h.api("POST", `/api/chat/sessions/${caller}/turns`, {
      prompt: `ASK ${JSON.stringify(toolCall)}`,
    });
    const answer = await waitFor(async () => {
      const state = await session(h, caller);
      expect(state.pendingPermissions).toEqual([]);
      return state.status === "idle" && state.messages.at(-1)?.text;
    }, "the answer without a permission prompt");
    expect(answer).toBe("permission allow");
  });

  it.each([
    ["another MCP server in Antigravity", "antigravity", agyAsk("notes"), {}],
    ["another MCP server in Gemini CLI", "gemini", geminiAsk("notes"), {}],
    [
      "a command that only looks like an agent tool",
      "antigravity",
      {
        name: "run_command",
        args: { CommandLine: "rm build", ServerName: "gomsoon" },
        title: "MCP Tool list_agents",
        rawInput: { CommandLine: "rm build", ServerName: "gomsoon" },
      },
      {},
    ],
    ["fields that belong to Gemini CLI in Antigravity", "antigravity", geminiAsk("gomsoon"), {}],
    ["fields that belong to Antigravity in Gemini CLI", "gemini", agyAsk("gomsoon"), {}],
    [
      "the user's own server of that name while the tools are off",
      "antigravity",
      agyAsk("gomsoon"),
      { agentTools: { enabled: false } },
    ],
    [
      "the user's own server of that name when the CLI cannot reach the agent tools",
      "antigravity",
      agyAsk("gomsoon"),
      { providers: { antigravity: { env: { FAKE_NO_HTTP: "1" } } } },
    ],
  ])("still asks the user over ACP about %s", async (_name, provider, toolCall, config) => {
    const h = await start();
    await h.api("PATCH", "/api/config", { providers: { gemini: { command: join(h.root, "bin", "agy") } } });
    await h.api("PATCH", "/api/config", config);
    const caller = await chat(h, provider, "ask");
    await h.api("POST", `/api/chat/sessions/${caller}/turns`, {
      prompt: `ASK ${JSON.stringify(toolCall)}`,
    });
    const pending = await waitFor(
      async () => (await session(h, caller)).pendingPermissions[0],
      "a permission prompt",
    );
    await h.api("POST", `/api/chat/sessions/${caller}/permissions/${pending.id}`, {
      decision: "deny",
    });
    await idle(h, caller);
    expect((await session(h, caller)).messages.at(-1)?.text).toBe("permission deny");
  });

  it("holds messages while the tools are off", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const release = join(h.root, "release");
    const created = await callTool(h, caller, "create_agent", {
      provider: "claude",
      prompt: `HOLD ${release}`,
    });
    await idle(h, caller);
    await h.api("PATCH", "/api/config", { agentTools: { enabled: false } });
    await writeFile(release, "");
    await idle(h, created.data.agentId);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(notes(await session(h, caller))).toEqual([]);

    await h.api("PATCH", "/api/config", { agentTools: { enabled: true } });
    await waitFor(async () => notes(await session(h, caller))[0], "the held message");
  });

  it("starts even when the notification file cannot be written", async () => {
    const h = await start(async (root) => {
      await mkdir(join(root, "home", "agent-tools.json"), { recursive: true });
    });
    expect(h.daemon.port).toBeGreaterThan(0);
  });

  it("says when Antigravity rejects the chosen model", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const created = await callTool(h, caller, "create_agent", {
      provider: "antigravity",
      model: "nope",
      prompt: "work",
    });
    const child = await idle(h, created.data.agentId);
    expect(child.messages.at(-1)!.text).toContain("did not accept the model nope");
  });

  it("names the sender of a message from another agent", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const other = await chat(h, "claude");
    await callTool(h, caller, "send_agent_message", {
      agentId: other,
      prompt: "please check",
      notify: false,
    });
    const received = (await idle(h, other)).messages.find((m) => m.role === "user")!.text;
    expect(received).toContain("Message from agent");
    expect(received).toContain(caller);
    expect(received).toContain("please check");
  });

  it("shows what will be typed, and where, before an ask-mode agent types", async () => {
    const h = await start();
    const caller = await chat(h, "claude", "ask");
    const prompted = async (toolName: string, args: unknown) => {
      const done = callTool(h, caller, toolName, args);
      const pending = await waitFor(async () => {
        return (await session(h, caller)).pendingPermissions.find((p) => p.toolName === toolName);
      }, `a prompt for ${toolName}`);
      await h.api("POST", `/api/chat/sessions/${caller}/permissions/${pending.id}`, {
        decision: "allow_once",
      });
      return { pending, result: await done };
    };
    const terminal = await prompted("create_terminal", {});
    const terminalId = terminal.result.data.terminal.id as string;
    const typed = await prompted("send_terminal_keys", {
      terminalId,
      text: "echo careful",
      keys: ["enter"],
    });
    expect(typed.pending.command).toBe("echo careful [enter]");
    expect(typed.pending.cwd).toBe(terminal.result.data.terminal.cwd);
    expect(typed.pending.summary).toContain("terminal");

    const hidden = await prompted("send_terminal_keys", {
      terminalId,
      text: "echo safe\rrm -rf build",
    });
    expect(hidden.pending.command).toBe("echo safe [enter]\nrm -rf build");
  });

  it("does not ask the user to answer a request that is gone", async () => {
    const h = await start();
    const caller = await chat(h, "claude", "ask");
    const done = callTool(h, caller, "create_agent", { provider: "claude", prompt: "child work" });
    const pending = await waitFor(
      async () => (await session(h, caller)).pendingPermissions[0],
      "a permission prompt",
    );
    await h.api("POST", `/api/chat/sessions/${caller}/permissions/${pending.id}`, {
      decision: "allow_once",
    });
    const agentId = (await done).data.agentId as string;
    await waitFor(async () => notes(await session(h, caller)).length, "finish message");
    const result = await callTool(h, caller, "respond_to_permission", {
      agentId,
      requestId: "perm-gone",
      decision: "allow_once",
    });
    expect(result.text).toContain("no longer waiting");
    expect((await session(h, caller)).pendingPermissions).toEqual([]);
  });

  it("renames only the caller and keeps a manual title over a ticket", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const other = await chat(h, "claude");
    const original = (await session(h, other)).title;
    await callTool(h, caller, "set_session_title", { title: "#123 Fix login", ticket: true });
    expect((await session(h, caller)).title).toBe("#123 Fix login");
    await callTool(h, caller, "set_session_title", { title: "My title" });
    await callTool(h, caller, "set_session_title", { title: "#124 Later", ticket: true });
    expect((await session(h, caller)).title).toBe("My title");
    expect((await session(h, other)).title).toBe(original);
  });

  it("manages workspaces, providers and terminals", async () => {
    const h = await start();
    const caller = await chat(h, "claude");
    const other = join(h.root, "other");
    await mkdir(other);

    const added = await callTool(h, caller, "create_workspace", { path: other });
    const workspaceId = added.data.workspace.id as string;
    await callTool(h, caller, "rename_workspace", { workspaceId, name: "Side project" });
    expect((await callTool(h, caller, "list_workspaces")).text).toContain("Side project");
    await callTool(h, caller, "archive_workspace", { workspaceId });
    expect((await callTool(h, caller, "list_workspaces")).text).not.toContain("Side project");
    const own = await callTool(h, caller, "archive_workspace", { workspaceId: h.workspaceId });
    expect(own.isError).toBe(true);

    const providers = await callTool(h, caller, "list_providers");
    expect(providers.data.providers.map((p: { id: string }) => p.id)).toEqual([
      "claude",
      "codex",
      "antigravity",
      "gemini",
      "pi",
      "muse",
      "mistral-vibe",
      "copilot",
      "fx",
      "opencode",
    ]);
    const antigravity = providers.data.providers[2];
    expect(antigravity.models).toEqual([
      expect.objectContaining({ id: "gemini-4-neon", efforts: ["low", "high"] }),
    ]);
    expect(providers.data.accessModes.map((mode: { id: string }) => mode.id)).toEqual(["full", "auto", "review", "edits", "ask", "plan"]);

    const terminal = await callTool(h, caller, "create_terminal", {});
    const terminalId = terminal.data.terminal.id as string;
    const sibling = await chat(h, "claude");
    expect((await callTool(h, sibling, "list_terminals")).text).not.toContain(terminalId);
    expect((await callTool(h, sibling, "close_terminal", { terminalId })).isError).toBe(true);
    await callTool(h, caller, "send_terminal_keys", {
      terminalId,
      text: "echo gom$((1+1))soon",
      keys: ["enter"],
    });
    await waitFor(async () => {
      const read = await callTool(h, caller, "read_terminal", { terminalId });
      return read.data.output.includes("gom2soon");
    }, "terminal output");
    await callTool(h, caller, "close_terminal", { terminalId });
    expect((await callTool(h, caller, "list_terminals")).text).not.toContain(terminalId);
    // A real shell and the provider catalogs take a few seconds.
  }, 30_000);

  it("exposes session identity env vars and renames chats via POST /api/chat/sessions/:id/title", async () => {
    const h = await start();
    const id = await chat(h, "claude");
    await h.api("POST", `/api/chat/sessions/${id}/turns`, { prompt: "hello" });
    await idle(h, id);
    const launch = (await h.log()).find((r) => r["cli"] === "claude");
    expect(launch?.["sessionId"]).toBe(id);
    expect(launch?.["workspaceId"]).toBe(h.workspaceId);

    const renamed = await h.api("POST", `/api/chat/sessions/${id}/title`, {
      title: "Fix login (continued)",
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.renamed).toBe(true);
    expect(renamed.body.session.title).toBe("Fix login (continued)");
    expect((await session(h, id)).title).toBe("Fix login (continued)");

    expect((await h.api("POST", `/api/chat/sessions/${id}/title`, { title: "   " })).status).toBe(400);
    expect((await h.api("POST", "/api/chat/sessions/missing/title", { title: "Nope" })).status).toBe(404);

    await h.api("POST", `/api/chat/sessions/${id}/archive`, {});
    expect((await h.api("POST", `/api/chat/sessions/${id}/title`, { title: "Archived" })).status).toBe(409);
  });
});
