import { describe, expect, it } from "vitest";
import {
  buildConfigDiffPatch,
  formatCommandOverride,
  normalizeProfileId,
  parseCommandOverrideInput,
  parseConnectionProfilesJson,
  validateAgentProfileDraft,
  validateConnectionProfileDraft,
  validateDaemonDraft,
  validateEnvKey,
} from "./validation";

describe("settings validation & diff helpers", () => {
  it("validates daemon host, port, timeout, and relay URL with clear error messages", () => {
    expect(
      validateDaemonDraft({
        host: "127.0.0.1",
        port: "7420",
        catalogRefreshTimeoutMs: "15000",
        relayUrl: "https://relay.gomsoon.dev",
      }),
    ).toEqual({});

    expect(
      validateDaemonDraft({
        host: "127.0.0.1",
        port: "7420",
        catalogRefreshTimeoutMs: "15000",
        relayUrl: "",
      }),
    ).toEqual({});

    const errors = validateDaemonDraft({
      host: "   ",
      port: "70000",
      catalogRefreshTimeoutMs: "-5",
      relayUrl: "ftp://invalid.example.com",
    });
    expect(errors.host).toBeDefined();
    expect(errors.port).toBeDefined();
    expect(errors.catalogRefreshTimeoutMs).toBeDefined();
    expect(errors.relayUrl).toBeDefined();
  });

  it("validates env keys, agent profile drafts, and connection profiles", () => {
    expect(validateEnvKey("ANTHROPIC_API_KEY")).toBeNull();
    expect(validateEnvKey("bad key")).not.toBeNull();
    expect(validateEnvKey("123_BAD")).not.toBeNull();

    expect(normalizeProfileId("  Claude PR Reviewer!  ")).toBe("claude-pr-reviewer");

    expect(
      validateAgentProfileDraft({ id: "", name: "", provider: "claude" }),
    ).toMatchObject({ id: expect.any(String), name: expect.any(String) });

    expect(
      validateConnectionProfileDraft({ name: "Home", mode: "direct", url: "not-a-url" }),
    ).toMatchObject({ url: expect.any(String) });

    expect(
      validateConnectionProfileDraft({ name: "Home", mode: "direct", url: "wss://box.local:7420" }),
    ).toEqual({});

    expect(parseConnectionProfilesJson("not-json")).toEqual([]);
  });

  it("builds minimal config patch without touching masked unchanged secrets", () => {
    const patch = buildConfigDiffPatch({
      host: "127.0.0.1",
      port: 7420,
      appendSystemPrompt: "Updated prompt",
      catalogRefreshTimeoutMs: 15000,
      relayUrl: "",
      providerEnabled: { claude: false, codex: true, gemini: true, antigravity: true },
      providerCommand: { claude: "/opt/bin/claude", codex: "", gemini: "", antigravity: "/opt/bin/agy" },
      providerEnvChanges: {
        claude: { NEW_VAR: "hello", DELETED_VAR: null },
        codex: {},
        gemini: {},
        antigravity: {},
      },
      agentToolsEnabled: false,
      resumeOnStartup: false,
      providerUnsetEnv: {
        claude: ["CLAUDECODE"],
        codex: [],
        gemini: [],
        antigravity: [],
      },
      baseline: {
        host: "127.0.0.1",
        port: 7420,
        appendSystemPrompt: "Old prompt",
        agentTools: { enabled: true },
        notifications: {
          enabled: true,
          finished: false,
          failed: true,
          permission: true,
          agentMessages: true,
          pluginMessages: true,
        },
        safety: {
          permissionRules: [],
          autoReview: {
            provider: null,
            model: null,
            timeoutMs: 15000,
            enabledWorkspaces: [],
          },
          loopGuard: {
            enabled: true,
            maxConsecutiveFailures: 3,
          },
        },
        catalogRefreshTimeoutMs: 15000,
        relayUrl: "https://relay.gomsoon.dev",
        providers: {
          claude: {
            enabled: true,
            env: [{ key: "ANTHROPIC_API_KEY", value: null, sensitive: true, masked: true }],
            unsetEnv: ["CLAUDECODE"],
            additionalModels: [],
          },
          codex: { enabled: true, env: [], unsetEnv: [], additionalModels: [] },
          gemini: { enabled: true, env: [], unsetEnv: [], additionalModels: [] },
        },
        agentProfiles: [],
      },
    });

    expect(patch.appendSystemPrompt).toBe("Updated prompt");
    expect(patch.agentTools).toEqual({ enabled: false });
    expect(patch.resumeOnStartup).toBe(false);
    expect(patch.relayUrl).toBeNull();
    expect(patch.providers?.claude?.enabled).toBe(false);
    expect(patch.providers?.claude?.command).toBe("/opt/bin/claude");
    expect(patch.providers?.claude?.env).toEqual({ NEW_VAR: "hello", DELETED_VAR: null });
    expect(patch.providers?.claude?.env?.["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(patch.providers?.codex).toBeUndefined();
    expect(patch.providers?.antigravity).toEqual({ command: "/opt/bin/agy" });
  });

  it("round-trips array command overrides including quoted paths without flattening to one binary string", () => {
    const argv = ["/Applications/My Tool/claude", "--flag", "value with spaces"];
    const formatted = formatCommandOverride(argv);
    expect(parseCommandOverrideInput(formatted)).toEqual(argv);
    expect(
      parseCommandOverrideInput(formatCommandOverride("/Applications/My Tool/claude")),
    ).toBe("/Applications/My Tool/claude");
    expect(parseCommandOverrideInput("/opt/homebrew/bin/claude")).toBe("/opt/homebrew/bin/claude");
    expect(parseCommandOverrideInput("   ")).toBeNull();
  });
});
