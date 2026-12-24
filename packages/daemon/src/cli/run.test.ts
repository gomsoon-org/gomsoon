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
