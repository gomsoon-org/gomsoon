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
  onRespondPermission?: (permissionId: string, decision: PermissionDecision) => Promise<void>;
  onQuoteAnswer: (text: string) => void;
  onClose: () => void;
  /** Extra permission or status node for shared team side chats. */
  extraNotice?: React.ReactNode;
}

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
  const [localError, setLocalError] = useState<string | null>(null);
  const [quotedId, setQuotedId] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useBackHandler(phone, onClose);

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, [quote]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, pendingPermissions.length]);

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

        {pendingPermissions.map((perm) => (
          <div key={perm.id} className="side-perm-card" role="group" aria-label="Approval required">
            <div className="side-perm-title">Approval required: {perm.toolName}</div>
            {perm.summary && (
              <p className="side-perm-summary">
                <MaskedText text={perm.summary} idPrefix={`side-perm-${perm.id}`} />
              </p>
            )}
            <PluginPermissionNotes permissionId={perm.id} notes={perm.pluginNotes} />
            <div className="side-perm-actions">
              <button
                type="button"
                className="ws-btn primary"
                onClick={() => void onRespondPermission?.(perm.id, "allow_once")}
              >
                Allow once
              </button>
              <button
                type="button"
                className="ws-btn"
                onClick={() => void onRespondPermission?.(perm.id, "deny")}
              >
                Deny
              </button>
            </div>
          </div>
        ))}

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
