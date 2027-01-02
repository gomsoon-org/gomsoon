import type { PromptDraft } from "./prompt-choices";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  accountOrderScopeId,
  isBuiltinProvider,
  resolveProviderAccountOrder,
  resolveSandboxMode,
  type ChatSessionState,
  type GitDiffScope,
  type ProviderCatalogSnapshot,
  type PermissionDecision,
  type UpdateChatSettingsRequest,
  type ProviderId,
  type TerminalSessionSummary,
  type WorkspaceDiffResponse,
  type WorkspacePullRequestResponse,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import {
  createTerminal,
  decideWorkspaceSetup,
  deleteTerminal,
  fetchWorkspaceDiff,
  fetchWorkspacePullRequest,
  fetchWorktreeOptions,
  retryQuotaWait,
  updateSessionGoal,
  type DaemonWsClient,
  type TerminalWsEvent,
} from "../api";
import type { OutgoingTurn } from "../lib/provider-switch";
import type { FollowUpAction } from "../lib/follow-ups";
import type { AccountsStore } from "../accounts/accounts-store";
import { buildWeeklyWindowsMap } from "../accounts/accounts-state";
import { describeHeaderAccount, retryAccount } from "../accounts/chat-account-view";
import { useUsage } from "../usage/Usage";
import { BranchIcon, ForkIcon } from "../sidebar/SidebarIcons";
import { ChatAccountStatus } from "../accounts/ChatAccountStatus";
import { ChatError, ChatErrorBoundary, type ReloadChat } from "./ChatError";
import { activeView, canFitSplitWorkbench, closeFile, closeSplitPane, Divider, fileKey, isWebTab, openFile, openInSecondarySplit, openWebTab, setPrimaryView, setSecondaryView, splitViews, toggleSplit, updateWebTab, useChatPanels, type OpenFile, type OpenTab, type ToolKey, type WebTab } from "./ChatPanels";
import { newRequestId } from "../failed-sends";
import { addReply } from "./passage-replies";
import { SideChatPane } from "./SideChatPane";
import { PlanReviewPane } from "./PlanReviewPane";
import { SessionGoalBar } from "./SessionGoalBar";
import { SubagentOpenContext, SubagentsPane } from "./SubagentsPane";
import { ChatTimeline, type ChatTimelineProps } from "./ChatTimeline";
import { DiffViewer } from "./DiffViewer";
import { PrReviewPanel } from "./PrReviewPanel";
import { FilePanes, FileTabs, SplitPaneIcon, WORKBENCH_TAB_DRAG_MIME } from "./FilePanel";
import { FilePanelContext, WebPanelContext } from "./ReplyFiles";
import { isWebAddress, webTabs } from "../lib/web-links";
import { usePageFind } from "../lib/page-find";
import { PhoneHeader, type PhoneNav, type PhoneView } from "./PhoneHeader";
import { PtyTerminal } from "./PtyTerminal";
import { useBackHandler } from "../lib/back-stack";
import { TerminalTabs } from "./worktrees/TerminalTabs";
import { workspaceTerminal } from "./worktrees/setup-view";
import { SetupCard } from "./worktrees/SetupCard";
import { PluginWorkbenchTabPane, usePluginWorkbenchTabs } from "../plugins/app/surfaces";

export interface WorkspaceWorkbenchProps {
  hostKey?: string | null;
  archiveNotice?: React.ReactNode;
  teamAction?: React.ReactNode;
  /** The same for a phone, where the buttons are in a menu and the notice stays in view. */
  phoneTeam?: { buttons?: React.ReactNode; notice?: React.ReactNode; pending?: boolean };
  workspace: WorkspaceRecord;
  isMobileViewport: boolean;
  phoneNav: PhoneNav;
  session: ChatSessionState;
  isDraft?: boolean;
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
  onRewind: ChatTimelineProps["onRewind"];
  onForked?: ChatTimelineProps["onForked"];
  onOpenChat?: ChatTimelineProps["onOpenChat"];
  onLoadOlder: () => Promise<void>;
  terminals: TerminalSessionSummary[];
  subscribeTerminalEvents: (listener: (event: TerminalWsEvent) => void) => () => void;
  onSendTurn: (input: OutgoingTurn) => Promise<void>;
  onFollowUp: (action: FollowUpAction) => Promise<boolean>;
  onChangeSettings: (change: UpdateChatSettingsRequest) => Promise<void>;
  onCancelTurn: () => Promise<void>;
  onRespondPermission: (permissionId: string, decision: PermissionDecision, confirmedForm?: boolean) => Promise<void>;
  onResumeLoop?: () => Promise<void>;
  onDismissLoop?: () => Promise<void>;
  accountsStore: AccountsStore;
  isRemoteHost: boolean;
  onOpenAccountSettings: (provider: ProviderId, workspaceKey?: string | null) => void;
  onArchiveSession?: (sessionId: string) => void;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  sideSession?: ChatSessionState | null;
  onOpenSideChat?: (passage: { quote: string; messageId?: string }) => Promise<ChatSessionState>;
  onEnsureSideSessionLoaded?: (sessionId: string) => Promise<void>;
  onSendSideTurn?: (sessionId: string, prompt: string) => Promise<void>;
  onCancelSideTurn?: (sessionId: string) => Promise<void>;
  onRespondSidePermission?: (sessionId: string, permissionId: string, decision: PermissionDecision, confirmedForm?: boolean) => Promise<void>;
  subagents?: readonly ChatSessionState[];
  requestedSubagent?: { parentId: string; subagentId: string; nonce: number } | null;
  onConsumeRequestedSubagent?: (nonce: number) => void;
  onEnsureSubagentLoaded?: (sessionId: string) => Promise<void>;
  onCancelSubagent?: (sessionId: string) => Promise<void>;
  onRespondSubagentPermission?: (sessionId: string, permissionId: string, decision: PermissionDecision, confirmedForm?: boolean) => Promise<void>;
}

export function WorkspaceWorkbench({
  hostKey = null,
  archiveNotice,
  teamAction,
  phoneTeam,
  workspace,
  isMobileViewport,
  phoneNav,
  session,
  isDraft = false,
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
  onRewind,
  onForked,
  onOpenChat,
  onLoadOlder,
  terminals,
  subscribeTerminalEvents,
  onSendTurn,
  onFollowUp,
  onChangeSettings,
  onCancelTurn,
  onRespondPermission,
  onResumeLoop,
  onDismissLoop,
  accountsStore,
  isRemoteHost,
  onOpenAccountSettings,
  onArchiveSession,
  sidebarCollapsed = false,
  onToggleSidebar,
  sideSession = null,
  onOpenSideChat,
  onEnsureSideSessionLoaded,
  onSendSideTurn,
  onCancelSideTurn,
  onRespondSidePermission,
  subagents = [],
  requestedSubagent = null,
  onConsumeRequestedSubagent,
  onEnsureSubagentLoaded,
  onCancelSubagent,
  onRespondSubagentPermission,
}: WorkspaceWorkbenchProps) {
  const { layout, change } = useChatPanels(hostKey, session.sessionId);
  const { diff: diffOpen, pr: prOpen, terminal: termOpen, side: sideOpen, subagents: subagentsOpen, plan: planOpen, selected: selectedTerminalId } = layout;
  const [phoneSideOpen, setPhoneSideOpen] = useState(false);
  const [phoneSubagentOpen, setPhoneSubagentOpen] = useState(false);
  const [phonePlanOpen, setPhonePlanOpen] = useState(false);
  const [goalCollapsed, setGoalCollapsed] = useState(false);
  const [goalClearing, setGoalClearing] = useState(false);
  const [selectedSubagentId, setSelectedSubagentId] = useState<string | null>(null);
  const [sideOpeningError, setSideOpeningError] = useState<string | null>(null);
  const savedScrollTopRef = useRef<number | null>(null);
  const chatColRef = useRef<HTMLElement>(null);

  const captureMainScroll = useCallback(() => {
    const scroller = chatColRef.current?.querySelector<HTMLElement>(".ws-scroll");
    if (scroller) savedScrollTopRef.current = scroller.scrollTop;
  }, []);

  const restoreMainScroll = useCallback(() => {
    const top = savedScrollTopRef.current;
    if (top === null) return;
    savedScrollTopRef.current = null;
    requestAnimationFrame(() => {
      const scroller = chatColRef.current?.querySelector<HTMLElement>(".ws-scroll");
      if (scroller) scroller.scrollTop = top;
    });
  }, []);

  const openSidePane = useCallback(() => {
    setActivePluginTabKey(null);
    captureMainScroll();
    if (isMobileViewport) {
      setPhoneSideOpen(true);
    } else {
      change(prev => (prev.files.length || prev.splitView ? { side: true, view: "side" } : { side: true }));
    }
  }, [captureMainScroll, change, isMobileViewport]);

  const closeSidePane = useCallback(() => {
    if (isMobileViewport) {
      setPhoneSideOpen(false);
    } else {
      change(prev => (prev.view === "side" ? { side: false, view: null } : { side: false }));
    }
    restoreMainScroll();
  }, [change, isMobileViewport, restoreMainScroll]);

  const openSubagentPane = useCallback((targetId?: string) => {
    setActivePluginTabKey(null);
    captureMainScroll();
    if (targetId) setSelectedSubagentId(targetId);
    else if (!selectedSubagentId && subagents[0]) setSelectedSubagentId(subagents[0].sessionId);
    if (isMobileViewport) {
      setPhoneSubagentOpen(true);
    } else {
      change(prev => (prev.files.length || prev.splitView ? { subagents: true, view: "subagents" } : { subagents: true }));
    }
  }, [captureMainScroll, change, isMobileViewport, selectedSubagentId, subagents]);

  const closeSubagentPane = useCallback(() => {
    if (isMobileViewport) {
      setPhoneSubagentOpen(false);
    } else {
      change(prev => (prev.view === "subagents" ? { subagents: false, view: null } : { subagents: false }));
    }
    restoreMainScroll();
  }, [change, isMobileViewport, restoreMainScroll]);

  const openPlanPane = useCallback(() => {
    setActivePluginTabKey(null);
    captureMainScroll();
    if (isMobileViewport) {
      setPhonePlanOpen(true);
    } else {
      change(prev => (prev.files.length || prev.splitView ? { plan: true, view: "plan" } : { plan: true }));
    }
  }, [captureMainScroll, change, isMobileViewport]);

  const closePlanPane = useCallback(() => {
    if (isMobileViewport) {
      setPhonePlanOpen(false);
    } else {
      change(prev => (prev.view === "plan" ? { plan: false, view: null } : { plan: false }));
    }
    restoreMainScroll();
  }, [change, isMobileViewport, restoreMainScroll]);

  const handleClearGoal = useCallback(async () => {
    if (isDraft || session.archivedAt || goalClearing) return;
    setGoalClearing(true);
    try {
      await updateSessionGoal(session.sessionId, { clear: true });
      closePlanPane();
    } finally {
      setGoalClearing(false);
    }
  }, [closePlanPane, goalClearing, isDraft, session.archivedAt, session.sessionId]);

  const isSessionBusy = session.status === "running" || session.status === "waiting_permission";

  const handleApprovePlan = useCallback(async (note: string) => {
    if (isDraft || session.archivedAt) return;
    await updateSessionGoal(session.sessionId, {
      reviewStatus: "approved",
      reviewNote: note || null,
    });
    const prompt = note
      ? `Plan approved. Proceed with execution.\n\nNotes: ${note}`
      : "Plan approved. Proceed with execution.";
    await onSendTurn({
      prompt,
      seen: { provider: session.provider, mode: session.mode ?? "auto" },
      ...(isSessionBusy ? { behavior: "queue" } : {}),
    });
  }, [isDraft, isSessionBusy, onSendTurn, session.archivedAt, session.mode, session.provider, session.sessionId]);

  const handleRequestPlanChanges = useCallback(async (note: string) => {
    if (isDraft || session.archivedAt) return;
    await updateSessionGoal(session.sessionId, {
      reviewStatus: "revision_requested",
      reviewNote: note || null,
    });
    const prompt = note
      ? `Please revise the plan: ${note}`
      : "Please revise the plan before executing.";
    await onSendTurn({
      prompt,
      seen: { provider: session.provider, mode: session.mode ?? "auto" },
      ...(isSessionBusy ? { behavior: "queue" } : {}),
    });
  }, [isDraft, isSessionBusy, onSendTurn, session.archivedAt, session.mode, session.provider, session.sessionId]);

  const handledSubagentNonceRef = useRef<number | null>(null);
  const openSubagentPaneRef = useRef(openSubagentPane);
  openSubagentPaneRef.current = openSubagentPane;
  const onConsumeRequestedSubagentRef = useRef(onConsumeRequestedSubagent);
  onConsumeRequestedSubagentRef.current = onConsumeRequestedSubagent;

  useEffect(() => {
    if (!requestedSubagent || requestedSubagent.parentId !== session.sessionId) return;
    if (handledSubagentNonceRef.current === requestedSubagent.nonce) return;
    handledSubagentNonceRef.current = requestedSubagent.nonce;
    openSubagentPaneRef.current(requestedSubagent.subagentId);
    onConsumeRequestedSubagentRef.current?.(requestedSubagent.nonce);
  }, [requestedSubagent, session.sessionId]);

  const handleOpenSideChat = useCallback(async (passage: { quote: string; messageId?: string }) => {
    if (!onOpenSideChat) return;
    setActivePluginTabKey(null);
    setSideOpeningError(null);
    captureMainScroll();
    try {
      await onOpenSideChat(passage);
      if (isMobileViewport) setPhoneSideOpen(true);
      else change(prev => (prev.files.length || prev.splitView ? { side: true, view: "side" } : { side: true }));
    } catch (err) {
      setSideOpeningError(err instanceof Error ? err.message : String(err));
    }
  }, [captureMainScroll, change, isMobileViewport, onOpenSideChat]);

  useEffect(() => {
    if (!sideSession) return;
    const visible = isMobileViewport
      ? phoneSideOpen
      : (layout.view || layout.splitView ? (layout.view === "side" || layout.splitView === "side") : layout.side);
    if (visible && (sideSession as ChatSessionState & { messagesStale?: boolean }).messagesStale) {
      void onEnsureSideSessionLoaded?.(sideSession.sessionId);
    }
  }, [sideSession, isMobileViewport, phoneSideOpen, layout.view, layout.splitView, layout.side, onEnsureSideSessionLoaded]);
  const usage = useUsage();
  const [tab, setTab] = useState<PhoneView>("chat");
  const [hiddenNames, setHiddenNames] = useState<string | null>(null);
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
  // Interactive terminals attach to a persisted daemon chat sessionId.
  const canUseTerminal = !privateFolder && !session.archivedAt && !isDraft;
  const hasGoal = Boolean(session.sessionGoal);
  const canShowPr = !privateFolder && Boolean(workspace.git);
  const hasSideChat = Boolean(sideSession?.sideChat);
  const hasSubagents = subagents.length > 0;
  const subagentAlert: "needs_input" | "failed" | null = subagents.some(
    (s) => s.pendingPermissions.length > 0 || s.status === "waiting_permission",
  )
    ? "needs_input"
    : subagents.some((s) => s.status === "error")
      ? "failed"
      : null;
  const tools = [
    ...(hasGoal ? ["plan"] : []),
    ...(hasSubagents ? ["subagents"] : []),
    ...(hasSideChat ? ["side"] : []),
    ...(canShowPr ? ["pr"] : []),
    ...(privateFolder ? [] : ["diff"]),
    ...(canUseTerminal ? ["terminal"] : []),
  ];
  const upperRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<HTMLDivElement>(null);
  const [upperWidth, setUpperWidth] = useState<number | null>(null);
  const [fileSlot, setFileSlot] = useState<HTMLElement | null>(null);
  const [splitFileSlot, setSplitFileSlot] = useState<HTMLElement | null>(null);
  const [splitDropHover, setSplitDropHover] = useState(false);

  const allowSplit = !isMobileViewport && canFitSplitWorkbench(upperWidth, layout.width);
  const { primary: splitPrimary, secondary: splitSecondary } = splitViews(layout, tools, allowSplit);
  const isSideSplit = Boolean(splitPrimary && splitSecondary);
  // With a file open or side-by-side split active, the panel has tabs. Without, it holds the tools alone.
  const view = isMobileViewport ? null : (isSideSplit ? splitPrimary : activeView(layout, tools));
  const secondaryView = isSideSplit ? splitSecondary : null;
  const isToolVisible = (key: ToolKey, open: boolean) =>
    isSideSplit ? (view === key || secondaryView === key) : (view ? view === key : open);
  const showPlanDesktop = hasGoal && isToolVisible("plan", planOpen);
  const showSubagentsDesktop = hasSubagents && isToolVisible("subagents", subagentsOpen);
  const showSideDesktop = hasSideChat && isToolVisible("side", sideOpen);
  const showPrDesktop = canShowPr && isToolVisible("pr", prOpen);
  const showDiffDesktop = !privateFolder && isToolVisible("diff", diffOpen);
  const showTermDesktop = canUseTerminal && isToolVisible("terminal", termOpen);
  const showFile = (view !== null && !tools.includes(view)) || (secondaryView !== null && !tools.includes(secondaryView));
  const canSplitDesktop = !isMobileViewport && allowSplit && tools.length + layout.files.length >= 2;

  const handleToggleSplit = useCallback((targetKey?: string) => {
    setActivePluginTabKey(null);
    change((previous) => toggleSplit(previous, tools, targetKey));
  }, [change, tools]);

  const handleDropToSplit = useCallback((targetKey: string) => {
    setActivePluginTabKey(null);
    change((previous) => openInSecondarySplit(previous, tools, targetKey));
  }, [change, tools]);

  const toggleTool = (tool: ToolKey, shown: boolean) => {
    setActivePluginTabKey(null);
    if (isSideSplit) {
      if (view === tool) {
        change((prev) => closeSplitPane(prev, "primary", tools));
        return;
      }
      if (secondaryView === tool) {
        change((prev) => closeSplitPane(prev, "secondary", tools));
        return;
      }
      change((prev) => setPrimaryView(prev, tools, tool));
      return;
    }
    if (tool === "plan") {
      if (shown) closePlanPane();
      else openPlanPane();
      return;
    }
    if (tool === "side") {
      if (shown) closeSidePane();
      else openSidePane();
      return;
    }
    if (tool === "subagents") {
      if (shown) closeSubagentPane();
      else openSubagentPane();
      return;
    }
    if (view) {
      change({ view: shown ? null : tool });
      return;
    }
    if (tool === "pr") {
      change(shown ? { pr: false } : { pr: true, diff: false, side: false, subagents: false, plan: false });
      return;
    }
    if (tool === "diff") {
      change(shown ? { diff: false } : { diff: true, pr: false });
      return;
    }
    change({ [tool]: !shown });
  };
  const closePanel = () => {
    const hadSide = showSideDesktop || showSubagentsDesktop || showPlanDesktop;
    setActivePluginTabKey(null);
    change({ diff: false, pr: false, terminal: false, side: false, subagents: false, plan: false, files: [], view: null, splitView: null });
    if (hadSide) restoreMainScroll();
  };
  const [tabChange, setTabChange] = useState(0);
  const openPanelFile = useCallback((file: OpenFile) => {
    setActivePluginTabKey(null);
    change(previous => openFile(previous, file));
    setTabChange(count => count + 1);
  }, [change]);
  const openWeb = useCallback((url: string) => {
    setActivePluginTabKey(null);
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    change(previous => openWebTab(previous, { id, url }));
    setTabChange(count => count + 1);
  }, [change]);
  const webPanel = !isMobileViewport && webTabs() ? openWeb : null;
  useEffect(() => webPanel ? webTabs()?.onOpen(url => { if (isWebAddress(url)) webPanel(url); }) : undefined, [webPanel]);
  const changeWebTab = useCallback((key: string, patch: Partial<WebTab>) =>
    change(previous => updateWebTab(previous, key, patch)), [change]);
  const closePanelFile = (key: string) => {
    change(previous => closeFile(previous, key));
    setTabChange(count => count + 1);
  };
  // The reader is in the panel now, so the keys, such as the find shortcut, are about it.
  useEffect(() => {
    if (tabChange) toolsRef.current?.querySelector<HTMLElement>('.reply-tabs [aria-pressed="true"]')?.focus();
  }, [tabChange]);
  const isHtmlFile = (file: OpenTab) => !isWebTab(file) && /\.html?$/i.test(file.path);
  const primaryHtmlFile = showFile && view ? layout.files.find((file) => isHtmlFile(file) && fileKey(file) === view) : undefined;
  const secondaryHtmlFile = showFile && secondaryView ? layout.files.find((file) => isHtmlFile(file) && fileKey(file) === secondaryView) : undefined;
  const activeHtmlKey = primaryHtmlFile ? fileKey(primaryHtmlFile) : (secondaryHtmlFile ? fileKey(secondaryHtmlFile) : null);
  const isPage = activeHtmlKey !== null;
  const find = usePageFind(activeHtmlKey);
  // Files kept from before are read once the paired Mac can answer.
  const [filesReady, setFilesReady] = useState(connectionReady);
  if (connectionReady && !filesReady) setFilesReady(true);
  const mobileTab =
    privateFolder || (!canUseTerminal && tab === "terminal") || (!canShowPr && tab === "pr")
      ? "chat"
      : tab;
  // On a wide screen the tabs are not shown, so there is nothing to go back from.
  useBackHandler(isMobileViewport && mobileTab !== "chat", () => setTab("chat"));

  const [diffScope, setDiffScope] = useState<GitDiffScope>("uncommitted");
  const [diff, setDiff] = useState<WorkspaceDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const diffSeqRef = useRef(0);

  const [prData, setPrData] = useState<WorkspacePullRequestResponse | null>(null);
  const [prLoading, setPrLoading] = useState(false);
  const prSeqRef = useRef(0);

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
  // Setup output belongs to the workspace. Interactive shells belong to a single chat.
  const here = terminals.filter(item => item.workspaceId === workspace.id &&
    (item.purpose === "setup" || item.sessionId === session.sessionId));
  const activeTerminal = workspaceTerminal(here, workspace.id, selectedTerminalId);
  const pluginTabs = usePluginWorkbenchTabs();
  const [activePluginTabKey, setActivePluginTabKey] = useState<string | null>(null);
  const activePluginTab = pluginTabs.find((tab) => tab.key === activePluginTabKey) ?? null;
  const showPluginTab = Boolean(activePluginTab);
  useBackHandler(isMobileViewport && showPluginTab, () => setActivePluginTabKey(null));
  const showPlan = !showPluginTab && !isMobileViewport && showPlanDesktop;
  const showSubagents = !showPluginTab && !isMobileViewport && showSubagentsDesktop;
  const showSide = !showPluginTab && !isMobileViewport && showSideDesktop;
  const showPr = !showPluginTab && (isMobileViewport ? mobileTab === "pr" : showPrDesktop);
  const showDiff = !showPluginTab && (isMobileViewport ? mobileTab === "diff" : showDiffDesktop);
  const showTerminal = !showPluginTab && (isMobileViewport ? mobileTab === "terminal" : showTermDesktop);
  const toolsOpen = showPlan || showSubagents || showSide || showPr || showDiff || showTerminal || showFile || showPluginTab;

  useEffect(() => {
    if (isMobileViewport) {
      setUpperWidth(null);
      return;
    }
    const node = upperRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const next = Math.round(node.getBoundingClientRect().width);
      if (next > 0) setUpperWidth(next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [isMobileViewport]);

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

  // Clear previous PR state immediately on workspace change so stale data never flashes.
  useEffect(() => {
    setPrData(null);
  }, [workspace.id]);

  const refreshPr = useCallback(async () => {
    const seq = ++prSeqRef.current;
    const reqWorkspaceId = workspace.id;
    setPrLoading(true);
    try {
      const next = await fetchWorkspacePullRequest(reqWorkspaceId);
      if (seq !== prSeqRef.current) return;
      if (next.workspaceId !== reqWorkspaceId) return;
      setPrData(next);
    } catch {
      if (seq !== prSeqRef.current) return;
      setPrData({
        workspaceId: reqWorkspaceId,
        branch: workspace.git?.branch ?? null,
        status: "unavailable",
        fetchedAt: new Date().toISOString(),
        pr: null,
      });
    } finally {
      if (seq === prSeqRef.current) {
        setPrLoading(false);
      }
    }
  }, [workspace.id, workspace.git?.branch]);

  const lastMessageId = session.messages.at(-1)?.id;
  const readPrRef = useRef<typeof refreshPr | null>(null);
  useEffect(() => {
    if (!connectionReady || !canShowPr) return;
    if (session.status !== "idle" && readPrRef.current === refreshPr) return;
    const timer = window.setTimeout(() => {
      readPrRef.current = refreshPr;
      void refreshPr();
    });
    return () => window.clearTimeout(timer);
  }, [connectionReady, canShowPr, session.status, lastMessageId, refreshPr]);

  const handleQuotePrItem = useCallback(
    (quote: string) => {
      onDraftChange(addReply(draft, {
        id: newRequestId(),
        quote,
        text: "",
        source: "pr",
      }));
      if (isMobileViewport) {
        setTab("chat");
      }
    },
    [draft, onDraftChange, isMobileViewport],
  );

  // Reads the diff when its workspace or scope changes, and whenever a live turn finishes.
  const readDiffRef = useRef<typeof refreshDiff | null>(null);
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
    change({ selected: setup.terminalId });
    // The pane opens before the new terminal is listed; it must not add a shell.
    termAutoSpawnedWsRef.current = workspaceId;
    setActivePluginTabKey(null);
    if (window.matchMedia("(max-width: 860px)").matches) setTab("terminal");
    else change({ terminal: true, view: "terminal" });
  };

  const handleCreateTerminal = useCallback(
    async (cols: number, rows: number, replaceShellId?: string) => {
      termAutoSpawnedWsRef.current = workspace.id;
      termSuppressedWsRef.current = null;
      setTermCreating(true);
      setTermError(null);
      try {
        if (replaceShellId) await deleteTerminal(replaceShellId).catch(() => undefined);
        const created = await createTerminal({ sessionId: session.sessionId, workspaceId: workspace.id, cols, rows });
        if (shownWorkspaceRef.current === workspace.id) change({ selected: created.id });
      } catch (err) {
        termSuppressedWsRef.current = workspace.id;
        setTermError(err instanceof Error ? err.message : String(err));
      } finally {
        setTermCreating(false);
      }
    },
    [workspace.id, session.sessionId, change],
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

  // Only auto-start on the first open. Restoring a stale tab after a kill or
  // daemon restart must not run a login shell just because the chat was selected.
  useEffect(() => {
    const visible = showTerminal && !sessionLoading && !unreadable;
    if (
      visible &&
      !activeTerminal &&
      !selectedTerminalId &&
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
    showTerminal,
    sessionLoading,
    unreadable,
    activeTerminal,
    selectedTerminalId,
    termCreating,
    wsConnected,
    connectionReady,
    workspace.id,
    handleCreateTerminal,
  ]);

  const pendingCount = session.pendingPermissions.length;
  const diffCount = diff?.files.length ?? 0;
  const activePr = prData?.status === "open" ? prData.pr : null;
  const prNumber = activePr?.number ?? null;
  const prFailingCount = activePr ? activePr.checks.filter((c) => c.state === "fail").length : 0;
  const phone = isMobileViewport ? phoneNav : undefined;
  const branch = session.newWorktreeOnSend ? null : diff?.branch ?? workspace.git?.branch;
  const place = [workspace.git?.repository ?? workspace.name, branch].filter(Boolean).join(" · ");
  const account = (
    <ChatAccountStatus
      store={accountsStore}
      session={session}
      workspaceKey={accountOrderScopeId(workspace)}
      isRemoteHost={isRemoteHost}
      onOpenSettings={onOpenAccountSettings}
    />
  );

  const sandboxActive = resolveSandboxMode(session.sandboxMode, workspace.sandboxMode) === "workspace-write";

  return (
    <div className="ws-root">
      {phone ? <PhoneHeader
        nav={phone}
        title={session.title}
        forked={Boolean(session.forkedFrom)}
        sandboxActive={sandboxActive}
        place={place}
        hiddenNames={mobileTab === "chat" && !showPluginTab ? hiddenNames : null}
        view={mobileTab}
        pluginTitle={showPluginTab ? activePluginTab?.title ?? null : null}
        onView={(next) => {
          setActivePluginTabKey(null);
          setTab(next);
        }}
        diffCount={privateFolder ? null : diffCount}
        showPr={canShowPr}
        prNumber={prNumber}
        prFailingCount={prFailingCount}
        canUseTerminal={canUseTerminal}
        pendingCount={pendingCount}
        account={account}
        menuAlert={phoneTeam?.pending ? "team needs approval" : null}
        subagentCount={subagents.length}
        subagentAlert={subagentAlert}
        onOpenSubagents={() => openSubagentPane()}
      >{phoneTeam?.buttons}</PhoneHeader> : <header className="ws-header">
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
            {session.forkedFrom && <ForkIcon size={14} />}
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
          {account}
          {sandboxActive && (
            <span
              className="ws-badge sandbox"
              title="OS write sandbox active (macOS Seatbelt): writes restricted to active worktree and temp directories"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              </svg>
              Sandbox: Workspace-Write
            </span>
          )}
          {pendingCount > 0 && (
            <span className="ws-badge amber">Needs approval ({pendingCount})</span>
          )}
        </div>

        <div className="ws-header-actions">
          {teamAction}
          {hasSubagents && (
            <button
              type="button"
              className={`ws-btn va-desktop-only${!showPluginTab && showSubagentsDesktop ? " active" : ""}`}
              aria-pressed={!showPluginTab && showSubagentsDesktop}
              onClick={() => toggleTool("subagents", !showPluginTab && showSubagentsDesktop)}
            >
              {subagentAlert && <span className={`subagents-dot is-${subagentAlert}`} aria-hidden="true" />}
              Subagents ({subagents.length})
            </button>
          )}
          {hasSideChat && (
            <button
              type="button"
              className={`ws-btn va-desktop-only${!showPluginTab && showSideDesktop ? " active" : ""}`}
              aria-pressed={!showPluginTab && showSideDesktop}
              onClick={() => toggleTool("side", !showPluginTab && showSideDesktop)}
            >
              Side chat
            </button>
          )}
          {!privateFolder && (
            <>
              {canShowPr && (
                <button
                  type="button"
                  className={`ws-btn va-desktop-only${!showPluginTab && showPrDesktop ? " active" : ""}`}
                  aria-pressed={!showPluginTab && showPrDesktop}
                  onClick={() => toggleTool("pr", !showPluginTab && showPrDesktop)}
                >
                  {prFailingCount > 0 && <span className="pr-header-dot" aria-hidden="true" />}
                  {prNumber ? `PR #${prNumber}` : "PR"}
                </button>
              )}
              <button
                type="button"
                className={`ws-btn va-desktop-only${!showPluginTab && showDiffDesktop ? " active" : ""}`}
                aria-pressed={!showPluginTab && showDiffDesktop}
                onClick={() => toggleTool("diff", !showPluginTab && showDiffDesktop)}
              >
                Diff ({diffCount})
              </button>
              <button
                type="button"
                className={`ws-btn va-desktop-only${!showPluginTab && showTermDesktop ? " active" : ""}`}
                disabled={!canUseTerminal}
                aria-pressed={!showPluginTab && showTermDesktop}
                onClick={() => toggleTool("terminal", !showPluginTab && showTermDesktop)}
              >
                Terminal
              </button>
              {toolsOpen && !view && canSplitDesktop && (
                <button
                  type="button"
                  className="ws-btn va-desktop-only"
                  aria-label="Split pane"
                  title="Split pane"
                  onClick={() => handleToggleSplit()}
                >
                  <SplitPaneIcon />
                </button>
              )}
            </>
          )}
          {pluginTabs.map((tab) => {
            const active = activePluginTab?.key === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                className={`ws-btn va-desktop-only${active ? " active" : ""}`}
                aria-pressed={active}
                onClick={() => setActivePluginTabKey(active ? null : tab.key)}
              >
                {tab.title}
              </button>
            );
          })}
          {!isDraft && (isImported || session.projectId === null) && !session.archivedAt && onArchiveSession && (
            <button
              type="button"
              className="ws-btn"
              onClick={() => onArchiveSession(session.sessionId)}
            >
              Archive
            </button>
          )}
        </div>
      </header>}
      {phone && phoneTeam?.notice && <div className="phone-notice">{phoneTeam.notice}</div>}
      {phone && hasSideChat && !phoneSideOpen && (
        <div className="phone-notice">
          <button type="button" className="ws-btn" onClick={openSidePane}>
            Open side chat
          </button>
        </div>
      )}
      {phone && pluginTabs.length > 0 && (
        <div className="phone-notice" style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          {pendingCount > 0 && showPluginTab && (
            <button
              type="button"
              className="ws-btn amber"
              onClick={() => {
                setActivePluginTabKey(null);
                setTab("chat");
              }}
            >
              Needs approval ({pendingCount})
            </button>
          )}
          {pluginTabs.map((tab) => {
            const active = activePluginTab?.key === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                className={`ws-btn${active ? " active" : ""}`}
                aria-pressed={active}
                onClick={() => setActivePluginTabKey(active ? null : tab.key)}
              >
                {tab.title}
              </button>
            );
          })}
        </div>
      )}
      {sideOpeningError && (
        <div className="phone-notice" role="alert">
          {sideOpeningError}
        </div>
      )}
      {archiveNotice}

      <div className="va-body">
        <div ref={upperRef} className={`va-upper${toolsOpen ? " with-tools" : ""}${toolsOpen && isSideSplit ? " with-split-tools" : ""}`}
          style={{ "--tool-width": layout.width + "%" } as React.CSSProperties}>
          <section
            ref={chatColRef}
            className={`va-chat-col${mobileTab !== "chat" || showPluginTab ? " va-desktop-only" : ""}`}
            aria-label="Streaming chat timeline"
          >
            <SessionGoalBar
              sessionGoal={session.sessionGoal}
              collapsed={goalCollapsed}
              planOpen={isMobileViewport ? phonePlanOpen : !showPluginTab && showPlanDesktop}
              clearing={goalClearing}
              onToggleCollapsed={() => setGoalCollapsed((v) => !v)}
              onTogglePlan={() => {
                if (isMobileViewport) {
                  setPhonePlanOpen((v) => !v);
                } else {
                  toggleTool("plan", !showPluginTab && showPlanDesktop);
                }
              }}
              onClear={() => void handleClearGoal()}
            />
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
                <FilePanelContext.Provider value={isMobileViewport ? null : openPanelFile}>
                <WebPanelContext.Provider value={webPanel}>
                <SubagentOpenContext.Provider value={hasSubagents ? (id) => openSubagentPane(id) : null}>
                <ChatTimeline
                  workspaceSandboxMode={workspace.sandboxMode}
                  usageAccount={(provider) => {
                    const snapshot = accountsStore.getSnapshot();
                    if (isRemoteHost || !snapshot.hydrated || !isBuiltinProvider(provider)) return undefined;
                    const pool = snapshot.accounts.providers[provider];
                    if (!pool) return undefined;
                    const nowMs = Date.now();
                    const { accounts } = resolveProviderAccountOrder(
                      pool,
                      accountOrderScopeId(workspace),
                      {
                        weeklyWindowsByAccountId: buildWeeklyWindowsMap(usage?.accounts, provider),
                        nowMs,
                      },
                    );
                    return describeHeaderAccount(
                      session.provider === provider ? session : { status: "idle" },
                      { ...pool, accounts }, nowMs,
                    ).accountId;
                  }}
                  session={session}
                  isDraft={isDraft}
                  phone={isMobileViewport}
                  onHiddenNames={setHiddenNames}
                  wsConnected={wsConnected}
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
                  onResumeLoop={onResumeLoop}
                  onDismissLoop={onDismissLoop}
                  onRetryAccount={(provider, id) =>
                    provider === "antigravity" && !accountsStore.getSnapshot().accounts.providers.antigravity.accounts.some((account) => account.id === id)
                      ? retryQuotaWait(session.sessionId).then(
                          () => null,
                          (err) => (err instanceof Error ? err.message : String(err)),
                        )
                      : retryAccount(accountsStore, provider, id)
                  }
                  onRewind={onRewind}
                  onForked={onForked}
                  onSideChat={onOpenSideChat && !isDraft ? (passage) => void handleOpenSideChat(passage) : undefined}
                  onOpenChat={onOpenChat}
                  onLoadOlder={onLoadOlder}
                  files={view && fileSlot && filesReady && createPortal(
                    <FilePanes
                      sessionId={session.sessionId}
                      files={layout.files}
                      view={view}
                      secondaryView={secondaryView}
                      secondarySlot={splitFileSlot}
                      find={find}
                      onWebTab={changeWebTab}
                    />, fileSlot)}
                />
                </SubagentOpenContext.Provider>
                </WebPanelContext.Provider>
                </FilePanelContext.Provider>
              </ChatErrorBoundary>
            )}
          </section>

          {toolsOpen && !isMobileViewport && (
            <Divider vertical value={layout.width} resize={width => change({ width })}
              collapse={closePanel} />
          )}
          {toolsOpen && (() => {
            if (showPluginTab && activePluginTab) {
              return (
                <div ref={toolsRef} className="va-tools">
                  <PluginWorkbenchTabPane
                    tab={activePluginTab}
                    agentId={session.sessionId}
                    workspaceId={workspace.id}
                    onClose={() => setActivePluginTabKey(null)}
                  />
                </div>
              );
            }
            const renderToolPane = (key: string, hideHeader: boolean) => {
              if (key === "plan" && session.sessionGoal) {
                return (
                  <PlanReviewPane
                    sessionGoal={session.sessionGoal}
                    phone={false}
                    hideHeader={hideHeader}
                    busy={isSessionBusy}
                    disabled={isDraft || Boolean(session.archivedAt)}
                    onApprove={handleApprovePlan}
                    onRequestChanges={handleRequestPlanChanges}
                    onClear={handleClearGoal}
                    onClose={closePlanPane}
                  />
                );
              }
              if (key === "subagents" && hasSubagents) {
                return (
                  <SubagentsPane
                    subagents={subagents}
                    selectedId={selectedSubagentId}
                    parentTitle={session.title}
                    phone={false}
                    hideHeader={hideHeader}
                    onSelect={setSelectedSubagentId}
                    onClose={closeSubagentPane}
                    onEnsureLoaded={onEnsureSubagentLoaded}
                    onCancel={onCancelSubagent}
                    onRespondPermission={onRespondSubagentPermission}
                  />
                );
              }
              if (key === "side" && sideSession?.sideChat) {
                return (
                  <SideChatPane
                    quote={sideSession.sideChat.quote}
                    contextCount={sideSession.sideChat.contextMessageCount}
                    messages={sideSession.messages.slice(sideSession.sideChat.contextMessageCount)}
                    running={sideSession.status === "running"}
                    pendingPermissions={sideSession.pendingPermissions}
                    error={sideSession.error}
                    phone={false}
                    hideHeader={hideHeader}
                    onSend={(prompt) => onSendSideTurn ? onSendSideTurn(sideSession.sessionId, prompt) : Promise.resolve()}
                    onCancel={() => onCancelSideTurn ? onCancelSideTurn(sideSession.sessionId) : Promise.resolve()}
                    onRespondPermission={onRespondSidePermission
                      ? (permId, decision, confirmedForm) => onRespondSidePermission(sideSession.sessionId, permId, decision, confirmedForm)
                      : undefined}
                    onQuoteAnswer={(answerText) => {
                      onDraftChange(addReply(draft, {
                        id: newRequestId(),
                        quote: answerText,
                        text: "",
                        source: "side",
                      }));
                    }}
                    onClose={closeSidePane}
                  />
                );
              }
              if (key === "pr") {
                return (
                  <aside className="va-diff-col" aria-label="Pull request review">
                    <PrReviewPanel
                      data={prData}
                      branchFallback={branch}
                      loading={prLoading}
                      mobile={isMobileViewport}
                      onRefresh={() => void refreshPr()}
                      onQuote={handleQuotePrItem}
                    />
                  </aside>
                );
              }
              if (key === "diff") {
                return (
                  <aside className="va-diff-col" aria-label="Workspace diff inspector">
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
                );
              }
              if (key === "terminal") {
                return (
                  <section className="va-term-dock" aria-label="Chat terminal">
                    <PtyTerminal
                      workspaceId={workspace.id}
                      cwd={workspace.cwd}
                      key={activeTerminal?.id}
                      tabs={activeTerminal && (
                        <TerminalTabs terminals={here} active={activeTerminal}
                          creating={termCreating}
                          onAdd={() => void handleCreateTerminal(80, 24)}
                          onClose={id => void handleKillTerminal(id)}
                          onSelect={selected => change({ selected })} />
                      )}
                      terminal={activeTerminal}
                      wsClient={wsClient}
                      wsConnected={wsConnected && connectionReady}
                      creating={termCreating}
                      error={termError}
                      subscribeTerminalEvents={subscribeTerminalEvents}
                      onCreateTerminal={(c, r) => void handleCreateTerminal(c, r)}
                      onRestartTerminal={(c, r) => void handleRestartTerminal(c, r)}
                      onKillTerminal={(id) => void handleKillTerminal(id)}
                      onHide={isMobileViewport ? undefined : () => toggleTool("terminal", true)}
                    />
                  </section>
                );
              }
              return null;
            };

            if (isSideSplit && splitPrimary && splitSecondary) {
              return (
                <div
                  ref={toolsRef}
                  className="va-tools split-x"
                  style={{ "--split-ratio": layout.splitRatio + "%" } as React.CSSProperties}
                >
                  <div className="va-split-pane" data-pane="primary">
                    <FileTabs
                      files={layout.files}
                      tools={tools}
                      view={splitPrimary}
                      diffCount={diffCount}
                      prNumber={prNumber}
                      subagentCount={subagents.length}
                      find={activeHtmlKey === splitPrimary ? find : null}
                      paneRole="primary"
                      onView={(next) => change((prev) => setPrimaryView(prev, tools, next))}
                      onClose={closePanelFile}
                      onClosePanel={closePanel}
                      onCloseSplit={() => change((prev) => closeSplitPane(prev, "primary", tools))}
                      onDropTab={(key) => change((prev) => setPrimaryView(prev, tools, key))}
                    />
                    <div className="reply-panes" ref={setFileSlot} />
                    {renderToolPane(splitPrimary, true)}
                  </div>
                  <Divider
                    vertical
                    fromLeft
                    label="Resize split panes"
                    value={layout.splitRatio}
                    resize={(splitRatio) => change({ splitRatio })}
                    collapse={(edge) => change((prev) => closeSplitPane(prev, edge === "start" ? "primary" : "secondary", tools))}
                  />
                  <div className="va-split-pane" data-pane="secondary">
                    <FileTabs
                      files={layout.files}
                      tools={tools}
                      view={splitSecondary}
                      diffCount={diffCount}
                      prNumber={prNumber}
                      subagentCount={subagents.length}
                      find={activeHtmlKey === splitSecondary ? find : null}
                      paneRole="secondary"
                      onView={(next) => change((prev) => setSecondaryView(prev, tools, next))}
                      onClose={closePanelFile}
                      onClosePanel={closePanel}
                      onCloseSplit={() => change((prev) => closeSplitPane(prev, "secondary", tools))}
                      onDropTab={(key) => change((prev) => setSecondaryView(prev, tools, key))}
                    />
                    <div className="reply-panes" ref={setSplitFileSlot} />
                    {renderToolPane(splitSecondary, true)}
                  </div>
                </div>
              );
            }

            return (
              <div
                ref={toolsRef}
                className={`va-tools${view ? " tabbed" : (showDiff || showPr) && showTerminal ? " split" : ""}${splitDropHover ? " is-drop-target" : ""}`}
                style={{ "--diff-height": layout.split + "%" } as React.CSSProperties}
                onDragOver={(event) => {
                  if (!canSplitDesktop || !event.dataTransfer.types.includes(WORKBENCH_TAB_DRAG_MIME)) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  if (!splitDropHover) setSplitDropHover(true);
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setSplitDropHover(false);
                }}
                onDrop={(event) => {
                  if (!canSplitDesktop) return;
                  const key = event.dataTransfer.getData(WORKBENCH_TAB_DRAG_MIME);
                  setSplitDropHover(false);
                  if (key) {
                    event.preventDefault();
                    handleDropToSplit(key);
                  }
                }}
              >
                {view && (
                  <FileTabs
                    files={layout.files}
                    tools={tools}
                    view={view}
                    diffCount={diffCount}
                    prNumber={prNumber}
                    subagentCount={subagents.length}
                    find={isPage ? find : null}
                    paneRole="single"
                    canSplit={canSplitDesktop}
                    onView={(next) => change({ view: next })}
                    onClose={closePanelFile}
                    onClosePanel={closePanel}
                    onToggleSplit={() => handleToggleSplit()}
                    onDropTab={(key) => handleDropToSplit(key)}
                  />
                )}
                {view && <div className="reply-panes" ref={setFileSlot} />}
                {showPlan && renderToolPane("plan", Boolean(view))}
                {showSubagents && renderToolPane("subagents", Boolean(view))}
                {showSide && renderToolPane("side", Boolean(view))}
                {showPr && renderToolPane("pr", Boolean(view))}
                {showDiff && renderToolPane("diff", Boolean(view))}

                {(showDiff || showPr) && showTerminal && (
                  <Divider value={layout.split} resize={split => change({ split })} />
                )}
                {showTerminal && renderToolPane("terminal", Boolean(view))}
              </div>
            );
          })()}
        </div>
      </div>
      {isMobileViewport && phonePlanOpen && session.sessionGoal && (
        <PlanReviewPane
          sessionGoal={session.sessionGoal}
          phone
          busy={isSessionBusy}
          disabled={isDraft || Boolean(session.archivedAt)}
          onApprove={handleApprovePlan}
          onRequestChanges={handleRequestPlanChanges}
          onClear={handleClearGoal}
          onClose={closePlanPane}
        />
      )}
      {isMobileViewport && phoneSideOpen && sideSession?.sideChat && (
        <SideChatPane
          quote={sideSession.sideChat.quote}
          contextCount={sideSession.sideChat.contextMessageCount}
          messages={sideSession.messages.slice(sideSession.sideChat.contextMessageCount)}
          running={sideSession.status === "running"}
          pendingPermissions={sideSession.pendingPermissions}
          error={sideSession.error}
          phone
          onSend={(prompt) => onSendSideTurn ? onSendSideTurn(sideSession.sessionId, prompt) : Promise.resolve()}
          onCancel={() => onCancelSideTurn ? onCancelSideTurn(sideSession.sessionId) : Promise.resolve()}
          onRespondPermission={onRespondSidePermission
            ? (permId, decision, confirmedForm) => onRespondSidePermission(sideSession.sessionId, permId, decision, confirmedForm)
            : undefined}
          onQuoteAnswer={(answerText) => {
            onDraftChange(addReply(draft, {
              id: newRequestId(),
              quote: answerText,
              text: "",
              source: "side",
            }));
          }}
          onClose={closeSidePane}
        />
      )}
      {isMobileViewport && phoneSubagentOpen && hasSubagents && (
        <SubagentsPane
          subagents={subagents}
          selectedId={selectedSubagentId}
          parentTitle={session.title}
          phone
          onSelect={setSelectedSubagentId}
          onClose={closeSubagentPane}
          onEnsureLoaded={onEnsureSubagentLoaded}
          onCancel={onCancelSubagent}
          onRespondPermission={onRespondSubagentPermission}
        />
      )}
    </div>
  );
}
