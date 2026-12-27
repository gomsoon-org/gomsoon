import type {
  ProjectSummary,
  SidebarCatalog,
  SidebarState,
  SidebarStatePatch,
  WorkspaceSummary,
} from "./index.js";

/**
 * Drops blank keys and duplicates while preserving each key's exact spelling
 * (e.g., keys derived from paths with trailing spaces).
 */
export function dedupeKeys(keys: readonly string[]): string[] {
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const key of keys) {
    if (!key.trim() || seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(key);
  }
  return deduped;
}

/**
 * Merges newly ordered visible keys ahead of any hidden/unlisted keys while
 * keeping hidden keys in their previous relative order.
 */
export function mergeWithRemainder(
  currentOrder: readonly string[],
  reorderedVisibleKeys: readonly string[],
): string[] {
  const normalizedVisible = dedupeKeys(reorderedVisibleKeys);
  const visibleSet = new Set(normalizedVisible);
  const remainder = dedupeKeys(currentOrder).filter((key) => !visibleSet.has(key));
  return [...normalizedVisible, ...remainder];
}

export function hasVisibleOrderChanged(
  currentOrder: readonly string[],
  reorderedVisibleKeys: readonly string[],
): boolean {
  const normalizedVisible = dedupeKeys(reorderedVisibleKeys);
  const visibleSet = new Set(normalizedVisible);
  const currentVisible = dedupeKeys(currentOrder).filter((key) => visibleSet.has(key));
  if (currentVisible.length !== normalizedVisible.length) {
    return true;
  }
  return normalizedVisible.some((key, index) => currentVisible[index] !== key);
}

/**
 * Applies a stored order to items without dropping or displacing newly added
 * items that do not appear in storedOrder yet.
 */
export function applyStoredOrdering<T>(
  items: readonly T[],
  storedOrder: readonly string[],
  getKey: (item: T) => string,
): T[] {
  if (items.length <= 1 || storedOrder.length === 0) {
    return [...items];
  }

  const itemByKey = new Map<string, T>();
  for (const item of items) {
    itemByKey.set(getKey(item), item);
  }

  const prunedOrder: string[] = [];
  const seen = new Set<string>();
  for (const key of storedOrder) {
    if (!itemByKey.has(key) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    prunedOrder.push(key);
  }

  if (prunedOrder.length === 0) {
    return [...items];
  }

  const orderedSet = new Set(prunedOrder);
  const ordered: T[] = [];
  let orderedIndex = 0;

  for (const item of items) {
    const key = getKey(item);
    if (!orderedSet.has(key)) {
      ordered.push(item);
      continue;
    }
    const targetKey = prunedOrder[orderedIndex] ?? key;
    orderedIndex += 1;
    ordered.push(itemByKey.get(targetKey) ?? item);
  }

  return ordered;
}

/**
 * Merges a partial SidebarStatePatch into the current authoritative state
 * (deep-merging visibility and per-project workspace orders) and increments version.
 */
export function mergeSidebarStatePatch(
  current: SidebarState,
  patch: SidebarStatePatch,
  nowIso: string = new Date().toISOString(),
): SidebarState {
  const nextWorkspaceOrderByProject: Record<string, string[]> = {
    ...current.workspaceOrderByProject,
  };
  if (patch.workspaceOrderByProject) {
    for (const [projectId, order] of Object.entries(patch.workspaceOrderByProject)) {
      if (!projectId.trim()) continue;
      nextWorkspaceOrderByProject[projectId] = dedupeKeys(order);
    }
  }

  return {
    version: current.version + 1,
    projectOrder:
      patch.projectOrder !== undefined ? dedupeKeys(patch.projectOrder) : [...current.projectOrder],
    workspaceOrderByProject: nextWorkspaceOrderByProject,
    pinnedWorkspaceIds:
      patch.pinnedWorkspaceIds !== undefined
        ? dedupeKeys(patch.pinnedWorkspaceIds)
        : [...current.pinnedWorkspaceIds],
    workspaceSort: patch.workspaceSort ?? current.workspaceSort,
    visibility: {
      ...current.visibility,
      ...(patch.visibility ?? {}),
    },
    updatedAt: nowIso,
  };
}

/**
 * Accepts incoming server sidebar state only when it is at least as new as
 * local state (or when force=true on initial connect / explicit resync).
 */
export function applyIncomingSidebarState(
  current: SidebarState | null,
  incoming: SidebarState,
  options?: { force?: boolean },
): SidebarState {
  if (!current || options?.force) {
    return incoming;
  }
  if (incoming.version < current.version) {
    return current;
  }
  return incoming;
}

export interface ProjectedProjectGroup {
  project: ProjectSummary;
  workspaces: WorkspaceSummary[];
  totalCount: number;
}

// Project IDs are workspace IDs. Reserve a separate ordering bucket for unassigned chats.
export const RECENTS_ORDER_KEY = "sidebar:recents";

export interface ProjectedSidebarView {
  recents: Pick<ProjectedProjectGroup, "workspaces" | "totalCount">;
  pinnedWorkspaces: WorkspaceSummary[];
  projectGroups: ProjectedProjectGroup[];
}

function compareByTimestampDesc(aIso: string, bIso: string, aId: string, bId: string): number {
  const diff = Date.parse(bIso) - Date.parse(aIso);
  if (Number.isFinite(diff) && diff !== 0) {
    return diff;
  }
  return aId.localeCompare(bId);
}

export function sortWorkspaceSummaries(
  workspaces: readonly WorkspaceSummary[],
  sort: SidebarState["workspaceSort"],
  storedOrder: readonly string[] = [],
): WorkspaceSummary[] {
  if (sort === "manual") {
    return applyStoredOrdering(workspaces, storedOrder, (ws) => ws.id);
  }
  if (sort === "created") {
    return [...workspaces].sort((a, b) =>
      compareByTimestampDesc(a.createdAt, b.createdAt, a.id, b.id),
    );
  }
  return [...workspaces].sort((a, b) =>
    compareByTimestampDesc(a.updatedAt, b.updatedAt, a.id, b.id),
  );
}

/**
 * Projects a catalog + SidebarState into pinned workspaces and ordered project groups.
 * Pinned workspaces also stay visible in their original project or Recents list.
 */
export function projectSidebarView(
  catalog: SidebarCatalog,
  state: SidebarState,
): ProjectedSidebarView {
  const visibleWorkspaces = catalog.workspaces.filter(
    (ws) => state.visibility.showArchived || !ws.archived,
  );
  const pinnedSet = new Set(state.pinnedWorkspaceIds);

  const pinnedCandidates = visibleWorkspaces.filter((ws) => pinnedSet.has(ws.id));
  const pinnedWorkspaces = applyStoredOrdering(
    pinnedCandidates,
    state.pinnedWorkspaceIds,
    (ws) => ws.id,
  );

  const orderedProjects = applyStoredOrdering(
    catalog.projects,
    state.projectOrder,
    (project) => project.id,
  );

  function groupFor(projectId: string | null) {
    const projectWorkspaces = visibleWorkspaces.filter((ws) => ws.projectId === projectId);
    const ordered = sortWorkspaceSummaries(
      projectWorkspaces,
      state.workspaceSort,
      state.workspaceOrderByProject[projectId ?? RECENTS_ORDER_KEY] ?? [],
    );

    return { workspaces: ordered, totalCount: projectWorkspaces.length };
  }

  const allGroups = orderedProjects.map(project => ({ project, ...groupFor(project.id) }));

  const projectGroups = state.visibility.showEmptyProjects
    ? allGroups
    : allGroups.filter((group) => group.totalCount > 0);

  return {
    pinnedWorkspaces,
    recents: groupFor(null),
    projectGroups,
  };
}
