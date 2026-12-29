import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentProfileSchema, DaemonConfigSchema } from "@gomsoon/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  ClaudeProviderAdapter,
  parseClaudeControlModels,
  readClaudeSettingsModels,
} from "./claude.js";
import {
  CodexProviderAdapter,
  parseCodexModelCatalog,
  readCodexModelPages,
} from "./codex.js";
import { ProviderAdapterError } from "./errors.js";
import { discoverAcpModels, GeminiProviderAdapter, parseGeminiAcpCatalog } from "./gemini.js";

async function createFakeCli(dir: string, name: string, jsBody: string): Promise<string> {
  const scriptPath = join(dir, name);
  const content = `#!/usr/bin/env node\n${jsBody}\n`;
  await writeFile(scriptPath, content, "utf8");
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

describe("Claude provider adapter", () => {
  let tempDir: string | undefined;
  const adaptersToDispose: Array<ClaudeProviderAdapter> = [];

  afterEach(async () => {
    for (const adapter of adaptersToDispose.splice(0)) {
      await adapter.dispose();
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it.each([
    [true, "claude-sonnet-5-6", "medium"],
    [false, "claude-opus-5-6", undefined],
  ])("marks what Claude Code really starts with when it can say so (%s)", async (answers, usual, effort) => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-claude-defaults-"));
    const cli = join(tempDir, "claude.cjs");
    await writeFile(
      cli,
      `#!/usr/bin/env node
      let model = "claude-sonnet-5-6";
      const levels = ["low", "medium", "high"];
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { request_id, request } = JSON.parse(line);
        const answer = (body) => console.log(JSON.stringify({ type: "control_response", response: { request_id, ...body } }));
        if (request.subtype === "initialize") {
          return answer({ subtype: "success", response: { models: [
            { value: "default", resolvedModel: "claude-opus-5-6", supportedEffortLevels: levels, supportsAutoMode: true },
            { value: "sonnet", resolvedModel: "claude-sonnet-5-6", supportedEffortLevels: levels, supportsAutoMode: false },
          ] } });
        }
        if (!${answers}) return answer({ subtype: "error", error: "unknown request" });
        if (request.subtype === "set_model") { model = request.model; return answer({ subtype: "success" }); }
        answer({ subtype: "success", response: { applied: { model, effort: model.includes("opus") ? "high" : "medium" } } });
      });
      `,
      { mode: 0o755 },
    );
    const adapter = new ClaudeProviderAdapter();
    adaptersToDispose.push(adapter);
    const { models } = await adapter.discoverModels({
      config: DaemonConfigSchema.parse({ providers: { claude: { command: cli } } }),
      baseEnv: { ...process.env, CLAUDE_CONFIG_DIR: tempDir },
      timeoutMs: 10_000,
    });
    expect(models.filter((m) => m.isDefault).map((m) => m.id)).toEqual([usual]);
    const sonnet = models.find((m) => m.id === "claude-sonnet-5-6")!;
    expect(sonnet).toMatchObject({ aliases: ["sonnet"], supportsAutoMode: false });
    expect(sonnet.defaultReasoningLevel).toBe(effort);
    expect(models.find((m) => m.id === "claude-opus-5-6")!.defaultReasoningLevel).toBe(answers ? "high" : undefined);
  });

  it("parses and deduplicates Claude initialize control models", () => {
    const models = parseClaudeControlModels([
      {
        value: "default",
        resolvedModel: "claude-opus-5-6",
        displayName: "Default (recommended)",
        description: "Opus 5.6 · Latest",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        value: "opus",
        resolvedModel: "claude-opus-5-6",
        displayName: "Opus",
        description: "Opus 5.6 · Latest",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        value: "sonnet",
        resolvedModel: "claude-sonnet-5-6",
        displayName: "Sonnet",
        description: "Sonnet 5.6",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh"],
      },
      {
        value: "<synthetic>",
        displayName: "Synthetic",
      },
    ]);

    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      id: "claude-opus-5-6",
      label: "Opus 5.6",
      provider: "claude",
      isDefault: true,
      supportsReasoningEffort: true,
      reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    });
    expect(models[1]).toMatchObject({
      id: "claude-sonnet-5-6",
      label: "Sonnet 5.6",
      provider: "claude",
      isDefault: false,
      reasoningLevels: ["low", "medium", "high", "xhigh"],
    });

    expect(() => parseClaudeControlModels("not-an-array")).toThrow(ProviderAdapterError);
  });

  it("reads optional models from Claude settings.json safely", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-claude-settings-"));
    await writeFile(
      join(tempDir, "settings.json"),
      JSON.stringify({
        model: "claude-custom-1",
        env: {
          ANTHROPIC_MODEL: "claude-custom-1",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "gateway/sonnet-custom",
        },
      }),
      "utf8",
    );

    const models = await readClaudeSettingsModels(tempDir);
    expect(models.map((m) => m.id)).toEqual(["claude-custom-1", "gateway/sonnet-custom"]);

    // Missing or corrupt settings.json returns [] without throwing
    expect(await readClaudeSettingsModels(join(tempDir, "missing"))).toEqual([]);
    await writeFile(join(tempDir, "settings.json"), "{broken json", "utf8");
    expect(await readClaudeSettingsModels(tempDir)).toEqual([]);
  });

  it("discovers Claude models at runtime, merges settings.json, and strips parent session env", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-claude-runtime-"));
    const claudeConfigDir = join(tempDir, "claude-config");
    await mkdir(claudeConfigDir, { recursive: true });
    await writeFile(
      join(claudeConfigDir, "settings.json"),
      JSON.stringify({ model: "custom-settings-model" }),
      "utf8",
    );

    const fakeCli = await createFakeCli(
      tempDir,
      "fake-claude",
      `
      const readline = require("node:readline");
      if (process.env.CLAUDECODE) {
        process.stderr.write("CLAUDECODE should have been stripped");
        process.exit(2);
      }
      if (!process.argv.includes("--no-session-persistence")) {
        process.stderr.write("missing --no-session-persistence");
        process.exit(3);
      }
      if (process.env.CUSTOM_TOKEN !== "tok-123") {
        process.stderr.write("missing CUSTOM_TOKEN");
        process.exit(4);
      }
      // Stray non-JSON banner should be ignored safely
      process.stdout.write("claude startup notice\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
          process.stdout.write(JSON.stringify({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: msg.request_id,
              response: {
                models: [
                  {
                    value: "default",
                    resolvedModel: "claude-opus-5-6",
                    displayName: "Default",
                    supportsEffort: true,
                    supportedEffortLevels: ["low", "medium", "high"]
                  }
                ]
              }
            }
          }) + "\\n");
        }
      });
      `,
    );

    const adapter = new ClaudeProviderAdapter();
    adaptersToDispose.push(adapter);

    const config = DaemonConfigSchema.parse({
      providerEnv: {
        claude: {
          CUSTOM_TOKEN: "tok-123",
          CLAUDE_CONFIG_DIR: claudeConfigDir,
        },
      },
      providers: {
        claude: { command: fakeCli },
      },
    });

    const result = await adapter.discoverModels({
      config,
      baseEnv: { ...process.env, CLAUDECODE: "1" },
      timeoutMs: 5_000,
    });

    expect(result.binaryPath).toBe(fakeCli);
    expect(result.models.map((m) => m.id)).toEqual([
      "claude-opus-5-6",
      "custom-settings-model",
    ]);
  });

  it("classifies missing binary, non-zero exit, timeout, and error control response", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-claude-errors-"));
    const adapter = new ClaudeProviderAdapter();
    adaptersToDispose.push(adapter);

    // 1. binary_not_found
    const missingConfig = DaemonConfigSchema.parse({
      providers: { claude: { command: join(tempDir, "does-not-exist") } },
    });
    await expect(
      adapter.discoverModels({ config: missingConfig, timeoutMs: 2_000 }),
    ).rejects.toMatchObject({ code: "binary_not_found" });

    // 2. process_exit
    const failingCli = await createFakeCli(
      tempDir,
      "fail-claude",
      `process.stderr.write("auth failed"); process.exit(42);`,
    );
    const failConfig = DaemonConfigSchema.parse({
      providers: { claude: { command: failingCli } },
    });
    await expect(
      adapter.discoverModels({ config: failConfig, timeoutMs: 2_000 }),
    ).rejects.toMatchObject({
      code: "process_exit",
      exitCode: 42,
    });

    // 3. protocol_error (control_response error)
    const errorReplyCli = await createFakeCli(
      tempDir,
      "err-reply-claude",
      `
      const readline = require("node:readline");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        process.stdout.write(JSON.stringify({
          type: "control_response",
          response: { subtype: "error", request_id: msg.request_id, error: "unauthorized" }
        }) + "\\n");
      });
      `,
    );
    const errReplyConfig = DaemonConfigSchema.parse({
      providers: { claude: { command: errorReplyCli } },
    });
    await expect(
      adapter.discoverModels({ config: errReplyConfig, timeoutMs: 2_000 }),
    ).rejects.toMatchObject({ code: "protocol_error" });

    // 4. timeout
    const hangCli = await createFakeCli(tempDir, "hang-claude", `setInterval(() => {}, 10000);`);
    const hangConfig = DaemonConfigSchema.parse({
      providers: { claude: { command: hangCli } },
    });
    await expect(
      adapter.discoverModels({ config: hangConfig, timeoutMs: 150 }),
    ).rejects.toMatchObject({ code: "timeout" });
  });

  it("builds Claude launch spec with appendSystemPrompt, profile settings, and custom command", () => {
    const adapter = new ClaudeProviderAdapter();
    const config = DaemonConfigSchema.parse({
      appendSystemPrompt: "Follow repo conventions.",
      providers: {
        claude: {
          command: ["/opt/wrapper", "--wrapped"],
          env: { ANTHROPIC_BASE_URL: "https://proxy.example.com" },
        },
      },
    });
    const profile = AgentProfileSchema.parse({
      id: "claude-review",
      name: "Claude Review",
      provider: "claude",
      model: "claude-opus-5-6",
      modeId: "plan",
      reasoningEffort: "high",
      systemPrompt: "Review carefully.",
      appendSystemPrompt: "Be concise.",
      options: { fast_mode: true },
    });

    const spec = adapter.buildLaunchSpec({ config, profile, baseEnv: { PATH: "/usr/bin" } });
    expect(spec.command).toBe("/opt/wrapper");
    expect(spec.args).toContain("--wrapped");
    expect(spec.args).toContain("--model");
    expect(spec.args).toContain("claude-opus-5-6");
    expect(spec.args).toContain("--effort");
    expect(spec.args).toContain("high");
    expect(spec.args).toContain("--permission-mode");
    expect(spec.args).toContain("plan");
    expect(spec.args).toContain("--append-system-prompt");
    expect(spec.supportsAppendSystemPrompt).toBe(true);
    expect(spec.systemPromptDelivery).toBe("cli_flag");
    expect(spec.protocolParams?.["options"]).toEqual({ fast_mode: true });
    expect(spec.composedSystemPrompt).toBe(
      "Review carefully.\n\nBe concise.\n\nFollow repo conventions.",
    );
    expect(spec.env["ANTHROPIC_BASE_URL"]).toBe("https://proxy.example.com");
  });

  it("handles stdin EPIPE without crashing and grants OAuth exit grace on Claude timeout", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-claude-epipe-"));
    const markerFile = join(tempDir, "grace-finished.txt");

    // 1. CLI closes stdin and exits immediately -> writing must NOT cause unhandled EPIPE
    const epipeCli = await createFakeCli(
      tempDir,
      "epipe-codex",
      `
      const readline = require("node:readline");
      const rl = readline.createInterface({ input: process.stdin });
      rl.once("line", (line) => {
        const msg = JSON.parse(line);
        // Reply to initialize then immediately close stdin & exit so next write hits EPIPE
        process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
        process.exit(0);
      });
      `,
    );
    const codexAdapter = new CodexProviderAdapter();
    await expect(
      codexAdapter.discoverModels({
        config: DaemonConfigSchema.parse({ providers: { codex: { command: epipeCli } } }),
        timeoutMs: 2_000,
      }),
    ).rejects.toMatchObject({ code: "process_exit" });

    // 2. Claude probe that ignores initial request, waits for stdin EOF, writes marker, then exits cleanly
    const slowRefreshCli = await createFakeCli(
      tempDir,
      "slow-refresh-claude",
      `
      const fs = require("node:fs");
      process.on("SIGTERM", () => {
        fs.writeFileSync(${JSON.stringify(markerFile)}, "killed-by-sigterm");
        process.exit(143);
      });
      process.stdin.resume();
      process.stdin.on("end", () => {
        setTimeout(() => {
          fs.writeFileSync(${JSON.stringify(markerFile)}, "saved-after-eof");
          process.exit(0);
        }, 120);
      });
      `,
    );
    const adapter = new ClaudeProviderAdapter();
    adaptersToDispose.push(adapter);
    await expect(
      adapter.discoverModels({
        config: DaemonConfigSchema.parse({ providers: { claude: { command: slowRefreshCli } } }),
        timeoutMs: 200,
      }),
    ).rejects.toMatchObject({ code: "timeout" });

    // Poll briefly for the graceful exit (no immediate SIGTERM/SIGKILL) to finish writing marker
    const { readFile } = await import("node:fs/promises");
    let marker: string | undefined;
    for (let i = 0; i < 30; i += 1) {
      try {
        marker = await readFile(markerFile, "utf8");
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    expect(marker).toBe("saved-after-eof");
  });
});

describe("Codex provider adapter", () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("reads paginated Codex models and rejects repeated cursors", async () => {
    const pages = await readCodexModelPages(async (params) => {
      if (!params["cursor"]) {
        return {
          data: [{ id: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", isDefault: true }],
          nextCursor: "page-2",
        };
      }
      return {
        data: [
          { id: "gpt-6.3-astra", displayName: "GPT-6.3-Astra" },
          { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
        ],
        nextCursor: null,
      };
    });
    expect(pages.data.map((m) => m.id)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol"]);

    await expect(
      readCodexModelPages(async () => ({
        data: [{ id: "gpt-6.3-astra" }],
        nextCursor: "loop-cursor",
      })),
    ).rejects.toMatchObject({ code: "protocol_error" });
  });

  it("parses Codex model catalog, skips hidden models, and applies configured defaults", () => {
    const models = parseCodexModelCatalog(
      {
        data: [
          {
            id: "gpt-6.3-astra",
            displayName: "GPT-6.3-Astra",
            description: "Primary model",
            isDefault: true,
            hidden: false,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [
              { reasoningEffort: "low" },
              { reasoningEffort: "medium" },
              { reasoningEffort: "high" },
            ],
          },
          {
            id: "gpt-hidden",
            displayName: "Hidden",
            hidden: true,
          },
          {
            id: "gpt-6.2-sol",
            displayName: "GPT-6.2-Sol",
            isDefault: false,
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          },
        ],
      },
      {
        configuredDefaultModelId: "gpt-6.2-sol",
        configuredDefaultReasoningEffort: "high",
      },
    );

    expect(models).toHaveLength(2);
    expect(models.find((m) => m.id === "gpt-hidden")).toBeUndefined();
    expect(models[0]).toMatchObject({
      id: "gpt-6.3-astra",
      isDefault: false,
      defaultReasoningLevel: "high",
      reasoningLevels: ["low", "medium", "high"],
    });
    expect(models[1]).toMatchObject({
      id: "gpt-6.2-sol",
      isDefault: true,
      defaultReasoningLevel: "high",
    });

    expect(() => parseCodexModelCatalog({ data: "invalid" })).toThrow(ProviderAdapterError);
  });

  it("discovers Codex models via app-server JSON-RPC pagination and handles CLI errors", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-codex-runtime-"));
    const fakeCodex = await createFakeCli(
      tempDir,
      "fake-codex",
      `
      const readline = require("node:readline");
      if (!process.argv.includes("app-server")) {
        process.stderr.write("expected app-server subcommand");
        process.exit(2);
      }
      process.stdout.write("non-json warning\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          // Emit a server-initiated request with a colliding id before the real response
          process.stdout.write(JSON.stringify({ id: msg.id, method: "server/ping", params: {} }) + "\\n");
          process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex-cli/0.179.0" } }) + "\\n");
        } else if (msg.method === "model/list") {
          if (!msg.params?.cursor) {
            process.stdout.write(JSON.stringify({
              id: msg.id,
              result: {
                data: [{
                  id: "gpt-6.3-astra",
                  displayName: "GPT-6.3-Astra",
                  isDefault: true,
                  defaultReasoningEffort: "medium",
                  supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }]
                }],
                nextCursor: "c2"
              }
            }) + "\\n");
          } else {
            process.stdout.write(JSON.stringify({
              id: msg.id,
              result: {
                data: [{ id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" }],
                nextCursor: null
              }
            }) + "\\n");
          }
        } else if (msg.method === "config/read") {
          process.stdout.write(JSON.stringify({
            id: msg.id,
            result: { config: { model: "gpt-6.3-astra", model_reasoning_effort: "high" } }
          }) + "\\n");
        }
      });
      `,
    );

    const adapter = new CodexProviderAdapter();
    const config = DaemonConfigSchema.parse({
      providers: { codex: { command: fakeCodex } },
    });

    const result = await adapter.discoverModels({ config, timeoutMs: 5_000 });
    expect(result.binaryPath).toBe(fakeCodex);
    expect(result.models.map((m) => m.id)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol"]);
    expect(result.models[0]?.defaultReasoningLevel).toBe("high");

    // RPC error handling
    const rpcErrCodex = await createFakeCli(
      tempDir,
      "err-codex",
      `
      const readline = require("node:readline");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
        } else if (msg.method === "model/list") {
          process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32000, message: "not authenticated" } }) + "\\n");
        }
      });
      `,
    );
    await expect(
      adapter.discoverModels({
        config: DaemonConfigSchema.parse({ providers: { codex: { command: rpcErrCodex } } }),
        timeoutMs: 2_000,
      }),
    ).rejects.toMatchObject({ code: "protocol_error" });
  });

  it("builds Codex launch spec preserving configured developer_instructions ahead of appended prompt", () => {
    const adapter = new CodexProviderAdapter();
    const config = DaemonConfigSchema.parse({
      appendSystemPrompt: "Daemon policy.",
      providerEnv: { codex: { OPENAI_BASE_URL: "https://api.example.com" } },
    });
    const profile = AgentProfileSchema.parse({
      id: "codex-fast",
      name: "Codex Fast",
      provider: "codex",
      model: "gpt-6.3-astra",
      reasoningEffort: "high",
      systemPrompt: "Profile instructions.",
    });

    const spec = adapter.buildLaunchSpec({
      config,
      profile,
      configuredDeveloperInstructions: "Existing user instructions.",
      baseEnv: { PATH: "/usr/bin" },
    });

    expect(spec.command).toBe("codex");
    expect(spec.args).toEqual(["app-server"]);
    expect(spec.env["OPENAI_BASE_URL"]).toBe("https://api.example.com");
    expect(spec.protocolParams?.["developerInstructions"]).toBe(
      "Existing user instructions.\n\nProfile instructions.\n\nDaemon policy.",
    );
    expect(spec.protocolParams?.["model"]).toBe("gpt-6.3-astra");
    expect(spec.protocolParams?.["effort"]).toBe("high");
  });
});

describe("Gemini provider adapter", () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("marks unqueried legacy models without copying the initial effort", async () => {
    const models = await discoverAcpModels({ request: async () => { throw new Error("unexpected"); } }, {
      sessionId: "legacy", models: { currentModelId: "a", availableModels: [{ modelId: "a" }, { modelId: "b" }] },
      configOptions: [{ id: "effort", category: "thought_level", options: [{ value: "deep" }] }],
    }, new AbortController().signal);
    expect(models[0]?.reasoningLevels).toEqual(["deep"]);
    expect(models[1]).toMatchObject({ effortDiscoveryFailed: true, reasoningLevels: [] });
  });

  it("parses Gemini ACP session/new models and falls back to configOptions", () => {
    const fromModels = parseGeminiAcpCatalog({
      sessionId: "sess-1",
      models: {
        currentModelId: "gemini-2.5-pro",
        availableModels: [
          {
            modelId: "gemini-2.5-pro",
            name: "Gemini 2.5 Pro",
            description: "Reasoning model",
            _meta: {
              reasoningEfforts: [
                { id: "low", label: "Low" },
                { id: "high", label: "High", default: true },
              ],
            },
          },
          {
            modelId: "gemini-2.5-flash",
            name: "Gemini 2.5 Flash",
          },
        ],
      },
    });
    expect(fromModels).toHaveLength(2);
    expect(fromModels[0]).toMatchObject({
      id: "gemini-2.5-pro",
      label: "Gemini 2.5 Pro",
      provider: "gemini",
      isDefault: true,
      supportsReasoningEffort: true,
      reasoningLevels: ["low", "high"],
      defaultReasoningLevel: "high",
    });

    const fromConfigOptions = parseGeminiAcpCatalog({
      sessionId: "sess-2",
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "gemini-3-pro",
          options: [
            { value: "gemini-3-pro", name: "Gemini 3 Pro" },
            { value: "gemini-3-flash", name: "Gemini 3 Flash" },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ],
    });
    expect(fromConfigOptions).toHaveLength(2);
    expect(fromConfigOptions[0]).toMatchObject({
      id: "gemini-3-pro",
      isDefault: true,
      supportsReasoningEffort: true,
      reasoningLevels: ["low", "medium", "high"],
      defaultReasoningLevel: "medium",
    });

    expect(() => parseGeminiAcpCatalog("invalid")).toThrow(ProviderAdapterError);
  });

  it("discovers Gemini models over ACP with NO_BROWSER=true and avoids duplicate --acp flag", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-gemini-runtime-"));
    const fakeGemini = await createFakeCli(
      tempDir,
      "fake-gemini",
      `
      const readline = require("node:readline");
      const acpCount = process.argv.filter((a) => a === "--acp" || a === "--experimental-acp").length;
      if (acpCount !== 1) {
        process.stderr.write("expected exactly one acp flag, got " + acpCount);
        process.exit(5);
      }
      if (process.env.NO_BROWSER !== "true") {
        process.stderr.write("expected NO_BROWSER=true");
        process.exit(6);
      }
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
        } else if (msg.method === "session/new") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              sessionId: "gem-1",
              models: {
                currentModelId: "gemini-2.5-pro",
                availableModels: [
                  { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }
                ]
              }
            }
          }) + "\\n");
        }
      });
      `,
    );

    const adapter = new GeminiProviderAdapter();

    // 1. Default flag appending when command is just binary path
    const res1 = await adapter.discoverModels({
      config: DaemonConfigSchema.parse({ providers: { gemini: { command: fakeGemini } } }),
      timeoutMs: 5_000,
    });
    expect(res1.models.map((m) => m.id)).toEqual(["gemini-2.5-pro"]);

    // 2. Does not duplicate --acp when command already passes --experimental-acp
    const res2 = await adapter.discoverModels({
      config: DaemonConfigSchema.parse({
        providers: { gemini: { command: [fakeGemini, "--experimental-acp"] } },
      }),
      timeoutMs: 5_000,
    });
    expect(res2.models.map((m) => m.id)).toEqual(["gemini-2.5-pro"]);

    // 3. Timeout error classification
    const hangGemini = await createFakeCli(tempDir, "hang-gemini", `setInterval(() => {}, 10000);`);
    await expect(
      adapter.discoverModels({
        config: DaemonConfigSchema.parse({ providers: { gemini: { command: hangGemini } } }),
        timeoutMs: 150,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
  });

  it("builds Gemini launch spec with appendSystemPrompt and profile settings", () => {
    const adapter = new GeminiProviderAdapter();
    const config = DaemonConfigSchema.parse({
      appendSystemPrompt: "Use TypeScript strict mode.",
      providers: { gemini: { command: ["/usr/local/bin/gemini", "--acp"] } },
    });
    const profile = AgentProfileSchema.parse({
      id: "gem-pro",
      name: "Gemini Pro",
      provider: "gemini",
      model: "gemini-2.5-pro",
      reasoningEffort: "high",
      systemPrompt: "Be thorough.",
    });

    const spec = adapter.buildLaunchSpec({ config, profile, baseEnv: { PATH: "/usr/bin" } });
    expect(spec.command).toBe("/usr/local/bin/gemini");
    expect(spec.args).toEqual(["--acp"]);
    expect(spec.model).toBe("gemini-2.5-pro");
    expect(spec.supportsAppendSystemPrompt).toBe(false);
    expect(spec.systemPromptDelivery).toBe("prepend_first_prompt");
    expect(spec.composedSystemPrompt).toBe("Be thorough.\n\nUse TypeScript strict mode.");
    expect(spec.protocolParams?.["initialPromptPrefix"]).toBe(
      "Be thorough.\n\nUse TypeScript strict mode.",
    );
  });
});

it("keeps advertised speed IDs separate from labels and ignores malformed tiers", () => {
  const tiers = [{ id: "priority", name: "Fast" }, { id: "new-tier", name: "Ultrafast" }];
  const [model] = parseCodexModelCatalog({ data: [
    { id: "sol", serviceTiers: [...tiers, null, tiers[0], { id: "bad id" }] },
  ] });
  expect(model?.speeds).toEqual(tiers.map(({ id, name }) => ({ id, label: name })));
  const models = parseClaudeControlModels([
    { value: "a", supportsFastMode: true }, { value: "b" },
  ]);
  expect(models[0]?.speeds).toEqual([{ id: "fast", label: "Fast" }]);
  expect(models[1]?.speeds).toBeUndefined();
});
