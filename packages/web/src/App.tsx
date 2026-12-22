import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PROTOCOL_VERSION,
  SidebarStateSchema,
  type ImportedSessionRecord,
  type NativeSessionProvider,
  type NativeSessionsListResponse,
  type RedactedDaemonConfig,
  type SessionTranscript,
  type SidebarState,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import {
  archiveSession,
  connectDaemonWs,
  fetchImportedSessions,
  fetchNativeSessions,
  fetchSessionTranscript,
  fetchSidebarState,
  fetchWorkspaces,
  importAllActiveSessions,
  refreshProviders,
  unarchiveSession,
} from "./api";
import { CommandCenterModal } from "./command-center/CommandCenterModal";
import type { CommandCenterSessionSummary } from "./command-center/search";
import { BulkImportDialog } from "./components/BulkImportDialog";
import { TranscriptViewer } from "./components/TranscriptViewer";
import {
  PROVIDER_DISPLAY,
  buildBulkImportSummary,
  formatRelativeTime,
  groupSessionsByWorkspace,
} from "./sessions-view-model";
import { GearIcon, SearchIcon } from "./settings/icons";
import { SettingsScreen, type SettingsJumpTarget } from "./settings/SettingsScreen";
import { buildSettingsSearchItems, searchSettings, type SettingsSearchItem } from "./settings/search";
import "./styles.css";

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

const INITIAL_SESSIONS_PER_WORKSPACE = 25;
const DEFAULT_SIDEBAR_STATE: SidebarState = SidebarStateSchema.parse({});

export function App() {
  const [activeView, setActiveView] = useState<"workspace" | "settings">("workspace");
  const [settingsJumpTarget, setSettingsJumpTarget] = useState<SettingsJumpTarget | null>(null);
  const [commandCenterOpen, setCommandCenterOpen] = useState(false);

  const [sidebarQuery, setSidebarQuery] = useState("");
  const [expandedLimits, setExpandedLimits] = useState<Record<string, number>>({});
  const [sidebarState, setSidebarState] = useState<SidebarState>(DEFAULT_SIDEBAR_STATE);
  const [liveConfig, setLiveConfig] = useState<RedactedDaemonConfig | null>(null);

  const [wsConnected, setWsConnected] = useState(false);
  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>([]);
  const [importedSessions, setImportedSessions] = useState<ImportedSessionRecord[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

  const [transcript, setTranscript] = useState<SessionTranscript | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [nativeListing, setNativeListing] = useState<NativeSessionsListResponse | null>(null);
  const [nativeLoading, setNativeLoading] = useState(false);
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const [banner, setBanner] = useState<{ kind: "success" | "info" | "error"; text: string } | null>(
    null,
  );
  const [lastArchived, setLastArchived] = useState<ImportedSessionRecord | null>(null);
  const scanSeqRef = useRef(0);
  const jumpNonceRef = useRef(0);

  const settingsItems = useMemo(() => buildSettingsSearchItems(), []);

  const visibleSessions = useMemo(
    () =>
      sidebarState.visibility.showArchived
        ? importedSessions
        : importedSessions.filter((s) => s.archivedAt === null),
    [importedSessions, sidebarState.visibility.showArchived],
  );

  const workspaceGroups = useMemo(() => {
    const groups = groupSessionsByWorkspace(workspaces, visibleSessions, sidebarQuery, {
      includeArchived: sidebarState.visibility.showArchived,
    });
    if (sidebarState.visibility.showEmptyProjects || sidebarQuery.trim().length > 0) {
      return groups;
    }
    return groups.filter((g) => g.sessions.length > 0);
  }, [
    workspaces,
    visibleSessions,
    sidebarQuery,
    sidebarState.visibility.showArchived,
    sidebarState.visibility.showEmptyProjects,
  ]);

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

  const selectedSession = useMemo(() => {
    if (selectedSessionId) {
      const found = visibleSessions.find((s) => s.id === selectedSessionId);
      if (found) return found;
    }
    return visibleSessions[0] ?? null;
  }, [visibleSessions, selectedSessionId]);

  const loadStateFromHttp = useCallback(async () => {
    try {
      const [wsList, sessionList, sb] = await Promise.all([
        fetchWorkspaces(),
        fetchImportedSessions(true),
        fetchSidebarState().catch(() => DEFAULT_SIDEBAR_STATE),
      ]);
      setWorkspaces(wsList);
      setImportedSessions(sessionList);
      setSidebarState(sb);
    } catch {
      // Daemon might be starting; WS reconnect will hydrate once online.
    }
  }, []);

  useEffect(() => {
    void loadStateFromHttp();
    return connectDaemonWs({
      onStatusChange: setWsConnected,
      onSessionsSnapshot: (snapshot) => {
        setWorkspaces(snapshot.workspaces);
        setImportedSessions(snapshot.importedSessions);
      },
      onSidebarState: setSidebarState,
      onConfigUpdated: setLiveConfig,
    });
  }, [loadStateFromHttp]);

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
    if (!selectedSession) {
      setTranscript(null);
      setTranscriptError(null);
      return;
    }
    let cancelled = false;
    setTranscriptLoading(true);
    setTranscriptError(null);
    fetchSessionTranscript(selectedSession.id)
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
  }, [selectedSession?.id]);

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
        setSelectedSessionId(result.importedSessions[0].id);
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
  }, [loadStateFromHttp]);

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

  const handleUndoArchive = useCallback(async () => {
    if (!lastArchived) return;
    try {
      const restored = await unarchiveSession(lastArchived.id);
      setSelectedSessionId(restored.id);
      setLastArchived(null);
      setBanner({ kind: "success", text: `Restored "${restored.title}".` });
      await loadStateFromHttp();
    } catch (err) {
      setBanner({
        kind: "error",
        text: `Restore failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }, [lastArchived, loadStateFromHttp]);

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

  return (
    <>
      {activeView === "settings" ? (
        <SettingsScreen
          settingsItems={settingsItems}
          sidebarState={sidebarState}
          liveConfig={liveConfig}
          jumpTarget={settingsJumpTarget}
          onSidebarStateChange={setSidebarState}
          onConfigSynced={setLiveConfig}
          onBackToWorkspace={() => setActiveView("workspace")}
          onOpenCommandCenter={() => setCommandCenterOpen(true)}
        />
      ) : (
        <div className="gm-shell">
          <aside
            className={`gm-sidebar${sidebarState.visibility.compactMode ? " compact" : ""}`}
            aria-label="Workspaces and imported sessions"
          >
            <div className="gm-brand-row">
              <span className="gm-brand">Gomsoon</span>
              <span className="gm-status-pill gm-mono" title={`Protocol v${PROTOCOL_VERSION}`}>
                <span className={`gm-status-dot${wsConnected ? " connected" : ""}`} />
                {wsConnected ? "Live" : "Offline"}
              </span>
            </div>

            <button
              type="button"
              className="gm-cmdk-trigger"
              aria-label="Open Command Center"
              onClick={() => setCommandCenterOpen(true)}
            >
              <span className="gm-cmdk-trigger-left">
                <SearchIcon size={14} />
                <span>Search…</span>
              </span>
              <span className="gm-kbd">⌘K</span>
            </button>

            <button type="button" className="gm-primary-btn" onClick={openBulkImport}>
              Import active CLI sessions
            </button>

            <div className="gm-sidebar-scroll">
              <input
                type="search"
                className="gm-input"
                aria-label="Filter imported sessions"
                value={sidebarQuery}
                onChange={(e) => setSidebarQuery(e.target.value)}
                placeholder="Filter imported sessions…"
              />

              <div className="gm-section-label">Workspaces</div>
              {workspaceGroups.length === 0 ? (
                <div style={{ fontSize: 12.5, color: "#939cad", padding: "6px 6px" }}>
                  {visibleSessions.length === 0
                    ? "No imported sessions yet."
                    : "No sessions match that filter."}
                </div>
              ) : (
                workspaceGroups.map(({ workspace, sessions }) => {
                  const limit = expandedLimits[workspace.id] ?? INITIAL_SESSIONS_PER_WORKSPACE;
                  const visible = sessions.slice(0, limit);
                  return (
                    <details key={workspace.id} open className="gm-ws-group">
                      <summary className="gm-ws-summary">
                        <span
                          style={{
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {workspace.name}
                        </span>
                        <span className="gm-ws-count gm-mono gm-tabular">{sessions.length}</span>
                      </summary>
                      {visible.map((session) => {
                        const meta = PROVIDER_DISPLAY[session.provider];
                        return (
                          <button
                            key={session.id}
                            type="button"
                            className={`gm-session-item${
                              selectedSession?.id === session.id ? " active" : ""
                            }`}
                            onClick={() => setSelectedSessionId(session.id)}
                          >
                            <span className="gm-session-title">{session.title}</span>
                            <span className="gm-session-meta">
                              <span
                                className="gm-provider-dot"
                                style={{ backgroundColor: meta.accent }}
                                aria-hidden="true"
                              />
                              <span>{meta.label}</span>
                              <span>·</span>
                              <span>{formatRelativeTime(session.updatedAt)}</span>
                              {session.archivedAt !== null && (
                                <>
                                  <span>·</span>
                                  <span>Archived</span>
                                </>
                              )}
                            </span>
                          </button>
                        );
                      })}
                      {sessions.length > visible.length && (
                        <button
                          type="button"
                          className="gm-ghost-btn"
                          style={{ marginTop: 4, width: "100%" }}
                          onClick={() =>
                            setExpandedLimits((prev) => ({
                              ...prev,
                              [workspace.id]: limit + 50,
                            }))
                          }
                        >
                          Show more ({sessions.length - visible.length} more)
                        </button>
                      )}
                    </details>
                  );
                })
              )}
            </div>

            <div className="gm-sidebar-footer">
              <button
                type="button"
                className="gm-sidebar-settings-btn"
                aria-label="Open Settings"
                onClick={() => {
                  setSettingsJumpTarget(null);
                  setActiveView("settings");
                }}
              >
                <span className="gm-sidebar-settings-left">
                  <GearIcon size={16} />
                  <span>Settings</span>
                </span>
                <span className="gm-kbd">⌘,</span>
              </button>
            </div>
          </aside>

          <main className="gm-main">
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

            {selectedSession ? (
              <TranscriptViewer
                session={selectedSession}
                transcript={transcript}
                loading={transcriptLoading}
                error={transcriptError}
                onSyncActive={openBulkImport}
                onArchive={handleArchive}
              />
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
          setSelectedSessionId(sessionId);
          setActiveView("workspace");
        }}
        onSelectSetting={handleJumpToSetting}
        onRunAction={handleCommandAction}
      />
    </>
  );
}
