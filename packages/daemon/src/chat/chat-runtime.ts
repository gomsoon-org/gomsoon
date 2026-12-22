import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  ChatSessionStateSchema,
  type ChatMessage,
  type ChatSessionProvider,
  type ChatSessionState,
  type ChatToolCall,
  type CreateChatSessionRequest,
  type DaemonConfig,
  type ImportedSessionRecord,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRequest,
  type SendTurnRequest,
  type SessionTranscript,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import {
  createProviderEnv,
  isRecord,
  resolveExecutablePath,
  resolveProviderCommand,
} from "../providers/launch-config.js";
import { hasChildExited } from "../providers/ndjson-rpc.js";
import { isPathInsideDir } from "../sessions/path-utils.js";

const MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024;
const MAX_TOOL_TEXT_CHARS = 8_000;
const INTERRUPT_GRACE_MS = 180;
const CANCEL_GRACE_MS = 500;
const EXIT_DRAIN_MS = 350;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const CODEX_TOOL_ITEM_TYPES = new Set([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "webSearch",
]);

export type ChatRuntimeEvent =
  | { type: "chat_session_updated"; session: ChatSessionState }
  | {
      type: "chat_turn_delta";
      sessionId: string;
      turnId: string;
      messageId: string;
      delta: string;
      revision: number;
    }
  | {
      type: "chat_tool_call";
      sessionId: string;
      turnId: string;
      messageId: string;
      toolCall: ChatToolCall;
      revision: number;
    }
  | { type: "chat_permission_requested"; permission: PermissionRequest; revision: number }
  | {
      type: "chat_permission_resolved";
      sessionId: string;
      permissionId: string;
      decision: PermissionDecision;
      revision: number;
    }
  | {
      type: "chat_turn_finished";
      sessionId: string;
      turnId: string;
      status: "completed" | "cancelled" | "error";
      error?: string;
      revision: number;
    };

export class ChatSessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Chat session not found: ${sessionId}`);
    this.name = "ChatSessionNotFoundError";
  }
}

export class ChatTurnConflictError extends Error {
  constructor(sessionId: string) {
    super(`A turn is already running for session: ${sessionId}`);
    this.name = "ChatTurnConflictError";
  }
}

export class PermissionNotFoundError extends Error {
  constructor(permissionId: string) {
    super(`Pending permission not found: ${permissionId}`);
    this.name = "PermissionNotFoundError";
  }
}

export class ChatWorkspaceNotFoundError extends Error {
  constructor(workspaceId: string) {
    super(`Workspace not found: ${workspaceId}`);
    this.name = "ChatWorkspaceNotFoundError";
  }
}

export interface ChatRuntimeOptions {
  homeDir: string;
  getConfig: () => DaemonConfig;
  baseEnv?: NodeJS.ProcessEnv;
  resolveWorkspace: (workspaceId: string) => WorkspaceRecord | null;
  resolveImportedSession?: (sessionId: string) => ImportedSessionRecord | null;
  loadImportedTranscript?: (sessionId: string) => Promise<SessionTranscript | null>;
  onEvent?: (event: ChatRuntimeEvent) => void;
}

interface PendingPermissionEntry {
  request: PermissionRequest;
  scopeKey: string;
  resolve: (decision: PermissionDecision) => void;
}

interface ActiveTurnRun {
  turnId: string;
  cancelled: boolean;
  child?: ChildProcessWithoutNullStreams;
  cancelHook?: () => Promise<void> | void;
  promise: Promise<void>;
}

const liveChildGroupPids = new Set<number>();
let exitCleanupRegistered = false;

export function killAllTrackedChatChildGroups(): void {
  for (const pid of liveChildGroupPids) {
    try {
      if (process.platform !== "win32") {
        process.kill(-pid, "SIGKILL");
      } else {
        process.kill(pid, "SIGKILL");
      }
    } catch {
      // Group or process already gone.
    }
  }
  liveChildGroupPids.clear();
}

function registerTrackedChildGroup(child: ChildProcessWithoutNullStreams): void {
  if (typeof child.pid === "number" && child.pid > 0) {
    liveChildGroupPids.add(child.pid);
    if (!exitCleanupRegistered) {
      exitCleanupRegistered = true;
      process.once("exit", () => {
        killAllTrackedChatChildGroups();
      });
    }
  }
}

function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === "win32") {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code !== "ESRCH";
  }
}

function canonicalizeForHash(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeForHash);
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalizeForHash(value[key]);
    }
    return out;
  }
  return value;
}

function extractAcpContentText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const entry of content) {
      if (typeof entry === "string") {
        parts.push(entry);
      } else if (isRecord(entry)) {
        if (typeof entry["text"] === "string") {
          parts.push(entry["text"]);
        } else if (isRecord(entry["content"]) && typeof entry["content"]["text"] === "string") {
          parts.push(entry["content"]["text"]);
        }
      }
    }
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (isRecord(content) && typeof content["text"] === "string") {
    return content["text"];
  }
  return undefined;
}

async function buildCodexUntrustedConfig(
  cwd: string,
  env: Record<string, string>,
): Promise<Record<string, unknown> | undefined> {
  const candidates = new Set<string>();
  candidates.add(cwd);
  const realCwd = await realpath(cwd).catch(() => cwd);
  candidates.add(realCwd);

  // Walk upward to include the git root (if any) because Codex resolves project trust at repo root.
  let probe = realCwd;
  for (let i = 0; i < 32; i += 1) {
    if (existsSync(join(probe, ".git"))) {
      candidates.add(probe);
      break;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  const codexHome = env["CODEX_HOME"] || join(homedir(), ".codex");
  let existingConfig = "";
  try {
    existingConfig = await readFile(join(codexHome, "config.toml"), "utf8");
  } catch {
    // No existing Codex config; none of the candidate paths are pre-trusted.
  }

  const isExplicitlyTrusted = (pathStr: string): boolean => {
    if (!existingConfig) return false;
    const escaped = pathStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sectionRe = new RegExp(
      `\\[projects\\.(?:"${escaped}"|'${escaped}')\\]([\\s\\S]*?)(?=\\n\\[|$)`,
    );
    const match = sectionRe.exec(existingConfig);
    return Boolean(match && /trust_level\s*=\s*["']trusted["']/.test(match[1] ?? ""));
  };

  const projects: Record<string, { trust_level: "untrusted" }> = {};
  for (const candidate of candidates) {
    if (!isExplicitlyTrusted(candidate)) {
      projects[candidate] = { trust_level: "untrusted" };
    }
  }

  if (Object.keys(projects).length === 0) {
    return undefined;
  }
  return { projects };
}

function truncateText(raw: string, max = MAX_TOOL_TEXT_CHARS): string {
  if (raw.length <= max) return raw;
  return `${raw.slice(0, max)}\n… [truncated]`;
}

function summarizeInput(input: unknown): {
  summary: string;
  command?: string;
  filePath?: string;
  cwd?: string;
  formatted?: string;
  rawInput?: unknown;
} {
  if (typeof input === "string") {
    return {
      summary: truncateText(input, 200),
      formatted: truncateText(input),
      rawInput: input,
    };
  }
  if (isRecord(input)) {
    const command =
      typeof input["command"] === "string"
        ? input["command"]
        : typeof input["cmd"] === "string"
          ? input["cmd"]
          : Array.isArray(input["command"])
            ? input["command"].map(String).join(" ")
            : undefined;
    const filePath =
      typeof input["file_path"] === "string"
        ? input["file_path"]
        : typeof input["path"] === "string"
          ? input["path"]
          : undefined;
    const cwd =
      typeof input["cwd"] === "string"
        ? input["cwd"]
        : typeof input["workdir"] === "string"
          ? input["workdir"]
          : undefined;
    const formatted = truncateText(JSON.stringify(input, null, 2));
    return {
      summary: command
        ? truncateText(command, 200)
        : filePath
          ? truncateText(filePath, 200)
          : truncateText(JSON.stringify(input), 200),
      command,
      filePath,
      cwd,
      formatted,
      rawInput: input,
    };
  }
  return { summary: "" };
}

// Strict exact-match scoping for "Allow for session" using SHA-256 over the full canonical input
// plus effective cwd so approving one command/edit never approves different arguments or long-prefix variants.
export function buildPermissionScopeKey(info: {
  toolName: string;
  command?: string;
  filePath?: string;
  cwd: string;
  summary: string;
  rawInput?: unknown;
}): string {
  const payload = canonicalizeForHash({
    toolName: info.toolName,
    cwd: info.cwd,
    command: info.command?.trim() ?? null,
    filePath: info.filePath ?? null,
    input: info.rawInput !== undefined ? info.rawInput : info.summary,
  });
  const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return `exact\0${info.toolName}\0${digest}`;
}

async function writeJsonAtomic0600(filePath: string, data: unknown): Promise<void> {
  let targetMode = 0o600;
  try {
    const existing = await stat(filePath);
    targetMode = existing.mode & 0o777;
  } catch {
    // New file defaults to 0o600.
  }
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: "utf8",
      mode: targetMode,
    });
    await chmod(tmp, targetMode);
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

function deriveTitle(prompt: string): string {
  const single = prompt.replace(/\s+/g, " ").trim();
  if (single.length <= 72) return single || "New chat";
  return `${single.slice(0, 71)}…`;
}

function cloneState(state: ChatSessionState): ChatSessionState {
  return {
    ...state,
    pendingPermissions: state.pendingPermissions.map((p) => ({ ...p })),
    messages: state.messages.map((m) => ({
      ...m,
      toolCalls: m.toolCalls.map((t) => ({ ...t })),
    })),
  };
}

function signalProcessGroupOrChild(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): void {
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall through to direct child signal if not group leader.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

async function terminateProcessGroup(
  child: ChildProcessWithoutNullStreams,
  graceMs = CANCEL_GRACE_MS,
): Promise<void> {
  try {
    child.stdin.end();
  } catch {
    // Ignore closed stdin.
  }

  const pid = typeof child.pid === "number" && child.pid > 0 ? child.pid : null;

  const isStillAlive = (): boolean => {
    if (!hasChildExited(child)) return true;
    if (pid !== null && isProcessGroupAlive(pid)) return true;
    return false;
  };

  const waitUntilGroupGone = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (!isStillAlive()) {
        resolve(true);
        return;
      }
      const deadline = Date.now() + ms;
      const poll = setInterval(() => {
        if (!isStillAlive()) {
          clearInterval(poll);
          resolve(true);
        } else if (Date.now() >= deadline) {
          clearInterval(poll);
          resolve(!isStillAlive());
        }
      }, 35);
      poll.unref();
    });

  // Always signal the child's entire process group even if the leader already exited,
  // so surviving descendants cannot outlive cancellation or shutdown.
  if (isStillAlive()) {
    signalProcessGroupOrChild(child, "SIGTERM");
    if (!(await waitUntilGroupGone(graceMs))) {
      signalProcessGroupOrChild(child, "SIGKILL");
      await waitUntilGroupGone(350);
    }
  }

  if (pid !== null) {
    liveChildGroupPids.delete(pid);
  }

  // Destroy stdio so any orphaned grandchild holding an inherited pipe cannot block exit/close.
  try {
    child.stdout.destroy();
    child.stderr.destroy();
  } catch {
    // Ignore already destroyed streams.
  }
}

function writeNdjson(child: ChildProcessWithoutNullStreams, payload: Record<string, unknown>): void {
  if (child.stdin.destroyed || !child.stdin.writable) return;
  try {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // Ignore closed stdin during shutdown.
  }
}

function attachNdjsonReader(
  child: ChildProcessWithoutNullStreams,
  onMessage: (msg: Record<string, unknown>) => void,
  onOversizedLine?: (err: Error) => void,
): void {
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buf += chunk;
    if (Buffer.byteLength(buf, "utf8") > MAX_STDOUT_LINE_BYTES) {
      buf = "";
      onOversizedLine?.(
        new Error(`Provider stdout line exceeded ${MAX_STDOUT_LINE_BYTES} bytes`),
      );
      return;
    }
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) {
          onMessage(parsed);
        }
      } catch {
        // Ignore stray non-JSON stdout startup lines.
      }
    }
  });
}

function finalizeUnfinishedToolCalls(messages: ChatMessage[]): void {
  for (const msg of messages) {
    msg.streaming = false;
    for (const tc of msg.toolCalls) {
      if (tc.status === "running" || tc.status === "pending") {
        tc.status = "error";
        if (!tc.output) {
          tc.output = "Interrupted before completion";
        }
      }
    }
  }
}

export class ChatRuntimeManager {
  private readonly sessionsDir: string;
  private readonly options: ChatRuntimeOptions;
  private readonly sessions = new Map<string, ChatSessionState>();
  private readonly hydrating = new Map<string, Promise<ChatSessionState | null>>();
  private readonly activeTurns = new Map<string, ActiveTurnRun>();
  private readonly pendingPermissions = new Map<string, PendingPermissionEntry>();
  private readonly allowedGrantsBySession = new Map<string, Set<string>>();
  private disposed = false;

  private constructor(
    sessionsDir: string,
    options: ChatRuntimeOptions,
    loaded: ChatSessionState[],
  ) {
    this.sessionsDir = sessionsDir;
    this.options = options;
    for (const sess of loaded) {
      const messages = sess.messages.map((m) => ({
        ...m,
        toolCalls: m.toolCalls.map((t) => ({ ...t })),
      }));
      finalizeUnfinishedToolCalls(messages);
      const sanitized: ChatSessionState = {
        ...sess,
        status:
          sess.status === "running" || sess.status === "waiting_permission"
            ? "idle"
            : sess.status,
        activeTurnId: null,
        pendingPermissions: [],
        messages,
      };
      this.sessions.set(sanitized.sessionId, sanitized);
    }
  }

  static async create(options: ChatRuntimeOptions): Promise<ChatRuntimeManager> {
    const sessionsDir = join(options.homeDir, "chat-sessions");
    await mkdir(sessionsDir, { recursive: true });
    const loaded: ChatSessionState[] = [];
    try {
      const entries = await readdir(sessionsDir);
      for (const name of entries) {
        if (!name.endsWith(".json")) continue;
        try {
          const raw = await readFile(join(sessionsDir, name), "utf8");
          loaded.push(ChatSessionStateSchema.parse(JSON.parse(raw)));
        } catch {
          // Skip malformed session file rather than blocking daemon boot.
        }
      }
    } catch {
      // Directory empty or unreadable.
    }
    return new ChatRuntimeManager(sessionsDir, options, loaded);
  }

  private sessionFilePath(sessionId: string): string | null {
    if (!SAFE_ID_RE.test(sessionId)) return null;
    const candidate = join(this.sessionsDir, `${sessionId}.json`);
    return isPathInsideDir(this.sessionsDir, candidate) ? candidate : null;
  }

  private async persistSession(state: ChatSessionState): Promise<void> {
    const filePath = this.sessionFilePath(state.sessionId);
    if (!filePath) return;
    await writeJsonAtomic0600(filePath, state);
  }

  private bumpRevision(state: ChatSessionState): number {
    state.revision = (state.revision ?? 0) + 1;
    return state.revision;
  }

  private emit(event: ChatRuntimeEvent): void {
    this.options.onEvent?.(event);
  }

  listSessions(): ChatSessionState[] {
    return [...this.sessions.values()]
      .map(cloneState)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  // Lightweight summaries without full message bodies for WebSocket hello snapshots.
  listSessionSummaries(): ChatSessionState[] {
    return [...this.sessions.values()]
      .map((state) => ({
        ...state,
        pendingPermissions: state.pendingPermissions.map((p) => ({ ...p })),
        messages: [],
      }))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  async getSession(sessionId: string): Promise<ChatSessionState | null> {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      return cloneState(existing);
    }
    const hydrated = await this.hydrateImportedSessionIfPresent(sessionId);
    return hydrated ? cloneState(hydrated) : null;
  }

  private async hydrateImportedSessionIfPresent(
    sessionId: string,
  ): Promise<ChatSessionState | null> {
    const already = this.sessions.get(sessionId);
    if (already) return already;

    const inflight = this.hydrating.get(sessionId);
    if (inflight) return inflight;

    const work = (async (): Promise<ChatSessionState | null> => {
      const imported = this.options.resolveImportedSession?.(sessionId);
      if (!imported) return null;

      const transcript = await this.options.loadImportedTranscript?.(sessionId);
      // Re-check map after await so a concurrent create/hydrate never overwrites live state.
      const raced = this.sessions.get(sessionId);
      if (raced) return raced;

      const messages: ChatMessage[] = (transcript?.messages ?? []).map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        timestamp: m.timestamp ?? imported.updatedAt,
        streaming: false,
        toolCalls: m.toolCalls.map((tc) => ({
          id: tc.id,
          name: tc.name,
          status: tc.status,
          summary: tc.summary,
        })),
      }));

      const state: ChatSessionState = ChatSessionStateSchema.parse({
        sessionId: imported.id,
        workspaceId: imported.workspaceId,
        provider: imported.provider,
        nativeId: imported.nativeId,
        title: imported.title,
        cwd: imported.cwd,
        mode: "auto",
        status: "idle",
        revision: 1,
        activeTurnId: null,
        pendingPermissions: [],
        messages,
        importedAt: imported.importedAt ?? imported.updatedAt,
        transcriptTruncated: Boolean(imported.transcriptTruncated || transcript?.truncated),
        error: null,
        updatedAt: imported.updatedAt,
      });
      this.sessions.set(sessionId, state);
      return state;
    })().finally(() => {
      this.hydrating.delete(sessionId);
    });

    this.hydrating.set(sessionId, work);
    return work;
  }

  async createSession(
    request: Omit<CreateChatSessionRequest, "mode"> & { mode?: PermissionMode },
  ): Promise<ChatSessionState> {
    if (this.disposed) {
      throw new Error("Chat runtime is shutting down");
    }
    const workspace = this.options.resolveWorkspace(request.workspaceId);
    if (!workspace) {
      throw new ChatWorkspaceNotFoundError(request.workspaceId);
    }

    const now = new Date().toISOString();
    const sessionId = `chat-${randomUUID()}`;
    const state: ChatSessionState = ChatSessionStateSchema.parse({
      sessionId,
      workspaceId: workspace.id,
      provider: request.provider,
      nativeId: null,
      title: request.title ?? "New chat",
      cwd: workspace.cwd,
      model: request.model,
      mode: request.mode ?? "auto",
      status: "idle",
      revision: 1,
      activeTurnId: null,
      pendingPermissions: [],
      messages: [],
      transcriptTruncated: false,
      error: null,
      updatedAt: now,
    });

    this.sessions.set(sessionId, state);
    await this.persistSession(state);
    this.emit({ type: "chat_session_updated", session: cloneState(state) });
    return cloneState(state);
  }

  async sendTurn(
    sessionId: string,
    request: SendTurnRequest,
  ): Promise<{ session: ChatSessionState; turnId: string }> {
    if (this.disposed) {
      throw new Error("Chat runtime is shutting down");
    }
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = (await this.hydrateImportedSessionIfPresent(sessionId)) ?? undefined;
    }
    if (this.disposed) {
      throw new Error("Chat runtime is shutting down");
    }
    if (!state) {
      throw new ChatSessionNotFoundError(sessionId);
    }
    if (this.activeTurns.has(sessionId)) {
      throw new ChatTurnConflictError(sessionId);
    }

    const prevMode = state.mode;
    const mode: PermissionMode = request.mode ?? state.mode ?? "auto";
    if (mode !== prevMode) {
      // Clear session-scoped permission grants whenever mode changes (e.g., Ask -> Plan).
      this.allowedGrantsBySession.delete(sessionId);
    }

    const model =
      request.model === null
        ? undefined
        : request.model !== undefined
          ? request.model
          : state.model;

    const now = new Date().toISOString();
    const turnId = `turn-${randomUUID()}`;

    if (state.messages.length === 0 && state.title === "New chat") {
      state.title = deriveTitle(request.prompt);
    }

    const userMessage: ChatMessage = {
      id: `msg-${randomUUID()}`,
      role: "user",
      text: request.prompt,
      timestamp: now,
      streaming: false,
      toolCalls: [],
    };
    const assistantMessage: ChatMessage = {
      id: `msg-${randomUUID()}`,
      role: "assistant",
      text: "",
      timestamp: now,
      streaming: true,
      toolCalls: [],
    };

    state.mode = mode;
    state.model = model;
    state.status = "running";
    state.activeTurnId = turnId;
    state.error = null;
    state.updatedAt = now;
    state.messages.push(userMessage, assistantMessage);
    this.bumpRevision(state);

    // Reserve active turn slot synchronously BEFORE any await.
    const run: ActiveTurnRun = {
      turnId,
      cancelled: false,
      promise: Promise.resolve(),
    };
    this.activeTurns.set(sessionId, run);

    try {
      await this.persistSession(state);
    } catch (err) {
      this.activeTurns.delete(sessionId);
      state.status = "error";
      state.activeTurnId = null;
      assistantMessage.streaming = false;
      this.bumpRevision(state);
      throw err;
    }

    this.emit({ type: "chat_session_updated", session: cloneState(state) });

    run.promise = this.executeTurn(state, assistantMessage, run, {
      prompt: request.prompt,
      mode,
      model,
      reasoningEffort: request.reasoningEffort,
    }).finally(async () => {
      this.activeTurns.delete(sessionId);
      for (const [permId, entry] of this.pendingPermissions.entries()) {
        if (entry.request.sessionId === sessionId) {
          this.pendingPermissions.delete(permId);
          entry.resolve("deny");
        }
      }
      state!.pendingPermissions = [];
      finalizeUnfinishedToolCalls([assistantMessage]);
      state!.activeTurnId = null;
      state!.updatedAt = new Date().toISOString();
      this.bumpRevision(state!);
      try {
        await this.persistSession(state!);
      } catch {
        // Avoid unhandled rejection if disk write fails during cleanup.
      }
      this.emit({ type: "chat_session_updated", session: cloneState(state!) });
    });

    return { session: cloneState(state), turnId };
  }

  async respondPermission(
    sessionId: string,
    permissionId: string,
    decision: PermissionDecision,
  ): Promise<PermissionRequest> {
    const entry = this.pendingPermissions.get(permissionId);
    if (!entry || entry.request.sessionId !== sessionId) {
      throw new PermissionNotFoundError(permissionId);
    }
    this.pendingPermissions.delete(permissionId);

    if (decision === "allow_session") {
      let allowed = this.allowedGrantsBySession.get(sessionId);
      if (!allowed) {
        allowed = new Set();
        this.allowedGrantsBySession.set(sessionId, allowed);
      }
      allowed.add(entry.scopeKey);
    }

    const resolved: PermissionRequest = {
      ...entry.request,
      status: "resolved",
      decision,
    };

    const state = this.sessions.get(sessionId);
    if (state) {
      state.pendingPermissions = state.pendingPermissions.filter((p) => p.id !== permissionId);
      if (state.pendingPermissions.length === 0 && state.status === "waiting_permission") {
        state.status = "running";
      }
      const rev = this.bumpRevision(state);
      this.emit({
        type: "chat_permission_resolved",
        sessionId,
        permissionId,
        decision,
        revision: rev,
      });
      this.emit({ type: "chat_session_updated", session: cloneState(state) });
    }

    entry.resolve(decision);
    return resolved;
  }

  async cancelTurn(sessionId: string): Promise<boolean> {
    const run = this.activeTurns.get(sessionId);
    if (!run) return false;
    run.cancelled = true;

    for (const [permId, entry] of this.pendingPermissions.entries()) {
      if (entry.request.sessionId === sessionId) {
        this.pendingPermissions.delete(permId);
        entry.resolve("deny");
      }
    }

    const state = this.sessions.get(sessionId);
    if (state) {
      state.pendingPermissions = [];
    }

    try {
      await run.cancelHook?.();
    } catch {
      // Fall through to process group termination.
    }

    if (run.child) {
      // Give the provider a brief moment to react to the protocol interrupt before SIGTERM.
      await new Promise((r) => setTimeout(r, INTERRUPT_GRACE_MS));
      await terminateProcessGroup(run.child, CANCEL_GRACE_MS);
    }
    return true;
  }

  async waitForIdle(sessionId: string): Promise<void> {
    const run = this.activeTurns.get(sessionId);
    if (run) {
      await run.promise;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const ids = [...this.activeTurns.keys()];
    await Promise.all(ids.map((id) => this.cancelTurn(id)));
    const pending = [...this.activeTurns.values()].map((r) => r.promise.catch(() => undefined));
    if (pending.length > 0) {
      await Promise.race([
        Promise.all(pending),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 2500);
          t.unref();
        }),
      ]);
    }
  }

  private requestPermissionFromUser(
    state: ChatSessionState,
    turnId: string,
    mode: PermissionMode,
    info: {
      toolName: string;
      summary: string;
      command?: string;
      filePath?: string;
      cwd?: string;
      input?: string;
      rawInput?: unknown;
    },
  ): Promise<PermissionDecision> {
    if (mode === "auto") {
      return Promise.resolve("allow_once");
    }
    const effectiveCwd = info.cwd || state.cwd;
    const scopeKey = buildPermissionScopeKey({
      toolName: info.toolName,
      command: info.command,
      filePath: info.filePath,
      cwd: effectiveCwd,
      summary: info.summary,
      rawInput: info.rawInput,
    });
    const allowed = this.allowedGrantsBySession.get(state.sessionId);
    if (allowed?.has(scopeKey)) {
      return Promise.resolve("allow_once");
    }

    const req: PermissionRequest = {
      id: `perm-${randomUUID()}`,
      sessionId: state.sessionId,
      turnId,
      toolName: info.toolName,
      summary: info.summary || `Approve ${info.toolName}`,
      command: info.command,
      input: info.input,
      cwd: effectiveCwd,
      createdAt: new Date().toISOString(),
      status: "pending",
    };

    state.status = "waiting_permission";
    state.pendingPermissions.push(req);
    const rev = this.bumpRevision(state);
    this.emit({ type: "chat_permission_requested", permission: { ...req }, revision: rev });
    this.emit({ type: "chat_session_updated", session: cloneState(state) });

    return new Promise<PermissionDecision>((resolve) => {
      this.pendingPermissions.set(req.id, { request: req, scopeKey, resolve });
    });
  }

  private appendDelta(
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    turnId: string,
    delta: string,
  ): void {
    if (!delta) return;
    assistantMessage.text += delta;
    const rev = this.bumpRevision(state);
    this.emit({
      type: "chat_turn_delta",
      sessionId: state.sessionId,
      turnId,
      messageId: assistantMessage.id,
      delta,
      revision: rev,
    });
  }

  private upsertToolCall(
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    turnId: string,
    toolCall: Partial<ChatToolCall> & { id: string },
  ): void {
    const idx = assistantMessage.toolCalls.findIndex((t) => t.id === toolCall.id);
    if (idx === -1) {
      assistantMessage.toolCalls.push({
        id: toolCall.id,
        name: toolCall.name ?? "Tool",
        status: toolCall.status ?? "running",
        summary: toolCall.summary ?? "",
        input: toolCall.input,
        output: toolCall.output,
      });
    } else {
      const existing = assistantMessage.toolCalls[idx]!;
      assistantMessage.toolCalls[idx] = {
        ...existing,
        ...(toolCall.name !== undefined ? { name: toolCall.name } : {}),
        ...(toolCall.status !== undefined ? { status: toolCall.status } : {}),
        ...(toolCall.summary !== undefined ? { summary: toolCall.summary } : {}),
        ...(toolCall.input !== undefined ? { input: toolCall.input } : {}),
        ...(toolCall.output !== undefined ? { output: toolCall.output } : {}),
      };
    }
    const rev = this.bumpRevision(state);
    this.emit({
      type: "chat_tool_call",
      sessionId: state.sessionId,
      turnId,
      messageId: assistantMessage.id,
      toolCall: {
        ...assistantMessage.toolCalls[idx === -1 ? assistantMessage.toolCalls.length - 1 : idx]!,
      },
      revision: rev,
    });
  }

  private persistNativeId(state: ChatSessionState, nativeId: string): void {
    if (!nativeId || state.nativeId === nativeId) return;
    state.nativeId = nativeId;
    this.bumpRevision(state);
    void this.persistSession(state).catch(() => undefined);
  }

  private async executeTurn(
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    run: ActiveTurnRun,
    input: { prompt: string; mode: PermissionMode; model?: string; reasoningEffort?: string },
  ): Promise<void> {
    try {
      switch (state.provider) {
        case "claude":
          await this.runClaudeTurn(state, assistantMessage, run, input);
          break;
        case "codex":
          await this.runCodexTurn(state, assistantMessage, run, input);
          break;
        case "gemini":
          await this.runAcpTurn("gemini", state, assistantMessage, run, input);
          break;
        case "antigravity":
          await this.runAcpTurn("antigravity", state, assistantMessage, run, input);
          break;
      }

      if (run.cancelled) {
        if (!assistantMessage.text.includes("[Turn stopped by user]")) {
          const sep = assistantMessage.text.trim() ? "\n\n" : "";
          this.appendDelta(state, assistantMessage, run.turnId, `${sep}[Turn stopped by user]`);
        }
        state.status = "idle";
        const rev = this.bumpRevision(state);
        this.emit({
          type: "chat_turn_finished",
          sessionId: state.sessionId,
          turnId: run.turnId,
          status: "cancelled",
          revision: rev,
        });
      } else {
        state.status = "idle";
        const rev = this.bumpRevision(state);
        this.emit({
          type: "chat_turn_finished",
          sessionId: state.sessionId,
          turnId: run.turnId,
          status: "completed",
          revision: rev,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (run.cancelled) {
        if (!assistantMessage.text.includes("[Turn stopped by user]")) {
          const sep = assistantMessage.text.trim() ? "\n\n" : "";
          this.appendDelta(state, assistantMessage, run.turnId, `${sep}[Turn stopped by user]`);
        }
        state.status = "idle";
        const rev = this.bumpRevision(state);
        this.emit({
          type: "chat_turn_finished",
          sessionId: state.sessionId,
          turnId: run.turnId,
          status: "cancelled",
          revision: rev,
        });
        return;
      }
      state.status = "error";
      state.error = message;
      if (!assistantMessage.text.trim()) {
        assistantMessage.text = `Error: ${message}`;
      }
      const rev = this.bumpRevision(state);
      this.emit({
        type: "chat_turn_finished",
        sessionId: state.sessionId,
        turnId: run.turnId,
        status: "error",
        error: message,
        revision: rev,
      });
    }
  }

  private async resolveBinaryForProvider(
    provider: ChatSessionProvider,
  ): Promise<{ binaryPath: string; prefixArgs: string[]; env: Record<string, string> }> {
    const config = this.options.getConfig();
    if (provider === "antigravity") {
      const env = createProviderEnv("gemini", config, { baseEnv: this.options.baseEnv });
      const binaryPath = await resolveExecutablePath("agy", env);
      if (!binaryPath) {
        throw new Error("Executable 'agy' not found in PATH");
      }
      return { binaryPath, prefixArgs: [], env };
    }

    const resolved = resolveProviderCommand(provider, config);
    const env = createProviderEnv(provider, config, { baseEnv: this.options.baseEnv });
    const binaryPath = await resolveExecutablePath(resolved.binary, env);
    if (!binaryPath) {
      throw new Error(`Executable '${resolved.binary}' not found in PATH`);
    }
    return { binaryPath, prefixArgs: resolved.prefixArgs, env };
  }

  private async runClaudeTurn(
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    run: ActiveTurnRun,
    input: { prompt: string; mode: PermissionMode; model?: string; reasoningEffort?: string },
  ): Promise<void> {
    const { binaryPath, prefixArgs, env } = await this.resolveBinaryForProvider("claude");
    if (run.cancelled) return;

    const args = [
      ...prefixArgs,
      "--print",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
    ];
    if (input.mode === "auto") {
      args.push("--permission-mode", "bypassPermissions");
    } else if (input.mode === "plan") {
      // Restrict setting sources to user so an untrusted repo cannot bypass Plan via project hooks/allow rules.
      args.push("--permission-mode", "plan", "--permission-prompt-tool", "stdio", "--setting-sources", "user");
    } else {
      args.push("--permission-mode", "manual", "--permission-prompt-tool", "stdio", "--setting-sources", "user");
    }

    if (input.model) {
      args.push("--model", input.model);
    }
    if (input.reasoningEffort) {
      args.push("--effort", input.reasoningEffort);
    }
    if (state.nativeId) {
      args.push("--resume", state.nativeId);
    }

    if (this.disposed || run.cancelled) return;
    const child = spawn(binaryPath, args, {
      cwd: state.cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    registerTrackedChildGroup(child);
    run.child = child;
    run.cancelHook = () => {
      writeNdjson(child, {
        type: "control_request",
        request_id: `cancel-${randomUUID()}`,
        request: { subtype: "interrupt" },
      });
    };

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 8192) stderr += chunk;
    });
    child.stdin.on("error", () => undefined);

    let streamedViaDeltas = false;
    let sawToolSinceLastText = false;
    let sawResult = false;
    let resultError: string | null = null;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finishOk = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const appendWithStepBreak = (chunk: string) => {
        const needsBreak = sawToolSinceLastText && assistantMessage.text.trim().length > 0;
        // Always clear on every text chunk so tool-first turns never insert \n\n after chunk 1.
        sawToolSinceLastText = false;
        this.appendDelta(state, assistantMessage, run.turnId, needsBreak ? `\n\n${chunk}` : chunk);
      };

      attachNdjsonReader(
        child,
        (msg) => {
          const type = msg["type"];
          if (type === "system" && typeof msg["session_id"] === "string" && msg["session_id"]) {
            this.persistNativeId(state, msg["session_id"]);
            return;
          }

          if (type === "stream_event" && isRecord(msg["event"])) {
            const ev = msg["event"];
            if (
              ev["type"] === "content_block_delta" &&
              isRecord(ev["delta"]) &&
              ev["delta"]["type"] === "text_delta" &&
              typeof ev["delta"]["text"] === "string"
            ) {
              streamedViaDeltas = true;
              appendWithStepBreak(ev["delta"]["text"]);
            }
            return;
          }

          if (type === "assistant" && isRecord(msg["message"])) {
            const content = msg["message"]["content"];
            if (Array.isArray(content)) {
              for (const block of content) {
                if (!isRecord(block)) continue;
                if (block["type"] === "text" && typeof block["text"] === "string" && !streamedViaDeltas) {
                  appendWithStepBreak(block["text"]);
                } else if (block["type"] === "tool_use") {
                  sawToolSinceLastText = true;
                  const id = typeof block["id"] === "string" ? block["id"] : `tc-${randomUUID()}`;
                  const name = typeof block["name"] === "string" ? block["name"] : "Tool";
                  const info = summarizeInput(block["input"]);
                  this.upsertToolCall(state, assistantMessage, run.turnId, {
                    id,
                    name,
                    status: "running",
                    summary: info.summary,
                    input: info.formatted,
                  });
                }
              }
            }
            return;
          }

          if (type === "user" && isRecord(msg["message"])) {
            const content = msg["message"]["content"];
            if (Array.isArray(content)) {
              for (const block of content) {
                if (!isRecord(block) || block["type"] !== "tool_result") continue;
                const toolUseId = typeof block["tool_use_id"] === "string" ? block["tool_use_id"] : "";
                if (!toolUseId) continue;
                const isError = block["is_error"] === true;
                const outText =
                  typeof block["content"] === "string"
                    ? block["content"]
                    : JSON.stringify(block["content"] ?? "");
                const existing = assistantMessage.toolCalls.find((t) => t.id === toolUseId);
                this.upsertToolCall(state, assistantMessage, run.turnId, {
                  id: toolUseId,
                  name: existing?.name ?? "Tool",
                  status: isError ? "error" : "done",
                  summary: existing?.summary ?? "",
                  output: truncateText(outText),
                });
              }
            }
            return;
          }

          if (type === "control_request" && isRecord(msg["request"])) {
            const reqId = typeof msg["request_id"] === "string" ? msg["request_id"] : "";
            const req = msg["request"];
            if (req["subtype"] === "can_use_tool" && reqId) {
              const toolName =
                typeof req["tool_name"] === "string" ? req["tool_name"] : "Tool";
              const info = summarizeInput(req["input"]);
              void this.requestPermissionFromUser(state, run.turnId, input.mode, {
                toolName,
                summary: info.summary || `Run ${toolName}`,
                command: info.command,
                filePath: info.filePath,
                cwd: info.cwd,
                input: info.formatted,
                rawInput: info.rawInput,
              }).then((decision) => {
                const allow = decision === "allow_once" || decision === "allow_session";
                writeNdjson(child, {
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: allow
                      ? {
                          behavior: "allow",
                          updatedInput: isRecord(req["input"]) ? req["input"] : {},
                        }
                      : {
                          behavior: "deny",
                          message: "Denied by user",
                        },
                  },
                });
              });
            }
            return;
          }

          if (type === "result") {
            sawResult = true;
            if (typeof msg["session_id"] === "string" && msg["session_id"]) {
              this.persistNativeId(state, msg["session_id"]);
            }
            if (msg["is_error"] === true) {
              resultError =
                typeof msg["result"] === "string"
                  ? msg["result"]
                  : typeof msg["error"] === "string"
                    ? msg["error"]
                    : "Claude returned an error result";
            } else if (!streamedViaDeltas && !assistantMessage.text && typeof msg["result"] === "string") {
              appendWithStepBreak(msg["result"]);
            }
            try {
              child.stdin.end();
            } catch {
              // ignore
            }
          }
        },
        (oversizedErr) => {
          finishErr(oversizedErr);
          void terminateProcessGroup(child, 200);
        },
      );

      const handleDone = (code: number | null) => {
        if (run.cancelled) {
          finishOk();
          return;
        }
        if (resultError) {
          finishErr(new Error(resultError));
          return;
        }
        if (code !== 0 && !sawResult) {
          finishErr(new Error(stderr.trim() || `claude exited with status ${code ?? "unknown"}`));
          return;
        }
        finishOk();
      };

      child.once("error", (err) => finishErr(err));
      child.once("close", (code) => handleDone(code));
      // Settle on exit + brief drain timer so a grandchild holding stdout can never hang the session.
      child.once("exit", (code) => {
        const drain = setTimeout(() => {
          try {
            child.stdout.destroy();
            child.stderr.destroy();
          } catch {
            // ignore
          }
          handleDone(code);
        }, EXIT_DRAIN_MS);
        drain.unref();
      });

      writeNdjson(child, {
        type: "user",
        message: { role: "user", content: input.prompt },
      });
    }).finally(async () => {
      await terminateProcessGroup(child, 300);
    });
  }

  private async runCodexTurn(
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    run: ActiveTurnRun,
    input: { prompt: string; mode: PermissionMode; model?: string; reasoningEffort?: string },
  ): Promise<void> {
    const { binaryPath, prefixArgs, env } = await this.resolveBinaryForProvider("codex");
    if (this.disposed || run.cancelled) return;

    const args = prefixArgs.includes("app-server")
      ? [...prefixArgs]
      : [...prefixArgs, "app-server"];

    const child = spawn(binaryPath, args, {
      cwd: state.cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    registerTrackedChildGroup(child);
    run.child = child;

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 8192) stderr += chunk;
    });
    child.stdin.on("error", () => undefined);

    let nextId = 1;
    let closedError: Error | null = null;
    const pendingRpc = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >();
    const startedItemsById = new Map<string, Record<string, unknown>>();
    let activeThreadId: string | undefined;
    let activeTurnId: string | undefined;
    let sawToolSinceLastText = false;

    const sendRpc = (method: string, params?: unknown): Promise<unknown> => {
      if (run.cancelled) {
        return Promise.reject(new Error("Turn cancelled"));
      }
      if (closedError) {
        return Promise.reject(closedError);
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pendingRpc.set(id, { resolve, reject });
        writeNdjson(child, params !== undefined ? { id, method, params } : { id, method });
      });
    };

    run.cancelHook = () => {
      if (activeThreadId && activeTurnId) {
        writeNdjson(child, {
          id: nextId++,
          method: "turn/interrupt",
          params: { threadId: activeThreadId, turnId: activeTurnId },
        });
      }
    };

    let resolveTurnDone!: () => void;
    let rejectTurnDone!: (err: Error) => void;
    const turnDone = new Promise<void>((resolve, reject) => {
      resolveTurnDone = resolve;
      rejectTurnDone = reject;
    });
    turnDone.catch(() => undefined);

    attachNdjsonReader(
      child,
      (msg) => {
        if (typeof msg["id"] === "number" && !("method" in msg) && pendingRpc.has(msg["id"])) {
          const slot = pendingRpc.get(msg["id"])!;
          pendingRpc.delete(msg["id"]);
          if (msg["error"]) {
            const errMsg =
              isRecord(msg["error"]) && typeof msg["error"]["message"] === "string"
                ? msg["error"]["message"]
                : "Codex RPC error";
            slot.reject(new Error(errMsg));
          } else {
            slot.resolve(msg["result"]);
          }
          return;
        }

        const method = typeof msg["method"] === "string" ? msg["method"] : "";
        const params = isRecord(msg["params"]) ? msg["params"] : {};

        // Server -> client requests (have both id and method)
        if (method && msg["id"] !== undefined) {
          if (
            method === "item/commandExecution/requestApproval" ||
            method === "item/fileChange/requestApproval"
          ) {
            const isCommand = method.includes("command");
            const toolName = isCommand ? "Command" : "FileChange";
            const itemId = typeof params["itemId"] === "string" ? params["itemId"] : "";
            const startedItem = itemId ? startedItemsById.get(itemId) : undefined;
            const merged = startedItem ? { ...startedItem, ...params } : params;
            const info = summarizeInput(merged);
            const reason = typeof params["reason"] === "string" ? params["reason"] : "";
            const summary = reason
              ? `${reason}${info.summary ? ` — ${info.summary}` : ""}`
              : info.summary || `Approve ${toolName}`;

            void this.requestPermissionFromUser(state, run.turnId, input.mode, {
              toolName,
              summary,
              command: info.command,
              filePath: info.filePath,
              cwd: info.cwd,
              input: info.formatted,
              rawInput: merged,
            }).then((decision) => {
              // Always reply "accept" (not "acceptForSession") so Gomsoon's exact SHA-256 scope key
              // enforces session grants rather than delegating to a broader provider-side rule.
              const codexDecision =
                decision === "allow_once" || decision === "allow_session" ? "accept" : "decline";
              writeNdjson(child, { id: msg["id"], result: { decision: codexDecision } });
            });
            return;
          }

          // Never silently drop unknown server->client requests (prevents hung turns).
          writeNdjson(child, {
            id: msg["id"],
            error: { code: -32601, message: `Unsupported server request: ${method}` },
          });
          return;
        }

        if (method === "item/agentMessage/delta" && typeof params["delta"] === "string") {
          const needsBreak = sawToolSinceLastText && assistantMessage.text.trim().length > 0;
          sawToolSinceLastText = false;
          this.appendDelta(
            state,
            assistantMessage,
            run.turnId,
            needsBreak ? `\n\n${params["delta"]}` : params["delta"],
          );
          return;
        }

        if (method === "item/started" || method === "item/completed") {
          const item = isRecord(params["item"]) ? params["item"] : null;
          if (!item || typeof item["type"] !== "string") return;
          if (!CODEX_TOOL_ITEM_TYPES.has(item["type"])) return;

          const id = typeof item["id"] === "string" ? item["id"] : `codex-${randomUUID()}`;
          if (method === "item/started") {
            startedItemsById.set(id, item);
            sawToolSinceLastText = true;
          }

          const info = summarizeInput(item);
          const itemStatus = typeof item["status"] === "string" ? item["status"].toLowerCase() : "";
          const exitCode = typeof item["exitCode"] === "number" ? item["exitCode"] : null;
          const failed =
            method === "item/completed" &&
            (itemStatus === "failed" ||
              itemStatus === "declined" ||
              itemStatus === "cancelled" ||
              itemStatus === "error" ||
              (exitCode !== null && exitCode !== 0));

          this.upsertToolCall(state, assistantMessage, run.turnId, {
            id,
            name: item["type"],
            status: method === "item/completed" ? (failed ? "error" : "done") : "running",
            summary: info.summary,
            input: info.formatted,
            output:
              typeof item["aggregatedOutput"] === "string"
                ? truncateText(item["aggregatedOutput"])
                : undefined,
          });
          return;
        }

        if (method === "turn/completed") {
          const turn = isRecord(params["turn"]) ? params["turn"] : {};
          if (turn["status"] === "failed") {
            const errObj = isRecord(turn["error"]) ? turn["error"] : {};
            rejectTurnDone(
              new Error(
                typeof errObj["message"] === "string" ? errObj["message"] : "Codex turn failed",
              ),
            );
          } else {
            resolveTurnDone();
          }
        }
      },
      (oversizedErr) => {
        closedError = oversizedErr;
        for (const p of pendingRpc.values()) p.reject(oversizedErr);
        pendingRpc.clear();
        rejectTurnDone(oversizedErr);
        void terminateProcessGroup(child, 200);
      },
    );

    const failProcess = (err: Error, normalExit = false) => {
      if (!closedError) closedError = err;
      for (const p of pendingRpc.values()) p.reject(err);
      pendingRpc.clear();
      if (run.cancelled || normalExit) resolveTurnDone();
      else rejectTurnDone(err);
    };

    child.once("error", (err) => failProcess(err));
    child.once("close", (code) =>
      failProcess(
        new Error(stderr.trim() || `Codex exited with status ${code ?? "unknown"}`),
        code === 0,
      ),
    );
    child.once("exit", (code) => {
      const drain = setTimeout(() => {
        failProcess(
          new Error(stderr.trim() || `Codex exited with status ${code ?? "unknown"}`),
          code === 0,
        );
      }, EXIT_DRAIN_MS);
      drain.unref();
    });

    try {
      await sendRpc("initialize", {
        clientInfo: { name: "gomsoon", version: "0.1.0" },
        capabilities: {},
      });
      writeNdjson(child, { method: "initialized", params: {} });

      // Verified against codex 0.179.0 app-server JSON schema + ephemeral thread/start:
      // AskForApproval accepts "untrusted" | "on-request" | "never".
      // Use "untrusted" in ask mode so untrusted commands/writes prompt instead of silently running in workspace-write.
      const approvalPolicy =
        input.mode === "auto" ? "never" : input.mode === "plan" ? "on-request" : "untrusted";
      const sandbox = input.mode === "plan" ? "read-only" : "workspace-write";
      // Prevent thread/start or thread/resume from silently marking an untrusted repo as trusted
      // in ~/.codex/config.toml or executing repo-local .codex/config.toml MCP servers.
      const untrustedConfig = await buildCodexUntrustedConfig(state.cwd, env);

      let threadRes: unknown;
      if (state.nativeId) {
        threadRes = await sendRpc("thread/resume", {
          threadId: state.nativeId,
          cwd: state.cwd,
          ...(input.model ? { model: input.model } : {}),
          ...(untrustedConfig ? { config: untrustedConfig } : {}),
          approvalPolicy,
          sandbox,
        });
      } else {
        threadRes = await sendRpc("thread/start", {
          cwd: state.cwd,
          ...(input.model ? { model: input.model } : {}),
          ...(untrustedConfig ? { config: untrustedConfig } : {}),
          approvalPolicy,
          sandbox,
        });
      }

      const threadObj =
        isRecord(threadRes) && isRecord(threadRes["thread"]) ? threadRes["thread"] : null;
      if (threadObj && typeof threadObj["id"] === "string") {
        activeThreadId = threadObj["id"];
        this.persistNativeId(state, activeThreadId);
      } else {
        activeThreadId = state.nativeId ?? undefined;
      }

      if (!activeThreadId) {
        throw new Error("Codex did not return a thread id");
      }

      const turnStartRes = await sendRpc("turn/start", {
        threadId: activeThreadId,
        input: [{ type: "text", text: input.prompt }],
        ...(input.reasoningEffort ? { effort: input.reasoningEffort } : {}),
      });
      const turnObj =
        isRecord(turnStartRes) && isRecord(turnStartRes["turn"]) ? turnStartRes["turn"] : null;
      if (turnObj && typeof turnObj["id"] === "string") {
        activeTurnId = turnObj["id"];
      }

      await turnDone;
    } finally {
      await terminateProcessGroup(child, 300);
    }
  }

  private async runAcpTurn(
    provider: "gemini" | "antigravity",
    state: ChatSessionState,
    assistantMessage: ChatMessage,
    run: ActiveTurnRun,
    input: { prompt: string; mode: PermissionMode; model?: string },
  ): Promise<void> {
    const { binaryPath, prefixArgs, env } = await this.resolveBinaryForProvider(provider);
    if (this.disposed || run.cancelled) return;

    let args: string[];
    if (provider === "antigravity") {
      args = [...prefixArgs, "acp", "--stdio"];
      if (input.mode === "auto") {
        args.push("--dangerously-skip-permissions");
      }
    } else {
      const hasAcp = prefixArgs.some((a) => a === "--acp" || a === "--experimental-acp");
      args = hasAcp ? [...prefixArgs] : [...prefixArgs, "--acp"];
    }

    const child = spawn(binaryPath, args, {
      cwd: state.cwd,
      env: { ...env, NO_BROWSER: "true" },
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    registerTrackedChildGroup(child);
    run.child = child;

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 8192) stderr += chunk;
    });
    child.stdin.on("error", () => undefined);

    let nextId = 1;
    let closedError: Error | null = null;
    let loadingHistory = false;
    let sawToolSinceLastText = false;
    const pendingRpc = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >();
    let acpSessionId: string | undefined;

    const sendRpc = (method: string, params?: unknown): Promise<unknown> => {
      if (run.cancelled) {
        return Promise.reject(new Error("Turn cancelled"));
      }
      if (closedError) {
        return Promise.reject(closedError);
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pendingRpc.set(id, { resolve, reject });
        writeNdjson(child, { jsonrpc: "2.0", id, method, params });
      });
    };

    run.cancelHook = () => {
      if (acpSessionId) {
        writeNdjson(child, {
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: acpSessionId },
        });
      }
    };

    attachNdjsonReader(
      child,
      (msg) => {
        if (typeof msg["id"] === "number" && !("method" in msg) && pendingRpc.has(msg["id"])) {
          const slot = pendingRpc.get(msg["id"])!;
          pendingRpc.delete(msg["id"]);
          if (msg["error"]) {
            const errMsg =
              isRecord(msg["error"]) && typeof msg["error"]["message"] === "string"
                ? msg["error"]["message"]
                : `${provider} ACP error`;
            slot.reject(new Error(errMsg));
          } else {
            slot.resolve(msg["result"]);
          }
          return;
        }

        const method = typeof msg["method"] === "string" ? msg["method"] : "";
        const params = isRecord(msg["params"]) ? msg["params"] : {};

        if (method === "session/request_permission" && msg["id"] !== undefined) {
          const toolCall = isRecord(params["toolCall"]) ? params["toolCall"] : {};
          const toolName =
            typeof toolCall["title"] === "string"
              ? toolCall["title"]
              : typeof toolCall["kind"] === "string"
                ? toolCall["kind"]
                : "Tool";
          const optionsList = Array.isArray(params["options"]) ? params["options"] : [];
          const info = summarizeInput(toolCall["rawInput"] ?? toolCall);

          void this.requestPermissionFromUser(state, run.turnId, input.mode, {
            toolName,
            summary: info.summary || `Approve ${toolName}`,
            command: info.command,
            filePath: info.filePath,
            cwd: info.cwd,
            input: info.formatted,
            rawInput: toolCall["rawInput"] ?? toolCall,
          }).then((decision) => {
            const pickOption = (preferredKinds: string[]): string | null => {
              for (const kind of preferredKinds) {
                const found = optionsList.find(
                  (o) => isRecord(o) && typeof o["kind"] === "string" && o["kind"] === kind,
                );
                if (isRecord(found) && typeof found["optionId"] === "string") {
                  return found["optionId"];
                }
              }
              return null;
            };

            if (decision === "deny") {
              const rejectId = pickOption(["reject_once", "reject_always"]);
              writeNdjson(child, {
                jsonrpc: "2.0",
                id: msg["id"],
                result: rejectId
                  ? { outcome: { outcome: "selected", optionId: rejectId } }
                  : { outcome: { outcome: "cancelled" } },
              });
              return;
            }

            // Always reply allow_once over ACP (never allow_always) so Gomsoon's exact SHA-256
            // grant table handles repeats instead of delegating to a broader/persistent CLI rule.
            const allowId = pickOption(["allow_once"]);
            writeNdjson(child, {
              jsonrpc: "2.0",
              id: msg["id"],
              result: allowId
                ? { outcome: { outcome: "selected", optionId: allowId } }
                : { outcome: { outcome: "cancelled" } },
            });
          });
          return;
        }

        if (method && msg["id"] !== undefined) {
          writeNdjson(child, {
            jsonrpc: "2.0",
            id: msg["id"],
            error: { code: -32601, message: `Unsupported ACP request: ${method}` },
          });
          return;
        }

        // Suppress replayed historical chunks emitted while session/load is hydrating context.
        if (loadingHistory) return;

        if (method === "session/update" && isRecord(params["update"])) {
          const update = params["update"];
          const kind = update["sessionUpdate"];
          if (
            kind === "agent_message_chunk" &&
            isRecord(update["content"]) &&
            typeof update["content"]["text"] === "string"
          ) {
            const needsBreak = sawToolSinceLastText && assistantMessage.text.trim().length > 0;
            sawToolSinceLastText = false;
            this.appendDelta(
              state,
              assistantMessage,
              run.turnId,
              needsBreak ? `\n\n${update["content"]["text"]}` : update["content"]["text"],
            );
          } else if (kind === "tool_call" || kind === "tool_call_update") {
            const isUpdate = kind === "tool_call_update";
            if (!isUpdate) {
              sawToolSinceLastText = true;
            }
            const id =
              typeof update["toolCallId"] === "string"
                ? update["toolCallId"]
                : `acp-${randomUUID()}`;
            const rawName =
              typeof update["title"] === "string"
                ? update["title"]
                : typeof update["kind"] === "string"
                  ? update["kind"]
                  : undefined;
            const rawStatus = typeof update["status"] === "string" ? update["status"] : undefined;
            const mappedStatus: ChatToolCall["status"] | undefined =
              rawStatus === undefined
                ? isUpdate
                  ? undefined
                  : "running"
                : rawStatus === "completed"
                  ? "done"
                  : rawStatus === "failed" || rawStatus === "cancelled"
                    ? "error"
                    : "running";
            const hasRawInput = update["rawInput"] !== undefined && update["rawInput"] !== null;
            const info = hasRawInput ? summarizeInput(update["rawInput"]) : undefined;
            const contentOutput =
              update["rawOutput"] !== undefined && update["rawOutput"] !== null
                ? truncateText(
                    typeof update["rawOutput"] === "string"
                      ? update["rawOutput"]
                      : JSON.stringify(update["rawOutput"]),
                  )
                : update["content"] !== undefined && update["content"] !== null
                  ? (() => {
                      const extracted = extractAcpContentText(update["content"]);
                      return extracted !== undefined ? truncateText(extracted) : undefined;
                    })()
                  : undefined;

            this.upsertToolCall(state, assistantMessage, run.turnId, {
              id,
              ...(rawName !== undefined ? { name: rawName } : isUpdate ? {} : { name: "Tool" }),
              ...(mappedStatus !== undefined ? { status: mappedStatus } : {}),
              ...(info !== undefined ? { summary: info.summary, input: info.formatted } : {}),
              ...(contentOutput !== undefined ? { output: contentOutput } : {}),
            });
          }
        }
      },
      (oversizedErr) => {
        closedError = oversizedErr;
        for (const p of pendingRpc.values()) p.reject(oversizedErr);
        pendingRpc.clear();
        void terminateProcessGroup(child, 200);
      },
    );

    const failProcess = (err: Error) => {
      if (!closedError) closedError = err;
      for (const p of pendingRpc.values()) p.reject(err);
      pendingRpc.clear();
    };

    child.once("error", (err) => failProcess(err));
    child.once("close", (code) =>
      failProcess(
        new Error(stderr.trim() || `${provider} ACP exited with status ${code ?? "unknown"}`),
      ),
    );
    child.once("exit", (code) => {
      const drain = setTimeout(() => {
        failProcess(
          new Error(stderr.trim() || `${provider} ACP exited with status ${code ?? "unknown"}`),
        );
      }, EXIT_DRAIN_MS);
      drain.unref();
    });

    try {
      const initRes = await sendRpc("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "gomsoon", version: "0.1.0" },
      });

      const caps =
        isRecord(initRes) && isRecord(initRes["agentCapabilities"])
          ? initRes["agentCapabilities"]
          : null;

      let supportsSetMode = false;

      if (state.nativeId && caps?.["loadSession"]) {
        loadingHistory = true;
        try {
          const loadRes = await sendRpc("session/load", {
            sessionId: state.nativeId,
            cwd: state.cwd,
            mcpServers: [],
          });
          acpSessionId = state.nativeId;
          supportsSetMode = isRecord(loadRes) ? isRecord(loadRes["modes"]) : true;
        } catch (loadErr) {
          if (run.cancelled || closedError) {
            throw loadErr;
          }
          // Fall back cleanly to a fresh session and inform the user.
          this.appendDelta(
            state,
            assistantMessage,
            run.turnId,
            `[Prior ${provider} session could not be resumed; started a new session]\n\n`,
          );
        } finally {
          loadingHistory = false;
        }
      }

      if (!acpSessionId) {
        const sessRes = await sendRpc("session/new", {
          cwd: state.cwd,
          mcpServers: [],
        });
        if (isRecord(sessRes) && typeof sessRes["sessionId"] === "string") {
          acpSessionId = sessRes["sessionId"];
          this.persistNativeId(state, acpSessionId);
          supportsSetMode = isRecord(sessRes["modes"]);
        } else {
          throw new Error(`${provider} ACP did not return a sessionId`);
        }
      }

      let modeConfirmed = input.mode !== "plan";
      if (supportsSetMode && !run.cancelled && !closedError) {
        const acpMode = input.mode === "plan" ? "plan" : input.mode === "auto" ? "auto" : "default";
        try {
          await sendRpc("session/set_mode", {
            sessionId: acpSessionId,
            modeId: acpMode,
          });
          modeConfirmed = true;
        } catch (err) {
          if (run.cancelled || closedError) throw err;
        }
      }
      if (input.mode === "plan" && !modeConfirmed && !run.cancelled && !closedError) {
        this.appendDelta(
          state,
          assistantMessage,
          run.turnId,
          `[Note: ${provider} did not confirm Plan mode; review actions carefully]\n\n`,
        );
      }

      if (input.model && !run.cancelled && !closedError) {
        await sendRpc("session/set_model", {
          sessionId: acpSessionId,
          modelId: input.model,
        }).catch((err) => {
          if (run.cancelled || closedError) throw err;
        });
      }

      await sendRpc("session/prompt", {
        sessionId: acpSessionId,
        prompt: [{ type: "text", text: input.prompt }],
      });
    } finally {
      await terminateProcessGroup(child, 300);
    }
  }
}
