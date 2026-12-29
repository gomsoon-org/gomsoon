import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { startDaemon } from "./index.js";
import { cursorFixture, registeredFixture } from "./chat/registered-fixture.js";

it("resolves catalog IDs once, checks installation and preserves launch settings on restart", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "catalog-"));
  const start = () =>
    startDaemon({ homeDir, config: { host: "127.0.0.1", port: 0 }, autoDiscoverDefaultAccounts: false });
  let daemon = await start();
  const call = (body?: object, path = "agent-catalog", origin?: string) =>
    fetch(`http://127.0.0.1:${daemon.port}/api/${path}`, {
      headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
  try {
    vi.stubEnv("PATH", homeDir);
    expect((await call({ id: "cline" }, undefined, "https://invalid.example")).status).toBe(403);
    expect((await call({ id: "cline", args: [] })).status).toBe(400);
    expect((await call({ id: "unknown" })).status).toBe(404);
    expect((await call({ id: "gemini" })).status).toBe(409);
    const results = await Promise.all([call({ id: "cursor" }), call({ id: "cursor" })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const list = async () => (await (await call()).json()).agents;
    const initial = await list();
    expect(initial.map((a: { id: string }) => a.id).sort()).toEqual(["cursor", "fx", "gemini"]);
    const cursor = initial.find((a: { id: string }) => a.id === "cursor");
    expect(cursor.available).toBe(false);
    await writeFile(join(homeDir, "cursor-agent"), cursorFixture, { mode: 0o755 });
    expect(await list()).toContainEqual({ ...cursor, available: true });
    expect(await (await call(undefined, "providers/" + cursor.provider + "/models")).json()).toMatchObject({
      available: true,
    });
    expect((await call({ id: "cursor", enabled: false })).ok).toBe(true);
    for (const id of ["cline", "fast-agent"]) expect((await call({ id })).ok).toBe(true);
    expect(await (await call(undefined, "custom-agents")).json()).toEqual({ agents: [] });
    for (const [id, runner, args] of [
      ["cline", "npx", "-y cline@3.0.73 --acp"],
      ["fast-agent", "uvx", "--from fast-agent-acp==0.10.47 fast-agent-acp -x"],
    ] as const) {
      const fixture = registeredFixture.replace(
        /^if .*process.exit.*$/m,
        `if (process.argv.slice(2).join(" ") !== ${JSON.stringify(args)}) process.exit(1);`,
      );
      await writeFile(join(homeDir, runner), `#!${process.execPath}\n${fixture}`, { mode: 0o755 });
      const agent = (await list()).find((a: { id: string }) => a.id === id);
      expect(await (await call(undefined, `providers/${agent.provider}/models`)).json()).toMatchObject({
        available: true,
      });
    }
    const manual = { name: "My Amp", executable: "amp-acp", args: [], env: {}, enabled: true };
    expect((await call(manual, "custom-agents")).ok).toBe(true);
    expect((await call({ id: "amp-acp" })).status).toBe(409);
    expect(await list()).toContainEqual(expect.objectContaining({ id: "amp-acp", builtin: true }));
    await daemon.close();
    const file = join(homeDir, "custom-agents.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved[1]).toMatchObject({ executable: "npx", args: ["-y", "cline@3.0.73", "--acp"] });
    expect(saved[2]).toMatchObject({
      executable: "uvx",
      args: ["--from", "fast-agent-acp==0.10.47", "fast-agent-acp", "-x"],
    });
    saved[2].catalogId = "no-longer-listed";
    saved[1].args[1] = "cline@3.0.70";
    await writeFile(file, JSON.stringify(saved));
    daemon = await start();
    const local = await (await call(undefined, "custom-agents")).json();
    expect(local.agents).toContainEqual(expect.objectContaining({ id: saved[2].id, executable: "uvx" }));
    expect((await call({ id: "no-longer-listed" })).status).toBe(404);
    expect(await list()).toContainEqual({ ...cursor, available: true, enabled: false });
    expect((await call({ id: "cline", enabled: false })).ok).toBe(true);
    expect((await call({ id: "cline" })).status).toBe(409);
    expect(JSON.parse(await readFile(file, "utf8"))[1].args).toEqual(saved[1].args);
  } finally {
    vi.unstubAllEnvs();
    await daemon.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});

it("covers the reference v0.22.4 IDs once, with host commands matching the installation groups", async () => {
  const { AGENT_CATALOG } = await import("@gomsoon/protocol");
  const { commands } = await import("./providers/catalog-commands.js");
  const ids =
    "amp-acp auggie autohand cline codebuddy-code codewhale cortex-code corust-agent crow-cli cursor deepagents devin dimcode dirac factory-droid fast-agent fx gemini gjc glm-acp-agent goose grok hermes hoplite junie kilo kiro kimi minimax-code minion-code nova oh-my-pi poolside qoder qwen-code sigit stakpak traecli vtcode";
  expect(AGENT_CATALOG.map((entry) => entry.id).sort()).toEqual(ids.split(" ").sort());
  for (const entry of AGENT_CATALOG) {
    expect(new URL(entry.installLink).protocol).toBe("https:");
    if (entry.kind === "builtin") {
      expect(entry.id).toBe("gemini");
      expect(Object.hasOwn(commands, entry.id)).toBe(false);
      continue;
    }
    const [runner, ...args] = commands[entry.id].command;
    if (entry.kind === "standalone") expect(["npx", "uvx"]).not.toContain(runner);
    else {
      expect(runner).toBe(entry.kind);
      expect(args.join(" ")).toMatch(/(@|==)\d+\.\d+\.\d+/);
    }
  }
});

it("keeps Pi independent and recognizes manual Oh My Pi registrations in either order", async () => {
  const { DaemonConfigSchema } = await import("@gomsoon/protocol");
  const { CustomAgents } = await import("./providers/custom.js");
  const { ProviderRegistry } = await import("./providers/registry.js");
  for (const manualFirst of [false, true]) {
    const home = await mkdtemp(join(tmpdir(), "omp-catalog-"));
    const agents = new CustomAgents(home);
    const registry = new ProviderRegistry(() => DaemonConfigSchema.parse({}), {
      identityDirectory: join(home, "identity"), baseEnv: { HOME: home, PATH: home },
    });
    try {
      const add = (executable: string) => agents.save({
        name: executable, executable, args: ["--mode", "acp"], env: {}, enabled: true,
      }, registry);
      const pi = add("pi");
      if (pi.status !== 200) throw new Error(pi.message);
      const manual = () => add(join(home, "omp"));
      const catalog = () => agents.changeCatalog({ id: "oh-my-pi" }, registry);
      const first = manualFirst ? manual() : catalog();
      if (first.status !== 200) throw new Error(first.message);
      expect((manualFirst ? catalog() : manual()).status).toBe(409);
      expect(first.agent.id).not.toBe(pi.agent.id);
      expect(registry.buildLaunchSpec(pi.agent.id).args).toEqual(["--mode", "acp"]);
      expect(registry.buildLaunchSpec(first.agent.id).args).toEqual([
        ...(manualFirst ? ["--mode", "acp"] : ["acp"]), "--approval-mode", "always-ask",
      ]);
      expect(await registry.discoverProvider(first.agent.id)).toMatchObject({
        available: false, error: { message: expect.stringContaining("Install Oh My Pi") },
      });
      expect(new CustomAgents(home).registrations().map(r => r.adapter.id)).toEqual([pi.agent.id, first.agent.id]);
    } finally {
      await registry.dispose();
      await rm(home, { recursive: true, force: true });
    }
  }
});
