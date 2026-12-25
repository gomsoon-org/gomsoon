import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ProviderScanError,
  SessionAlreadyImportedError,
  SessionImportService,
  SessionNotFoundError,
  WorkspaceMismatchError,
} from "./session-importer.js";

describe("SessionImportService", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function seedAllProviders() {
    const root = await makeTempDir("gomsoon-svc-");
    const homeDir = join(root, "gomsoon-home");
    const claudeDir = join(root, "claude");
    const codexDir = join(root, "codex");
    const geminiDir = join(root, "gemini");
    const projectA = join(root, "repo-alpha");
    const projectB = join(root, "repo-beta");
    await mkdir(projectA, { recursive: true });
    await mkdir(projectB, { recursive: true });

    // Claude session in projectA
    const claudeProj = join(claudeDir, "projects", "-repo-alpha");
    await mkdir(claudeProj, { recursive: true });
    await writeFile(
      join(claudeProj, "c1.jsonl"),
      [
        JSON.stringify({
          type: "user",
          sessionId: "c1",
          cwd: projectA,
          timestamp: "2026-12-22T03:00:00.000Z",
          message: { role: "user", content: "Claude prompt in alpha" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "c1",
          cwd: projectA,
          timestamp: "2026-12-22T03:01:00.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "Claude reply" }] },
        }),
      ].join("\n"),
      "utf8",
    );

    // Codex active session in projectA (same cwd -> should reuse workspace!) + archived session
    const codexDay = join(codexDir, "sessions", "2026", "12", "22");
    await mkdir(codexDay, { recursive: true });
    await writeFile(
      join(codexDay, "rollout-2026-12-22T04-00-00-x1.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-12-22T04:00:00.000Z",
          type: "session_meta",
          payload: { id: "x1", cwd: `${projectA}/` },
        }),
        JSON.stringify({
          timestamp: "2026-12-22T04:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Codex prompt in alpha" }],
          },
        }),
      ].join("\n"),
      "utf8",
    );

    // Antigravity active session in projectB
    const agCache = join(geminiDir, "antigravity-cli", "cache");
    const agLogs = join(geminiDir, "antigravity-cli", "brain", "a1", ".system_generated", "logs");
    await mkdir(agCache, { recursive: true });
    await mkdir(agLogs, { recursive: true });
    await writeFile(
      join(agCache, "conversation_metadata.json"),
      JSON.stringify({
        conversations: {
          a1: {
            summary: {
              ID: "a1",
              Title: "Antigravity beta task",
              Preview: "Inspect beta",
              NumSteps: 2,
              UpdatedAt: "2026-12-22T05:00:00.000Z",
              WorkspaceURIs: [`file://${projectB}`],
              Archived: false,
              Internal: false,
            },
          },
        },
      }),
      "utf8",
    );
    await writeFile(
      join(agLogs, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-22T05:00:00Z",
        content: "<USER_REQUEST>\nInspect beta\n</USER_REQUEST>",
      })}\n`,
      "utf8",
    );

    return { root, homeDir, claudeDir, codexDir, geminiDir, projectA, projectB };
  }

  it("bulk-imports all active sessions idempotently, reuses cwd workspaces, persists transcripts, and serializes concurrent calls", async () => {
    const env = await seedAllProviders();
    const service = await SessionImportService.create({
      homeDir: env.homeDir,
      scannerRoots: {
        claudeDir: env.claudeDir,
        codexDir: env.codexDir,
        geminiDir: env.geminiDir,
      },
    });

    const before = await service.listNativeSessions();
    expect(before.sessions).toHaveLength(3);
    expect(before.countsByProvider).toEqual({ claude: 1, codex: 1, antigravity: 1 });
    expect(before.filteredAlreadyImportedCount).toBe(0);

    // Fire two concurrent bulk imports — queue must serialize so zero duplicates are created
    const [first, second] = await Promise.all([
      service.importAllActiveSessions(),
      service.importAllActiveSessions(),
    ]);
    expect(first.importedCount + second.importedCount).toBe(3);
    expect(service.listImportedSessions()).toHaveLength(3);
    // projectA shared by Claude + Codex, projectB for Antigravity => exactly 2 workspaces
    expect(service.listWorkspaces()).toHaveLength(2);

    // 3rd call is a clean idempotent no-op
    const third = await service.importAllActiveSessions();
    expect(third.importedCount).toBe(0);
    expect(third.skippedAlreadyImportedCount).toBe(3);

    // Persisted files have 0600 permissions and reload cleanly in a fresh instance
    const storedStat = await stat(join(env.homeDir, "imported-sessions.json"));
    expect(storedStat.mode & 0o777).toBe(0o600);

    const reloaded = await SessionImportService.create({
      homeDir: env.homeDir,
      scannerRoots: {
        claudeDir: env.claudeDir,
        codexDir: env.codexDir,
        geminiDir: env.geminiDir,
      },
    });
    expect(reloaded.listImportedSessions()).toHaveLength(3);
    expect(reloaded.listWorkspaces()).toHaveLength(2);

    const claudeRecord = reloaded.listImportedSessions().find((s) => s.provider === "claude")!;
    const transcript = await reloaded.getTranscript(claudeRecord.id);
    expect(transcript?.messages).toHaveLength(2);
    expect(transcript?.messages[0]?.text).toBe("Claude prompt in alpha");
  });

  it("does not import into a folder that is being removed", async () => {
    const env = await seedAllProviders();
    const service = await SessionImportService.create({
      homeDir: env.homeDir,
      scannerRoots: {
        claudeDir: env.claudeDir,
        codexDir: env.codexDir,
        geminiDir: env.geminiDir,
      },
      isRemoving: (folder) => folder.endsWith("repo-alpha"),
    });

    const bulk = await service.importAllActiveSessions();
    expect(bulk.importedCount).toBe(1);
    expect(bulk.failedSessions.map((s) => s.provider).sort()).toEqual(["claude", "codex"]);
    expect(service.listWorkspaces().map((w) => w.name)).toEqual(["repo-beta"]);
    await expect(
      service.importSingleSession({ provider: "claude", nativeId: "c1" }),
    ).rejects.toBeInstanceOf(WorkspaceMismatchError);
  });

  it("rejects active duplicates on single import, skips archived sessions in bulk import, restores on explicit single import, and blocks path traversal", async () => {
    const env = await seedAllProviders();
    const service = await SessionImportService.create({
      homeDir: env.homeDir,
      scannerRoots: {
        claudeDir: env.claudeDir,
        codexDir: env.codexDir,
        geminiDir: env.geminiDir,
      },
    });

    const imported = await service.importSingleSession({
      provider: "claude",
      nativeId: "c1",
    });
    expect(imported.session.provider).toBe("claude");

    await expect(
      service.importSingleSession({ provider: "claude", nativeId: "c1" }),
    ).rejects.toBeInstanceOf(SessionAlreadyImportedError);

    // Archive inside Gomsoon
    const archived = await service.archiveSession(imported.session.id);
    expect(archived?.archivedAt).toBeTruthy();

    // Archived session is also excluded from default native counts so dialog agrees with bulk import
    const afterArchiveList = await service.listNativeSessions();
    expect(afterArchiveList.countsByProvider.claude).toBe(0);

    // Bulk import skips Gomsoon-archived session by default
    const bulk = await service.importAllActiveSessions();
    expect(bulk.importedCount).toBe(2); // codex + antigravity only
    expect(bulk.skippedAlreadyImportedCount).toBe(1);

    // Single import explicitly restores archived session
    const restored = await service.importSingleSession({
      provider: "claude",
      nativeId: "c1",
    });
    expect(restored.session.id).toBe(imported.session.id);
    expect(restored.session.archivedAt).toBeNull();

    // Rejection paths
    await expect(
      service.importSingleSession({ provider: "claude", nativeId: "does-not-exist" }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
    await expect(service.getTranscript("../../config")).resolves.toBeNull();
    await expect(service.getTranscript("../imported-sessions.json")).resolves.toBeNull();

    // Symlink escape inside transcriptsDir must be blocked
    const outsideSecret = join(env.root, "secret.json");
    await writeFile(
      outsideSecret,
      JSON.stringify({
        sessionId: imported.session.id,
        provider: "claude",
        nativeId: "c1",
        messages: [],
        extractedAt: "2026-12-22T00:00:00.000Z",
      }),
      "utf8",
    );
    const transcriptFile = join(env.homeDir, "transcripts", `${imported.session.id}.json`);
    await rm(transcriptFile, { force: true });
    await symlink(outsideSecret, transcriptFile);
    await expect(service.getTranscript(imported.session.id)).resolves.toBeNull();

    // Unreadable provider root on single import must raise ProviderScanError, not 404
    if (process.getuid?.() !== 0) {
      const deniedClaude = await makeTempDir("gomsoon-denied-claude-");
      const projects = join(deniedClaude, "projects");
      await mkdir(projects, { recursive: true });
      await chmod(projects, 0o000);
      try {
        const svc2 = await SessionImportService.create({
          homeDir: join(env.root, "home-denied"),
          scannerRoots: { claudeDir: deniedClaude, codexDir: env.codexDir, geminiDir: env.geminiDir },
        });
        await expect(
          svc2.importSingleSession({ provider: "claude", nativeId: "any" }),
        ).rejects.toBeInstanceOf(ProviderScanError);
      } finally {
        await chmod(projects, 0o700);
      }
    }
  });

  it("does not create or count orphaned workspaces when transcript extraction fails during bulk import", async () => {
    const root = await makeTempDir("gomsoon-orphan-");
    const homeDir = join(root, "home");
    const geminiDir = join(root, "gemini");
    const repo = join(root, "repo-fail");
    const agCache = join(geminiDir, "antigravity-cli", "cache");
    const agLogsDir = join(geminiDir, "antigravity-cli", "brain", "ag-fail", ".system_generated", "logs");
    await mkdir(agCache, { recursive: true });
    await mkdir(agLogsDir, { recursive: true });
    await mkdir(repo, { recursive: true });

    await writeFile(
      join(agCache, "conversation_metadata.json"),
      JSON.stringify({
        conversations: {
          "ag-fail": {
            summary: {
              ID: "ag-fail",
              Title: "Failing transcript",
              Preview: "Test",
              NumSteps: 1,
              UpdatedAt: "2026-12-22T05:00:00.000Z",
              WorkspaceURIs: [`file://${repo}`],
              Archived: false,
              Internal: false,
            },
          },
        },
      }),
      "utf8",
    );
    // Make transcript.jsonl a directory so reading it as a file fails with EISDIR
    await mkdir(join(agLogsDir, "transcript.jsonl"), { recursive: true });

    const service = await SessionImportService.create({
      homeDir,
      scannerRoots: {
        claudeDir: join(root, "no-claude"),
        codexDir: join(root, "no-codex"),
        geminiDir,
      },
    });

    const result = await service.importAllActiveSessions();
    expect(result.importedCount).toBe(0);
    expect(result.failedSessions).toHaveLength(1);
    expect(result.workspacesCreated).toBe(0);
    expect(service.listWorkspaces()).toHaveLength(0);
  });

  it("cleans previously stored Antigravity wrapper blocks on transcript load without mutating disk or non-Antigravity chats", async () => {
    const env = await seedAllProviders();
    const service = await SessionImportService.create({
      homeDir: env.homeDir,
      scannerRoots: {
        claudeDir: env.claudeDir,
        codexDir: env.codexDir,
        geminiDir: env.geminiDir,
      },
    });
    await service.importAllActiveSessions();

    const agRecord = service.listImportedSessions().find((s) => s.provider === "antigravity")!;
    const claudeRecord = service.listImportedSessions().find((s) => s.provider === "claude")!;
    const wrappedPrompt = [
      "<USER_REQUEST>",
      "Reply with the single word: ok",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-25T12:00:00+11:00.",
      "</ADDITIONAL_METADATA>",
      "<USER_SETTINGS_CHANGE>",
      "Model changed.",
      "</USER_SETTINGS_CHANGE>",
    ].join("\n");
    const plainWithTags = "Check <USER_REQUEST> and <ADDITIONAL_METADATA> tags";

    // Simulate legacy transcripts stored before the fix
    const agTranscriptPath = join(env.homeDir, "transcripts", `${agRecord.id}.json`);
    const legacyAgTranscript = JSON.stringify({
      sessionId: agRecord.id,
      provider: "antigravity",
      nativeId: agRecord.nativeId,
      extractedAt: "2026-12-22T05:00:00.000Z",
      truncated: false,
      totalMessages: 3,
      messages: [
        { id: "m1", role: "user", text: wrappedPrompt, toolCalls: [] },
        { id: "m2", role: "assistant", text: wrappedPrompt, toolCalls: [] },
        { id: "m3", role: "user", text: plainWithTags, toolCalls: [] },
      ],
    });
    await writeFile(agTranscriptPath, legacyAgTranscript, "utf8");

    const claudeTranscriptPath = join(env.homeDir, "transcripts", `${claudeRecord.id}.json`);
    await writeFile(
      claudeTranscriptPath,
      JSON.stringify({
        sessionId: claudeRecord.id,
        provider: "claude",
        nativeId: claudeRecord.nativeId,
        extractedAt: "2026-12-22T05:00:00.000Z",
        truncated: false,
        totalMessages: 1,
        messages: [{ id: "c1", role: "user", text: wrappedPrompt, toolCalls: [] }],
      }),
      "utf8",
    );

    const agLoaded = await service.getTranscript(agRecord.id);
    expect(agLoaded?.messages.map((m) => m.text)).toEqual([
      "Reply with the single word: ok",
      wrappedPrompt,
      plainWithTags,
    ]);

    // Stored file on disk is left untouched
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(agTranscriptPath, "utf8")).toBe(legacyAgTranscript);

    // Non-Antigravity transcript is untouched
    const claudeLoaded = await service.getTranscript(claudeRecord.id);
    expect(claudeLoaded?.messages[0]?.text).toBe(wrappedPrompt);
  });
});
