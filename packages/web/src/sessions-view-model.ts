import type {
  ImportedSessionRecord,
  NativeSessionCountsByProvider,
  NativeSessionProvider,
  WorkspaceRecord,
} from "@gomsoon/protocol";

export interface ProviderDisplayMeta {
  label: string;
  short: string;
  accent: string;
  badgeBg: string;
}

export const PROVIDER_DISPLAY: Record<NativeSessionProvider, ProviderDisplayMeta> = {
  claude: {
    label: "Claude Code",
    short: "CL",
    accent: "#e59a4b",
    badgeBg: "rgba(229, 154, 75, 0.16)",
  },
  codex: {
    label: "Codex",
    short: "CX",
    accent: "#60a5fa",
    badgeBg: "rgba(96, 165, 250, 0.16)",
  },
  antigravity: {
    label: "Antigravity",
    short: "AG",
    accent: "#34d399",
    badgeBg: "rgba(52, 211, 153, 0.16)",
  },
};

export interface WorkspaceSessionGroup {
  workspace: WorkspaceRecord;
  sessions: ImportedSessionRecord[];
}

export function sumPendingActiveSessions(counts: NativeSessionCountsByProvider): number {
  return counts.claude + counts.codex + counts.antigravity;
}

export function groupSessionsByWorkspace(
  workspaces: readonly WorkspaceRecord[],
  sessions: readonly ImportedSessionRecord[],
  searchQuery: string,
  options?: { includeArchived?: boolean },
): WorkspaceSessionGroup[] {
  const query = searchQuery.trim().toLowerCase();
  const includeArchived = options?.includeArchived ?? false;
  const activeSessions = sessions.filter((s) => {
    if (!includeArchived && s.archivedAt !== null) return false;
    if (!query) return true;
    const haystack =
      `${s.title} ${s.firstPromptPreview ?? ""} ${s.cwd} ${PROVIDER_DISPLAY[s.provider].label}`.toLowerCase();
    return haystack.includes(query);
  });

  const byWs = new Map<string, ImportedSessionRecord[]>();
  for (const session of activeSessions) {
    const bucket = byWs.get(session.workspaceId) ?? [];
    bucket.push(session);
    byWs.set(session.workspaceId, bucket);
  }

  const groups: WorkspaceSessionGroup[] = [];
  for (const workspace of workspaces) {
    const wsSessions = (byWs.get(workspace.id) ?? []).sort(
      (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );
    if (query && wsSessions.length === 0) continue;
    groups.push({ workspace, sessions: wsSessions });
  }

  groups.sort((a, b) => {
    const aTime = a.sessions[0] ? Date.parse(a.sessions[0].updatedAt) : Date.parse(a.workspace.updatedAt);
    const bTime = b.sessions[0] ? Date.parse(b.sessions[0].updatedAt) : Date.parse(b.workspace.updatedAt);
    return bTime - aTime;
  });

  return groups;
}

export function buildBulkImportSummary(input: {
  importedCount: number;
  skippedAlreadyImportedCount: number;
  workspacesCreated: number;
  failedCount: number;
}): string {
  const parts: string[] = [];
  if (input.importedCount === 0) {
    parts.push("All active sessions are already imported");
  } else {
    parts.push(
      `Imported ${input.importedCount} active ${input.importedCount === 1 ? "session" : "sessions"}`,
    );
  }
  if (input.workspacesCreated > 0) {
    parts.push(
      `${input.workspacesCreated} new ${input.workspacesCreated === 1 ? "workspace" : "workspaces"}`,
    );
  }
  if (input.skippedAlreadyImportedCount > 0) {
    parts.push(`${input.skippedAlreadyImportedCount} already imported skipped`);
  }
  if (input.failedCount > 0) {
    parts.push(`${input.failedCount} failed`);
  }
  return parts.join(" · ");
}

export function formatRelativeTime(isoDate: string, nowMs = Date.now()): string {
  const ts = Date.parse(isoDate);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(ts).toLocaleDateString();
}
