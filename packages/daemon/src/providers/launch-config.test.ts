import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyConfiguredModels,
  composeAgentSystemPrompt,
  composeSystemPromptParts,
  createProviderEnv,
  resolveExecutablePath,
  resolveProviderCommand,
} from "./launch-config.js";

describe("provider launch-config", () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("resolves default binaries and string or argv command overrides", () => {
    const emptyConfig = DaemonConfigSchema.parse({});
    expect(resolveProviderCommand("claude", emptyConfig)).toEqual({
      binary: "claude",
      prefixArgs: [],
      source: "default",
    });
    expect(resolveProviderCommand("codex", emptyConfig)).toEqual({
      binary: "codex",
      prefixArgs: [],
      source: "default",
    });
    expect(resolveProviderCommand("gemini", emptyConfig)).toEqual({
      binary: "gemini",
      prefixArgs: [],
      source: "default",
    });

    const overrideConfig = DaemonConfigSchema.parse({
      providers: {
        claude: { command: "/opt/bin/claude-nightly" },
        gemini: { command: ["npx", "-y", "@google/gemini-cli", "--acp"] },
      },
    });
    expect(resolveProviderCommand("claude", overrideConfig)).toEqual({
      binary: "/opt/bin/claude-nightly",
      prefixArgs: [],
      source: "override",
    });
    expect(resolveProviderCommand("gemini", overrideConfig)).toEqual({
      binary: "npx",
      prefixArgs: ["-y", "@google/gemini-cli", "--acp"],
      source: "override",
    });
  });

  it("resolves executable files from absolute paths and PATH, ignoring directories and non-executables", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-exec-test-"));
    const binDir = join(tempDir, "bin");
    await mkdir(binDir, { recursive: true });

    const execFile = join(binDir, "my-cli");
    await writeFile(execFile, "#!/bin/sh\necho ok\n", "utf8");
    await chmod(execFile, 0o755);

    const nonExecFile = join(binDir, "not-exec");
    await writeFile(nonExecFile, "plain text", "utf8");
    await chmod(nonExecFile, 0o644);

    const subDir = join(binDir, "subdir");
    await mkdir(subDir);

    expect(await resolveExecutablePath(execFile, {})).toBe(execFile);
    expect(await resolveExecutablePath(nonExecFile, {})).toBeNull();
    expect(await resolveExecutablePath(subDir, {})).toBeNull();
    expect(await resolveExecutablePath("my-cli", { PATH: binDir })).toBe(execFile);
    expect(await resolveExecutablePath("missing-cli-xyz", { PATH: binDir })).toBeNull();
  });

  it("merges providerEnv and providers.env, applies unsetEnv, and strips parent session vars", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
      CLAUDE_CODE_SSE_PORT: "12345",
      CLAUDE_AGENT_SDK_VERSION: "0.2.0",
      HTTP_PROXY: "http://proxy.local",
      SHARED: "base",
    };

    const config = DaemonConfigSchema.parse({
      providerEnv: {
        claude: {
          SHARED: "from-providerEnv",
          LEGACY_KEY: "legacy",
        },
      },
      providers: {
        claude: {
          unsetEnv: ["HTTP_PROXY"],
          env: {
            SHARED: "from-providers-env",
            ANTHROPIC_BASE_URL: "https://gateway.example.com",
          },
        },
      },
    });

    const resolved = createProviderEnv("claude", config, {
      baseEnv,
      overlays: [{ NO_BROWSER: "true" }],
    });

    expect(resolved["CLAUDECODE"]).toBeUndefined();
    expect(resolved["CLAUDE_CODE_ENTRYPOINT"]).toBeUndefined();
    expect(resolved["CLAUDE_CODE_SSE_PORT"]).toBeUndefined();
    expect(resolved["CLAUDE_AGENT_SDK_VERSION"]).toBeUndefined();
    expect(resolved["HTTP_PROXY"]).toBeUndefined();
    expect(resolved["LEGACY_KEY"]).toBe("legacy");
    expect(resolved["SHARED"]).toBe("from-providers-env");
    expect(resolved["ANTHROPIC_BASE_URL"]).toBe("https://gateway.example.com");
    expect(resolved["NO_BROWSER"]).toBe("true");
    // Does not mutate caller's baseEnv
    expect(baseEnv["CLAUDECODE"]).toBe("1");
  });

  it("composes non-empty trimmed system prompt parts in order", () => {
    expect(composeSystemPromptParts("  ", undefined, null, "")).toBeUndefined();
    expect(composeSystemPromptParts(" First ", "\n\n", "Second\n")).toBe("First\n\nSecond");

    expect(
      composeAgentSystemPrompt({
        systemPrompt: "Profile base instructions.",
        profileAppendSystemPrompt: "Profile append.",
        daemonAppendSystemPrompt: "Daemon global append.",
        extraAppendSystemPrompt: "Turn extra append.",
      }),
    ).toBe(
      "Profile base instructions.\n\nProfile append.\n\nDaemon global append.\n\nTurn extra append.",
    );
  });

  it("applies explicit models override or merges additionalModels without duplicating IDs", () => {
    const discovered = [
      {
        id: "claude-opus-5-6",
        label: "Opus 5.6",
        provider: "claude" as const,
        isDefault: true,
        supportsReasoningEffort: true,
        reasoningLevels: ["low", "medium", "high"],
      },
    ];

    const withAdditional = applyConfiguredModels("claude", discovered, {
      env: {},
      unsetEnv: [],
      enabled: true,
      additionalModels: [
        { id: "claude-opus-5-6", label: "Duplicate Ignored" },
        { id: "custom-gateway-model", label: "Gateway Model", reasoningLevels: ["low", "high"] },
      ],
    });
    expect(withAdditional.map((m) => m.id)).toEqual(["claude-opus-5-6", "custom-gateway-model"]);
    expect(withAdditional[1]?.supportsReasoningEffort).toBe(true);

    const withEmptyReplace = applyConfiguredModels("claude", discovered, {
      env: {},
      unsetEnv: [],
      enabled: true,
      models: [],
      additionalModels: [],
    });
    expect(withEmptyReplace.map((m) => m.id)).toEqual(["claude-opus-5-6"]);

    const withReplace = applyConfiguredModels("claude", discovered, {
      env: {},
      unsetEnv: [],
      enabled: true,
      models: [{ id: "qwen3.5-plus", label: "Qwen 3.5 Plus", isDefault: true }],
      additionalModels: [{ id: "glm-5" }],
    });
    expect(withReplace.map((m) => m.id)).toEqual(["qwen3.5-plus", "glm-5"]);
    expect(withReplace[0]?.isDefault).toBe(true);
    expect(withReplace[1]?.label).toBe("glm-5");
  });
});
