import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { museFixture } from "../chat/muse-fixture.js";
import { museAdapter, withMuse, runMuseTurn } from "./muse.js";

it("does not replace an existing host registration or add Muse twice", () => {
  const entry = { source: "another", adapter: { ...museAdapter } };
  expect(withMuse([entry])).toEqual([entry]);
  expect(withMuse(withMuse())).toHaveLength(1);
});

it("explains a missing CLI and a failed serve handshake", async () => {
  const discover = (command: string[]) => museAdapter.discoverModels({
    config: DaemonConfigSchema.parse({ providers: { muse: { command } } }),
  });
  await expect(discover(["/missing/gomsoon/muse"])).rejects.toMatchObject({
    code: "binary_not_found", message: expect.stringContaining("Install Muse Code"),
  });
  await expect(discover([process.execPath, "-e", "process.exit(2)"])).rejects.toThrow(/failed to start/);
});

it("bounds a stalled initialize and closes the host", async () => {
  const dir = await mkdtemp(join(tmpdir(), "muse-stall-"));
  const pidFile = join(dir, "pid");
  try {
    const stalled = "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)";
    await expect(museAdapter.discoverModels({
      timeoutMs: 1500,
      config: DaemonConfigSchema.parse({ providers: { muse: {
        command: [process.execPath, "-e", stalled, pidFile],
      } } }),
    })).rejects.toThrow(/failed to start/);
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("rejects an active resume and releases a host that ignores cancellation", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "muse-busy-"));
  const script = join(cwd, "muse.mjs");
  try {
    await writeFile(script, museFixture);
    const config = DaemonConfigSchema.parse({ providers: { muse: { command: [process.execPath, script] } } });
    const spec = museAdapter.buildLaunchSpec({ config, model: "test-model" });
    const controller = new AbortController();
    const options = {
      cwd, signal: controller.signal, timeoutMs: 15000, interruptGraceMs: 180,
      nativeId: "01947516-d320-7000-8000-000000000001", prompt: "first",
      opened() {}, append() {}, tool() {}, approve: async () => false,
    };
    const catalog = await museAdapter.discoverModels({ config });
    expect(catalog.models[0]).toMatchObject({ reasoningLevels: ["high"], reasoningLabels: { high: "Think Deeply" } });
    await expect(runMuseTurn({ ...spec, reasoningEffort: "low" }, options)).rejects.toThrow(/effort/);
    const readings: number[] = [];
    await runMuseTurn({ ...spec, reasoningEffort: "high" }, {
      ...options, prompt: "check effort", usage: (used) => readings.push(used),
    });
    expect(readings).toEqual([125]);
    let compacted = false;
    await runMuseTurn(spec, { ...options, compact: () => { compacted = true; } });
    expect(compacted).toBe(true);
    await expect(runMuseTurn({ ...spec, env: { ...spec.env, MUSE_BUSY: "1" } }, options))
      .rejects.toThrow(/still active/);
    await expect(runMuseTurn({ ...spec, env: { ...spec.env, MUSE_IGNORE_CANCEL: "1" } }, {
      ...options, prompt: "hang", append: () => controller.abort(),
    })).rejects.toThrow();
    expect(await readFile(script + ".closed", "utf8")).toEqual(await readFile(script + ".opened", "utf8"));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 10000);
