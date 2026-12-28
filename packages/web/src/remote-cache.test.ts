import { describe, expect, it } from "vitest";
import type { ImportedSessionRecord, WorkspaceRecord } from "@gomsoon/protocol";
import type { StorageLike } from "./remote-client";
import type { ClientChatSessionState } from "./workspace-state";
import {
  clearRemoteSnapshot,
  loadRemoteSnapshot,
  REMOTE_SNAPSHOT_STORAGE_KEY,
  saveRemoteSnapshot,
} from "./remote-cache";

function createMemoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

const sampleWorkspace: WorkspaceRecord = {
  id: "ws-1",
  name: "demo-app",
  cwd: "/work/demo-app",
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
};

const sampleChat: ClientChatSessionState = {
  sessionId: "chat-1",
  workspaceId: "ws-1",
  projectId: "ws-1",
  provider: "claude",
  nativeId: null,
  title: "Fix startup flash",
  cwd: "/work/demo-app",
  status: "idle",
  activeTurnId: null,
  mode: "auto",
  revision: 3,
  transcriptTruncated: false,
  messages: [
    {
      id: "m1",
      role: "user",
      text: "Secret transcript that should not be cached",
      timestamp: "2026-12-27T00:00:00.000Z",
      streaming: false,
      toolCalls: [],
    },
  ],
  pendingPermissions: [],
  updatedAt: "2026-12-27T01:00:00.000Z",
};

const sampleImported: ImportedSessionRecord = {
  id: "imp-1",
  provider: "codex",
  nativeId: "native-1",
  workspaceId: "ws-1",
  cwd: "/work/demo-app",
  title: "Imported session",
  firstPromptPreview: "Secret first prompt preview",
  lastPromptPreview: "Secret last prompt preview",
  importedAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:30:00.000Z",
  archivedAt: null,
  messageCount: 1,
  transcriptTruncated: false,
};

describe("remote-cache", () => {
  it("saves and restores a host snapshot while stripping chat message bodies", () => {
    const storage = createMemoryStorage();
    saveRemoteSnapshot(
      {
        hostDeviceId: "dev-mac-1",
        workspaces: [sampleWorkspace],
        importedSessions: [sampleImported],
        chatSessions: { [sampleChat.sessionId]: sampleChat },
      },
      storage,
    );

    const loaded = loadRemoteSnapshot("dev-mac-1", storage);
    expect(loaded).not.toBeNull();
    expect(loaded!.workspaces).toEqual([sampleWorkspace]);
    expect(loaded!.importedSessions).toEqual([
      { ...sampleImported, firstPromptPreview: null, lastPromptPreview: null },
    ]);
    expect(loaded!.chatSessions["chat-1"]?.title).toBe("Fix startup flash");
    expect(loaded!.chatSessions["chat-1"]?.messages).toEqual([]);
    expect(loaded!.chatSessions["chat-1"]?.messagesStale).toBe(true);
    const raw = storage.getItem(REMOTE_SNAPSHOT_STORAGE_KEY) ?? "";
    expect(raw).not.toContain("Secret transcript");
    expect(raw).not.toContain("Secret first prompt");
    expect(raw).not.toContain("Secret last prompt");
  });

  it("reopens a cached custom chat before its host sends a fresh catalog", () => {
    const storage = createMemoryStorage();
    const chat = { ...sampleChat, provider: "custom-cli", mode: "ask" as const };
    saveRemoteSnapshot({
      hostDeviceId: "dev-mac-1",
      workspaces: [sampleWorkspace],
      importedSessions: [],
      chatSessions: { [chat.sessionId]: chat },
    }, storage);
    const cached = loadRemoteSnapshot("dev-mac-1", storage);
    expect(cached?.chatSessions[chat.sessionId]?.provider).toBe("custom-cli");
  });

  it("refuses to load a snapshot belonging to a different paired host", () => {
    const storage = createMemoryStorage();
    saveRemoteSnapshot(
      {
        hostDeviceId: "dev-mac-1",
        workspaces: [sampleWorkspace],
        importedSessions: [sampleImported],
        chatSessions: { [sampleChat.sessionId]: sampleChat },
      },
      storage,
    );

    expect(loadRemoteSnapshot("dev-mac-2", storage)).toBeNull();
    expect(loadRemoteSnapshot(null, storage)).toBeNull();
  });

  it("clears the cached snapshot on demand and tolerates malformed storage", () => {
    const storage = createMemoryStorage();
    storage.setItem(REMOTE_SNAPSHOT_STORAGE_KEY, "{broken json");
    expect(loadRemoteSnapshot("dev-mac-1", storage)).toBeNull();

    saveRemoteSnapshot(
      {
        hostDeviceId: "dev-mac-1",
        workspaces: [sampleWorkspace],
        importedSessions: [],
        chatSessions: {},
      },
      storage,
    );
    clearRemoteSnapshot(storage);
    expect(loadRemoteSnapshot("dev-mac-1", storage)).toBeNull();
  });
});
