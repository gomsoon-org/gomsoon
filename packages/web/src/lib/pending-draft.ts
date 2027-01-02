import type {
  ChatSessionProvider,
  ChatSessionState,
  PermissionMode,
  SandboxMode,
  SendTurnRequest,
  UpdateChatSettingsRequest,
  WorkspaceRecord,
} from "@gomsoon/protocol";
import type { OutgoingTurn } from "./provider-switch";

export interface DraftSettings {
  provider: ChatSessionProvider;
  model?: string;
  speed?: string;
  reasoningEffort?: string;
  mode?: PermissionMode;
  sandboxMode?: SandboxMode | null;
}

export interface PendingChatDraft extends DraftSettings {
  /** Local key used for prompt drafts, held provider choices, and staged attachments. */
  key: string;
  workspaceId: string | null;
  newWorktreeOnSend?: true;
}

export function draftKey(
  workspaceId: string | null,
  newWorktreeOnSend?: true,
  hostKey?: string | null,
): string {
  const scope = hostKey ? `${hostKey}:` : "";
  return `draft:${scope}${workspaceId ?? "recents"}:${newWorktreeOnSend ? "worktree" : "folder"}`;
}

export function createPendingDraft(
  input: DraftSettings & {
    workspaceId: string | null;
    newWorktreeOnSend?: true;
    hostKey?: string | null;
  },
): PendingChatDraft {
  return {
    key: draftKey(input.workspaceId, input.newWorktreeOnSend, input.hostKey),
    workspaceId: input.workspaceId,
    ...(input.newWorktreeOnSend ? { newWorktreeOnSend: true as const } : {}),
    provider: input.provider,
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    mode: input.mode,
  };
}

export function pendingDraftToSession(
  draft: PendingChatDraft,
  workspace: WorkspaceRecord,
): ChatSessionState {
  return {
    sessionId: draft.key,
    workspaceId: workspace.id,
    projectId: draft.workspaceId,
    ...(draft.newWorktreeOnSend ? { newWorktreeOnSend: true as const } : {}),
    provider: draft.provider,
    nativeId: null,
    title: "New chat",
    cwd: workspace.cwd,
    status: "idle",
    activeTurnId: null,
    model: draft.model,
    speed: draft.speed,
    reasoningEffort: draft.reasoningEffort,
    mode: draft.mode ?? "auto",
    ...(draft.sandboxMode !== undefined ? { sandboxMode: draft.sandboxMode } : {}),
    revision: 0,
    transcriptTruncated: false,
    messages: [],
    pendingPermissions: [],
    updatedAt: workspace.updatedAt,
  };
}

export function applyDraftSettings(
  draft: PendingChatDraft,
  change: UpdateChatSettingsRequest,
): PendingChatDraft {
  return {
    ...draft,
    ...(change.speed !== undefined ? { speed: change.speed ?? undefined } : {}),
    ...(change.model !== undefined ? { model: change.model ?? undefined } : {}),
    ...(change.reasoningEffort !== undefined
      ? { reasoningEffort: change.reasoningEffort ?? undefined }
      : {}),
    ...(change.mode !== undefined ? { mode: change.mode } : {}),
    ...(change.sandboxMode !== undefined ? { sandboxMode: change.sandboxMode } : {}),
  };
}

export interface NormalizedDraftTurn {
  prompt: string;
  firstFolder?: SendTurnRequest["firstFolder"];
  provider?: ChatSessionProvider;
  mode?: PermissionMode;
  model?: string | null;
  reasoningEffort?: string | null;
  clientRequestId?: string;
  attachmentIds?: string[];
  behavior?: SendTurnRequest["behavior"];
  seen: { provider: ChatSessionProvider; mode: PermissionMode };
}

export interface SendPendingDraftDeps {
  createSession(
    input: DraftSettings & {
      newWorktreeOnSend?: true;
      workspaceId: string | null;
    },
  ): Promise<ChatSessionState>;
  uploadDeferred(
    draftKey: string,
    sessionId: string,
    ids: readonly string[],
  ): Promise<string[]>;
  sendTurn(
    sessionId: string,
    input: NormalizedDraftTurn,
  ): Promise<ChatSessionState | null>;
  fetchSession(sessionId: string): Promise<ChatSessionState>;
  deleteSession(sessionId: string, trash: boolean): Promise<unknown>;
}

export interface DraftSendResult {
  created: ChatSessionState;
  session: ChatSessionState | null;
  uploadedAttachmentIds: string[];
}

export interface DraftSendFailureContext {
  createdSession: ChatSessionState;
  normalizedTurn: NormalizedDraftTurn;
  uploadedAttachmentIds: string[];
}

function isServerRejection(err: unknown): boolean {
  return err instanceof Error && typeof (err as { status?: unknown }).status === "number";
}

function withFailureContext(err: unknown, ctx: DraftSendFailureContext): Error {
  const error = err instanceof Error ? err : new Error(String(err));
  return Object.assign(error, ctx);
}

export async function sendPendingDraft(
  draft: PendingChatDraft,
  input: OutgoingTurn,
  deps: SendPendingDraftDeps,
  clientRequestId?: string,
): Promise<DraftSendResult> {
  const useWorktree = Boolean(draft.newWorktreeOnSend && input.firstFolder?.target !== "main");
  const provider = input.provider ?? draft.provider;
  const model = input.model !== undefined ? (input.model ?? undefined) : draft.model;
  const reasoningEffort =
    input.reasoningEffort !== undefined
      ? (input.reasoningEffort ?? undefined)
      : draft.reasoningEffort;
  const mode = input.mode ?? draft.mode;
  const sandboxMode = input.sandboxMode !== undefined ? input.sandboxMode : draft.sandboxMode;

  const created = await deps.createSession({
    workspaceId: draft.workspaceId,
    newWorktreeOnSend: useWorktree ? true : undefined,
    provider,
    model,
    reasoningEffort,
    mode,
    ...(sandboxMode !== undefined ? { sandboxMode } : {}),
  });

  let uploadedAttachmentIds: string[] = [];
  if (input.attachmentIds?.length) {
    try {
      uploadedAttachmentIds = await deps.uploadDeferred(
        draft.key,
        created.sessionId,
        input.attachmentIds,
      );
    } catch (err) {
      await deps.deleteSession(created.sessionId, false).catch(() => undefined);
      throw err;
    }
  }

  const { modePicked: _, ...rest } = input;
  const normalizedTurn: NormalizedDraftTurn = {
    ...rest,
    provider: undefined,
    firstFolder: useWorktree
      ? { workspaceId: created.workspaceId, target: "worktree" }
      : undefined,
    seen: { provider: created.provider, mode: created.mode ?? "auto" },
    ...(uploadedAttachmentIds.length
      ? { attachmentIds: uploadedAttachmentIds }
      : { attachmentIds: undefined }),
    ...(clientRequestId ? { clientRequestId } : {}),
  };

  try {
    const session = await deps.sendTurn(created.sessionId, normalizedTurn);
    return { created, session, uploadedAttachmentIds };
  } catch (err) {
    if (isServerRejection(err)) {
      const latest = await deps.fetchSession(created.sessionId).catch(() => null);
      if (latest && latest.messages.length === 0 && !latest.activeTurnId) {
        const deleted = await deps
          .deleteSession(created.sessionId, false)
          .then(() => true, () => false);
        if (deleted) throw err;
      }
      throw withFailureContext(err, {
        createdSession: latest ?? created,
        normalizedTurn,
        uploadedAttachmentIds,
      });
    }
    throw withFailureContext(err, {
      createdSession: created,
      normalizedTurn,
      uploadedAttachmentIds,
    });
  }
}
