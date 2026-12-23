import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../deploy/transfer-guard.sh", import.meta.url));
const GB = 1_000_000_000;

// Every test starts real processes, which a busy CI runner can take seconds to schedule.
describe("server transfer guard", { timeout: 30_000 }, () => {
  let stubs: string;
  let dir: string;

  // Stand-ins for the server's commands, written once: macOS checks each new executable on its
  // first run, which costs more than the run itself.
  beforeAll(async () => {
    stubs = await mkdtemp(join(tmpdir(), "gomsoon-relay-guard-stubs-"));
    const write = async (name: string, body: string) => {
      await writeFile(join(stubs, name), `#!/usr/bin/env bash\n${body}\n`);
      await chmod(join(stubs, name), 0o755);
    };
    // Records what the guard asked Docker for.
    await write("docker", 'echo "$*" >> "$STUB_DIR/calls"');
    // Records the flush instead of doing it: a real one waits for all other writes on the disk.
    await write("sync", 'echo "$*" >> "$STUB_DIR/synced"');
    await write("ip", "if [[ $1 == -6 ]]; then printf '%s' \"$STUB_ROUTE6\"; else printf '%s' \"$STUB_ROUTE4\"; fi");
  });

  afterAll(async () => {
    await rm(stubs, { recursive: true, force: true });
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "gomsoon-relay-guard-"));
    await writeFile(join(dir, "calls"), "");
  });

  const guardEnv = (extra: Record<string, string>) => ({
    PATH: `${stubs}:${process.env["PATH"]}`,
    STUB_DIR: dir,
    GOMSOON_RELAY_SERVER_GB: "10",
    ...extra,
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const run = async (sentBytes: number) => {
    await writeFile(join(dir, "tx_bytes"), `${sentBytes}\n`);
    execFileSync("bash", [script], {
      env: guardEnv({
        GOMSOON_RELAY_GUARD_STATE: join(dir, "state", "tx"),
        GOMSOON_RELAY_TX_COUNTER: join(dir, "tx_bytes"),
      }),
    });
    return (await readFile(join(dir, "calls"), "utf8")).trim().split("\n").filter(Boolean);
  };

  it("stops the proxy once the server has sent its month's limit, across reboots", async () => {
    expect(await run(50 * GB)).toEqual([]);
    expect(await run(56 * GB)).toEqual([]);
    // The counter starts again from zero after a reboot.
    const calls = await run(5 * GB);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("stop caddy");
    // The count has to be on disk before a reboot can happen.
    expect(await readFile(join(dir, "synced"), "utf8")).toContain(join(dir, "state", "tx"));
  });

  it("starts the proxy again in the next month", async () => {
    await run(0);
    await run(11 * GB);
    const state = join(dir, "state", "tx");
    await writeFile(state, (await readFile(state, "utf8")).replace(/^\d{4}-\d{2}/, "2000-01"));
    const calls = await run(11 * GB);
    expect(calls.at(-1)).toContain("start caddy");
  });

  /** Runs the guard with the real interface lookup, against a stubbed `ip` and /sys/class/net. */
  const runOnServer = async (route4: string, route6 = "") => {
    await mkdir(join(dir, "net", "eth0", "statistics"), { recursive: true });
    await writeFile(join(dir, "net", "eth0", "statistics", "tx_bytes"), `${20 * GB}\n`);
    await writeFile(join(dir, "state-tx"), `${new Date().toISOString().slice(0, 7)} 0 0 0\n`);
    const result = spawnSync("bash", [script], {
      encoding: "utf8",
      env: guardEnv({
        GOMSOON_RELAY_GUARD_STATE: join(dir, "state-tx"),
        GOMSOON_RELAY_SYS_NET: join(dir, "net"),
        STUB_ROUTE4: route4,
        STUB_ROUTE6: route6,
      }),
    });
    const calls = (await readFile(join(dir, "calls"), "utf8")).trim().split("\n").filter(Boolean);
    return { status: result.status, calls, stderr: result.stderr };
  };

  it.each([
    ["default via 10.0.0.1 dev eth0 proto dhcp\n", ""],
    ["default nhid 8 via 10.0.0.1 dev eth0 proto static\n", ""],
    ["default dev eth0 scope link\n", ""],
    ["", "default via fe80::1 dev eth0 proto ra metric 1024\n"],
  ])("finds the interface in the default route %j %j", async (route4, route6) => {
    const { status, calls } = await runOnServer(route4, route6);
    expect(status).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("stop caddy");
  });

  it.each([
    ["the state is empty", ""],
    ["the state is garbled", "2026-12 abc def x\n"],
    ["the state is cut short", `${new Date().toISOString().slice(0, 7)} 8999\n`],
  ])("stops the proxy and fails when %s", async (_, content) => {
    await writeFile(join(dir, "tx_bytes"), `${GB}\n`);
    await mkdir(join(dir, "state"), { recursive: true });
    await writeFile(join(dir, "state", "tx"), content);
    const result = spawnSync("bash", [script], {
      encoding: "utf8",
      env: guardEnv({
        GOMSOON_RELAY_GUARD_STATE: join(dir, "state", "tx"),
        GOMSOON_RELAY_TX_COUNTER: join(dir, "tx_bytes"),
      }),
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("stopping the proxy");
    expect(await readFile(join(dir, "calls"), "utf8")).toContain("stop caddy");
  });

  it("stops the proxy and fails when it cannot find the interface", async () => {
    const { status, calls, stderr } = await runOnServer("", "");
    expect(status).not.toBe(0);
    expect(stderr).toContain("stopping the proxy");
    expect(calls.join("\n")).toContain("stop caddy");
  });

  it("says why when it stops the proxy", async () => {
    await writeFile(join(dir, "tx_bytes"), `0\n`);
    await run(0);
    await writeFile(join(dir, "tx_bytes"), `${11 * GB}\n`);
    const out = execFileSync("bash", [script], {
      encoding: "utf8",
      env: guardEnv({
        GOMSOON_RELAY_GUARD_STATE: join(dir, "state", "tx"),
        GOMSOON_RELAY_TX_COUNTER: join(dir, "tx_bytes"),
      }),
    });
    expect(out).toContain("10 GB");
  });
});
