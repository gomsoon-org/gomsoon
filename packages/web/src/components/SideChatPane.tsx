import { useEffect, useRef, useState } from "react";
import type { ChatMessage, PermissionDecision, PermissionRequest } from "@gomsoon/protocol";
import { useBackHandler } from "../lib/back-stack";
import { MarkdownContent } from "./MarkdownContent";
import { MaskedText } from "./MaskedText";
import { PluginPermissionNotes } from "./ChatTimeline";
import "./side-chat.css";

export interface SideChatPaneProps {
  quote: string;
  contextCount: number;
  messages: readonly ChatMessage[];
  running: boolean;
  pendingPermissions?: readonly PermissionRequest[];
  error?: string | null;
  phone: boolean;
  /** True when the desktop parent already renders a top tab bar (FileTabs). */
  hideHeader?: boolean;
  onSend: (prompt: string) => Promise<void>;
  onCancel: () => Promise<void>;
  onRespondPermission?: (permissionId: string, decision: PermissionDecision, confirmedForm?: boolean) => Promise<void>;
  onQuoteAnswer: (text: string) => void;
  onClose: () => void;
  /** Extra permission or status node for shared team side chats. */
  extraNotice?: React.ReactNode;
}

const CARD_SWAP_GUARD_MS = 500;

export function SideChatPane({
  quote,
  contextCount,
  messages,
  running,
  pendingPermissions = [],
  error,
  phone,
  hideHeader = false,
  onSend,
  onCancel,
  onRespondPermission,
  onQuoteAnswer,
  onClose,
  extraNotice,
}: SideChatPaneProps) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [busyPermIds, setBusyPermIds] = useState<Record<string, boolean>>({});
  const [permErrors, setPermErrors] = useState<Record<string, string>>({});
  const [localError, setLocalError] = useState<string | null>(null);
  const [quotedId, setQuotedId] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const currentPerm = pendingPermissions[0] ?? null;
  const currentPermId = currentPerm?.id ?? null;
  const queuedPermCount = Math.max(0, pendingPermissions.length - 1);
  const currentConfirmId = currentPerm?.confirmation ? currentPerm.id : null;
  const [cardSwap, setCardSwap] = useState<{
    id: string | null;
    dismissed: { id: string; at: number } | null;
    guardId: string | null;
  }>(() => ({ id: currentPermId, dismissed: null, guardId: null }));

  if (cardSwap.id !== currentPermId) {
    const now = Date.now();
    let guardId: string | null = null;
    if (currentPermId) {
      if (cardSwap.id) {
        guardId = currentPermId;
      } else if (
        cardSwap.dismissed &&
        cardSwap.dismissed.id !== currentPermId &&
        now - cardSwap.dismissed.at < CARD_SWAP_GUARD_MS
      ) {
        guardId = currentPermId;
      }
    }
    setCardSwap({
      id: currentPermId,
      dismissed: cardSwap.id && !currentPermId ? { id: cardSwap.id, at: now } : null,
      guardId,
    });
  }

  useEffect(() => {
    if (!cardSwap.guardId) return;
    const guardedId = cardSwap.guardId;
    const timer = window.setTimeout(() => {
      setCardSwap((cur) => (cur.guardId === guardedId ? { ...cur, guardId: null } : cur));
    }, CARD_SWAP_GUARD_MS);
    return () => window.clearTimeout(timer);
  }, [cardSwap.guardId]);

  useBackHandler(phone, onClose);

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, [quote]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || currentConfirmId) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length, currentPerm?.id, currentConfirmId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !currentConfirmId) return;
    const card = el.querySelector<HTMLElement>(`[data-confirmation-id="${currentConfirmId}"]`);
    if (card) {
      el.scrollTop = Math.max(0, card.offsetTop - el.offsetTop);
      card.scrollIntoView?.({ block: "start" });
    }
  }, [currentConfirmId]);

  useEffect(() => {
    if (!phone) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phone, onClose]);

  const submit = async () => {
    const prompt = text.trim();
    if (!prompt || sending || running) return;
    setSending(true);
    setLocalError(null);
    setText("");
    try {
      await onSend(prompt);
    } catch (err) {
      setText(prompt);
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const content = (
    <div className={`side-pane${phone ? " side-pane-phone" : ""}`}>
      {phone && <div className="side-sheet-handle" aria-hidden="true" />}
      {(!hideHeader || phone) && (
        <header className="side-pane-head">
          <div className="side-pane-title-row">
            <h2 className="side-pane-title">Side chat</h2>
            <span className="side-shared-pill" title="Side chat runs in the same folder as the main chat">
              File changes are shared
            </span>
          </div>
          <button
            type="button"
            className="ws-btn side-close-btn"
            aria-label="Close side chat"
            onClick={onClose}
          >
            {phone ? "Close" : "×"}
          </button>
        </header>
      )}

      <div className="side-pane-context">
        <div className="side-pane-context-row">
          <span className="side-pane-context-label">
            Selected passage · Includes main chat context{contextCount > 0 ? ` (${contextCount})` : ""}
          </span>
          {hideHeader && !phone && (
            <span className="side-shared-pill" title="Side chat runs in the same folder as the main chat">
              File changes are shared
            </span>
          )}
        </div>
        <blockquote className="side-pane-quote">{quote}</blockquote>
      </div>

      <div ref={scrollRef} className="side-pane-messages" aria-label="Side chat messages">
        {messages.length === 0 && !running && (
          <p className="side-pane-empty">
            Ask a side question without interrupting the main chat. Only answers you quote enter the main draft.
          </p>
        )}
        {messages.map((message) => {
          const isUser = message.role === "user";
          const canQuote = !isUser && !message.streaming && message.text.trim().length > 0;
          return (
            <article
              key={message.id}
              className={`side-msg ${isUser ? "side-msg-user" : "side-msg-assistant"}`}
            >
              {isUser ? (
                <p className="side-msg-text">{message.text}</p>
              ) : (
                <>
                  <div className="ws-markdown side-msg-markdown">
                    {message.text ? (
                      <MarkdownContent text={message.text} />
                    ) : message.streaming ? (
                      <span className="side-msg-thinking">Thinking…</span>
                    ) : null}
                  </div>
                  {canQuote && (
                    <div className="side-msg-actions">
                      <button
                        type="button"
                        className="ws-btn side-quote-btn"
                        onClick={() => {
                          onQuoteAnswer(message.text);
                          setQuotedId(message.id);
                          window.setTimeout(() => setQuotedId((cur) => (cur === message.id ? null : cur)), 1500);
                        }}
                      >
                        {quotedId === message.id ? "Quoted in main draft" : "Quote in main"}
                      </button>
                    </div>
                  )}
                </>
              )}
            </article>
          );
        })}

        {currentPerm && (() => {
          const perm = currentPerm;
          const { confirmation } = perm;
          const busy = Boolean(busyPermIds[perm.id]);
          const swapGuarded = cardSwap.guardId === perm.id;
          const actionsDisabled = busy || swapGuarded;
          const permError = permErrors[perm.id];
          const respond = async (decision: PermissionDecision) => {
            if (!onRespondPermission || actionsDisabled) return;
            setBusyPermIds((cur) => ({ ...cur, [perm.id]: true }));
            setPermErrors((cur) => {
              if (!(perm.id in cur)) return cur;
              const next = { ...cur };
              delete next[perm.id];
              return next;
            });
            try {
              if (confirmation) {
                await onRespondPermission(perm.id, decision, true);
              } else {
                await onRespondPermission(perm.id, decision);
              }
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              setPermErrors((cur) => ({ ...cur, [perm.id]: message }));
            } finally {
              setBusyPermIds((cur) => {
                if (!(perm.id in cur)) return cur;
                const next = { ...cur };
                delete next[perm.id];
                return next;
              });
            }
          };
          return (
            <div
              key={perm.id}
              className="side-perm-card"
              data-confirmation={confirmation ? true : undefined}
              data-confirmation-id={confirmation ? perm.id : undefined}
              role="group"
              aria-label="Approval required"
            >
              <div className="side-perm-title">
                Approval required: {perm.toolName}
                {queuedPermCount > 0 ? ` (+${queuedPermCount} more)` : ""}
              </div>
              {(confirmation?.message ?? perm.summary) && (
                <p className="side-perm-summary">
                  <MaskedText
                    text={confirmation?.message ?? perm.summary}
                    idPrefix={`side-perm-${perm.id}`}
                  />
                </p>
              )}
              <PluginPermissionNotes permissionId={perm.id} notes={perm.pluginNotes} />
              {confirmation && (
                <pre className="ws-perm-cmd side-perm-question gm-mono">
                  <code>
                    <MaskedText text={confirmation.question} idPrefix={`side-perm-q-${perm.id}`} />
                  </code>
                </pre>
              )}
              {permError && (
                <div className="side-pane-error" role="alert">
                  {permError}
                </div>
              )}
              <div className="side-perm-actions">
                <button
                  type="button"
                  className="ws-btn primary"
                  disabled={actionsDisabled}
                  onClick={() => void respond("allow_once")}
                >
                  Allow once
                </button>
                <button
                  type="button"
                  className="ws-btn"
                  disabled={actionsDisabled}
                  onClick={() => void respond("deny")}
                >
                  Deny
                </button>
              </div>
            </div>
          );
        })()}

        {extraNotice}
        {(error || localError) && (
          <div className="side-pane-error" role="alert">
            {localError || error}
          </div>
        )}
      </div>

      <form
        className="side-pane-composer"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <textarea
          ref={inputRef}
          className="side-pane-input"
          rows={2}
          placeholder="Ask a side question…"
          aria-label="Side chat message"
          value={text}
          disabled={sending}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        <div className="side-pane-composer-actions">
          {running ? (
            <button
              type="button"
              className="ws-btn danger"
              onClick={() => void onCancel()}
            >
              Stop side turn
            </button>
          ) : (
            <button
              type="submit"
              className="ws-btn primary"
              disabled={!text.trim() || sending}
            >
              Send
            </button>
          )}
        </div>
      </form>
    </div>
  );

  if (phone) {
    return (
      <div className="side-sheet-backdrop" role="dialog" aria-modal="true" aria-label="Side chat">
        {content}
      </div>
    );
  }
  return <aside className="va-side-col" aria-label="Side chat">{content}</aside>;
}
