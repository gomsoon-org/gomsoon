import type {
  ChatPlan,
  ChatSessionProvider,
  ChatSessionState,
  ChatSessionStatus,
  ChatThought,
  ChatToolCall,
  ImportedSessionRecord,
  LoopPauseState,
  PermissionDecision,
  PermissionRequest,
  WorkspaceRecord,
  WorkspaceStatus,
} from "@gomsoon/protocol";
import { keepOlderMessages } from "./older-messages";

export type ChatWsEvent =
  | { type: "chat_session_updated"; session: ChatSessionState }
  | {
      type: "chat_turn_delta";
      sessionId: string;
      turnId: string;
      messageId: string;
      delta: string;
      revision?: number;
    }
  | {
      type: "chat_context_updated";
      sessionId: string;
      turnId: string;
      usage: NonNullable<ChatSessionState["contextUsage"]> | null;
      revision?: number;
    }
  | {
      type: "chat_tool_call";
      sessionId: string;
      turnId: string;
      messageId: string;
      toolCall: ChatToolCall;
      revision?: number;
    }
  | {
      type: "chat_thought";
      sessionId: string;
      turnId: string;
      messageId: string;
      thought: ChatThought;
      revision?: number;
    }
  | {
      type: "chat_plan";
      sessionId: string;
      turnId: string;
      messageId: string;
      plan: ChatPlan;
      revision?: number;
    }
  | { type: "chat_permission_requested"; permission: PermissionRequest; revision?: number }
  | {
      type: "chat_permission_resolved";
      sessionId: string;
      permissionId: string;
      decision: PermissionDecision;
      revision?: number;
    }
  | {
      type: "chat_loop_paused";
      sessionId: string;
      pause: LoopPauseState;
      revision?: number;
    }
  | {
      type: "chat_loop_resolved";
      sessionId: string;
      pauseId: string;
      action: "resumed" | "dismissed";
      revision?: number;
    }
  | {
      type: "chat_turn_finished";
      sessionId: string;
      turnId: string;
      status: "completed" | "cancelled" | "error";
      error?: string;
      revision?: number;
    };

export type ClientChatSessionState = ChatSessionState & {
  messagesStale?: boolean;
  pendingEvents?: ChatWsEvent[];
  promptAnchor?: { sessionId: string; id: string };
};

const MAX_PENDING_STALE_EVENTS = 200;

function finalizeClientMessage(
  m: ChatSessionState["messages"][number],
  interrupted: boolean,
  stampEndedAt: boolean,
): ChatSessionState["messages"][number] {
  const hasRunningTools = m.toolCalls.some((t) => t.status === "running" || t.status === "pending");
  const hasOpenThoughts = Boolean(m.thoughts?.some((t) => !t.done));
  const hasActivePlan = Boolean(m.plan?.entries.some((e) => e.status === "in_progress"));
  if (!m.streaming && !hasRunningTools && !hasOpenThoughts && !hasActivePlan) return m;
  const nowIso = new Date().toISOString();
  return {
    ...m,
    streaming: false,
    ...(stampEndedAt && m.streaming && !m.endedAt ? { endedAt: nowIso } : {}),
    toolCalls: hasRunningTools
      ? m.toolCalls.map((t) =>
          t.status === "running" || t.status === "pending" ? { ...t, status: "error" as const } : t,
        )
      : m.toolCalls,
    ...(hasOpenThoughts && m.thoughts
      ? {
          thoughts: m.thoughts.map((t) =>
            t.done
              ? t
              : { ...t, done: true, ...(stampEndedAt && t.startedAt && !t.endedAt ? { endedAt: nowIso } : {}) },
          ),
        }
      : {}),
    ...(hasActivePlan && m.plan
      ? {
          plan: {
            ...m.plan,
            entries: m.plan.entries.map((e) =>
              e.status === "in_progress"
                ? { ...e, status: interrupted || m.interrupted ? ("failed" as const) : ("completed" as const) }
                : e,
            ),
          },
        }
      : {}),
  };
}

function sanitizeMessagesForStatus(
  messages: ChatSessionState["messages"],
  status: ChatSessionStatus,
): ChatSessionState["messages"] {
  if (status === "running" || status === "waiting_permission" || status === "waiting_for_quota") return messages;
  return messages.map((m) => finalizeClientMessage(m, status === "error", false));
}

export function mergeNewerSessionSnapshot(
  prev: Record<string, ClientChatSessionState>,
  incoming: ChatSessionState,
  options: { isSummary?: boolean } = {},
): Record<string, ClientChatSessionState> {
  const existing = prev[incoming.sessionId];
  const existingRev = existing?.revision ?? 0;
  const incomingRev = incoming.revision ?? 0;

  if (options.isSummary) {
    if (existing && existingRev > incomingRev) {
      return prev;
    }
    if (!existing) {
      return {
        ...prev,
        [incoming.sessionId]: {
          ...incoming,
          messagesStale: true,
          pendingEvents: [],
        },
      };
    }
    const movedAhead = incomingRev > existingRev;
    const stale = movedAhead || Boolean(existing.messagesStale) || existing.messages.length === 0;
    const keepsMessages = existing.messages.length > 0 && incoming.messages.length === 0;
    const visual = keepsMessages
      ? {
          messages: sanitizeMessagesForStatus(existing.messages, incoming.status),
          hasOlderMessages: existing.hasOlderMessages,
          transcriptTruncated: existing.transcriptTruncated,
        }
      : {};
    return {
      ...prev,
      [incoming.sessionId]: {
        ...incoming,
        ...visual,
        messagesStale: stale,
        pendingEvents: stale ? (movedAhead ? [] : existing.pendingEvents ?? []) : undefined,
      },
    };
  }

  // Non-summary full snapshot (HTTP fetchChatSession or WS chat_session_updated).
  if (existing && existingRev > incomingRev) {
    return prev;
  }

  const buffered = existing?.messagesStale ? (existing.pendingEvents ?? []) : [];
  const merged = keepOlderMessages(existing, incoming);
  let nextMap: Record<string, ClientChatSessionState> = {
    ...prev,
    [incoming.sessionId]: {
      ...merged,
      messages: sanitizeMessagesForStatus(merged.messages, merged.status),
      // A steer is inserted before the same reply. Its ID alone cannot prove
      // that the cached messages immediately before it are still current.
      promptAnchor: incoming.hasOlderMessages && incoming.messages[0]?.role === "assistant"
        && !incoming.messages.some(m => m.role === "user")
        ? { sessionId: incoming.sessionId, id: incoming.messages[0].id }
        : undefined,
      messagesStale: false,
      pendingEvents: undefined,
    },
  };
  for (const ev of buffered) {
    nextMap = applyChatWsEvent(nextMap, ev);
  }
  return nextMap;
}

export function replaceSessionsForBootChange(
  incoming: readonly ChatSessionState[],
  prev?: Record<string, ClientChatSessionState>,
  preserveSessionId?: string | null,
): Record<string, ClientChatSessionState> {
  const next: Record<string, ClientChatSessionState> = {};
  for (const session of incoming) {
    next[session.sessionId] = {
      ...session,
      messagesStale: true,
      pendingEvents: [],
    };
  }
  // Keep an active unpersisted imported session shell mounted at revision 0 while re-hydrating
  // so WorkspaceWorkbench does not flash/unmount across a daemon restart.
  if (preserveSessionId && !next[preserveSessionId] && prev?.[preserveSessionId]) {
    const kept = prev[preserveSessionId]!;
    next[preserveSessionId] = {
      ...kept,
      revision: 0,
      status: "idle",
      activeTurnId: null,
      pendingPermissions: [],
      quotaWait: null,
      messages: sanitizeMessagesForStatus(kept.messages, "idle"),
      messagesStale: true,
      pendingEvents: [],
    };
  }
  return next;
}

export interface UnifiedSidebarSession {
  id: string;
  workspaceId: string;
  projectId: string | null;
  provider: ChatSessionProvider;
  title: string;
  cwd: string;
  updatedAt: string;
  isImported: boolean;
  status: ChatSessionStatus;
  pendingPermissionCount: number;
  sidebarOutcome?: ChatSessionState["sidebarOutcome"];
  /** The chat whose agent started this one. */
  parentId?: string;
}

const ROW_FIELDS = [
  "sessionId", "workspaceId", "projectId", "parentSessionId", "provider", "title", "cwd", "status",
  "sidebarOutcome", "pendingPermissions", "loopPause", "createdAt", "updatedAt", "importedAt", "archivedAt", "forkedFrom", "sideChat",
] as const satisfies readonly (keyof ChatSessionState)[];

export type ListedChat = Pick<ChatSessionState, (typeof ROW_FIELDS)[number]>;

/**
 * What the lists show of each chat. Returns `known` when nothing of that changed, as while a reply
 * streams, so that the lists are not worked out again.
 */
export function listedChats(
  known: Readonly<Record<string, ListedChat>>,
  chats: Readonly<Record<string, ClientChatSessionState>>,
): Readonly<Record<string, ListedChat>> {
  const ids = Object.keys(chats);
  const same = ids.length === Object.keys(known).length && ids.every((id) => {
    const before = known[id];
    const now = chats[id]!;
    return before !== undefined && (before === now || ROW_FIELDS.every((field) => before[field] === now[field]));
  });
  return same ? known : chats;
}

export function sidebarStatus(
  session: Pick<UnifiedSidebarSession, "status" | "sidebarOutcome" | "pendingPermissionCount"> & { archivedAt?: string | null },
): WorkspaceStatus {
  if (session.pendingPermissionCount || session.status === "waiting_permission") return "needs_input";
  if (session.status === "waiting_for_quota") return "waiting";
  if (session.status === "running") return "active";
  if (session.status === "error") return "failed";
  // Protocol keeps sidebarOutcome "waiting" for background subagents; show it as Running unless archived.
  if (session.sidebarOutcome === "waiting") return session.archivedAt ? "idle" : "active";
  return session.sidebarOutcome ?? "idle";
}

export function applyChatWsEvent(
  prev: Record<string, ClientChatSessionState>,
  event: ChatWsEvent,
): Record<string, ClientChatSessionState> {
  if (event.type === "chat_session_updated") {
    return mergeNewerSessionSnapshot(prev, event.session);
  }

  const targetSessionId =
    event.type === "chat_permission_requested" ? event.permission.sessionId : event.sessionId;
  const sess = prev[targetSessionId];
  if (!sess) return prev;

  // Apply permission and loop-pause changes immediately even to an unopened chat. Keep
  // its hello revision and queue the event for replay after hydration.
  let visible = sess;
  if (
    event.type === "chat_permission_requested" ||
    event.type === "chat_permission_resolved" ||
    event.type === "chat_loop_paused" ||
    event.type === "chat_loop_resolved"
  ) {
    if (event.revision !== undefined && event.revision < sess.revision) return prev;
    if (event.type === "chat_permission_requested") {
      const pending = sess.pendingPermissions;
      visible = {
        ...sess,
        status: "waiting_permission",
        pendingPermissions: pending.some(p => p.id === event.permission.id)
          ? pending : [...pending, event.permission],
      };
    } else if (event.type === "chat_permission_resolved") {
      const pending = sess.pendingPermissions;
      const remaining = pending.filter(p => p.id !== event.permissionId);
      visible = {
        ...sess,
        pendingPermissions: remaining,
        status: !remaining.length && sess.status === "waiting_permission" ? "running" : sess.status,
      };
    } else if (event.type === "chat_loop_paused") {
      visible = {
        ...sess,
        loopPause: event.pause,
        sidebarOutcome: "needs_input",
      };
    } else {
      const cleared = !sess.loopPause || sess.loopPause.id === event.pauseId;
      visible = {
        ...sess,
        loopPause: cleared ? null : sess.loopPause,
        sidebarOutcome:
          cleared && sess.sidebarOutcome === "needs_input" && !sess.pendingPermissions.length
            ? undefined
            : sess.sidebarOutcome,
      };
    }
    if (!sess.messagesStale) {
      return { ...prev, [targetSessionId]: { ...visible, revision: event.revision ?? sess.revision } };
    }
  }

  if (sess.messagesStale) {
    const queued = sess.pendingEvents ?? [];
    const nextQueued =
      queued.length >= MAX_PENDING_STALE_EVENTS
        ? [...queued.slice(-(MAX_PENDING_STALE_EVENTS - 1)), event]
        : [...queued, event];
    return {
      ...prev,
      [sess.sessionId]: {
        ...visible,
        pendingEvents: nextQueued,
      },
    };
  }

  if (event.type === "chat_turn_delta") {
    // Reject equal-or-older revisions for deltas so an HTTP snapshot that already contains this delta
    // never has the same text appended a second time.
    if (event.revision !== undefined && event.revision <= (sess.revision ?? 0)) {
      return prev;
    }
    // Never advance revision on an unhydrated stub whose message list lacks event.messageId;
    // otherwise live deltas could out-revision and lock out the in-flight HTTP hydration.
    if (!sess.messages.some((m) => m.id === event.messageId)) {
      return prev;
    }
    const nextRevision = Math.max(sess.revision ?? 0, event.revision ?? (sess.revision ?? 0));
    const messages = sess.messages.map((m) =>
      m.id === event.messageId ? { ...m, text: m.text + event.delta, streaming: true } : m,
    );
    return {
      ...prev,
      [sess.sessionId]: { ...sess, revision: nextRevision, messages },
    };
  }
  if (event.revision !== undefined && event.revision < (sess.revision ?? 0)) {
    return prev;
  }
  const nextRevision = Math.max(sess.revision ?? 0, event.revision ?? (sess.revision ?? 0));

  if (event.type === "chat_context_updated") {
    if (event.turnId !== sess.activeTurnId) return prev;
    return {
      ...prev,
      [sess.sessionId]: { ...sess, revision: nextRevision, contextUsage: event.usage ?? undefined },
    };
  }
  if (event.type === "chat_tool_call") {
    if (!sess.messages.some((m) => m.id === event.messageId)) {
      return prev;
    }
    const messages = sess.messages.map((m) => {
      if (m.id !== event.messageId) return m;
      const idx = m.toolCalls.findIndex((t) => t.id === event.toolCall.id);
      const toolCalls =
        idx === -1
          ? [...m.toolCalls, event.toolCall]
          : m.toolCalls.map((t, i) => (i === idx ? { ...t, ...event.toolCall } : t));
      return { ...m, toolCalls };
    });
    return {
      ...prev,
      [sess.sessionId]: { ...sess, revision: nextRevision, messages },
    };
  }
  if (event.type === "chat_thought") {
    if (!sess.messages.some((m) => m.id === event.messageId)) {
      return prev;
    }
    const messages = sess.messages.map((m) => {
      if (m.id !== event.messageId) return m;
      const existing = m.thoughts ?? [];
      const idx = existing.findIndex((t) => t.id === event.thought.id);
      const thoughts =
        idx === -1
          ? [...existing, event.thought]
          : existing.map((t, i) => (i === idx ? { ...t, ...event.thought } : t));
      return { ...m, thoughts };
    });
    return {
      ...prev,
      [sess.sessionId]: { ...sess, revision: nextRevision, messages },
    };
  }
  if (event.type === "chat_plan") {
    if (!sess.messages.some((m) => m.id === event.messageId)) {
      return prev;
    }
    const messages = sess.messages.map((m) =>
      m.id === event.messageId ? { ...m, plan: event.plan } : m,
    );
    const nextGoal = event.plan.entries.length
      ? {
          ...(sess.sessionGoal?.goal ? { goal: sess.sessionGoal.goal } : {}),
          ...(sess.sessionGoal?.planDocument ? { planDocument: sess.sessionGoal.planDocument } : {}),
          steps: event.plan.entries.map((entry) => ({ ...entry })),
          reviewStatus:
            sess.sessionGoal?.reviewStatus === "revision_requested"
              ? ("pending" as const)
              : (sess.sessionGoal?.reviewStatus ?? ("pending" as const)),
          ...(sess.sessionGoal?.reviewStatus === "revision_requested"
            ? {}
            : sess.sessionGoal?.reviewNote
              ? { reviewNote: sess.sessionGoal.reviewNote }
              : {}),
          updatedBy: "agent" as const,
          updatedAt: new Date().toISOString(),
        }
      : sess.sessionGoal;
    return {
      ...prev,
      [sess.sessionId]: {
        ...sess,
        revision: nextRevision,
        messages,
        ...(nextGoal ? { sessionGoal: nextGoal } : {}),
      },
    };
  }

  if (event.type === "chat_turn_finished") {
    const interrupted = event.status === "error" || event.status === "cancelled";
    const messages = sess.messages.map((m) => finalizeClientMessage(m, interrupted, true));
    return {
      ...prev,
      [sess.sessionId]: {
        ...sess,
        revision: nextRevision,
        status: event.status === "error" ? "error" : "idle",
        activeTurnId: null,
        pendingPermissions: [],
        quotaWait: null,
        error: event.error ?? null,
        messages,
      },
    };
  }

  return prev;
}

/**
 * With `openKnown`, every imported session that is not archived is in the list, so an imported chat
 * without a record is an archived one that was left out.
 */
export function mergeSidebarSessions(
  importedSessions: readonly ImportedSessionRecord[],
  liveSessions: readonly ListedChat[],
  openKnown = false,
): UnifiedSidebarSession[] {
  const byId = new Map<string, UnifiedSidebarSession>();
  const archivedIds = new Set<string>();

  for (const imp of importedSessions) {
    if (imp.archivedAt !== null) {
      archivedIds.add(imp.id);
      continue;
    }
    byId.set(imp.id, {
      id: imp.id,
      workspaceId: imp.workspaceId,
      projectId: imp.workspaceId,
      provider: imp.provider,
      title: imp.title,
      cwd: imp.cwd,
      updatedAt: imp.updatedAt,
      isImported: true,
      status: "idle",
      pendingPermissionCount: 0,
    });
  }

  for (const live of liveSessions) {
    if (archivedIds.has(live.sessionId) || live.archivedAt) continue;
    const existing = byId.get(live.sessionId);
    if (openKnown && live.importedAt && !existing) continue;
    byId.set(live.sessionId, {
      id: live.sessionId,
      workspaceId: live.workspaceId,
      projectId: live.projectId === undefined ? live.workspaceId : live.projectId,
      provider: live.provider,
      title: live.title,
      cwd: live.cwd,
      updatedAt: live.updatedAt,
      isImported: existing?.isImported ?? false,
      status: live.status,
      sidebarOutcome: live.sidebarOutcome,
      pendingPermissionCount: live.pendingPermissions.length,
      parentId: live.parentSessionId,
    });
  }

  return [...byId.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export function groupUnifiedSessionsByWorkspace(
  workspaces: readonly WorkspaceRecord[],
  sessions: readonly UnifiedSidebarSession[],
  searchQuery: string,
): Array<{ workspace: WorkspaceRecord; sessions: UnifiedSidebarSession[] }> {
  const query = searchQuery.trim().toLowerCase();
  const filtered = sessions.filter((s) => {
    if (!query) return true;
    const haystack = `${s.title} ${s.cwd} ${s.provider}`.toLowerCase();
    return haystack.includes(query);
  });

  const byWs = new Map<string, UnifiedSidebarSession[]>();
  for (const s of filtered) {
    const bucket = byWs.get(s.workspaceId) ?? [];
    bucket.push(s);
    byWs.set(s.workspaceId, bucket);
  }

  const groups: Array<{ workspace: WorkspaceRecord; sessions: UnifiedSidebarSession[] }> = [];
  for (const ws of workspaces) {
    const wsSessions = (byWs.get(ws.id) ?? []).sort(
      (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );
    if (query && wsSessions.length === 0 && !ws.name.toLowerCase().includes(query)) continue;
    groups.push({ workspace: ws, sessions: wsSessions });
  }

  groups.sort((a, b) => {
    const aTime = a.sessions[0]
      ? Date.parse(a.sessions[0].updatedAt)
      : Date.parse(a.workspace.updatedAt);
    const bTime = b.sessions[0]
      ? Date.parse(b.sessions[0].updatedAt)
      : Date.parse(b.workspace.updatedAt);
    return bTime - aTime;
  });

  return groups;
}
