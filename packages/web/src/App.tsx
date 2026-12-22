import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PROTOCOL_VERSION,
  type ImportedSessionRecord,
  type NativeSessionProvider,
  type NativeSessionsListResponse,
  type SessionTranscript,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import {
  archiveSession,
  connectDaemonWs,
  fetchImportedSessions,
  fetchNativeSessions,
  fetchSessionTranscript,
  fetchWorkspaces,
  importAllActiveSessions,
  unarchiveSession,
} from "./api";
import { BulkImportDialog } from "./components/BulkImportDialog";
import { TranscriptViewer } from "./components/TranscriptViewer";
import {
  PROVIDER_DISPLAY,
  buildBulkImportSummary,
  formatRelativeTime,
  groupSessionsByWorkspace,
} from "./sessions-view-model";
import "./styles.css";

export interface SettingItem {
  id: string;
  section: string;
  label: string;
  description: string;
}

export const INITIAL_SETTINGS_INDEX: readonly SettingItem[] = [
  {
    id: "providers.models",
    section: "Providers",
    label: "CLI model discovery",
    description: "Read available models from installed Claude Code, Codex, and Gemini CLIs.",
  },
  {
    id: "providers.import",
    section: "Sessions",
    label: "Import CLI sessions",
    description:
      "Bulk-import all active non-archived sessions from ~/.claude, ~/.codex, and ~/.gemini/antigravity-cli.",
  },
  {
    id: "sidebar.sync",
    section: "Sidebar",
    label: "Synced sidebar order",
    description: "Store project order, workspace order, pins, and visibility on the daemon.",
  },
  {
    id: "remote.relay",
    section: "Remote access",
    label: "Relay and direct URL",
    description: "Pair a phone with a QR code or enter an HTTPS/WSS URL directly.",
  },
];

export function filterSettings(
  query: string,
  items: readonly SettingItem[] = INITIAL_SETTINGS_INDEX,
): SettingItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...items];
  return items.filter(
    (item) =>
      item.label.toLowerCase().includes(normalized) ||
      item.section.toLowerCase().includes(normalized) ||
      item.description.toLowerCase().includes(normalized),
  );
}

const INITIAL_SESSIONS_PER_WORKSPACE = 25;

export function App() {
  const [activeTab, setActiveTab] = useState<"sessions" | "settings">("sessions");
  const [settingsQuery, setSettingsQuery] = useState("");
  const [sidebarQuery, setSidebarQuery] = useState("");
  const [expandedLimits, setExpandedLimits] = useState<Record<string, number>>({});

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

  const matchingSettings = useMemo(() => filterSettings(settingsQuery), [settingsQuery]);
  const workspaceGroups = useMemo(
    () => groupSessionsByWorkspace(workspaces, importedSessions, sidebarQuery),
    [workspaces, importedSessions, sidebarQuery],
  );

  const activeSessions = useMemo(
    () => importedSessions.filter((s) => s.archivedAt === null),
    [importedSessions],
  );

  const selectedSession = useMemo(() => {
    if (selectedSessionId) {
      const found = activeSessions.find((s) => s.id === selectedSessionId);
      if (found) return found;
    }
    return activeSessions[0] ?? null;
  }, [activeSessions, selectedSessionId]);

  const loadStateFromHttp = useCallback(async () => {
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
    void loadStateFromHttp();
    return connectDaemonWs({
      onStatusChange: setWsConnected,
      onSessionsSnapshot: (snapshot) => {
        setWorkspaces(snapshot.workspaces);
        setImportedSessions(snapshot.importedSessions);
      },
    });
  }, [loadStateFromHttp]);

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
        setActiveTab("sessions");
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

  return (
    <div className="gm-shell">
      <aside className="gm-sidebar" aria-label="Workspaces and imported sessions">
        <div className="gm-brand-row">
          <span className="gm-brand">Gomsoon</span>
          <span className="gm-status-pill gm-mono" title={`Protocol v${PROTOCOL_VERSION}`}>
            <span className={`gm-status-dot${wsConnected ? " connected" : ""}`} />
            {wsConnected ? "Live" : "Offline"}
          </span>
        </div>

        <button type="button" className="gm-primary-btn" onClick={openBulkImport}>
          Import active CLI sessions
        </button>

        <div className="gm-nav-tabs" role="tablist" aria-label="Main view">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "sessions"}
            className={`gm-nav-tab${activeTab === "sessions" ? " active" : ""}`}
            onClick={() => setActiveTab("sessions")}
          >
            Sessions ({activeSessions.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "settings"}
            className={`gm-nav-tab${activeTab === "settings" ? " active" : ""}`}
            onClick={() => setActiveTab("settings")}
          >
            Settings
          </button>
        </div>

        {activeTab === "sessions" && (
          <>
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
                {activeSessions.length === 0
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
                      <span className="gm-ws-count gm-mono">{sessions.length}</span>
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
                          onClick={() => {
                            setSelectedSessionId(session.id);
                            setActiveTab("sessions");
                          }}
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
          </>
        )}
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

        {activeTab === "settings" ? (
          <section aria-label="Settings">
            <h1 className="gm-stage-title" style={{ marginBottom: 14 }}>
              Settings
            </h1>
            <input
              type="search"
              className="gm-input"
              value={settingsQuery}
              onChange={(e) => setSettingsQuery(e.target.value)}
              placeholder="Search settings..."
              style={{ marginBottom: 16 }}
            />
            <ul
              style={{
                listStyle: "none",
                padding: 0,
                margin: 0,
                display: "grid",
                gap: 10,
              }}
            >
              {matchingSettings.map((item) => (
                <li
                  key={item.id}
                  style={{
                    padding: "12px 14px",
                    borderRadius: 10,
                    border: "1px solid #272c38",
                    backgroundColor: "#161920",
                  }}
                >
                  <div
                    style={{
                      fontSize: 11,
                      color: "#939cad",
                      textTransform: "uppercase",
                      letterSpacing: "0.06em",
                    }}
                  >
                    {item.section}
                  </div>
                  <div style={{ fontWeight: 600, marginTop: 3 }}>{item.label}</div>
                  <div style={{ fontSize: 13, color: "#b6bfcf", marginTop: 4 }}>
                    {item.description}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : selectedSession ? (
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
              <code className="gm-mono">~/.gemini/antigravity-cli</code>) into Gomsoon in one click.
            </p>
            <button type="button" className="gm-primary-btn" onClick={openBulkImport}>
              Import active CLI sessions
            </button>
          </section>
        )}
      </main>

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
    </div>
  );
}
