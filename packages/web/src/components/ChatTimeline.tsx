import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  ChatSessionProvider,
  ChatSessionState,
  ModelDescriptor,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  UpdateChatSettingsRequest,
} from "@gomsoon/protocol";
import { attachmentDrafts, carriesFiles, useAttachmentDrafts } from "../attachments/composer";
import { rememberPreview } from "../attachments/previews";
import { announceAccountSwitch, groupSwitchesByMessage } from "../accounts/chat-account-view";
import { formatMessageTimestamp } from "../lib/format-timestamp";
import { PROVIDER_LABELS } from "../lib/provider-labels";
import { AccountSwitchNotice } from "./AccountSwitchNotice";
import { ChatSettings } from "./ChatSettings";
import { modeText, turnEffort } from "../lib/chat-options";
import { AttachButton } from "./attachments/AttachButton";
import { replyLength } from "./reply-length";
import { PluginCards, PluginControls } from "../plugins/app/surfaces";
import { ComposerAttachments } from "./attachments/ComposerAttachments";
import { SentAttachments } from "./attachments/SentAttachments";
import { readyToSend } from "./attachments/summary";
import { frontKey } from "../older-messages";
import { draftWithPrompt, InterruptedNotice, lastPrompt } from "./InterruptedNotice";
import { MarkdownContent } from "./MarkdownContent";
import { OlderMessages } from "./OlderMessages";
import { announceQuotaWait, QuotaWaitCard, type RetryAccount } from "./QuotaWaitCard";

export const AUTO_MODE_META: Record<
  ChatSessionProvider,
  { label: string; description: string }
> = {
  claude: {
    label: "Auto (Bypass)",
    description: "Skip all permission prompts (Claude bypassPermissions)",
  },
  codex: {
    label: "Auto (Workspace)",
    description: "Edit files and run commands inside Codex workspace-write sandbox without prompting",
  },
  antigravity: {
    label: "Auto (Full access)",
    description: "Approve edits and commands without prompting (--dangerously-skip-permissions)",
  },
  gemini: {
    label: "Auto",
    description: "Run tools automatically without prompting",
  },
};

export function getModeDescription(provider: ChatSessionProvider, mode: PermissionMode): string {
  if (mode === "auto") return AUTO_MODE_META[provider].description;
  if (mode === "full") return modeText(provider, "full").detail;
  if (mode === "plan") return "Plan mode: analyze and plan without modifying files";
  return "Ask mode: prompt for approval before running tools or edits";
}

export interface ChatTimelineProps {
  session: ChatSessionState;
  /** The provider's CLI model list. */
  models: ModelDescriptor[];
  draft: string;
  onDraftChange: (value: string) => void;
  loading: boolean;
  sendError: string | null;
  onSendTurn: (input: {
    prompt: string;
    mode: PermissionMode;
    model?: string | null;
    reasoningEffort?: string | null;
    attachmentIds?: string[];
  }) => Promise<void>;
  onChangeSettings: (change: UpdateChatSettingsRequest) => Promise<void>;
  onCancelTurn: () => Promise<void>;
  onRespondPermission: (permissionId: string, decision: PermissionDecision) => Promise<void>;
  onRetryAccount: RetryAccount;
  /** Loads what a paired Mac has before the messages in the session. */
  onLoadOlder: () => Promise<void>;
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
  const showFullInput =
    Boolean(permission.input) && permission.input !== permission.command;
  const sessionScopeLabel = permission.command
    ? "Allow exact command (session)"
    : "Allow same action (session)";

  return (
    <div className="ws-perm-card" role="alert" aria-label="Tool permission request">
      <div className="ws-perm-head">
        <div className="ws-perm-head-left">
          <span className="ws-badge amber">Permission required</span>
          <strong className="gm-mono">{permission.toolName}</strong>
        </div>
        {permission.cwd && (
          <span className="gm-mono ws-perm-cwd" title={permission.cwd}>
            {permission.cwd}
          </span>
        )}
      </div>
      <div className="ws-perm-summary">{permission.summary}</div>
      {permission.command && (
        <pre className="ws-perm-cmd gm-mono">
          <code>{permission.command}</code>
        </pre>
      )}
      {showFullInput && (
        <details className="ws-tool-card">
          <summary className="gm-mono" style={{ padding: "5px 9px", fontSize: 11.5 }}>
            Full parameters
          </summary>
          <pre className="ws-perm-cmd gm-mono" style={{ borderRadius: 0, border: "none" }}>
            <code>{permission.input}</code>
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
        <button
          type="button"
          className="ws-btn"
          disabled={busy}
          onClick={() => onRespond("allow_session")}
        >
          {sessionScopeLabel}
        </button>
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

export function ChatTimeline({
  session,
  models,
  draft,
  onDraftChange,
  loading,
  sendError,
  onSendTurn,
  onChangeSettings,
  onCancelTurn,
  onRespondPermission,
  onRetryAccount,
  onLoadOlder,
}: ChatTimelineProps) {
  // A change shows at once, and until the daemon answers it wins over the chat's saved settings.
  const [pending, setPending] = useState<UpdateChatSettingsRequest>({});
  const changeCount = useRef(0);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [permBusyId, setPermBusyId] = useState<string | null>(null);
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  // Kept per chat, so the list does not stay open after switching to another one.
  const [listOpenFor, setListOpenFor] = useState<string | null>(null);
  const [dropping, setDropping] = useState(false);
  const { items: attachments, notice } = useAttachmentDrafts(session.sessionId);
  const listOpen = listOpenFor === session.sessionId && attachments.length > 0;
  const addFiles = (files: File[]) => attachmentDrafts.add(session.sessionId, files);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  // Where the chat last put itself.
  const putTopRef = useRef(0);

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
    if (!stickToBottomRef.current) el.scrollTop = el.scrollHeight - fromEndRef.current;
  }, [front]);

  const [loadedOlder, setLoadedOlder] = useState(false);
  const loadOlder = async () => {
    await onLoadOlder();
    setLoadedOlder(true);
  };

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    // A glide is still where it started, which the reader may jump back to.
    putTopRef.current = behavior === "auto" ? el.scrollTop : -1;
    stickToBottomRef.current = true;
    setShowJumpBottom(false);
  }, []);

  // Auto-follow streaming output only while user is anchored near bottom
  const lastMsgTextLen = replyLength(session.messages);
  useEffect(() => {
    if (stickToBottomRef.current) {
      scrollToBottom("auto");
    }
  }, [
    session.sessionId,
    session.messages.length,
    lastMsgTextLen,
    session.pendingPermissions.length,
    session.accountSwitches?.length,
    session.quotaWait?.waitToken,
    scrollToBottom,
  ]);

  // The timeline gets shorter when the header or composer wraps, which would hide its last item
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) scrollToBottom("auto");
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollToBottom]);

  const followCards = useCallback(() => {
    if (stickToBottomRef.current) scrollToBottom("auto");
  }, [scrollToBottom]);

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
    const sent = session.messages.flatMap((m) => m.attachments?.map((a) => a.id) ?? []);
    if (sent.length) attachmentDrafts.release(session.sessionId, sent);
  }, [session.sessionId, session.messages]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance < 80;
    // Its own scroll can be heard after more has arrived, which is not the reader leaving.
    if (!atBottom && el.scrollTop === putTopRef.current) return;
    stickToBottomRef.current = atBottom;
    setShowJumpBottom(!atBottom);
  };

  const isRunning =
    session.status === "running" || session.status === "waiting_permission" || submitting;

  const model = pending.model === undefined ? session.model : (pending.model ?? undefined);
  const effort =
    pending.reasoningEffort === undefined ? session.reasoningEffort : (pending.reasoningEffort ?? undefined);
  const choice = {
    model,
    effort,
    mode: pending.mode ?? session.mode ?? "auto",
    // An imported chat, or a Codex thread, has a model of its own even when the app was not told it.
    keepsOwnModel:
      Boolean(session.importedAt) || (session.provider === "codex" && session.messages.length > 0),
  };

  const handleChangeSettings = async (change: UpdateChatSettingsRequest) => {
    const count = ++changeCount.current;
    setPending((previous) => ({ ...previous, ...change }));
    try {
      await onChangeSettings(change);
    } finally {
      if (count === changeCount.current) setPending({});
    }
  };

  const handleSubmit = async () => {
    if (!readyToSend(draft, attachments) || isRunning) return;
    const sending = attachments;
    setSubmitting(true);
    try {
      await onSendTurn({
        prompt: draft.trim(),
        mode: choice.mode,
        model: choice.model ?? null,
        reasoningEffort: turnEffort(session.provider, models, choice),
        ...(sending.length ? { attachmentIds: sending.map((item) => item.id) } : {}),
      });
      for (const item of sending) rememberPreview(item.id, item.preview);
      attachmentDrafts.release(
        session.sessionId,
        sending.map((item) => item.id),
      );
      setListOpenFor(null);
      stickToBottomRef.current = true;
    } finally {
      setSubmitting(false);
    }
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
      await onRespondPermission(permissionId, decision);
    } finally {
      setPermBusyId(null);
    }
  };

  const providerLabel = PROVIDER_LABELS[session.provider];
  const quotaWait = session.quotaWait ?? null;
  const latestSwitch = session.accountSwitches?.at(-1);
  const switchesByMessage = useMemo(
    () => groupSwitchesByMessage(session.messages, session.accountSwitches),
    [session.messages, session.accountSwitches],
  );

  const lastIndex = session.messages.findLastIndex((m) => !m.plugin);
  const prompt = lastPrompt(session);
  const editLastPrompt =
    prompt === null
      ? null
      : () => {
          onDraftChange(draftWithPrompt(draft, prompt));
          textareaRef.current?.focus();
        };

  return (
    <div
      className={`ws-chat-surface${dropping ? " att-drop" : ""}`}
      onDragOver={(e) => {
        if (!carriesFiles(e.dataTransfer)) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(e) => {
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
        <div className="ws-timeline">
          {session.hasOlderMessages ? (
            <OlderMessages front={front} paused={loading} onLoad={loadOlder} />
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
          ) : session.messages.length === 0 ? (
            <div className="ws-pane-empty">
              <h2>Start chatting with {providerLabel}</h2>
              {session.cwd ? (
                <p>
                  Send a prompt below to run live turns in{" "}
                  <code className="ws-inline-code gm-mono">{session.cwd}</code>.
                </p>
              ) : (
                <p>Gomsoon creates a folder when you send your first message.</p>
              )}
            </div>
          ) : (
            session.messages.map((msg, index) => {
              // A waiting turn is not streaming, although its reply is still open.
              const isStreaming = msg.streaming && !quotaWait;
              if (msg.plugin) {
                return (
                  <p key={msg.id} className="pl-note">
                    {msg.plugin.name} · {msg.text} · {formatMessageTimestamp(msg.timestamp)}
                  </p>
                );
              }
              return (
                <Fragment key={msg.id}>
                  <article
                    className={`ws-msg ${msg.role === "user" ? "ws-msg-user" : "ws-msg-assistant"}`}
                  >
                    <div className="ws-msg-head">
                      <strong className={`ws-msg-author ${msg.role}`}>
                        {msg.role === "user" ? "You" : providerLabel}
                      </strong>
                      <span className="gm-mono">
                        {isStreaming ? (
                          <span className="ws-streaming-label">
                            <span className="ws-dot running" aria-hidden="true" />
                            Streaming…
                          </span>
                        ) : (
                          formatMessageTimestamp(msg.timestamp)
                        )}
                      </span>
                    </div>

                    {msg.attachments?.length ? (
                      <SentAttachments sessionId={session.sessionId} attachments={msg.attachments} />
                    ) : null}

                    {msg.text ? (
                      msg.role === "user" ? (
                        <div className="ws-user-text">{msg.text}</div>
                      ) : (
                        <MarkdownContent text={msg.text} />
                      )
                    ) : isStreaming ? (
                      <div className="ws-thinking-placeholder">Thinking…</div>
                    ) : null}

                    {msg.toolCalls.length > 0 && (
                      <div className="ws-tool-list">
                        {msg.toolCalls.map((tc) => (
                          <details
                            key={tc.id}
                            className="ws-tool-card"
                            open={tc.status === "running" || tc.status === "error"}
                          >
                            <summary>
                              <span className="ws-tool-summary-left">
                                <span className={`ws-dot ${tc.status}`} aria-hidden="true" />
                                <strong className="gm-mono">{tc.name}</strong>
                                {tc.summary && (
                                  <span className="gm-mono ws-tool-target">{tc.summary}</span>
                                )}
                              </span>
                              <span className="gm-mono ws-tool-status">{tc.status}</span>
                            </summary>
                            {(tc.input || tc.output) && (
                              <div className="ws-tool-body gm-mono">
                                {tc.input && (
                                  <div>
                                    <div className="ws-tool-section-label">Input</div>
                                    <pre>{tc.input}</pre>
                                  </div>
                                )}
                                {tc.output && (
                                  <div>
                                    <div className="ws-tool-section-label">Output</div>
                                    <pre>{tc.output}</pre>
                                  </div>
                                )}
                              </div>
                            )}
                          </details>
                        ))}
                      </div>
                    )}
                  </article>
                  {msg.interrupted && (
                    <InterruptedNotice onEdit={index === lastIndex && !isRunning ? editLastPrompt : null} />
                  )}
                  {switchesByMessage.get(msg.id)?.map((notice) => (
                    <AccountSwitchNotice key={notice.id} notice={notice} />
                  ))}
                </Fragment>
              );
            })
          )}

          {quotaWait && (
            <QuotaWaitCard
              key={quotaWait.waitToken}
              wait={quotaWait}
              onRetryAccount={onRetryAccount}
              onCancelTurn={onCancelTurn}
            />
          )}

          {!session.archivedAt && <PluginCards agentId={session.sessionId} onGrow={followCards} />}

          {session.error && (
            <div className="gm-banner error" role="alert">
              <span>
                {session.error}
                {session.errorAccountLabel ? ` Account: ${session.errorAccountLabel}.` : ""}
              </span>
            </div>
          )}
        </div>
      </div>

      {showJumpBottom && (
        <button
          type="button"
          className="ws-jump-btn"
          onClick={() => scrollToBottom("smooth")}
        >
          ↓ Latest
        </button>
      )}

      {/* Mounted before the events, because screen readers skip a live region that appears with
          its text. The key starts a new pair per loaded chat, so old events are not announced. */}
      <div key={`${session.sessionId}-${loading}`} className="sr-only">
        <p role="status">{latestSwitch && announceAccountSwitch(latestSwitch)}</p>
        <p role="status">{quotaWait && announceQuotaWait(quotaWait)}</p>
      </div>

      <div className={`ws-composer-wrap${listOpen ? " att-open" : ""}`}>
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

        {sendError && (
          <div className="gm-banner error" role="alert" style={{ maxWidth: 820, margin: "0 auto 8px" }}>
            <span>{sendError}</span>
          </div>
        )}

        <div className={`ws-composer-box${choice.mode === "full" ? " full-access" : ""}`}>
          <ComposerAttachments
            key={session.sessionId}
            items={attachments}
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
          <textarea
            ref={textareaRef}
            className="ws-textarea"
            aria-label="Prompt input"
            rows={2}
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files);
              if (files.length === 0) return;
              // Apps such as spreadsheets copy text with a picture of it; the text still pastes.
              if (!e.clipboardData.types.includes("text/plain")) e.preventDefault();
              addFiles(files);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder={
              session.nativeId
                ? `Continue this ${providerLabel} session… (Enter to send, Shift+Enter for newline)`
                : `Message ${providerLabel}… (Enter to send, Shift+Enter for newline)`
            }
          />
          <div className="ws-composer-bar">
            <div className="ws-composer-pills">
              <AttachButton onFiles={addFiles} />
              <span className="ws-select-pill ws-provider-pill gm-mono">{providerLabel}</span>

              <ChatSettings
                provider={session.provider}
                catalog={models}
                choice={choice}
                // A reply waiting for quota resumes with the settings it started with.
                disabled={isRunning || session.status === "waiting_for_quota"}
                onChange={(change) => void handleChangeSettings(change)}
              />
              <PluginControls agentId={session.sessionId} />
            </div>

            <div className="ws-composer-actions">
              {isRunning ? (
                <button
                  type="button"
                  className="ws-btn danger"
                  disabled={cancelling}
                  onClick={() => void handleCancel()}
                >
                  {cancelling ? "Stopping…" : "■ Stop turn"}
                </button>
              ) : (
                <button
                  type="button"
                  className="ws-btn primary"
                  disabled={!readyToSend(draft, attachments)}
                  onClick={() => void handleSubmit()}
                >
                  Send ↵
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
