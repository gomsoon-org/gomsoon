import { createContext, useEffect, useRef, useState } from "react";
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
    confirmedForm?: boolean,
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

const CARD_SWAP_GUARD_MS = 500;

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
  const [busyPermIds, setBusyPermIds] = useState<Record<string, boolean>>({});
  const [permErrors, setPermErrors] = useState<Record<string, string>>({});
  const onEnsureLoadedRef = useRef(onEnsureLoaded);
  onEnsureLoadedRef.current = onEnsureLoaded;
  const fetchedEmptyRef = useRef<Set<string>>(new Set());
  const active = subagents.find((s) => s.sessionId === selectedId) ?? subagents[0] ?? null;
  const currentPerm = active?.pendingPermissions[0] ?? null;
  const currentPermId = currentPerm?.id ?? null;
  const queuedPermCount = active ? Math.max(0, active.pendingPermissions.length - 1) : 0;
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
    if (!el || currentConfirmId) return;
    el.scrollTop = el.scrollHeight;
  }, [active?.sessionId, active?.messages.length, currentPerm?.id, currentConfirmId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !currentConfirmId) return;
    const card = el.querySelector<HTMLElement>(`[data-confirmation-id="${currentConfirmId}"]`);
    if (card) {
      el.scrollTop = Math.max(0, card.offsetTop - el.offsetTop);
      card.scrollIntoView?.({ block: "start" });
    }
  }, [active?.sessionId, currentConfirmId]);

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
                await onRespondPermission(active.sessionId, perm.id, decision, true);
              } else {
                await onRespondPermission(active.sessionId, perm.id, decision);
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
              className="subagents-perm-card"
              data-confirmation={confirmation ? true : undefined}
              data-confirmation-id={confirmation ? perm.id : undefined}
              role="region"
              aria-label="Permission request"
            >
              <div className="subagents-perm-title">
                <strong>
                  Permission needed{queuedPermCount > 0 ? ` (+${queuedPermCount} more)` : ""}
                </strong>
                <span className="gm-mono">{perm.toolName}</span>
              </div>
              {(confirmation?.message ?? perm.summary) && (
                <p className="subagents-perm-desc">
                  <MaskedText
                    text={confirmation?.message ?? perm.summary}
                    idPrefix={`sub-perm-${perm.id}`}
                  />
                </p>
              )}
              <PluginPermissionNotes permissionId={perm.id} notes={perm.pluginNotes} />
              {confirmation && (
                <pre className="ws-perm-cmd subagents-perm-question gm-mono">
                  <code>
                    <MaskedText text={confirmation.question} idPrefix={`sub-perm-q-${perm.id}`} />
                  </code>
                </pre>
              )}
              {permError && (
                <div className="subagents-error" role="alert">
                  {permError}
                </div>
              )}
              {onRespondPermission && (
                <div className="subagents-perm-actions">
                  <button
                    type="button"
                    className="ws-btn subagents-allow-btn"
                    disabled={actionsDisabled}
                    onClick={() => void respond("allow_once")}
                  >
                    {confirmation ? "Allow once" : "Allow"}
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
              )}
            </div>
          );
        })()}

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
