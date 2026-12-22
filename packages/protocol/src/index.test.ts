import { describe, expect, it } from "vitest";
import {
  AgentProfileSchema,
  DaemonConfigSchema,
  ModelDescriptorSchema,
  ProviderCatalogSnapshotSchema,
  ProviderConfigSchema,
  SidebarStateSchema,
} from "./index.js";

describe("@gomsoon/protocol schemas", () => {
  it("applies defaults to sidebar state", () => {
    const parsed = SidebarStateSchema.parse({});
    expect(parsed.version).toBe(0);
    expect(parsed.projectOrder).toEqual([]);
    expect(parsed.pinnedWorkspaceIds).toEqual([]);
    expect(parsed.visibility.showArchived).toBe(false);
    expect(parsed.visibility.showEmptyProjects).toBe(true);
  });

  it("validates daemon config defaults and preserves backwards compatibility", () => {
    const parsed = DaemonConfigSchema.parse({
      appendSystemPrompt: "Always check tests.",
      providerEnv: {
        claude: { ANTHROPIC_BASE_URL: "https://proxy.example.com" },
      },
    });
    expect(parsed.host).toBe("127.0.0.1");
    expect(parsed.port).toBe(7420);
    expect(parsed.appendSystemPrompt).toBe("Always check tests.");
    expect(parsed.providerEnv.claude?.ANTHROPIC_BASE_URL).toBe("https://proxy.example.com");
    expect(parsed.providers).toEqual({});
    expect(parsed.agentProfiles).toEqual([]);
    expect(parsed.catalogRefreshTimeoutMs).toBeGreaterThan(0);
  });

  it("parses model descriptors with optional default and reasoning metadata", () => {
    const model = ModelDescriptorSchema.parse({
      id: "claude-sonnet-4",
      label: "Claude Sonnet 4",
      provider: "claude",
      description: "Balanced model",
      isDefault: true,
      supportsReasoningEffort: true,
      reasoningLevels: ["low", "medium", "high"],
      defaultReasoningLevel: "medium",
    });
    expect(model.provider).toBe("claude");
    expect(model.isDefault).toBe(true);
    expect(model.reasoningLevels).toHaveLength(3);
    expect(model.defaultReasoningLevel).toBe("medium");
  });

  it("parses per-provider binary path or command argv and env overrides", () => {
    const withPath = ProviderConfigSchema.parse({
      command: "/opt/bin/claude-nightly",
      env: { ANTHROPIC_API_KEY: "test-key" },
      unsetEnv: ["HTTP_PROXY"],
    });
    expect(withPath.command).toBe("/opt/bin/claude-nightly");
    expect(withPath.enabled).toBe(true);
    expect(withPath.unsetEnv).toEqual(["HTTP_PROXY"]);

    const withArgv = ProviderConfigSchema.parse({
      command: ["/usr/local/bin/wrapper", "--flag"],
      enabled: false,
      additionalModels: [{ id: "custom-model", label: "Custom" }],
    });
    expect(withArgv.command).toEqual(["/usr/local/bin/wrapper", "--flag"]);
    expect(withArgv.enabled).toBe(false);
    expect(withArgv.additionalModels).toHaveLength(1);

    expect(() => ProviderConfigSchema.parse({ command: [] })).toThrow();
    expect(() => ProviderConfigSchema.parse({ command: "" })).toThrow();
  });

  it("validates agent profiles and rejects unknown providers", () => {
    const profile = AgentProfileSchema.parse({
      id: "deep-reviewer",
      name: "Deep Reviewer",
      provider: "codex",
      model: "gpt-6.3-astra",
      reasoningEffort: "high",
      modeId: "auto-review",
      systemPrompt: "Focus on correctness.",
      appendSystemPrompt: "Cite file and line numbers.",
      notes: "Code review preset",
    });
    expect(profile.provider).toBe("codex");
    expect(profile.reasoningEffort).toBe("high");

    expect(() =>
      AgentProfileSchema.parse({
        id: "bad",
        name: "Bad",
        provider: "unknown",
      }),
    ).toThrow();
  });

  it("validates provider catalog snapshots with structured errors", () => {
    const snapshot = ProviderCatalogSnapshotSchema.parse({
      provider: "gemini",
      enabled: true,
      available: false,
      binaryPath: null,
      models: [],
      discoveredAt: "2026-12-22T00:00:00.000Z",
      error: {
        code: "binary_not_found",
        message: "Executable 'gemini' not found in PATH",
      },
    });
    expect(snapshot.available).toBe(false);
    expect(snapshot.error?.code).toBe("binary_not_found");
  });
});
