/**
 * A real daemon with a fake Claude CLI and a stand-in for the Mac app's notification sender.
 * A prompt of the form `TOOL {"name":…,"args":…}` makes the fake call that tool through the MCP
 * server it was given and answer with the result.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { ProviderConfigSchema, type ChatSessionState } from "@gomsoon/protocol";
import { startDaemon, type Notification, type RunningDaemon } from "../index.js";

const FAKE_CLAUDE = `#!/usr/bin/env node
import readline from "node:readline";
const argv = process.argv.slice(2);
const at = argv.indexOf("--mcp-config");
const server = at >= 0 ? JSON.parse(argv[at + 1]).mcpServers.gomsoon : null;
const out = (m) => console.log(JSON.stringify(m));
const reply = (text) => {
  out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  out({ type: "result", subtype: "success", is_error: false });
};
const callTool = async (name, args) => {
  const authorization = server.headers.Authorization.replace("\${GOMSOON_MCP_TOKEN}", process.env.GOMSOON_MCP_TOKEN);
  const res = await fetch(server.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.text();
  const data = body.startsWith("{") ? body : body.split("\\n").find((l) => l.startsWith("data: ")).slice(6);
  const answer = JSON.parse(data);
  return JSON.stringify(answer.result ?? answer.error);
};
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "control_response") return reply("permission " + msg.response.response.behavior);
  if (msg.type !== "user") return;
  const prompt = msg.message.content;
  if (prompt.startsWith("TOOL ")) {
    const { name, args } = JSON.parse(prompt.slice(5));
    reply(await callTool(name, args));
  } else if (prompt === "NEEDS PERMISSION") {
    out({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm build" } } });
  } else {
    reply("claude says: " + prompt);
  }
});
`;

const roots: string[] = [];
const daemons: RunningDaemon[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  while (sockets.length) sockets.pop()!.terminate();
  while (daemons.length) await daemons.pop()!.close();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

async function start(options: {
  noSender?: boolean;
  pairedDevices?: Array<{ id: string; name: string }>;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "gomsoon-notifications-"));
  roots.push(root);
  const home = join(root, "home");
  if (options.pairedDevices?.length) {
    await mkdir(home, { recursive: true });
    const now = new Date().toISOString();
    await writeFile(
      join(home, "paired-devices.json"),
      JSON.stringify({
        v: 1,
        devices: options.pairedDevices.map((d) => ({
          id: d.id,
          name: d.name,
          pairedAt: now,
          lastSeenAt: now,
          tokenHashHex: "0".repeat(64),
        })),
      }),
      { mode: 0o600 },
    );
  }
  const bin = join(root, "bin");
  const work = join(root, "repo");
  await mkdir(bin, { recursive: true });
  await mkdir(work, { recursive: true });
  await writeFile(join(bin, "fake-claude.mjs"), FAKE_CLAUDE, { mode: 0o755 });

  const sent: Notification[] = [];
  const daemon = await startDaemon({
    homeDir: home,
    autoDiscoverDefaultAccounts: false,
    accountRoots: { homeDir: join(root, "userhome") },
    scannerRoots: {
      claudeDir: join(root, "claude"),
      codexDir: join(root, "codex"),
      geminiDir: join(root, "gemini"),
    },
    config: {
      port: 0,
      catalogRefreshTimeoutMs: 3_000,
      providers: { claude: ProviderConfigSchema.parse({ command: join(bin, "fake-claude.mjs") }) },
    },
    notificationSender: options.noSender
      ? undefined
      : {
          send: async (notification) => {
            sent.push(notification);
            return { sent: true };
          },
        },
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
  const workspaceId: string = (await api("POST", "/api/workspaces", { cwd: work })).body.workspace.id;

  const session = async (id: string): Promise<ChatSessionState> =>
    (await api("GET", `/api/chat/sessions/${id}`)).body.session;

  const chat = async (mode = "auto"): Promise<string> =>
    (
      await api("POST", "/api/chat/sessions", {
        workspaceId,
        provider: "claude",
        mode,
        title: "Fix the parser",
      })
    ).body.session.sessionId;

  /** Sends one prompt and waits until the chat is idle or asks for permission. */
  const turn = async (id: string, prompt: string, mode = "auto"): Promise<ChatSessionState> => {
    const res = await api("POST", `/api/chat/sessions/${id}/turns`, { prompt, mode });
    expect(res.status).toBe(202);
    return waitFor(async () => {
      const state = await session(id);
      const done = !state.activeTurnId && (state.status === "idle" || state.status === "error");
      return (done || state.status === "waiting_permission") && state;
    }, "the turn to end");
  };

  const notify = async (id: string, mode = "auto") => {
    const args = { title: "Report ready", body: "Three items need a look." };
    const state = await turn(id, `TOOL ${JSON.stringify({ name: "notify_user", args })}`, mode);
    const answer = JSON.parse(state.messages.at(-1)!.text) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    return { isError: answer.isError === true, text: answer.content[0]!.text };
  };

  return { daemon, work, sent, api, chat, turn, notify, session };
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

async function connect(daemon: RunningDaemon): Promise<WebSocket> {
  const socket = new WebSocket(`ws://${daemon.host}:${daemon.port}/ws`);
  sockets.push(socket);
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return socket;
}

/** Sends a frame and waits until the daemon has read it. */
async function send(socket: WebSocket, frame: unknown): Promise<void> {
  socket.send(JSON.stringify(frame));
  const answered = new Promise<void>((resolve) => {
    const listen = (raw: WebSocket.RawData) => {
      if (JSON.parse(raw.toString()).code !== "invalid_message") return;
      socket.off("message", listen);
      resolve();
    };
    socket.on("message", listen);
  });
  // Frames are read in order, so the refusal of this one comes after the frame above.
  socket.send(JSON.stringify({ type: "nothing" }));
  await answered;
}

describe("notifications from a running daemon", () => {
  it("clears an unread result on both clients when one opens the chat", async () => {
    const h = await start();
    const id = await h.chat();
    const clients = await Promise.all([connect(h.daemon), connect(h.daemon)]);
    const outcomes = clients.map(socket => {
      const seen: string[] = [];
      socket.on("message", raw => {
        const event = JSON.parse(raw.toString());
        if (event.type === "chat_session_updated" && event.session.sessionId === id &&
            event.session.status === "idle") seen.push(event.session.sidebarOutcome ?? "idle");
      });
      return seen;
    });
    expect((await h.turn(id, "finish")).sidebarOutcome).toBe("done");
    await waitFor(async () => outcomes.every(states => states.at(-1) === "done"), "unread sync");
    await send(clients[0]!, { type: "client_presence", chatId: id });
    await waitFor(async () => outcomes.every(states => states.at(-1) === "idle"), "read sync");
    expect(outcomes).toEqual([["done", "idle"], ["done", "idle"]]);
    expect((await h.turn(id, "another")).sidebarOutcome).toBeUndefined();
  });

  it("delivers an agent's own message in every access mode, without asking", async () => {
    for (const mode of ["auto", "ask", "plan"]) {
      const h = await start();
      const id = await h.chat(mode);
      const result = await h.notify(id, mode);
      expect(result, mode).toEqual({ isError: false, text: JSON.stringify({ status: "sent" }) });
      expect(h.sent).toEqual([
        {
          id: expect.any(String),
          kind: "agent_message",
          title: "Report ready",
          body: "Three items need a look.",
          target: { type: "chat", chatId: id },
        },
      ]);
    }
  });

  it("tells the agent an error, not success, when nothing can show the message", async () => {
    const h = await start({ noSender: true });
    const result = await h.notify(await h.chat());
    expect(result).toEqual({
      isError: true,
      text: "Not sent: This daemon has no way to show notifications",
    });
  });

  it("reports finished turns only after that kind is turned on in the settings", async () => {
    const h = await start();
    const id = await h.chat();
    await h.turn(id, "hello");
    expect(h.sent).toEqual([]);

    const patched = await h.api("PATCH", "/api/config", { notifications: { finished: true } });
    expect(patched.body.config.notifications).toEqual({
      enabled: true,
      finished: true,
      failed: true,
      permission: true,
      agentMessages: true,
      pluginMessages: true,
    });
    await h.turn(id, "hello again");
    expect(h.sent).toEqual([
      {
        id: expect.any(String),
        kind: "finished",
        title: "Fix the parser",
        body: "Finished: claude says: hello again",
        target: { type: "chat", chatId: id },
      },
    ]);
  });

  it("sends a test on request, and says when it could not", async () => {
    const h = await start();
    const sent = await h.api("POST", "/api/notifications/test");
    expect(sent.body).toEqual({ sent: true });
    expect(h.sent.map((n) => n.kind)).toEqual(["test"]);

    await h.api("PATCH", "/api/config", { notifications: { enabled: false } });
    const off = await h.api("POST", "/api/notifications/test");
    expect(off.body).toEqual({ sent: false, reason: "Notifications are turned off" });
    expect(h.sent).toHaveLength(1);
  });

  it("reports a chat waiting for permission", async () => {
    const h = await start();
    const id = await h.chat("ask");
    await h.turn(id, "NEEDS PERMISSION", "ask");
    expect(h.sent).toEqual([
      {
        id: expect.any(String),
        requestId: expect.any(String),
        kind: "permission",
        title: "Fix the parser",
        body: "Waiting for permission: rm build",
        target: { type: "chat", chatId: id },
      },
    ]);
  });

  it("says nothing about the chat a client has on screen, until that client goes", async () => {
    const h = await start();
    const id = await h.chat();
    const socket = await connect(h.daemon);
    await send(socket, { type: "client_presence", chatId: id });
    expect((await h.notify(id)).text).toBe(
      JSON.stringify({ status: "suppressed", reason: "on_screen" }),
    );

    socket.close();
    await waitFor(async () => (await h.notify(id)).text.includes('"sent"'), "the client to go");
    expect(h.sent).toHaveLength(1);
  });

  it("reports a scheduled run once, by its result", async () => {
    const h = await start();
    await h.api("PATCH", "/api/config", { notifications: { finished: true } });
    const created = await h.api("POST", "/api/schedules", {
      name: "Nightly check",
      prompt: "Report the state",
      cwd: h.work,
      provider: "claude",
      cron: "0 9 * * *",
      timeZone: "UTC",
    });
    const scheduleId: string = created.body.schedule.id;
    await h.api("POST", `/api/schedules/${scheduleId}/run`);
    const run = await waitFor(async () => {
      const latest = (await h.api("GET", `/api/schedules/${scheduleId}`)).body.schedule.runs.at(-1);
      return latest && latest.status !== "running" ? latest : undefined;
    }, "the run to end");
    expect(run.status).toBe("succeeded");
    // The run is recorded before its chat is archived, and the notification goes after that.
    await waitFor(async () => h.sent.length > 0, "the run's notification");
    expect(h.sent).toEqual([
      {
        id: expect.any(String),
        kind: "finished",
        title: "Nightly check",
        body: "Scheduled run finished: claude says: Report the state",
        target: { type: "chat", chatId: run.sessionId },
      },
    ]);
  });

  it("lists paired phones and updates onlyWhenAway from the local Mac API", async () => {
    const h = await start({
      pairedDevices: [
        { id: "phone-galaxy", name: "Galaxy S25" },
        { id: "phone-iphone", name: "iPhone" },
      ],
    });
    const initial = await h.api("GET", "/api/notifications/phones");
    expect(initial.status).toBe(200);
    expect(initial.body.phones).toEqual([
      {
        deviceId: "phone-galaxy",
        name: "Galaxy S25",
        preferences: expect.objectContaining({ enabled: false, onlyWhenAway: true }),
      },
      {
        deviceId: "phone-iphone",
        name: "iPhone",
        preferences: expect.objectContaining({ enabled: false, onlyWhenAway: true }),
      },
    ]);

    const patched = await h.api("PATCH", "/api/notifications/phones/phone-galaxy", {
      onlyWhenAway: false,
    });
    expect(patched.status).toBe(200);
    expect(patched.body.preferences.onlyWhenAway).toBe(false);

    const after = await h.api("GET", "/api/notifications/phones");
    expect(after.body.phones[0].preferences.onlyWhenAway).toBe(false);
    expect(after.body.phones[1].preferences.onlyWhenAway).toBe(true);

    const missing = await h.api("PATCH", "/api/notifications/phones/unknown-phone", {
      onlyWhenAway: false,
    });
    expect(missing.status).toBe(404);

    const invalid = await h.api("PATCH", "/api/notifications/phones/phone-galaxy", {
      enabled: true,
    });
    expect(invalid.status).toBe(400);
  });
});
