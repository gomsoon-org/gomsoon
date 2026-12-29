import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { fxFixture } from "../chat/fx-fixture.js";
import { startDaemon } from "../index.js";
import { inspectCli } from "./cli-installation.js";
import { CustomAgents } from "./custom.js";
import { fxAdapter, withFx } from "./fx.js";
import { ProviderRegistry } from "./registry.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-fx-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function install(dir: string, source: string) {
  await mkdir(dir, { recursive: true });
  const file = join(dir, "fx");
  await writeFile(file, source, { mode: 0o755 });
  return file;
}
async function installAgent(dir: string) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "fx-agent.mjs"), fxFixture);
  return install(dir, `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "fx-agent.mjs")}" "$@"\n`);
}
// The unrelated JSON viewer of the same name prints its own help and exits with 0.
const jsonViewer = '#!/bin/sh\necho "Usage"\necho "  fx [flags] [code...]"\n';

const config = DaemonConfigSchema.parse({});
const discover = (PATH: string, HOME: string, env: Record<string, string> = {}) =>
  fxAdapter.discoverModels({ config, baseEnv: { PATH, HOME, ...env } });

describe("fx provider adapter", () => {
  it("reports a missing CLI with the way to install it", async () => {
    const home = await tempDir();
    await expect(discover(home, home)).rejects.toMatchObject({
      code: "binary_not_found",
      message: expect.stringContaining("https://fx.sh"),
    });
  });

  it("does not offer an fx executable without the acp command", async () => {
    const home = await tempDir();
    const bin = join(home, "bin");
    const file = await install(bin, jsonViewer);
    await expect(discover(bin, home)).rejects.toMatchObject({
      code: "binary_not_found",
      message: expect.stringContaining(file),
    });
  });

  it("finds the agent behind another fx on PATH and in ~/.local/bin", async () => {
    const home = await tempDir();
    const viewer = join(home, "viewer");
    await install(viewer, jsonViewer);
    const local = await installAgent(join(home, ".local", "bin"));
    expect((await discover(viewer, home)).binaryPath).toBe(local);
    const later = await installAgent(join(home, "later"));
    expect((await discover([viewer, join(home, "later")].join(delimiter), home)).binaryPath).toBe(later);
  });

  it("looks past an fx that waits for input or never answers, and ignores relative PATH entries", async () => {
    const home = await tempDir();
    const [reads, hangs] = [join(home, "reads"), join(home, "hangs")];
    await install(reads, "#!/bin/sh\n/bin/cat\n");
    await install(hangs, "#!/bin/sh\nexec /bin/sleep 60\n");
    const agent = await installAgent(join(home, "agent"));
    const path = [relative(process.cwd(), join(home, "agent")), reads, hangs, join(home, "agent")];
    expect((await discover(path.join(delimiter), home)).binaryPath).toBe(agent);
    await expect(discover(hangs, home)).rejects.toMatchObject({ code: "timeout" });
    await expect(discover(reads, home)).rejects.toMatchObject({ code: "binary_not_found" });
  }, 30_000);

  it("lists effort levels from the selected model", async () => {
    const home = await tempDir();
    await installAgent(home);
    const result = await discover(home, home);
    expect(result.attachmentSupport).toBe("images");
    expect(result.models).toEqual([
      expect.objectContaining({ id: "m1", provider: "fx", isDefault: true, supportsReasoningEffort: true, reasoningLevels: ["low"] }),
      expect.objectContaining({ id: "m2", provider: "fx", isDefault: false, supportsReasoningEffort: true, reasoningLevels: ["deep_v2"], reasoningLabels: { deep_v2: "Deep v2" } }),
    ]);
  });

  it("separates sign-in, protocol and startup failures", async () => {
    const home = await tempDir();
    await installAgent(home);
    await expect(discover(home, home, { FX_SIGNED_OUT: "1" })).rejects.toMatchObject({
      code: "auth_required",
      message: expect.stringContaining("fx login"),
    });
    await expect(discover(home, home, { FX_PROTOCOL: "2" })).rejects.toMatchObject({
      code: "protocol_error",
      message: expect.stringContaining("version 2"),
    });
    await expect(discover(home, home, { FX_CRASH: "start" })).rejects.toMatchObject({
      code: "protocol_error",
      message: expect.stringContaining("cannot start"),
    });
  });

  it("passes the access mode as a launch option and keeps a custom command", () => {
    const launch = (mode: "ask" | "review" | "auto" | "plan", command?: string[]) =>
      fxAdapter.buildLaunchSpec({
        config: DaemonConfigSchema.parse(command ? { providers: { fx: { command } } } : {}),
        baseEnv: { PATH: "/usr/bin", HOME: "/Users/dev" },
        modeId: mode,
      });
    expect(launch("ask")).toMatchObject({ command: "fx", args: ["acp", "--permission-mode", "ask"], modeId: "ask" });
    expect(launch("review").args).toEqual(["acp", "--permission-mode", "auto"]);
    expect(launch("auto").args).toEqual(["acp", "--permission-mode", "full-access"]);
    expect(launch("ask", ["/opt/fx", "acp", "--fast"]).args).toEqual(["acp", "--fast", "--permission-mode", "ask"]);
    expect(launch("ask").env.PATH).toBe(["/usr/bin", "/Users/dev/.local/bin"].join(delimiter));
    expect(() => launch("plan")).toThrow(/plan/);
  });

  it("yields to a plugin, an earlier owner and an fx agent the user already added", async () => {
    const home = await tempDir();
    const plugin = { source: "plugin:fx", adapter: { ...fxAdapter } };
    expect(withFx([plugin], home, new CustomAgents(home))).toEqual([plugin]);
    expect(withFx([], home, new CustomAgents(home))).toHaveLength(1);

    await writeFile(join(home, "owners.json"), JSON.stringify({ fx: createHash("sha256").update("plugin:fx").digest("hex") }));
    expect(withFx([], home, new CustomAgents(home))).toHaveLength(0);

    const other = await tempDir();
    const saved = {
      id: "acp-00000000-0000-4000-8000-000000000000", commandVersion: "00000000-0000-4000-8000-000000000000",
      revision: 1, name: "fx", executable: "fx", args: ["acp"], env: {}, enabled: true,
    };
    for (const entry of [{ ...saved, catalogId: "fx" }, saved]) {
      await writeFile(join(other, "custom-agents.json"), JSON.stringify([entry]));
      expect(withFx([], other, new CustomAgents(other))).toHaveLength(0);
    }
  });

  it("rejects a second fx agent, new or edited, and reports whether the CLI is installed", async () => {
    const home = await tempDir();
    const bin = await tempDir();
    const agents = new CustomAgents(home);
    const registry = new ProviderRegistry(() => config, {
      identityDirectory: join(home, "identity"),
      registrations: withFx([], home, agents),
      baseEnv: { PATH: bin, HOME: home },
    });
    cleanup.push(() => registry.dispose());
    const fields = { name: "Other", executable: "other", args: ["acp"], env: {}, enabled: true };
    expect(agents.save({ ...fields, executable: "fx" }, registry).status).toBe(409);
    expect(agents.changeCatalog({ id: "fx" }, registry).status).toBe(409);
    const made = agents.save(fields, registry);
    if (made.status !== 200) throw new Error(made.message);
    expect(agents.save({ ...fields, executable: "fx", id: made.agent.id, revision: 1 }, registry).status).toBe(409);

    const row = async () => (await agents.catalog(registry)).find((entry) => entry.id === "fx");
    expect(await row()).toMatchObject({ builtin: true, available: false });
    await install(bin, jsonViewer);
    expect(await row()).toMatchObject({ builtin: true, available: false });
    await installAgent(bin);
    expect(await row()).toMatchObject({ builtin: true, available: true });
  });

  it("does not update the JSON viewer that Homebrew installs as fx", async () => {
    const home = await tempDir();
    await installAgent(join(home, ".local", "bin"));
    await expect(inspectCli({ provider: "fx", name: "fx", binary: "fx" }, config, { PATH: "", HOME: home })).resolves.toMatch(
      /managed outside/,
    );
  });

  it("keeps a catalog fx agent across a restart without adding a second one", async () => {
    const home = await tempDir();
    const id = "acp-00000000-0000-4000-8000-000000000000";
    await writeFile(join(home, "custom-agents.json"), JSON.stringify([{
      id, catalogId: "fx", commandVersion: "00000000-0000-4000-8000-000000000000",
      revision: 1, name: "fx", executable: "fx", args: ["acp"], env: {}, enabled: true,
    }]));
    const daemon = await startDaemon({
      homeDir: home, config: { host: "127.0.0.1", port: 0 }, autoDiscoverDefaultAccounts: false,
      baseEnv: { PATH: home, HOME: home },
    });
    cleanup.push(() => daemon.close());
    const { providers } = (await (await fetch(`http://127.0.0.1:${daemon.port}/api/providers`)).json()) as {
      providers: { provider: string; displayName?: string }[];
    };
    expect(providers.filter((p) => p.displayName === "fx").map((p) => p.provider)).toEqual([id]);
    expect(JSON.parse(await readFile(join(home, "provider-identities", "owners.json"), "utf8"))).not.toHaveProperty("fx");
  });
});
