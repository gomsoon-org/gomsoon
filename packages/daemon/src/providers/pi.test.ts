import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { piFixture } from "../chat/pi-fixture.js";
import { piAdapter, withPi, runPiTurn } from "./pi.js";

it("respects prior registrations and distinguishes a missing binary", async () => {
  const existing = [{ source: "another", adapter: piAdapter }];
  expect(withPi(existing)).toEqual(existing);
  expect(withPi(withPi())).toHaveLength(1);
  expect(withPi([], undefined, { runsPi: () => true })).toEqual([]);
  const config = DaemonConfigSchema.parse({ providers: { pi: { command: "/missing/pi" } } });
  await expect(piAdapter.discoverModels({ config })).rejects.toMatchObject({ code: "binary_not_found" });
  expect(() => piAdapter.buildLaunchSpec({ config, modeId: "auto" })).toThrow(/Ask first/);
});

it("checks login, permissions, resume, model, effort and usage before reporting success", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-test-"));
  try {
    const script = join(cwd, "fixture.mjs");
    await writeFile(script, piFixture);
    const config = DaemonConfigSchema.parse({ providers: { pi: { command: [process.execPath, script] } } });
    const spec = piAdapter.buildLaunchSpec({ config, model: "local/test-model" });
    const { models } = await piAdapter.discoverModels({ config });
    expect(models[0]).toMatchObject({ label: "Test", reasoningLevels: ["off", "low", "medium", "high"] });
    await expect(piAdapter.discoverModels({ config, baseEnv: { NO_MODELS: "1" } })).rejects.toMatchObject({
      code: "auth_required",
    });
    const turn = {
      cwd,
      timeoutMs: 12000,
      signal: new AbortController().signal,
      interruptGraceMs: 100,
      prompt: "hello",
      opened: vi.fn(),
      append: vi.fn(),
      tool: vi.fn(),
      usage: vi.fn(),
      approve: async () => false,
    };
    await expect(runPiTurn({ ...spec, env: { ...spec.env, NO_GATE: "1" } }, turn)).rejects.toThrow(
      /permission extension/,
    );
    await expect(runPiTurn(spec, { ...turn, nativeId: "missing" })).rejects.toThrow(/original session/);
    await expect(runPiTurn({ ...spec, model: "other" }, turn)).rejects.toThrow(/unavailable/);
    await expect(runPiTurn({ ...spec, reasoningEffort: "minimal" }, turn)).rejects.toThrow(/thinking level/);
    expect(turn.append).not.toHaveBeenCalled();
    await runPiTurn({ ...spec, reasoningEffort: "high" }, turn);
    const controller = new AbortController();
    const opened = vi.fn();
    await expect(
      runPiTurn(spec, { ...turn, opened, prompt: "hang", signal: controller.signal, append: () => controller.abort() }),
    ).rejects.toThrow();
    expect.soft(opened).toHaveBeenCalledOnce();
    await runPiTurn(spec, { ...turn, prompt: "early" });
    expect.soft(turn.append).toHaveBeenCalledWith("early ");
    await runPiTurn({ ...spec, env: { ...spec.env, NO_STATS: "1" } }, turn);
    const compact = vi.fn();
    await runPiTurn(spec, { ...turn, nativeId: turn.opened.mock.calls[0]![0], compact });
    expect(compact).toHaveBeenCalledOnce();
    await runPiTurn(spec, {
      ...turn,
      prompt: "image",
      images: [{ type: "image", data: "AA==", mimeType: "image/png" }],
    });
    expect(turn.usage).toHaveBeenCalledWith(45, 5000);
    expect(turn.append).toHaveBeenCalledWith("new hello");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
