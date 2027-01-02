import { SheetContext } from "./ReplyFiles";
import { afterSend, normalizeSheet } from "../lib/sheet-draft";
import { draftText, editDraft, type PromptDraft, renderPrompt } from "./prompt-choices";
import { addReply, changeReply, draftReplies, isIncomplete, removeReply } from "./passage-replies";
import { DraftReplies, FOCUS_MS, PassageReplies, type JumpRequest } from "./PassageReply";
import { newRequestId } from "../failed-sends";
import { ContextMeter, ContextRing } from "./ContextMeter";
import { PromptInput } from "./PromptInput";
import { LocalLinksContext } from "./MarkdownContent";
import { MaskedText } from "./MaskedText";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ForkConfirm, type OnForked } from "./ForkConfirm";
import { ForkDivider } from "./ForkDivider";
import type {
  ChatMessage,
  RewindChatRequest,
  PermissionMode,
  ChatSessionProvider,
  ChatSessionState,
  ProviderCatalogSnapshot,
  SandboxMode,
  PermissionDecision,
  PermissionRequest,
  UpdateChatSettingsRequest,
} from "@gomsoon/protocol";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "@gomsoon/protocol";
import { RewindDialog } from "./RewindDialog";
import { attachmentDrafts, carriesFiles, useAttachmentDrafts } from "../attachments/composer";
import { rememberPreview } from "../attachments/previews";
import { announceAccountSwitch, groupSwitchesByMessage } from "../accounts/chat-account-view";
import { formatMessageTimestamp } from "../lib/format-timestamp";
import { providerName } from "../lib/provider-labels";
import { effortLabel } from "../lib/providers";
import { ChatSettings, ProviderMark } from "./ChatSettings";
import { isUnrestricted, modeChoices, modeText, pickedModel, turnModel, usedMode } from "../lib/chat-options";
import { modeAfterSwitch } from "../lib/chat-preferences";
import { attachmentSupport, heldAfterSend, heldChoices, isOutdated, providerSwitches, type HeldChoice, type OutgoingTurn } from "../lib/provider-switch";
import { BranchIcon } from "../sidebar/SidebarIcons";
import { AttachButton } from "./attachments/AttachButton";
import { replyLength } from "./reply-length";
import {
  asFollowUp,
  BEHAVIOR_LABELS,
  DEFAULT_ACTIVITY_DISPLAY,
  DEFAULT_FOLLOW_UP_SETTINGS,
  isBusy,
  otherBehavior,
  sendShortcuts,
  type FollowUpAction,
  type FollowUpBehavior,
} from "../lib/follow-ups";
import { FollowUpQueue } from "./FollowUps";
import { PluginCards, PluginControls, PluginOverlays } from "../plugins/app/surfaces";
import { ComposerAttachments } from "./attachments/ComposerAttachments";
import { readyToSend } from "./attachments/summary";
import { frontKey } from "../older-messages";
import { draftWithPrompt, lastPrompt } from "./InterruptedNotice";
import { conversation, timelineSegments } from "./conversation";
import { TimelineMessage } from "./TimelineMessage";
import { DockedPlanBar } from "./ToolActivity";
import { QuestionJump } from "./QuestionJump";
import { OlderMessages } from "./OlderMessages";
import { announceQuotaWait, QuotaWaitCard, type RetryAccount } from "./QuotaWaitCard";
import { LoopPauseBanner } from "./LoopPauseBanner";
import { revealMessage, transcripts } from "./transcript-find";
import { createBottomScrollController, isAtBottom, type BottomScrollController } from "./scroll-on-send";

/** What a shared project adds to a chat. Its text comes from other people, and its files are on the host's Mac. */
interface SharedChat {
  author: (messageId: string) => string | undefined;
  /** What a message has below it, such as how its task ended. */
  after: (messageId: string) => React.ReactNode;
  /** Below the last message. */
  end: React.ReactNode;
  empty: string;
  /** Above the message box, or in its place while the chat is read-only. */
  notice: React.ReactNode;
  readOnly: boolean;
  /** A message is on its way. Its draft must stay as it is until the answer, as must its request ID. */
  busy: boolean;
  /** The task behind a message waits for the account limit. */
  paused: (messageId: string) => boolean;
  onPick: (provider: ChatSessionProvider, change: UpdateChatSettingsRequest) => void;
}

export interface ChatTimelineProps {
  /** Turns off what works only on the user's own computer: local files, skills, plugins and uploads. */
  shared?: SharedChat;
  usageAccount?: (provider: ChatSessionState["provider"]) => string | null | undefined;
  session: ChatSessionState;
  isDraft?: boolean;
  /** One row of controls under the message, with short labels. */
  phone?: boolean;
  /** The model and permission while the phone layout has no room for their names, else null. */
  onHiddenNames?: (name: string | null) => void;
  wsConnected?: boolean;
  worktreeBase?: string | null;
  mainFolderAvailable?: boolean;
  /** What each provider's CLI reports. */
  catalogs: readonly ProviderCatalogSnapshot[];
  draft: PromptDraft;
  onDraftChange: (value: PromptDraft) => void;
  loading: boolean;
  sendError: string | null;
  onSendTurn: (input: OutgoingTurn) => Promise<void>;
  /** Resolves to false when the daemon refused the change. */
  onFollowUp: (action: FollowUpAction) => Promise<boolean>;
  onChangeSettings: (change: UpdateChatSettingsRequest) => Promise<void>;
  onCancelTurn: () => Promise<void>;
  onRespondPermission: (permissionId: string, decision: PermissionDecision, confirmedForm?: boolean) => Promise<void>;
  onResumeLoop?: () => Promise<void>;
  onDismissLoop?: () => Promise<void>;
  onRetryAccount: RetryAccount;
  /** Loads what a paired Mac has before the messages in the session. */
  onRewind?: (request: RewindChatRequest) => Promise<void>;
  onLoadOlder: () => Promise<void>;
  /** Messages offer "Fork from here" only with this. */
  onForked?: OnForked;
  /** Opens a side chat for the selected passage without interrupting the main chat. */
  onSideChat?: (passage: { quote: string; messageId?: string }) => void;
  /** Opens another chat, such as the one this was forked from. */
  onOpenChat?: (sessionId: string) => void;
  /** Files beside the chat. They answer into this chat's draft, so they render with it. */
  files?: React.ReactNode;
  /** Workspace default OS write sandbox mode inherited by this chat unless overridden. */
  workspaceSandboxMode?: SandboxMode;
}

export function PluginPermissionNotes({
  permissionId,
  notes,
}: {
  permissionId: string;
  notes?: PermissionRequest["pluginNotes"];
}) {
  if (!notes || notes.length === 0) return null;
  return (
    <div className="ws-perm-plugin-notes" aria-label="Plugin warnings">
      {notes.map((entry, idx) => (
        <div key={`${entry.pluginId}-${idx}`} className="ws-perm-plugin-note">
          <strong>Plugin note ({entry.pluginName}):</strong>{" "}
          <MaskedText text={entry.note} idPrefix={`perm-note-${permissionId}-${idx}`} />
        </div>
      ))}
    </div>
  );
}

function PermissionCard({
  permission,
  busy,
  onRespond,
}: {
  permission: PermissionRequest;
  busy: boolean;
  onRespond: (decision: PermissionDecision) => void;
}) {
  const { confirmation } = permission;
  const showFullInput =
    Boolean(permission.input) && permission.input !== permission.command;
  const sessionScopeLabel = permission.command
    ? "Allow exact command (session)"
    : "Allow same action (session)";

  return (
    <div className="ws-perm-card" data-confirmation={confirmation ? true : undefined} role="alert" aria-label="Tool permission request">
      <div className="ws-perm-head">
        <div className="ws-perm-head-left">
          <span className="ws-badge amber">Permission required</span>
          <strong className="gm-mono">{permission.toolName}</strong>
        </div>
        {!confirmation && permission.cwd && (
          <span className="gm-mono ws-perm-cwd" title={permission.cwd}>
            {permission.cwd}
          </span>
        )}
      </div>
      <div className="ws-perm-summary">
        <MaskedText text={confirmation?.message ?? permission.summary} idPrefix={`perm-sum-${permission.id}`} />
      </div>
      <PluginPermissionNotes permissionId={permission.id} notes={permission.pluginNotes} />
      {(confirmation || permission.command) && (
        <pre className="ws-perm-cmd gm-mono">
          <code>
            <MaskedText
              text={confirmation?.question ?? permission.command ?? ""}
              idPrefix={`perm-cmd-${permission.id}`}
            />
          </code>
        </pre>
      )}
      {showFullInput && (
        <details className="ws-tool-card">
          <summary className="gm-mono" style={{ padding: "5px 9px", fontSize: 11.5 }}>
            Full parameters
          </summary>
          <pre className="ws-perm-cmd gm-mono" style={{ borderRadius: 0, border: "none" }}>
            <code>
              <MaskedText text={permission.input ?? ""} idPrefix={`perm-in-${permission.id}`} />
            </code>
          </pre>
        </details>
      )}
      <div className="ws-perm-actions">
        <button
          type="button"
          className="ws-btn amber"
          disabled={busy}
          onClick={() => onRespond("allow_once")}
        >
          Allow once
        </button>
        {!confirmation && (
          <button
            type="button"
            className="ws-btn"
            disabled={busy}
            onClick={() => onRespond("allow_session")}
          >
            {sessionScopeLabel}
          </button>
        )}
        <button
          type="button"
          className="ws-btn danger"
          disabled={busy}
          onClick={() => onRespond("deny")}
        >
          Deny
        </button>
      </div>
    </div>
  );
}

function SendIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 13V3M3.8 7.2 8 3l4.2 4.2" />
    </svg>
  );
}

interface PendingSend {
  sessionId: string;
  text: string;
  behavior?: FollowUpBehavior;
  attachmentNames: string[];
  beforeMessages: number;
  beforeQueue: number;
}

export function ChatTimeline({
  shared,
  workspaceSandboxMode,
  usageAccount,
  session,
  isDraft = false,
  phone = false,
  onHiddenNames,
  wsConnected = true,
  worktreeBase,
  mainFolderAvailable,
  catalogs,
  draft,
  onDraftChange,
  loading,
  sendError,
  onSendTurn,
  onFollowUp,
  onChangeSettings,
  onCancelTurn,
  onRespondPermission,
  onResumeLoop,
  onDismissLoop,
  onRetryAccount,
  onRewind,
  onLoadOlder,
  onForked,
  onSideChat,
  onOpenChat,
  files,
}: ChatTimelineProps) {
  // A change shows at once, and until the daemon answers it wins over the chat's saved settings.
  const [pending, setPending] = useState<UpdateChatSettingsRequest>({});
  const changeCount = useRef(0);
  // Picked during a reply, or with another provider: the next message carries it.
  const readHeld = () => heldChoices.get(session.sessionId) ?? null;
  const held = useSyncExternalStore(heldChoices.subscribe, readHeld, readHeld);
  const setHeld = useCallback(
    (next: HeldChoice | null) => {
      if (next) heldChoices.set(session.sessionId, next);
      else heldChoices.delete(session.sessionId);
    },
    [session.sessionId],
  );
  const [mainFor, setMainFor] = useState<string | null>(null);
  const useMain = mainFolderAvailable && mainFor === session.sessionId;
  const [pendingSend, setPendingSend] = useState<PendingSend | null>(null);
  const activePending = pendingSend?.sessionId === session.sessionId ? pendingSend : null;
  const submitting = activePending !== null;
  const [cancelling, setCancelling] = useState(false);
  const [permBusyId, setPermBusyId] = useState<string | null>(null);
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  // Kept per chat, so the list does not stay open after switching to another one.
  const [listOpenFor, setListOpenFor] = useState<string | null>(null);
  const [dropping, setDropping] = useState(false);
  const { items: attachments, notice } = useAttachmentDrafts(session.sessionId);
  const [focusedReplyId, setFocusedReplyId] = useState<string | null>(null);
  const [jumpRequest, setJumpRequest] = useState<JumpRequest | null>(null);
  const [resolvedReplyIds, setResolvedReplyIds] = useState<ReadonlySet<string>>(() => new Set());
  const focusReplyTimer = useRef<number | null>(null);
  const selectDraftReply = useCallback((id: string) => {
    setFocusedReplyId(id);
    if (focusReplyTimer.current !== null) window.clearTimeout(focusReplyTimer.current);
    focusReplyTimer.current = window.setTimeout(() => {
      focusReplyTimer.current = null;
      setFocusedReplyId(null);
    }, FOCUS_MS);
  }, []);
  useEffect(() => () => {
    if (focusReplyTimer.current !== null) window.clearTimeout(focusReplyTimer.current);
  }, []);
  const currentReplies = draftReplies(draft);

  const listOpen = listOpenFor === session.sessionId && attachments.length > 0;


  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rows = useMemo(() => timelineSegments(session.messages), [session.messages]);
  const { replies, pending: unanswered } = useMemo(() => conversation(rows), [rows]);
  const pendingKey = JSON.stringify([...unanswered.keys()]);
  const scrollCtrlRef = useRef<BottomScrollController | null>(null);
  if (!scrollCtrlRef.current) {
    scrollCtrlRef.current = createBottomScrollController({
      getElement: () => scrollRef.current,
      onShowJumpChange: setShowJumpBottom,
    });
  }
  const scrollCtrl = scrollCtrlRef.current;
  const [sendScrollSeq, setSendScrollSeq] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // What is put before the messages must not move the ones being read, so they keep their distance
  // from the end. It is measured here, while the page still shows the chat as it was.
  const front = frontKey(session.messages);
  const shownFrontRef = useRef(front);
  const fromEndRef = useRef(0);
  if (front !== shownFrontRef.current && scrollRef.current) {
    fromEndRef.current = scrollRef.current.scrollHeight - scrollRef.current.scrollTop;
  }
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || front === shownFrontRef.current) return;
    shownFrontRef.current = front;
    if (!scrollCtrl.isSticking()) el.scrollTop = el.scrollHeight - fromEndRef.current;
  }, [front]);

  const [loadedOlder, setLoadedOlder] = useState(false);
  const loadOlder = async () => {
    await onLoadOlder();
    setLoadedOlder(true);
  };

  // What a search in this chat needs. See `FindInChat`.
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const loadOlderRef = useRef(loadOlder);
  loadOlderRef.current = loadOlder;
  const reveal = useCallback((messageId: string, query: string, scroll: boolean) => {
    const el = scrollRef.current;
    if (!el) return () => undefined;
    const clear = revealMessage(el, messageId, query, scroll);
    if (scroll) {
      // A match further up stays on show: neither a reply nor an earlier page pulls the chat away.
      scrollCtrl.setSticking(isAtBottom(el), -1);
    }
    return clear;
  }, []);
  useEffect(() => {
    transcripts.publish({
      sessionId: session.sessionId,
      messages: session.messages,
      hasOlderMessages: Boolean(session.hasOlderMessages),
      loading,
      surface: surfaceRef.current,
      loadOlder: () => loadOlderRef.current(),
      reveal,
    });
  }, [session.sessionId, session.messages, session.hasOlderMessages, loading, reveal]);
  useEffect(() => () => transcripts.remove(session.sessionId, reveal), [session.sessionId, reveal]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    scrollCtrl.scrollToBottom(behavior);
  }, [scrollCtrl]);

  const composing = useRef(false);
  composing.current = Boolean(draftText(draft).trim()) || draftReplies(draft).length > 0;
  const replying = useRef(false);
  const isComposing = () => composing.current || replying.current;

  // Auto-follow streaming output only while user is anchored near bottom
  const lastMsg = session.messages.at(-1);
  const lastMsgTextLen = replyLength(session.messages);
  const lastMsgToolSig = lastMsg?.toolCalls.map((t) => `${t.id}:${t.status}`).join(",") ?? "";
  const lastMsgPlanSig = lastMsg?.plan?.entries.map((e) => e.status).join(",") ?? "";
  useEffect(() => {
    scrollCtrl.followIfSticking(isComposing());
  }, [
    session.sessionId,
    session.messages.length,
    lastMsgTextLen,
    lastMsgToolSig,
    lastMsg?.thoughts?.length,
    lastMsg?.thoughts?.at(-1)?.text.length,
    lastMsgPlanSig,
    session.pendingPermissions.length,
    session.accountSwitches?.length,
    session.quotaWait?.waitToken,
    // Members' tasks run side by side, so a message above the last one can grow.
    shared && session.revision,
    scrollCtrl,
  ]);

  useEffect(() => {
    if (sendScrollSeq > 0 && scrollCtrl.isSticking()) {
      scrollCtrl.scrollToBottom("auto");
    }
  }, [sendScrollSeq, scrollCtrl]);

  // The timeline gets shorter when the header or composer wraps, which would hide its last item
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      scrollCtrl.followIfSticking(isComposing());
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollCtrl]);

  const followCards = useCallback(() => {
    scrollCtrl.followIfSticking(isComposing());
  }, [scrollCtrl]);

  // A file dropped outside the chat would otherwise replace the app with the file.
  useEffect(() => {
    const guard = (event: DragEvent) => {
      if (carriesFiles(event.dataTransfer)) event.preventDefault();
    };
    window.addEventListener("dragover", guard);
    window.addEventListener("drop", guard);
    return () => {
      window.removeEventListener("dragover", guard);
      window.removeEventListener("drop", guard);
    };
  }, []);

  // A send that looked failed may have arrived; its files then belong to that message.
  useEffect(() => {
    const sent = [
      ...session.messages.flatMap((m) => m.attachments?.map((a) => a.id) ?? []),
      ...(session.queue?.flatMap((item) => item.attachmentIds ?? []) ?? []),
    ];
    if (sent.length) attachmentDrafts.release(session.sessionId, sent);
  }, [session.sessionId, session.messages, session.queue]);

  const handleScroll = () => scrollCtrl.handleScroll();

  const isActiveRun =
    !shared && (session.status === "running" || session.status === "waiting_permission");
  const isRunning = isActiveRun || (!shared && submitting);

  const [target, setTarget] = useState<{ message: ChatMessage; revision: number } | null>(null);
  const [rewinding, setRewinding] = useState(false);
  const [rewindError, setRewindError] = useState<string | null>(null);
  const canRewind = onRewind && !loading && !submitting && !rewinding && !session.archivedAt &&
    (session.status === "idle" || ((session.provider === "codex" || session.provider === "claude") && session.status === "error")) &&
    !session.activeTurnId && !session.pendingPermissions.length &&
    !session.quotaWait && !session.restartRecovery && !session.pendingDirectoryChange &&
    !session.pendingProviderHandoff && !session.queue?.length && !session.deliveryUnknown && !session.pendingSteers?.length;
  const rewind = async (request: RewindChatRequest) => {
    if (!onRewind || !canRewind || request.revision !== session.revision) return;
    setTarget(null);
    setRewinding(true);
    setRewindError(null);
    try {
      await onRewind(request);
      scrollToBottom();
      textareaRef.current?.focus();
    } catch (error) {
      setRewindError(error instanceof Error ? error.message : String(error));
    } finally {
      setRewinding(false);
    }
  };

  const waitingForQuota = session.status === "waiting_for_quota";
  const quotaPaused = waitingForQuota || Boolean(session.quotaWait);
  const busy = isBusy(session.status);
  const followUps = session.followUpSettings ?? DEFAULT_FOLLOW_UP_SETTINGS;
  const activityDisplay = followUps.activityDisplay ?? DEFAULT_ACTIVITY_DISPLAY;
  const activeStreamingPlan = session.messages.findLast((m) => m.streaming && m.plan?.entries.length)?.plan;
  const prevTurnStatusRef = useRef({ sessionId: session.sessionId, status: session.status, loading });
  const [turnLifecycleNotice, setTurnLifecycleNotice] = useState("");
  useEffect(() => {
    const prev = prevTurnStatusRef.current;
    prevTurnStatusRef.current = { sessionId: session.sessionId, status: session.status, loading };
    if (prev.sessionId !== session.sessionId || loading || prev.loading) {
      setTurnLifecycleNotice("");
      return;
    }
    if (prev.status === session.status) return;
    if (session.status === "running") {
      setTurnLifecycleNotice(`${providerName(session.provider)} started working.`);
    } else if (session.status === "waiting_for_quota") {
      setTurnLifecycleNotice(session.quotaWait ? "" : "Turn paused while waiting for quota.");
    } else if (session.status === "error") {
      setTurnLifecycleNotice(session.error ? "" : "Turn failed.");
    } else if (
      session.status === "idle" &&
      (prev.status === "running" || prev.status === "waiting_permission" || prev.status === "waiting_for_quota")
    ) {
      setTurnLifecycleNotice(`${providerName(session.provider)} finished.`);
    }
  }, [session.sessionId, session.status, session.provider, session.quotaWait, session.error, loading]);
  const shortcutKeys = sendShortcuts(followUps.sendKey);
  const optimisticClear = submitting && !shared;
  const showPendingBubble = optimisticClear &&
    !session.messages.slice(activePending.beforeMessages).some(
      (m) => m.role === "user" && m.text === activePending.text,
    ) &&
    !(session.queue ?? []).slice(activePending.beforeQueue).some(
      (q) => q.prompt === activePending.text,
    );

  const queue = session.queue ?? [];
  const switching = held !== null && held.provider !== session.provider;
  const provider = held?.provider ?? session.provider;
  const catalog = catalogs.find((c) => c.provider === provider);
  const support = shared ? "none" : attachmentSupport(provider, catalog);
  const addFiles = (files: File[]) => {
    if (support === "none" || (support === "images" && files.some(file => !file.type.startsWith("image/")))) {
      attachmentDrafts.setNotice(session.sessionId, support === "none"
        ? shared ? "Shared chats do not accept attachments yet." : "This agent does not accept attachments." : "This agent only accepts images.");
      return;
    }
    attachmentDrafts.add(session.sessionId, files, isDraft ? { deferUpload: true } : undefined);
  };
  const saved = { ...session, ...pending };
  const seen = { provider: session.provider, mode: saved.mode ?? "auto" };
  const chosen = held ?? saved;
  const choice = {
    speed: (switching || chosen.speed !== undefined ? chosen.speed : saved.speed) ?? undefined,
    model: (switching || chosen.model !== undefined ? chosen.model : saved.model) ?? undefined,
    effort:
      (switching || chosen.reasoningEffort !== undefined
        ? chosen.reasoningEffort
        : saved.reasoningEffort) ?? undefined,
    mode: chosen.mode ?? saved.mode ?? "auto",
    // An imported chat, or a Codex thread, has a model of its own even when the app was not told it.
    keepsOwnModel:
      !shared &&
      !switching &&
      (Boolean(session.importedAt) || (session.provider === "codex" && session.messages.length > 0)),
  };
  const models = catalog?.models ?? [];
  const selectedModel = pickedModel(provider, models, choice).model;
  // A refreshed catalog may have dropped a paid tier or even the selected model.
  const speedUnavailable = choice.speed && models.length > 0 &&
    (!selectedModel?.speeds?.some(s => s.id === choice.speed) ||
      (choice.model && choice.model !== selectedModel.id && !selectedModel.aliases?.includes(choice.model)));
  if (speedUnavailable) choice.speed = undefined;
  const mode = usedMode(
    modeChoices(provider, catalog, choice.mode, selectedModel),
    choice.mode,
  );

  const handleChangeSettings = useCallback(
    async (change: UpdateChatSettingsRequest) => {
      const count = ++changeCount.current;
      setPending((previous) => ({ ...previous, ...change }));
      try {
        await onChangeSettings(change);
      } finally {
        if (count === changeCount.current) setPending({});
      }
    },
    [onChangeSettings],
  );

  /** The permission the chat gets with another provider while it is in `current`. */
  const fittingMode = (
    next: ChatSessionProvider,
    modelId: string | null | undefined,
    current: PermissionMode,
  ) => {
    const target = catalogs.find((c) => c.provider === next);
    const { model } = pickedModel(next, target?.models ?? [], { model: modelId ?? undefined });
    return modeAfterSwitch(next, modeChoices(next, target, undefined, model), current);
  };

  const pick = (next: ChatSessionProvider, change: UpdateChatSettingsRequest) => {
    if (shared) return shared.onPick(next, change);
    const carriedSandbox =
      change.sandboxMode !== undefined
        ? { sandboxMode: change.sandboxMode }
        : held && "sandboxMode" in held
          ? { sandboxMode: held.sandboxMode }
          : {};
    if (next === session.provider) {
      if (isRunning || waitingForQuota) {
        setHeld({ ...(held?.provider === next ? held : {}), provider: next, seen, ...carriedSandbox, ...change });
      } else {
        setHeld(null);
        void handleChangeSettings({ ...carriedSandbox, ...change });
      }
      return;
    }
    if (held?.provider === next) {
      setHeld({ ...held, ...carriedSandbox, ...change });
      return;
    }
    setHeld({ provider: next, seen, ...carriedSandbox, ...change, mode: fittingMode(next, change.model, seen.mode) });
  };

  // Another device changed the chat, so this was picked for something it no longer is.
  const outdated = held !== null && isOutdated(held, seen);
  useEffect(() => {
    if (outdated && !submitting) setHeld(null);
  }, [outdated, submitting, setHeld]);

  // What was picked during a reply is saved as soon as it ends.
  useEffect(() => {
    if (!held || outdated || held.provider !== session.provider || isRunning || waitingForQuota) return;
    const { provider: _, seen: __, modePicked: ___, ...change } = held;
    setHeld(null);
    if (Object.keys(change).length > 0) void handleChangeSettings(change);
  }, [held, outdated, session.provider, isRunning, waitingForQuota, setHeld, handleChangeSettings]);

  const outgoingPrompt = renderPrompt(normalizeSheet(draft), provider);
  const ready = readyToSend(outgoingPrompt, attachments) && !draftReplies(draft).some(isIncomplete);
  const picked = pickedModel(provider, models, choice);
  const hasMessage = outgoingPrompt.trim() !== "" || attachments.length > 0;
  const writingFollowUp = phone && busy && (hasMessage || submitting);
  const hiddenNames = writingFollowUp
    ? [
      [picked.label, picked.effort && effortLabel(picked.effort, picked.model)].filter(Boolean).join(" "),
      !isUnrestricted(provider, mode) && modeText(provider, mode).label,
    ].filter(Boolean).join(" · ") : null;
  useEffect(() => {
    onHiddenNames?.(hiddenNames);
    return () => onHiddenNames?.(null);
  }, [hiddenNames, onHiddenNames]);
  const showContext = !switching && !listOpen && !session.pendingPermissions.length;
  const waitingForContext = isRunning && (provider === "claude" || provider === "codex");
  const contextMeter = session.contextUsage && (
    <ContextMeter
      key={`context:${session.sessionId}`}
      usage={session.contextUsage}
      limit={session.contextLimit}
      model={picked.label}
      busy={isRunning || !!queue.length}
      disabled={loading || waitingForQuota || rewinding || !!held || pending.model !== undefined}
      change={onChangeSettings}
      compact={phone}
    />
  );
  const stopResume = session.restartRecovery === "queued" && (
    <button type="button" className="gm-ghost-btn" onClick={onCancelTurn}>Stop resume</button>
  );
  const handleSubmit = async (behavior: FollowUpBehavior = followUps.behavior) => {
    if (rewinding || session.archivedAt || !ready || submitting || shared?.readOnly || shared?.busy) return;
    const sending = attachments;
    const text = outgoingPrompt.trim();
    const nextPending: PendingSend = {
      sessionId: session.sessionId,
      text,
      ...(busy ? { behavior } : {}),
      attachmentNames: sending.map((item) => item.name),
      beforeMessages: session.messages.length,
      beforeQueue: session.queue?.length ?? 0,
    };
    setPendingSend(nextPending);
    setSendScrollSeq((n) => n + 1);
    try {
      const turn = asFollowUp(
        {
          prompt: text,
          firstFolder: session.newWorktreeOnSend
            ? { workspaceId: session.workspaceId, target: useMain ? "main" : "worktree" }
            : undefined,
          ...(switching ? { provider, modePicked: held.modePicked } : {}),
          ...(switching && "sandboxMode" in held ? { sandboxMode: held.sandboxMode } : {}),
          seen: switching ? held.seen : seen,
          mode,
          ...turnModel(provider, models, choice),
          ...(choice.speed || saved.speed || speedUnavailable ? { speed: choice.speed ?? null } : {}),
          ...(sending.length ? { attachmentIds: sending.map((item) => item.id) } : {}),
        },
        { status: session.status, ...seen },
        behavior,
      );
      const follow = scrollCtrl.onTurnSubmitStart(turn);
      try {
        await onSendTurn(turn);
      } catch {
        // The parent displays sendError. Leave draft bindings and uploads intact for retry.
        return;
      }
      // A follow-up to a running reply carries no choice, which therefore stays held.
      if (turn.mode !== undefined) {
        const newer = heldChoices.get(session.sessionId) ?? null;
        setHeld(
          heldAfterSend(held, newer, { provider, mode }, (next) => fittingMode(next, newer?.model, mode)),
        );
      }
      for (const item of sending) rememberPreview(item.id, item.preview);
      attachmentDrafts.release(
        session.sessionId,
        sending.map((item) => item.id),
      );
      setListOpenFor(null);
      if (follow && scrollCtrl.onTurnSubmitSettled(turn)) {
        setSendScrollSeq((n) => n + 1);
      }
    } finally {
      setPendingSend((prev) => (prev === nextPending ? null : prev));
    }
  };

  const handleFollowUp = async (action: FollowUpAction) => {
    const ok = await onFollowUp(action);
    if (scrollCtrl.onFollowUpSettled(action, ok)) {
      setSendScrollSeq((n) => n + 1);
    }
    return ok;
  };

  const handleCancel = async () => {
    if (cancelling) return;
    setCancelling(true);
    try {
      await onCancelTurn();
    } finally {
      setCancelling(false);
    }
  };

  const handlePermission = async (permissionId: string, decision: PermissionDecision) => {
    setPermBusyId(permissionId);
    try {
      const request = session.pendingPermissions.find((p) => p.id === permissionId);
      await onRespondPermission(permissionId, decision, request?.confirmation ? true : undefined);
    } finally {
      setPermBusyId(null);
    }
  };

  const providerLabel = providerName(provider);
  const moves = useMemo(() => providerSwitches(shared ? [] : session.messages), [!shared, session.messages]);
  const quotaWait = session.quotaWait ?? null;
  const latestSwitch = session.accountSwitches?.at(-1);
  const switchesByMessage = useMemo(
    () => groupSwitchesByMessage(session.messages, session.accountSwitches),
    [session.messages, session.accountSwitches],
  );

  const heldText = !held
    ? null
    : switching
      ? session.messages.length > 0
        ? busy && !waitingForQuota
          ? `Switches to ${providerLabel} on your first message after this reply`
          : `Switches to ${providerLabel} on your next message`
        : null
      : isRunning || waitingForQuota
        ? "Changes apply after this reply"
        : null;

  const lastIndex = rows.findLastIndex((m) => !m.plugin);
  const prompt = lastPrompt(session);
  const editLastPrompt =
    session.archivedAt || prompt === null
      ? null
      : () => {
          // The box may still hold that prompt, with its passage replies.
          if (outgoingPrompt.trim() !== prompt.trim()) {
            const text = draftWithPrompt(draftText(draft), prompt);
            onDraftChange(editDraft(draft, text, text.length));
          }
          textareaRef.current?.focus();
        };

  const unansweredIn = (reply?: { visible: { id: string }[] }) =>
    reply?.visible.filter((part) => unanswered.has(part.id)).map((part) => part.id).join() ?? "";
  const canEditLast = editLastPrompt !== null;
  const today = new Date().toDateString();
  const actionsRef = useRef({ editLastPrompt, revision: session.revision });
  actionsRef.current = { editLastPrompt, revision: session.revision };
  const editLast = useCallback(() => actionsRef.current.editLastPrompt?.(), []);
  const askToRewind = useCallback(
    (message: ChatMessage) => setTarget({ message, revision: actionsRef.current.revision }), []);

  const [forking, setForking] = useState<string | null>(null);
  const askToFork = useCallback((message: ChatMessage) => setForking(message.id), []);
  const canFork = Boolean(onForked) && !loading && !isDraft && !session.archivedAt;
  // The daemon forks only what was complete: nothing from the first streaming reply on.
  const complete = useMemo(() => {
    const open = session.messages.findIndex((m) => m.streaming);
    const done = open < 0 ? session.messages : session.messages.slice(0, open);
    return new Set(done.filter((m) => m.role !== "system").map((m) => m.id));
  }, [session.messages]);
  const forkedFrom = session.forkedFrom;
  const inheritedEnd = forkedFrom
    ? rows.findLastIndex((m) => (m.sourceId ?? m.id) === forkedFrom.messageId)
    : -1;

  return (
    <LocalLinksContext.Provider value={!shared}>
    <div
      ref={surfaceRef}
      className={`ws-chat-surface${dropping ? " att-drop" : ""}`}
      onDragOver={(e) => {
        if (session.archivedAt) return;
        if (!carriesFiles(e.dataTransfer)) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(e) => {
        if (session.archivedAt) return;
        if (!carriesFiles(e.dataTransfer)) return;
        e.preventDefault();
        setDropping(false);
        addFiles(Array.from(e.dataTransfer.files));
      }}
    >
      <div
        className="ws-scroll"
        ref={scrollRef}
        onScroll={handleScroll}
        aria-label="Conversation timeline"
      >
        <SheetContext.Provider value={shared || session.archivedAt || loading || rewinding || submitting ? null :
          { sessionId: session.sessionId, draft, onDraftChange }}>
        <div className="ws-timeline">
          {session.hasOlderMessages ? (
            <OlderMessages front={front} paused={loading} onLoad={loadOlder} />
          ) : shared ? (
            session.transcriptTruncated && <div className="ws-older">Earlier messages are unavailable.</div>
          ) : session.importedAt || session.transcriptTruncated ? (
            <div className="gm-banner info" role="note">
              <span>
                {session.importedAt
                  ? `History imported ${formatMessageTimestamp(session.importedAt)}. Later terminal turns are not shown`
                  : "Showing the latest messages"}
                {session.transcriptTruncated ? " (older turns are not shown)" : ""}.
                {" "}Sending a prompt continues the full native session.
              </span>
            </div>
          ) : (
            loadedOlder && <div className="ws-older">Start of the chat</div>
          )}
          {loading && session.messages.length === 0 ? (
            <div className="ws-pane-empty" role="status">
              Loading conversation history…
            </div>
          ) : session.archivedAt && session.messages.length === 0 ? (
            <div className="ws-pane-empty">{sendError || "No messages in this archived chat."}</div>
          ) : shared && session.messages.length === 0 ? (
            <div className="ws-pane-empty">{shared.empty}</div>
          ) : session.messages.length === 0 && !showPendingBubble ? (
            <div className="ws-pane-empty">
              <h2>Start chatting with {providerLabel}</h2>
              {session.newWorktreeOnSend && !useMain ? (
                <p>A new worktree will be created on send.</p>
              ) : session.cwd ? (
                <p>
                  Send a prompt below to run live turns in{" "}
                  <code className="ws-inline-code gm-mono">{session.cwd}</code>.
                </p>
              ) : (
                <p>Gomsoon creates a folder when you send your first message.</p>
              )}
            </div>
          ) : (
            rows.map((msg, index) => (
              <Fragment key={msg.segmentKey ?? msg.id}>
                <TimelineMessage
                  sourceId={msg.sourceId}
                  msg={msg}
                  sessionId={session.sessionId}
                  cwd={session.cwd}
                  author={shared?.author(msg.id)}
                  provider={session.provider}
                  reply={replies.get(msg.id)}
                  unanswered={unansweredIn(replies.get(msg.id))}
                  movedFrom={moves.get(msg.id)?.from}
                  movedTo={moves.get(msg.id)?.to}
                  isStreaming={msg.streaming && !quotaPaused && !shared?.paused(msg.id)}
                  isPaused={Boolean(msg.streaming && (quotaPaused || shared?.paused(msg.id)))}
                  pausedAt={quotaWait?.startedAt}
                  activityDisplay={activityDisplay}
                  today={today}
                  onRewind={canRewind ? askToRewind : undefined}
                  // An earlier part of a steered reply has a `sourceId`; its last part has the menu.
                  onFork={canFork && !msg.sourceId && complete.has(msg.id) ? askToFork : undefined}
                  onEdit={index === lastIndex && !isRunning && canEditLast ? editLast : undefined}
                  notices={switchesByMessage.get(msg.id)}
                />
                {shared?.after(msg.id)}
                {/* Not tied to `canFork`: a reload during a long fork must not drop it. */}
                {onForked && forking === msg.id && !msg.sourceId && !session.archivedAt && (
                  <ForkConfirm
                    key={msg.id}
                    sessionId={session.sessionId}
                    title={session.title}
                    message={msg}
                    onForked={onForked}
                    onClose={() => setForking(null)}
                  />
                )}
                {forkedFrom && index === inheritedEnd && (
                  <ForkDivider
                    title={forkedFrom.title}
                    onOpen={onOpenChat && (() => onOpenChat(forkedFrom.sessionId))}
                  />
                )}
              </Fragment>
            ))
          )}

          {showPendingBubble && (
            <div className="ws-pending-send" role="status" aria-live="polite">
              <article className="ws-msg ws-msg-user ws-msg-pending">
                {activePending.attachmentNames.length > 0 && (
                  <div className="ws-pending-attachments">
                    {activePending.attachmentNames.map((name, i) => (
                      <span key={`${name}-${i}`} className="ws-pending-attachment">{name}</span>
                    ))}
                  </div>
                )}
                {activePending.text && <div className="ws-user-text">{activePending.text}</div>}
              </article>
              <div className="ws-sending-meta">
                <span className="ws-spinner" aria-hidden="true" />
                <span>{activePending.behavior === "queue" ? "Queueing…" : "Sending…"}</span>
              </div>
            </div>
          )}

          {shared?.end}
          {!session.archivedAt && quotaWait && (
            <QuotaWaitCard
              key={quotaWait.waitToken}
              wait={quotaWait}
              onRetryAccount={onRetryAccount}
              onCancelTurn={onCancelTurn}
            />
          )}

          {!session.archivedAt && !shared && <PluginCards agentId={session.sessionId} onGrow={followCards} />}

          {session.error && (
            <div className="gm-banner error" role="alert">
              <span>
                {session.error}
                {session.errorAccountLabel ? ` Account: ${session.errorAccountLabel}.` : ""}
              </span>
              {!isRunning && editLastPrompt && (
                <button type="button" className="ws-btn" onClick={editLastPrompt}>
                  Edit and resend
                </button>
              )}
            </div>
          )}
        </div>
        {files}
        </SheetContext.Provider>
      </div>

      <PassageReplies
        key={`passage:${session.sessionId}`}
        scroll={scrollRef}
        enabled={!session.archivedAt && !loading && !rewinding && !shared?.readOnly}
        busy={submitting || !!shared?.busy}
        writing={replying}
        // A lost connection takes a shared chat off the screen at any time.
        keep={!!shared}
        replies={currentReplies}
        messages={session.messages}
        jumpRequest={jumpRequest}
        onSelectReply={selectDraftReply}
        onResolvedChange={setResolvedReplyIds}
        onSideChat={onSideChat}
        onAdd={(reply) => {
          onDraftChange(addReply(draft, { id: newRequestId(), ...reply }));
          // On a phone this would bring the keyboard back over the chat.
          if (!phone) textareaRef.current?.focus({ preventScroll: true });
        }}
      />

      {showJumpBottom && session.messages.length > 0 && (
        <div className="ws-jump-anchor">
          <button type="button" className="ws-jump-btn" onClick={() => scrollToBottom("smooth")}>
            ↓ Latest
          </button>
        </div>
      )}

      {/* Mounted before the events, because screen readers skip a live region that appears with
          its text. The key starts a new pair per loaded chat, so old events are not announced. */}
      <div key={`${session.sessionId}-${loading}`} className="sr-only">
        <p role="status">{latestSwitch && announceAccountSwitch(latestSwitch)}</p>
        <p role="status">{quotaWait && announceQuotaWait(quotaWait)}</p>
        <p role="status">{heldText}</p>
        <p role="status">{turnLifecycleNotice}</p>
      </div>

      {!session.archivedAt && !shared && (
        <PluginOverlays
          agentId={session.sessionId}
          workspaceId={session.workspaceId}
          forceCollapsed={session.pendingPermissions.length > 0}
        />
      )}

      {!session.archivedAt && <div className={`ws-composer-wrap${listOpen ? " att-open" : ""}${phone ? " phone" : ""}${writingFollowUp ? " composing" : ""}`}>
        {!loading && unanswered.size > 0 && (
          <QuestionJump key={`question-jump:${session.sessionId}:${pendingKey}`} scroll={scrollRef} />
        )}
        {session.pendingPermissions.length > 0 && (
          <div className="ws-perm-stack">
            {session.pendingPermissions.map((perm) => (
              <PermissionCard
                key={perm.id}
                permission={perm}
                busy={permBusyId === perm.id}
                onRespond={(decision) => void handlePermission(perm.id, decision)}
              />
            ))}
          </div>
        )}

        {!shared && session.loopPause && onResumeLoop && onDismissLoop && (
          <LoopPauseBanner
            pause={session.loopPause}
            onResume={onResumeLoop}
            onDismiss={onDismissLoop}
          />
        )}

        {target && (
          <RewindDialog
            message={target.message}
            stale={!canRewind || target.revision !== session.revision}
            onCancel={() => setTarget(null)}
            onConfirm={() => void rewind({ messageId: target.message.id, revision: target.revision })}
          />
        )}
        {rewinding && <div className="ws-switch" role="status">Updating chat…</div>}
        {rewindError && (
          <div className="gm-banner error" role="alert">
            {rewindError}
            <button type="button" className="ws-btn" onClick={() => setRewindError(null)}>Dismiss</button>
          </div>
        )}
        {canRewind && session.undoRewind && (
          <div className="ws-switch">
            <span>You can undo this rewind until you send a message.</span>
            <button type="button" className="ws-btn"
              onClick={() => void rewind({ undoToken: session.undoRewind!, revision: session.revision })}>
              Undo rewind
            </button>
          </div>
        )}
        {attachments.length > MAX_ATTACHMENTS_PER_MESSAGE && (
          <div className="att-notice" role="alert">Remove files to send at most {MAX_ATTACHMENTS_PER_MESSAGE} attachments.</div>
        )}
        {sendError && (
          <div className="gm-banner error" role="alert" style={{ maxWidth: 820, margin: "0 auto 8px" }}>
            <span>{sendError}</span>
          </div>
        )}

        {shared?.notice}
        {heldText && (
          <div className="ws-switch">
            <ProviderMark provider={provider} />
            <span>{heldText}</span>
            <button type="button" className="ws-btn" onClick={() => setHeld(null)}>
              Cancel
            </button>
          </div>
        )}

        {session.deliveryUnknown && (
          <div className="gm-banner error ws-composer-banner" role="alert">
            <span>
              Your last steering message may not have reached the agent. It was not sent again. Check
              the reply before you resend it.
            </span>
          </div>
        )}

        {queue.length > 0 && (
          <FollowUpQueue
            key={`queue:${session.sessionId}`}
            queue={queue}
            paused={session.queuePaused === true}
            busy={busy}
            onAction={handleFollowUp}
          />
        )}

        {activeStreamingPlan && (
          <DockedPlanBar
            key={`plan:${session.sessionId}`}
            plan={activeStreamingPlan}
            paused={quotaPaused}
          />
        )}

        {session.newWorktreeOnSend && (
          <div className="ws-first-folder">
            <BranchIcon />
            <select
              aria-label="Working folder for this chat"
              value={useMain ? "main" : "worktree"}
              disabled={isRunning}
              onChange={event => setMainFor(event.target.value === "main" ? session.sessionId : null)}
            >
              <option value="worktree">New worktree</option>
              <option value="main" disabled={!mainFolderAvailable}>Main folder</option>
            </select>
            {!useMain && worktreeBase && <span title={worktreeBase}>from {worktreeBase}</span>}
          </div>
        )}
        {!phone && showContext && (
          !wsConnected && session.contextUsage ? <div className="context-meter">Context unavailable while offline</div>
          : contextMeter ?? (waitingForContext &&
            <div className="context-meter">Waiting for context usage…</div>)
        )}
        {phone && stopResume}
        {speedUnavailable ? (
          <p role="status" className="ws-composer-banner">The selected speed is unavailable. The next message will use Standard.</p>
        ) : !switching && session.speedNotice && (
          <p role="status" className="ws-composer-banner">{session.speedNotice}</p>
        )}
        {!shared?.readOnly && <div className={`ws-composer-box${mode === "full" ? " full-access" : ""}`}>
          <ComposerAttachments
            key={`attachments:${session.sessionId}`}
            items={optimisticClear ? [] : attachments}
            originalImage={(id) => attachmentDrafts.originalImage(session.sessionId, id)}
            open={listOpen}
            onOpenChange={(open) => setListOpenFor(open ? session.sessionId : null)}
            onRemove={(id) => attachmentDrafts.remove(session.sessionId, id)}
            onRetry={(id) => attachmentDrafts.retry(session.sessionId, id)}
            removeDisabled={submitting}
          />
          {notice && (
            <div className="att-notice" role="status">
              {notice}
            </div>
          )}
          <DraftReplies
            key={`replies:${session.sessionId}`}
            replies={optimisticClear ? [] : currentReplies}
            disabled={submitting || !!shared?.busy}
            focusedId={focusedReplyId}
            resolvedIds={resolvedReplyIds}
            onChange={(id, change) => onDraftChange(changeReply(draft, id, change))}
            onRemove={(id) => onDraftChange(removeReply(draft, id))}
            onJump={(id) => setJumpRequest((prev) => ({ id, seq: (prev?.seq ?? 0) + 1 }))}
          />
          <PromptInput
            key={`prompt:${session.sessionId}`}
            sessionId={session.sessionId}
            suggests={!shared}
            readOnly={submitting || !!shared?.busy}
            suggestionTarget={isDraft ? { workspaceId: session.projectId ?? null } : session.sessionId}
            wsConnected={wsConnected}
            provider={provider}
            textareaRef={textareaRef}
            draft={optimisticClear ? afterSend(draft) : draft}
            onChange={onDraftChange}
            onFiles={addFiles}
            sendKey={followUps.sendKey}
            onSubmit={opposite => void handleSubmit(opposite ? otherBehavior(followUps.behavior) : followUps.behavior)}
            placeholder={busy
              ? `Add a follow-up for ${providerName(session.provider)}…`
              : session.nativeId && !switching
                ? `Continue this ${providerLabel} session…`
                : `Message ${providerLabel}…`
            }
            shortcutHint={`${shortcutKeys.default} to send, ${shortcutKeys.newline} for newline`}
          />
          {phone && !shared && <PluginControls agentId={session.sessionId} />}
          <div className={`ws-composer-bar${busy ? " busy" : ""}`}>
            <div className="ws-composer-pills">
              {support !== "none" && <AttachButton
                imagesOnly={support === "images"}
                onFiles={addFiles}
                onNotice={(message) => attachmentDrafts.setNotice(session.sessionId, message)}
              />}
              <ChatSettings
                shared={!!shared}
                usageAccount={usageAccount}
                provider={provider}
                catalogs={catalogs}
                choice={{ ...choice, mode }}
                leavesRoom={!shared && !held && session.messages.length > 0}
                // A reply waiting for quota resumes with the permission it started with.
                modeDisabled={(waitingForQuota && !switching) || (!!shared && (submitting || shared.busy))}
                sandboxMode={held && "sandboxMode" in held ? (held.sandboxMode ?? null) : (session.sandboxMode ?? null)}
                workspaceSandboxMode={workspaceSandboxMode}
                onPick={pick}
                onPickMode={(next) => {
                  if (switching) setHeld({ ...held, mode: next, modePicked: true });
                  else pick(session.provider, { mode: next });
                }}
                onPickSandbox={
                  shared
                    ? undefined
                    : (next) => {
                        if (switching) setHeld({ ...held, sandboxMode: next });
                        else pick(session.provider, { sandboxMode: next });
                      }
                }
              />
              {!phone && !shared && <PluginControls agentId={session.sessionId} />}
            </div>

            {phone && showContext && (
              !wsConnected && session.contextUsage ? <ContextRing label="Context unavailable while offline" />
              : contextMeter ?? (waitingForContext && <ContextRing label="Waiting for context usage" />)
            )}
            <div className="ws-composer-actions">
              {!phone && stopResume}
              {isActiveRun && (
                <button
                  type="button"
                  className={phone ? "phone-disc stop" : "ws-btn danger"}
                  aria-label={phone ? cancelling ? "Stopping…" : "Stop" : undefined}
                  disabled={cancelling}
                  onClick={() => void handleCancel()}
                >
                  {phone ? <span><i /></span> : cancelling ? "Stopping…" : "■ Stop"}
                </button>
              )}
              {busy ? (
                // The default is last, where Send is, and the only one highlighted.
                (!phone || hasMessage || submitting) && [otherBehavior(followUps.behavior), followUps.behavior].map((behavior) => {
                  const active = submitting && activePending?.behavior === behavior;
                  const busyLabel = behavior === "queue" ? "Queueing…" : "Sending…";
                  return (
                    <button
                      key={behavior}
                      type="button"
                      className={`${phone ? "phone-follow-up" : "ws-btn"}${behavior === followUps.behavior ? " primary" : ""}${active ? " sending" : ""}`}
                      disabled={submitting || !ready}
                      onClick={() => void handleSubmit(behavior)}
                    >
                      {phone ? (
                        <span>
                          {active
                            ? <span className="ws-btn-spinner" aria-hidden="true" />
                            : behavior === followUps.behavior && <SendIcon size={15} />}
                          {active ? busyLabel : BEHAVIOR_LABELS[behavior]}
                        </span>
                      ) : active ? (
                        <>
                          <span className="ws-btn-spinner" aria-hidden="true" />
                          {busyLabel}
                        </>
                      ) : <>
                        {BEHAVIOR_LABELS[behavior]}{" "}
                        <kbd>
                          {behavior === followUps.behavior ? shortcutKeys.default : shortcutKeys.opposite}
                        </kbd>
                      </>}
                    </button>
                  );
                })
              ) : isActiveRun ? null : (
                <button
                  type="button"
                  className={phone ? `phone-disc send${submitting ? " sending" : ""}` : `ws-btn primary${submitting ? " sending" : ""}`}
                  aria-label={phone ? (submitting ? "Sending…" : "Send") : undefined}
                  disabled={submitting || rewinding || !ready || shared?.busy}
                  onClick={() => void handleSubmit()}
                >
                  {phone ? (
                    <span>{submitting ? <span className="ws-btn-spinner" aria-hidden="true" /> : <SendIcon size={18} />}</span>
                  ) : submitting ? (
                    <>
                      <span className="ws-btn-spinner" aria-hidden="true" />
                      Sending…
                    </>
                  ) : <>Send <kbd>{shortcutKeys.default}</kbd></>}
                </button>
              )}
            </div>
          </div>
        </div>}
      </div>}
    </div>
    </LocalLinksContext.Provider>
  );
}
