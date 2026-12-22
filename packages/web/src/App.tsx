import {
  PROTOCOL_VERSION,
  type ImportedSessionRecord,
  type NativeSessionProvider,
  type NativeSessionsListResponse,
  type RedactedDaemonConfig,
  type SessionTranscript,
  type SidebarCatalog,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  archiveSession,
  connectDaemonWs,
  fetchImportedSessions,
  fetchNativeSessions,
  fetchSessionTranscript,
  fetchWorkspaces,
  importAllActiveSessions,
  refreshProviders,
  unarchiveSession,
} from "./api";
import { CommandCenterModal } from "./command-center/CommandCenterModal";
import type { CommandCenterSessionSummary } from "./command-center/search";
import { BulkImportDialog } from "./components/BulkImportDialog";
import { TranscriptViewer } from "./components/TranscriptViewer";
import { PROVIDER_DISPLAY, buildBulkImportSummary } from "./sessions-view-model";
import { SettingsScreen, type SettingsJumpTarget } from "./settings/SettingsScreen";
import { buildSettingsSearchItems, searchSettings, type SettingsSearchItem } from "./settings/search";
import { Sidebar } from "./sidebar/Sidebar";
import { MenuIcon } from "./sidebar/SidebarIcons";
import { useDaemonSidebarSync } from "./sidebar/useDaemonSidebarSync";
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

  const [mobileOpen, setMobileOpen] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 768px)").matches
      : false,
  );

  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>([]);
  const [importedSessions, setImportedSessions] = useState<ImportedSessionRecord[]>([]);

  const [transcript, setTranscript] = useState<SessionTranscript | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);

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

  const settingsItems = useMemo(() => buildSettingsSearchItems(), []);

  const importedCatalog = useMemo<SidebarCatalog>(
    () => ({
      projects: workspaces.map((ws) => ({
        id: ws.id,
        name: ws.name,
        path: ws.cwd,
        createdAt: ws.createdAt,
      })),
      workspaces: importedSessions.map((session) => ({
        id: session.id,
        projectId: session.workspaceId,
        name: session.title,
        status: "idle" as const,
        archived: session.archivedAt !== null,
        createdAt: session.importedAt,
        updatedAt: session.updatedAt,
      })),
    }),
    [workspaces, importedSessions],
  );

  const sidebarController = useDaemonSidebarSync(undefined, importedCatalog);

  const visibleSessions = useMemo(
    () =>
      sidebarController.sidebarState.visibility.showArchived
        ? importedSessions
        : importedSessions.filter((s) => s.archivedAt === null),
    [importedSessions, sidebarController.sidebarState.visibility.showArchived],
  );

  const commandCenterSessions = useMemo<CommandCenterSessionSummary[]>(() => {
    const wsNameById = new Map(workspaces.map((w) => [w.id, w.name]));
    return visibleSessions.map((session) => ({
      id: session.id,
      title: session.title,
      workspaceName: wsNameById.get(session.workspaceId) ?? "Workspace",
      provider: session.provider,
      updatedAt: session.updatedAt,
    }));
  }, [visibleSessions, workspaces]);

  const loadSessionsFromHttp = useCallback(async () => {
    try {
      const [wsList, sessionList] = await Promise.all([
        fetchWorkspaces(),
        fetchImportedSessions(true),
      ]);
      setWorkspaces(wsList);
      setImportedSessions(sessionList);
    } catch {
      // Daemon might be starting; WS reconnect will hydrate once online.
    }
  }, []);

  useEffect(() => {
    void loadSessionsFromHttp();
    return connectDaemonWs({
      onStatusChange: () => {},
      onSessionsSnapshot: (snapshot) => {
        setWorkspaces(snapshot.workspaces);
        setImportedSessions(snapshot.importedSessions);
      },
      onSidebarState: sidebarController.applyExternalSidebarState,
      onConfigUpdated: setLiveConfig,
    });
  }, [loadSessionsFromHttp, sidebarController.applyExternalSidebarState]);

  // Global keyboard shortcuts: Cmd/Ctrl+K (Command Center), Cmd/Ctrl+, (Settings), Esc (exit Settings)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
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
    const mq = window.matchMedia("(max-width: 768px)");
    const update = () => {
      setIsMobileViewport(mq.matches);
      if (!mq.matches) setMobileOpen(false);
    };
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  const selectedImportedSession = useMemo(
    () =>
      sidebarController.selectedWorkspaceId
        ? importedSessions.find((s) => s.id === sidebarController.selectedWorkspaceId) ?? null
        : null,
    [importedSessions, sidebarController.selectedWorkspaceId],
  );

  const activeCatalogWorkspace = useMemo(
    () =>
      sidebarController.selectedWorkspaceId
        ? sidebarController.catalog.workspaces.find(
            (w) => w.id === sidebarController.selectedWorkspaceId,
          ) ?? null
        : null,
    [sidebarController.catalog.workspaces, sidebarController.selectedWorkspaceId],
  );

  useEffect(() => {
    if (activeView !== "workspace" || !selectedImportedSession) {
      setTranscript(null);
      setTranscriptError(null);
      return;
    }
    let cancelled = false;
    setTranscriptLoading(true);
    setTranscriptError(null);
    fetchSessionTranscript(selectedImportedSession.id)
      .then((data) => {
        if (!cancelled) setTranscript(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setTranscript(null);
          setTranscriptError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setTranscriptLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeView, selectedImportedSession?.id]);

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
      await loadSessionsFromHttp();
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
  }, [loadSessionsFromHttp, sidebarController]);

  const handleArchive = useCallback(
    async (sessionId: string) => {
      try {
        const archived = await archiveSession(sessionId);
        setLastArchived(archived);
        setBanner({
          kind: "info",
          text: `Archived "${archived.title}".`,
        });
        await loadSessionsFromHttp();
      } catch (err) {
        setBanner({
          kind: "error",
          text: `Archive failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [loadSessionsFromHttp],
  );

  const handleUndoArchive = useCallback(async () => {
    if (!lastArchived) return;
    try {
      const restored = await unarchiveSession(lastArchived.id);
      sidebarController.selectWorkspace(restored.id);
      setActiveView("workspace");
      setLastArchived(null);
      setBanner({ kind: "success", text: `Restored "${restored.title}".` });
      await loadSessionsFromHttp();
    } catch (err) {
      setBanner({
        kind: "error",
        text: `Restore failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }, [lastArchived, loadSessionsFromHttp, sidebarController]);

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

  const sidebarNode = (
    <Sidebar
      controller={sidebarController}
      onSelectWorkspace={handleSelectWorkspace}
      onOpenSettings={handleOpenSettings}
      onOpenImport={openBulkImport}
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
          jumpTarget={settingsJumpTarget}
          onSidebarStateChange={sidebarController.applyExternalSidebarState}
          onConfigSynced={setLiveConfig}
          onBackToWorkspace={() => setActiveView("workspace")}
          onOpenCommandCenter={() => setCommandCenterOpen(true)}
        />
      ) : (
        <div className="app-shell">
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
            <span className="main-meta" style={{ marginLeft: "auto" }}>
              v{sidebarController.sidebarState.version}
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
              <div className={`gm-banner ${banner.kind}`} role="status">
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

            {selectedImportedSession ? (
              <TranscriptViewer
                session={selectedImportedSession}
                transcript={transcript}
                loading={transcriptLoading}
                error={transcriptError}
                onSyncActive={openBulkImport}
                onArchive={handleArchive}
              />
            ) : activeCatalogWorkspace ? (
              <>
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
              </>
            ) : (
              <section className="gm-empty-stage">
                <h1>Import your active CLI sessions</h1>
                <p>
                  Bring all non-archived conversations from Claude Code (
                  <code className="gm-mono">~/.claude</code>), Codex (
                  <code className="gm-mono">~/.codex/sessions</code>), and Antigravity (
                  <code className="gm-mono">~/.gemini/antigravity-cli</code>) into Gomsoon in one
                  click.
                </p>
                <button type="button" className="gm-primary-btn" onClick={openBulkImport}>
                  Import active CLI sessions
                </button>
              </section>
            )}
          </main>
        </div>
      )}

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
