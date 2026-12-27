import {
  RECENTS_ORDER_KEY,
  hasVisibleOrderChanged,
  mergeSidebarStatePatch,
  mergeWithRemainder,
  type ProjectedSidebarView,
  type SidebarCatalog,
  type SidebarState,
  type SidebarStatePatch,
  type SidebarVisibility,
  type SidebarWorkspaceSort,
} from "@gomsoon/protocol";

export interface DaemonEndpoints {
  httpBase: string;
  wsUrl: string;
}

export interface LocationLike {
  protocol: string;
  host: string;
  search: string;
}

const DEFAULT_DAEMON_HTTP = "http://127.0.0.1:7420";
const DEFAULT_DAEMON_WS = "ws://127.0.0.1:7420/ws";

function parseExplicitBase(rawBase: string): DaemonEndpoints | null {
  const trimmed = rawBase.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    const wsProtocol = url.protocol === "https:" ? "wss:" : "ws:";
    const basePath = url.pathname.replace(/\/+$/, "");
    return {
      httpBase: `${url.origin}${basePath}`,
      wsUrl: `${wsProtocol}//${url.host}${basePath}/ws`,
    };
  } catch {
    return null;
  }
}

export function resolveDaemonEndpoints(
  rawBase?: string,
  locationLike?: LocationLike,
): DaemonEndpoints {
  if (rawBase && rawBase.trim()) {
    return parseExplicitBase(rawBase) ?? {
      httpBase: DEFAULT_DAEMON_HTTP,
      wsUrl: DEFAULT_DAEMON_WS,
    };
  }

  const loc = locationLike ?? (typeof window !== "undefined" ? window.location : undefined);
  if (loc) {
    const params = new URLSearchParams(loc.search);
    const fromQuery = params.get("daemon");
    if (fromQuery) {
      const parsed = parseExplicitBase(fromQuery);
      if (parsed) return parsed;
    }

    // Electron (`file://`) and Capacitor (`capacitor://`) load bundled assets without an HTTP proxy
    if (
      (loc.protocol === "http:" || loc.protocol === "https:") &&
      loc.host &&
      loc.host !== "localhost"
    ) {
      const wsProtocol = loc.protocol === "https:" ? "wss:" : "ws:";
      return {
        httpBase: "",
        wsUrl: `${wsProtocol}//${loc.host}/ws`,
      };
    }

    // Local dev browser on localhost:<port> (e.g. Vite proxy); bare `https://localhost` is Capacitor
    if (loc.protocol === "http:" && loc.host.startsWith("localhost:")) {
      return {
        httpBase: "",
        wsUrl: `ws://${loc.host}/ws`,
      };
    }
  }

  return {
    httpBase: DEFAULT_DAEMON_HTTP,
    wsUrl: DEFAULT_DAEMON_WS,
  };
}

/**
 * Applies pending optimistic patches on top of authoritative server state while
 * keeping the authoritative server version untouched (preventing optimistic
 * version inflation from colliding with or masking real server broadcasts).
 */
export function computeEffectiveSidebarState(
  authoritative: SidebarState,
  pendingPatches: ReadonlyArray<{ id: number; patch: SidebarStatePatch }>,
): SidebarState {
  if (pendingPatches.length === 0) return authoritative;
  let merged = authoritative;
  for (const entry of pendingPatches) {
    merged = mergeSidebarStatePatch(merged, entry.patch, authoritative.updatedAt);
  }
  return {
    ...merged,
    version: authoritative.version,
  };
}

export function buildReorderProjectsPatch(
  state: SidebarState,
  reorderedVisibleProjectIds: readonly string[],
): SidebarStatePatch | null {
  if (!hasVisibleOrderChanged(state.projectOrder, reorderedVisibleProjectIds)) {
    return null;
  }
  return {
    projectOrder: mergeWithRemainder(state.projectOrder, reorderedVisibleProjectIds),
  };
}

export function buildReorderPinnedPatch(
  state: SidebarState,
  reorderedVisiblePinnedIds: readonly string[],
): SidebarStatePatch | null {
  if (!hasVisibleOrderChanged(state.pinnedWorkspaceIds, reorderedVisiblePinnedIds)) {
    return null;
  }
  return {
    pinnedWorkspaceIds: mergeWithRemainder(state.pinnedWorkspaceIds, reorderedVisiblePinnedIds),
  };
}

export function buildReorderProjectWorkspacesPatch(
  state: SidebarState,
  projectId: string,
  reorderedVisibleWorkspaceIds: readonly string[],
): SidebarStatePatch | null {
  const current = state.workspaceOrderByProject[projectId] ?? [];
  if (!hasVisibleOrderChanged(current, reorderedVisibleWorkspaceIds)) {
    return null;
  }
  return {
    workspaceOrderByProject: {
      [projectId]: mergeWithRemainder(current, reorderedVisibleWorkspaceIds),
    },
  };
}

export function buildPinTogglePatch(state: SidebarState, workspaceId: string): SidebarStatePatch {
  if (state.pinnedWorkspaceIds.includes(workspaceId)) {
    return {
      pinnedWorkspaceIds: state.pinnedWorkspaceIds.filter((id) => id !== workspaceId),
    };
  }
  return {
    pinnedWorkspaceIds: [workspaceId, ...state.pinnedWorkspaceIds],
  };
}

export function buildSortChangePatch(
  state: SidebarState,
  nextSort: SidebarWorkspaceSort,
  projected: ProjectedSidebarView,
  extraVisibleOrders?: Readonly<Record<string, readonly string[]>>,
): SidebarStatePatch {
  if (nextSort !== "manual") {
    return { workspaceSort: nextSort };
  }

  const seeded: Record<string, string[]> = {};
  if (projected.recents.workspaces.length) {
    seeded[RECENTS_ORDER_KEY] = mergeWithRemainder(
      state.workspaceOrderByProject[RECENTS_ORDER_KEY] ?? [],
      projected.recents.workspaces.map(ws => ws.id),
    );
  }
  for (const group of projected.projectGroups) {
    const visibleIds = group.workspaces.map((ws) => ws.id);
    if (visibleIds.length === 0) continue;
    seeded[group.project.id] = mergeWithRemainder(
      state.workspaceOrderByProject[group.project.id] ?? [],
      visibleIds,
    );
  }
  if (extraVisibleOrders) {
    for (const [key, visibleIds] of Object.entries(extraVisibleOrders)) {
      if (visibleIds.length === 0) continue;
      seeded[key] = mergeWithRemainder(
        state.workspaceOrderByProject[key] ?? [],
        visibleIds,
      );
    }
  }

  return Object.keys(seeded).length > 0
    ? { workspaceSort: nextSort, workspaceOrderByProject: seeded }
    : { workspaceSort: nextSort };
}

export function buildVisibilityTogglePatch(
  state: SidebarState,
  key: keyof SidebarVisibility,
): SidebarStatePatch {
  return {
    visibility: {
      [key]: !state.visibility[key],
    },
  };
}

export function formatRelativeAge(isoTimestamp: string, nowMs: number = Date.now()): string {
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h`;
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays}d`;
}

export function createSampleCatalog(nowMs: number = Date.now()): SidebarCatalog {
  const isoAgo = (minutesAgo: number) => new Date(nowMs - minutesAgo * 60_000).toISOString();
  return {
    projects: [
      { id: "proj-gomsoon", name: "gomsoon", path: "~/Desktop/projects/gomsoon", createdAt: isoAgo(2880) },
      { id: "proj-sample", name: "sample-plugin", path: "~/Desktop/projects/sample-plugin", createdAt: isoAgo(2400) },
      { id: "proj-relay", name: "relay-infra", path: "~/Desktop/projects/relay-infra", createdAt: isoAgo(1920) },
      { id: "proj-scratch", name: "empty-sandbox", path: "~/Desktop/projects/empty-sandbox", createdAt: isoAgo(720) },
    ],
    workspaces: [
      {
        id: "ws-sidebar",
        projectId: "proj-gomsoon",
        name: "#3 Sync sidebar order",
        branch: "feat/sidebar-sync-order",
        status: "active",
        archived: false,
        createdAt: isoAgo(1440),
        updatedAt: isoAgo(5),
      },
      {
        id: "ws-providers",
        projectId: "proj-gomsoon",
        name: "#1 CLI provider discovery",
        branch: "feat/provider-adapters",
        status: "needs_input",
        archived: false,
        createdAt: isoAgo(2100),
        updatedAt: isoAgo(20),
      },
      {
        id: "ws-sessions",
        projectId: "proj-gomsoon",
        name: "#2 Native session import",
        branch: "feat/session-import",
        status: "idle",
        archived: false,
        createdAt: isoAgo(90),
        updatedAt: isoAgo(65),
      },
      {
        id: "ws-legacy-init",
        projectId: "proj-gomsoon",
        name: "Initial monorepo setup",
        branch: "chore/init-spec",
        status: "done",
        archived: true,
        createdAt: isoAgo(4320),
        updatedAt: isoAgo(2880),
      },
      {
        id: "ws-badge",
        projectId: "proj-sample",
        name: "Status badge alignment",
        branch: "fix/badge-padding",
        status: "idle",
        archived: false,
        createdAt: isoAgo(1200),
        updatedAt: isoAgo(125),
      },
      {
        id: "ws-e2e",
        projectId: "proj-relay",
        name: "X25519 pairing handshake",
        branch: "feat/relay-e2e",
        status: "active",
        archived: false,
        createdAt: isoAgo(1800),
        updatedAt: isoAgo(10),
      },
      {
        id: "ws-relay-limit",
        projectId: "proj-relay",
        name: "Per-route frame limit",
        branch: "feat/route-limits",
        status: "idle",
        archived: false,
        createdAt: isoAgo(220),
        updatedAt: isoAgo(180),
      },
      {
        id: "ws-old-relay",
        projectId: "proj-relay",
        name: "Prototype echo relay",
        branch: "archive/echo-v0",
        status: "done",
        archived: true,
        createdAt: isoAgo(5760),
        updatedAt: isoAgo(5040),
      },
    ],
  };
}
