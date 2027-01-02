import type { ChatToolCall, WorkspaceStatus } from "@gomsoon/protocol";
import { sidebarStatus, type UnifiedSidebarSession } from "../workspace-state";

export function isSubagentSession(
  session: { parentSessionId?: string | null; parentId?: string | null },
): boolean {
  return Boolean(session.parentSessionId || session.parentId);
}

/** Collects all non-side-chat descendants of rootId in stable creation order. */
export function collectSubagentTree<
  T extends { sessionId: string; parentSessionId?: string; sideChat?: unknown; createdAt?: string; updatedAt: string },
>(sessions: readonly T[], rootId: string): T[] {
  const byParent = new Map<string, T[]>();
  for (const session of sessions) {
    if (!session.parentSessionId || session.sideChat) continue;
    const list = byParent.get(session.parentSessionId);
    if (list) list.push(session);
    else byParent.set(session.parentSessionId, [session]);
  }
  const result: T[] = [];
  const seen = new Set<string>([rootId]);
  const visit = (parentId: string) => {
    const children = byParent.get(parentId);
    if (!children) return;
    children.sort((a, b) => Date.parse(a.createdAt ?? a.updatedAt) - Date.parse(b.createdAt ?? b.updatedAt));
    for (const child of children) {
      if (seen.has(child.sessionId)) continue;
      seen.add(child.sessionId);
      result.push(child);
      visit(child.sessionId);
    }
  };
  visit(rootId);
  return result;
}

/**
 * Computes the sidebar status for a top-level chat, escalating descendant
 * states in priority order: needs_input > own failed > active running work
 * (preserving own waiting) > child failed > own waiting > awaiting child > own status.
 */
export function escalateSidebarStatus(
  session: Pick<UnifiedSidebarSession, "status" | "sidebarOutcome" | "pendingPermissionCount">,
  descendants: readonly Pick<UnifiedSidebarSession, "status" | "sidebarOutcome" | "pendingPermissionCount">[],
): WorkspaceStatus {
  const own = sidebarStatus(session);
  if (own === "needs_input") return "needs_input";
  let childFailed = false;
  let childRunning = false;
  let childActive = false;
  for (const child of descendants) {
    const status = sidebarStatus(child);
    if (status === "needs_input") return "needs_input";
    if (status === "failed") childFailed = true;
    if (child.status === "running") childRunning = true;
    if (status === "active") childActive = true;
  }
  if (own === "failed") return "failed";
  if (session.status === "running" || childRunning) {
    return own === "waiting" ? "waiting" : "active";
  }
  if (childFailed) return "failed";
  if (own === "waiting") return "waiting";
  if (childActive) return "active";
  return own;
}

/** Walks parentSessionId links to the top-level ancestor, or null if already top-level. */
export function rootParentId(
  sessions: Record<string, { sessionId: string; parentSessionId?: string } | undefined>,
  id: string,
): string | null {
  const start = sessions[id];
  if (!start?.parentSessionId) return null;
  const seen = new Set<string>([id]);
  let current = start.parentSessionId;
  while (current) {
    if (seen.has(current)) return current;
    seen.add(current);
    const next = sessions[current]?.parentSessionId;
    if (!next || seen.has(next)) return current;
    current = next;
  }
  return start.parentSessionId;
}

const AGENT_ID_TOOLS = /(^|[/:_])(create_agent|send_agent_message|get_agent_status|get_agent_activity|cancel_agent|archive_agent)$/i;

function parseAgentId(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { agentId?: unknown };
      if (typeof parsed.agentId === "string" && parsed.agentId.trim()) return parsed.agentId.trim();
    } catch {
      // Fall through to regex extraction for truncated JSON previews.
    }
  }
  const match = trimmed.match(/"agentId"\s*:\s*"([^"]+)"/);
  return match?.[1] ?? null;
}

/** Extracts the referenced subagent session ID from an agent-tool call, if present. */
export function extractToolSubagentId(call: Pick<ChatToolCall, "name" | "input" | "output">): string | null {
  if (!AGENT_ID_TOOLS.test(call.name.trim())) return null;
  return parseAgentId(call.output) ?? parseAgentId(call.input);
}
