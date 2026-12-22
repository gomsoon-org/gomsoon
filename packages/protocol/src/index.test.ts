import { describe, expect, it } from "vitest";
import {
  AgentProfileSchema,
  DaemonConfigPatchSchema,
  DaemonConfigSchema,
  ImportAllActiveSessionsResponseSchema,
  ImportedSessionRecordSchema,
  ModelDescriptorSchema,
  NATIVE_SESSION_PROVIDERS,
  NativeSessionSummarySchema,
  NativeSessionsListResponseSchema,
  ProviderCatalogSnapshotSchema,
  ProviderConfigSchema,
  RedactedDaemonConfigSchema,
  SessionTranscriptSchema,
  SidebarStatePatchSchema,
  SidebarStateSchema,
  WorkspaceRecordSchema,
  isSensitiveEnvEntry,
  isSensitiveEnvKey,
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

  it("validates native session discovery, workspace, imported session, and transcript schemas", () => {
    expect(NATIVE_SESSION_PROVIDERS).toEqual(["claude", "codex", "antigravity"]);

    const summary = NativeSessionSummarySchema.parse({
      provider: "antigravity",
      nativeId: "conv-123",
      cwd: "/Users/dev/Desktop/projects/gomsoon",
      title: "Session import plan",
      firstPromptPreview: "Scan local sessions",
      updatedAt: "2026-12-22T08:00:00.000Z",
    });
    expect(summary.provider).toBe("antigravity");

    const listRes = NativeSessionsListResponseSchema.parse({
      sessions: [summary],
      countsByProvider: { claude: 0, codex: 0, antigravity: 1 },
      filteredAlreadyImportedCount: 2,
      providerErrors: [{ provider: "codex", message: "EACCES" }],
    });
    expect(listRes.filteredAlreadyImportedCount).toBe(2);
    expect(listRes.providerErrors).toHaveLength(1);

    const workspace = WorkspaceRecordSchema.parse({
      id: "ws-1",
      name: "gomsoon",
      cwd: "/Users/dev/Desktop/projects/gomsoon",
      createdAt: "2026-12-22T08:00:00.000Z",
      updatedAt: "2026-12-22T08:00:00.000Z",
    });
    expect(workspace.name).toBe("gomsoon");

    const imported = ImportedSessionRecordSchema.parse({
      id: "imp-1",
      workspaceId: workspace.id,
      provider: "antigravity",
      nativeId: "conv-123",
      cwd: workspace.cwd,
      title: "Session import plan",
      updatedAt: "2026-12-22T08:00:00.000Z",
      importedAt: "2026-12-22T08:05:00.000Z",
      messageCount: 2,
    });
    expect(imported.archivedAt).toBeNull();
    expect(imported.transcriptTruncated).toBe(false);

    const transcript = SessionTranscriptSchema.parse({
      sessionId: imported.id,
      provider: "antigravity",
      nativeId: "conv-123",
      extractedAt: "2026-12-22T08:05:00.000Z",
      messages: [
        {
          id: "m1",
          role: "user",
          text: "Hello",
        },
        {
          id: "m2",
          role: "assistant",
          text: "Hi",
          toolCalls: [{ id: "tc1", name: "read_file", status: "done", summary: "README.md" }],
        },
      ],
    });
    expect(transcript.messages[1]?.toolCalls).toHaveLength(1);

    const bulk = ImportAllActiveSessionsResponseSchema.parse({
      importedSessions: [imported],
      importedCount: 1,
      skippedAlreadyImportedCount: 2,
      workspacesCreated: 1,
      failedSessions: [],
      providerErrors: [],
    });
    expect(bulk.importedCount).toBe(1);
  });

  it("classifies sensitive env keys consistently and validates config/sidebar patches", () => {
    expect(isSensitiveEnvKey("ANTHROPIC_API_KEY")).toBe(true);
    expect(isSensitiveEnvKey("OPENAI_TOKEN")).toBe(true);
    expect(isSensitiveEnvKey("MY_SECRET_VAL")).toBe(true);
    expect(isSensitiveEnvKey("SSH_AUTH_SOCK")).toBe(false);
    expect(isSensitiveEnvKey("HTTP_PROXY")).toBe(false);
    expect(isSensitiveEnvEntry("HTTP_PROXY", "http://alice:hunter2@proxy.local:8080")).toBe(true);
    expect(isSensitiveEnvEntry("REDIS_URL", "redis://:secretpass@127.0.0.1:6379")).toBe(true);
    expect(isSensitiveEnvEntry("GIT_REMOTE", "https://ghp_1234567890@github.com/org/repo")).toBe(true);
    expect(isSensitiveEnvEntry("ANTHROPIC_CUSTOM_HEADERS", "Authorization: Bearer tok_abc")).toBe(true);
    expect(isSensitiveEnvEntry("HTTP_PROXY", "http://127.0.0.1:8080")).toBe(false);
    expect(isSensitiveEnvEntry("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")).toBe(false);

    const patch = DaemonConfigPatchSchema.parse({
      host: "0.0.0.0",
      port: 7421,
      appendSystemPrompt: "Be concise.",
      relayUrl: null,
      catalogRefreshTimeoutMs: 20_000,
      providers: {
        claude: {
          enabled: false,
          command: null,
          env: { HTTP_PROXY: "http://localhost:8080", OLD_KEY: null },
          unsetEnv: ["CLAUDECODE"],
        },
      },
    });
    expect(patch.relayUrl).toBeNull();
    expect(patch.providers?.claude?.command).toBeNull();

    expect(() => DaemonConfigPatchSchema.parse({ port: 70000 })).toThrow();
    expect(() => DaemonConfigPatchSchema.parse({ catalogRefreshTimeoutMs: 0 })).toThrow();
    expect(() => DaemonConfigPatchSchema.parse({ relayUrl: "not-a-url" })).toThrow();

    const redacted = RedactedDaemonConfigSchema.parse({
      host: "127.0.0.1",
      port: 7420,
      appendSystemPrompt: "",
      catalogRefreshTimeoutMs: 15_000,
      providers: {
        claude: {
          enabled: true,
          env: [
            { key: "ANTHROPIC_API_KEY", value: null, sensitive: true, masked: true },
            { key: "HTTP_PROXY", value: "http://localhost:8080", sensitive: false, masked: false },
          ],
          unsetEnv: [],
          additionalModels: [],
        },
      },
      agentProfiles: [],
    });
    expect(redacted.providers.claude?.env[0]?.masked).toBe(true);

    const sidebarPatch = SidebarStatePatchSchema.parse({
      visibility: { compactMode: true },
    });
    expect(sidebarPatch.visibility?.compactMode).toBe(true);
  });
});
