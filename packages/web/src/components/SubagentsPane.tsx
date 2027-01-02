import { createContext, useEffect, useRef } from "react";
import type { ChatSessionState, PermissionDecision } from "@gomsoon/protocol";
import { useBackHandler } from "../lib/back-stack";
import { ArrowLeftIcon } from "../settings/icons";
import { workLabel } from "./conversation";
import { MarkdownContent } from "./MarkdownContent";
import { MaskedText } from "./MaskedText";
import { PluginPermissionNotes } from "./ChatTimeline";
import { ToolActivity } from "./ToolActivity";
import "./subagents-pane.css";

/** Allows inline subagent tool cards in the parent timeline to open a child chat. */
export const SubagentOpenContext = createContext<((agentId: string) => void) | null>(null);

export interface SubagentsPaneProps {
  subagents: readonly ChatSessionState[];
  selectedId: string | null;
  parentTitle: string;
  phone: boolean;
  /** True when the desktop parent already renders a top tab bar (FileTabs). */
  hideHeader?: boolean;
  onSelect: (sessionId: string) => void;
  onClose: () => void;
  onEnsureLoaded?: (sessionId: string) => Promise<void>;
  onCancel?: (sessionId: string) => Promise<void>;
  onRespondPermission?: (
    sessionId: string,
    permissionId: string,
    decision: PermissionDecision,
  ) => Promise<void>;
}

function statusKind(chat: ChatSessionState): "needs_input" | "failed" | "running" | "done" {
  if (chat.pendingPermissions.length > 0 || chat.status === "waiting_permission") return "needs_input";
  if (chat.status === "error") return "failed";
  if (chat.status === "running" || chat.status === "waiting_for_quota") return "running";
  return "done";
}

function statusLabel(kind: ReturnType<typeof statusKind>): string {
  if (kind === "needs_input") return "Needs input";
  if (kind === "failed") return "Failed";
  if (kind === "running") return "Running";
  return "Done";
}

export function SubagentsPane({
  subagents,
  selectedId,
  parentTitle,
  phone,
  hideHeader = false,
  onSelect,
  onClose,
  onEnsureLoaded,
  onCancel,
  onRespondPermission,
}: SubagentsPaneProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const onEnsureLoadedRef = useRef(onEnsureLoaded);
  onEnsureLoadedRef.current = onEnsureLoaded;
  const fetchedEmptyRef = useRef<Set<string>>(new Set());
  const active = subagents.find((s) => s.sessionId === selectedId) ?? subagents[0] ?? null;

  useBackHandler(phone, onClose);

  const activeId = active?.sessionId ?? null;
  const activeStale = Boolean(active && (active as ChatSessionState & { messagesStale?: boolean }).messagesStale);
  const activeEmpty = Boolean(active && active.messages.length === 0);

  useEffect(() => {
    if (!activeId) return;
    if (activeStale) {
      void onEnsureLoadedRef.current?.(activeId);
    } else if (activeEmpty && !fetchedEmptyRef.current.has(activeId)) {
      fetchedEmptyRef.current.add(activeId);
      void onEnsureLoadedRef.current?.(activeId);
    }
  }, [activeId, activeStale, activeEmpty]);

  useEffect(() => {
    if (!phone) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phone, onClose]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [active?.sessionId, active?.messages.length, active?.pendingPermissions.length]);

  if (!active) return null;

  const activeKind = statusKind(active);
  const metaLabel = [active.provider, active.model, statusLabel(activeKind)].filter(Boolean).join(" · ");

  const tabs = subagents.length > 1 && (
    <div className="subagents-tabs" role="tablist" aria-label="Subagents">
      {subagents.map((child) => {
        const kind = statusKind(child);
        const isSelected = child.sessionId === active.sessionId;
        return (
          <button
            key={child.sessionId}
            type="button"
            role="tab"
            aria-selected={isSelected}
            className={`subagents-tab${isSelected ? " active" : ""}`}
            onClick={() => onSelect(child.sessionId)}
            title={child.title}
          >
            <span className={`subagents-dot is-${kind}`} aria-hidden="true" />
            <span className="subagents-tab-title">{child.title}</span>
          </button>
        );
      })}
    </div>
  );

  const body = (
    <>
      {tabs}
      <div className="subagents-meta-bar">
        <span className="subagents-meta-pill gm-mono">{metaLabel}</span>
        {activeKind === "running" && onCancel && (
          <button
            type="button"
            className="ws-btn subagents-stop-btn"
            onClick={() => void onCancel(active.sessionId)}
          >
            Stop
          </button>
        )}
      </div>

      <div ref={scrollRef} className="subagents-messages" aria-label="Subagent conversation">
        {active.messages.length === 0 && activeKind !== "running" && (
          <p className="subagents-empty">No messages recorded for this subagent yet.</p>
        )}
        {active.messages.map((message) => {
          const isUser = message.role === "user";
          const hasActivity = Boolean(
            message.toolCalls.length > 0 || message.thoughts?.length || message.plan?.entries.length,
          );
          return (
            <article
              key={message.id}
              className={`subagents-msg ${isUser ? "subagents-msg-user" : "subagents-msg-assistant"}`}
            >
              {isUser ? (
                <p className="subagents-msg-text">{message.text}</p>
              ) : (
                <>
                  {hasActivity && (
                    <ToolActivity
                      calls={message.toolCalls}
                      thoughts={message.thoughts}
                      plan={message.plan}
                      streaming={Boolean(message.streaming)}
                      hasText={Boolean(message.text.trim())}
                      work={workLabel(message.toolCalls, 0)}
                      notes={[]}
                      displayMode="compact"
                    />
                  )}
                  {message.text ? (
                    <div className="ws-markdown subagents-msg-markdown">
                      <MarkdownContent text={message.text} />
                    </div>
                  ) : message.streaming ? (
                    <span className="subagents-thinking">Working…</span>
                  ) : null}
                </>
              )}
            </article>
          );
        })}

        {active.pendingPermissions.map((perm) => (
          <div key={perm.id} className="subagents-perm-card" role="region" aria-label="Permission request">
            <div className="subagents-perm-title">
              <strong>Permission needed</strong>
              <span className="gm-mono">{perm.toolName}</span>
            </div>
            {perm.summary && (
              <p className="subagents-perm-desc">
                <MaskedText text={perm.summary} idPrefix={`sub-perm-${perm.id}`} />
              </p>
            )}
            <PluginPermissionNotes permissionId={perm.id} notes={perm.pluginNotes} />
            {onRespondPermission && (
              <div className="subagents-perm-actions">
                <button
                  type="button"
                  className="ws-btn subagents-allow-btn"
                  onClick={() => void onRespondPermission(active.sessionId, perm.id, "allow_once")}
                >
                  Allow
                </button>
                <button
                  type="button"
                  className="ws-btn"
                  onClick={() => void onRespondPermission(active.sessionId, perm.id, "deny")}
                >
                  Deny
                </button>
              </div>
            )}
          </div>
        ))}

        {active.error && (
          <div className="subagents-error" role="alert">
            {active.error}
          </div>
        )}
      </div>
    </>
  );

  if (phone) {
    return (
      <section className="subagents-screen-phone" aria-label={`Subagent: ${active.title}`}>
        <header className="phone-header subagents-phone-header">
          <button
            type="button"
            className="phone-icon"
            aria-label="Back to parent chat"
            onClick={onClose}
          >
            <ArrowLeftIcon size={20} />
          </button>
          <div className="phone-names">
            <h1 title={active.title}>{active.title}</h1>
            <p title={parentTitle}>Parent: {parentTitle}</p>
          </div>
        </header>
        {body}
      </section>
    );
  }

  return (
    <aside className="subagents-pane" aria-label="Subagents">
      {!hideHeader && (
        <header className="subagents-pane-head">
          <h2 className="subagents-pane-title">Subagents ({subagents.length})</h2>
          <button
            type="button"
            className="ws-btn subagents-close-btn"
            aria-label="Close subagents"
            onClick={onClose}
          >
            ×
          </button>
        </header>
      )}
      {body}
    </aside>
  );
}
