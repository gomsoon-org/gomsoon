import { describe, expect, it, vi } from "vitest";
import type { ChatSessionState, WorkspaceRecord } from "@gomsoon/protocol";
import {
  applyDraftSettings,
  createPendingDraft,
  draftKey,
  pendingDraftToSession,
  sendPendingDraft,
  type PendingChatDraft,
} from "./pending-draft";

const workspace: WorkspaceRecord = {
  id: "ws-repo",
  name: "gomsoon",
  cwd: "/repo/gomsoon",
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
  git: { repositoryId: "repo-1", root: true, repository: "gomsoon", branch: "main", linked: false },
};

function makeSession(overrides: Partial<ChatSessionState> = {}): ChatSessionState {
  return {
    sessionId: "sess-1",
    workspaceId: "ws-repo",
    projectId: "ws-repo",
    provider: "claude",
    nativeId: null,
    title: "New chat",
    cwd: "/repo/gomsoon",
    status: "idle",
    activeTurnId: null,
    mode: "auto",
    revision: 1,
    transcriptTruncated: false,
    messages: [],
    pendingPermissions: [],
    updatedAt: "2026-12-27T00:00:00.000Z",
    ...overrides,
  };
}

describe("pending chat drafts", () => {
  it("builds stable keys and synthetic sessions without creating a daemon session", () => {
    const wtDraft = createPendingDraft({
      workspaceId: "ws-repo",
      newWorktreeOnSend: true,
      provider: "claude",
      mode: "auto",
    });
    expect(wtDraft.key).toBe(draftKey("ws-repo", true));
    expect(wtDraft.key).not.toBe(draftKey("ws-repo"));
    expect(draftKey(null)).toBe("draft:recents:folder");
    expect(draftKey(null, undefined, "host-a")).not.toBe(draftKey(null, undefined, "host-b"));

    const session = pendingDraftToSession(wtDraft, workspace);
    expect(session.sessionId).toBe(wtDraft.key);
    expect(session.newWorktreeOnSend).toBe(true);
    expect(session.title).toBe("New chat");
    expect(session.messages).toEqual([]);
    expect(session.workspaceId).toBe("ws-repo");
    expect(session.projectId).toBe("ws-repo");
  });

  it("updates model, effort, and mode locally on a draft", () => {
    const draft = createPendingDraft({
      workspaceId: "ws-repo",
      newWorktreeOnSend: true,
      provider: "claude",
      mode: "auto",
    });
    const updated = applyDraftSettings(draft, { model: "opus", reasoningEffort: "high", mode: "plan" });
    expect(updated.model).toBe("opus");
    expect(updated.reasoningEffort).toBe("high");
    expect(updated.mode).toBe("plan");
    const cleared = applyDraftSettings(updated, { model: null, reasoningEffort: null });
    expect(cleared.model).toBeUndefined();
    expect(cleared.reasoningEffort).toBeUndefined();
  });

  it("creates session, uploads deferred attachments, and sends first turn on send", async () => {
    const draft: PendingChatDraft = createPendingDraft({
      workspaceId: "ws-repo",
      newWorktreeOnSend: true,
      provider: "claude",
      mode: "auto",
    });
    const created = makeSession({ sessionId: "real-1", newWorktreeOnSend: true });
    const sent = makeSession({
      sessionId: "real-1",
      workspaceId: "ws-wt-1",
      projectId: "ws-wt-1",
      messages: [{ id: "m1", role: "user", text: "Hello", timestamp: "2026-12-27T00:01:00.000Z", streaming: false, toolCalls: [] }],
    });

    const createSession = vi.fn().mockResolvedValue(created);
    const uploadDeferred = vi.fn().mockResolvedValue(["att-1"]);
    const sendTurn = vi.fn().mockResolvedValue(sent);
    const fetchSession = vi.fn();
    const deleteSession = vi.fn();

    const result = await sendPendingDraft(
      draft,
      {
        prompt: "Hello",
        firstFolder: { workspaceId: "ws-repo", target: "worktree" },
        seen: { provider: "claude", mode: "auto" },
        mode: "auto",
        attachmentIds: ["staged-1"],
      },
      { createSession, uploadDeferred, sendTurn, fetchSession, deleteSession },
    );

    expect(createSession).toHaveBeenCalledWith({
      workspaceId: "ws-repo",
      newWorktreeOnSend: true,
      provider: "claude",
      mode: "auto",
      model: undefined,
      reasoningEffort: undefined,
    });
    expect(uploadDeferred).toHaveBeenCalledWith(draft.key, "real-1", ["staged-1"]);
    expect(sendTurn).toHaveBeenCalledWith(
      "real-1",
      expect.objectContaining({
        prompt: "Hello",
        firstFolder: { workspaceId: "ws-repo", target: "worktree" },
        attachmentIds: ["att-1"],
      }),
    );
    expect(deleteSession).not.toHaveBeenCalled();
    expect(result.session).toEqual(sent);
  });

  it("skips worktree creation when Main folder is selected and creates session directly on switched provider", async () => {
    const draft = createPendingDraft({
      workspaceId: "ws-repo",
      newWorktreeOnSend: true,
      provider: "claude",
      mode: "auto",
    });
    const created = makeSession({ sessionId: "real-2", provider: "codex", mode: "ask" });
    const createSession = vi.fn().mockResolvedValue(created);
    const sendTurn = vi.fn().mockResolvedValue(created);

    await sendPendingDraft(
      draft,
      {
        prompt: "Use main",
        firstFolder: { workspaceId: "ws-repo", target: "main" },
        provider: "codex",
        mode: "ask",
        model: "gpt-5",
        seen: { provider: "claude", mode: "auto" },
      },
      {
        createSession,
        uploadDeferred: vi.fn().mockResolvedValue([]),
        sendTurn,
        fetchSession: vi.fn(),
        deleteSession: vi.fn(),
      },
    );

    expect(createSession).toHaveBeenCalledWith({
      workspaceId: "ws-repo",
      newWorktreeOnSend: undefined,
      provider: "codex",
      mode: "ask",
      model: "gpt-5",
      reasoningEffort: undefined,
    });
    expect(sendTurn).toHaveBeenCalledWith(
      "real-2",
      expect.objectContaining({
        prompt: "Use main",
        firstFolder: undefined,
        provider: undefined,
        seen: { provider: "codex", mode: "ask" },
      }),
    );
  });

  it("cleans up the empty session when the daemon rejects the first turn", async () => {
    const draft = createPendingDraft({
      workspaceId: "ws-repo",
      newWorktreeOnSend: true,
      provider: "claude",
      mode: "auto",
    });
    const created = makeSession({ sessionId: "real-3", newWorktreeOnSend: true });
    const err = Object.assign(new Error("Could not prepare the new worktree."), { status: 400 });
    const deleteSession = vi.fn().mockResolvedValue("kept");
    const fetchSession = vi.fn().mockResolvedValue(created);

    await expect(
      sendPendingDraft(
        draft,
        {
          prompt: "Hello",
          firstFolder: { workspaceId: "ws-repo", target: "worktree" },
          seen: { provider: "claude", mode: "auto" },
          mode: "auto",
        },
        {
          createSession: vi.fn().mockResolvedValue(created),
          uploadDeferred: vi.fn().mockResolvedValue([]),
          sendTurn: vi.fn().mockRejectedValue(err),
          fetchSession,
          deleteSession,
        },
      ),
    ).rejects.toThrow("Could not prepare the new worktree.");

    expect(fetchSession).toHaveBeenCalledWith("real-3");
    expect(deleteSession).toHaveBeenCalledWith("real-3", false);
  });

  it("keeps the session when send fails with a network error of unknown delivery", async () => {
    const draft = createPendingDraft({
      workspaceId: "ws-repo",
      newWorktreeOnSend: true,
      provider: "claude",
      mode: "auto",
    });
    const created = makeSession({ sessionId: "real-4", newWorktreeOnSend: true });
    const deleteSession = vi.fn();

    let caught: unknown;
    try {
      await sendPendingDraft(
        draft,
        {
          prompt: "Hello",
          firstFolder: { workspaceId: "ws-repo", target: "worktree" },
          seen: { provider: "claude", mode: "auto" },
          mode: "auto",
        },
        {
          createSession: vi.fn().mockResolvedValue(created),
          uploadDeferred: vi.fn().mockResolvedValue([]),
          sendTurn: vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
          fetchSession: vi.fn(),
          deleteSession,
        },
      );
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(TypeError);
    expect((caught as { createdSession?: ChatSessionState }).createdSession).toEqual(created);
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it("deletes the new session if deferred attachment upload fails", async () => {
    const draft = createPendingDraft({
      workspaceId: "ws-repo",
      newWorktreeOnSend: true,
      provider: "claude",
      mode: "auto",
    });
    const created = makeSession({ sessionId: "real-5", newWorktreeOnSend: true });
    const deleteSession = vi.fn().mockResolvedValue("kept");
    const sendTurn = vi.fn();

    await expect(
      sendPendingDraft(
        draft,
        {
          prompt: "With file",
          seen: { provider: "claude", mode: "auto" },
          mode: "auto",
          attachmentIds: ["staged-1"],
        },
        {
          createSession: vi.fn().mockResolvedValue(created),
          uploadDeferred: vi.fn().mockRejectedValue(new Error("Upload failed")),
          sendTurn,
          fetchSession: vi.fn(),
          deleteSession,
        },
      ),
    ).rejects.toThrow("Upload failed");

    expect(sendTurn).not.toHaveBeenCalled();
    expect(deleteSession).toHaveBeenCalledWith("real-5", false);
  });

  it("transitions to the created session with normalized turn if cleanup delete fails on rejection", async () => {
    const draft = createPendingDraft({
      workspaceId: "ws-repo",
      newWorktreeOnSend: true,
      provider: "claude",
      mode: "auto",
    });
    const created = makeSession({ sessionId: "real-6", newWorktreeOnSend: true });
    const err = Object.assign(new Error("Worktree failed"), { status: 500 });

    let caught: unknown;
    try {
      await sendPendingDraft(
        draft,
        {
          prompt: "Hello",
          firstFolder: { workspaceId: "ws-repo", target: "worktree" },
          seen: { provider: "claude", mode: "auto" },
          mode: "auto",
          attachmentIds: ["staged-1"],
        },
        {
          createSession: vi.fn().mockResolvedValue(created),
          uploadDeferred: vi.fn().mockResolvedValue(["att-6"]),
          sendTurn: vi.fn().mockRejectedValue(err),
          fetchSession: vi.fn().mockResolvedValue(created),
          deleteSession: vi.fn().mockRejectedValue(new Error("Offline")),
        },
      );
    } catch (e) {
      caught = e;
    }

    expect(caught).toBe(err);
    expect((caught as { createdSession?: ChatSessionState }).createdSession).toEqual(created);
    expect((caught as { uploadedAttachmentIds?: string[] }).uploadedAttachmentIds).toEqual(["att-6"]);
  });
});
