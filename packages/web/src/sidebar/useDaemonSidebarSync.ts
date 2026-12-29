import {
  DaemonServerMessageSchema,
  SidebarCatalogSchema,
  SidebarStateSchema,
  applyIncomingSidebarState,
  projectSidebarView,
  type ProjectedSidebarView,
  type SidebarCatalog,
  type SidebarState,
  type SidebarStatePatch,
  type SidebarVisibility,
  type SidebarWorkspaceSort,
} from "@gomsoon/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchSidebarState,
  getActiveRemoteHost,
  patchSidebarState,
  subscribeRemoteConnectionStatus,
  subscribeRemoteHost,
} from "../api";
import {
  buildPinTogglePatch,
  buildReorderPinnedPatch,
  buildReorderProjectWorkspacesPatch,
  buildReorderProjectsPatch,
  buildSortChangePatch,
  buildVisibilityTogglePatch,
  computeEffectiveSidebarState,
  createSampleCatalog,
  resolveDaemonEndpoints,
} from "./sidebarActions";

export type SyncConnectionStatus = "connecting" | "connected" | "reconnecting" | "offline";

export interface SidebarSyncController {
  connectionStatus: SyncConnectionStatus;
  isSaving: boolean;
  errorMessage: string | null;
  dismissError: () => void;
  sidebarState: SidebarState;
  catalog: SidebarCatalog;
  projected: ProjectedSidebarView;
  selectedWorkspaceId: string | null;
  selectWorkspace: (id: string | null) => void;
  togglePin: (workspaceId: string) => void;
  isPinned: (workspaceId: string) => boolean;
  setWorkspaceSort: (
    nextSort: SidebarWorkspaceSort,
    extraVisibleOrders?: Readonly<Record<string, readonly string[]>>,
  ) => void;
  toggleVisibility: (key: keyof SidebarVisibility) => void;
  reorderProjects: (visibleProjectIds: string[]) => void;
  reorderPinned: (visiblePinnedIds: string[]) => void;
  reorderProjectWorkspaces: (projectId: string, visibleWorkspaceIds: string[]) => void;
  loadSampleCatalog: () => Promise<void>;
  applyExternalSidebarState: (next: SidebarState) => void;
  reconnect: () => void;
  announcement: string;
}

interface PendingPatchEntry {
  id: number;
  patch: SidebarStatePatch;
}

const DEFAULT_SIDEBAR_STATE = SidebarStateSchema.parse({});
const EMPTY_CATALOG = SidebarCatalogSchema.parse({});
const MAX_BACKOFF_MS = 8000;

export function useDaemonSidebarSync(
  explicitDaemonBase?: string,
  externalCatalog?: SidebarCatalog,
): SidebarSyncController {
  const endpoints = useMemo(
    () =>
      resolveDaemonEndpoints(
        explicitDaemonBase ??
          (import.meta.env["VITE_DAEMON_URL"] as string | undefined),
      ),
    [explicitDaemonBase],
  );

  const [connectionStatus, setConnectionStatus] = useState<SyncConnectionStatus>("connecting");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [authoritativeState, setAuthoritativeState] = useState<SidebarState>(DEFAULT_SIDEBAR_STATE);
  const [pendingPatches, setPendingPatches] = useState<PendingPatchEntry[]>([]);
  const [catalog, setCatalog] = useState<SidebarCatalog>(EMPTY_CATALOG);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [reconnectToken, setReconnectToken] = useState(0);

  // Set while this client is paired to another Mac; all sidebar traffic then uses the E2EE relay.
  const [remoteHostKey, setRemoteHostKey] = useState<string | null>(
    () => getActiveRemoteHost()?.deviceId ?? null,
  );
  const remoteHostKeyRef = useRef(remoteHostKey);

  const wsRef = useRef<WebSocket | null>(null);
  const backoffRef = useRef(800);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const nextPatchIdRef = useRef(1);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const hasAutoSelectedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Sidebar versions are per host, so start over instead of comparing versions across hosts.
  useEffect(
    () =>
      subscribeRemoteHost((host) => {
        const nextKey = host?.deviceId ?? null;
        if (nextKey === remoteHostKeyRef.current) return;
        remoteHostKeyRef.current = nextKey;
        hasAutoSelectedRef.current = false;
        setRemoteHostKey(nextKey);
        setAuthoritativeState(DEFAULT_SIDEBAR_STATE);
        setPendingPatches([]);
        setCatalog(EMPTY_CATALOG);
        setSelectedWorkspaceId(null);
        setErrorMessage(null);
      }),
    [],
  );

  const sidebarState = useMemo(
    () => computeEffectiveSidebarState(authoritativeState, pendingPatches),
    [authoritativeState, pendingPatches],
  );
  const sidebarStateRef = useRef(sidebarState);
  sidebarStateRef.current = sidebarState;

  const isSaving = pendingPatches.length > 0;

  const fetchSnapshot = useCallback(
    async (options?: { force?: boolean; isCancelled?: () => boolean }) => {
      const hostKey = remoteHostKeyRef.current;
      const isStale = () =>
        !mountedRef.current ||
        Boolean(options?.isCancelled?.()) ||
        remoteHostKeyRef.current !== hostKey;
      try {
        if (hostKey !== null) {
          const remoteState = SidebarStateSchema.safeParse(await fetchSidebarState());
          if (remoteState.success && !isStale()) {
            setAuthoritativeState((prev) =>
              applyIncomingSidebarState(prev, remoteState.data, { force: options?.force }),
            );
          }
          return;
        }
        const [sidebarRes, catalogRes] = await Promise.all([
          fetch(`${endpoints.httpBase}/api/sidebar`),
          fetch(`${endpoints.httpBase}/api/sidebar/catalog`),
        ]);
        if (isStale()) return;
        if (sidebarRes.ok) {
          const parsedSidebar = SidebarStateSchema.safeParse(await sidebarRes.json());
          if (parsedSidebar.success && !isStale()) {
            setAuthoritativeState((prev) =>
              applyIncomingSidebarState(prev, parsedSidebar.data, { force: options?.force }),
            );
          }
        }
        if (catalogRes.ok) {
          const parsedCatalog = SidebarCatalogSchema.safeParse(await catalogRes.json());
          if (parsedCatalog.success && !isStale()) {
            setCatalog(parsedCatalog.data);
          }
        }
      } catch {
        // WebSocket connection loop tracks offline status
      }
    },
    [endpoints.httpBase],
  );

  useEffect(() => {
    if (remoteHostKey !== null) {
      // connectDaemonWs feeds remote sidebar updates in through applyExternalSidebarState.
      return subscribeRemoteConnectionStatus((connected) => {
        setConnectionStatus(connected ? "connected" : "offline");
      });
    }

    let disposed = false;

    const connect = () => {
      if (disposed) return;
      setConnectionStatus((prev) => (prev === "connected" ? "reconnecting" : prev));

      let socket: WebSocket;
      try {
        // The app has its own connection for everything else.
        const url = new URL(endpoints.wsUrl);
        url.searchParams.set("only", "sidebar");
        socket = new WebSocket(url);
      } catch {
        setConnectionStatus("offline");
        return;
      }
      wsRef.current = socket;

      socket.addEventListener("open", () => {
        if (disposed) return;
        backoffRef.current = 800;
        setConnectionStatus("connected");
        setErrorMessage(null);
      });

      socket.addEventListener("message", (event) => {
        // The host can switch before React runs this effect's cleanup.
        if (disposed || remoteHostKeyRef.current !== null) return;
        try {
          const parsed = DaemonServerMessageSchema.safeParse(JSON.parse(String(event.data)));
          if (!parsed.success) return;
          const msg = parsed.data;
          if (msg.type === "hello") {
            setAuthoritativeState((prev) =>
              applyIncomingSidebarState(prev, msg.sidebarState, { force: true }),
            );
            setCatalog(msg.catalog);
            setErrorMessage(null);
          } else if (msg.type === "sidebar_state_updated") {
            setAuthoritativeState((prev) => applyIncomingSidebarState(prev, msg.sidebarState));
          } else if (msg.type === "catalog_updated") {
            setCatalog(msg.catalog);
          } else if (msg.type === "error") {
            setErrorMessage(msg.message);
          }
        } catch {
          // Ignore malformed server frames
        }
      });

      socket.addEventListener("close", () => {
        if (disposed) return;
        wsRef.current = null;
        setConnectionStatus("offline");
        const delay = backoffRef.current;
        backoffRef.current = Math.min(MAX_BACKOFF_MS, Math.round(delay * 1.6));
        retryTimerRef.current = setTimeout(() => {
          if (!disposed) {
            setConnectionStatus("reconnecting");
            connect();
          }
        }, delay);
      });

      socket.addEventListener("error", () => {
        // Close event handles reconnect
      });
    };

    // Initial HTTP snapshot uses monotonic (force: false) so a slow GET never clobbers WS hello/updates
    void fetchSnapshot({ force: false, isCancelled: () => disposed });
    connect();

    return () => {
      disposed = true;
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [endpoints.wsUrl, fetchSnapshot, reconnectToken, remoteHostKey]);

  const mergedCatalog = useMemo<SidebarCatalog>(() => {
    if (!externalCatalog || (externalCatalog.projects.length === 0 && externalCatalog.workspaces.length === 0)) {
      return catalog;
    }
    const projectIds = new Set(externalCatalog.projects.map((p) => p.id));
    const workspaceIds = new Set(externalCatalog.workspaces.map((w) => w.id));
    return {
      projects: [
        ...externalCatalog.projects,
        ...catalog.projects.filter((p) => !projectIds.has(p.id)),
      ],
      workspaces: [
        ...externalCatalog.workspaces,
        ...catalog.workspaces.filter((w) => !workspaceIds.has(w.id)),
      ],
    };
  }, [catalog, externalCatalog]);

  const projected = useMemo(
    () => projectSidebarView(mergedCatalog, sidebarState),
    [mergedCatalog, sidebarState],
  );
  const projectedRef = useRef(projected);
  projectedRef.current = projected;

  // A chosen chat is never replaced by the automatic pick, even one that no list holds.
  const selectWorkspace = useCallback((id: string | null) => {
    if (id) hasAutoSelectedRef.current = true;
    setSelectedWorkspaceId(id);
  }, []);

  // Auto-select the first available workspace once when catalog first populates
  useEffect(() => {
    if (selectedWorkspaceId && mergedCatalog.workspaces.some((w) => w.id === selectedWorkspaceId)) {
      hasAutoSelectedRef.current = true;
      return;
    }
    if (hasAutoSelectedRef.current) return;
    const first =
      projected.pinnedWorkspaces[0] ??
      projected.projectGroups.find((g) => g.workspaces.length > 0)?.workspaces[0] ??
      projected.recents.workspaces[0] ??
      null;
    if (first) {
      hasAutoSelectedRef.current = true;
      setSelectedWorkspaceId(first.id);
    }
  }, [mergedCatalog.workspaces, projected, selectedWorkspaceId]);

  const commitPatch = useCallback(
    (patch: SidebarStatePatch, liveAnnouncement: string): Promise<void> => {
      const id = nextPatchIdRef.current++;
      setAnnouncement(liveAnnouncement);
      setErrorMessage(null);
      setPendingPatches((prev) => [...prev, { id, patch }]);

      const hostKey = remoteHostKeyRef.current;
      const task = saveQueueRef.current.then(async () => {
        // Never apply a layout edit made for one host to another.
        if (remoteHostKeyRef.current !== hostKey) return;
        try {
          if (hostKey !== null) {
            const updated = SidebarStateSchema.safeParse(await patchSidebarState(patch));
            if (!mountedRef.current || remoteHostKeyRef.current !== hostKey) return;
            if (updated.success) {
              setAuthoritativeState((prev) => applyIncomingSidebarState(prev, updated.data));
            }
            setPendingPatches((prev) => prev.filter((entry) => entry.id !== id));
            return;
          }
          const res = await fetch(`${endpoints.httpBase}/api/sidebar`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(patch),
          });
          if (!res.ok) {
            throw new Error(`Daemon returned HTTP ${res.status}`);
          }
          const parsed = SidebarStateSchema.safeParse(await res.json());
          if (!mountedRef.current || remoteHostKeyRef.current !== hostKey) return;
          if (parsed.success) {
            setAuthoritativeState((prev) => applyIncomingSidebarState(prev, parsed.data));
          }
          setPendingPatches((prev) => prev.filter((entry) => entry.id !== id));
        } catch {
          if (!mountedRef.current || remoteHostKeyRef.current !== hostKey) return;
          setPendingPatches((prev) => prev.filter((entry) => entry.id !== id));
          setErrorMessage("Couldn't save sidebar layout to daemon. Re-syncing...");
          await fetchSnapshot({ force: false });
        }
      });

      saveQueueRef.current = task.catch(() => undefined);
      return task;
    },
    [endpoints.httpBase, fetchSnapshot],
  );

  const pinnedSet = useMemo(
    () => new Set(sidebarState.pinnedWorkspaceIds),
    [sidebarState.pinnedWorkspaceIds],
  );

  const togglePin = useCallback(
    (workspaceId: string) => {
      const current = sidebarStateRef.current;
      const ws = mergedCatalog.workspaces.find((w) => w.id === workspaceId);
      const patch = buildPinTogglePatch(current, workspaceId);
      const actionLabel = current.pinnedWorkspaceIds.includes(workspaceId) ? "Unpinned" : "Pinned";
      void commitPatch(patch, `${actionLabel} ${ws?.name ?? workspaceId}`);
    },
    [mergedCatalog.workspaces, commitPatch],
  );

  const setWorkspaceSort = useCallback(
    (
      nextSort: SidebarWorkspaceSort,
      extraVisibleOrders?: Readonly<Record<string, readonly string[]>>,
    ) => {
      const patch = buildSortChangePatch(
        sidebarStateRef.current,
        nextSort,
        projectedRef.current,
        extraVisibleOrders,
      );
      const label =
        nextSort === "updated"
          ? "Last updated"
          : nextSort === "created"
            ? "Created"
            : "Manual order";
      void commitPatch(patch, `Sorted chats by ${label}`);
    },
    [commitPatch],
  );

  const toggleVisibility = useCallback(
    (key: keyof SidebarVisibility) => {
      const current = sidebarStateRef.current;
      const patch = buildVisibilityTogglePatch(current, key);
      const nextVal = !current.visibility[key];
      const names: Record<keyof SidebarVisibility, string> = {
        showArchived: "Show archived",
        showEmptyProjects: "Show empty projects",
        compactMode: "Compact density",
      };
      void commitPatch(patch, `${names[key]} ${nextVal ? "enabled" : "disabled"}`);
    },
    [commitPatch],
  );

  const reorderProjects = useCallback(
    (visibleProjectIds: string[]) => {
      const patch = buildReorderProjectsPatch(sidebarStateRef.current, visibleProjectIds);
      if (!patch) return;
      void commitPatch(patch, "Updated project order");
    },
    [commitPatch],
  );

  const reorderPinned = useCallback(
    (visiblePinnedIds: string[]) => {
      const patch = buildReorderPinnedPatch(sidebarStateRef.current, visiblePinnedIds);
      if (!patch) return;
      void commitPatch(patch, "Updated pinned order");
    },
    [commitPatch],
  );

  const reorderProjectWorkspaces = useCallback(
    (projectId: string, visibleWorkspaceIds: string[]) => {
      const patch = buildReorderProjectWorkspacesPatch(
        sidebarStateRef.current,
        projectId,
        visibleWorkspaceIds,
      );
      if (!patch) return;
      void commitPatch(patch, "Updated chat order");
    },
    [commitPatch],
  );

  const loadSampleCatalog = useCallback(async () => {
    if (remoteHostKeyRef.current !== null) {
      setErrorMessage("Sample workspaces can only be loaded on your Mac.");
      return;
    }
    const sample = createSampleCatalog();
    const initialPatch: SidebarStatePatch = {
      projectOrder: sample.projects.map((p) => p.id),
      pinnedWorkspaceIds: ["ws-sidebar", "ws-badge"],
    };

    try {
      const res = await fetch(`${endpoints.httpBase}/api/sidebar/catalog`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(sample),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      if (!mountedRef.current || remoteHostKeyRef.current !== null) return;
      setCatalog(sample);
      await commitPatch(initialPatch, "Loaded sample projects and workspaces");
    } catch {
      if (!mountedRef.current) return;
      setErrorMessage("Daemon offline — start the local daemon to load and sync sample workspaces.");
    }
  }, [commitPatch, endpoints.httpBase]);

  const applyExternalSidebarState = useCallback((next: SidebarState) => {
    setAuthoritativeState((prev) => applyIncomingSidebarState(prev, next));
  }, []);

  const reconnect = useCallback(() => {
    backoffRef.current = 800;
    setConnectionStatus("reconnecting");
    setErrorMessage(null);
    setReconnectToken((t) => t + 1);
  }, []);

  const dismissError = useCallback(() => setErrorMessage(null), []);
  const isPinned = useCallback((id: string) => pinnedSet.has(id), [pinnedSet]);

  // The same object until something in it changes, so that the sidebar is not drawn for nothing.
  return useMemo(() => ({
    connectionStatus,
    isSaving,
    errorMessage,
    dismissError,
    sidebarState,
    catalog: mergedCatalog,
    projected,
    selectedWorkspaceId,
    selectWorkspace,
    togglePin,
    isPinned,
    setWorkspaceSort,
    toggleVisibility,
    reorderProjects,
    reorderPinned,
    reorderProjectWorkspaces,
    loadSampleCatalog,
    applyExternalSidebarState,
    reconnect,
    announcement,
  }), [
    connectionStatus, isSaving, errorMessage, dismissError, sidebarState, mergedCatalog, projected,
    selectedWorkspaceId, selectWorkspace, togglePin, isPinned, setWorkspaceSort, toggleVisibility,
    reorderProjects, reorderPinned, reorderProjectWorkspaces, loadSampleCatalog,
    applyExternalSidebarState, reconnect, announcement,
  ]);
}
