import { describe, expect, it } from "vitest";
import {
  ACCESS_RANK,
  CHAT_PROVIDER_IDS,
  defaultMode,
  defaultScheduleMode,
  modeText,
  offeredModes,
  supportedMode,
  DeleteChatRequestSchema,
  ApplyPluginUpdateRequestSchema,
  accessModesFor,
  AccountAuthUpdatedWsEventSchema,
  AccountKindSchema,
  AccountOnboardingSessionSchema,
  AccountStatusSchema,
  AccountSwitchReasonSchema,
  AccountSwitchedNoticeSchema,
  AccountSwitchedWsEventSchema,
  AccountsStateSchema,
  AccountsUpdatedWsEventSchema,
  AgentProfileSchema,
  ChatMessageSchema,
  ChatQuotaWaitStateSchema,
  ChatSessionStateSchema,
  ChatSessionStatusSchema,
  ContinuityModeSchema,
  CreateChatSessionRequestSchema,
  CreateTerminalRequestSchema,
  CreateWorkspaceRequestSchema,
  UpdateChatSettingsRequestSchema,
  DaemonClientMessageSchema,
  DaemonConfigPatchSchema,
  DaemonConfigSchema,
  DaemonServerMessageSchema,
  ImportAllActiveSessionsResponseSchema,
  ImportedSessionRecordSchema,
  ModelDescriptorSchema,
  NATIVE_SESSION_PROVIDERS,
  NativeSessionSummarySchema,
  NativeSessionsListResponseSchema,
  PairedDeviceSchema,
  PairingOfferResponseSchema,
  PairingOfferSchema,
  PermissionModeSchema,
  PermissionRequestSchema,
  ProviderAccountPolicySchema,
  ProviderAccountSchema,
  ProviderAccountsPoolSchema,
  ProviderCatalogSnapshotSchema,
  ProviderConfigSchema,
  QuotaWaitCancelReasonSchema,
  QuotaWaitCancelledWsEventSchema,
  QuotaWaitResumedWsEventSchema,
  QuotaWaitStartedWsEventSchema,
  RedactedDaemonConfigSchema,
  RelayStatusSnapshotSchema,
  RemoteClientFrameSchema,
  RemoteServerFrameSchema,
  ReorderProviderAccountsRequestSchema,
  RespondPermissionRequestSchema,
  SendTurnRequestSchema,
  SessionTranscriptSchema,
  SidebarCatalogSchema,
  SidebarStatePatchSchema,
  SidebarStateSchema,
  StartAccountOnboardingRequestSchema,
  SubmitAccountOnboardingInputRequestSchema,
  TerminalSessionSummarySchema,
  UpdateProviderAccountPatchSchema,
  UpdateProviderAccountPolicyPatchSchema,
  WorkspaceDiffResponseSchema,
  WorkspaceRecordSchema,
  applyIncomingSidebarState,
  applyStoredOrdering,
  dedupeKeys,
  encodePairingUri,
  hasVisibleOrderChanged,
  isSensitiveEnvEntry,
  isSensitiveEnvKey,
  mergeSidebarStatePatch,
  mergeWithRemainder,
  normalizeRelayWebSocketBaseUrl,
  parsePairingUri,
  projectSidebarView,
  WsClientMessageSchema,
} from "./index.js";

describe("@gomsoon/protocol schemas", () => {
  it("applies defaults to sidebar state", () => {
    const parsed = SidebarStateSchema.parse({});
    expect(parsed.version).toBe(0);
    expect(parsed.projectOrder).toEqual([]);
    expect(parsed.pinnedWorkspaceIds).toEqual([]);
    expect(parsed.workspaceSort).toBe("updated");
    expect(parsed.visibility.showArchived).toBe(false);
    expect(parsed.visibility.showEmptyProjects).toBe(true);
    expect(parsed.visibility.compactMode).toBe(false);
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

  it("validates agent profiles and rejects malformed provider IDs", () => {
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
        provider: "../unknown",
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

  it("validates live chat session, turn, permission, git diff, and PTY terminal schemas", () => {
    expect(PermissionModeSchema.parse("auto")).toBe("auto");
    expect(() => PermissionModeSchema.parse("yolo")).toThrow();

    const createWs = CreateWorkspaceRequestSchema.parse({
      cwd: "/Users/dev/Desktop/projects/gomsoon",
    });
    expect(createWs.cwd).toBe("/Users/dev/Desktop/projects/gomsoon");

    const createChat = CreateChatSessionRequestSchema.parse({
      workspaceId: "ws-1",
      provider: "claude",
    });
    expect(createChat.mode).toBeUndefined();

    const sendTurn = SendTurnRequestSchema.parse({
      prompt: "Run unit tests",
    });
    expect(sendTurn.prompt).toBe("Run unit tests");
    expect(() => SendTurnRequestSchema.parse({ prompt: "   " })).toThrow();

    const permReq = PermissionRequestSchema.parse({
      id: "perm-1",
      sessionId: "sess-1",
      turnId: "turn-1",
      toolName: "Bash",
      summary: "Run pnpm test",
      command: "pnpm test",
      createdAt: "2026-12-22T11:00:00.000Z",
    });
    expect(permReq.status).toBe("pending");

    const permDecision = RespondPermissionRequestSchema.parse({
      decision: "allow_session",
    });
    expect(permDecision.decision).toBe("allow_session");

    const msg = ChatMessageSchema.parse({
      id: "msg-1",
      role: "assistant",
      text: "Running tests",
      timestamp: "2026-12-22T11:00:00.000Z",
      toolCalls: [{ id: "tc-1", name: "Bash", status: "running", summary: "pnpm test" }],
    });
    expect(msg.toolCalls[0]?.status).toBe("running");

    const sessionState = ChatSessionStateSchema.parse({
      sessionId: "sess-1",
      workspaceId: "ws-1",
      provider: "antigravity",
      nativeId: "conv-123",
      title: "Fix tests",
      cwd: "/Users/dev/Desktop/projects/gomsoon",
      updatedAt: "2026-12-22T11:00:00.000Z",
    });
    expect(sessionState.mode).toBe("auto");
    expect(sessionState.status).toBe("idle");
    expect(sessionState.messages).toEqual([]);

    const diff = WorkspaceDiffResponseSchema.parse({
      workspaceId: "ws-1",
      cwd: "/Users/dev/Desktop/projects/gomsoon",
      isGitRepo: true,
      scope: "uncommitted",
      branch: "main",
      totalAdditions: 5,
      totalDeletions: 2,
      truncated: false,
      files: [
        {
          path: "src/index.ts",
          status: "modified",
          additions: 5,
          deletions: 2,
          binary: false,
          truncated: false,
          patch: "@@ -1,2 +1,5 @@",
        },
      ],
      generatedAt: "2026-12-22T11:00:00.000Z",
    });
    expect(diff.files).toHaveLength(1);

    const createTerm = CreateTerminalRequestSchema.parse({ workspaceId: "ws-1" });
    expect(createTerm.cols).toBe(80);
    expect(createTerm.rows).toBe(24);

    const termSummary = TerminalSessionSummarySchema.parse({
      id: "term-1",
      workspaceId: "ws-1",
      cwd: "/Users/dev/Desktop/projects/gomsoon",
      shell: "/bin/zsh",
      cols: 120,
      rows: 30,
      status: "running",
      createdAt: "2026-12-22T11:00:00.000Z",
    });
    expect(termSummary.status).toBe("running");

    const wsResize = WsClientMessageSchema.parse({
      type: "terminal_resize",
      terminalId: "term-1",
      cols: 100,
      rows: 40,
    });
    expect(wsResize.type).toBe("terminal_resize");
  });

  it("validates catalog, patch, and WebSocket message schemas", () => {
    const catalog = SidebarCatalogSchema.parse({
      projects: [{ id: "proj-1", name: "gomsoon" }],
      workspaces: [
        {
          id: "ws-1",
          projectId: "proj-1",
          name: "Sync sidebar",
          createdAt: "2026-12-22T08:00:00.000Z",
          updatedAt: "2026-12-22T09:00:00.000Z",
        },
      ],
    });
    expect(catalog.workspaces[0]?.status).toBe("idle");
    expect(catalog.workspaces[0]?.archived).toBe(false);

    const patch = SidebarStatePatchSchema.parse({
      workspaceSort: "manual",
      visibility: { compactMode: true },
    });
    expect(patch.visibility?.compactMode).toBe(true);
    expect(patch.visibility?.showArchived).toBeUndefined();

    const clientMsg = DaemonClientMessageSchema.parse({
      type: "update_sidebar_state",
      requestId: "req-1",
      patch,
    });
    expect(clientMsg.type).toBe("update_sidebar_state");

    const serverMsg = DaemonServerMessageSchema.parse({
      type: "hello",
      protocolVersion: 1,
      sidebarState: SidebarStateSchema.parse({}),
      catalog,
    });
    expect(serverMsg.type).toBe("hello");

    expect(() =>
      SidebarCatalogSchema.parse({
        projects: [{ id: "   ", name: "blank-id" }],
      }),
    ).toThrow();
  });
});

describe("@gomsoon/protocol sidebar ordering helpers", () => {
  it("deduplicates keys while dropping blank entries and preserving exact spelling", () => {
    expect(dedupeKeys(["a", "", "  ", "b ", "a", "b ", "c"])).toEqual(["a", "b ", "c"]);
  });

  it("merges reordered visible keys while preserving hidden remainder order", () => {
    const current = ["p1", "p-hidden-1", "p2", "p-hidden-2", "p3"];
    const reorderedVisible = ["p3", "p1", "p2"];
    expect(hasVisibleOrderChanged(current, reorderedVisible)).toBe(true);
    expect(hasVisibleOrderChanged(current, ["p1", "p2", "p3"])).toBe(false);
    expect(mergeWithRemainder(current, reorderedVisible)).toEqual([
      "p3",
      "p1",
      "p2",
      "p-hidden-1",
      "p-hidden-2",
    ]);
  });

  it("applies stored ordering without losing newly added items", () => {
    const items = [
      { id: "a" },
      { id: "new-1" },
      { id: "b" },
      { id: "c" },
    ];
    const ordered = applyStoredOrdering(items, ["c", "a", "missing", "b"], (i) => i.id);
    expect(ordered.map((i) => i.id)).toEqual(["c", "new-1", "a", "b"]);
  });

  it("deep-merges partial visibility and per-project workspace orders and bumps version", () => {
    const base = SidebarStateSchema.parse({
      version: 3,
      projectOrder: ["p1", "p2"],
      workspaceOrderByProject: {
        p1: ["w1", "w2"],
        p2: ["w3", "w4"],
      },
      visibility: { showArchived: true, showEmptyProjects: true, compactMode: false },
    });

    const next = mergeSidebarStatePatch(
      base,
      {
        visibility: { compactMode: true },
        workspaceOrderByProject: { p1: ["w2", "w1", "w1"] },
      },
      "2026-12-22T10:00:00.000Z",
    );

    expect(next.version).toBe(4);
    expect(next.updatedAt).toBe("2026-12-22T10:00:00.000Z");
    expect(next.visibility).toEqual({
      showArchived: true,
      showEmptyProjects: true,
      compactMode: true,
    });
    expect(next.workspaceOrderByProject).toEqual({
      p1: ["w2", "w1"],
      p2: ["w3", "w4"],
    });
    expect(next.projectOrder).toEqual(["p1", "p2"]);
  });

  it("ignores stale incoming sidebar states unless forced", () => {
    const current = SidebarStateSchema.parse({ version: 5, projectOrder: ["p2", "p1"] });
    const stale = SidebarStateSchema.parse({ version: 4, projectOrder: ["p1", "p2"] });
    const fresh = SidebarStateSchema.parse({ version: 6, projectOrder: ["p1", "p2"] });

    expect(applyIncomingSidebarState(current, stale)).toBe(current);
    expect(applyIncomingSidebarState(current, stale, { force: true })).toBe(stale);
    expect(applyIncomingSidebarState(current, fresh)).toBe(fresh);
  });

  it("projects pinned workspaces, sort modes, archived toggle, and keeps projects with pinned items when showEmptyProjects is false", () => {
    const catalog = SidebarCatalogSchema.parse({
      projects: [
        { id: "p-main", name: "gomsoon" },
        { id: "p-all-pinned", name: "sample-plugin" },
        { id: "p-empty", name: "empty-sandbox" },
      ],
      workspaces: [
        {
          id: "w-old-updated",
          projectId: "p-main",
          name: "Created newer, updated older",
          createdAt: "2026-12-22T08:00:00.000Z",
          updatedAt: "2026-12-22T08:10:00.000Z",
        },
        {
          id: "w-new-updated",
          projectId: "p-main",
          name: "Created older, updated newer",
          createdAt: "2026-12-21T08:00:00.000Z",
          updatedAt: "2026-12-22T09:00:00.000Z",
        },
        {
          id: "w-archived",
          projectId: "p-main",
          name: "Archived",
          archived: true,
          createdAt: "2026-12-20T08:00:00.000Z",
          updatedAt: "2026-12-22T09:30:00.000Z",
        },
        {
          id: "w-pinned-only",
          projectId: "p-all-pinned",
          name: "Pinned only",
          createdAt: "2026-12-21T08:00:00.000Z",
          updatedAt: "2026-12-22T07:00:00.000Z",
        },
      ],
    });

    const updatedView = projectSidebarView(
      catalog,
      SidebarStateSchema.parse({
        projectOrder: ["p-all-pinned", "p-main", "p-empty"],
        pinnedWorkspaceIds: ["w-pinned-only"],
        workspaceSort: "updated",
        visibility: { showArchived: false, showEmptyProjects: false, compactMode: false },
      }),
    );

    expect(updatedView.pinnedWorkspaces.map((w) => w.id)).toEqual(["w-pinned-only"]);
    // p-all-pinned stays visible with its pinned chat still listed; p-empty is hidden
    expect(updatedView.projectGroups.map((g) => g.project.id)).toEqual(["p-all-pinned", "p-main"]);
    expect(updatedView.projectGroups[0]?.workspaces.map((w) => w.id)).toEqual(["w-pinned-only"]);
    expect(updatedView.projectGroups[0]?.totalCount).toBe(1);
    expect(updatedView.projectGroups[1]?.workspaces.map((w) => w.id)).toEqual([
      "w-new-updated",
      "w-old-updated",
    ]);

    const createdView = projectSidebarView(
      catalog,
      SidebarStateSchema.parse({
        workspaceSort: "created",
        visibility: { showArchived: true, showEmptyProjects: true, compactMode: false },
      }),
    );
    expect(createdView.projectGroups[0]?.workspaces.map((w) => w.id)).toEqual([
      "w-old-updated",
      "w-new-updated",
      "w-archived",
    ]);

    const manualView = projectSidebarView(
      catalog,
      SidebarStateSchema.parse({
        workspaceSort: "manual",
        workspaceOrderByProject: { "p-main": ["w-old-updated", "w-new-updated"] },
      }),
    );
    expect(manualView.projectGroups[0]?.workspaces.map((w) => w.id)).toEqual([
      "w-old-updated",
      "w-new-updated",
    ]);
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
    expect(() => DaemonConfigPatchSchema.parse({ relayUrl: "ftp://relay.example.com" })).toThrow();
    expect(() =>
      DaemonConfigPatchSchema.parse({ relayUrl: "https://user:pass@relay.example.com" }),
    ).toThrow();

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

  it("validates pairing offers, pairing URIs, relay status, paired devices, and remote RPC frames", () => {
    expect(normalizeRelayWebSocketBaseUrl("https://relay.gomsoon.dev")).toBe(
      "wss://relay.gomsoon.dev/relay",
    );
    expect(normalizeRelayWebSocketBaseUrl("http://127.0.0.1:8787/relay")).toBe(
      "ws://127.0.0.1:8787/relay",
    );
    expect(normalizeRelayWebSocketBaseUrl("ws://localhost:8787")).toBe(
      "ws://localhost:8787/relay",
    );
    expect(normalizeRelayWebSocketBaseUrl("ws://[::1]:8787")).toBe(
      "ws://[::1]:8787/relay",
    );
    expect(normalizeRelayWebSocketBaseUrl("wss://relay.gomsoon.dev/custom/relay")).toBe(
      "wss://relay.gomsoon.dev/custom/relay",
    );
    expect(() => normalizeRelayWebSocketBaseUrl("ws://relay.gomsoon.dev/relay")).toThrow(
      /wss:\/\//i,
    );
    expect(() => normalizeRelayWebSocketBaseUrl("http://relay.gomsoon.dev")).toThrow(/wss:\/\//i);
    expect(() => normalizeRelayWebSocketBaseUrl("javascript:alert(1)")).toThrow();

    const routeId = `rt-${"a".repeat(52)}`;
    const offer = PairingOfferSchema.parse({
      v: 1,
      relayUrl: "wss://relay.gomsoon.dev/relay",
      routeId,
      daemonPublicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      hostName: "Chiwon MacBook Pro",
      inviteToken: "inv_secret_token_123456",
      expiresAt: "2026-12-23T02:00:00.000Z",
    });
    const uri = encodePairingUri(offer);
    expect(uri.startsWith("gomsoon://pair#offer=")).toBe(true);
    expect(parsePairingUri(uri)).toEqual(offer);
    expect(parsePairingUri(`https://app.gomsoon.dev/#offer=${uri.split("#offer=")[1]}`)).toEqual(
      offer,
    );
    expect(() => parsePairingUri("gomsoon://pair#offer=not-valid")).toThrow();

    const status = RelayStatusSnapshotSchema.parse({
      status: "connected",
      relayUrl: "wss://relay.gomsoon.dev/relay",
      routeId,
      daemonPublicKey: offer.daemonPublicKey,
      keyFingerprint: `sha256:${"0".repeat(64)}`,
      connectedClients: 1,
      reconnectAttempt: 0,
      lastConnectedAt: "2026-12-23T01:40:00.000Z",
      lastError: null,
    });
    expect(status.status).toBe("connected");

    const device = PairedDeviceSchema.parse({
      id: "dev_1",
      name: "Pixel 9 Pro",
      pairedAt: "2026-12-23T01:30:00.000Z",
      lastSeenAt: "2026-12-23T01:40:00.000Z",
    });
    expect(device.id).toBe("dev_1");

    const offerResponse = PairingOfferResponseSchema.parse({
      offer,
      uri,
      keyFingerprint: status.keyFingerprint,
      relayStatus: status,
    });
    expect(offerResponse.uri).toBe(uri);

    expect(
      RemoteClientFrameSchema.parse({
        type: "pair_redeem",
        inviteToken: offer.inviteToken,
        deviceName: "Pixel 9 Pro",
      }).type,
    ).toBe("pair_redeem");

    expect(
      RemoteClientFrameSchema.parse({
        type: "rpc_request",
        id: "req-1",
        method: "GET",
        path: "/api/workspaces",
      }).type,
    ).toBe("rpc_request");

    expect(
      RemoteServerFrameSchema.parse({
        type: "auth_ok",
        device,
        deviceToken: "tok_abc123",
        daemonInfo: {
          hostName: "Chiwon MacBook Pro",
          protocolVersion: 1,
          keyFingerprint: status.keyFingerprint,
        },
      }).type,
    ).toBe("auth_ok");
  });

  it("validates multi-account schemas, per-vendor default policies, priority invariants, and WS events", () => {
    expect(AccountKindSchema.options).toEqual(["default_cli", "isolated"]);
    expect(AccountStatusSchema.options).toEqual([
      "ready",
      "cooldown",
      "reauth_required",
      "authenticating",
    ]);

    const defaultPolicy = ProviderAccountPolicySchema.parse({});
    expect(defaultPolicy.autoFallbackEnabled).toBe(true);
    expect(defaultPolicy.waitOnAllExhaustedEnabled).toBe(true);

    const emptyState = AccountsStateSchema.parse({});
    const legacy = AccountsStateSchema.parse({ providers: { gemini: emptyState.providers.gemini } });
    expect(legacy.providers.antigravity.accounts).toEqual([]);
    expect(legacy.providers.antigravity.policy.autoFallbackEnabled).toBe(true);
    expect(StartAccountOnboardingRequestSchema.parse({ provider: "antigravity", mode: "manual_code" }).provider).toBe("antigravity");
    expect(() => StartAccountOnboardingRequestSchema.parse({ provider: "antigravity", mode: "device_auth" })).toThrow();
    expect(emptyState.version).toBe(0);
    expect(emptyState.providers.claude.policy.autoFallbackEnabled).toBe(true);
    expect(emptyState.providers.claude.policy.waitOnAllExhaustedEnabled).toBe(true);
    expect(emptyState.providers.codex.accounts).toEqual([]);
    expect(emptyState.providers.gemini.policy.autoFallbackEnabled).toBe(true);

    const acc1 = ProviderAccountSchema.parse({
      id: "default-claude",
      provider: "claude",
      label: "Default Claude",
      kind: "default_cli",
      createdAt: "2026-12-22T10:00:00.000Z",
      updatedAt: "2026-12-22T10:00:00.000Z",
    });
    expect(acc1.enabled).toBe(true);
    expect(acc1.status).toBe("ready");
    expect(acc1.cooldownUntil).toBeNull();
    expect(acc1.lastError).toBeNull();
    expect(acc1.accountHint).toBeNull();

    const acc2 = ProviderAccountSchema.parse({
      id: "work-2",
      provider: "claude",
      label: "Work Max",
      kind: "isolated",
      enabled: false,
      status: "cooldown",
      cooldownUntil: "2026-12-22T12:00:00.000Z",
      lastError: "5-hour usage cap reached",
      accountHint: "work@example.com",
      createdAt: "2026-12-22T10:05:00.000Z",
      updatedAt: "2026-12-22T11:00:00.000Z",
    });

    const pool = ProviderAccountsPoolSchema.parse({
      provider: "claude",
      accounts: [acc1, acc2],
    });
    expect(pool.accounts.map((a) => a.id)).toEqual(["default-claude", "work-2"]);
    expect(pool.policy.autoFallbackEnabled).toBe(true);

    // Rejects path traversal in account id
    expect(() =>
      ProviderAccountSchema.parse({
        ...acc1,
        id: "../escape",
      }),
    ).toThrow();

    // Rejects duplicate account IDs within a provider pool
    expect(() =>
      ProviderAccountsPoolSchema.parse({
        provider: "claude",
        accounts: [acc1, { ...acc1 }],
      }),
    ).toThrow();

    // Rejects mismatched provider inside pool
    expect(() =>
      ProviderAccountsPoolSchema.parse({
        provider: "claude",
        accounts: [{ ...acc2, provider: "codex" }],
      }),
    ).toThrow();

    // Rejects duplicate account IDs in reorder request
    expect(() =>
      ReorderProviderAccountsRequestSchema.parse({
        accountIds: ["a1", "a1"],
      }),
    ).toThrow();

    expect(
      UpdateProviderAccountPatchSchema.parse({ label: "Personal", enabled: false }),
    ).toEqual({ label: "Personal", enabled: false });
    expect(
      UpdateProviderAccountPolicyPatchSchema.parse({ autoFallbackEnabled: false }),
    ).toEqual({ autoFallbackEnabled: false });

    const startReq = StartAccountOnboardingRequestSchema.parse({
      provider: "codex",
      label: "Codex #2",
      mode: "device_auth",
    });
    expect(startReq.mode).toBe("device_auth");
    // Unsupported provider + login mode combinations are rejected
    expect(() =>
      StartAccountOnboardingRequestSchema.parse({ provider: "claude", mode: "device_auth" }),
    ).toThrow();
    expect(() =>
      StartAccountOnboardingRequestSchema.parse({ provider: "gemini", mode: "device_auth" }),
    ).toThrow();
    expect(() =>
      StartAccountOnboardingRequestSchema.parse({ provider: "codex", mode: "manual_code" }),
    ).toThrow();
    expect(SubmitAccountOnboardingInputRequestSchema.parse({ input: "code-123" }).input).toBe(
      "code-123",
    );

    const session = AccountOnboardingSessionSchema.parse({
      sessionId: "auth-1",
      accountId: "codex-2",
      provider: "codex",
      label: "Codex #2",
      mode: "device_auth",
      status: "awaiting_user",
      authUrl: "https://auth.openai.com/device",
      deviceCode: "ABCD-EFGH",
      startedAt: "2026-12-22T10:00:00.000Z",
      expiresAt: "2026-12-22T10:05:00.000Z",
      updatedAt: "2026-12-22T10:00:01.000Z",
    });
    expect(session.isReauth).toBe(false);
    expect(session.awaitingCodeInput).toBe(false);

    const updatedEvent = AccountsUpdatedWsEventSchema.parse({
      type: "accounts_updated",
      accounts: emptyState,
    });
    expect(updatedEvent.type).toBe("accounts_updated");

    const authEvent = AccountAuthUpdatedWsEventSchema.parse({
      type: "account_auth_updated",
      session,
    });
    expect(authEvent.type).toBe("account_auth_updated");
  });

  it("validates failover, continuity, and quota-wait session and WebSocket event schemas", () => {
    expect(ChatSessionStatusSchema.options).toContain("waiting_for_quota");
    expect(AccountSwitchReasonSchema.options).toEqual(["quota_exhausted", "auth_expired"]);
    expect(ContinuityModeSchema.options).toEqual(["native_resume", "context_handoff"]);
    expect(QuotaWaitCancelReasonSchema.options).toEqual([
      "user_cancel",
      "new_message",
      "daemon_restart",
    ]);

    const quotaWait = ChatQuotaWaitStateSchema.parse({
      waitToken: "wait-123",
      turnId: "turn-1",
      provider: "claude",
      targetAccountId: "default-claude",
      targetAccountLabel: "Claude Default",
      resumeAt: "2026-12-23T03:00:00.000Z",
      startedAt: "2026-12-23T02:00:00.000Z",
    });
    expect(quotaWait.targetAccountId).toBe("default-claude");

    const switchNotice = AccountSwitchedNoticeSchema.parse({
      id: "sw-1",
      turnId: "turn-1",
      provider: "claude",
      fromAccountId: "default-claude",
      fromAccountLabel: "Claude Default",
      toAccountId: "claude-2",
      toAccountLabel: "Claude #2",
      reason: "quota_exhausted",
      continuityMode: "native_resume",
      timestamp: "2026-12-23T02:01:00.000Z",
    });
    expect(switchNotice.continuityMode).toBe("native_resume");

    const sessionState = ChatSessionStateSchema.parse({
      sessionId: "chat-1",
      workspaceId: "ws-1",
      provider: "claude",
      title: "Failover test",
      cwd: "/tmp/repo",
      status: "waiting_for_quota",
      activeAccountId: "claude-2",
      nativeAccountId: "claude-2",
      quotaWait,
      accountSwitches: [switchNotice],
      updatedAt: "2026-12-23T02:01:00.000Z",
    });
    expect(sessionState.status).toBe("waiting_for_quota");
    expect(sessionState.activeAccountId).toBe("claude-2");
    expect(sessionState.nativeAccountId).toBe("claude-2");
    expect(sessionState.quotaWait?.waitToken).toBe("wait-123");
    expect(sessionState.accountSwitches).toHaveLength(1);

    const switchedEv = AccountSwitchedWsEventSchema.parse({
      type: "account_switched",
      sessionId: "chat-1",
      turnId: "turn-1",
      provider: "claude",
      fromAccountId: "default-claude",
      fromAccountLabel: "Claude Default",
      toAccountId: "claude-2",
      toAccountLabel: "Claude #2",
      reason: "quota_exhausted",
      continuityMode: "context_handoff",
      timestamp: "2026-12-23T02:01:00.000Z",
      revision: 4,
    });
    expect(switchedEv.type).toBe("account_switched");

    const waitStartedEv = QuotaWaitStartedWsEventSchema.parse({
      type: "quota_wait_started",
      sessionId: "chat-1",
      turnId: "turn-1",
      provider: "claude",
      targetAccountId: "default-claude",
      targetAccountLabel: "Claude Default",
      resumeAt: "2026-12-23T03:00:00.000Z",
      waitToken: "wait-123",
      revision: 5,
    });
    expect(waitStartedEv.type).toBe("quota_wait_started");

    const waitCancelledEv = QuotaWaitCancelledWsEventSchema.parse({
      type: "quota_wait_cancelled",
      sessionId: "chat-1",
      turnId: "turn-1",
      waitToken: "wait-123",
      reason: "new_message",
      revision: 6,
    });
    expect(waitCancelledEv.reason).toBe("new_message");

    const waitResumedEv = QuotaWaitResumedWsEventSchema.parse({
      type: "quota_wait_resumed",
      sessionId: "chat-1",
      turnId: "turn-1",
      waitToken: "wait-123",
      accountId: "default-claude",
      accountLabel: "Claude Default",
      revision: 7,
    });
    expect(waitResumedEv.accountId).toBe("default-claude");
  });
});

describe("access modes and chat settings", () => {
  it("offers full access for Codex only", () => {
    expect(accessModesFor("codex")).toContain("full");
    for (const provider of ["claude", "gemini", "antigravity"] as const) {
      expect(accessModesFor(provider)).not.toContain("full");
    }
  });

  it("offers the modes of each CLI from least to most permissive and starts in one of them", () => {
    expect(offeredModes("claude")).toEqual(["plan", "ask", "edits", "review", "auto"]);
    expect(offeredModes("codex")).toEqual(["plan", "edits", "review", "full"]);
    expect(offeredModes("antigravity")).toEqual(["plan", "ask", "edits", "review", "auto"]);
    expect(offeredModes("gemini")).toEqual(["plan", "ask", "edits", "auto"]);
    for (const provider of CHAT_PROVIDER_IDS) {
      const offered = offeredModes(provider);
      expect(accessModesFor(provider)).toEqual(expect.arrayContaining(offered));
      expect(offered).toContain(defaultMode(provider));
      expect(offered).toContain(defaultScheduleMode(provider));
      for (let i = 1; i < offered.length; i += 1) {
        expect(ACCESS_RANK[offered[i - 1]!]).toBeLessThan(ACCESS_RANK[offered[i]!]);
      }
    }
    // A new chat must never start in a mode that asks for nothing.
    expect(CHAT_PROVIDER_IDS.map(defaultMode)).toEqual(
      CHAT_PROVIDER_IDS.map((id) => (id === "claude" ? "review" : id === "codex" ? "edits" : "ask")),
    );
  });

  it("never falls back to a mode that lets an agent do more", () => {
    for (const provider of CHAT_PROVIDER_IDS) {
      for (const mode of PermissionModeSchema.options) {
        const used = supportedMode(provider, mode);
        expect(accessModesFor(provider)).toContain(used);
        expect(ACCESS_RANK[used]).toBeLessThanOrEqual(ACCESS_RANK[mode]);
        if (accessModesFor(provider).includes(mode)) expect(used).toBe(mode);
      }
    }
    expect(supportedMode("gemini", "review")).toBe("edits");
  });

  it("reads chats and requests saved before modes and providers could change", () => {
    const old = { sessionId: "c", workspaceId: "w", provider: "claude", title: "t", cwd: "/r", updatedAt: "2026-01-01T00:00:00.000Z" };
    expect(ChatSessionStateSchema.parse(old).mode).toBe("auto");
    expect(CreateChatSessionRequestSchema.parse({ workspaceId: "w", provider: "codex" }).mode).toBeUndefined();
    expect(SendTurnRequestSchema.parse({ prompt: "a", provider: "codex" }).provider).toBe("codex");
    expect(SendTurnRequestSchema.safeParse({ prompt: "a", provider: "no/pe" }).success).toBe(false);
  });

  it("accepts a cleared effort and rejects an empty settings change", () => {
    expect(SendTurnRequestSchema.parse({ prompt: "a", mode: "full", reasoningEffort: null })).toMatchObject({
      mode: "full",
      reasoningEffort: null,
    });
    expect(UpdateChatSettingsRequestSchema.parse({ model: null })).toEqual({ model: null });
    expect(UpdateChatSettingsRequestSchema.safeParse({}).success).toBe(false);
    expect(
      CreateChatSessionRequestSchema.parse({ workspaceId: "w", provider: "codex", reasoningEffort: "high" })
        .reasoningEffort,
    ).toBe("high");
  });
});

describe("notification settings", () => {
  it("leaves finish notifications off and failure and permission ones on", () => {
    expect(DaemonConfigSchema.parse({}).notifications).toEqual({
      enabled: true,
      finished: false,
      failed: true,
      permission: true,
      agentMessages: true,
      pluginMessages: true,
    });
  });

  it("changes only the switches a patch names", () => {
    const patch = DaemonConfigPatchSchema.parse({ notifications: { finished: true } });
    expect(patch.notifications).toEqual({ finished: true });
    const agent = DaemonConfigPatchSchema.parse({ notifications: { agentMessages: false } });
    expect(agent.notifications).toEqual({ agentMessages: false });
  });
});

describe("client presence", () => {
  const schema = WsClientMessageSchema;

  it("accepts the chat on screen, or none", () => {
    expect(schema.safeParse({ type: "client_presence", chatId: "chat-1" }).success).toBe(true);
    expect(schema.safeParse({ type: "client_presence", chatId: null }).success).toBe(true);
    expect(schema.safeParse({ type: "client_presence" }).success).toBe(false);
  });
});

describe("applying a plugin update", () => {
  it("says that the whole commit is needed", () => {
    const parsed = ApplyPluginUpdateRequestSchema.safeParse({ commit: "abc1234" });
    expect(parsed.error?.issues[0]?.message).toBe("Give the whole commit id that the update check showed");
  });
});

it("allows only an explicit boolean to opt into Trash", () => {
  expect(DeleteChatRequestSchema.parse({})).toEqual({ trash: false });
  expect(DeleteChatRequestSchema.parse({ trash: true })).toEqual({ trash: true });
  for (const value of [{ trash: "true" }, { trash: 1 }, { path: "/project" }]) {
    expect(DeleteChatRequestSchema.safeParse(value).success).toBe(false);
  }
});

it("round trips a runtime provider without granting managed account access", async () => {
  const { ChatSessionProviderSchema, ProviderIdSchema } = await import("./index.js");
  expect(ChatSessionProviderSchema.parse("test-5")).toBe("test-5");
  expect(ProviderIdSchema.safeParse("test-5").success).toBe(false);
  for (const id of ["", "../bad", "Upper", "constructor", "__proto__", "a".repeat(65)]) {
    expect(ChatSessionProviderSchema.safeParse(id).success).toBe(false);
  }
  expect(accessModesFor("test-5")).toEqual(["ask"]);
  expect(offeredModes("test-5")).toEqual(["ask"]);
  expect(supportedMode("test-5", "full")).toBe("ask");
});

it("exposes supported modes and auth_required error code for GitHub Copilot without managed accounts", async () => {
  const { ProviderErrorCodeSchema, ProviderIdSchema, modeText } = await import("./index.js");
  expect(ProviderIdSchema.safeParse("copilot").success).toBe(false);
  expect(ProviderErrorCodeSchema.parse("auth_required")).toBe("auth_required");
  expect(accessModesFor("copilot")).toEqual(["auto", "ask", "plan"]);
  expect(offeredModes("copilot")).toEqual(["plan", "ask", "auto"]);
  expect(defaultMode("copilot")).toBe("ask");
  expect(supportedMode("copilot", "full")).toBe("auto");
  expect(supportedMode("copilot", "edits")).toBe("ask");
  expect(modeText("copilot", "ask").label).toBe("Agent");
  expect(modeText("copilot", "plan").label).toBe("Plan");
  expect(modeText("copilot", "auto").label).toBe("Allow all");
});

it("offers fx's own access modes and starts in its default", () => {
  expect(accessModesFor("fx")).toEqual(["auto", "review", "ask"]);
  expect(offeredModes("fx")).toEqual(["ask", "review", "auto"]);
  expect(defaultMode("fx")).toBe("review");
  expect(supportedMode("fx", "edits")).toBe("ask");
  expect(offeredModes("fx").map((mode) => modeText("fx", mode).label)).toEqual(["Ask", "Auto", "Full access"]);
});

it("offers OpenCode the modes its permission rules can express, starting in Ask", async () => {
  const { isUnrestricted, modeText } = await import("./index.js");
  expect(accessModesFor("opencode")).toEqual(["auto", "ask", "plan"]);
  expect(offeredModes("opencode")).toEqual(["plan", "ask", "auto"]);
  expect(defaultMode("opencode")).toBe("ask");
  expect(supportedMode("opencode", "edits")).toBe("ask");
  expect(isUnrestricted("opencode", "auto")).toBe(true);
  expect(["plan", "ask", "auto"].map((mode) => modeText("opencode", mode as "plan").label)).toEqual([
    "Plan", "Ask first", "Allow all",
  ]);
});
