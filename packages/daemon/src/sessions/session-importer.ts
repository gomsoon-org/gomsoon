import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ImportedSessionRecordSchema,
  NATIVE_SESSION_PROVIDERS,
  SessionTranscriptSchema,
  WorkspaceRecordSchema,
  type ImportAllActiveSessionsRequest,
  type ImportAllActiveSessionsResponse,
  type ImportFailedSession,
  type ImportSessionRequest,
  type ImportedSessionRecord,
  type NativeSessionCountsByProvider,
  type NativeSessionProvider,
  type NativeSessionProviderError,
  type NativeSessionsListResponse,
  type SandboxMode,
  type SessionTranscript,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import { parseJsonFile } from "../json-file.js";
import {
  extractAntigravityTranscript,
  scanAntigravitySessions,
  stripUserRequestWrapper,
} from "./antigravity-scanner.js";
import { extractClaudeTranscript, scanClaudeSessions } from "./claude-scanner.js";
import { extractCodexTranscript, scanCodexSessions } from "./codex-scanner.js";
import {
  canonicalizePath,
  isPathInsideDir,
  isRealPathInsideDir,
  resolveWorkspaceName,
} from "./path-utils.js";
import { describeGit } from "../worktrees/describe.js";
import {
  DEFAULT_SCAN_CONCURRENCY,
  isMissingFileError,
  mapWithConcurrency,
  type DiscoveredNativeSession,
  type ScannerRoots,
} from "./types.js";

function parseArrayWith<T>(raw: unknown, parseItem: (item: unknown) => T): T[] {
  if (!Array.isArray(raw)) {
    throw new Error("Expected JSON array");
  }
  return raw.map((item) => parseItem(item));
}

export class SessionAlreadyImportedError extends Error {
  constructor(provider: NativeSessionProvider, nativeId: string) {
    super(`Session is already imported: ${provider}:${nativeId}`);
    this.name = "SessionAlreadyImportedError";
  }
}

export class SessionNotFoundError extends Error {
  constructor(provider: NativeSessionProvider, nativeId: string) {
    super(`Native session not found: ${provider}:${nativeId}`);
    this.name = "SessionNotFoundError";
  }
}

export class WorkspaceMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceMismatchError";
  }
}

export class ProviderScanError extends Error {
  constructor(
    readonly provider: NativeSessionProvider,
    message: string,
  ) {
    super(`Failed to scan ${provider} sessions: ${message}`);
    this.name = "ProviderScanError";
  }
}

export interface SessionImportServiceOptions {
  homeDir: string;
  scannerRoots?: ScannerRoots;
  /** Whether a folder is being removed, so that it cannot be opened meanwhile. */
  isRemoving?: (folder: string) => boolean;
  /** Whether a folder is shared, so that no personal chat is brought into it. */
  isShared?: (folder: string) => boolean;
  /** Told of each folder opened as a workspace, before whoever opened it is answered. */
  onWorkspaceOpened?: (workspace: WorkspaceRecord) => Promise<unknown>;
  onStateChanged?: (snapshot: {
    workspaces: WorkspaceRecord[];
    importedSessions: ImportedSessionRecord[];
  }) => void;
}

export interface ListNativeSessionsOptions {
  providers?: NativeSessionProvider[];
  cwd?: string;
  query?: string;
  limit?: number;
}

export interface SingleImportResult {
  session: ImportedSessionRecord;
  workspace: WorkspaceRecord;
  createdWorkspace: boolean;
  restored: boolean;
}

async function writeJsonAtomic0600(filePath: string, data: unknown): Promise<void> {
  let targetMode = 0o600;
  try {
    const existing = await stat(filePath);
    targetMode = existing.mode & 0o777;
  } catch {
    // New file defaults to 0o600.
  }
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: "utf8",
      mode: targetMode,
    });
    await chmod(tempPath, targetMode);
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function readJsonOrFallback<T>(
  filePath: string,
  parse: (raw: unknown) => T,
  fallback: T,
): Promise<T> {
  try {
    const raw = await readFile(filePath, "utf8");
    return parse(parseJsonFile(raw, filePath));
  } catch (error) {
    if (isMissingFileError(error)) return fallback;
    throw error;
  }
}

function sessionKey(provider: NativeSessionProvider, nativeId: string): string {
  return `${provider}\0${nativeId}`;
}

export class SessionImportService {
  private readonly homeDir: string;
  private readonly workspacesPath: string;
  private readonly importedSessionsPath: string;
  private readonly transcriptsDir: string;
  private readonly scannerRoots: ScannerRoots;
  private readonly onStateChanged?: SessionImportServiceOptions["onStateChanged"];
  private readonly isRemoving?: SessionImportServiceOptions["isRemoving"];
  private readonly isShared?: SessionImportServiceOptions["isShared"];
  private readonly onWorkspaceOpened?: SessionImportServiceOptions["onWorkspaceOpened"];

  private workspaces: WorkspaceRecord[];
  private importedSessions: ImportedSessionRecord[];
  private readonly hidden = new Set<string>();
  private changing = 0;
  private mutationQueue: Promise<void> = Promise.resolve();

  private constructor(
    options: SessionImportServiceOptions,
    workspaces: WorkspaceRecord[],
    importedSessions: ImportedSessionRecord[],
  ) {
    this.homeDir = options.homeDir;
    this.workspacesPath = join(options.homeDir, "workspaces.json");
    this.importedSessionsPath = join(options.homeDir, "imported-sessions.json");
    this.transcriptsDir = join(options.homeDir, "transcripts");
    this.scannerRoots = options.scannerRoots ?? {};
    this.onStateChanged = options.onStateChanged;
    this.isRemoving = options.isRemoving;
    this.isShared = options.isShared;
    this.onWorkspaceOpened = options.onWorkspaceOpened;
    this.workspaces = workspaces;
    this.importedSessions = importedSessions;
  }

  static async create(options: SessionImportServiceOptions): Promise<SessionImportService> {
    await mkdir(options.homeDir, { recursive: true });
    const transcriptsDir = join(options.homeDir, "transcripts");
    await mkdir(transcriptsDir, { recursive: true });

    const workspaces = await readJsonOrFallback(
      join(options.homeDir, "workspaces.json"),
      (raw) => parseArrayWith(raw, (item) => WorkspaceRecordSchema.parse(item)),
      [],
    );
    const importedSessions = await readJsonOrFallback(
      join(options.homeDir, "imported-sessions.json"),
      (raw) => parseArrayWith(raw, (item) => ImportedSessionRecordSchema.parse(item)),
      [],
    );

    return new SessionImportService(options, workspaces, importedSessions);
  }

  private enqueueMutation<T>(work: () => Promise<T>): Promise<T> {
    this.changing++;
    const next = this.mutationQueue.then(work, work).finally(() => { this.changing--; });
    this.mutationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private notifyChanged(): void {
    this.onStateChanged?.({
      workspaces: this.listWorkspaces(),
      importedSessions: this.listImportedSessions({ includeArchived: true }),
    });
  }

  listWorkspaces(): WorkspaceRecord[] {
    return this.workspaces
      .filter((w) => !w.archivedAt)
      .map((w) => ({ ...w, git: describeGit(w.cwd) }));
  }

  /** Every workspace, archived ones too. */
  allWorkspaces(): WorkspaceRecord[] {
    return this.workspaces.map((w) => ({ ...w }));
  }

  /** Ends once no change that was under way still is. */
  settled(): Promise<void> {
    return this.mutationQueue;
  }

  /** Whether any workspace, archived or not, already stands for this folder. */
  knowsFolder(cwd: string): boolean {
    return this.workspaces.some((w) => w.cwd === cwd);
  }

  /** Records a worktree just made, under the id written into its ownership note. */
  addWorktreeWorkspace(
    input: Pick<WorkspaceRecord, "id" | "name" | "cwd" | "worktree" | "pendingBranch" | "sandboxMode">,
  ): Promise<WorkspaceRecord> {
    return this.enqueueMutation(async () => {
      const nowIso = new Date().toISOString();
      const workspace: WorkspaceRecord = { ...input, createdAt: nowIso, updatedAt: nowIso };
      const next = [...this.workspaces.map((w) => ({ ...w })), workspace];
      await writeJsonAtomic0600(this.workspacesPath, next);
      this.workspaces = next;
      this.notifyChanged();
      return { ...workspace, git: describeGit(workspace.cwd) };
    });
  }

  /** Consume before starting generation, even if the provider fails or the daemon restarts. */
  claimNamingAttempt(workspaceId: string): Promise<WorkspaceRecord | null> {
    return this.enqueueMutation(async () => {
      const record = this.getWorkspace(workspaceId);
      if (!record?.pendingBranch || !record.worktree || record.archivedAt) return null;
      await this.updateWorkspace(workspaceId, { pendingBranch: undefined });
      return record;
    });
  }

  setWorktree(workspaceId: string, worktree: WorkspaceRecord["worktree"]): Promise<WorkspaceRecord | null> {
    return this.enqueueMutation(() => this.updateWorkspace(workspaceId, { worktree }));
  }

  /** Tells listeners again, for when something read from disk has changed. */
  announce(): void {
    this.notifyChanged();
  }

  getWorkspace(workspaceId: string): WorkspaceRecord | null {
    const found = this.workspaces.find((w) => w.id === workspaceId);
    return found ? { ...found } : null;
  }

  async createWorkspace(input: {
    cwd: string;
    name?: string;
  }, forkId?: string): Promise<{ workspace: WorkspaceRecord; created: boolean }> {
    let dirStat;
    try {
      dirStat = await stat(input.cwd);
    } catch {
      throw new WorkspaceMismatchError(`Workspace directory does not exist: ${input.cwd}`);
    }
    if (!dirStat.isDirectory()) {
      throw new WorkspaceMismatchError(`Workspace path is not a directory: ${input.cwd}`);
    }

    const opened = await this.enqueueMutation(async () => {
      const canonicalCwd = await canonicalizePath(input.cwd);
      if (this.isRemoving?.(canonicalCwd)) {
        throw new WorkspaceMismatchError(`This folder is being removed: ${canonicalCwd}`);
      }
      const existing =
        this.workspaces.find((w) => w.cwd === canonicalCwd && !w.archivedAt) ??
        this.workspaces.find((w) => w.cwd === canonicalCwd);
      if (existing) {
        // Opening the folder again brings an archived workspace back.
        const workspace = existing.archivedAt
          ? await this.updateWorkspace(existing.id, { archivedAt: undefined })
          : { ...existing };
        return { workspace: workspace!, created: false };
      }
      const nowIso = new Date().toISOString();
      const workspace: WorkspaceRecord = {
        id: forkId ?? `ws-${randomUUID()}`,
        name: input.name?.trim() || resolveWorkspaceName(canonicalCwd),
        cwd: canonicalCwd,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const nextWorkspaces = [...this.workspaces.map((w) => ({ ...w })), workspace];
      await writeJsonAtomic0600(this.workspacesPath, nextWorkspaces);
      this.workspaces = nextWorkspaces;
      this.notifyChanged();
      return { workspace: { ...workspace }, created: true };
    });
    // Told outside the queue, as whoever listens may look at the list.
    await this.onWorkspaceOpened?.(opened.workspace)?.catch((error: unknown) => {
      console.error("Could not check an opened folder:", error);
    });
    return opened;
  }

  private async updateWorkspace(
    workspaceId: string,
    patch: Partial<Pick<WorkspaceRecord, "name" | "archivedAt" | "archiveGroup" | "worktree" | "pendingBranch" | "restoreBranch" | "releaseAfter" | "sandboxMode">>,
  ): Promise<WorkspaceRecord | null> {
    const idx = this.workspaces.findIndex((w) => w.id === workspaceId);
    if (idx === -1) return null;
    const next = this.workspaces.map((w) => ({ ...w }));
    next[idx] = { ...next[idx]!, ...patch, updatedAt: new Date().toISOString() };
    await writeJsonAtomic0600(this.workspacesPath, next);
    this.workspaces = next;
    this.notifyChanged();
    return { ...next[idx]! };
  }

  renameWorkspace(workspaceId: string, name: string, expectedName?: string): Promise<WorkspaceRecord | null> {
    return this.enqueueMutation(async () => {
      if (expectedName !== undefined) {
        const current = this.getWorkspace(workspaceId);
        if (!current || current.archivedAt || current.name !== expectedName) return null;
      }
      return this.updateWorkspace(workspaceId, { name });
    });
  }

  setWorkspaceSandboxMode(workspaceId: string, sandboxMode: SandboxMode): Promise<WorkspaceRecord | null> {
    return this.enqueueMutation(async () => {
      const current = this.getWorkspace(workspaceId);
      if (!current || current.archivedAt) return null;
      return this.updateWorkspace(workspaceId, {
        sandboxMode: sandboxMode === "off" ? undefined : sandboxMode,
      });
    });
  }

  scheduleRelease(id: string, releaseAfter: WorkspaceRecord["releaseAfter"]) {
    return this.enqueueMutation(() => this.updateWorkspace(id, { releaseAfter }));
  }

  rememberCheckout(id: string, restoreBranch: string | undefined) {
    return this.enqueueMutation(() => this.updateWorkspace(id, { restoreBranch }));
  }

  /** Hides the workspace from the lists. Its folder and chats stay as they are. */
  archiveWorkspace(workspaceId: string, archiveGroup?: WorkspaceRecord["archiveGroup"]): Promise<WorkspaceRecord | null> {
    return this.enqueueMutation(() =>
      this.updateWorkspace(workspaceId, { archivedAt: new Date().toISOString(), archiveGroup, releaseAfter: undefined }),
    );
  }

  reopenWorkspace(id: string) {
    return this.enqueueMutation(() => this.updateWorkspace(id, { archivedAt: undefined, archiveGroup: undefined, restoreBranch: undefined }));
  }

  /** Also covers archived projects and registrations not yet published. */
  protectsFolder(matches: (path: string) => boolean): boolean {
    return this.changing > 0 || this.workspaces.some(w => matches(w.cwd)) ||
      this.importedSessions.some(s => matches(s.cwd));
  }

  // Keep the native key in the import index so automatic discovery still skips it.
  hideImport(id: string): void {
    this.hidden.add(id);
  }

  listImportedSessions(options: { includeArchived?: boolean } = {}): ImportedSessionRecord[] {
    const filtered = options.includeArchived
      ? this.importedSessions
      : this.importedSessions.filter((s) => s.archivedAt === null);
    return filtered
      .filter(s => !this.hidden.has(s.id))
      .map((s) => ({ ...s }))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  private async scanProviders(
    providers: readonly NativeSessionProvider[],
  ): Promise<{
    discovered: DiscoveredNativeSession[];
    providerErrors: NativeSessionProviderError[];
  }> {
    const uniqueProviders = Array.from(new Set(providers));
    const providerErrors: NativeSessionProviderError[] = [];
    const results = await Promise.all(
      uniqueProviders.map(async (provider): Promise<DiscoveredNativeSession[]> => {
        try {
          switch (provider) {
            case "claude":
              return await scanClaudeSessions({ claudeDir: this.scannerRoots.claudeDir });
            case "codex":
              return await scanCodexSessions({ codexDir: this.scannerRoots.codexDir });
            case "antigravity":
              return await scanAntigravitySessions({ geminiDir: this.scannerRoots.geminiDir });
          }
        } catch (error) {
          providerErrors.push({
            provider,
            message: error instanceof Error ? error.message : String(error),
          });
          return [];
        }
      }),
    );

    const discovered = results
      .flat()
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return { discovered, providerErrors };
  }

  async listNativeSessions(
    options: ListNativeSessionsOptions = {},
  ): Promise<NativeSessionsListResponse> {
    const providers = options.providers?.length ? options.providers : NATIVE_SESSION_PROVIDERS;
    const { discovered, providerErrors } = await this.scanProviders(providers);

    // Exclude both active and Gomsoon-archived imported sessions so discovery counts
    // match what importAllActiveSessions will actually import.
    const importedKeys = new Set(
      this.importedSessions.map((s) => sessionKey(s.provider, s.nativeId)),
    );
    const normalizedFilterCwd = options.cwd ? await canonicalizePath(options.cwd) : null;
    const query = options.query?.trim().toLowerCase() || null;

    let filteredAlreadyImportedCount = 0;
    const countsByProvider: NativeSessionCountsByProvider = {
      claude: 0,
      codex: 0,
      antigravity: 0,
    };
    const filtered: DiscoveredNativeSession[] = [];

    for (const item of discovered) {
      if (normalizedFilterCwd) {
        const itemCwd = await canonicalizePath(item.cwd);
        if (itemCwd !== normalizedFilterCwd) continue;
      }
      if (query) {
        const haystack =
          `${item.title} ${item.firstPromptPreview ?? ""} ${item.cwd}`.toLowerCase();
        if (!haystack.includes(query)) continue;
      }
      if (importedKeys.has(sessionKey(item.provider, item.nativeId))) {
        filteredAlreadyImportedCount += 1;
        continue;
      }
      countsByProvider[item.provider] += 1;
      filtered.push(item);
    }

    const sliced =
      typeof options.limit === "number" && options.limit > 0
        ? filtered.slice(0, options.limit)
        : filtered;

    return {
      sessions: sliced.map(
        ({ sourcePath: _sourcePath, transcriptPath: _transcriptPath, ...summary }) => summary,
      ),
      countsByProvider,
      filteredAlreadyImportedCount,
      providerErrors,
    };
  }

  private async extractTranscriptForSession(
    discovered: DiscoveredNativeSession,
    sessionId: string,
  ): Promise<SessionTranscript> {
    switch (discovered.provider) {
      case "claude":
        return extractClaudeTranscript(discovered.sourcePath, {
          sessionId,
          nativeId: discovered.nativeId,
        });
      case "codex":
        return extractCodexTranscript(discovered.sourcePath, {
          sessionId,
          nativeId: discovered.nativeId,
        });
      case "antigravity":
        return extractAntigravityTranscript(discovered, { sessionId });
    }
  }

  private transcriptFilePath(sessionId: string): string | null {
    // Reject anything that could escape transcriptsDir.
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) {
      return null;
    }
    const candidate = join(this.transcriptsDir, `${sessionId}.json`);
    if (!isPathInsideDir(this.transcriptsDir, candidate)) {
      return null;
    }
    return candidate;
  }

  private async persistTranscript(transcript: SessionTranscript): Promise<void> {
    const targetPath = this.transcriptFilePath(transcript.sessionId);
    if (!targetPath) {
      throw new Error(`Invalid transcript session id: ${transcript.sessionId}`);
    }
    await writeJsonAtomic0600(targetPath, transcript);
  }

  async getTranscript(sessionId: string): Promise<SessionTranscript | null> {
    const exists = this.importedSessions.some((s) => s.id === sessionId);
    if (!exists || this.hidden.has(sessionId)) return null;
    const targetPath = this.transcriptFilePath(sessionId);
    if (!targetPath) return null;
    if (!(await isRealPathInsideDir(this.transcriptsDir, targetPath))) {
      return null;
    }
    try {
      const raw = await readFile(targetPath, "utf8");
      const transcript = SessionTranscriptSchema.parse(JSON.parse(raw));
      if (transcript.provider !== "antigravity") {
        return transcript;
      }
      return {
        ...transcript,
        messages: transcript.messages.map((m) =>
          m.role === "user" ? { ...m, text: stripUserRequestWrapper(m.text) } : m,
        ),
      };
    } catch (error) {
      if (isMissingFileError(error)) return null;
      throw error;
    }
  }

  private async resolveOrCreateWorkspaceInMemory(
    cwd: string,
    workspaceList: WorkspaceRecord[],
    options: { workspaceId?: string; newWorkspace?: boolean; nowIso: string },
  ): Promise<{ workspace: WorkspaceRecord; created: boolean }> {
    const assertStays = async (): Promise<void> => {
      const folder = await canonicalizePath(cwd);
      if (this.isRemoving?.(folder)) {
        throw new WorkspaceMismatchError(`This folder is being removed: ${folder}`);
      }
      if (this.isShared?.(folder)) {
        throw new WorkspaceMismatchError("This folder is part of a shared project, so chats cannot be imported into it");
      }
    };
    await assertStays();
    const canonicalCwd = await canonicalizePath(cwd);

    if (options.workspaceId && options.newWorkspace) {
      throw new WorkspaceMismatchError(
        "Import targets either workspaceId or newWorkspace, not both",
      );
    }

    if (options.workspaceId) {
      const found = workspaceList.find((w) => w.id === options.workspaceId);
      if (!found) {
        throw new WorkspaceMismatchError(`Workspace not found: ${options.workspaceId}`);
      }
      const wsCanonical = await canonicalizePath(found.cwd);
      if (wsCanonical !== canonicalCwd) {
        throw new WorkspaceMismatchError(
          `Session cwd (${canonicalCwd}) does not match workspace cwd (${wsCanonical})`,
        );
      }
      delete found.archivedAt;
      return { workspace: found, created: false };
    }

    if (!options.newWorkspace) {
      for (const ws of workspaceList) {
        if ((await canonicalizePath(ws.cwd)) === canonicalCwd) {
          delete ws.archivedAt;
          return { workspace: ws, created: false };
        }
      }
    }

    const createdWorkspace: WorkspaceRecord = {
      id: `ws-${randomUUID()}`,
      name: resolveWorkspaceName(canonicalCwd),
      cwd: canonicalCwd,
      createdAt: options.nowIso,
      updatedAt: options.nowIso,
    };
    workspaceList.push(createdWorkspace);
    return { workspace: createdWorkspace, created: true };
  }

  async importAllActiveSessions(
    request: ImportAllActiveSessionsRequest = {},
  ): Promise<ImportAllActiveSessionsResponse> {
    return this.enqueueMutation(async () => {
      const providers = request.providers?.length ? request.providers : NATIVE_SESSION_PROVIDERS;
      const { discovered, providerErrors } = await this.scanProviders(providers);

      const existingByKey = new Map(
        this.importedSessions.map((s) => [sessionKey(s.provider, s.nativeId), s]),
      );

      const toImport: DiscoveredNativeSession[] = [];
      let skippedAlreadyImportedCount = 0;

      for (const item of discovered) {
        if (existingByKey.has(sessionKey(item.provider, item.nativeId))) {
          skippedAlreadyImportedCount += 1;
          continue;
        }
        toImport.push(item);
      }

      if (toImport.length === 0) {
        return {
          importedSessions: [],
          importedCount: 0,
          skippedAlreadyImportedCount,
          workspacesCreated: 0,
          failedSessions: [],
          providerErrors,
        };
      }

      const nowIso = new Date().toISOString();
      const nextWorkspaces = this.workspaces.map((w) => ({ ...w }));
      const nextImported = this.importedSessions.map((s) => ({ ...s }));
      const failedSessions: ImportFailedSession[] = [];
      const newlyImported: ImportedSessionRecord[] = [];
      let workspacesCreated = 0;

      // Extract & persist per-session transcripts first so failed extractions never create orphan workspaces.
      const prepared = toImport.map((disc) => ({
        discovered: disc,
        sessionId: `sess-${randomUUID()}`,
      }));

      const outcomes = await mapWithConcurrency(
        prepared,
        DEFAULT_SCAN_CONCURRENCY,
        async (item) => {
          try {
            const transcript = await this.extractTranscriptForSession(
              item.discovered,
              item.sessionId,
            );
            await this.persistTranscript(transcript);
            return { ok: true as const, item, transcript };
          } catch (error) {
            return {
              ok: false as const,
              item,
              message: error instanceof Error ? error.message : String(error),
            };
          }
        },
      );

      for (const outcome of outcomes) {
        if (!outcome.ok) {
          failedSessions.push({
            provider: outcome.item.discovered.provider,
            nativeId: outcome.item.discovered.nativeId,
            message: outcome.message,
          });
          continue;
        }
        const { discovered: disc, sessionId } = outcome.item;
        let resolved: { workspace: WorkspaceRecord; created: boolean };
        try {
          resolved = await this.resolveOrCreateWorkspaceInMemory(disc.cwd, nextWorkspaces, { nowIso });
        } catch (error) {
          failedSessions.push({
            provider: disc.provider,
            nativeId: disc.nativeId,
            message: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        const { workspace, created } = resolved;
        if (created) workspacesCreated += 1;

        const record: ImportedSessionRecord = {
          id: sessionId,
          workspaceId: workspace.id,
          provider: disc.provider,
          nativeId: disc.nativeId,
          cwd: workspace.cwd,
          title: disc.title,
          firstPromptPreview: disc.firstPromptPreview ?? null,
          lastPromptPreview: disc.lastPromptPreview ?? null,
          updatedAt: disc.updatedAt,
          importedAt: nowIso,
          archivedAt: null,
          messageCount: outcome.transcript.messages.length,
          transcriptTruncated: outcome.transcript.truncated,
        };
        nextImported.push(record);
        newlyImported.push(record);
      }

      if (newlyImported.length > 0) {
        await writeJsonAtomic0600(this.workspacesPath, nextWorkspaces);
        await writeJsonAtomic0600(this.importedSessionsPath, nextImported);
        this.workspaces = nextWorkspaces;
        this.importedSessions = nextImported;
        this.notifyChanged();
      }

      return {
        importedSessions: newlyImported,
        importedCount: newlyImported.length,
        skippedAlreadyImportedCount,
        workspacesCreated,
        failedSessions,
        providerErrors,
      };
    });
  }

  async importSingleSession(request: ImportSessionRequest): Promise<SingleImportResult> {
    return this.enqueueMutation(async () => {
      const existing = this.importedSessions.find(
        (s) => s.provider === request.provider && s.nativeId === request.nativeId,
      );
      if (existing && (existing.archivedAt === null || this.hidden.has(existing.id))) {
        throw new SessionAlreadyImportedError(request.provider, request.nativeId);
      }

      const { discovered, providerErrors } = await this.scanProviders([request.provider]);
      if (providerErrors.length > 0) {
        throw new ProviderScanError(request.provider, providerErrors[0]!.message);
      }
      const match = discovered.find((d) => d.nativeId === request.nativeId);
      if (!match) {
        throw new SessionNotFoundError(request.provider, request.nativeId);
      }

      const nowIso = new Date().toISOString();
      const nextWorkspaces = this.workspaces.map((w) => ({ ...w }));
      const nextImported = this.importedSessions.map((s) => ({ ...s }));
      const { workspace, created } = await this.resolveOrCreateWorkspaceInMemory(
        match.cwd,
        nextWorkspaces,
        {
          workspaceId: request.workspaceId,
          newWorkspace: request.newWorkspace,
          nowIso,
        },
      );

      const sessionId = existing?.id ?? `sess-${randomUUID()}`;
      const transcript = await this.extractTranscriptForSession(match, sessionId);
      await this.persistTranscript(transcript);

      const record: ImportedSessionRecord = {
        id: sessionId,
        workspaceId: workspace.id,
        provider: match.provider,
        nativeId: match.nativeId,
        cwd: workspace.cwd,
        title: match.title,
        firstPromptPreview: match.firstPromptPreview ?? null,
        lastPromptPreview: match.lastPromptPreview ?? null,
        updatedAt: match.updatedAt,
        importedAt: nowIso,
        archivedAt: null,
        messageCount: transcript.messages.length,
        transcriptTruncated: transcript.truncated,
      };

      if (existing) {
        const idx = nextImported.findIndex((s) => s.id === existing.id);
        if (idx >= 0) nextImported[idx] = record;
        else nextImported.push(record);
      } else {
        nextImported.push(record);
      }

      await writeJsonAtomic0600(this.workspacesPath, nextWorkspaces);
      await writeJsonAtomic0600(this.importedSessionsPath, nextImported);
      this.workspaces = nextWorkspaces;
      this.importedSessions = nextImported;
      this.notifyChanged();

      return {
        session: record,
        workspace,
        createdWorkspace: created,
        restored: Boolean(existing),
      };
    });
  }

  async archiveSession(sessionId: string): Promise<ImportedSessionRecord | null> {
    return this.enqueueMutation(async () => {
      const idx = this.importedSessions.findIndex((s) => s.id === sessionId);
      if (idx === -1 || this.hidden.has(sessionId)) return null;
      const nowIso = new Date().toISOString();
      const nextImported = this.importedSessions.map((s, i) =>
        i === idx ? { ...s, archivedAt: nowIso } : { ...s },
      );
      await writeJsonAtomic0600(this.importedSessionsPath, nextImported);
      this.importedSessions = nextImported;
      this.notifyChanged();
      return { ...nextImported[idx]! };
    });
  }

  async unarchiveSession(sessionId: string): Promise<ImportedSessionRecord | null> {
    return this.enqueueMutation(async () => {
      const idx = this.importedSessions.findIndex((s) => s.id === sessionId);
      if (idx === -1 || this.hidden.has(sessionId)) return null;
      const nextImported = this.importedSessions.map((s, i) =>
        i === idx ? { ...s, archivedAt: null } : { ...s },
      );
      await writeJsonAtomic0600(this.importedSessionsPath, nextImported);
      this.importedSessions = nextImported;
      this.notifyChanged();
      return { ...nextImported[idx]! };
    });
  }
}
