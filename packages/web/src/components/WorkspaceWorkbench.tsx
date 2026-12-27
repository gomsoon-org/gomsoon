import type { PromptDraft } from "./prompt-choices";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  accountOrderScopeId,
  type ChatSessionState,
  type GitDiffScope,
  type ProviderCatalogSnapshot,
  type PermissionDecision,
  type UpdateChatSettingsRequest,
  type ProviderId,
  type TerminalSessionSummary,
  type WorkspaceDiffResponse,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import {
  createTerminal,
  decideWorkspaceSetup,
  deleteTerminal,
  fetchWorkspaceDiff,
  fetchWorktreeOptions,
  retryQuotaWait,
  type DaemonWsClient,
  type TerminalWsEvent,
} from "../api";
import type { OutgoingTurn } from "../lib/provider-switch";
import type { FollowUpAction } from "../lib/follow-ups";
import type { AccountsStore } from "../accounts/accounts-store";
import { retryAccount } from "../accounts/chat-account-view";
import { BranchIcon } from "../sidebar/SidebarIcons";
import { ChatAccountStatus } from "../accounts/ChatAccountStatus";
import { ChatError, ChatErrorBoundary, type ReloadChat } from "./ChatError";
import { ChatTimeline } from "./ChatTimeline";
import { DiffViewer } from "./DiffViewer";
import { PtyTerminal } from "./PtyTerminal";
import { useBackHandler } from "../lib/back-stack";
import { TerminalTabs } from "./worktrees/TerminalTabs";
import { workspaceTerminal } from "./worktrees/setup-view";
import { SetupCard } from "./worktrees/SetupCard";

export interface WorkspaceWorkbenchProps {
  teamAction?: React.ReactNode;
  workspace: WorkspaceRecord;
  isMobileViewport: boolean;
  session: ChatSessionState;
  catalogs: readonly ProviderCatalogSnapshot[];
  draft: PromptDraft;
  onDraftChange: (value: PromptDraft) => void;
  sessionLoading: boolean;
  sendError: string | null;
  isImported: boolean;
  privateFolder?: boolean;
  wsClient: DaemonWsClient | null;
  wsConnected: boolean;
  /** False while the chat itself goes first on the connection to a paired Mac. */
  connectionReady: boolean;
  /** The paired Mac sent something for this chat that the app cannot show. */
  unreadable: boolean;
  onReloadChat: ReloadChat;
  onLoadOlder: () => Promise<void>;
  terminals: TerminalSessionSummary[];
  subscribeTerminalEvents: (listener: (event: TerminalWsEvent) => void) => () => void;
  onSendTurn: (input: OutgoingTurn) => Promise<void>;
  onFollowUp: (action: FollowUpAction) => Promise<boolean>;
  onChangeSettings: (change: UpdateChatSettingsRequest) => Promise<void>;
  onCancelTurn: () => Promise<void>;
  onRespondPermission: (permissionId: string, decision: PermissionDecision) => Promise<void>;
  accountsStore: AccountsStore;
  isRemoteHost: boolean;
  onOpenAccountSettings: (provider: ProviderId, workspaceKey?: string | null) => void;
  onArchiveSession?: (sessionId: string) => void;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
}

export function WorkspaceWorkbench({
  teamAction,
  workspace,
  isMobileViewport,
  session,
  catalogs,
  draft,
  onDraftChange,
  sessionLoading,
  sendError,
  isImported,
  privateFolder: isPrivate = false,
  wsClient,
  wsConnected,
  connectionReady,
  unreadable,
  onReloadChat,
  onLoadOlder,
  terminals,
  subscribeTerminalEvents,
  onSendTurn,
  onFollowUp,
  onChangeSettings,
  onCancelTurn,
  onRespondPermission,
  accountsStore,
  isRemoteHost,
  onOpenAccountSettings,
  onArchiveSession,
  sidebarCollapsed = false,
  onToggleSidebar,
}: WorkspaceWorkbenchProps) {
  // Split Workbench state
  const [diffOpen, setDiffOpen] = useState(true);
  const [termOpen, setTermOpen] = useState(false);
  const [tab, setTab] = useState<"chat" | "diff" | "terminal">("chat");
  // A draft has no execution folder yet. Never start a shell in the source checkout.
  const privateFolder = isPrivate || !!session.newWorktreeOnSend;
  const [base, setBase] = useState<{ id: string; branch: string | null }>();
  useEffect(() => {
    if (!session.newWorktreeOnSend) return;
    let current = true;
    fetchWorktreeOptions(workspace.id).then(
      options => { if (current) setBase({ id: session.sessionId, branch: options.defaultBase }); },
      () => { if (current) setBase(undefined); },
    );
    return () => { current = false; };
  }, [workspace.id, session.sessionId, session.newWorktreeOnSend]);
  const showDiffDesktop = !privateFolder && diffOpen;
  const showTermDesktop = !privateFolder && termOpen;
  const mobileTab = privateFolder ? "chat" : tab;
  // On a wide screen the tabs are not shown, so there is nothing to go back from.
  useBackHandler(isMobileViewport && mobileTab !== "chat", () => setTab("chat"));

  const [diffScope, setDiffScope] = useState<GitDiffScope>("uncommitted");
  const [diff, setDiff] = useState<WorkspaceDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const diffSeqRef = useRef(0);

  const [termCreating, setTermCreating] = useState(false);
  const [termError, setTermError] = useState<string | null>(null);
  const termAutoSpawnedWsRef = useRef<string | null>(null);
  const termSuppressedWsRef = useRef<string | null>(null);

  // The request leaves the workspace record a moment after it is answered.
  const [answeredSetup, setAnsweredSetup] = useState<string | null>(null);
  const pendingSetup = session.newWorktreeOnSend ? undefined : workspace.worktree?.pendingSetup;
  const setupKey = pendingSetup ? `${workspace.id}:${pendingSetup.hash}` : null;
  const shownWorkspaceRef = useRef(workspace.id);
  shownWorkspaceRef.current = workspace.id;
  // Setup output stays in view after the commands end, even beside a running shell.
  const [selectedTerminalId, setSelectedTerminalId] = useState<string | null>(null);

  const [shellIds, setShellIds] = useState<Record<string, string>>({});
  const activeTerminal = workspaceTerminal(terminals, workspace.id, selectedTerminalId);

  const hasShell = terminals.some((item) => item.workspaceId === workspace.id && !item.purpose);
  const terminalTabs = hasShell && (
    <TerminalTabs
      terminals={terminals}
      active={activeTerminal}
      shellId={shellIds[workspace.id]}
      onSelect={(id) => {
        if (activeTerminal && !activeTerminal.purpose) {
          setShellIds((ids) => ({ ...ids, [workspace.id]: activeTerminal.id }));
        }
        setSelectedTerminalId(id);
      }}
    />
  );

  // Clear previous diff immediately on workspace or scope change so stale data never flashes.
  useEffect(() => {
    setDiff(null);
    setDiffError(null);
  }, [workspace.id, diffScope]);

  const refreshDiff = useCallback(async () => {
    const seq = ++diffSeqRef.current;
    const reqWorkspaceId = workspace.id;
    const reqScope = diffScope;
    setDiffLoading(true);
    setDiffError(null);
    try {
      const next = await fetchWorkspaceDiff(reqWorkspaceId, reqScope);
      if (seq !== diffSeqRef.current) return;
      if (next.workspaceId !== reqWorkspaceId || next.scope !== reqScope) return;
      setDiff(next);
    } catch (err) {
      if (seq !== diffSeqRef.current) return;
      setDiff(null);
      setDiffError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === diffSeqRef.current) {
        setDiffLoading(false);
      }
    }
  }, [workspace.id, diffScope]);

  // Reads the diff when its workspace or scope changes, and whenever a live turn finishes.
  const readDiffRef = useRef<typeof refreshDiff | null>(null);
  const lastMessageId = session.messages.at(-1)?.id;
  useEffect(() => {
    if (!connectionReady || privateFolder) return;
    if (session.status !== "idle" && readDiffRef.current === refreshDiff) return;
    // After the request for a chat that was just opened, which is sent in this same round.
    const timer = window.setTimeout(() => {
      readDiffRef.current = refreshDiff;
      void refreshDiff();
    });
    return () => window.clearTimeout(timer);
  }, [connectionReady, privateFolder, session.status, lastMessageId, refreshDiff]);

  const handleSetupDecision = async (run: boolean) => {
    if (!pendingSetup) return;
    const workspaceId = workspace.id;
    const { setup } = await decideWorkspaceSetup(workspaceId, { hash: pendingSetup.hash, run });
    setAnsweredSetup(setupKey);
    if (setup.status !== "running" || shownWorkspaceRef.current !== workspaceId) return;
    setSelectedTerminalId(setup.terminalId);
    // The pane opens before the new terminal is listed; it must not add a shell.
    termAutoSpawnedWsRef.current = workspaceId;
    if (window.matchMedia("(max-width: 860px)").matches) setTab("terminal");
    else setTermOpen(true);
  };

  const handleCreateTerminal = useCallback(
    async (cols: number, rows: number, replaceShellId?: string) => {
      termSuppressedWsRef.current = null;
      setTermCreating(true);
      setTermError(null);
      try {
        if (replaceShellId) await deleteTerminal(replaceShellId).catch(() => undefined);
        const created = await createTerminal({ workspaceId: workspace.id, cols, rows });
        setShellIds((ids) => ({ ...ids, [workspace.id]: created.id }));
        if (shownWorkspaceRef.current === workspace.id) setSelectedTerminalId(created.id);
      } catch (err) {
        termSuppressedWsRef.current = workspace.id;
        setTermError(err instanceof Error ? err.message : String(err));
      } finally {
        setTermCreating(false);
      }
    },
    [workspace.id],
  );

  const handleRestartTerminal = (cols: number, rows: number) =>
    handleCreateTerminal(cols, rows, activeTerminal?.purpose ? undefined : activeTerminal?.id);

  const handleKillTerminal = useCallback(
    async (terminalId: string) => {
      termSuppressedWsRef.current = workspace.id;
      setTermError(null);
      try {
        await deleteTerminal(terminalId);
      } catch (err) {
        setTermError(err instanceof Error ? err.message : String(err));
      }
    },
    [workspace.id],
  );

  // Auto-spawn terminal at most once per workspace when user opens the pane,
  // and never retry endlessly after failure or user-initiated Kill.
  useEffect(() => {
    const visible = showTermDesktop || mobileTab === "terminal";
    if (
      visible &&
      !activeTerminal &&
      !termCreating &&
      wsConnected &&
      connectionReady &&
      termAutoSpawnedWsRef.current !== workspace.id &&
      termSuppressedWsRef.current !== workspace.id
    ) {
      termAutoSpawnedWsRef.current = workspace.id;
      void handleCreateTerminal(80, 24);
    }
  }, [
    showTermDesktop,
    mobileTab,
    activeTerminal,
    termCreating,
    wsConnected,
    connectionReady,
    workspace.id,
    handleCreateTerminal,
  ]);

  const pendingCount = session.pendingPermissions.length;
  const diffCount = diff?.files.length ?? 0;

  return (
    <div className="ws-root">
      <header className="ws-header">
        <div className="ws-header-left">
          {onToggleSidebar && (
            <button
              type="button"
              className={`ws-btn va-desktop-only ws-sidebar-toggle${!sidebarCollapsed ? " active" : ""}`}
              aria-label={sidebarCollapsed ? "Show sidebar (⌘B)" : "Hide sidebar (⌘B)"}
              aria-expanded={!sidebarCollapsed}
              title={sidebarCollapsed ? "Show sidebar (⌘B)" : "Hide sidebar (⌘B)"}
              onClick={onToggleSidebar}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
              >
                <rect x="1.5" y="2.5" width="13" height="11" rx="2" stroke="currentColor" strokeWidth="1.4" />
                <line x1="5.5" y1="2.5" x2="5.5" y2="13.5" stroke="currentColor" strokeWidth="1.4" />
              </svg>
            </button>
          )}
          <h1 className="ws-title" title={session.title}>
            {session.title}
          </h1>
          {session.newWorktreeOnSend ? (
            <span className="ws-branch-pill gm-mono">{workspace.git?.repository ?? workspace.name}</span>
          ) : workspace.git ? (
            <>
              <span className="ws-branch-pill gm-mono" title={workspace.cwd}>
                {workspace.git.repository}
              </span>
              <span className="ws-branch-pill gm-mono" title={workspace.cwd}>
                <BranchIcon />
                <span className="ws-pill-text">
                  {diff?.branch ?? workspace.git.branch ?? "No branch"}
                </span>
              </span>
            </>
          ) : (
            <span className="ws-branch-pill gm-mono" title={workspace.cwd}>
              {diff?.branch ?? workspace.name}
            </span>
          )}
          <ChatAccountStatus
            store={accountsStore}
            session={session}
            workspaceKey={accountOrderScopeId(workspace)}
            isRemoteHost={isRemoteHost}
            onOpenSettings={onOpenAccountSettings}
          />
          {pendingCount > 0 && (
            <span className="ws-badge amber">Needs approval ({pendingCount})</span>
          )}
        </div>

        <div className="ws-header-actions">
          {teamAction}
          {!privateFolder && (
            <>
              <button
                type="button"
                className={`ws-btn va-desktop-only${showDiffDesktop ? " active" : ""}`}
                aria-pressed={showDiffDesktop}
                onClick={() => setDiffOpen((v) => !v)}
              >
                Diff ({diffCount})
              </button>
              <button
                type="button"
                className={`ws-btn va-desktop-only${showTermDesktop ? " active" : ""}`}
                aria-pressed={showTermDesktop}
                onClick={() => setTermOpen((v) => !v)}
              >
                Terminal
              </button>
            </>
          )}
          {(isImported || session.projectId === null) && !session.archivedAt && onArchiveSession && (
            <button
              type="button"
              className="ws-btn"
              onClick={() => onArchiveSession(session.sessionId)}
            >
              Archive
            </button>
          )}
        </div>
      </header>

      {!privateFolder && (
        <div className="va-mobile-tabs" role="tablist" aria-label="Mobile workspace view">
          <div className="ws-segmented ws-mobile-segmented">
            <button
              type="button"
              role="tab"
              aria-selected={mobileTab === "chat"}
              className={`ws-seg-tab${mobileTab === "chat" ? " active" : ""}`}
              onClick={() => setTab("chat")}
            >
              Chat
              {pendingCount > 0 && <span className="ws-dot running" aria-hidden="true" />}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mobileTab === "diff"}
              className={`ws-seg-tab${mobileTab === "diff" ? " active" : ""}`}
              onClick={() => setTab("diff")}
            >
              Diff ({diffCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mobileTab === "terminal"}
              className={`ws-seg-tab${mobileTab === "terminal" ? " active" : ""}`}
              onClick={() => setTab("terminal")}
            >
              Terminal
            </button>
          </div>
        </div>
      )}

      <div className="va-body">
        <div className={`va-upper${!showDiffDesktop ? " no-diff" : ""}`}>
          <section
            className={`va-chat-col${mobileTab !== "chat" ? " va-desktop-only" : ""}`}
            aria-label="Streaming chat timeline"
          >
            {pendingSetup && setupKey !== answeredSetup ? (
              <SetupCard
                key={setupKey}
                commands={pendingSetup.commands}
                startError={pendingSetup.startError}
                onDecide={handleSetupDecision}
              />
            ) : null}
            {unreadable ? (
              <ChatError key={session.sessionId} onReload={onReloadChat} />
            ) : (
              <ChatErrorBoundary key={session.sessionId} onReload={onReloadChat}>
                <ChatTimeline
                  session={session}
                  worktreeBase={base?.id === session.sessionId ? base.branch : null}
                  mainFolderAvailable={workspace.git?.linked === false}
                  catalogs={catalogs}
                  draft={draft}
                  onDraftChange={onDraftChange}
                  loading={sessionLoading}
                  sendError={sendError}
                  onSendTurn={onSendTurn}
                  onFollowUp={onFollowUp}
                  onChangeSettings={onChangeSettings}
                  onCancelTurn={onCancelTurn}
                  onRespondPermission={onRespondPermission}
                  onRetryAccount={(provider, id) =>
                    provider === "antigravity" && !accountsStore.getSnapshot().accounts.providers.antigravity.accounts.some((account) => account.id === id)
                      ? retryQuotaWait(session.sessionId).then(
                          () => null,
                          (err) => (err instanceof Error ? err.message : String(err)),
                        )
                      : retryAccount(accountsStore, provider, id)
                  }
                  onLoadOlder={onLoadOlder}
                />
              </ChatErrorBoundary>
            )}
          </section>

          {(showDiffDesktop || mobileTab === "diff") && (
            <aside
              className={`va-diff-col${mobileTab !== "diff" ? " va-desktop-only" : ""}`}
              aria-label="Workspace diff inspector"
            >
              <DiffViewer
                key={`${workspace.id}:${diffScope}`}
                diff={diff}
                scope={diffScope}
                loading={diffLoading}
                error={diffError}
                onScopeChange={setDiffScope}
                onRefresh={() => void refreshDiff()}
              />
            </aside>
          )}

          {mobileTab === "terminal" && (
            <section className="va-mobile-term-col">
              <PtyTerminal
                workspaceId={workspace.id}
                cwd={workspace.cwd}
                key={activeTerminal?.id}
                tabs={terminalTabs}
                terminal={activeTerminal}
                wsClient={wsClient}
                wsConnected={wsConnected && connectionReady}
                creating={termCreating}
                error={termError}
                subscribeTerminalEvents={subscribeTerminalEvents}
                onCreateTerminal={(c, r) => void handleCreateTerminal(c, r)}
                onRestartTerminal={(c, r) => void handleRestartTerminal(c, r)}
                onKillTerminal={(id) => void handleKillTerminal(id)}
              />
            </section>
          )}
        </div>

        {showTermDesktop && (
          <section className="va-term-dock va-desktop-only" aria-label="Workspace PTY terminal">
            <PtyTerminal
              workspaceId={workspace.id}
              cwd={workspace.cwd}
              key={activeTerminal?.id}
              tabs={terminalTabs}
              terminal={activeTerminal}
              wsClient={wsClient}
              wsConnected={wsConnected && connectionReady}
              creating={termCreating}
              error={termError}
              subscribeTerminalEvents={subscribeTerminalEvents}
              onCreateTerminal={(c, r) => void handleCreateTerminal(c, r)}
              onRestartTerminal={(c, r) => void handleRestartTerminal(c, r)}
              onKillTerminal={(id) => void handleKillTerminal(id)}
              onHide={() => setTermOpen(false)}
            />
          </section>
        )}
      </div>
    </div>
  );
}
