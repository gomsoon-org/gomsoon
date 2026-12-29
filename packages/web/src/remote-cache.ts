import type {
  ImportedSessionRecord,
  WorkspaceRecord,
} from "@gomsoon/protocol";
import type { StorageLike } from "./remote-client";
import type { ClientChatSessionState } from "./workspace-state";

export const REMOTE_SNAPSHOT_STORAGE_KEY = "gomsoon.remoteSnapshot.v1";

const MAX_CACHED_WORKSPACES = 80;
const MAX_CACHED_CHATS = 100;
const MAX_CACHED_IMPORTED = 100;

export interface CachedRemoteSnapshot {
  hostDeviceId: string;
  savedAt: number;
  workspaces: WorkspaceRecord[];
  importedSessions: ImportedSessionRecord[];
  chatSessions: Record<string, ClientChatSessionState>;
}

interface StoredRemoteSnapshotV1 {
  v: 1;
  hostDeviceId: string;
  savedAt: number;
  workspaces: WorkspaceRecord[];
  importedSessions: ImportedSessionRecord[];
  chatSessions: ClientChatSessionState[];
}

function defaultStorage(): StorageLike | null {
  if (typeof window === "undefined" || !window.localStorage) return null;
  return window.localStorage;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toSummaryChat(chat: ClientChatSessionState): ClientChatSessionState {
  return {
    sessionId: chat.sessionId,
    workspaceId: chat.workspaceId,
    projectId: chat.projectId,
    provider: chat.provider,
    nativeId: chat.nativeId,
    title: chat.title,
    ...(chat.titleSource !== undefined ? { titleSource: chat.titleSource } : {}),
    cwd: chat.cwd,
    status: chat.status,
    activeTurnId: chat.activeTurnId,
    ...(chat.model !== undefined ? { model: chat.model } : {}),
    ...(chat.speed ? { speed: chat.speed } : {}),
    ...(chat.speedNotice ? { speedNotice: chat.speedNotice } : {}),
    ...(chat.reasoningEffort !== undefined ? { reasoningEffort: chat.reasoningEffort } : {}),
    mode: chat.mode,
    revision: chat.revision,
    ...(chat.createdAt !== undefined ? { createdAt: chat.createdAt } : {}),
    ...(chat.importedAt !== undefined ? { importedAt: chat.importedAt } : {}),
    ...(chat.archivedAt !== undefined ? { archivedAt: chat.archivedAt } : {}),
    ...(chat.sidebarOutcome !== undefined ? { sidebarOutcome: chat.sidebarOutcome } : {}),
    updatedAt: chat.updatedAt,
    messages: [],
    messagesStale: true,
    transcriptTruncated: true,
    pendingPermissions: [],
  };
}

function toSummaryImported(session: ImportedSessionRecord): ImportedSessionRecord {
  return {
    id: session.id,
    workspaceId: session.workspaceId,
    provider: session.provider,
    nativeId: session.nativeId,
    cwd: session.cwd,
    title: session.title,
    firstPromptPreview: null,
    lastPromptPreview: null,
    updatedAt: session.updatedAt,
    importedAt: session.importedAt,
    archivedAt: session.archivedAt,
    messageCount: session.messageCount,
    transcriptTruncated: session.transcriptTruncated,
  };
}

/**
 * Loads the last cached remote workspace/session list for the exact paired host.
 * Returns null if the cache is missing, malformed, or belongs to a different host.
 */
export function loadRemoteSnapshot(
  hostDeviceId: string | null | undefined,
  storage: StorageLike | null = defaultStorage(),
): CachedRemoteSnapshot | null {
  if (!hostDeviceId || !storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(REMOTE_SNAPSHOT_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObjectRecord(parsed) || parsed["v"] !== 1) return null;
    if (parsed["hostDeviceId"] !== hostDeviceId) return null;
    if (typeof parsed["savedAt"] !== "number" || !Number.isFinite(parsed["savedAt"])) return null;
    if (
      !Array.isArray(parsed["workspaces"]) ||
      !Array.isArray(parsed["importedSessions"]) ||
      !Array.isArray(parsed["chatSessions"])
    ) {
      return null;
    }

    const workspaces = (parsed["workspaces"] as unknown[])
      .filter((w): w is WorkspaceRecord => isObjectRecord(w) && typeof w["id"] === "string" && typeof w["cwd"] === "string")
      .slice(0, MAX_CACHED_WORKSPACES);

    const importedSessions = (parsed["importedSessions"] as unknown[])
      .filter((s): s is ImportedSessionRecord => isObjectRecord(s) && typeof s["id"] === "string" && typeof s["workspaceId"] === "string")
      .slice(0, MAX_CACHED_IMPORTED)
      .map(toSummaryImported);

    const chatSessions: Record<string, ClientChatSessionState> = {};
    for (const entry of (parsed["chatSessions"] as unknown[]).slice(0, MAX_CACHED_CHATS)) {
      if (!isObjectRecord(entry) || typeof entry["sessionId"] !== "string" || typeof entry["workspaceId"] !== "string") {
        continue;
      }
      const chat = toSummaryChat(entry as unknown as ClientChatSessionState);
      chatSessions[chat.sessionId] = chat;
    }

    return {
      hostDeviceId,
      savedAt: parsed["savedAt"],
      workspaces,
      importedSessions,
      chatSessions,
    };
  } catch {
    return null;
  }
}

export function saveRemoteSnapshot(
  snapshot: {
    hostDeviceId: string;
    workspaces: WorkspaceRecord[];
    importedSessions: ImportedSessionRecord[];
    chatSessions: Record<string, ClientChatSessionState>;
  },
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!snapshot.hostDeviceId || !storage) return;
  const chats = Object.values(snapshot.chatSessions)
    .filter((c) => !c.archivedAt)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, MAX_CACHED_CHATS)
    .map(toSummaryChat);

  const imported = snapshot.importedSessions
    .filter((s) => s.archivedAt === null)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, MAX_CACHED_IMPORTED)
    .map(toSummaryImported);

  const payload: StoredRemoteSnapshotV1 = {
    v: 1,
    hostDeviceId: snapshot.hostDeviceId,
    savedAt: Date.now(),
    workspaces: snapshot.workspaces.slice(0, MAX_CACHED_WORKSPACES),
    importedSessions: imported,
    chatSessions: chats,
  };

  try {
    storage.setItem(REMOTE_SNAPSHOT_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore quota or private-mode storage failures.
  }
}

export function clearRemoteSnapshot(storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(REMOTE_SNAPSHOT_STORAGE_KEY);
  } catch {
    // Ignore storage removal failures.
  }
}
