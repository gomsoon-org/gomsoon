import { connect } from "node:net";
import { mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfirmSocketServer, confirmSocketPath } from "./confirm-socket.js";

function sendRaw(socketPath: string, payload: string, opts: { keepOpen?: boolean } = {}): Promise<{
  response: string;
  closed: boolean;
  socket: ReturnType<typeof connect>;
}> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let response = "";
    socket.setEncoding("utf8");
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write(payload);
      if (opts.keepOpen) {
        resolve({ response: "", closed: false, socket });
      }
    });
    if (!opts.keepOpen) {
      socket.on("data", (chunk) => {
        response += chunk;
      });
      socket.once("close", () => resolve({ response, closed: true, socket }));
    }
  });
}

describe("ConfirmSocketServer", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function makeServer(
    onRequest: (
      req: { sessionId: string; turnId: string; toolName: string; message: string; question: string },
      signal: AbortSignal,
    ) => Promise<"allow_once" | "deny">,
    homeSuffix = "",
  ) {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-confirm-test-"));
    const homeDir = homeSuffix ? join(root, homeSuffix) : root;
    const server = new ConfirmSocketServer({
      homeDir,
      requestConfirmation: onRequest,
      readTimeoutMs: 250,
    });
    await server.start();
    cleanups.push(async () => {
      await server.close();
      await rm(root, { recursive: true, force: true });
    });
    return { root, homeDir, server };
  }

  it("creates an owner-only socket and cleans up the short /tmp fallback directory on close", async () => {
    const longDir = "a".repeat(100);
    const { server, homeDir } = await makeServer(async () => "deny", longDir);
    expect(confirmSocketPath(homeDir).startsWith("/tmp/")).toBe(true);
    expect(server.socketPath.startsWith("/tmp/")).toBe(true);
    const fallbackDir = dirname(server.socketPath);
    if (process.platform !== "win32") {
      const info = await stat(server.socketPath);
      expect(info.mode & 0o777).toBe(0o600);
      const dirInfo = await stat(fallbackDir);
      expect(dirInfo.mode & 0o777).toBe(0o700);
    }
    await server.close();
    await expect(stat(fallbackDir)).rejects.toThrow();
  });

  it("refuses to start when the fallback directory is a symlink", async () => {
    if (process.platform === "win32") return;
    const root = await mkdtemp(join(tmpdir(), "gomsoon-confirm-sym-"));
    const realTarget = join(root, "target");
    const homeDir = join(root, "a".repeat(100));
    const fallbackDir = dirname(confirmSocketPath(homeDir));
    cleanups.push(async () => {
      await rm(fallbackDir, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(realTarget, { recursive: true });
    await symlink(realTarget, fallbackDir);
    const server = new ConfirmSocketServer({
      homeDir,
      requestConfirmation: async () => "deny",
    });
    await expect(server.start()).rejects.toThrow(/Refusing insecure confirmation socket directory/);
  });

  it("delivers allow and deny answers for a bound active turn", async () => {
    let nextDecision: "allow_once" | "deny" = "allow_once";
    const seen: Array<{ sessionId: string; turnId: string; toolName: string; message: string; question: string }> = [];
    const { server } = await makeServer(async (req) => {
      seen.push(req);
      return nextDecision;
    });

    const slot = server.bindTurn("chat-1", "turn-1");
    const allowRes = await sendRaw(
      slot.socketPath,
      JSON.stringify({
        sessionId: "chat-1",
        token: slot.token,
        toolName: "MCP google_helper",
        message: "Google confirmation for main: create_event",
        question: "Allow this exact request once?",
      }) + "\n",
    );
    expect(JSON.parse(allowRes.response)).toEqual({ answer: "allow" });
    expect(seen).toEqual([
      {
        sessionId: "chat-1",
        turnId: "turn-1",
        toolName: "MCP google_helper",
        message: "Google confirmation for main: create_event",
        question: "Allow this exact request once?",
      },
    ]);

    nextDecision = "deny";
    const denyRes = await sendRaw(
      slot.socketPath,
      JSON.stringify({
        sessionId: "chat-1",
        token: slot.token,
        toolName: "MCP google_helper",
        message: "Google confirmation for main: delete_event",
        question: "Allow?",
      }) + "\n",
    );
    expect(JSON.parse(denyRes.response)).toEqual({ answer: "deny" });
    slot.close();
  });

  it("rejects bad tokens, unknown sessions, closed turns, malformed/strict/duplicate/oversized payloads", async () => {
    let called = 0;
    const { server } = await makeServer(async () => {
      called += 1;
      return "allow_once";
    });
    const slot = server.bindTurn("chat-1", "turn-1");
    const valid = {
      sessionId: "chat-1",
      token: slot.token,
      toolName: "MCP google_helper",
      message: "Confirm action",
      question: "Allow?",
    };

    const badPayloads = [
      JSON.stringify({ ...valid, token: "0".repeat(slot.token.length) }) + "\n",
      JSON.stringify({ ...valid, sessionId: "chat-other" }) + "\n",
      JSON.stringify({ ...valid, toolName: "Bash" }) + "\n",
      JSON.stringify({ ...valid, extra: true }) + "\n",
      JSON.stringify({ ...valid, message: "   " }) + "\n",
      JSON.stringify({ ...valid, message: "x".repeat(4001) }) + "\n",
      JSON.stringify({ ...valid, message: "m".repeat(3400), question: "q".repeat(601) }) + "\n",
      `{"sessionId":"chat-1","sessionId":"chat-1","token":"${slot.token}","toolName":"MCP google_helper","message":"m","question":"q"}\n`,
      "not-json\n",
      JSON.stringify(valid) + "\nextra\n",
      "x".repeat(33_000) + "\n",
    ];
    for (const payload of badPayloads) {
      const res = await sendRaw(slot.socketPath, payload).catch(() => ({ response: "", closed: true }));
      expect(res.response).toBe("");
    }

    slot.close();
    const afterClose = await sendRaw(slot.socketPath, JSON.stringify(valid) + "\n");
    expect(afterClose.response).toBe("");
    expect(called).toBe(0);
  });

  it("accepts long questions up to the combined 4000 UTF-16 unit limit", async () => {
    const seen: Array<{ message: string; question: string }> = [];
    const { server } = await makeServer(async (req) => {
      seen.push({ message: req.message, question: req.question });
      return "allow_once";
    });
    const slot = server.bindTurn("chat-1", "turn-1");
    const q617 = "Q".repeat(617);
    const res617 = await sendRaw(
      slot.socketPath,
      JSON.stringify({
        sessionId: "chat-1",
        token: slot.token,
        toolName: "MCP google_helper",
        message: "Confirm long Drive question",
        question: q617,
      }) + "\n",
    );
    expect(JSON.parse(res617.response)).toEqual({ answer: "allow" });
    expect(seen[0]?.question.length).toBe(617);

    const res4000 = await sendRaw(
      slot.socketPath,
      JSON.stringify({
        sessionId: "chat-1",
        token: slot.token,
        toolName: "MCP google_helper",
        message: "m".repeat(3383),
        question: q617,
      }) + "\n",
    );
    expect(JSON.parse(res4000.response)).toEqual({ answer: "allow" });

    const res4001 = await sendRaw(
      slot.socketPath,
      JSON.stringify({
        sessionId: "chat-1",
        token: slot.token,
        toolName: "MCP google_helper",
        message: "m".repeat(3384),
        question: q617,
      }) + "\n",
    );
    expect(res4001.response).toBe("");
    slot.close();
  });

  it("aborts the pending confirmation when the client disconnects or the turn closes", async () => {
    const signals: AbortSignal[] = [];
    const { server } = await makeServer(
      async (_req, signal) =>
        new Promise((resolve) => {
          signals.push(signal);
          signal.addEventListener("abort", () => resolve("deny"), { once: true });
        }),
    );

    const slot = server.bindTurn("chat-1", "turn-1");
    const line =
      JSON.stringify({
        sessionId: "chat-1",
        token: slot.token,
        toolName: "MCP google_helper",
        message: "Confirm action",
        question: "Allow?",
      }) + "\n";

    // Case 1: client disconnects while waiting
    const { socket: s1 } = await sendRaw(slot.socketPath, line, { keepOpen: true });
    await new Promise((r) => setTimeout(r, 40));
    expect(signals.length).toBe(1);
    expect(signals[0]!.aborted).toBe(false);
    s1.destroy();
    await new Promise((r) => setTimeout(r, 40));
    expect(signals[0]!.aborted).toBe(true);

    // Case 2: turn closes while waiting
    const { socket: s2 } = await sendRaw(slot.socketPath, line, { keepOpen: true });
    const s2Closed = new Promise<void>((resolve) => s2.once("close", () => resolve()));
    await new Promise((r) => setTimeout(r, 40));
    expect(signals.length).toBe(2);
    expect(signals[1]!.aborted).toBe(false);
    slot.close();
    await s2Closed;
    expect(signals[1]!.aborted).toBe(true);
  });

  it("closes idle connections that never send a complete line", async () => {
    let called = 0;
    const { server } = await makeServer(async () => {
      called += 1;
      return "allow_once";
    });
    const res = await sendRaw(server.socketPath, '{"partial":true');
    expect(res.closed).toBe(true);
    expect(res.response).toBe("");
    expect(called).toBe(0);
  });
});
