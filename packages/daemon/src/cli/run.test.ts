import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
