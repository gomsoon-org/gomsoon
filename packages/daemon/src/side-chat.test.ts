import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startDaemon } from "./index.js";

const sideChatFixture = `
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const logFile = process.env.SIDE_LOG_FILE;
const log = (entry) => appendFileSync(logFile, JSON.stringify({ ...entry, cwd: process.cwd() }) + "\\n");
const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
let pendingPromptId = null;

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id && !msg.method) {
    // Response to our session/request_permission
    if (pendingPromptId !== null) {
      const replyId = pendingPromptId;
      pendingPromptId = null;
      send({
        method: "session/update",
        params: {
          sessionId: "native-side",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "permission granted side reply" },
          },
        },
      });
      send({ id: replyId, result: { stopReason: "end_turn" } });
    }
    return;
  }
  const { id, method, params } = msg;
  const result = (r) => send({ id, result: r });
  if (method === "initialize") return result({ agentCapabilities: { loadSession: false } });
  if (method === "session/new") return result({ sessionId: "native-side", modes: {} });
  if (method === "session/set_mode") return result({});
  if (method === "session/prompt") {
    const prompt = params.prompt.map((p) => p.text).join("");
    log({ event: "prompt", prompt });
    const lastUserPart = prompt.split(/User:|## Current User Request|Current user request:/i).at(-1) ?? prompt;
    if (lastUserPart.includes("NEED_PERMISSION")) {
      pendingPromptId = id;
      send({
        id: "perm-1",
        method: "session/request_permission",
        params: {
          sessionId: params.sessionId,
          toolCall: { toolCallId: "tc-1", title: "Edit shared file", kind: "edit", rawInput: { path: "shared.ts" } },
          options: [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      });
      return;
    }
    if (lastUserPart.includes("HANG_TURN")) {
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } },
        },
      });
      return;
    }
    send({
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply:" + prompt } },
      },
    });
    return result({ stopReason: "end_turn" });
  }
  send({ id, error: { code: -32602, message: "unexpected " + method } });
});
`;

describe("side chat API", () => {
  it("opens while main runs, verifies outgoing histories, folder, permission check, and independent cancel", async () => {
    const root = await mkdtemp(join(tmpdir(), "side-chat-api-"));
    const homeDir = join(root, "home");
    const folder = join(root, "workspace");
    const logFile = join(root, "prompts.jsonl");
    await mkdir(folder);
    await writeFile(logFile, "");

    const daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0 },
      autoDiscoverDefaultAccounts: false,
    });

    async function call(path: string, body?: object) {
      const res = await fetch(`http://127.0.0.1:${daemon.port}/api/${path}`, {
        headers: { "content-type": "application/json" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
      const data = await res.json();
      expect(res.ok, JSON.stringify(data)).toBe(true);
      return data;
    }

    try {
      const script = join(homeDir, "side-fixture.mjs");
      await writeFile(script, sideChatFixture);
      const { agents } = await call("custom-agents", {
        name: "SideFixture",
        executable: process.execPath,
        args: [script],
        enabled: true,
        env: { SIDE_LOG_FILE: logFile },
      });

      const { workspace } = await call("workspaces", { cwd: folder });
      const { session: main } = await call("chat/sessions", {
        workspaceId: workspace.id,
        provider: agents[0].id,
        mode: "ask",
      });
      const mainPath = `chat/sessions/${main.sessionId}`;

      // 1. Complete an initial turn in main chat
      await call(`${mainPath}/turns`, { prompt: "main initial context" });
      await vi.waitFor(async () => {
        expect((await call(mainPath)).session.status).toBe("idle");
      }, { timeout: 5000 });
      const mainAfterFirst = (await call(mainPath)).session;
      const firstReply = mainAfterFirst.messages[1];
      expect(firstReply.text).toContain("main initial context");

      // 2. Start a long-running turn in main chat
      await call(`${mainPath}/turns`, { prompt: "HANG_TURN main active work" });
      await vi.waitFor(async () => {
        {
        const s = (await call(mainPath)).session;
        expect(s.status, JSON.stringify({ error: s.error, last: s.messages.at(-1) })).toBe("running");
      }
      }, { timeout: 5000 });

      // 3. Open side chat while main chat is running
      const { session: side } = await call(`${mainPath}/side-chat`, {
        quote: "reply:main initial context",
        messageId: firstReply.id,
      });
      const sidePath = `chat/sessions/${side.sessionId}`;
      expect(side.workspaceId).toBe(main.workspaceId);
      expect(side.cwd).toBe(main.cwd);
      expect(side.mode).toBe("ask");
      expect(side.provider).toBe(main.provider);
      expect(side.sideChat).toEqual({
        parentSessionId: main.sessionId,
        messageId: firstReply.id,
        quote: "reply:main initial context",
        contextMessageCount: side.messages.length,
      });
      // Main chat is still running
      {
        const s = (await call(mainPath)).session;
        expect(s.status, JSON.stringify({ error: s.error, last: s.messages.at(-1) })).toBe("running");
      }

      // 4. Send a side turn that requests permission while main chat is active
      await call(`${sidePath}/turns`, { prompt: "NEED_PERMISSION check side question" });
      let permId = "";
      await vi.waitFor(async () => {
        const s = (await call(sidePath)).session;
        expect(s.pendingPermissions.length).toBeGreaterThan(0);
        permId = s.pendingPermissions[0].id;
      }, { timeout: 5000 });

      // Approve side permission while main is still running
      {
        const s = (await call(mainPath)).session;
        expect(s.status, JSON.stringify({ error: s.error, last: s.messages.at(-1) })).toBe("running");
      }
      await call(`${sidePath}/permissions/${permId}`, { decision: "allow_once" });
      await vi.waitFor(async () => {
        expect((await call(sidePath)).session.status).toBe("idle");
      }, { timeout: 5000 });

      const sideAfterReply = (await call(sidePath)).session;
      expect(sideAfterReply.messages.at(-1).text).toBe("permission granted side reply");

      // 5. Start a hanging side turn and cancel it — main turn must stay running
      await call(`${sidePath}/turns`, { prompt: "HANG_TURN side cancel check" });
      await vi.waitFor(async () => {
        expect((await call(sidePath)).session.status).toBe("running");
      }, { timeout: 5000 });
      await call(`${sidePath}/cancel`, {});
      await vi.waitFor(async () => {
        expect((await call(sidePath)).session.status).toBe("idle");
      }, { timeout: 5000 });
      {
        const s = (await call(mainPath)).session;
        expect(s.status, JSON.stringify({ error: s.error, last: s.messages.at(-1) })).toBe("running");
      }

      // 6. Verify both outgoing histories and target folder from fixture log
      const logs = (await readFile(logFile, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { event: string; prompt: string; cwd: string });
      const sideFirstLog = logs.find((l) => l.prompt.includes("NEED_PERMISSION"));
      expect(sideFirstLog).toBeDefined();
      expect(sideFirstLog!.cwd).toBe(main.cwd);
      expect(sideFirstLog!.prompt).toContain("Selected passage:");
      expect(sideFirstLog!.prompt).toContain("reply:main initial context");
      expect(sideFirstLog!.prompt).toContain("main initial context");

      // Main chat history must NOT contain side chat messages
      const mainMessages = (await call(mainPath)).session.messages;
      expect(mainMessages.some((m: { text: string }) => m.text.includes("permission granted side reply"))).toBe(false);
    } finally {
      await daemon.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stops and archives side chats when the parent chat is archived, and deletes them with the parent", async () => {
    const root = await mkdtemp(join(tmpdir(), "side-chat-lifecycle-"));
    const homeDir = join(root, "home");
    const folder = join(root, "workspace");
    const logFile = join(root, "prompts.jsonl");
    await mkdir(folder);
    await writeFile(logFile, "");

    const daemon = await startDaemon({
      homeDir,
      config: { host: "127.0.0.1", port: 0 },
      autoDiscoverDefaultAccounts: false,
    });

    async function call(path: string, body?: object) {
      const res = await fetch(`http://127.0.0.1:${daemon.port}/api/${path}`, {
        headers: { "content-type": "application/json" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
      const data = await res.json();
      expect(res.ok, JSON.stringify(data)).toBe(true);
      return data;
    }

    try {
      const script = join(homeDir, "side-fixture.mjs");
      await writeFile(script, sideChatFixture);
      const { agents } = await call("custom-agents", {
        name: "SideFixture",
        executable: process.execPath,
        args: [script],
        enabled: true,
        env: { SIDE_LOG_FILE: logFile },
      });

      const { workspace } = await call("workspaces", { cwd: folder });
      const { session: main } = await call("chat/sessions", {
        workspaceId: workspace.id,
        provider: agents[0].id,
        mode: "ask",
      });
      const mainPath = `chat/sessions/${main.sessionId}`;

      await call(`${mainPath}/turns`, { prompt: "parent context" });
      await vi.waitFor(async () => {
        expect((await call(mainPath)).session.status).toBe("idle");
      }, { timeout: 5000 });
      const replyId = (await call(mainPath)).session.messages[1].id;

      const { session: side } = await call(`${mainPath}/side-chat`, {
        quote: "reply:parent context",
        messageId: replyId,
      });
      const sidePath = `chat/sessions/${side.sessionId}`;

      // Start a running turn in the side chat, then verify archive-if-idle refuses while side is busy.
      await call(`${sidePath}/turns`, { prompt: "HANG_TURN side still running" });
      await vi.waitFor(async () => {
        expect((await call(sidePath)).session.status).toBe("running");
      }, { timeout: 5000 });

      const mainRev = (await call(mainPath)).session.revision;
      const idleArchiveRes = await fetch(
        `http://127.0.0.1:${daemon.port}/api/${mainPath}/archive-if-idle?revision=${mainRev}`,
        { method: "POST" },
      );
      expect(idleArchiveRes.status).toBe(409);

      // Force-archiving the parent chat stops and archives its side chat too.
      await call(`${mainPath}/archive`, {});
      const archivedSide = (await call(sidePath)).session;
      expect(archivedSide.archivedAt).toBeTruthy();
      expect(archivedSide.status).toBe("idle");

      // Deleting the parent chat must also delete its side chats so none are orphaned.
      await call(`${mainPath}/delete`, { trash: false });
      const sideRes = await fetch(`http://127.0.0.1:${daemon.port}/api/${sidePath}`);
      expect(sideRes.status).toBe(404);
    } finally {
      await daemon.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
