import {
  PROTOCOL_VERSION,
  type ChatSessionProvider,
  type ChatSessionState,
  type ImportedSessionRecord,
  type NativeSessionProvider,
  type NativeSessionsListResponse,
  type PermissionDecision,
  type PermissionMode,
  type ProviderCatalogSnapshot,
  type RedactedDaemonConfig,
  type SidebarCatalog,
  type TerminalSessionSummary,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createAccountsStore } from "./accounts/accounts-store";
import {
  accountsApi,
  archiveSession,
  cancelChatTurn,
  connectDaemonWs,
  createChatSession,
  createWorkspace,
  fetchChatSession,
  fetchChatSessions,
  fetchImportedSessions,
  fetchNativeSessions,
  fetchProviderCatalogs,
  fetchTerminals,
  fetchWorkspaces,
  importAllActiveSessions,
  refreshProviders,
  respondToPermission,
  sendChatTurn,
  unarchiveSession,
  type DaemonWsClient,
  type TerminalWsEvent,
} from "./api";
import { CommandCenterModal } from "./command-center/CommandCenterModal";
import type { CommandCenterSessionSummary } from "./command-center/search";
import { BulkImportDialog } from "./components/BulkImportDialog";
import { WorkspaceWorkbench } from "./components/WorkspaceWorkbench";
import { PROVIDER_DISPLAY, buildBulkImportSummary } from "./sessions-view-model";
import { SettingsScreen, type SettingsJumpTarget } from "./settings/SettingsScreen";
import {
  buildSettingsSearchItems,
  searchSettings,
  type SettingsSearchItem,
} from "./settings/search";
import { Sidebar } from "./sidebar/Sidebar";
import { MenuIcon } from "./sidebar/SidebarIcons";
import { useDaemonSidebarSync } from "./sidebar/useDaemonSidebarSync";
import {
  applyChatWsEvent,
  mergeNewerSessionSnapshot,
  mergeSidebarSessions,
  replaceSessionsForBootChange,
} from "./workspace-state";
import "./styles.css";
import "./sidebar/sidebar.css";

export interface SettingItem {
  id: string;
  section: string;
  label: string;
  description: string;
}

const DEFAULT_SETTINGS_ITEMS = buildSettingsSearchItems();

export const INITIAL_SETTINGS_INDEX: readonly SettingItem[] = DEFAULT_SETTINGS_ITEMS.filter(
  (item) => item.controlId !== null,
).map((item) => ({
  id: item.id,
  section: item.sectionLabel ?? item.title,
  label: item.title,
  description: item.description,
}));

export function isSidebarToggleShortcut(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  inTerminal: boolean,
): boolean {
  if (event.altKey || event.shiftKey || event.key.toLowerCase() !== "b") {
    return false;
  }
  const isMacCmd = event.metaKey && !event.ctrlKey;
  const isNonMacCtrl = event.ctrlKey && !event.metaKey && !inTerminal;
  return isMacCmd || isNonMacCtrl;
}

export function filterSettings(
  query: string,
  items?: readonly SettingItem[],
): SettingItem[] {
  if (items !== undefined) {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return [...items];
    return items.filter(
      (item) =>
        item.label.toLowerCase().includes(normalized) ||
        item.section.toLowerCase().includes(normalized) ||
        item.description.toLowerCase().includes(normalized),
    );
  }
  if (!query.trim()) return [...INITIAL_SETTINGS_INDEX];
  return searchSettings(DEFAULT_SETTINGS_ITEMS, query)
    .filter((item) => item.controlId !== null)
    .map((item) => ({
      id: item.id,
      section: item.sectionLabel ?? item.title,
      label: item.title,
      description: item.description,
    }));
}

export function App() {
  const [activeView, setActiveView] = useState<"workspace" | "settings">("workspace");
  const [settingsJumpTarget, setSettingsJumpTarget] = useState<SettingsJumpTarget | null>(null);
  const [commandCenterOpen, setCommandCenterOpen] = useState(false);
  const [liveConfig, setLiveConfig] = useState<RedactedDaemonConfig | null>(null);
  const [accountsStore] = useState(() => createAccountsStore(accountsApi));

  const [mobileOpen, setMobileOpen] = useState(false);
  const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 860px)").matches
      : false,
  );

  const [wsConnected, setWsConnected] = useState(false);
  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>([]);
  const [importedSessions, setImportedSessions] = useState<ImportedSessionRecord[]>([]);
  const [chatSessionsMap, setChatSessionsMap] = useState<Record<string, ChatSessionState>>({});
  const [terminals, setTerminals] = useState<TerminalSessionSummary[]>([]);
  const [providerCatalogs, setProviderCatalogs] = useState<ProviderCatalogSnapshot[]>([]);
  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});

  const [sessionLoading, setSessionLoading] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const [addWsOpen, setAddWsOpen] = useState(false);
  const [newWsPath, setNewWsPath] = useState("");
  const [newWsError, setNewWsError] = useState<string | null>(null);
  const [newChatProvider, setNewChatProvider] = useState<ChatSessionProvider>("claude");

  const [dialogOpen, setDialogOpen] = useState(false);
  const [nativeListing, setNativeListing] = useState<NativeSessionsListResponse | null>(null);
  const [nativeLoading, setNativeLoading] = useState(false);
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const [banner, setBanner] = useState<{
    kind: "success" | "info" | "error";
    text: string;
  } | null>(null);
  const [lastArchived, setLastArchived] = useState<ImportedSessionRecord | null>(null);

  const scanSeqRef = useRef(0);
  const jumpNonceRef = useRef(0);
  const wsClientRef = useRef<DaemonWsClient | null>(null);
  const daemonBootIdRef = useRef<string | null>(null);
  const selectedSessionIdRef = useRef<string | null>(null);
  const [syncGeneration, setSyncGeneration] = useState(0);
  const termListenersRef = useRef(new Set<(event: TerminalWsEvent) => void>());
  const addWsDialogRef = useRef<HTMLDialogElement>(null);

  const subscribeTerminalEvents = useCallback((listener: (event: TerminalWsEvent) => void) => {
    termListenersRef.current.add(listener);
    return () => {
      termListenersRef.current.delete(listener);
    };
  }, []);

  const settingsItems = useMemo(() => buildSettingsSearchItems(), []);

  const unifiedSessions = useMemo(
    () => mergeSidebarSessions(importedSessions, Object.values(chatSessionsMap)),
    [importedSessions, chatSessionsMap],
  );

  const importedCatalog = useMemo<SidebarCatalog>(() => {
    const activeEntries = unifiedSessions.map((session) => ({
      id: session.id,
      projectId: session.workspaceId,
      name: session.title,
      status:
        session.pendingPermissionCount > 0
          ? ("needs_input" as const)
          : session.status === "running"
            ? ("active" as const)
            : ("idle" as const),
      archived: false,
      createdAt: session.updatedAt,
      updatedAt: session.updatedAt,
    }));
    const activeIds = new Set(activeEntries.map((entry) => entry.id));
    const archivedEntries = importedSessions
      .filter((session) => session.archivedAt !== null && !activeIds.has(session.id))
      .map((session) => ({
        id: session.id,
        projectId: session.workspaceId,
        name: session.title,
        status: "done" as const,
        archived: true,
        createdAt: session.importedAt,
        updatedAt: session.updatedAt,
      }));
    return {
      projects: workspaces.map((ws) => ({
        id: ws.id,
        name: ws.name,
        path: ws.cwd,
        createdAt: ws.createdAt,
      })),
      workspaces: [...activeEntries, ...archivedEntries],
    };
  }, [workspaces, unifiedSessions, importedSessions]);

  const sidebarController = useDaemonSidebarSync(undefined, importedCatalog);
  const selectedSessionId = sidebarController.selectedWorkspaceId;

  useEffect(() => {
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedSessionId]);

  const commandCenterSessions = useMemo<CommandCenterSessionSummary[]>(() => {
    const wsNameById = new Map(workspaces.map((w) => [w.id, w.name]));
    const showArchived = sidebarController.sidebarState.visibility.showArchived;
    const base: CommandCenterSessionSummary[] = unifiedSessions.map((session) => ({
      id: session.id,
      title: session.title,
      workspaceName: wsNameById.get(session.workspaceId) ?? "Workspace",
      provider: session.provider,
      updatedAt: session.updatedAt,
    }));
    if (!showArchived) return base;
    const seen = new Set(base.map((s) => s.id));
    for (const session of importedSessions) {
      if (session.archivedAt !== null && !seen.has(session.id)) {
        base.push({
          id: session.id,
          title: session.title,
          workspaceName: wsNameById.get(session.workspaceId) ?? "Workspace",
          provider: session.provider,
          updatedAt: session.updatedAt,
        });
      }
    }
    return base;
  }, [
    unifiedSessions,
    importedSessions,
    workspaces,
    sidebarController.sidebarState.visibility.showArchived,
  ]);

  const selectedUnified = useMemo(() => {
    if (!selectedSessionId) return null;
    return unifiedSessions.find((s) => s.id === selectedSessionId) ?? null;
  }, [unifiedSessions, selectedSessionId]);

  const selectedImportedRecord = useMemo(() => {
    if (!selectedSessionId) return null;
    return importedSessions.find((s) => s.id === selectedSessionId) ?? null;
  }, [importedSessions, selectedSessionId]);

  const selectedWorkspace = useMemo(() => {
    const wsId = selectedUnified?.workspaceId ?? selectedImportedRecord?.workspaceId ?? null;
    if (!wsId) return null;
    return workspaces.find((w) => w.id === wsId) ?? null;
  }, [selectedUnified, selectedImportedRecord, workspaces]);

  const selectedLiveSession = selectedSessionId
    ? chatSessionsMap[selectedSessionId] ?? null
    : null;

  const activeCatalogWorkspace = useMemo(
    () =>
      selectedSessionId
        ? sidebarController.catalog.workspaces.find((w) => w.id === selectedSessionId) ?? null
        : null,
    [sidebarController.catalog.workspaces, selectedSessionId],
  );

  const loadStateFromHttp = useCallback(async () => {
    try {
      const [wsList, sessionList, chatList, termList] = await Promise.all([
        fetchWorkspaces(),
        fetchImportedSessions(true),
        fetchChatSessions(),
        fetchTerminals(),
      ]);
      setWorkspaces(wsList);
      setImportedSessions(sessionList);
      setChatSessionsMap((prev) => {
        let next = prev;
        for (const s of chatList) {
          next = mergeNewerSessionSnapshot(next, s);
        }
        return next;
      });
      setTerminals(termList);
    } catch {
      // Daemon might be starting; WS reconnect will hydrate once online.
    }
  }, []);

  useEffect(() => {
    void loadStateFromHttp();
    void fetchProviderCatalogs()
      .then(setProviderCatalogs)
      .catch(() => undefined);

    const client = connectDaemonWs({
      onStatusChange: setWsConnected,
      onSessionsSnapshot: (snapshot) => {
        setWorkspaces(snapshot.workspaces);
        setImportedSessions(snapshot.importedSessions);
        const bootChanged =
          Boolean(snapshot.daemonBootId) &&
          daemonBootIdRef.current !== null &&
          daemonBootIdRef.current !== snapshot.daemonBootId;
        if (snapshot.daemonBootId) {
          daemonBootIdRef.current = snapshot.daemonBootId;
        }
        if (snapshot.chatSessions) {
          if (bootChanged) {
            setChatSessionsMap((prev) =>
              replaceSessionsForBootChange(
                snapshot.chatSessions!,
                prev,
                selectedSessionIdRef.current,
              ),
            );
          } else {
            setChatSessionsMap((prev) => {
              let next = prev;
              for (const s of snapshot.chatSessions!) {
                next = mergeNewerSessionSnapshot(next, s, { isSummary: snapshot.isHello });
              }
              return next;
            });
          }
        }
        if (snapshot.isHello) {
          // Always re-hydrate the active session after any WS hello (both same-boot reconnects
          // and post-restart reconnects) so missed streaming deltas are never left stale.
          setSyncGeneration((g) => g + 1);
        }
        if (snapshot.terminals) {
          setTerminals(snapshot.terminals);
        }
      },
      onChatEvent: (event) => {
        setChatSessionsMap((prev) => applyChatWsEvent(prev, event));
      },
      onTerminalsUpdated: (nextTerminals) => {
        setTerminals(nextTerminals);
      },
      onTerminalEvent: (event) => {
        for (const listener of termListenersRef.current) {
          listener(event);
        }
      },
      onSidebarState: sidebarController.applyExternalSidebarState,
      onConfigUpdated: setLiveConfig,
      onAccountsHello: accountsStore.receiveHello,
      onAccountsUpdated: accountsStore.receiveAccounts,
      onAccountAuthUpdated: accountsStore.receiveSession,
    });
    wsClientRef.current = client;
    return () => {
      client.close();
      wsClientRef.current = null;
    };
  }, [accountsStore, loadStateFromHttp, sidebarController.applyExternalSidebarState]);

  // Global keyboard shortcuts: Cmd/Ctrl+K (Command Center), Cmd/Ctrl+, (Settings), Cmd+B (Sidebar), Esc (exit Settings)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const inTerminal = event.target instanceof Element && Boolean(event.target.closest(".xterm"));
      if (isSidebarToggleShortcut(event, inTerminal)) {
        event.preventDefault();
        if (window.innerWidth <= 860) {
          setMobileOpen((v) => !v);
        } else {
          setDesktopSidebarCollapsed((v) => !v);
        }
        return;
      }

      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommandCenterOpen((open) => !open);
        return;
      }
      if (mod && event.key === ",") {
        event.preventDefault();
        setCommandCenterOpen(false);
        setSettingsJumpTarget(null);
        setActiveView("settings");
        return;
      }
      // A handled Escape, such as cancelling a keyboard drag, must not also leave Settings.
      if (event.defaultPrevented) return;
      if (event.key === "Escape" && activeView === "settings" && !commandCenterOpen) {
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT")
        ) {
          return;
        }
        setActiveView("workspace");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeView, commandCenterOpen]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 860px)");
    const update = () => {
      setIsMobileViewport(mq.matches);
      if (!mq.matches) setMobileOpen(false);
    };
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  // Control Add Workspace native modal dialog
  useEffect(() => {
    const dlg = addWsDialogRef.current;
    if (!dlg) return;
    if (addWsOpen && !dlg.open) {
      dlg.showModal();
    } else if (!addWsOpen && dlg.open) {
      dlg.close();
    }
  }, [addWsOpen]);

  const hydratableSessionId = selectedUnified?.id ?? selectedImportedRecord?.id ?? null;

  // Hydrate selected session (including imported sessions with saved transcript) via daemon chat API
  useEffect(() => {
    if (activeView !== "workspace" || !hydratableSessionId) return;
    let cancelled = false;
    setSessionLoading(true);
    setSendError(null);
    fetchChatSession(hydratableSessionId)
      .then((hydrated) => {
        if (!cancelled) {
          setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, hydrated));
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setSendError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setSessionLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeView, hydratableSessionId, syncGeneration]);

  const scanNative = useCallback(async (providers?: NativeSessionProvider[]) => {
    const seq = ++scanSeqRef.current;
    setNativeLoading(true);
    setNativeError(null);
    setImportError(null);
    try {
      const res = await fetchNativeSessions(providers ? { providers } : undefined);
      if (seq !== scanSeqRef.current) return;
      setNativeListing(res);
    } catch (err) {
      if (seq !== scanSeqRef.current) return;
      setNativeError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === scanSeqRef.current) {
        setNativeLoading(false);
      }
    }
  }, []);

  const openBulkImport = useCallback(() => {
    setMobileOpen(false);
    setDialogOpen(true);
    void scanNative();
  }, [scanNative]);

  const handleBulkImport = useCallback(async () => {
    setImporting(true);
    setImportError(null);
    try {
      const result = await importAllActiveSessions();
      await loadStateFromHttp();
      if (result.importedSessions[0]) {
        sidebarController.selectWorkspace(result.importedSessions[0].id);
        setActiveView("workspace");
      }
      const summaryText = buildBulkImportSummary({
        importedCount: result.importedCount,
        skippedAlreadyImportedCount: result.skippedAlreadyImportedCount,
        workspacesCreated: result.workspacesCreated,
        failedCount: result.failedSessions.length,
      });
      if (result.providerErrors.length > 0) {
        const providerDetails = result.providerErrors
          .map((e) => `${PROVIDER_DISPLAY[e.provider].label}: ${e.message}`)
          .join("; ");
        setBanner({
          kind: "error",
          text: `${summaryText} — Provider scan errors: ${providerDetails}`,
        });
        setNativeListing((prev) =>
          prev ? { ...prev, providerErrors: result.providerErrors } : prev,
        );
      } else {
        setBanner({ kind: "success", text: summaryText });
        setDialogOpen(false);
      }
      setLastArchived(null);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  }, [loadStateFromHttp, sidebarController]);

  const handleAddWorkspace = useCallback(async () => {
    const cwd = newWsPath.trim();
    if (!cwd) return;
    setNewWsError(null);
    try {
      const { workspace } = await createWorkspace({ cwd });
      const createdChat = await createChatSession({
        workspaceId: workspace.id,
        provider: newChatProvider,
        mode: "auto",
      });
      setChatSessionsMap((prev) => ({ ...prev, [createdChat.sessionId]: createdChat }));
      sidebarController.selectWorkspace(createdChat.sessionId);
      setActiveView("workspace");
      setNewWsPath("");
      setAddWsOpen(false);
      await loadStateFromHttp();
    } catch (err) {
      setNewWsError(err instanceof Error ? err.message : String(err));
    }
  }, [newWsPath, newChatProvider, loadStateFromHttp, sidebarController]);

  const handleNewChatInWorkspace = useCallback(
    async (workspaceId: string) => {
      try {
        const created = await createChatSession({
          workspaceId,
          provider: newChatProvider,
          mode: "auto",
        });
        setChatSessionsMap((prev) => ({ ...prev, [created.sessionId]: created }));
        sidebarController.selectWorkspace(created.sessionId);
        setActiveView("workspace");
      } catch (err) {
        setBanner({
          kind: "error",
          text: `Failed to start chat: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [newChatProvider, sidebarController],
  );

  const handleSendTurn = useCallback(
    async (input: { prompt: string; mode: PermissionMode; model?: string | null }) => {
      if (!hydratableSessionId) return;
      const targetId = hydratableSessionId;
      setSendError(null);
      try {
        const { session } = await sendChatTurn(targetId, input);
        setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, session));
      } catch (err) {
        setSendError(err instanceof Error ? err.message : String(err));
        throw err;
      }
    },
    [hydratableSessionId],
  );

  const handleCancelTurn = useCallback(async () => {
    if (!hydratableSessionId) return;
    const targetId = hydratableSessionId;
    try {
      const cancelled = await cancelChatTurn(targetId);
      if (!cancelled) {
        const latest = await fetchChatSession(targetId);
        setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, latest));
      }
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    }
  }, [hydratableSessionId]);

  const handleRespondPermission = useCallback(
    async (permissionId: string, decision: PermissionDecision) => {
      if (!hydratableSessionId) return;
      try {
        await respondToPermission(hydratableSessionId, permissionId, decision);
      } catch (err) {
        setSendError(err instanceof Error ? err.message : String(err));
      }
    },
    [hydratableSessionId],
  );

  const handleArchive = useCallback(
    async (sessionId: string) => {
      try {
        const archived = await archiveSession(sessionId);
        setLastArchived(archived);
        setBanner({
          kind: "info",
          text: `Archived "${archived.title}".`,
        });
        await loadStateFromHttp();
      } catch (err) {
        setBanner({
          kind: "error",
          text: `Archive failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [loadStateFromHttp],
  );

  const handleRestoreSession = useCallback(
    async (sessionId: string) => {
      try {
        const restored = await unarchiveSession(sessionId);
        sidebarController.selectWorkspace(restored.id);
        setActiveView("workspace");
        setLastArchived(null);
        setBanner({ kind: "success", text: `Restored "${restored.title}".` });
        await loadStateFromHttp();
      } catch (err) {
        setBanner({
          kind: "error",
          text: `Restore failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [loadStateFromHttp, sidebarController],
  );

  const handleUndoArchive = useCallback(async () => {
    if (!lastArchived) return;
    await handleRestoreSession(lastArchived.id);
  }, [lastArchived, handleRestoreSession]);

  const handleCloseMobile = useCallback(() => setMobileOpen(false), []);
  const handleSelectWorkspace = useCallback(() => setActiveView("workspace"), []);
  const handleOpenSettings = useCallback(() => {
    setSettingsJumpTarget(null);
    setActiveView("settings");
    setMobileOpen(false);
  }, []);

  const handleJumpToSetting = useCallback((item: SettingsSearchItem) => {
    setSettingsJumpTarget({
      section: item.section,
      controlId: item.controlId,
      nonce: ++jumpNonceRef.current,
    });
    setActiveView("settings");
  }, []);

  const handleCommandAction = useCallback(
    (actionId: "open-settings" | "import-sessions" | "refresh-providers") => {
      if (actionId === "open-settings") {
        setSettingsJumpTarget(null);
        setActiveView("settings");
      } else if (actionId === "import-sessions") {
        setActiveView("workspace");
        openBulkImport();
      } else if (actionId === "refresh-providers") {
        void refreshProviders()
          .then(() => fetchProviderCatalogs().then(setProviderCatalogs))
          .then(() => {
            setBanner({ kind: "success", text: "Provider model catalogs refreshed." });
          })
          .catch((err: unknown) => {
            setBanner({
              kind: "error",
              text: `Refresh failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          });
      }
    },
    [openBulkImport],
  );

  const activeModels = useMemo(() => {
    if (!selectedLiveSession) return [];
    // Antigravity uses its own model catalog; avoid feeding Gemini CLI model IDs into agy.
    if (selectedLiveSession.provider === "antigravity") return [];
    return providerCatalogs.find((p) => p.provider === selectedLiveSession.provider)?.models ?? [];
  }, [providerCatalogs, selectedLiveSession]);

  const sidebarNode = (
    <Sidebar
      controller={sidebarController}
      onSelectWorkspace={handleSelectWorkspace}
      onOpenSettings={handleOpenSettings}
      onOpenImport={openBulkImport}
      onAddWorkspace={() => setAddWsOpen(true)}
      onNewChatInProject={(projectId) => void handleNewChatInWorkspace(projectId)}
      onRestoreWorkspace={(workspaceId) => void handleRestoreSession(workspaceId)}
      mobileOpen={isMobileViewport && mobileOpen}
      onCloseMobile={handleCloseMobile}
    />
  );

  return (
    <>
      {activeView === "settings" ? (
        <SettingsScreen
          settingsItems={settingsItems}
          sidebarState={sidebarController.sidebarState}
          liveConfig={liveConfig}
          accountsStore={accountsStore}
          jumpTarget={settingsJumpTarget}
          onSidebarStateChange={sidebarController.applyExternalSidebarState}
          onConfigSynced={setLiveConfig}
          onBackToWorkspace={() => setActiveView("workspace")}
          onOpenCommandCenter={() => setCommandCenterOpen(true)}
        />
      ) : (
        <div className={`app-shell${desktopSidebarCollapsed ? " sidebar-collapsed" : ""}`}>
          <div className="app-mobile-bar">
            <button
              type="button"
              className="sb-icon-btn"
              aria-label="Open sidebar"
              onClick={() => setMobileOpen(true)}
            >
              <MenuIcon size={17} />
            </button>
            <span className="sb-brand">Gomsoon</span>
            <span className="gm-status-pill gm-mono" style={{ marginLeft: "auto" }}>
              <span className={`gm-status-dot${wsConnected ? " connected" : ""}`} />
              {wsConnected ? "Live" : "Offline"}
            </span>
          </div>

          {!isMobileViewport && <div className="app-desktop-sidebar">{sidebarNode}</div>}

          {isMobileViewport && mobileOpen && (
            <div
              className="app-drawer-backdrop"
              role="presentation"
              onClick={() => setMobileOpen(false)}
            >
              <div
                className="app-drawer-panel"
                role="dialog"
                aria-modal="true"
                aria-label="Workspaces navigation"
                onClick={(e) => e.stopPropagation()}
              >
                {sidebarNode}
              </div>
            </div>
          )}

          <main className="app-main">
            {banner && (
              <div
                className={`gm-banner ${banner.kind}`}
                role="status"
                style={{ margin: "10px 14px 0" }}
              >
                <span>{banner.text}</span>
                <div style={{ display: "flex", gap: 8 }}>
                  {lastArchived && (
                    <button type="button" className="gm-ghost-btn" onClick={handleUndoArchive}>
                      Undo
                    </button>
                  )}
                  <button
                    type="button"
                    className="gm-ghost-btn"
                    onClick={() => {
                      setBanner(null);
                      setLastArchived(null);
                    }}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            {selectedImportedRecord?.archivedAt && (
              <div
                className="gm-banner info"
                role="status"
                style={{ margin: "10px 14px 0" }}
              >
                <span>This imported session is archived.</span>
                <button
                  type="button"
                  className="gm-ghost-btn"
                  onClick={() => void handleRestoreSession(selectedImportedRecord.id)}
                >
                  Restore
                </button>
              </div>
            )}

            {selectedWorkspace && selectedLiveSession ? (
              <WorkspaceWorkbench
                workspace={selectedWorkspace}
                session={selectedLiveSession}
                models={activeModels}
                draft={draftsBySession[selectedLiveSession.sessionId] ?? ""}
                onDraftChange={(val) =>
                  setDraftsBySession((prev) => ({
                    ...prev,
                    [selectedLiveSession.sessionId]: val,
                  }))
                }
                sessionLoading={sessionLoading}
                sendError={sendError}
                isImported={Boolean(selectedUnified?.isImported || selectedImportedRecord)}
                wsClient={wsClientRef.current}
                wsConnected={wsConnected}
                terminals={terminals}
                subscribeTerminalEvents={subscribeTerminalEvents}
                onSendTurn={handleSendTurn}
                onCancelTurn={handleCancelTurn}
                onRespondPermission={handleRespondPermission}
                onArchiveSession={handleArchive}
                sidebarCollapsed={desktopSidebarCollapsed}
                onToggleSidebar={() => setDesktopSidebarCollapsed((v) => !v)}
              />
            ) : activeCatalogWorkspace ? (
              <div className="app-catalog-stage">
                {desktopSidebarCollapsed && (
                  <div style={{ marginBottom: 12 }}>
                    <button
                      type="button"
                      className="ws-btn va-desktop-only"
                      aria-label="Show sidebar (⌘B)"
                      title="Show sidebar (⌘B)"
                      onClick={() => setDesktopSidebarCollapsed(false)}
                    >
                      Show sidebar (⌘B)
                    </button>
                  </div>
                )}
                <div className="main-header">
                  <h1 className="main-title">{activeCatalogWorkspace.name}</h1>
                  <span className="main-meta">Protocol v{PROTOCOL_VERSION}</span>
                </div>
                <div className="main-workspace-bar">
                  {activeCatalogWorkspace.branch && (
                    <span>
                      Branch:{" "}
                      <strong style={{ color: "var(--ink-primary)", fontWeight: 500 }}>
                        {activeCatalogWorkspace.branch}
                      </strong>
                    </span>
                  )}
                  <span>
                    Status:{" "}
                    <strong style={{ color: "var(--ink-primary)", fontWeight: 500 }}>
                      {activeCatalogWorkspace.status}
                    </strong>
                  </span>
                  <span>Sidebar v{sidebarController.sidebarState.version}</span>
                </div>
              </div>
            ) : (
              <section className="gm-empty-stage">
                {desktopSidebarCollapsed && (
                  <div style={{ marginBottom: 12 }}>
                    <button
                      type="button"
                      className="ws-btn va-desktop-only"
                      aria-label="Show sidebar (⌘B)"
                      title="Show sidebar (⌘B)"
                      onClick={() => setDesktopSidebarCollapsed(false)}
                    >
                      Show sidebar (⌘B)
                    </button>
                  </div>
                )}
                <h1>Open a workspace or import CLI sessions</h1>
                <p>
                  Import active conversations from Claude Code (
                  <code className="gm-mono">~/.claude</code>), Codex (
                  <code className="gm-mono">~/.codex/sessions</code>), and Antigravity (
                  <code className="gm-mono">~/.gemini/antigravity-cli</code>) and continue them
                  live, or add a local workspace folder to start a new chat, inspect Git diffs, and
                  run a PTY terminal.
                </p>
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                  <button type="button" className="gm-primary-btn" onClick={openBulkImport}>
                    Import active CLI sessions
                  </button>
                  <button
                    type="button"
                    className="gm-ghost-btn"
                    onClick={() => setAddWsOpen(true)}
                  >
                    + Add workspace folder
                  </button>
                </div>
              </section>
            )}
          </main>
        </div>
      )}

      <dialog
        ref={addWsDialogRef}
        className="gm-dialog"
        aria-label="Add workspace folder"
        onClose={() => setAddWsOpen(false)}
      >
        <div className="gm-dialog-surface">
          <div className="gm-dialog-header">
            <h2 style={{ margin: 0, fontSize: 16 }}>Add workspace folder</h2>
            <button
              type="button"
              className="gm-ghost-btn"
              onClick={() => setAddWsOpen(false)}
            >
              Close
            </button>
          </div>
          <form
            className="gm-add-ws-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleAddWorkspace();
            }}
          >
            <input
              type="text"
              className="gm-input gm-mono"
              aria-label="Workspace directory path"
              value={newWsPath}
              onChange={(e) => setNewWsPath(e.target.value)}
              placeholder="/path/to/repo"
              autoFocus
            />
            <div style={{ display: "flex", gap: 8 }}>
              <select
                aria-label="Default provider for new chats"
                className="gm-input"
                value={newChatProvider}
                onChange={(e) => setNewChatProvider(e.target.value as ChatSessionProvider)}
              >
                <option value="claude">Claude Code</option>
                <option value="codex">Codex</option>
                <option value="gemini">Gemini CLI</option>
                <option value="antigravity">Antigravity</option>
              </select>
              <button type="submit" className="gm-primary-btn" style={{ padding: "8px 14px" }}>
                Add workspace
              </button>
            </div>
            {newWsError && (
              <div style={{ fontSize: 12, color: "#fca5a5" }} role="alert">
                {newWsError}
              </div>
            )}
          </form>
        </div>
      </dialog>

      <BulkImportDialog
        open={dialogOpen}
        loading={nativeLoading}
        importing={importing}
        listing={nativeListing}
        scanError={nativeError}
        importError={importError}
        onClose={() => setDialogOpen(false)}
        onRetryScan={(providers) => void scanNative(providers)}
        onImportAll={() => void handleBulkImport()}
      />

      <CommandCenterModal
        open={commandCenterOpen}
        sessions={commandCenterSessions}
        settingsItems={settingsItems}
        onClose={() => setCommandCenterOpen(false)}
        onSelectSession={(sessionId) => {
          sidebarController.selectWorkspace(sessionId);
          setActiveView("workspace");
        }}
        onSelectSetting={handleJumpToSetting}
        onRunAction={handleCommandAction}
      />
    </>
  );
}
