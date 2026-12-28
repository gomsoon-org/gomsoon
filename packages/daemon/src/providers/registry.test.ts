import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentProfileSchema, DaemonConfigSchema } from "@gomsoon/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { ProviderRegistry } from "./registry.js";

async function createFakeCli(dir: string, name: string, jsBody: string): Promise<string> {
  const scriptPath = join(dir, name);
  await writeFile(scriptPath, `#!/usr/bin/env node\n${jsBody}\n`, "utf8");
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

describe("ProviderRegistry", () => {
  let tempDir: string | undefined;
  let registry: ProviderRegistry | undefined;

  afterEach(async () => {
    if (registry) {
      await registry.dispose();
      registry = undefined;
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("does not reuse an in-flight catalog from before an Antigravity account change", async () => {
    let reads = 0;
    let finishFirst!: () => void;
    const first = new Promise<void>((resolve) => { finishFirst = resolve; });
    const antigravity = {
      id: "antigravity" as const,
      async discoverModels() {
        const index = ++reads;
        if (index === 1) await first;
        return { binaryPath: "/bin/agy-" + index, models: [] };
      },
      buildLaunchSpec() { throw new Error("unused"); },
    };
    registry = new ProviderRegistry(() => DaemonConfigSchema.parse({}), { adapters: { antigravity } });
    const original = registry.discoverProvider("antigravity");
    registry.invalidateCache("antigravity");
    const updated = registry.discoverProvider("antigravity");
    finishFirst();
    await original;
    expect((await updated).binaryPath).toBe("/bin/agy-2");
    expect((await registry.discoverProvider("antigravity")).binaryPath).toBe("/bin/agy-2");
  });

  it("isolates provider errors, respects enabled=false, caches catalogs, and never leaks secrets", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-registry-test-"));
    const countFile = join(tempDir, "claude-count.txt");

    const fakeClaude = await createFakeCli(
      tempDir,
      "fake-claude",
      `
      const fs = require("node:fs");
      const readline = require("node:readline");
      const prev = fs.existsSync(${JSON.stringify(countFile)})
        ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8"))
        : 0;
      fs.writeFileSync(${JSON.stringify(countFile)}, String(prev + 1));
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.type === "control_request") {
          process.stdout.write(JSON.stringify({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: msg.request_id,
              response: {
                models: [{ value: "default", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6" }]
              }
            }
          }) + "\\n");
        }
      });
      `,
    );

    const failingCodex = await createFakeCli(
      tempDir,
      "fail-codex",
      `process.stderr.write("codex crashed with key " + process.env.OPENAI_API_KEY + " and shell " + process.env.SHELL_INHERITED_TOKEN); process.exit(7);`,
    );

    const secretValue = "sk-super-secret-value-999";
    const codexSecret = "sk-codex-stderr-secret-777";
    const inheritedSecret = "tok-shell-inherited-secret-888";
    const config = DaemonConfigSchema.parse({
      appendSystemPrompt: "Global rule.",
      providerEnv: {
        claude: { ANTHROPIC_API_KEY: secretValue },
        codex: { OPENAI_API_KEY: codexSecret },
      },
      providers: {
        claude: {
          command: fakeClaude,
          additionalModels: [{ id: "gateway-model", label: "Gateway Model" }],
        },
        codex: {
          command: failingCodex,
        },
        gemini: {
          enabled: false,
        },
        antigravity: {
          command: join(tempDir, "missing-agy"),
        },
      },
      agentProfiles: [
        {
          id: "reviewer",
          name: "Reviewer",
          provider: "claude",
          model: "claude-opus-5-6",
          reasoningEffort: "high",
          systemPrompt: "Review strictly.",
        },
      ],
    });

    registry = new ProviderRegistry(() => config, {
      baseEnv: {
        ...process.env,
        CLAUDE_CONFIG_DIR: join(tempDir, "empty-claude-cfg"),
        SHELL_INHERITED_TOKEN: inheritedSecret,
      },
    });

    const first = await registry.discoverAll();
    expect(first).toHaveLength(4);
    expect(first.find((s) => s.provider === "antigravity")?.error?.code).toBe("binary_not_found");

    const claudeSnap = first.find((s) => s.provider === "claude");
    const codexSnap = first.find((s) => s.provider === "codex");
    const geminiSnap = first.find((s) => s.provider === "gemini");

    expect(claudeSnap?.available).toBe(true);
    expect(claudeSnap?.models.map((m) => m.id)).toEqual(["claude-opus-5-6", "gateway-model"]);

    expect(codexSnap?.available).toBe(false);
    expect(codexSnap?.error?.code).toBe("process_exit");
    expect(codexSnap?.error?.exitCode).toBe(7);

    expect(geminiSnap?.enabled).toBe(false);
    expect(geminiSnap?.available).toBe(false);
    expect(geminiSnap?.error?.code).toBe("disabled");

    // Secrets must never appear in serialized catalog snapshots (configured or inherited from shell)
    const serialized = JSON.stringify(first);
    expect(serialized).not.toContain(secretValue);
    expect(serialized).not.toContain(codexSecret);
    expect(serialized).not.toContain(inheritedSecret);
    expect(codexSnap?.error?.stderr).toContain("[REDACTED]");

    // Cached call should not re-invoke fakeClaude
    const cached = await registry.discoverAll();
    expect(cached.find((s) => s.provider === "claude")?.discoveredAt).toBe(
      claudeSnap?.discoveredAt,
    );
    expect(await readFile(countFile, "utf8")).toBe("1");

    // Force refresh invokes fakeClaude a second time
    const refreshed = await registry.discoverAll({ refresh: true });
    expect(refreshed.find((s) => s.provider === "claude")?.available).toBe(true);
    expect(await readFile(countFile, "utf8")).toBe("2");

    // Profile resolution builds complete launch spec
    const launch = registry.resolveProfileLaunch("reviewer", {
      appendSystemPrompt: "Extra check.",
    });
    expect(launch.command).toBe(fakeClaude);
    expect(launch.env["ANTHROPIC_API_KEY"]).toBe(secretValue);
    expect(launch.composedSystemPrompt).toBe("Review strictly.\n\nGlobal rule.\n\nExtra check.");
    expect(launch.args).toContain("--append-system-prompt");

    expect(() => registry!.resolveProfileLaunch("does-not-exist")).toThrow();

    // Direct profile object resolution also works
    const adHoc = registry.buildLaunchSpec("codex", {
      profile: AgentProfileSchema.parse({
        id: "ad-hoc",
        name: "Ad hoc",
        provider: "codex",
        model: "gpt-6.3-astra",
      }),
    });
    expect(adHoc.command).toBe(failingCodex);
    expect(adHoc.protocolParams?.["model"]).toBe("gpt-6.3-astra");
  });

  it("deduplicates concurrent probes, avoids caching transient failures, and aborts active probes on dispose", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-registry-concurrency-"));
    const countFile = join(tempDir, "count.txt");
    const failToggleFile = join(tempDir, "should-fail.txt");
    await writeFile(failToggleFile, "yes", "utf8");

    const slowClaude = await createFakeCli(
      tempDir,
      "slow-claude",
      `
      const fs = require("node:fs");
      const readline = require("node:readline");
      const prev = fs.existsSync(${JSON.stringify(countFile)})
        ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8"))
        : 0;
      fs.writeFileSync(${JSON.stringify(countFile)}, String(prev + 1));
      if (fs.existsSync(${JSON.stringify(failToggleFile)})) {
        process.stderr.write("temporary failure");
        process.exit(1);
      }
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.type === "control_request") {
          setTimeout(() => {
            process.stdout.write(JSON.stringify({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: msg.request_id,
                response: {
                  models: [{ value: "default", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6" }]
                }
              }
            }) + "\\n");
          }, 80);
        }
      });
      `,
    );

    const hangCodex = await createFakeCli(tempDir, "hang-codex", `setInterval(() => {}, 10000);`);

    const config = DaemonConfigSchema.parse({
      catalogRefreshTimeoutMs: 5_000,
      providers: {
        claude: { command: slowClaude },
        codex: { command: hangCodex },
        gemini: { enabled: false },
      },
    });

    registry = new ProviderRegistry(() => config, {
      baseEnv: { ...process.env, CLAUDE_CONFIG_DIR: join(tempDir, "empty-claude") },
    });

    // 1. Transient failure is NOT cached; removing failToggle lets next non-refresh call succeed
    const failedSnap = await registry.discoverProvider("claude");
    expect(failedSnap.available).toBe(false);
    await rm(failToggleFile);

    // 2. Two concurrent discovery calls deduplicate into a single CLI invocation
    const [a, b] = await Promise.all([
      registry.discoverProvider("claude"),
      registry.discoverProvider("claude"),
    ]);
    expect(a.available).toBe(true);
    expect(b.available).toBe(true);
    expect(await readFile(countFile, "utf8")).toBe("2");

    // 3. Failed refresh does not clobber previously good cached snapshot
    await writeFile(failToggleFile, "yes", "utf8");
    const failedRefresh = await registry.discoverProvider("claude", { refresh: true });
    expect(failedRefresh.available).toBe(false);
    const stillCachedGood = await registry.discoverProvider("claude");
    expect(stillCachedGood.available).toBe(true);
    expect(stillCachedGood.models[0]?.id).toBe("claude-opus-5-6");

    // 4. dispose() promptly aborts an in-flight hanging probe
    const hangingPromise = registry.discoverProvider("codex");
    await new Promise((r) => setTimeout(r, 50));
    const disposeStart = Date.now();
    await registry.dispose();
    const hangingSnap = await hangingPromise;
    expect(hangingSnap.available).toBe(false);
    expect(Date.now() - disposeStart).toBeLessThan(2_000);
    registry = undefined;
  });

  it("blocks an account only for a model the default login lists and the account does not", async () => {
    let accountFails = false;
    const model = (id: string) => ({
      id,
      label: id,
      provider: "codex" as const,
      isDefault: false,
      supportsReasoningEffort: false,
      reasoningLevels: [],
    });
    const codex = {
      id: "codex" as const,
      discoverModels: async (options: { account?: { accountId: string } }) => {
        if (options.account && accountFails) throw new Error("offline");
        return {
          binaryPath: "/bin/codex",
          models: options.account ? [model("small")] : [model("big"), model("small")],
        };
      },
      buildLaunchSpec: () => {
        throw new Error("unused");
      },
    };
    registry = new ProviderRegistry(() => DaemonConfigSchema.parse({}), { adapters: { codex } });
    const account = { accountId: "codex-2", provider: "codex" as const, kind: "isolated" as const, env: {}, unsetEnv: [] };

    expect(await registry.modelsWithout("codex", account, "small")).toBeNull();
    // A name the list does not have, such as an alias an agent chose, is for the CLI to judge.
    expect(await registry.modelsWithout("codex", account, "some-alias")).toBeNull();
    expect(await registry.modelsWithout("codex", account, "big")).toEqual(["small"]);

    accountFails = true;
    const other = { ...account, accountId: "codex-3" };
    expect(await registry.modelsWithout("codex", other, "big")).toBeNull();
  });

  it("reads an account's model list again after the config changes, and not right after a failure", async () => {
    let reads = 0;
    let ids = ["small"];
    let fails = false;
    const listed = (id: string) => ({
      id,
      label: id,
      provider: "codex" as const,
      isDefault: false,
      supportsReasoningEffort: false,
      reasoningLevels: [],
    });
    const codex = {
      id: "codex" as const,
      buildLaunchSpec: () => {
        throw new Error("unused");
      },
      discoverModels: async (options: { account?: unknown }) => {
        if (!options.account) return { binaryPath: "/bin/codex", models: [listed("small"), listed("big")] };
        reads += 1;
        if (fails) throw new Error("timeout");
        return { binaryPath: "/bin/codex", models: ids.map(listed) };
      },
    };
    const registry = new ProviderRegistry(() => DaemonConfigSchema.parse({}), { adapters: { codex } });
    const account = { accountId: "codex-2", provider: "codex" as const, kind: "isolated" as const, env: {}, unsetEnv: [] };

    expect(await registry.modelsWithout("codex", account, "big")).toEqual(["small"]);
    ids = ["small", "big"];
    registry.invalidateCache("codex");
    expect(await registry.modelsWithout("codex", account, "big")).toBeNull();

    registry.invalidateCache();
    fails = true;
    reads = 0;
    await registry.modelsWithout("codex", account, "big");
    await registry.modelsWithout("codex", account, "big");
    expect(reads).toBe(1);
  });
});

it("keeps registration ownership across removal, restart and recovery", async () => {
  const identityDirectory = await mkdtemp(join(tmpdir(), "provider-owner-"));
  const config = () => DaemonConfigSchema.parse({});
  const adapter = {
    id: "test-5",
    async discoverModels() { return { binaryPath: "/test", models: [] }; },
    buildLaunchSpec(): never { throw new Error("unused"); },
  };
  const registration = { source: "plugin-a", adapter };
  const open = (...registrations: typeof registration[]) =>
    new ProviderRegistry(config, { identityDirectory, registrations });
  try {
    for (const id of ["codex", "../bad", "constructor"]) {
      expect(() => open({ ...registration, adapter: { ...adapter, id } })).toThrow();
    }
    expect(() => open(registration, registration)).toThrow(/already/);
    const first = open(registration);
    expect((await first.discoverProvider(adapter.id)).available).toBe(true);
    await first.dispose();
    const removed = open();
    expect(() => removed.buildLaunchSpec(adapter.id)).toThrow(/not registered/);
    await removed.dispose();
    expect(() => open({ ...registration, source: "plugin-b" })).toThrow(/source/);
    const second = { ...adapter, id: "second" };
    expect(() => open({ adapter: second, source: "x" }, { ...registration, source: "b" })).toThrow(/source/);
    const restored = open(registration, { adapter: second, source: "y" });
    expect(restored.has(adapter.id)).toBe(true);
    await restored.dispose();
  } finally {
    await rm(identityDirectory, { recursive: true, force: true });
  }
});
