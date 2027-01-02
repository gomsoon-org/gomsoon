import { Activity } from "./Activity";
import { MacSelect } from "./MacComputers";
import { onRemoteTarget, startComputers, useComputers } from "./mac-monitor";
import { desktopMac, activeStorage, activeComputer, computers, openComputer, opening, paused, preferredComputer, selectComputer } from "./mac-hosts";
import { Capacitor } from "@capacitor/core";
import { PhoneDemo } from "./PhoneDemo";
import { pairingDeviceName } from "./lib/phone-platform";
import { FindInChat, type FindInChatProps } from "./command-center/FindInChat";
import { SearchIcon } from "./settings/icons";
import { watchDoubleShift } from "./shortcuts/double-shift";
import { createVisits, stepChat } from "./shortcuts/navigation";
import { macDesktop, useShortcutOverrides } from "./shortcuts/app";
import { comboLabel } from "./shortcuts/shortcuts";
import { UsageProvider } from "./usage/Usage";
import { useArchiveActions } from "./components/ArchiveActions";

import { draftText, editDraft, type PromptDraft } from "./components/prompt-choices";
import { draftReplies } from "./components/passage-replies";
import { FolderPicker } from "./components/FolderPicker";
import { folderPath, localFolderPicker } from "./components/folder-choices";
import { ArchivedTasks, groupTasks, type ArchivedChat } from "./sidebar/ArchivedTasks";
import { fetchArchivedWorkspaces, restoreArchivedChat, restoreWorkspace, type ArchivedWorkspace } from "./api";
import { ChatTimeline } from "./components/ChatTimeline";
import { attachmentDrafts } from "./attachments/composer";
import { RestartRecovery } from "./components/RestartRecovery";
import {
  PROTOCOL_VERSION,
  accountOrderScopeId,
  normalizeRelayWebSocketBaseUrl,
  parsePairingUri,
  type ChatSessionProvider,
  type ChatSessionState,
  type ImportedSessionRecord,
  type NativeSessionProvider,
  type NativeSessionsListResponse,
  type PairedDevice,
  type PermissionDecision,
  type ProviderCatalogSnapshot,
  type ProviderId,
  type RedactedDaemonConfig,
  type RelayStatusSnapshot,
  type SidebarCatalog,
  type TerminalSessionSummary,
  type WorkspaceRecord,
  type UpdateChatSettingsRequest,
} from "@gomsoon/protocol";
import { computePublicKeyFingerprint } from "@gomsoon/relay/e2ee";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { attachmentSupport, heldChoices, type OutgoingTurn } from "./lib/provider-switch";
import {
  applyDraftSettings,
  createPendingDraft,
  draftKey,
  pendingDraftToSession,
  sendPendingDraft,
  type DraftSendFailureContext,
  type PendingChatDraft,
} from "./lib/pending-draft";
import {
  loadPendingDraft,
  loadPromptDrafts,
  savePendingDraft,
  savePromptDrafts,
} from "./lib/prompt-drafts";
import type { FollowUpAction } from "./lib/follow-ups";
import { DeleteChatDialog } from "./components/DeleteChatDialog";
import { createAccountsStore } from "./accounts/accounts-store";
import { WorkspaceAccountOrderModal } from "./accounts/WorkspaceAccountOrderModal";
import {
  accountsApi,
  moveChatSession,
  renameChatSession,
  deleteChat,
  deletionFolder,
  cancelChatTurn,
  connectDaemonWs,
  createChatSession,
  createWorkspace,
  fetchChatSession,
  fetchChatSessions,
  fetchImportedSessions,
  fetchNativeSessions,
  fetchOlderMessages,
  rewindChat,
  fetchProviderCatalogs,
  fetchSessionPage,
  fetchTerminals,
  fetchWorkspaces,
  getActiveRemoteHost,
  getRemoteConnectionPhase,
  importAllActiveSessions,
  isNativeMobileRuntime,
  pairWithRemoteOffer,
  patchDaemonConfig,
  reconnectRemoteHost,
  refreshProviders,
  respondToPermission,
  resumeLoopPause,
  dismissLoopPause,
  openSideChat,
  sendChatTurn,
  sendFollowUpAction,
  updateChatSettings,
  updateWorkspaceSandbox,
  subscribeRemoteHost,
  type DaemonWsClient,
  type RemoteConnectionPhase,
  type StoredRemoteHost,
  type TerminalWsEvent,
} from "./api";
import { clearRemoteSnapshot, loadRemoteSnapshot, saveRemoteSnapshot } from "./remote-cache";
import { draftWithShare, ShareScreen, type ShareTarget } from "./share/ShareScreen";
import { photoUrl, shareReview, useShareReview } from "./share/inbox";
import { subscribePairingDeepLinks } from "./pairing-deeplink";
import { useBackHandler } from "./lib/back-stack";
import { useUpdateState } from "./components/UpdateCard";
import { subscribeNotificationTargets } from "./notifications/open-target";
import { PhoneOffer } from "./notifications/PhoneOffer";
import { thisPhone } from "./notifications/this-phone";
import { usePresence } from "./notifications/use-presence";
import { CommandCenterModal } from "./command-center/CommandCenterModal";
import type { CommandCenterSessionSummary } from "./command-center/search";
import { BulkImportDialog } from "./components/BulkImportDialog";
import { selectPersonal } from "./team/state";
import type { TeamApprovalTarget } from "@gomsoon/protocol";
import { teamBridge } from "./team/client";
import { useTeam } from "./team/SharePanel";
import { WorkspaceWorkbench } from "./components/WorkspaceWorkbench";
import type { OnForked } from "./components/ForkConfirm";
import { useWorktreeDialogs } from "./components/worktrees/useWorktreeDialogs";
import { batchEvents } from "./lib/event-batch";
import { useLatestHandlers } from "./lib/latest-handlers";
import { latestLoad } from "./lib/latest-load";
import type { MoveChat } from "./sidebar/ChatDestinations";
import { withDescendants } from "./sidebar/nestChats";
import {
  collectSubagentTree,
  escalateSidebarStatus,
  isSubagentSession,
  rootParentId,
} from "./sidebar/subagents";
import { PROVIDER_DISPLAY, buildBulkImportSummary } from "./sessions-view-model";
import {
  newChatSettings,
  rememberChoice,
  rememberedProvider,
  rememberProvider,
} from "./lib/chat-preferences";
import { installedProviders } from "./lib/providers";
import { providerName } from "./lib/provider-labels";
import { SettingsScreen, type SettingsJumpTarget } from "./settings/SettingsScreen";
import {
  buildSettingsSearchItems,
  searchSettings,
  type SettingsSearchItem,
  forPhone,
} from "./settings/search";
import { branchLabel, repositoryBlocks } from "./sidebar/repoBlocks";
import { Sidebar } from "./sidebar/Sidebar";
import { DesktopSidebar } from "./sidebar/DesktopSidebar";
import { MenuIcon } from "./sidebar/SidebarIcons";
import { usePhoneConnection } from "./usePhoneConnection";
import { useDaemonSidebarSync } from "./sidebar/useDaemonSidebarSync";
import {
  applyChatWsEvent,
  listedChats,
  type ChatWsEvent,
  mergeNewerSessionSnapshot,
  type ClientChatSessionState,
  mergeSidebarSessions,
  sidebarStatus,
  replaceSessionsForBootChange,
} from "./workspace-state";
import { FailedSends, withoutSentDraft } from "./failed-sends";
import { ChatError } from "./components/ChatError";
import { draftWithPrompt } from "./components/InterruptedNotice";
import { fitsBefore, prependOlderMessages, recoverPrompts } from "./older-messages";
import { UnreadableChatError } from "./remote-messages";
import { mergeRecords, replaceOpen, SessionChanges, SessionListLoader } from "./session-list";
import { SchedulesScreen } from "./schedules/SchedulesScreen";
import { InlineScheduleProvider } from "./schedules/InlineScheduleCard";
import { pluginRuntime, switchPluginHost, syncPlugins } from "./plugins/app/instance";
import { APP_SHORTCUTS, offered, pluginCommands, runCommand, shortcuts, type PluginCommand } from "./shortcuts/app";
import type { Shortcut } from "./shortcuts/shortcuts";
import { PluginConsent, PluginScreen, PluginSidebarItems, PluginToasts, type ScreenRef } from "./plugins/app/surfaces";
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
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> & { code?: string },
  inTerminal: boolean,
): boolean {
  return shortcuts.match(APP_SHORTCUTS, { ...event, code: event.code ?? "" }, inTerminal)?.id === "app.sidebar";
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

const CONNECTION_STATUS_VIEW: Record<RemoteConnectionPhase, { dotClass: string; label: string }> = {
  connected: { dotClass: " connected", label: "Live" },
  connecting: { dotClass: " connecting", label: "Connecting…" },
  offline: { dotClass: "", label: "Offline" },
};

/** Small steps of a reply. Many come every second for each running chat. */
const STREAMED_EVENTS: ReadonlySet<ChatWsEvent["type"]> = new Set([
  "chat_turn_delta", "chat_thought", "chat_tool_call", "chat_context_updated",
]);

export function App() {
  const [demo, setDemo] = useState(false);
  const roster=useComputers();
  if (desktopMac && activeComputer!=="local" && roster.length && !roster.some(m=>m.key===activeComputer)) {
    return <section className="gm-empty-stage" role="alert">
      <h1>Access to this Mac has ended</h1>
      <p>No work has been moved. Pair again from Remote access to reconnect.</p>
      <button className="gm-primary-btn" onClick={()=>openComputer("local",{settings:true})}>Switch to this Mac</button>
    </section>;
  }
  if (demo) return <PhoneDemo onExit={() => setDemo(false)} />;
  return <ConnectedApp onDemo={() => setDemo(true)} />;
}

function ConnectedApp({ onDemo }: { onDemo: () => void }) {
  const [revealProject, setRevealProject] = useState<string | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveGroups, setArchiveGroups] = useState<ArchivedWorkspace[]>([]);
  const [activeView, setActiveView] = useState<"workspace" | "settings" | "activity" | "schedules" | "plugin">("workspace");
  const [pluginScreen, setPluginScreen] = useState<ScreenRef | null>(null);
  const [schedulesRevision, setSchedulesRevision] = useState(0);
  const [pluginsRevision, setPluginsRevision] = useState(0);
  const [openScheduleId, setOpenScheduleId] = useState<string | null>(null);
  // A chat opened from a run history, which may be archived and so in no list.
  const [openedRunChatId, setOpenedRunChatId] = useState<string | null>(null);
  const [requestedSubagent, setRequestedSubagent] = useState<{ parentId: string; subagentId: string; nonce: number } | null>(null);
  const subagentNonceRef = useRef(0);
  const [settingsJumpTarget, setSettingsJumpTarget] = useState<SettingsJumpTarget | null>(null);
  const [find,setFind]=useState<FindInChatProps["request"]>(null);
  const [resumeSearch,setResumeSearch]=useState(false);
  const overrides=useShortcutOverrides();
  const openSearch=()=>{setResumeSearch(false);setCommandCenterOpen(true);setMobileOpen(false)};
  const [commandCenterOpen, setCommandCenterOpen] = useState(false);
  const [liveConfig, setLiveConfig] = useState<RedactedDaemonConfig | null>(null);
  const [liveRelayStatus, setLiveRelayStatus] = useState<RelayStatusSnapshot | null>(null);
  const [livePairedDevices, setLivePairedDevices] = useState<PairedDevice[] | null>(null);
  const [activeRemoteHost, setActiveRemoteHost] = useState<StoredRemoteHost | null>(() =>
    getActiveRemoteHost(),
  );
  const [initialRemoteCache] = useState(() =>
    loadRemoteSnapshot(getActiveRemoteHost()?.deviceId, activeStorage),
  );
  const nativeMobile = isNativeMobileRuntime();
  const offerDemo = nativeMobile && Capacitor.getPlatform() === "ios";
  const hasUpdate = useUpdateState().status !== "none";
  const [accountsStore] = useState(() => createAccountsStore(accountsApi));
  const accountsSnapshot = useSyncExternalStore(
    accountsStore.subscribe,
    accountsStore.getSnapshot,
    accountsStore.getSnapshot,
  );
  const customOrderScopes = useMemo(() => {
    const scopes = new Set<string>();
    for (const pool of Object.values(accountsSnapshot.accounts.providers)) {
      for (const key of Object.keys(pool.workspaceOrders)) scopes.add(key);
    }
    return scopes;
  }, [accountsSnapshot.accounts]);
  const [workspaceOrderModal, setWorkspaceOrderModal] = useState<{
    workspaceKey: string;
    workspaceName: string;
    provider?: ProviderId;
  } | null>(null);

  const [mobileOpen, setMobileOpen] = useState(false);
  const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 860px)").matches
      : false,
  );

  const [wsConnected, setWsConnected] = useState(false);
  const [connectionPhase, setConnectionPhase] = useState<RemoteConnectionPhase>(() =>
    activeRemoteHost ? getRemoteConnectionPhase() : nativeMobile ? "offline" : "connecting",
  );
  const phoneHost = nativeMobile || isMobileViewport ? activeRemoteHost?.deviceId ?? null : null;
  const displayPhase = usePhoneConnection(phoneHost, connectionPhase);
  const quiet = displayPhase === "quiet";
  const connectionView = quiet ? null : CONNECTION_STATUS_VIEW[displayPhase];
  const [hasInitialRemoteSync, setHasInitialRemoteSync] = useState(() => activeRemoteHost === null);
  const hasInitialRemoteSyncRef = useRef(hasInitialRemoteSync);
  hasInitialRemoteSyncRef.current = hasInitialRemoteSync;
  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>(() => initialRemoteCache?.workspaces ?? []);
  const [pendingDelete, setPendingDelete] = useState<{ id: string; title: string; folder: string | null } | null>(null);
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(() => new Set());
  const [rawImportedSessions, setImportedSessions] = useState<ImportedSessionRecord[]>(
    () => initialRemoteCache?.importedSessions ?? [],
  );
  const [rawChatSessionsMap, setChatSessionsMap] = useState<Record<string, ClientChatSessionState>>(
    () => initialRemoteCache?.chatSessions ?? {},
  );
  const [terminals, setTerminals] = useState<TerminalSessionSummary[]>([]);
  const [providerCatalogs, setProviderCatalogs] = useState<ProviderCatalogSnapshot[]>([]);
  // Older pages and pending HTTP responses may arrive after a deletion event.
  const importedSessions = useMemo(() => rawImportedSessions.filter(s => !deleted.has(s.id)), [rawImportedSessions, deleted]);
  const chatSessionsMap = useMemo(() => {
    if (!deleted.size) return rawChatSessionsMap;
    const live = { ...rawChatSessionsMap };
    for (const id of deleted) delete live[id];
    return live;
  }, [rawChatSessionsMap, deleted]);
  const [resumeLater, setResumeLater] = useState(false);
  const recoverable = useMemo(() => activeRemoteHost || nativeMobile ? [] :
    Object.values(chatSessionsMap).filter(chat => chat.restartRecovery === "manual" && !chat.archivedAt),
    [activeRemoteHost, nativeMobile, chatSessionsMap]);
  useEffect(() => {
    if (!recoverable.length) setResumeLater(false);
  }, [recoverable.length]);
  const [draftsState, setDraftsState] = useState<{
    hostKey: string | null;
    drafts: Record<string, PromptDraft>;
  }>(() => {
    const initialHost = activeRemoteHost?.deviceId ?? null;
    return { hostKey: initialHost, drafts: loadPromptDrafts(initialHost, activeStorage) };
  });
  const draftsBySession = draftsState.drafts;
  const setDraftsBySession = useCallback(
    (
      updater:
        | Record<string, PromptDraft>
        | ((prev: Record<string, PromptDraft>) => Record<string, PromptDraft>),
    ) => {
      setDraftsState((prev) => {
        const next = typeof updater === "function" ? updater(prev.drafts) : updater;
        return next === prev.drafts ? prev : { hostKey: prev.hostKey, drafts: next };
      });
    },
    [],
  );
  useEffect(() => {
    savePromptDrafts(draftsState.hostKey, draftsState.drafts, activeStorage);
  }, [draftsState]);

  const [sessionLoading, setSessionLoading] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [pendingDraftState, setPendingDraftState] = useState<{
    hostKey: string | null;
    draft: PendingChatDraft | null;
  }>(() => {
    const initialHost = activeRemoteHost?.deviceId ?? null;
    return { hostKey: initialHost, draft: loadPendingDraft(initialHost, activeStorage) };
  });
  const pendingDraft = pendingDraftState.draft;
  const setPendingDraft = useCallback(
    (
      updater:
        | PendingChatDraft
        | null
        | ((prev: PendingChatDraft | null) => PendingChatDraft | null),
    ) => {
      setPendingDraftState((prev) => {
        const next = typeof updater === "function" ? updater(prev.draft) : updater;
        return next === prev.draft ? prev : { hostKey: prev.hostKey, draft: next };
      });
    },
    [],
  );
  useEffect(() => {
    savePendingDraft(pendingDraftState.hostKey, pendingDraftState.draft, activeStorage);
  }, [pendingDraftState]);
  const pendingDraftRef = useRef<PendingChatDraft | null>(null);
  pendingDraftRef.current = pendingDraft;
  const draftSendingKeysRef = useRef(new Set<string>());
  const preserveErrorForRef = useRef<string | null>(null);

  const machines = useComputers();
  const [addWsOpen, setAddWsOpen] = useState(!!opening.folder);
  const [folderComputer, setFolderComputer] = useState(opening.folder ? activeComputer : "");
  const chooseComputer = (key: string) => {
    setNewWsPath("");
    setNewWsError(null);
    if (key && paused(key)) key = "";
    setFolderComputer(key);
    if (key && key !== activeComputer) openComputer(key, {folder:true});
    else setAddWsOpen(true);
  };
  const addFolder = () => chooseComputer(selectComputer(machines.map(m=>m.key),preferredComputer()));
  const [pendingMove, setPendingMove] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [newWsPath, setNewWsPath] = useState("");
  const [newWsError, setNewWsError] = useState<string | null>(null);
  const [newChatProvider, setNewChatProvider] = useState<ChatSessionProvider>(() => rememberedProvider());
  const providerChoices = installedProviders(providerCatalogs, newChatProvider);
  const catalogOf = useCallback(
    (provider: ChatSessionProvider) => providerCatalogs.find((p) => p.provider === provider),
    [providerCatalogs],
  );
  const chooseProvider = useCallback((provider: ChatSessionProvider) => {
    setNewChatProvider(provider);
    rememberProvider(provider);
  }, []);
  // A provider that turns out not to be installed gives way to the first one that is.
  const chatProvider = providerChoices.includes(newChatProvider)
    ? newChatProvider
    : providerChoices[0]!;

  const [dialogOpen, setDialogOpen] = useState(false);
  const [nativeListing, setNativeListing] = useState<NativeSessionsListResponse | null>(null);
  const [nativeLoading, setNativeLoading] = useState(false);
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const [banner, setBanner] = useState<{ kind: "success" | "info" | "error"; text: string } | null>(
    null,
  );
  const [pendingDeepLinkPair, setPendingDeepLinkPair] = useState<{
    uri: string;
    hostName: string;
    relayHost: string;
    fingerprint: string;
    replacingHostName: string | null;
  } | null>(null);
  const [confirmingDeepLinkPair, setConfirmingDeepLinkPair] = useState(false);
  const pendingDeepLinkLockRef = useRef(false);
  const knownPairedDeviceIdsRef = useRef<Set<string> | null>(null);

  const deletePreviewSeq = useRef(0);
  const scanSeqRef = useRef(0);
  const jumpNonceRef = useRef(0);
  const wsClientRef = useRef<DaemonWsClient | null>(null);
  const [failedSends] = useState(() => new FailedSends());
  const daemonBootIdRef = useRef<string | null>(null);
  const activeHostKeyRef = useRef<string | null>(activeRemoteHost?.deviceId ?? null);
  const hostGenerationRef = useRef(0);
  const selectedSessionIdRef = useRef<string | null>(null);
  const [syncGeneration, setSyncGeneration] = useState(0);
  // On a slow link everything waits in one line. After a paired Mac's hello the open chat goes
  // first; the generation whose chat has arrived, or that has none, lets the rest follow.
  const [settledGeneration, setSettledGeneration] = useState<number | null>(null);
  const helloSeenRef = useRef(false);
  const connectionSettled = activeRemoteHost === null || settledGeneration === syncGeneration;
  /** A paired Mac's session list is still arriving, so a chat may be missing from it. */
  const [listPartial, setListPartial] = useState(false);
  /** This Mac's daemon leaves the archived imported chats out until something shows them. */
  const [archivedLeftOut, setArchivedLeftOut] = useState(activeRemoteHost === null);
  const [sessionChanges] = useState(() => new SessionChanges());
  const [listReads, setListReads] = useState(0);
  const [unreadableChats, setUnreadableChats] = useState<ReadonlySet<string>>(() => new Set());
  const setUnreadable = useCallback((sessionIds: string[], unreadable: boolean) => {
    setUnreadableChats((prev) => {
      const next = new Set(prev);
      for (const id of sessionIds) {
        if (unreadable) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);
  const [sessionList] = useState(
    () =>
      new SessionListLoader(fetchSessionPage, (page, list) => {
        setImportedSessions((prev) => list ?? mergeRecords(prev, page.importedSessions));
        setChatSessionsMap((prev) => {
          let next = prev;
          for (const s of page.chatSessions) {
            // The open chat was loaded before this page and is kept up to date by its own events.
            const isOpen = s.sessionId === selectedSessionIdRef.current;
            if (isOpen && prev[s.sessionId]?.messages.length) continue;
            next = mergeNewerSessionSnapshot(next, s, { isSummary: true });
          }
          return next;
        });
        if (list) setListPartial(false);
      }),
  );
  const archives = useArchiveActions({
    reload: () => activeHostKeyRef.current ? sessionList.restart() : loadStateFromHttp(),
    title: id => chatSessionsMap[id]?.title ?? importedSessions.find(s => s.id === id)?.title ?? "this chat",
    family: id => withDescendants(unifiedSessions, id),
  });
  const forgetChat = useCallback((id: string) => {
    failedSends.succeeded(id);
    setDeleted(prev => new Set(prev).add(id));
    setPendingDelete(prev => prev?.id === id ? null : prev);
    setImportedSessions(prev => prev.filter(s => s.id !== id));
    setChatSessionsMap(({ [id]: _removed, ...rest }) => rest);
    setDraftsBySession(({ [id]: _removed, ...rest }) => rest);
    setOpenedRunChatId(prev => prev === id ? null : prev);
    archives.forget(id);
    setUnreadable([id], false);
  }, [failedSends, setUnreadable]);

  const termListenersRef = useRef(new Set<(event: TerminalWsEvent) => void>());
  const addWsDialogRef = useRef<HTMLDialogElement>(null);

  const subscribeTerminalEvents = useCallback((listener: (event: TerminalWsEvent) => void) => {
    termListenersRef.current.add(listener);
    return () => {
      termListenersRef.current.delete(listener);
    };
  }, []);

  const settingsItems = useMemo(() => {
    const items = buildSettingsSearchItems();
    return thisPhone ? items.map((item) => forPhone(item.section, item)) : items;
  }, []);

  const listedRef = useRef<ReturnType<typeof listedChats>>({});
  const listed = listedRef.current = listedChats(listedRef.current, chatSessionsMap);
  const unifiedSessions = useMemo(
    () => mergeSidebarSessions(
      importedSessions,
      Object.values(listed).filter((session) => !session.sideChat),
      activeRemoteHost === null,
    ),
    [importedSessions, listed, activeRemoteHost],
  );

  const importedCatalog = useMemo<SidebarCatalog>(() => {
    const projects = workspaces.filter(ws => !ws.archivedAt);
    const projectIds = new Set(projects.map(ws => ws.id));
    // Removed projects no longer have a heading. Keep their archived chats in Recents.
    const archivedProject = (id?: string | null) => id && projectIds.has(id) ? id : null;
    const byId = new Map(unifiedSessions.map((session) => [session.id, session]));
    const descendantsByRoot = new Map<string, typeof unifiedSessions>();
    for (const session of unifiedSessions) {
      if (!session.parentId) continue;
      let cur: string | undefined = session.parentId;
      const seen = new Set<string>([session.id]);
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const parent = byId.get(cur);
        if (!parent?.parentId) break;
        cur = parent.parentId;
      }
      if (cur && byId.has(cur)) {
        const list = descendantsByRoot.get(cur);
        if (list) list.push(session);
        else descendantsByRoot.set(cur, [session]);
      }
    }
    const activeEntries = unifiedSessions
      .filter((session) => !isSubagentSession(session))
      .map((session) => ({
        id: session.id,
        projectId: session.projectId,
        name: session.title,
        status: escalateSidebarStatus(session, descendantsByRoot.get(session.id) ?? []),
        archived: archives.leaving.has(session.id),
        createdAt: listed[session.id]?.createdAt ?? session.updatedAt,
        updatedAt: session.updatedAt,
      }));
    const activeIds = new Set(activeEntries.map((entry) => entry.id));
    const archivedChats = Object.values(listed)
      .filter(session => session.archivedAt && !session.importedAt && !session.sideChat && !isSubagentSession(session) && !activeIds.has(session.sessionId))
      .map(session => ({
        id: session.sessionId,
        projectId: archivedProject(session.projectId),
        name: session.title,
        status: sidebarStatus({ ...session, pendingPermissionCount: session.pendingPermissions.length }),
        archived: true,
        createdAt: session.createdAt ?? session.updatedAt,
        updatedAt: session.updatedAt,
      }));
    for (const entry of archivedChats) activeIds.add(entry.id);
    const archivedEntries = importedSessions
      .filter((session) => session.archivedAt !== null && !activeIds.has(session.id))
      .map((session) => ({
        id: session.id,
        projectId: archivedProject(session.workspaceId),
        name: session.title,
        status: "idle" as const,
        archived: true,
        createdAt: session.importedAt,
        updatedAt: session.updatedAt,
      }));
    return {
      projects: projects.map((ws) => ({
        id: ws.id,
        name: ws.name,
        path: ws.cwd,
        createdAt: ws.createdAt,
      })),
      workspaces: [...activeEntries, ...archivedChats, ...archivedEntries],
    };
  }, [workspaces, unifiedSessions, importedSessions, listed, archives.leaving]);

  const sidebarController = useDaemonSidebarSync(undefined, importedCatalog);
  const selectedSessionId = sidebarController.selectedWorkspaceId;

  useEffect(() => {
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedSessionId]);

  const selectedUnified = useMemo(() => {
    if (!selectedSessionId) return null;
    return unifiedSessions.find((s) => s.id === selectedSessionId) ?? null;
  }, [unifiedSessions, selectedSessionId]);

  const selectedImportedRecord = useMemo(() => {
    if (!selectedSessionId) return null;
    return importedSessions.find((s) => s.id === selectedSessionId) ?? null;
  }, [importedSessions, selectedSessionId]);

  const selectedLiveSession = selectedSessionId
    ? chatSessionsMap[selectedSessionId] ?? null
    : null;

  // A retained external folder hides its conversations without changing their individual flags.
  const hiddenChats = useMemo(() => {
    const active = new Set(workspaces.map(w => w.id));
    const hidden = new Map<string, string>();
    for (const group of archiveGroups) {
      if (!active.has(group.id)) for (const id of group.sessionIds) hidden.set(id, group.archivedAt);
    }
    return hidden;
  }, [archiveGroups, workspaces]);
  /** Every open imported chat is in the list, so one without a record is archived. */
  const recordLeftOut = useCallback((chat: ClientChatSessionState | null) =>
    activeRemoteHost === null && !!chat?.importedAt && !importedSessions.some(s => s.id === chat.sessionId),
  [activeRemoteHost, importedSessions]);
  const commandCenterSessions=useMemo<CommandCenterSessionSummary[]>(()=>{
    if(!commandCenterOpen)return [];
    const names=new Map([...workspaces,...archiveGroups].map(w=>[w.id,w.name]));
    const all=new Map<string,CommandCenterSessionSummary>();
    for(const c of importedSessions) all.set(c.id,{id:c.id,title:c.title,provider:c.provider,status:"idle",updatedAt:c.updatedAt,workspaceName:names.get(c.workspaceId)??"Recents",archived:!!c.archivedAt||hiddenChats.has(c.id)});
    for(const c of Object.values(chatSessionsMap)) {
      if (c.parentSessionId || c.sideChat) continue;
      all.set(c.sessionId,{id:c.sessionId,title:c.title,provider:c.provider,status:c.status,updatedAt:c.updatedAt,workspaceName:names.get(c.projectId??c.workspaceId)??"Recents",archived:!!c.archivedAt||hiddenChats.has(c.sessionId)||!!all.get(c.sessionId)?.archived||recordLeftOut(c)});
    }
    return [...all.values()];
  },[commandCenterOpen,workspaces,archiveGroups,importedSessions,chatSessionsMap,hiddenChats,recordLeftOut]);
  const archivedAt = selectedImportedRecord?.archivedAt ?? selectedLiveSession?.archivedAt ??
    (selectedSessionId ? hiddenChats.get(selectedSessionId) : undefined) ??
    (recordLeftOut(selectedLiveSession) ? selectedLiveSession?.updatedAt : undefined);
  // An archived chat stays on screen while it is selected, such as a run that just finished.
  const unlistedChatId =
    selectedSessionId &&
    (openedRunChatId === selectedSessionId || selectedLiveSession?.archivedAt)
      ? selectedSessionId
      : null;

  const selectedWorkspace = useMemo(() => {
    const wsId =
      selectedUnified?.workspaceId ??
      selectedImportedRecord?.workspaceId ??
      (unlistedChatId ? selectedLiveSession?.workspaceId : null) ??
      null;
    if (!wsId) return null;
    const workspace = workspaces.find((w) => w.id === wsId);
    if (workspace) return workspace;
    if (!selectedLiveSession || (selectedLiveSession.projectId !== null && !selectedLiveSession.archivedAt)) return null;
    // Private and removed folders have no project to attach the transcript to.
    return {
      id: wsId,
      name: "Recents",
      cwd: selectedLiveSession.cwd,
      createdAt: selectedLiveSession.createdAt ?? selectedLiveSession.updatedAt,
      updatedAt: selectedLiveSession.updatedAt,
    };
  }, [selectedUnified, selectedImportedRecord, unlistedChatId, selectedLiveSession, workspaces]);

  const activeCatalogWorkspace = useMemo(
    () =>
      selectedSessionId
        ? sidebarController.catalog.workspaces.find((w) => w.id === selectedSessionId) ?? null
        : null,
    [sidebarController.catalog.workspaces, selectedSessionId],
  );

  const draftWorkspace = useMemo<WorkspaceRecord | null>(() => {
    if (!pendingDraft) return null;
    if (pendingDraft.workspaceId === null) {
      const now = new Date().toISOString();
      return { id: "recents", name: "Recents", cwd: "", createdAt: now, updatedAt: now };
    }
    return workspaces.find((w) => w.id === pendingDraft.workspaceId && !w.archivedAt) ?? null;
  }, [pendingDraft, workspaces]);

  const draftSession = useMemo(
    () => (pendingDraft && draftWorkspace ? pendingDraftToSession(pendingDraft, draftWorkspace) : null),
    [pendingDraft, draftWorkspace],
  );

  useEffect(() => {
    if (!pendingDraft?.workspaceId || !workspaces.length) return;
    if (!workspaces.some((w) => w.id === pendingDraft.workspaceId && !w.archivedAt)) {
      setPendingDraft(null);
    }
  }, [pendingDraft, workspaces]);

  const [approval, setApproval] = useState<TeamApprovalTarget>();
  useEffect(() => teamBridge()?.onReview?.((target) => {
    if (getActiveRemoteHost()) return;
    setCommandCenterOpen(false);
    setMobileOpen(false);
    setActiveView("workspace");
    setApproval(target);
  }), []);
  const teamProjects = useMemo(() => workspaces.filter(w => !w.archivedAt), [workspaces]);
  const team = useTeam(
    teamProjects,
    workspaces.find(w => !w.archivedAt && w.id === ((pendingDraft?.workspaceId !== null ? draftWorkspace?.id : null) ?? selectedWorkspace?.id ?? activeCatalogWorkspace?.id)) ?? null,
    !nativeMobile && activeRemoteHost === null && activeView === "workspace",
    approval,
  );

  const selectWorkspaceView = useCallback((keepRequestedSubagentFor?: string) => {
    setPendingDraft(null);
    setSendError(null);
    setRequestedSubagent((cur) =>
      keepRequestedSubagentFor && cur?.parentId === keepRequestedSubagentFor ? cur : null,
    );
    selectPersonal(team.leaveRoom, setActiveView);
  }, [team.leaveRoom]);
  const handleSelectWorkspace = useCallback(() => selectWorkspaceView(), [selectWorkspaceView]);

  const [loadLists] = useState(() => latestLoad(
    async () => {
      const hostGeneration = hostGenerationRef.current;
      const mark = sessionChanges.mark();
      const lists = await Promise.all([
        fetchWorkspaces(),
        fetchImportedSessions(),
        fetchChatSessions(),
        fetchTerminals(),
      ]);
      return { hostGeneration, mark, lists };
    },
    ({ hostGeneration, mark, lists: [wsList, openSessions, chatList, termList] }) => {
      // The active host changed while loading; these results belong to the previous one.
      if (hostGeneration !== hostGenerationRef.current) return;
      setWorkspaces(wsList);
      const changes = sessionChanges.since(mark);
      if (changes) {
        setImportedSessions((prev) => mergeRecords(replaceOpen(prev, openSessions), changes));
        // An archived list that was asked for earlier would undo this one.
        sessionChanges.restart();
        setListReads((n) => n + 1);
      }
      setChatSessionsMap((prev) => {
        let next = prev;
        for (const s of chatList) {
          next = mergeNewerSessionSnapshot(next, s, { isSummary: true });
        }
        return next;
      });
      setTerminals(termList);
    },
  ));
  const loadStateFromHttp = useCallback(async () => {
    // A paired Mac's hello brings all of this, and its changes are sent as they happen.
    if (getActiveRemoteHost()) return;
    try {
      await loadLists();
    } catch {
      // Daemon might be starting; WS reconnect will hydrate once online.
    }
  }, [loadLists]);

  // Drop everything that belongs to the previous host as soon as the active host changes, so one
  // machine's config, chats, or terminals are never shown as another's (P2-M8).
  useEffect(() => {
    return subscribeRemoteHost((host) => {
      if (desktopMac && activeComputer !== "local" && !host) return;
      setActiveRemoteHost(host);
      if (host) {
        setLiveConfig(null);
        setLiveRelayStatus(null);
        setLivePairedDevices(null);
        knownPairedDeviceIdsRef.current = null;
      }
      const nextHostKey = host?.deviceId ?? null;
      if (nextHostKey === activeHostKeyRef.current) return;
      setCommandCenterOpen(false);
      setFind(null);
      activeHostKeyRef.current = nextHostKey;
      clearRemoteSnapshot();
      hasInitialRemoteSyncRef.current = nextHostKey === null;
      setHasInitialRemoteSync(nextHostKey === null);
      switchPluginHost();
      hostGenerationRef.current += 1;
      setArchiveOpen(false);
      setArchiveGroups([]);
      setAddWsOpen(false);
      setPendingMove(null);
      setAdding(false);
      setNewWsPath("");
      setNewWsError(null);
      setPendingDraftState({ hostKey: nextHostKey, draft: loadPendingDraft(nextHostKey) });
      setDraftsState({ hostKey: nextHostKey, drafts: loadPromptDrafts(nextHostKey) });
      deletePreviewSeq.current += 1;
      daemonBootIdRef.current = null;
      setWorkspaces([]);
      setDeleted(new Set());
      setPendingDelete(null);
      setImportedSessions([]);
      setChatSessionsMap({});
      setTerminals([]);
      sessionList.start([], null);
      setListPartial(false);
      sessionChanges.restart();
      setArchivedLeftOut(nextHostKey === null);
      helloSeenRef.current = false;
      setSettledGeneration(null);
      setUnreadableChats(new Set());
      archives.reset();
      setOpenScheduleId(null);
      setOpenedRunChatId(null);
      setProviderCatalogs([]);
      scanSeqRef.current += 1;
      setNativeLoading(false);
      setNativeListing(null);
      setDialogOpen(false);
      void loadStateFromHttp();
    });
  }, [loadStateFromHttp, sessionList]);

  const hostKey = activeRemoteHost?.deviceId ?? null;
  useEffect(() => {
    if (!hostKey || !hasInitialRemoteSync) return;
    const timer = window.setTimeout(() => {
      if (activeHostKeyRef.current !== hostKey) return;
      saveRemoteSnapshot({
        hostDeviceId: hostKey,
        workspaces,
        importedSessions,
        chatSessions: chatSessionsMap,
      }, activeStorage);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [hostKey, hasInitialRemoteSync, workspaces, importedSessions, chatSessionsMap]);

  const agyCatalogKey = useSyncExternalStore(accountsStore.subscribe, accountsStore.getAgyCatalogKey);
  useEffect(() => {
    if (!connectionSettled) return;
    let current = true;
    fetchProviderCatalogs().then(
      (catalogs) => {
        if (current) setProviderCatalogs(catalogs);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [hostKey, connectionSettled, agyCatalogKey, pluginsRevision]);

  const syncedPluginsRef = useRef(0);
  useEffect(() => {
    if (!connectionSettled || syncedPluginsRef.current === pluginsRevision) return;
    syncedPluginsRef.current = pluginsRevision;
    void syncPlugins();
  }, [connectionSettled, pluginsRevision]);

  useEffect(() => {
    void loadStateFromHttp();

    const chatEvents = batchEvents<ChatWsEvent>(
      (events) => setChatSessionsMap((prev) => events.reduce(applyChatWsEvent, prev)),
      (event) => STREAMED_EVENTS.has(event.type),
    );
    startComputers();
    const client = connectDaemonWs({
      onStatusChange: (connected) => {
        setWsConnected(connected);
        helloSeenRef.current = false;
        setSettledGeneration(null);
      },
      onConnectionPhaseChange: setConnectionPhase,
      onSessionsSnapshot: (snapshot) => {
        // After a restart the revisions start over, so nothing older may be applied later.
        chatEvents.flush();
        setWorkspaces(snapshot.workspaces);
        const { importedSessions: list, nextSessions, changedSessions: changed } = snapshot;
        if (list && nextSessions) {
          setListPartial(true);
          setImportedSessions((prev) => mergeRecords(prev, list));
        } else if (list) {
          setListPartial(false);
          setImportedSessions(list);
          sessionChanges.restart();
          setArchivedLeftOut(snapshot.archivedLeftOut ?? false);
        }
        if (list) sessionList.start(list, nextSessions ?? null);
        if (changed) {
          sessionList.changed(changed);
          sessionChanges.add(changed);
          setImportedSessions((prev) => mergeRecords(prev, changed));
        }
        if (snapshot.sessionsChanged) sessionList.restart();
        const bootChanged =
          Boolean(snapshot.daemonBootId) &&
          daemonBootIdRef.current !== null &&
          daemonBootIdRef.current !== snapshot.daemonBootId;
        if (snapshot.daemonBootId) {
          daemonBootIdRef.current = snapshot.daemonBootId;
        }
        const replaceCached = Boolean(snapshot.isHello) && !hasInitialRemoteSyncRef.current;
        if (snapshot.chatSessions || replaceCached) {
          const incomingChats = snapshot.chatSessions ?? [];
          if (bootChanged || replaceCached) {
            setChatSessionsMap((prev) =>
              replaceSessionsForBootChange(
                incomingChats,
                replaceCached ? {} : prev,
                selectedSessionIdRef.current,
              ),
            );
          } else {
            setChatSessionsMap((prev) => {
              let next = prev;
              for (const s of incomingChats) {
                next = mergeNewerSessionSnapshot(next, s, { isSummary: snapshot.isHello });
              }
              return next;
            });
          }
        }
        if (snapshot.isHello) {
          helloSeenRef.current = true;
          hasInitialRemoteSyncRef.current = true;
          setHasInitialRemoteSync(true);
          // Always re-hydrate the active session after any WS hello (both same-boot reconnects
          // and post-restart reconnects) so missed streaming deltas are never left stale.
          setSyncGeneration((g) => g + 1);
        }
        if (snapshot.terminals) {
          setTerminals(snapshot.terminals);
        }
      },
      onUnreadableChats: (sessionIds) => setUnreadable(sessionIds, true),
      onChatDeleted: (id) => {
        forgetChat(id);
        if (activeHostKeyRef.current) sessionList.restart();
      },
      onChatEvent: (event) => {
        // The whole chat, so whatever could not be read before is replaced.
        if (event.type === "chat_session_updated") setUnreadable([event.session.sessionId], false);
        chatEvents.push(event);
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
      onSchedulesUpdated: () => setSchedulesRevision((n) => n + 1),
      onPluginsUpdated: () => setPluginsRevision((n) => n + 1),
      onPluginEvent: (pluginId, name, payload) => pluginRuntime.publish(pluginId, name, payload),
      onConfigUpdated: setLiveConfig,
      onRelayStatusUpdated: setLiveRelayStatus,
      onPairedDevicesInit: (devices) => {
        setLivePairedDevices(devices);
        knownPairedDeviceIdsRef.current = new Set(devices.map((d) => d.id));
      },
      onPairedDevicesUpdated: (devices) => {
        setLivePairedDevices(devices);
        const prevIds = knownPairedDeviceIdsRef.current;
        const nextIds = new Set(devices.map((d) => d.id));
        if (prevIds !== null && getActiveRemoteHost() === null) {
          const added = devices.filter((d) => !prevIds.has(d.id));
          if (added.length > 0) {
            const names = added.map((d) => d.name).join(", ");
            setBanner({
              kind: "info",
              text: `New device paired: ${names}. Open Settings → Remote access to revoke if unexpected.`,
            });
          }
        }
        knownPairedDeviceIdsRef.current = nextIds;
      },
      onAccountsHello: accountsStore.receiveHello,
      onAccountsUpdated: accountsStore.receiveAccounts,
      onAccountAuthUpdated: accountsStore.receiveSession,
    });
    wsClientRef.current = client;
    return () => {
      client.close();
      chatEvents.flush();
      wsClientRef.current = null;
    };
  }, [
    accountsStore,
    forgetChat,
    loadStateFromHttp,
    sessionList,
    setUnreadable,
    sidebarController.applyExternalSidebarState,
  ]);

  // Handle incoming QR deep links with explicit user confirmation (never auto-pair or overwrite active modal)
  const offerPairing = useCallback((offerUri: string) => {
    if (pendingDeepLinkLockRef.current) return;
    try {
      const offer = parsePairingUri(offerUri);
      const fingerprint = computePublicKeyFingerprint(offer.daemonPublicKey);
      const relayHost = new URL(normalizeRelayWebSocketBaseUrl(offer.relayUrl)).host;
      const existingHost = desktopMac ? computers().find(h=>h.keyFingerprint===fingerprint) : getActiveRemoteHost();
      if (desktopMac && existingHost) throw new Error("This Mac is already saved. Forget it before pairing again.");
      pendingDeepLinkLockRef.current = true;
      setPendingDeepLinkPair({
        uri: offerUri,
        hostName: offer.hostName,
        relayHost,
        fingerprint,
        replacingHostName: existingHost ? existingHost.hostName : null,
      });
    } catch (err) {
      setBanner({
        kind: "error",
        text: `Invalid pairing link: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }, []);

  useEffect(() => subscribePairingDeepLinks(offerPairing, (id) => {
    // The event reaches an already open panel. Otherwise it consumes the pending id on mount.
    (window as Window & { __gomsoonMarketPlugin?: string }).__gomsoonMarketPlugin = id;
    setSettingsJumpTarget({ section: "plugins", controlId: null, nonce: ++jumpNonceRef.current });
    setMobileOpen(false);
    setActiveView("settings");
    window.dispatchEvent(new CustomEvent("gomsoon-market-plugin", { detail: id }));
  }), [offerPairing]);

  const handleCancelDeepLinkPair = useCallback(() => {
    pendingDeepLinkLockRef.current = false;
    setPendingDeepLinkPair(null);
  }, []);

  const handleConfirmDeepLinkPair = useCallback(() => {
    if (!pendingDeepLinkPair || confirmingDeepLinkPair) return;
    const target = pendingDeepLinkPair;
    const defaultName = pairingDeviceName(desktopMac ? "Gomsoon Mac" : "Gomsoon Client");
    setConfirmingDeepLinkPair(true);
    setBanner({ kind: "info", text: `Pairing with ${target.hostName} over encrypted relay…` });
    void pairWithRemoteOffer(target.uri, defaultName)
      .then((host) => {
        if (desktopMac) return;
        pendingDeepLinkLockRef.current = false;
        setPendingDeepLinkPair(null);
        setBanner({
          kind: "success",
          text: `Paired with ${host.hostName} over Noise_NK end-to-end encryption.`,
        });
        setActiveView("workspace");
        void loadStateFromHttp();
      })
      .catch((err: unknown) => {
        setBanner({
          kind: "error",
          text: `QR pairing failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      })
      .finally(() => {
        setConfirmingDeepLinkPair(false);
      });
  }, [confirmingDeepLinkPair, loadStateFromHttp, pendingDeepLinkPair]);

  useBackHandler(activeView === "settings" || activeView === "activity" || activeView === "plugin", () => setActiveView("workspace"));
  useBackHandler(isMobileViewport && mobileOpen, () => setMobileOpen(false));
  useBackHandler(addWsOpen, () => { if (!adding) setAddWsOpen(false); });
  useBackHandler(dialogOpen, () => {
    if (!importing) setDialogOpen(false);
  });
  useBackHandler(commandCenterOpen, () => setCommandCenterOpen(false));
  useBackHandler(pendingDeepLinkPair !== null, () => {
    if (!confirmingDeepLinkPair) handleCancelDeepLinkPair();
  });

  useEffect(()=>watchDoubleShift(()=>{
    if((overrides["app.doubleShift"]??"Double Shift")!=="Double Shift"||document.querySelector('dialog[open], [aria-modal="true"]')||document.activeElement?.closest(".xterm"))return;
    openSearch();
  }),[overrides]);

  const lastChatRow = useRef<HTMLButtonElement | null>(null);
  const visits = useMemo(createVisits, [hostKey]);
  useEffect(() => {
    if (!macDesktop) return;
    switch (activeView) {
      case "workspace":
        if (selectedSessionId && !draftSession && !team.chat) {
          visits.visit({ view: activeView, id: selectedSessionId });
        }
        break;
      case "plugin":
        if (pluginScreen) visits.visit({ view: activeView, screen: pluginScreen });
        break;
      case "settings":
        visits.visit({ view: activeView, target: settingsJumpTarget });
        break;
      case "activity":
      case "schedules":
        visits.visit({ view: activeView });
    }
  }, [visits, activeView, selectedSessionId, draftSession, team.chat, pluginScreen, settingsJumpTarget]);

  // Global keyboard shortcuts: Cmd/Ctrl+K (Command Center), Cmd/Ctrl+, (Settings), Cmd+B (Sidebar), Esc (exit Settings)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const inTerminal = event.target instanceof Element && Boolean(event.target.closest(".xterm"));
      const commands = offered(
        pluginCommands(pluginRuntime.snapshot().loaded),
        activeView === "plugin" ? pluginScreen : null,
      );
      const hit = shortcuts.match<Shortcut>([...APP_SHORTCUTS, ...commands], event, inTerminal);
      if (hit?.id === "app.back" || hit?.id === "app.forward" ||
          hit?.id === "app.previousChat" || hit?.id === "app.nextChat") {
        if (event.defaultPrevented || event.isComposing || commandCenterOpen ||
            document.querySelector('dialog[open], [aria-modal="true"]')) return;
        event.preventDefault();
        if (hit.id === "app.previousChat" || hit.id === "app.nextChat") {
          stepChat(selectedSessionId, hit.id === "app.previousChat" ? -1 : 1, lastChatRow.current);
          return;
        }
        const page = visits.move(hit.id === "app.back" ? -1 : 1, deleted);
        if (!page) return;
        setFind(null);
        if (page.view === "workspace") {
          sidebarController.selectWorkspace(page.id);
          handleSelectWorkspace();
        } else {
          if (page.view === "plugin") setPluginScreen(page.screen);
          if (page.view === "settings") setSettingsJumpTarget(page.target);
          setActiveView(page.view);
        }
        return;
      }
      if (hit?.id === "app.sidebar") {
        event.preventDefault();
        if (window.innerWidth <= 860) {
          setMobileOpen((v) => !v);
        } else {
          setDesktopSidebarCollapsed((v) => !v);
        }
        return;
      }
      if(hit?.id==="app.find"||hit?.id==="app.next"||hit?.id==="app.prev"){
        if(!selectedSessionId||activeView!=="workspace"||document.querySelector('dialog[open], [aria-modal="true"]'))return;
        event.preventDefault();
        if(hit.id==="app.find"||!find)setFind({sessionId:selectedSessionId,query:"",nonce:Date.now()});
        else window.dispatchEvent(new Event(hit.id==="app.next"?"gm-find-next":"gm-find-prev"));
        return;
      }
      if (hit?.id === "app.commandCenter"||hit?.id==="app.doubleShift") {
        setResumeSearch(false);
        event.preventDefault();
        setCommandCenterOpen((open) => !open);
        return;
      }
      if (hit?.id === "app.settings") {
        event.preventDefault();
        setCommandCenterOpen(false);
        setSettingsJumpTarget(null);
        setActiveView("settings");
        return;
      }
      if (hit) {
        // A command does not run behind a dialog, and a held key does not run it over and over.
        if (event.defaultPrevented || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
        event.preventDefault();
        if (!event.repeat) runCommand(hit as PluginCommand);
        return;
      }
      // A handled Escape, such as cancelling a keyboard drag, must not also leave Settings. Nor
      // must the one that closes a dialog.
      if (event.defaultPrevented || document.querySelector("dialog[open]")) return;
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
  }, [activeView, commandCenterOpen, pluginScreen, find, selectedSessionId,
      visits, deleted, sidebarController.selectWorkspace, handleSelectWorkspace]);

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
      dlg.querySelector("input")?.focus();
    } else if (!addWsOpen && dlg.open) {
      dlg.close();
    }
  }, [addWsOpen]);

  const hydratableSessionId =
    selectedUnified?.id ??
    selectedImportedRecord?.id ??
    unlistedChatId ??
    (listPartial ? selectedSessionId : null);

  // Hydrate selected session (including imported sessions with saved transcript) via daemon chat API
  useEffect(() => {
    if (activeView !== "workspace" || !hydratableSessionId) {
      setSessionLoading(false);
      if (helloSeenRef.current) setSettledGeneration(syncGeneration);
      return;
    }
    if (activeRemoteHost && !hasInitialRemoteSync) {
      setSessionLoading(true);
      return;
    }
    let cancelled = false;
    setSessionLoading(true);
    if (preserveErrorForRef.current === hydratableSessionId) {
      preserveErrorForRef.current = null;
    } else {
      setSendError(null);
    }
    const load = () => fetchChatSession(hydratableSessionId)
      .then((hydrated) => {
        if (cancelled) return;
        setUnreadable([hydratableSessionId], false);
        setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, hydrated));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof UnreadableChatError) setUnreadable([hydratableSessionId], true);
        else setSendError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (cancelled) return;
        setSessionLoading(false);
        if (helloSeenRef.current) setSettledGeneration(syncGeneration);
      });
    // Give the first local hello a chance to start the authoritative read.
    // HTTP still works if the socket stalls. A late hello always reads again.
    const waitForHello = !activeRemoteHost && syncGeneration === 0;
    const fallback = waitForHello ? window.setTimeout(() => {
      if (!helloSeenRef.current) void load();
    }, 150) : undefined;
    if (!waitForHello) void load();
    return () => {
      window.clearTimeout(fallback);
      cancelled = true;
    };
  }, [activeRemoteHost, activeView, hasInitialRemoteSync, hydratableSessionId, setUnreadable, syncGeneration]);

  useEffect(() => {
    sessionList.allow(connectionSettled && wsConnected && !sessionLoading);
    return () => sessionList.allow(false);
  }, [connectionSettled, sessionList, sessionLoading, wsConnected]);

  const handleReloadChat = useCallback(async (): Promise<string | null> => {
    if (!selectedSessionId) return null;
    try {
      const chat = await fetchChatSession(selectedSessionId);
      setUnreadable([selectedSessionId], false);
      // Nothing of the chat that could not be shown is kept.
      setChatSessionsMap(({ [selectedSessionId]: _shown, ...others }) =>
        mergeNewerSessionSnapshot(others, chat),
      );
      return null;
    } catch (err) {
      if (err instanceof UnreadableChatError) return "It still cannot be read.";
      return `Could not load it: ${err instanceof Error ? err.message : String(err)}`;
    }
  }, [selectedSessionId, setUnreadable]);

  // Refresh once per paged snapshot of the open chat, never per streamed token.
  const anchor = selectedLiveSession?.promptAnchor;
  useEffect(() => {
    if (!activeRemoteHost || !anchor) return;
    let cancelled = false;
    void fetchOlderMessages({ sessionId: anchor.sessionId, messages: [anchor] })
      .then(page => {
        if (!cancelled) setChatSessionsMap(prev => recoverPrompts(prev, anchor, page));
      })
      .catch(() => {
        if (!cancelled) console.warn("Could not refresh the messages before this reply");
      });
    return () => { cancelled = true; };
  }, [activeRemoteHost, anchor]);

  const handleLoadOlder = useCallback(async () => {
    if (!selectedLiveSession) return;
    const page = await fetchOlderMessages(selectedLiveSession);
    if (!fitsBefore(selectedLiveSession, page)) throw new Error("The answer does not fit this chat");
    setChatSessionsMap((prev) => prependOlderMessages(prev, selectedLiveSession, page));
  }, [selectedLiveSession]);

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
        handleSelectWorkspace();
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
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  }, [loadStateFromHttp, sidebarController, handleSelectWorkspace]);

  const moveChat = useCallback(async (id: string, projectId: string | null) => {
    const host = hostGenerationRef.current;
    // Imported rows may not have a live revision until first opened.
    const session = chatSessionsMap[id] ?? await fetchChatSession(id);
    if (host !== hostGenerationRef.current) return;
    const moved = await moveChatSession(id, projectId, session.revision);
    if (host !== hostGenerationRef.current) return;
    setChatSessionsMap(prev => mergeNewerSessionSnapshot(prev, moved));
    setBanner({ kind: "info", text: `Moved "${moved.title}".` });
  }, [chatSessionsMap]);

  const focusSearchDraft = useRef(false);
  useEffect(() => {
    if (!focusSearchDraft.current || commandCenterOpen || !draftSession) return;
    focusSearchDraft.current = false;
    document.querySelector<HTMLTextAreaElement>(".ws-chat-surface textarea.ws-textarea")?.focus();
  }, [commandCenterOpen, draftSession]);

  const openPendingDraft = useCallback(
    (workspaceId: string | null, newWorktreeOnSend?: true) => {
      setSendError(null);
      setPendingDraft(
        createPendingDraft({
          workspaceId,
          newWorktreeOnSend,
          hostKey: activeHostKeyRef.current,
          provider: chatProvider,
          ...newChatSettings(chatProvider, catalogOf(chatProvider)),
        }),
      );
      selectPersonal(team.leaveRoom, setActiveView);
    },
    [chatProvider, catalogOf, team.leaveRoom],
  );

  const handleAddWorkspace = useCallback(async () => {
    const cwd = newWsPath.trim();
    if (!folderPath(cwd) || adding) return;
    if (desktopMac && !pendingMove && machines.length > 1 && (folderComputer !== activeComputer || !wsConnected)) return;
    const host = hostGenerationRef.current;
    setAdding(true);
    setNewWsError(null);
    try {
      const { workspace } = await createWorkspace({ cwd });
      if (host !== hostGenerationRef.current) return;
      if (pendingMove) {
        await moveChat(pendingMove, workspace.id);
        if (host !== hostGenerationRef.current) return;
        if (sidebarController.isPinned(pendingMove)) sidebarController.togglePin(pendingMove);
        setNewWsPath("");
        setAddWsOpen(false);
        await loadStateFromHttp();
        return;
      }
      const worktreeOnSend = workspace.git?.root && !workspace.git.linked ? true : undefined;
      setWorkspaces((prev) => (prev.some((w) => w.id === workspace.id) ? prev : [...prev, workspace]));
      setNewWsPath("");
      setAddWsOpen(false);
      openPendingDraft(workspace.id, worktreeOnSend);
      await loadStateFromHttp();
    } catch (err) {
      if (host === hostGenerationRef.current) setNewWsError(err instanceof Error ? err.message : String(err));
    } finally {
      if (host === hostGenerationRef.current) setAdding(false);
    }
  }, [pendingMove, moveChat, adding, machines, folderComputer, wsConnected, newWsPath, openPendingDraft, loadStateFromHttp, sidebarController]);

  const handleChangeDraftSettings = useCallback(
    async (change: UpdateChatSettingsRequest) => {
      if (!pendingDraft) return;
      setSendError(null);
      rememberChoice(pendingDraft.provider, change);
      setPendingDraft((prev) => (prev ? applyDraftSettings(prev, change) : prev));
    },
    [pendingDraft],
  );

  const checkSendConnection = useCallback(() => {
    if (!desktopMac || !getActiveRemoteHost() || getRemoteConnectionPhase() === "connected") return;
    const message = "This Mac is offline. Send your draft when it reconnects.";
    setSendError(message);
    throw new Error(message);
  }, []);

  const handleSendDraftTurn = useCallback(
    async (input: OutgoingTurn) => {
      checkSendConnection();
      const draft = pendingDraftRef.current;
      if (!draft) throw new Error("No active draft to send.");
      if (draftSendingKeysRef.current.has(draft.key)) {
        throw new Error("Sending this draft is already in progress.");
      }
      const host = hostGenerationRef.current;
      draftSendingKeysRef.current.add(draft.key);
      setSendError(null);
      const clientRequestId = failedSends.requestId(draft.key, input);
      try {
        const result = await sendPendingDraft(
          draft,
          input,
          {
            createSession: createChatSession,
            uploadDeferred: (key, sessionId, ids) => attachmentDrafts.uploadDeferred(key, sessionId, ids),
            sendTurn: (sessionId, req) =>
              sendChatTurn(sessionId, req).catch((err) => {
                if (!(err instanceof UnreadableChatError)) throw err;
                setUnreadable([sessionId], true);
                return null;
              }),
            fetchSession: fetchChatSession,
            deleteSession: deleteChat,
          },
          clientRequestId,
        );
        if (host !== hostGenerationRef.current) return;
        failedSends.succeeded(draft.key);
        if (input.provider) {
          const { provider, mode, model, reasoningEffort } = input;
          rememberChoice(provider, { ...(input.modePicked ? { mode } : {}), model, reasoningEffort });
          chooseProvider(provider);
        }
        heldChoices.delete(draft.key);
        setDraftsBySession((prev) =>
          withoutSentDraft(prev, draft.key, input.prompt, input.provider ?? input.seen.provider),
        );
        const finalSession = result.session ?? result.created;
        setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, finalSession));
        if (pendingDraftRef.current?.key === draft.key) {
          setPendingDraft(null);
          sidebarController.selectWorkspace(finalSession.sessionId);
          selectPersonal(team.leaveRoom, setActiveView);
        }
      } catch (err) {
        if (host !== hostGenerationRef.current) return;
        const failure =
          err instanceof Error && "createdSession" in err
            ? (err as unknown as DraftSendFailureContext)
            : undefined;
        if (failure?.createdSession) {
          const created = failure.createdSession;
          failedSends.succeeded(draft.key);
          failedSends.failed(created.sessionId, failure.normalizedTurn, clientRequestId);
          heldChoices.delete(draft.key);
          attachmentDrafts.moveUploaded(draft.key, created.sessionId, failure.uploadedAttachmentIds);
          setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, created));
          setDraftsBySession((prev) => {
            const { [draft.key]: text, ...rest } = prev;
            return text !== undefined ? { ...rest, [created.sessionId]: text } : rest;
          });
          preserveErrorForRef.current = created.sessionId;
          if (pendingDraftRef.current?.key === draft.key) {
            setPendingDraft(null);
            sidebarController.selectWorkspace(created.sessionId);
            selectPersonal(team.leaveRoom, setActiveView);
          }
        } else {
          failedSends.failed(draft.key, input, clientRequestId);
        }
        setSendError(err instanceof Error ? err.message : String(err));
        throw err;
      } finally {
        draftSendingKeysRef.current.delete(draft.key);
      }
    },
    [checkSendConnection, chooseProvider, failedSends, setUnreadable, sidebarController, team.leaveRoom],
  );

  // One request per chat at a time, so an earlier change cannot arrive after a later one.
  const settingsRequests = useRef(new Map<string, Promise<unknown>>());
  const selectedProvider = selectedLiveSession?.provider;
  const handleChangeSettings = useCallback(
    async (change: UpdateChatSettingsRequest) => {
      if (!hydratableSessionId || !selectedProvider) return;
      const targetId = hydratableSessionId;
      setSendError(null);
      const previous = settingsRequests.current.get(targetId) ?? Promise.resolve();
      const request = previous.catch(() => undefined).then(() => updateChatSettings(targetId, change));
      settingsRequests.current.set(targetId, request);
      try {
        const session = await request;
        // A refused change must not start the next chat.
        if (!change.contextChange) rememberChoice(selectedProvider, change);
        setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, session));
      } catch (err) {
        if (err instanceof UnreadableChatError) setUnreadable([targetId], true);
        else setSendError(err instanceof Error ? err.message : String(err));
      }
    },
    [hydratableSessionId, selectedProvider, setUnreadable],
  );

  const handleSendTurn = useCallback(
    async (input: OutgoingTurn) => {
      checkSendConnection();
      if (!hydratableSessionId) return;
      const targetId = hydratableSessionId;
      setSendError(null);
      const clientRequestId = failedSends.requestId(targetId, input);
      try {
        // A setting picked just before Send has to arrive first.
        await settingsRequests.current.get(targetId)?.catch(() => undefined);
        const { modePicked, ...request } = input;
        const session = await sendChatTurn(targetId, { ...request, clientRequestId }).catch((err) => {
          // It was sent; only the answer that shows it cannot be read.
          if (!(err instanceof UnreadableChatError)) throw err;
          setUnreadable([targetId], true);
          return null;
        });
        failedSends.succeeded(targetId);
        if (input.provider) {
          const { provider, mode, model, reasoningEffort } = input;
          rememberChoice(provider, { ...(modePicked ? { mode } : {}), model, reasoningEffort });
          chooseProvider(provider);
        }
        setDraftsBySession((prev) => withoutSentDraft(prev, targetId, input.prompt, input.provider ?? input.seen.provider));
        if (session) setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, session));
      } catch (err) {
        failedSends.failed(targetId, input, clientRequestId);
        setSendError(err instanceof Error ? err.message : String(err));
        throw err;
      }
    },
    [checkSendConnection, chooseProvider, failedSends, hydratableSessionId, setUnreadable],
  );

  // The failed send did reach the daemon: drop its error and the draft left for a retry.
  useEffect(() => {
    if (!selectedLiveSession) return;
    const prompt = failedSends.takeRecorded(selectedLiveSession);
    if (prompt === null) return;
    const { sessionId } = selectedLiveSession;
    setSendError(null);
    setDraftsBySession((prev) => withoutSentDraft(prev, sessionId, prompt, selectedLiveSession.provider));
  }, [failedSends, selectedLiveSession]);

  const handleFollowUp = useCallback(
    async (action: FollowUpAction) => {
      if (desktopMac && getActiveRemoteHost() && getRemoteConnectionPhase() !== "connected") {
        setSendError("This Mac is offline. Send your draft when it reconnects.");
        return false;
      }
      if (!hydratableSessionId) return false;
      const targetId = hydratableSessionId;
      setSendError(null);
      try {
        const session = await sendFollowUpAction(targetId, action);
        setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, session));
        return true;
      } catch (err) {
        if (err instanceof UnreadableChatError) setUnreadable([targetId], true);
        else setSendError(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [hydratableSessionId, setUnreadable],
  );

  const activeTurnId = selectedLiveSession?.activeTurnId;
  const handleCancelTurn = useCallback(async () => {
    if (!hydratableSessionId) return;
    const targetId = hydratableSessionId;
    try {
      const cancelled = await cancelChatTurn(targetId, activeTurnId);
      if (!cancelled) {
        const latest = await fetchChatSession(targetId);
        setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, latest));
      }
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    }
  }, [activeTurnId, hydratableSessionId]);

  const handleRespondPermission = useCallback(
    async (permissionId: string, decision: PermissionDecision, confirmedForm?: boolean) => {
      if (!hydratableSessionId) return;
      try {
        await respondToPermission(hydratableSessionId, permissionId, decision, confirmedForm);
      } catch (err) {
        setSendError(err instanceof Error ? err.message : String(err));
      }
    },
    [hydratableSessionId],
  );

  const handleResumeLoop = useCallback(async () => {
    if (!hydratableSessionId) return;
    const host = hostGenerationRef.current;
    const { session } = await resumeLoopPause(hydratableSessionId);
    if (host === hostGenerationRef.current) {
      setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, session));
    }
  }, [hydratableSessionId]);

  const handleDismissLoop = useCallback(async () => {
    if (!hydratableSessionId) return;
    const host = hostGenerationRef.current;
    const session = await dismissLoopPause(hydratableSessionId);
    if (host === hostGenerationRef.current) {
      setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, session));
    }
  }, [hydratableSessionId]);

  const autoReviewWorkspaces = useMemo(
    () => new Set(liveConfig?.safety.autoReview.enabledWorkspaces ?? []),
    [liveConfig?.safety.autoReview.enabledWorkspaces],
  );

  const handleToggleWorkspaceAutoReview = useCallback(
    (cwd: string) => {
      const current = liveConfig?.safety.autoReview.enabledWorkspaces ?? [];
      const enabled = current.includes(cwd);
      const next = enabled ? current.filter((item) => item !== cwd) : [...current, cwd];
      void patchDaemonConfig({ safety: { autoReview: { enabledWorkspaces: next } } })
        .then((cfg) => setLiveConfig(cfg))
        .catch((err) =>
          setBanner({
            kind: "error",
            text: `Could not update auto-review: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
    },
    [liveConfig?.safety.autoReview.enabledWorkspaces],
  );

  const [archiveError, setArchiveError] = useState("");
  const [archivedListFailed, setArchivedListFailed] = useState(false);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const restoreLock = useRef(false);
  const [archiveRevision, setArchiveRevision] = useState(0);
  useEffect(() => {
    if (!archiveOpen&&!commandCenterOpen) return;
    let live = true;
    setArchiveLoading(true);
    setArchiveError("");
    fetchArchivedWorkspaces().then(groups => {
      if (live) setArchiveGroups(groups);
    }).catch(() => {
      if (live) setArchiveError("Could not load archived tasks.");
    }).finally(() => { if (live) setArchiveLoading(false); });
    return () => { live = false; };
  }, [archiveOpen, commandCenterOpen,archiveRevision, workspaces]);

  // A chat that is in no list was archived, or was opened from a link to an archived one.
  const selectedUnknown = !!selectedSessionId && !selectedUnified && !selectedImportedRecord &&
    (!selectedLiveSession || !!selectedLiveSession.importedAt);
  const needsArchived = archivedLeftOut && (archiveOpen || commandCenterOpen || selectedUnknown ||
    sidebarController.sidebarState.visibility.showArchived);
  useEffect(() => {
    if (!needsArchived) return;
    let live = true;
    setArchivedListFailed(false);
    const mark = sessionChanges.mark();
    fetchImportedSessions(true).then(list => {
      const changes = sessionChanges.since(mark);
      // After a newer list this effect runs again.
      if (!live || !changes) return;
      setImportedSessions(mergeRecords(list, changes));
      setArchivedLeftOut(false);
    }).catch(() => {
      if (live) setArchivedListFailed(true);
    });
    return () => { live = false; };
  }, [needsArchived, archiveOpen, commandCenterOpen, sessionChanges, archiveRevision, syncGeneration, listReads]);

  const archiveRows = useMemo(() => {
    if (!archiveOpen) return [];
    const chats = new Map<string, ArchivedChat>();
    for (const c of Object.values(chatSessionsMap)) {
      if (c.parentSessionId || c.sideChat) continue;
      const date = c.archivedAt ?? hiddenChats.get(c.sessionId);
      if (date && !c.importedAt) chats.set(c.sessionId, {
        id: c.sessionId, title: c.title, workspaceId: c.workspaceId,
        archivedAt: date, updatedAt: c.updatedAt,
      });
    }
    for (const c of importedSessions) {
      const date = c.archivedAt ?? hiddenChats.get(c.id);
      if (date) chats.set(c.id, { ...c, archivedAt: date });
    }
    const names = new Map(workspaces.map(w => [w.id, w.git?.repository ?? w.name]));
    for (const group of archiveGroups) names.set(group.id, group.name);
    return groupTasks([...chats.values()], archiveGroups, names);
  }, [archiveOpen, archiveGroups, hiddenChats, workspaces, importedSessions, chatSessionsMap]);

  const handleRestoreSession = async (id: string) => {
    if (restoreLock.current) return;
    const host = hostGenerationRef.current;
    restoreLock.current = true;
    setRestoring(true);
    try {
      const groups = await fetchArchivedWorkspaces();
      if (host !== hostGenerationRef.current) return;
      const group = groups.find(w => w.sessionIds.includes(id));
      const chat = chatSessionsMap[id];
      const imported = importedSessions.find(s => s.id === id);
      if (group) {
        await restoreWorkspace(group.id);
      } else {
        const owner = groups.find(w => w.id === (chat?.workspaceId ?? imported?.workspaceId));
        // A separately archived chat needs its folder, but must not resume its siblings.
        if (owner) await restoreWorkspace(owner.id, true);
        if (host !== hostGenerationRef.current) return;
        await restoreArchivedChat(id);
      }
      if (host !== hostGenerationRef.current) return;
      if (activeHostKeyRef.current) sessionList.restart();
      else await loadStateFromHttp();
      if (host !== hostGenerationRef.current) return;
      archives.forget(id);
      setArchiveOpen(false);
      setMobileOpen(false);
      sidebarController.selectWorkspace(id);
      selectWorkspaceView(id);
      setBanner(null);
    } catch (err) {
      if (host !== hostGenerationRef.current) return;
      const message = err instanceof Error ? err.message : String(err);
      setBanner({ kind: "error", text: "Restore failed: " + message });
      if (isMobileViewport) setMobileOpen(false);
    } finally {
      restoreLock.current = false;
      setRestoring(false);
    }
  };

  const handleCloseMobile = useCallback(() => setMobileOpen(false), []);


  const handleOpenSchedules = useCallback(() => {
    setMobileOpen(false);
    setActiveView("schedules");
  }, []);

  const handleConsumeRequestedSubagent = useCallback((nonce: number) => {
    setRequestedSubagent((cur) => (cur?.nonce === nonce ? null : cur));
  }, []);
  const handleOpenRunChat = useCallback(
    (sessionId: string) => {
      const parent = rootParentId(chatSessionsMap, sessionId);
      const targetSession = chatSessionsMap[sessionId];
      const parentSession = parent ? chatSessionsMap[parent] : undefined;
      const parentArchived = Boolean(
        parent &&
          (parentSession?.archivedAt ||
            hiddenChats.has(parent) ||
            recordLeftOut(parentSession ?? null) ||
            importedSessions.some((s) => s.id === parent && s.archivedAt)),
      );
      if (parent && !(parentArchived && !targetSession?.archivedAt)) {
        setOpenedRunChatId(parent);
        sidebarController.selectWorkspace(parent);
        handleSelectWorkspace();
        setRequestedSubagent({ parentId: parent, subagentId: sessionId, nonce: ++subagentNonceRef.current });
        return;
      }
      setRequestedSubagent(null);
      setOpenedRunChatId(sessionId);
      sidebarController.selectWorkspace(sessionId);
      handleSelectWorkspace();
    },
    [chatSessionsMap, hiddenChats, importedSessions, recordLeftOut, sidebarController, handleSelectWorkspace],
  );

  const shared = useShareReview();
  // Pairing happens in Settings, so the share screen steps aside until the user is done there.
  const [pairingForShare, setPairingForShare] = useState(false);
  useEffect(() => {
    if (hostKey || activeView !== "settings") setPairingForShare(false);
  }, [hostKey, activeView]);
  const shareKey = (target: ShareTarget) =>
    "chat" in target ? target.chat : draftKey(target.workspaceId, target.newWorktreeOnSend, hostKey);
  // The Mac can go offline, and a chat can go, while the photos are read.
  const shareBlockRef = useRef<(target: ShareTarget) => string | null>(() => null);
  const addShare = async (target: ShareTarget) => {
    const host = hostGenerationRef.current;
    const key = shareKey(target);
    await shareReview.handOver((text, files) => {
      if (host !== hostGenerationRef.current) throw new Error("The paired Mac changed. Choose a chat again.");
      const block = shareBlockRef.current(target);
      if (block) throw new Error(block);
      if (draftSendingKeysRef.current.has(key)) throw new Error("That draft is being sent. Try again in a moment.");
      if (files.length) attachmentDrafts.add(key, files, "chat" in target ? undefined : { deferUpload: true });
      // The draft is saved before the share is forgotten, in case Android closes the app in between.
      flushSync(() => setDraftsBySession((prev) => ({ ...prev, [key]: draftWithShare(prev[key] ?? "", text) })));
      setMobileOpen(false);
      setCommandCenterOpen(false);
      setFind(null);
      if ("chat" in target) handleOpenRunChat(target.chat);
      else if (pendingDraftRef.current?.key === key) selectPersonal(team.leaveRoom, setActiveView);
      else openPendingDraft(target.workspaceId, target.newWorktreeOnSend);
    });
  };

  const handleForked = useCallback<OnForked>(
    async (session, stillHere) => {
      const host = hostGenerationRef.current;
      setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, session));
      // The fork has a folder of its own, whose record holds any setup that waits for approval.
      if (activeHostKeyRef.current) {
        const list = await fetchWorkspaces().catch(() => null);
        if (host !== hostGenerationRef.current) return;
        if (list) setWorkspaces(list);
        sessionList.restart();
      } else {
        await loadStateFromHttp();
      }
      if (host === hostGenerationRef.current && stillHere()) handleOpenRunChat(session.sessionId);
    },
    [loadStateFromHttp, sessionList, handleOpenRunChat],
  );

  const forkedChats = useMemo(
    () => new Set(Object.values(listed).flatMap((chat) => (chat.forkedFrom ? [chat.sessionId] : []))),
    [listed],
  );

  const opened = useRef(false);
  useEffect(() => {
    if (!desktopMac || opened.current) return;
    if (opening.settings) {
      setSettingsJumpTarget({section:"remote",controlId:null,nonce:++jumpNonceRef.current});
      setActiveView("settings");
    } else if (opening.chat) {
      if (!hasInitialRemoteSync) return;
      handleOpenRunChat(opening.chat);
    }
    opened.current=true;
  }, [hasInitialRemoteSync,handleOpenRunChat]);
  useEffect(() => onRemoteTarget(handleOpenRunChat), [handleOpenRunChat]);

  const openPluginScreen = useCallback((screen: ScreenRef) => {
    setMobileOpen(false);
    setPluginScreen(screen);
    setActiveView("plugin");
  }, []);

  useEffect(() => {
    pluginRuntime.setNavigator({
      openScreen: (pluginId, screenId) => openPluginScreen({ pluginId, screenId }),
      // Also reaches a chat that is archived or not listed yet, such as one just started.
      openChat: handleOpenRunChat,
    });
    return () => pluginRuntime.setNavigator(null);
  }, [openPluginScreen, handleOpenRunChat]);

  usePresence(
    activeView === "workspace" && !draftSession ? selectedSessionId : null,
    (chatId) => {
      thisPhone?.lookAt(chatId);
      return wsClientRef.current?.send({ type: "client_presence", chatId }) ?? false;
    },
    syncGeneration,
  );

  useEffect(
    () =>
      subscribeNotificationTargets(window, (target) => {
        // A Mac names its own chats; while another host is shown there is nothing to open. A phone
        // names those of the Mac it is paired with.
        if (getActiveRemoteHost() && !thisPhone) return;
        setMobileOpen(false);
        setCommandCenterOpen(false);
        setFind(null);
        if (target.type === "chat") {
          // Also reaches a chat that is archived or not listed yet.
          handleOpenRunChat(target.chatId);
        } else {
          setOpenScheduleId(target.scheduleId);
          setActiveView("schedules");
        }
      }),
    [handleOpenRunChat],
  );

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

  const handleOpenPluginSettings = useCallback((pluginId: string) => {
    setSettingsJumpTarget({ section: "plugins", controlId: `plugin:${pluginId}`, nonce: ++jumpNonceRef.current });
    setActiveView("settings");
  }, []);

  const handleOpenWorkspaceAccountOrder = useCallback(
    (workspaceKey: string, workspaceName: string, provider?: ProviderId) => {
      setWorkspaceOrderModal({ workspaceKey, workspaceName, provider });
    },
    [],
  );

  const handleOpenAccountSettings = useCallback(
    (provider: ProviderId, workspaceKey?: string | null) => {
      if (workspaceKey) {
        const ws = workspaces.find((w) => accountOrderScopeId(w) === workspaceKey);
        const name = ws?.git?.repository ?? ws?.name ?? "Workspace";
        setWorkspaceOrderModal({ workspaceKey, workspaceName: name, provider });
        return;
      }
      setSettingsJumpTarget({
        section: "providers",
        controlId: `ctrl-providers-tab-${provider}`,
        nonce: ++jumpNonceRef.current,
      });
      setActiveView("settings");
    },
    [workspaces],
  );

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


  const providerPicker = (
    <select
      aria-label="Default provider for new chats"
      className="gm-input"
      value={chatProvider}
      onChange={(e) => chooseProvider(e.target.value as ChatSessionProvider)}
    >
      {providerChoices.map((id) => (
        <option key={id} value={id}>
          {providerName(id)}
        </option>
      ))}
    </select>
  );
  const worktrees = useWorktreeDialogs({
    workspaces,
    providerPicker,
    openChat: async (id) => openPendingDraft(id),
    reload: loadStateFromHttp,
    notify: setBanner,
    hideWhile: (workspaceId, work) =>
      archives.leave(unifiedSessions.filter(s => s.workspaceId === workspaceId).map(s => s.id), async () => {
        await work();
        return "handled";
      }),
  });

  function archiveTask(id: string) {
    const familyIds = new Set(withDescendants(unifiedSessions, id));
    const members = unifiedSessions.filter(s => familyIds.has(s.id));
    // Running tasks (parent or subagents) are asked about first.
    const instant = members.length > 0 && members.every(s => ["idle", "error"].includes(s.status));
    void archives.startArchive(id, () => archiveSingleTask(id, instant), instant);
  }

  function archiveSingleTask(id: string, instant: boolean): Promise<void> {
    const workspaceId = chatSessionsMap[id]?.workspaceId ?? importedSessions.find(s => s.id === id)?.workspaceId;
    // Use the worktree preview for a whole task. A sibling still using the
    // checkout keeps its own chat and working files.
    if (workspaceId && worktrees.places.get(workspaceId)?.managed && !listPartial &&
        !unifiedSessions.some(s => s.workspaceId === workspaceId && s.id !== id)) {
      setMobileOpen(false);
      return worktrees.archive(workspaceId, () => archives.archive(id, false, instant));
    }
    return archives.archive(id, false, instant);
  }

  async function openDeletion(id: string, title: string) {
    // An older folder scan must never replace the chat being confirmed.
    const request = ++deletePreviewSeq.current;
    try {
      const folder = await deletionFolder(id);
      if (request !== deletePreviewSeq.current) return;
      setPendingDelete({ id, title, folder });
    } catch {
      if (request !== deletePreviewSeq.current) return;
      setBanner({ kind: "error", text: "Could not check this chat. Try again." });
    }
  }

  // Fixed handlers and memoized parts keep the sidebar as it is while a reply streams or is typed.
  const sidebarActions = useLatestHandlers({
    onProjectRevealed: () => setRevealProject(null),
    onToggleArchive: () => setArchiveOpen(value => !value),
    onSelectWorkspace: (_: string, row: HTMLButtonElement) => {
      lastChatRow.current = row;
      handleSelectWorkspace();
    },
    onOpenSettings: handleOpenSettings,
    onOpenImport: openBulkImport,
    onAddWorkspace: addFolder,
    onMoveChat: (chat: Parameters<MoveChat>[0], target: Parameters<MoveChat>[1]) => {
      if ("pin" in target) {
        if (!sidebarController.isPinned(chat.id)) sidebarController.togglePin(chat.id);
        return;
      }
      if ("create" in target) {
        setPendingMove(chat.id);
        setNewWsError(null);
        setNewWsPath("");
        setAddWsOpen(true);
        return;
      }
      const pinned = sidebarController.isPinned(chat.id);
      if (pinned && chat.projectId === target.projectId) {
        sidebarController.togglePin(chat.id);
        return;
      }
      const host = hostGenerationRef.current;
      void moveChat(chat.id, target.projectId)
        .then(() => {
          if (host === hostGenerationRef.current && sidebarController.isPinned(chat.id)) {
            sidebarController.togglePin(chat.id);
          }
        })
        .catch(err => {
          if (host === hostGenerationRef.current) {
            setBanner({ kind: "error", text: `Move failed: ${err instanceof Error ? err.message : String(err)}` });
            void loadStateFromHttp();
          }
        });
    },
    onNewChat: () => openPendingDraft(null),
    onRenameChat: async (id: string, title: string) => {
      const host = hostGenerationRef.current;
      const updated = await renameChatSession(id, title);
      if (host === hostGenerationRef.current) {
        setChatSessionsMap(prev => mergeNewerSessionSnapshot(prev, updated));
      }
    },
    onArchiveChat: archiveTask,
    onDeleteChat: openDeletion,
    onNewChatInProject: (projectId: string) => openPendingDraft(projectId),
    onNewWorktreeChat: (id: string) => openPendingDraft(id, true),
    onNewWorktree: worktrees.openNewWorktree,
    onRemoveProject: archives.preview,
    onRestoreWorkspace: handleRestoreSession,
    onOpenWorkspaceAccountOrder:
      activeRemoteHost === null && !nativeMobile ? handleOpenWorkspaceAccountOrder : undefined,
    onToggleWorkspaceSandbox: async (workspaceId: string, next: "off" | "workspace-write") => {
      const host = hostGenerationRef.current;
      try {
        const { workspace: updated } = await updateWorkspaceSandbox(workspaceId, next);
        if (host === hostGenerationRef.current) {
          setWorkspaces((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to update workspace sandbox";
        if (host === hostGenerationRef.current) setBanner({ kind: "error", text: message });
      }
    },
    onOpenActivity: () => {
      team.leaveRoom?.();
      setMobileOpen(false);
      setActiveView("activity");
    },
    onOpenSchedules: handleOpenSchedules,
    onCloseMobile: handleCloseMobile,
  });
  const searchKeys = comboLabel(overrides["app.doubleShift"]??"Double Shift")||comboLabel(overrides["app.commandCenter"]??"Mod+K");
  const searchButton = useMemo(() => (
    <button className="sb-destination us-open" onClick={openSearch}><SearchIcon size={16}/>Search<small>{searchKeys}</small></button>
  ), [searchKeys]);
  const toResume = resumeLater ? recoverable.length : 0;
  const shownPlugin = activeView === "plugin" ? pluginScreen : null;
  const pluginDestinations = useMemo(() => (
    <>
      {toResume > 0 && (
        <button type="button" className="sb-destination" onClick={() => setResumeLater(false)}>
          <span>Chats to resume ({toResume})</span>
        </button>
      )}
      <PluginSidebarItems active={shownPlugin} onOpen={openPluginScreen} />
    </>
  ), [toResume, shownPlugin, openPluginScreen]);
  const sidebarNode = (
    <Sidebar
      {...sidebarActions}
      shareActions={team.shareActions}
      teamNavigation={team.navigation}
      revealProject={revealProject}
      controller={sidebarController}
      phoneConnection={phoneHost ? displayPhase : undefined}
      onRetryPhone={reconnectRemoteHost}
      archivePanel={archiveOpen ? <ArchivedTasks rows={archiveRows} busy={restoring}
        error={archiveError || (archivedListFailed ? "Could not load archived tasks." : "")} loading={archiveLoading || listPartial || archivedLeftOut}
        retry={() => setArchiveRevision(n => n + 1)} back={() => setArchiveOpen(false)}
        open={id => { handleOpenRunChat(id); setMobileOpen(false); }}
        restore={handleRestoreSession} onDeleteChat={openDeletion} /> : undefined}
      places={worktrees.places}
      forkedChats={forkedChats}
      customOrderScopes={customOrderScopes}
      autoReviewWorkspaces={activeRemoteHost === null && !nativeMobile ? autoReviewWorkspaces : undefined}
      onToggleWorkspaceAutoReview={
        activeRemoteHost === null && !nativeMobile ? handleToggleWorkspaceAutoReview : undefined
      }
      sandboxWorkspaceIds={new Set(
        workspaces.filter((ws) => ws.sandboxMode === "workspace-write").map((ws) => ws.id),
      )}
      searchButton={searchButton}
      activityActive={activeView === "activity"}
      schedulesActive={activeView === "schedules"}
      pluginScreenActive={activeView === "plugin"}
      draftActive={activeView === "workspace" && draftSession !== null}
      pluginDestinations={pluginDestinations}
      mobileOpen={isMobileViewport && mobileOpen}
    />
  );

  const projectChoices = () => repositoryBlocks(sidebarController.projected.projectGroups, worktrees.places)
    .map(block => block.kind === "repository"
      ? { id: block.id, name: block.name, workspaceId: block.groups[0]!.project.id, newWorktreeOnSend: true as const }
      : { id: block.id, name: block.group.project.name, workspaceId: block.id });
  const chatPlace = (projectId: string | null) => {
    const project = workspaces.find(w => w.id === projectId);
    if (!project) return "Recents";
    const git = worktrees.places.get(project.id)?.git;
    return git ? `${git.repository} · ${branchLabel({ git }, project.name)}` : project.name;
  };
  const sharePhase = displayPhase === "quiet" || (displayPhase === "connected" && !hasInitialRemoteSync)
    ? "connecting" : displayPhase;
  const shareChats = shared ? unifiedSessions.filter(s => !hiddenChats.has(s.id) && !archives.leaving.has(s.id)) : [];
  const shareProjects = shared ? projectChoices() : [];
  shareBlockRef.current = (target) => {
    if (sharePhase !== "connected") return "The Mac went offline. Add this when it is back.";
    const there = "chat" in target
      ? shareChats.some(s => s.id === target.chat)
      : target.workspaceId === null || shareProjects.some(p => p.workspaceId === target.workspaceId);
    return there ? null : "That chat or project is gone. Choose another one.";
  };
  const shareProvider = (target: ShareTarget) => {
    const key = shareKey(target);
    return heldChoices.get(key)?.provider
      ?? ("chat" in target
        ? unifiedSessions.find(s => s.id === target.chat)?.provider
        : pendingDraft?.key === key ? pendingDraft.provider : undefined)
      ?? chatProvider;
  };
  const drawerOpen = isMobileViewport && mobileOpen;
  const phoneNav = {
    onOpenSidebar: () => setMobileOpen(true),
    onSearch: openSearch,
    hasUpdate: Boolean(hasUpdate),
    connected: connectionPhase === "connected",
    connectionLabel: connectionView?.label ?? "",
  };
  const archiveNotice = drawerOpen ? null : archives.notice;
  const showPlugin = activeView === "plugin" && !!pluginScreen;
  const showDraft = !!draftWorkspace && !!draftSession;
  const showArchived = !!archivedAt && !!selectedLiveSession;
  const hasWorkbench = !team.chat && !showPlugin && activeView !== "activity" && activeView !== "schedules" &&
    (showDraft || (!showArchived && selectedWorkspace && selectedLiveSession));

  return (
    <UsageProvider host={activeRemoteHost?.deviceId ?? "local"} connected={wsConnected}>
      <InlineScheduleProvider revision={schedulesRevision} hostKey={hostKey}>
      {!resumeLater && recoverable.length > 0 && (
        <RestartRecovery sessions={recoverable} workspaces={workspaces} close={() => setResumeLater(true)} />
      )}
      {pendingDelete && !deleted.has(pendingDelete.id) && (
        <DeleteChatDialog
          key={pendingDelete.id}
          title={pendingDelete.title}
          folder={pendingDelete.folder}
          running={!!chatSessionsMap[pendingDelete.id]?.activeTurnId}
          onClose={() => setPendingDelete(null)}
          onConfirm={async trash => {
            const outcome = await deleteChat(pendingDelete.id, trash);
            forgetChat(pendingDelete.id);
            const text = {
              kept: "Chat deleted. All files kept.",
              trashed: "Chat deleted. Original folder moved to Trash.",
              protected: "Chat deleted. The folder was kept because it could not be verified as safe to move.",
              unavailable: "Chat deleted. Trash unavailable. The folder was kept.",
            }[outcome];
            setBanner({ kind: outcome === "trashed" || outcome === "kept" ? "success" : "info", text });
          }}
        />
      )}
      {activeView === "settings" && archives.notice}
      {activeView === "settings" && banner && (
        <div
          className={`gm-banner ${banner.kind}`}
          role="status"
          style={{ position: "sticky", top: 0, zIndex: 50, margin: 0, borderRadius: 0 }}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            className="gm-ghost-btn"
            onClick={() => {
              setBanner(null);
            }}
          >
            Dismiss
          </button>
        </div>
      )}
      {activeView === "settings" ? (
        <SettingsScreen
          pluginsRevision={pluginsRevision}
          settingsItems={settingsItems}
          sidebarState={sidebarController.sidebarState}
          workspaces={workspaces}
          liveConfig={liveConfig}
          liveRelayStatus={liveRelayStatus}
          livePairedDevices={livePairedDevices}
          accountsStore={accountsStore}
          jumpTarget={settingsJumpTarget}
          onSidebarStateChange={sidebarController.applyExternalSidebarState}
          onConfigSynced={setLiveConfig}
          onBackToWorkspace={() => setActiveView("workspace")}
          onOpenCommandCenter={openSearch}
          onPairingLink={offerPairing}
          onProvidersChanged={setProviderCatalogs}
          onSessionsImported={async () => {
            await loadStateFromHttp();
          }}
        />
      ) : (
        <div
          className={`app-shell${desktopSidebarCollapsed ? " sidebar-collapsed" : ""}${
            activeView === "schedules" ? " on-schedules" : ""
          }`}
        >
          <div className="app-mobile-bar">
            <button
              type="button"
              className="sb-icon-btn"
              aria-label={hasUpdate ? "Open sidebar (update available)" : "Open sidebar"}
              onClick={() => setMobileOpen(true)}
            >
              <MenuIcon size={17} />
              {hasUpdate && <span className="sb-update-dot" />}
            </button>
            <span className="sb-brand">Gomsoon</span>
            <span className="gm-status-pill gm-mono" style={{ marginLeft: "auto", visibility: quiet ? "hidden" : undefined }}>
              <span className={`gm-status-dot${connectionView?.dotClass ?? ""}`} />
              {connectionView?.label}
            </span>
            <button className="sb-icon-btn" aria-label="Search everywhere" onClick={openSearch}><SearchIcon size={18}/></button>
          </div>

          {!isMobileViewport && <DesktopSidebar>{sidebarNode}</DesktopSidebar>}

          {drawerOpen && (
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
                {archives.notice}
                {sidebarNode}
              </div>
            </div>
          )}

          <main className="app-main">
            {!hasWorkbench && archiveNotice}
            {team.panel}
            {team.chat ?? (<>
            {team.trigger && !((draftWorkspace && draftSession) || (selectedWorkspace && selectedLiveSession)) && (
              <div className="team-launch">{team.trigger}</div>
            )}
            {banner && (
              <div
                className={`gm-banner ${banner.kind}`}
                role="status"
                style={{ margin: "10px 14px 0" }}
              >
                <span>{banner.text}</span>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="gm-ghost-btn"
                    onClick={() => {
                      setBanner(null);
                    }}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            {activeView === "workspace" && !draftSession && selectedSessionId && archivedAt && (
              <div className="gm-banner info" style={{ margin: "10px 14px 0" }}>
                {desktopSidebarCollapsed && !isMobileViewport && <button className="gm-ghost-btn"
                  onClick={() => setDesktopSidebarCollapsed(false)}>Show sidebar</button>}
                <span>Archived · {selectedLiveSession?.title ?? selectedImportedRecord?.title}</span>
                <button type="button" className="gm-ghost-btn" disabled={restoring}
                  onClick={() => void handleRestoreSession(selectedSessionId)}>
                  {restoring ? "Restoring…" : "Restore"}
                </button>
              </div>
            )}

            {showPlugin ? (
              <PluginScreen
                key={`${pluginScreen.pluginId}/${pluginScreen.screenId}`}
                {...pluginScreen}
                onBack={handleSelectWorkspace}
                onSettings={handleOpenPluginSettings}
                onShowSidebar={desktopSidebarCollapsed ? () => setDesktopSidebarCollapsed(false) : undefined}
              />
            ) : activeView === "activity" ? (
              <Activity key={hostKey} connected={wsConnected} chats={chatSessionsMap}
                onOpenChat={handleOpenRunChat} onClose={() => setActiveView("workspace")}
                showSidebar={!isMobileViewport && desktopSidebarCollapsed ? () => setDesktopSidebarCollapsed(false) : undefined}/>
            ) : activeView === "schedules" ? (
              <SchedulesScreen
                key={activeRemoteHost?.deviceId ?? "local"}
                revision={schedulesRevision}
                openId={openScheduleId}
                onOpenIdChange={setOpenScheduleId}
                narrow={isMobileViewport}
                sidebarHidden={desktopSidebarCollapsed}
                onShowSidebar={() => {
                  if (isMobileViewport) setMobileOpen(true);
                  else setDesktopSidebarCollapsed(false);
                }}
                onClose={() => setActiveView("workspace")}
                workspaces={workspaces}
                catalogs={providerCatalogs}
                chats={chatSessionsMap}
                onOpenChat={handleOpenRunChat}
              />
            ) : showDraft ? (
              <WorkspaceWorkbench
                key={JSON.stringify([hostKey, draftSession.sessionId])}
                hostKey={hostKey}
                teamAction={team.trigger}
                phoneTeam={team}
                archiveNotice={archiveNotice}
                workspace={draftWorkspace}
                privateFolder={pendingDraft?.workspaceId === null}
                isMobileViewport={isMobileViewport}
                phoneNav={phoneNav}
                session={draftSession}
                isDraft
                catalogs={providerCatalogs}
                draft={draftsBySession[draftSession.sessionId] ?? ""}
                onDraftChange={(val) =>
                  setDraftsBySession((prev) => ({
                    ...prev,
                    [draftSession.sessionId]: val,
                  }))
                }
                sessionLoading={false}
                sendError={sendError}
                wsClient={wsClientRef.current}
                wsConnected={wsConnected}
                connectionReady={connectionSettled}
                unreadable={false}
                onReloadChat={async () => null}
                onRewind={undefined}
                onLoadOlder={async () => undefined}
                terminals={terminals}
                subscribeTerminalEvents={subscribeTerminalEvents}
                onSendTurn={handleSendDraftTurn}
                onFollowUp={async () => false}
                onChangeSettings={handleChangeDraftSettings}
                onCancelTurn={async () => undefined}
                onRespondPermission={async () => undefined}
                accountsStore={accountsStore}
                isRemoteHost={activeRemoteHost !== null}
                onOpenAccountSettings={handleOpenAccountSettings}
                isImported={false}
                sidebarCollapsed={desktopSidebarCollapsed}
                onToggleSidebar={() => setDesktopSidebarCollapsed((v) => !v)}
              />
            ) : showArchived ? (
              <ChatTimeline key={selectedLiveSession.sessionId} session={{ ...selectedLiveSession, archivedAt }}
                catalogs={providerCatalogs} draft="" onDraftChange={() => {}} loading={sessionLoading}
                sendError={sendError} onLoadOlder={handleLoadOlder} onFollowUp={async () => false} onSendTurn={async () => {}}
                onCancelTurn={async () => {}} onChangeSettings={async () => {}}
                onRetryAccount={async () => null} onRespondPermission={async () => {}}
                onOpenChat={handleOpenRunChat} />
            ) : selectedWorkspace && selectedLiveSession ? (
              <WorkspaceWorkbench
                key={JSON.stringify([hostKey, selectedLiveSession.sessionId])}
                hostKey={hostKey}
                teamAction={team.trigger}
                phoneTeam={team}
                archiveNotice={archiveNotice}
                workspace={selectedWorkspace}
                privateFolder={!workspaces.some(w => w.id === selectedWorkspace.id)}
                isMobileViewport={isMobileViewport}
                phoneNav={phoneNav}
                session={selectedLiveSession}
                catalogs={providerCatalogs}
                draft={draftsBySession[selectedLiveSession.sessionId] ?? ""}
                onDraftChange={(val) =>
                  setDraftsState(prev => prev.hostKey !== draftsState.hostKey ? prev : ({
                    ...prev,
                    drafts: { ...prev.drafts, [selectedLiveSession.sessionId]: val },
                  }))
                }
                sessionLoading={sessionLoading}
                sendError={sendError}
                wsClient={wsClientRef.current}
                wsConnected={wsConnected}
                connectionReady={connectionSettled}
                unreadable={unreadableChats.has(selectedLiveSession.sessionId)}
                onReloadChat={handleReloadChat}
                onRewind={selectedLiveSession.messagesStale ? undefined : async request => {
                  const { sessionId, messages } = selectedLiveSession;
                  const prompt = "messageId" in request
                    ? messages.find(message => message.id === request.messageId)
                    : undefined;
                  const updated = await rewindChat(sessionId, request).catch(async error => {
                    // A stale revision needs a fresh snapshot before the user tries again.
                    const current = await fetchChatSession(sessionId).catch(() => null);
                    if (current) setChatSessionsMap(prev => mergeNewerSessionSnapshot(prev, current));
                    throw error;
                  });
                  setChatSessionsMap(prev => mergeNewerSessionSnapshot(prev, updated));
                  if (prompt) {
                    setDraftsBySession(prev => {
                      const draft = prev[sessionId] ?? "";
                      const text = draftWithPrompt(draftText(draft), prompt.text);
                      return { ...prev, [sessionId]: editDraft(draft, text, text.length) };
                    });
                    attachmentDrafts.restore(sessionId, prompt.attachments ?? []);
                  }
                }}
                onLoadOlder={handleLoadOlder}
                onForked={handleForked}
                onOpenChat={handleOpenRunChat}
                terminals={terminals}
                subscribeTerminalEvents={subscribeTerminalEvents}
                onSendTurn={handleSendTurn}
                onFollowUp={handleFollowUp}
                onChangeSettings={handleChangeSettings}
                onCancelTurn={handleCancelTurn}
                onRespondPermission={handleRespondPermission}
                onResumeLoop={handleResumeLoop}
                onDismissLoop={handleDismissLoop}
                accountsStore={accountsStore}
                isRemoteHost={activeRemoteHost !== null}
                onOpenAccountSettings={handleOpenAccountSettings}
                isImported={Boolean(selectedUnified?.isImported || selectedImportedRecord)}
                onArchiveSession={isMobileViewport ? undefined : archiveTask}
                sidebarCollapsed={desktopSidebarCollapsed}
                onToggleSidebar={() => setDesktopSidebarCollapsed((v) => !v)}
                sideSession={
                  Object.values(chatSessionsMap)
                    .filter((s) => s.sideChat?.parentSessionId === selectedLiveSession.sessionId && !s.archivedAt)
                    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0] ?? null
                }
                onOpenSideChat={async (passage) => {
                  const created = await openSideChat(selectedLiveSession.sessionId, passage);
                  setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, created));
                  return created;
                }}
                onEnsureSideSessionLoaded={async (id) => {
                  const full = await fetchChatSession(id);
                  setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, full));
                }}
                onSendSideTurn={async (id, prompt) => {
                  await sendChatTurn(id, { prompt });
                }}
                onCancelSideTurn={async (id) => {
                  await cancelChatTurn(id);
                }}
                onRespondSidePermission={async (id, permissionId, decision, confirmedForm) => {
                  await respondToPermission(id, permissionId, decision, confirmedForm);
                }}
                subagents={collectSubagentTree(Object.values(chatSessionsMap), selectedLiveSession.sessionId)}
                requestedSubagent={requestedSubagent}
                onConsumeRequestedSubagent={handleConsumeRequestedSubagent}
                onEnsureSubagentLoaded={async (id) => {
                  const full = await fetchChatSession(id);
                  setChatSessionsMap((prev) => mergeNewerSessionSnapshot(prev, full));
                }}
                onCancelSubagent={async (id) => {
                  await cancelChatTurn(id);
                }}
                onRespondSubagentPermission={async (id, permissionId, decision, confirmedForm) => {
                  await respondToPermission(id, permissionId, decision, confirmedForm);
                }}
              />
            ) : selectedSessionId && unreadableChats.has(selectedSessionId) ? (
              <ChatError key={selectedSessionId} onReload={handleReloadChat} />
            ) : nativeMobile && !activeRemoteHost ? (
              <section className="gm-empty-stage">
                <h1>Pair with your Mac</h1>
                {offerDemo ? (
                  <p className="demo-intro">In Gomsoon Desktop, open Settings → Remote access. Scan the QR code or paste the pairing link.</p>
                ) : (
                  <p>
                    Scan the QR code in Gomsoon Desktop (Settings → Remote access) with your
                    phone&apos;s camera, or paste the one-time pairing link to connect over end-to-end
                    encryption.
                  </p>
                )}
                <div className={offerDemo ? "demo-actions" : undefined}>
                  <button
                    type="button"
                    className="gm-primary-btn"
                    onClick={() => {
                      setSettingsJumpTarget({
                        section: "remote",
                        controlId: "ctrl-remote-qr",
                        nonce: ++jumpNonceRef.current,
                      });
                      setActiveView("settings");
                    }}
                  >
                    Pair with Mac
                  </button>
                  {offerDemo && (
                    <button type="button" className="demo-try" onClick={onDemo}>Try Demo</button>
                  )}
                </div>
                {offerDemo && (
                  <p className="demo-help">Try Demo opens a sample project without connecting to a Mac.</p>
                )}
              </section>
            ) : activeRemoteHost && !hasInitialRemoteSync && phoneHost && displayPhase !== "offline" ? (
              <section className="gm-phone-loading" role="status">
                <span className="ws-spinner" aria-hidden="true" />
                <span><span className="sr-only">Connecting to </span>{activeRemoteHost.hostName}</span>
              </section>
            ) : activeRemoteHost && !hasInitialRemoteSync ? (
              <section className="gm-empty-stage" aria-live="polite">
                <h1>Connecting to {activeRemoteHost.hostName}…</h1>
                <p>
                  {displayPhase === "offline"
                    ? "Waiting to reach your paired Mac over the encrypted relay. Make sure Gomsoon is open on your Mac."
                    : "Restoring your workspaces and active chats over end-to-end encryption."}
                </p>
                {displayPhase === "offline" && (
                  <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="gm-primary-btn"
                      onClick={() => reconnectRemoteHost()}
                    >
                      Retry now
                    </button>
                  </div>
                )}
              </section>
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
                    onClick={addFolder}
                  >
                    + Add workspace folder
                  </button>
                </div>
              </section>
            )}
            </>)}
          </main>
        </div>
      )}

      <dialog
        ref={addWsDialogRef}
        className="gm-dialog"
        aria-label="Add workspace folder"
        onCancel={event => { if (adding) event.preventDefault(); }}
        onClose={() => {
          setAddWsOpen(false);
          setPendingMove(null);
          setNewWsPath("");
          setNewWsError(null);
        }}
      >
        <div className="gm-dialog-surface">
          <div className="gm-dialog-header">
            <h2 style={{ margin: 0, fontSize: 16 }}>Add workspace folder</h2>
            <button
              type="button"
              className="gm-ghost-btn"
              disabled={adding}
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
            {!pendingMove && machines.length > 1 && <div className="mac-line">
              <b>Computer</b><MacSelect value={folderComputer} disabled={adding} onChange={chooseComputer}/>
            </div>}
            {addWsOpen && (pendingMove || machines.length < 2 || (folderComputer===activeComputer && wsConnected)) && <FolderPicker key={hostKey} pickFolder={nativeMobile ? undefined : localFolderPicker(hostKey)} workspaces={workspaces} chats={unifiedSessions} disabled={adding}
              onSelect={path => { setNewWsPath(path); setNewWsError(null); }} />}
            <div className="folder-actions">
              {!pendingMove && providerPicker}
              <button disabled={adding || !folderPath(newWsPath)} type="submit" className="gm-primary-btn" style={{ padding: "8px 14px" }}>
                {pendingMove ? "Move chat" : "Add workspace"}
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

      {worktrees.dialogs}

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

      <FindInChat sessionId={activeView==="workspace"?selectedSessionId:null} request={find} onClose={()=>setFind(null)}
        onResults={()=>{setFind(null);setResumeSearch(true);setCommandCenterOpen(true)}}/>
      <CommandCenterModal
        key={hostKey??"local"}
        open={commandCenterOpen}
        resume={resumeSearch}
        project={selectedWorkspace?.name??""}
        projects={commandCenterOpen ? projectChoices() : []}
        onNewProjectChat={({ workspaceId, newWorktreeOnSend }) => {
          setArchiveOpen(false);
          setMobileOpen(false);
          setFind(null);
          focusSearchDraft.current = true;
          openPendingDraft(workspaceId, newWorktreeOnSend);
        }}
        onSelectProject={id => {
          if (activeView === "settings") setActiveView("workspace");
          setArchiveOpen(false);
          if (isMobileViewport) setMobileOpen(true);
          else setDesktopSidebarCollapsed(false);
          setRevealProject(id);
        }}
        sessions={commandCenterSessions}
        settingsItems={settingsItems}
        extra={[
          {title:"New chat",run:()=>openPendingDraft(null)},
          {title:"Open schedules",run:handleOpenSchedules},
          {title:"Show or hide sidebar",run:()=>isMobileViewport?setMobileOpen(v=>!v):setDesktopSidebarCollapsed(v=>!v)},
          {title:"Open archived tasks",run:()=>{setActiveView("workspace");setArchiveOpen(true);setMobileOpen(true);setDesktopSidebarCollapsed(false)}},
        ]}
        toggles={Object.fromEntries((["showArchived","showEmptyProjects","compactMode"] as const).map((key,i)=>[["ctrl-sidebar-archived","ctrl-sidebar-empty","ctrl-sidebar-compact"][i],{enabled:sidebarController.sidebarState.visibility[key],toggle:()=>sidebarController.toggleVisibility(key)}]))}
        onClose={() => setCommandCenterOpen(false)}
        onSelectSession={id=>{setFind(null);handleOpenRunChat(id);setMobileOpen(false)}}
        onMessage={(id,messageId,query)=>{handleOpenRunChat(id);setMobileOpen(false);setFind({sessionId:id,messageId,query,nonce:Date.now()})}}
        onSelectSetting={handleJumpToSetting}
        onRunAction={handleCommandAction}
        pluginScreen={activeView === "plugin" ? pluginScreen : null}
      />

      {thisPhone && <PhoneOffer phone={thisPhone} />}

      {shared && !pairingForShare && !pendingDeepLinkPair && (
        <ShareScreen
          key={hostKey ?? "unpaired"}
          review={shared}
          photoUrl={photoUrl}
          host={activeRemoteHost && {
            name: activeRemoteHost.hostName,
            phase: sharePhase,
          }}
          chats={shareChats.map(s => ({ id: s.id, title: s.title, place: chatPlace(s.projectId) }))}
          projects={shareProjects}
          draftOf={target => {
            const key = shareKey(target);
            const provider = shareProvider(target);
            return {
              written: !!draftText(draftsBySession[key] ?? "").trim() || draftReplies(draftsBySession[key] ?? "").length > 0,
              files: attachmentDrafts.items(key).length,
              takesPhotos: attachmentSupport(provider, catalogOf(provider)) !== "none",
            };
          }}
          onWrite={message => shareReview.write(message)}
          onRemovePhoto={photo => void shareReview.removePhoto(photo)}
          onCancel={() => void shareReview.cancel()}
          onAdd={addShare}
          onRetry={reconnectRemoteHost}
          onPair={() => {
            setPairingForShare(true);
            setSettingsJumpTarget({ section: "remote", controlId: "ctrl-remote-qr", nonce: ++jumpNonceRef.current });
            setActiveView("settings");
          }}
        />
      )}

      {pendingDeepLinkPair && (
        <div
          className="gm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="gm-pair-confirm-title"
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(9, 13, 22, 0.72)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 16,
            zIndex: 1000,
          }}
        >
          <div
            style={{
              width: "100%",
              maxWidth: 460,
              background: "#131926",
              border: "1px solid rgba(148, 163, 184, 0.22)",
              borderRadius: 12,
              padding: 20,
              display: "flex",
              flexDirection: "column",
              gap: 12,
              color: "#e2e8f0",
            }}
          >
            <h2 id="gm-pair-confirm-title" style={{ margin: 0, fontSize: 16 }}>
              Confirm encrypted pairing
            </h2>
            <p style={{ margin: 0, fontSize: 13.5, color: "#cbd5e1", lineHeight: 1.5 }}>
              Verify this Mac and key fingerprint before connecting:
            </p>
            <dl
              style={{
                margin: 0,
                display: "grid",
                gridTemplateColumns: "92px 1fr",
                gap: "6px 10px",
                fontSize: 12.5,
              }}
            >
              <dt style={{ color: "#94a3b8" }}>Host</dt>
              <dd style={{ margin: 0, fontWeight: 600 }}>{pendingDeepLinkPair.hostName}</dd>
              <dt style={{ color: "#94a3b8" }}>Relay</dt>
              <dd className="gm-mono" style={{ margin: 0 }}>
                {pendingDeepLinkPair.relayHost}
              </dd>
              <dt style={{ color: "#94a3b8" }}>Fingerprint</dt>
              <dd className="gm-mono" style={{ margin: 0, wordBreak: "break-all" }}>
                {pendingDeepLinkPair.fingerprint}
              </dd>
            </dl>
            {desktopMac && <p>Only connect to a Mac you trust. Check its fingerprint. Pairing lets this computer run agents and terminal commands on that Mac.</p>}
            {pendingDeepLinkPair.replacingHostName && (
              <div className="gm-remote-notice err" role="alert" style={{ margin: 0 }}>
                This will replace your current paired host:{" "}
                <strong>{pendingDeepLinkPair.replacingHostName}</strong>.
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
              <button
                type="button"
                className="gm-ghost-btn"
                disabled={confirmingDeepLinkPair}
                onClick={handleCancelDeepLinkPair}
              >
                Cancel
              </button>
              <button
                type="button"
                className="gm-primary-btn"
                disabled={confirmingDeepLinkPair}
                onClick={handleConfirmDeepLinkPair}
              >
                {confirmingDeepLinkPair ? "Pairing…" : "Confirm & pair"}
              </button>
            </div>
          </div>
        </div>
      )}
      {workspaceOrderModal && (
        <WorkspaceAccountOrderModal
          store={accountsStore}
          workspaceKey={workspaceOrderModal.workspaceKey}
          workspaceName={workspaceOrderModal.workspaceName}
          initialProvider={workspaceOrderModal.provider}
          onOpenDefaultSettings={(provider) => handleOpenAccountSettings(provider)}
          onClose={() => setWorkspaceOrderModal(null)}
        />
      )}
      <PluginConsent />
      {archives.dialogs}
      <PluginToasts />
      </InlineScheduleProvider>
    </UsageProvider>
  );
}
