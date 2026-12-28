import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "./run.js";

describe("gomsoon schedule list", () => {
  it("prints what the daemon answers to run-once on one line", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ message: "Folder not found: /a\nfake\u001b[2J" }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const errors: string[] = [];
    const code = await runCli(["schedule", "run-once", "sch-aaaaaaaaaaaa"], {
      env: { GOMSOON_PORT: String((server.address() as AddressInfo).port) },
      out: () => undefined,
      error: (line) => errors.push(line),
    });
    server.close();

    expect(code).toBe(1);
    expect(errors).toEqual(["Folder not found: /a fake [2J"]);
  });

  it("keeps each schedule on one line, without control characters", async () => {
    const schedules = [
      {
        id: "sch-aaaaaaaaaaaa",
        status: "active",
        cron: "0 9 * * *\n\u202e",
        timeZone: "UTC",
        name: "Night\u001b[2Jcheck",
        prompt: "p",
        lastRun: { status: "failed", error: "first line\nsch-bbbbbbbbbbbb  active\r\u0007" },
      },
    ];
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ schedules }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const home = await mkdtemp(join(tmpdir(), "gs-cli-"));
    const lines: string[] = [];
    const code = await runCli(["schedule", "list"], {
      env: { GOMSOON_HOME: home, GOMSOON_PORT: String((server.address() as AddressInfo).port) },
      out: (line) => lines.push(line),
      error: (line) => lines.push(line),
    });
    server.close();
    await rm(home, { recursive: true, force: true });

    expect(code).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/[\p{Cc}\p{Bidi_Control}]/u);
    expect(lines[0]).toContain("  0 9 * * *  UTC  ");
    expect(lines[0]).toContain("(last run failed: first line sch-bbbbbbbbbbbb active)");
  });
});

describe("gomsoon plugin", () => {
  /** Runs one command against a daemon that answers `answer`, and returns what was sent and printed. */
  async function run(argv: string[], answer: unknown, status = 200) {
    const sent: Array<{ method: string; url: string; body: string }> = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        sent.push({ method: request.method!, url: request.url!, body });
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const lines: string[] = [];
    const code = await runCli(["plugin", ...argv], {
      env: { GOMSOON_PORT: String((server.address() as AddressInfo).port) },
      out: (line) => lines.push(line),
      error: (line) => lines.push(line),
    });
    server.close();
    return { code, sent, lines };
  }

  const plugin = { id: "word-count", name: "Word count", status: "off", tools: [], error: null, enabled: true, source: { kind: "github", repository: "someone/word-count" } };

  it("installs a relative folder by its full path, and does not turn plugins on", async () => {
    const { code, sent, lines } = await run(["install", "./mine"], { plugin }, 201);
    expect(code).toBe(0);
    expect(JSON.parse(sent[0]!.body)).toEqual({ source: resolve("mine") });
    expect(lines).toContain("Plugins are off. Turn them on in Gomsoon's settings.");
  });

  it("does not take a folder written without ./ for a repository", async () => {
    // `src/plugins` is a folder here and also reads as owner/repository.
    const { code, sent, lines } = await run(["install", "src/plugins"], { plugin }, 201);
    expect(code).toBe(1);
    expect(sent).toEqual([]);
    expect(lines.join()).toMatch(/\.\/src\/plugins/);
  });

  it("passes a repository as it is", async () => {
    const { sent } = await run(["install", "someone/word-count"], { plugin }, 201);
    expect(JSON.parse(sent[0]!.body)).toEqual({ source: "someone/word-count" });
  });

  it("updates only to a commit that is named", async () => {
    const commit = "b".repeat(40);
    const { sent } = await run(["update", "word-count", "--apply", commit], { plugin });
    expect(sent).toEqual([
      { method: "POST", url: "/api/plugins/word-count/update", body: JSON.stringify({ commit }) },
    ]);
  });

  it("fails when a plugin fails to start", async () => {
    const failed = { ...plugin, status: "failed", error: "no\nkey" };
    const { code, lines } = await run(["reload", "word-count"], { plugin: failed });
    expect(code).toBe(1);
    expect(lines).toEqual(["word-count  failed: no key  Word count"]);
  });

  it("fails when an installed or updated plugin fails to start", async () => {
    const failed = { ...plugin, status: "failed", error: "no key" };
    expect((await run(["install", "someone/word-count"], { plugin: failed }, 201)).code).toBe(1);
    expect((await run(["update", "word-count", "--apply", "b".repeat(40)], { plugin: failed })).code).toBe(1);
  });

  it("keeps the parts of a line apart", async () => {
    const running = { ...plugin, status: "running", tools: ["count_words"] };
    const { lines } = await run(["list"], { enabled: true, agentTools: true, plugins: [running] });
    expect(lines).toEqual(["Plugins are on.", "word-count  running  Word count  tools: count_words"]);
  });

  it("refuses an incomplete command", async () => {
    expect((await run(["install"], {})).code).toBe(2);
    expect((await run(["update", "word-count", "--apply"], {})).code).toBe(2);
  });
});

describe("gomsoon chat and provider", () => {
  async function runWithServer(
    argv: string[],
    handler: (req: { method: string; url: string; body: string }) => { status?: number; body: unknown },
    stdinText?: string,
  ) {
    const sent: Array<{ method: string; url: string; body: string }> = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const entry = { method: request.method!, url: request.url!, body };
        sent.push(entry);
        const reply = handler(entry);
        response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
        response.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const lines: string[] = [];
    const errors: string[] = [];
    const code = await runCli(argv, {
      env: { GOMSOON_PORT: String((server.address() as AddressInfo).port) },
      out: (line) => lines.push(line),
      error: (line) => errors.push(line),
      ...(stdinText === undefined ? {} : { stdin: async () => stdinText }),
    });
    server.close();
    return { code, sent, lines, errors };
  }

  const sampleSession = {
    sessionId: "chat-11111111-1111-1111-1111-111111111111",
    workspaceId: "ws-1",
    provider: "codex",
    model: "gpt-6.3-astra",
    reasoningEffort: "medium",
    mode: "full",
    status: "idle",
    title: "Fix login",
    cwd: "/tmp/repo",
    updatedAt: "2026-12-27T00:00:00.000Z",
    messages: [],
    pendingPermissions: [],
  };

  it("lists chats as JSON and as one-line text", async () => {
    const jsonRes = await runWithServer(["chat", "list", "--json"], () => ({
      body: { sessions: [sampleSession] },
    }));
    expect(jsonRes.code).toBe(0);
    expect(JSON.parse(jsonRes.lines.join("\n"))).toEqual([sampleSession]);

    const textRes = await runWithServer(["chat", "list"], () => ({
      body: { sessions: [sampleSession] },
    }));
    expect(textRes.code).toBe(0);
    expect(textRes.lines[0]).toContain("chat-11111111-1111-1111-1111-111111111111");
    expect(textRes.lines[0]).toContain("Fix login");
  });

  it("inspects one chat by id", async () => {
    const res = await runWithServer(["chat", "inspect", sampleSession.sessionId, "--json"], () => ({
      body: { session: sampleSession },
    }));
    expect(res.code).toBe(0);
    expect(res.sent[0]!.url).toBe(`/api/chat/sessions/${sampleSession.sessionId}`);
    expect(JSON.parse(res.lines.join("\n"))).toEqual(sampleSession);
  });

  it("creates an independent chat and starts a turn with prompt from stdin", async () => {
    const res = await runWithServer(
      [
        "chat",
        "run",
        "--workspace",
        "ws-1",
        "--provider",
        "antigravity",
        "--model",
        "gemini-4-neon",
        "--effort",
        "medium",
        "--mode",
        "auto",
        "--title",
        "[handoff] Fix login",
        "--prompt-stdin",
        "--json",
      ],
      (req) => {
        if (req.method === "POST" && req.url === "/api/chat/sessions") {
          return {
            status: 201,
            body: {
              session: {
                ...sampleSession,
                sessionId: "chat-22222222-2222-2222-2222-222222222222",
                provider: "antigravity",
                model: "gemini-4-neon",
                reasoningEffort: "medium",
                mode: "auto",
                title: "[handoff] Fix login",
              },
            },
          };
        }
        return {
          status: 202,
          body: {
            turnId: "turn-1",
            session: {
              ...sampleSession,
              sessionId: "chat-22222222-2222-2222-2222-222222222222",
              status: "running",
            },
          },
        };
      },
      "Continue from handoff brief",
    );
    expect(res.code).toBe(0);
    expect(res.sent).toHaveLength(2);
    expect(res.sent[0]!.url).toBe("/api/chat/sessions");
    expect(JSON.parse(res.sent[0]!.body)).toEqual({
      workspaceId: "ws-1",
      provider: "antigravity",
      model: "gemini-4-neon",
      reasoningEffort: "medium",
      mode: "auto",
      title: "[handoff] Fix login",
    });
    expect(res.sent[1]!.url).toBe("/api/chat/sessions/chat-22222222-2222-2222-2222-222222222222/turns");
    expect(JSON.parse(res.sent[1]!.body)).toEqual({ prompt: "Continue from handoff brief" });
    const output = JSON.parse(res.lines.join("\n"));
    expect(output.sessionId).toBe("chat-22222222-2222-2222-2222-222222222222");
    expect(output.turnId).toBe("turn-1");
  });

  it("archives only the requested chat and returns its state", async () => {
    const session = { ...sampleSession, archivedAt: "2026-12-28T00:00:00Z" };
    const res = await runWithServer(["chat", "archive", session.sessionId, "--json"], () => ({
      body: { session },
    }));
    expect(res.code).toBe(0);
    expect(res.sent).toHaveLength(1);
    expect(res.sent[0]).toMatchObject({ method: "POST", url: `/api/chat/sessions/${session.sessionId}/archive` });
    expect(JSON.parse(res.lines.join(""))).toEqual(session);
  });

  it("forwards the expected revision for a handoff", async () => {
    const res = await runWithServer(["chat", "archive", "chat-a", "--if-revision", "7"], () => ({
      status: 409, body: {},
    }));
    expect(res.sent[0]?.url).toBe("/api/chat/sessions/chat-a/archive-if-idle?revision=7");
    expect(res.code).toBe(1);
  });

  it("rejects ambiguous archive requests and reports daemon failures", async () => {
    for (const args of [[], ["a", "b"]]) {
      const res = await runWithServer(["chat", "archive", ...args], () => ({ body: {} }));
      expect(res.code).toBe(2);
      expect(res.sent).toHaveLength(0);
    }
    const res = await runWithServer(["chat", "archive", "missing"], () => ({ status: 404, body: {} }));
    expect(res.code).toBe(1);
  });

  it("renames a chat via POST /api/chat/sessions/:id/title", async () => {
    const res = await runWithServer(
      ["chat", "rename", sampleSession.sessionId, "Fix login (continued)", "--json"],
      () => ({
        body: {
          renamed: true,
          session: { ...sampleSession, title: "Fix login (continued)" },
        },
      }),
    );
    expect(res.code).toBe(0);
    expect(res.sent[0]).toEqual({
      method: "POST",
      url: `/api/chat/sessions/${sampleSession.sessionId}/title`,
      body: JSON.stringify({ title: "Fix login (continued)" }),
    });
    expect(JSON.parse(res.lines.join("\n")).session.title).toBe("Fix login (continued)");
  });

  it("lists provider models for all providers or a single provider", async () => {
    const providers = [
      {
        provider: "antigravity",
        installed: true,
        enabled: true,
        models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", reasoningLevels: ["low", "medium", "high"] }],
      },
      {
        provider: "gemini",
        installed: true,
        enabled: true,
        models: [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", reasoningLevels: [] }],
      },
    ];
    const allRes = await runWithServer(["provider", "models", "--json"], () => ({
      body: { providers },
    }));
    expect(allRes.code).toBe(0);
    expect(allRes.sent[0]!.url).toBe("/api/providers");
    expect(JSON.parse(allRes.lines.join("\n"))).toEqual(providers);

    const oneRes = await runWithServer(["provider", "models", "antigravity", "--json"], () => ({
      body: { providers },
    }));
    expect(oneRes.code).toBe(0);
    expect(JSON.parse(oneRes.lines.join("\n"))).toEqual(providers[0]!.models);
  });

  it("refuses malformed chat and provider commands", async () => {
    expect((await runWithServer(["chat", "inspect"], () => ({ body: {} }))).code).toBe(2);
    expect((await runWithServer(["chat", "rename", "chat-1"], () => ({ body: {} }))).code).toBe(2);
    expect((await runWithServer(["chat", "run", "--provider", "codex"], () => ({ body: {} }))).code).toBe(2);
    expect((await runWithServer(["provider"], () => ({ body: {} }))).code).toBe(2);
  });
});
