import type { OwnerHistory, Target } from "./sidebar";
import { MarkdownContent } from "../components/MarkdownContent";
import { scrollElementToBottom } from "../components/scroll-on-send";
import { type ReactNode, useState, useRef, useEffect, useMemo, useLayoutEffect } from "react";
import { ChatSettings } from "../components/ChatSettings";
import { modeChoices, pickedModel, startMode, usedMode, type ChatChoice } from "../lib/chat-options";
import { providerName } from "../lib/provider-labels";
import type { ChatSessionProvider, TeamEvent, TeamRequest, TeamTyping } from "@gomsoon/protocol";
import { Changes, Downloads, FileActions } from "./Changes";
import { Sheet } from "./Sheet";
import {
  aiAccess,
  issue,
  teamBridge,
  liveRequest,
  replay,
  replayOwned,
  teamRequest,
  useAction,
  type Body,
  type Session,
} from "./client";
import {
  completeHistory,
  taskTitles,
  active,
  canReview,
  reduceTeam,
  shouldWarn,
  type Run,
  type Item,
  type ChatMemory,
} from "./state";

type Act = (action: TeamRequest["action"], body: object) => void;

/** What the author agrees to before a message goes on from files that changed, or that cannot be checked. */
export function ChangeWarning({
  warning,
  cancel,
  proceed,
}: {
  warning: Body<"context">;
  cancel: () => void;
  proceed: () => void;
}) {
  return (
    <>
      <p>
        {warning.unreadable
          ? "The record of which files this chat used cannot be read, so changes cannot be checked. The assistant will be asked to read the project files again."
          : "These files changed since this chat used them. The assistant will be asked to read them again."}
      </p>
      {warning.paths.map((p) => (
        <div className="team-row" key={p}>
          {p}
        </div>
      ))}
      <footer>
        <button className="ws-btn" onClick={cancel}>
          Cancel
        </button>
        <button className="ws-btn primary" onClick={proceed}>
          {warning.unreadable ? "Continue and re-read" : "Continue"}
        </button>
      </footer>
    </>
  );
}

export function RunControls({
  run,
  member,
  act,
  permission,
  limit,
  canRetry = true,
}: {
  run: Run;
  member: string | null;
  act: Act;
  permission?: Body<"permission">;
  limit?: Body<"limit">;
  canRetry?: boolean;
}) {
  if (!member || run.member !== member) return null;
  const body = { run: run.run };
  const consent = (decision: string) =>
    act("consent", { ...body, to: "permission", permission: run.permission, decision });
  return (
    <>
      {active(run) &&
        run.permission &&
        permission?.permission === run.permission &&
        permission.run === run.run && (
          <>
            <strong>Allow {permission.tool}?</strong>
            <pre className="team-preview">{permission.detail}</pre>
            <button className="ws-btn" onClick={() => consent("deny")}>
              Deny
            </button>
            <button className="ws-btn primary" onClick={() => consent("allow_once")}>
              Allow once
            </button>
          </>
        )}
      {run.waiting && limit?.run === run.run && (
        <small>
          {limit.resumeAt
            ? "Retry after " + new Date(limit.resumeAt).toLocaleString()
            : "Retry when the project account limit resets."}
        </small>
      )}
      {canRetry && (run.waiting || run.state === "failed" || run.state === "interrupted") ? (
        <button className="ws-btn" onClick={() => act("retry", body)}>
          Retry
        </button>
      ) : null}
      {active(run) && (
        <button className="ws-btn primary" onClick={() => act("cancel", body)}>
          {run.waiting ? "Cancel wait" : "Stop my task"}
        </button>
      )}
    </>
  );
}

/** Access is private to this connection. A failed refresh must not leave the previous grant active. */
function useAiAccess({ share, owner }: Session, member: string | null) {
  const [access, setAccess] = useState<Body<"aiAccess"> | null>();
  useEffect(() => {
    setAccess(undefined);
    if (!member) return;
    const self = member;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const next = await aiAccess({ share, owner }, { self });
        if (live) setAccess(next);
      } catch {
        if (live) setAccess(null);
      } finally {
        if (live) timer = setTimeout(check, 5000);
      }
    }
    void check();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [share, owner, member]);
  return access;
}

type Props = {
  initial?: Target;
  ownerHistory?: OwnerHistory | undefined;
  onTarget?: (target: Target) => void;
  session: Session;
  memory: ChatMemory;
  connected: boolean;
  close: () => void;
  manage: () => void;
  pending: boolean;
  refresh: () => void;
};
type Panel = "tasks" | "files" | "create" | "archive" | "warning" | { run: string };
export function TeamChat({ initial, ownerHistory, onTarget, session, memory, connected, close, refresh, manage, pending }: Props) {
  const { share, owner } = session;
  const [events, setEvents] = useState<TeamEvent[]>([]);
  const [author, setAuthor] = useState<ReturnType<ChatMemory["open"]>>();
  const member = author?.member ?? null;
  const [, refreshDraft] = useState(0);
  const [latest, setLatest] = useState(0);
  const [offline, setOffline] = useState(false);
  const [version, reload] = useState(0);
  const [error, setError] = useState("");
  const [treeId, setTree] = useState(initial?.tree ?? "");
  const [chatId, setChat] = useState<string | undefined>(initial?.chat);
  const [panel, setPanel] = useState<Panel>();
  const [archive, setArchive] = useState<Body<"archive">>();
  const [warning, setWarning] = useState<Body<"context">>();
  const [branch, setBranch] = useState("");
  const [typing, setTyping] = useState<TeamTyping["body"][]>([]);
  const [permissions, setPermissions] = useState(new Map<string, Body<"permission">>());
  const [limits, setLimits] = useState(new Map<string, Body<"limit">>());
  const [pendingRun, setPendingRun] = useState("");
  const epoch = useRef(0);
  const action = useAction();
  const view = useMemo(() => reduceTeam(events), [events]);
  const trees = [...view.trees.values()];
  const selectedTree = view.trees.get(treeId) || trees.find((t) => t.state === "active") || trees[0];
  const tree = selectedTree?.tree || "";
  const chats = [...view.chats.values()].filter((c) => c.tree === tree);
  const current =
    chatId === undefined ? chats.find((c) => !c.archived) : chats.find((c) => c.chat === chatId);
  const chat = current?.chat || null;
  const key = JSON.stringify([member, tree, chat]);
  const draft = author?.draft(tree, chat);
  const text = draft?.text || "";
  const runs = [...view.runs.values()].filter((r) => r.tree === tree && r.chat === chat);
  const items = [...view.items.values()].filter((i) => i.tree === tree && i.chat === chat);
  const name = (id: string | null) =>
    id ? (view.people.get(id)?.name || id) + (id === member ? " · You" : "") : "Earlier chat";
  const titles = taskTitles(view, tree, chat);
  const gap = !!member && !completeHistory(view, events.length, latest);
  const blockedArchive = !owner && archive?.runs.some((r) => r.member !== member);
  const live = connected && !offline && !view.ended && !!member && !gap;
  const access = useAiAccess(session, live ? member : null);
  useEffect(() => {
    if (live) onTarget?.({ tree, chat: chat ?? "" });
  }, [live, tree, chat, onTarget]);
  const catalogs = access?.allowed && access.member === member
    ? access.catalogs.filter((c) => c.enabled && c.available && c.models.length && c.accessModes.length)
    : [];
  const catalog = catalogs.find((c) => c.provider === (draft?.provider ?? "codex")) ?? catalogs[0];
  const provider = catalog?.provider ?? "codex";
  const selection = draft?.provider === provider ? draft : undefined;
  const picked = pickedModel(provider, catalog?.models ?? [], selection ?? {});
  const requested = selection?.mode ?? (catalog?.accessModes.includes("ask") ? "ask" : undefined);
  const modes = modeChoices(
    provider,
    catalog,
    requested && catalog?.accessModes.includes(requested) ? requested : undefined,
    picked.model
  );
  const mode = requested ? usedMode(modes, requested) : startMode(provider, modes);
  const choice = { model: selection?.model, effort: selection?.effort, mode };
  const writable = live && selectedTree?.state === "active" && !current?.archived;
  const canSend = writable && !!catalog && modes.includes(mode);
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const bottom = useRef(true);
  const hide = () => setPanel(undefined);
  useLayoutEffect(() => {
    if (list.current && bottom.current) list.current.scrollTop = list.current.scrollHeight;
  }, [view.cursor, key, live]);
  useEffect(() => {
    if (!live) return;
    if (!treeId) setTree(tree);
    if (chatId === undefined) setChat(chat ?? "");
  }, [live, key, treeId, chatId, tree, chat]);
  useEffect(() => {
    if (canSend) input.current?.focus();
  }, [canSend, key]);
  useEffect(() => {
    const run = view.runs.get(pendingRun);
    if (run) {
      setTree(run.tree);
      setChat(run.chat);
      setPendingRun("");
    }
  }, [view, pendingRun]);

  useEffect(() => {
    const generation = ++epoch.current;
    const here = () => epoch.current === generation;
    setEvents([]);
    setAuthor(undefined);
    setTyping([]);
    setPermissions(new Map());
    setLimits(new Map());
    hide();
    setError("");
    if (!connected) return;
    setOffline(false);
    const history = new Map<number, TeamEvent>();
    function receive(page: TeamEvent[]) {
      if (!here()) return;
      for (const event of page) if (event.share === share) history.set(event.seq, event);
      setEvents([...history.values()]);
    }
    const off = teamBridge()?.onUpdate((u) => {
      if (u.type === "invitation" || u.share !== share) return;
      if (u.type === "status" && !owner) {
        if (u.state === "connected") {
          reload((v) => v + 1);
          return;
        }
        ++epoch.current;
        setOffline(true);
        setAuthor(undefined);
        setTyping([]);
        setPermissions(new Map());
        setLimits(new Map());
        hide();
        return;
      }
      if (!here() || u.type !== (owner ? "owner" : "message") || u.message.share !== share) return;
      const m = u.message;
      if ("seq" in m) receive([m]);
      else if (m.type === "typing")
        setTyping((prev) => [
          ...prev.filter((t) => t.member !== m.body.member),
          ...(m.body.active ? [m.body] : []),
        ]);
      else if (m.type === "permission") setPermissions((prev) => new Map(prev).set(m.body.run, m.body));
      else if (m.type === "limit") setLimits((prev) => new Map(prev).set(m.body.run, m.body));
    });
    void (async () => {
      const session = { share, owner };
      const cached = owner && !version && ownerHistory?.events.length ? ownerHistory : undefined;
      if (cached) await liveRequest(session, "history", { of: "pending" });
      else await replay(session, receive, here);
      if (!here()) return;
      const answer = await teamRequest(session, "history", { of: "context" });
      if (!here()) return;
      if (answer.type !== "context" || !answer.body.member) throw new Error("stale");
      if (cached) {
        // Only use the local prefix after a fresh owner context check. A
        // missed broadcast must not leave this window waiting for a gap.
        receive(cached.events);
        if (cached.events.length < (answer.body.latest ?? 0)) {
          await replayOwned(share, page => {
            cached.append(page);
            receive(page);
          }, here, cached.events.length);
          if (!here()) return;
        }
      }
      if (!history.size) throw new Error("stale");
      setLatest(answer.body.latest ?? 0);
      setAuthor(memory.open(session, answer.body.member));
    })().catch((e) => {
      if (here()) setError(issue(e));
    });
    return () => {
      ++epoch.current;
      off?.();
    };
  }, [connected, share, owner, version, memory, ownerHistory]);

  useEffect(() => {
    if (!canSend || !chat || !text) return;
    let sent = false;
    const send = (active: boolean) => {
      if (sent === active) return;
      sent = active;
      void liveRequest({ share, owner }, "typing", { tree, chat, active }).catch(() => {});
    };
    const timer = setTimeout(() => send(true), 180);
    const stop = setTimeout(() => send(false), 4000);
    return () => {
      clearTimeout(timer);
      clearTimeout(stop);
      send(false);
    };
  }, [canSend, tree, chat, share, owner, text]);

  const edit = (text: string, next: ChatChoice = choice, ai: ChatSessionProvider = provider) => {
    author?.edit(tree, chat, { id: crypto.randomUUID(), text, provider: ai, ...next });
    refreshDraft((v) => v + 1);
  };
  const send = (continued = false) =>
    action.run(async () => {
      if (!author || !canSend || !draft || !text.trim() || pendingRun) return;
      const generation = epoch.current;
      let checked = draft.checked;
      if (chat && checked === undefined) {
        const answer = await teamRequest(session, "history", { of: "context", tree, chat, recover: true });
        if (generation !== epoch.current) return;
        if (answer.type !== "context" || answer.body.member !== member) throw new Error("stale");
        const context = answer.body;
        if (
          shouldWarn(author.last(tree, chat), context.version) &&
          (!continued || warning?.version !== context.version)
        ) {
          setWarning(context);
          setPanel("warning");
          return;
        }
        checked = context.version;
        author.confirm(tree, chat, checked);
        author.edit(tree, chat, { ...draft, checked });
      }
      hide();
      bottom.current = true;
      scrollElementToBottom(list.current, "auto");
      try {
        // The host validates catalog IDs and effort separately, even for Antigravity.
        const answer = await teamRequest(
          session,
          "send",
          {
            tree, chat, text, mode, provider, checked,
            model: picked.model?.id,
            reasoningEffort: picked.effort,
          },
          draft.id
        );
        if (answer.type !== "accepted" || !answer.body.run) throw new Error("invalid");
        if (author.draft(tree, chat)?.id === draft.id) {
          author.edit(tree, chat, { id: crypto.randomUUID(), text: "", provider, ...choice });
        }
        if (generation !== epoch.current) return;
        refreshDraft((v) => v + 1);
        if (!chat) setPendingRun(answer.body.run);
        if (bottom.current) scrollElementToBottom(list.current, "auto");
      } catch (e) {
        if (e instanceof Error && e.message === "stale" && generation === epoch.current) edit(text);
        throw e;
      }
    });
  const act: Act = (op, body) =>
    action.run(async () => {
      if (!live) return;
      const generation = epoch.current;
      const answer = await teamRequest(session, op, body);
      if (generation !== epoch.current) return;
      if (answer.type === "tree") {
        setTree(answer.body.tree);
        setChat("");
        setBranch("");
        hide();
      } else if (answer.type === "archive") {
        if (answer.body.tree !== tree || answer.body.chat !== chat) throw new Error("stale");
        setArchive(answer.body);
        setPanel("archive");
      } else if (answer.type === "accepted") hide();
      else throw new Error("invalid");
    });
  const review = typeof panel === "object" ? runs.find((r) => r.run === panel.run) : undefined;
  const refreshHistory = () => {
    refresh();
    reload((v) => v + 1);
  };
  const tasks = runs.filter(active);
  const status = (r: Run) =>
    r.waiting ? "Waiting for account limit" : r.permission && active(r) ? "Waiting for approval" : r.state;
  const retry = (
    <button className="ws-btn" onClick={refreshHistory}>
      Reload history
    </button>
  );
  return (
    <section className="team-chat" aria-label="Team chat" onKeyDown={(e) => e.stopPropagation()}>
      <header>
        <button className="ws-btn" onClick={close}>
          Back to project
        </button>
        <strong>{view.name || "Team chat"} · Shared</strong>
        <button className={pending ? "ws-btn active" : "ws-btn"} onClick={manage}>
          {pending ? "Team · Needs approval" : "Team"}
        </button>
        {live && (
          <>
            <select
              aria-label="Worktree"
              value={tree}
              disabled={action.busy}
              onChange={(e) => {
                bottom.current = true;
                setTree(e.target.value);
                setChat(undefined);
              }}
            >
              {trees.map((t) => (
                <option value={t.tree} key={t.tree}>
                  {t.name}
                  {t.state === "removed" ? " (removed)" : ""}
                </option>
              ))}
            </select>
            <select
              aria-label="Team chat"
              disabled={action.busy}
              value={chat || ""}
              onChange={(e) => {
                bottom.current = true;
                setChat(e.target.value);
              }}
            >
              <option value="">New chat</option>
              {chats.map((c) => (
                <option value={c.chat} key={c.chat}>
                  {c.archived ? "Archived · " : ""}
                  {c.title}
                </option>
              ))}
            </select>
            <button
              className="ws-btn"
              onClick={() => setPanel("create")}
              disabled={selectedTree?.state !== "active"}
            >
              New worktree
            </button>
            <button
              className="ws-btn"
              onClick={() => setPanel("files")}
              disabled={selectedTree?.state !== "active"}
            >
              Files
            </button>
            <button className="ws-btn" onClick={() => setPanel("tasks")}>
              Tasks · {tasks.length}
            </button>
            {current && (
              <button
                className="ws-btn"
                onClick={() => act(current.archived ? "restore" : "archive", { tree, chat })}
              >
                {current.archived ? "Restore for everyone" : "Archive for everyone"}
              </button>
            )}
          </>
        )}
      </header>
      {!live ? (
        <p role="status">
          {!connected || offline
            ? "Disconnected. Return to the project to reconnect."
            : view.ended
              ? "Sharing ended."
              : error || (gap ? "Waiting for missing history…" : "Loading team chat…")}{" "}
          {retry}
        </p>
      ) : (
        <>
          <div
            className="team-timeline"
            ref={list}
            onScroll={(e) => {
              const n = e.currentTarget;
              bottom.current = n.scrollHeight - n.scrollTop - n.clientHeight < 80;
            }}
          >
            {current?.truncated && <p>Earlier messages are unavailable.</p>}
            {!chat && <p>Start a shared chat in {selectedTree?.name}.</p>}
            <TeamConversation
              items={items}
              runs={runs}
              session={session}
              name={name}
              result={(r) => (
                <div className="team-result" key={r.run}>
                  {name(r.member)} · {status(r)} {r.completion && " · #" + r.completion}{" "}
                  {r.change && " · " + r.change.state} {r.error && issue(r.error)}
                  {canReview(r, member, owner) && (
                    <button className="ws-btn active" onClick={() => setPanel({ run: r.run })}>
                      Review held changes
                    </button>
                  )}
                  {(active(r) || r.error) && (
                    <button className="team-link" onClick={() => setPanel("tasks")}>
                      View task
                    </button>
                  )}
                </div>
              )}
            />
          </div>
          <div role="status">
            {typing
              .filter((t) => t.chat === chat && t.tree === tree && t.member !== member)
              .map((t) => name(t.member) + " is typing…")
              .join(" ")}
          </div>
          {!panel && action.error && <p role="alert">{action.error}</p>}
          {writable && !canSend && (
            <p role="status">
              {access === undefined ? "Checking AI access…"
                : !access ? "Read only. Couldn’t verify AI access. Retrying…"
                : !access.allowed ? "Read only. Ask the project owner to allow AI tasks."
                : "Read only. No supported AI models are available on the host."}
            </p>
          )}
          {canSend && (
            <form className="ws-composer-wrap" onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}>
              <div className="ws-composer-box">
                <textarea
                  className="ws-textarea"
                  ref={input}
                  aria-label="Team message"
                  placeholder={`Message ${providerName(provider)}…`}
                  value={text}
                  disabled={action.busy || !!pendingRun}
                  onChange={(e) => edit(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void send();
                    }
                  }}
                />
                <div className="ws-composer-bar">
                  <div className="ws-composer-pills">
                    <ChatSettings
                      shared
                      provider={provider}
                      catalogs={catalogs}
                      choice={choice}
                      leavesRoom={false}
                      modeDisabled={action.busy || !!pendingRun}
                      onPick={(ai, change) => {
                        if (action.busy || pendingRun) return;
                        edit(text, {
                          model: change.model ?? undefined,
                          effort: change.reasoningEffort ?? undefined,
                          mode,
                        }, ai);
                      }}
                      onPickMode={(mode) => edit(text, { ...choice, mode })}
                    />
                  </div>
                  <div className="ws-composer-actions">
                    <button className="ws-btn primary" disabled={!text.trim() || action.busy || !!pendingRun}>
                      {action.busy ? "Working…" : "Send"} <kbd>↵</kbd>
                    </button>
                  </div>
                </div>
              </div>
            </form>
          )}
          {panel && (
            <Sheet
              title={
                panel === "files"
                  ? "Download a copy"
                  : panel === "tasks"
                    ? tasks.length + " tasks running"
                    : panel === "warning"
                      ? warning?.unreadable
                        ? "Files cannot be checked"
                        : "Files changed"
                      : panel === "create"
                        ? "New worktree"
                        : panel === "archive"
                          ? "Archive for everyone?"
                          : "Review held changes"
              }
              close={hide}
            >
              {action.error && <p role="alert">{action.error}</p>}
              {panel === "files" && (
                <Downloads
                  session={session}
                  tree={tree}
                  name={view.name + " / " + selectedTree?.name}
                  close={hide}
                />
              )}
              {review && canReview(review, member, owner) && (
                <Changes
                  key={review.change!.revision}
                  target={review.change}
                  session={session}
                  author={name(review.member)}
                  close={hide}
                />
              )}
              {panel === "tasks" && (
                <>
                  <p>Tasks can continue in the same chat.</p>
                  {runs.map((r) => (
                    <div key={r.run} className="team-row">
                      <b>
                        {name(r.member)} · {status(r)}
                      </b>
                      <small>{titles.get(r.run) ?? "Retry"}</small>
                      <div className="team-actions">
                        <RunControls
                          run={r}
                          member={member}
                          act={act}
                          permission={permissions.get(r.run)}
                          limit={limits.get(r.run)}
                          canRetry={!!access?.allowed}
                        />
                      </div>
                    </div>
                  ))}
                  <p>Stopping keeps the changes for review.</p>
                  <footer>
                    <button className="ws-btn" onClick={hide}>
                      View output
                    </button>
                  </footer>
                </>
              )}
              {panel === "warning" && warning && (
                <ChangeWarning warning={warning} cancel={hide} proceed={() => send(true)} />
              )}
              {panel === "create" && (
                <>
                  <label>
                    Worktree name (from {selectedTree?.name})
                    <input value={branch} onChange={(e) => setBranch(e.target.value)} />
                  </label>
                  <footer>
                    <button className="ws-btn" onClick={hide}>
                      Cancel
                    </button>
                    <button
                      className="ws-btn primary"
                      disabled={!branch.trim() || action.busy}
                      onClick={() => act("createTree", { name: branch.trim(), from: tree })}
                    >
                      Create worktree
                    </button>
                  </footer>
                </>
              )}
              {panel === "archive" && archive && (
                <>
                  <p>Archiving {current?.title} will stop these tasks for everyone.</p>
                  {blockedArchive && (
                    <p className="team-warning">
                      Only the owner can archive a chat while someone else’s tasks are active.
                    </p>
                  )}
                  {archive.runs.map((r) => (
                    <div className="team-row" key={r.run}>
                      {name(r.member)} · {titles.get(r.run) ?? "Retry"}
                    </div>
                  ))}
                  <footer>
                    <button className="ws-btn" onClick={hide}>
                      Cancel
                    </button>
                    <button
                      className="ws-btn primary"
                      disabled={blockedArchive || action.busy}
                      onClick={() => act("archive", { tree, chat, confirmation: archive.confirmation })}
                    >
                      Stop and archive
                    </button>
                  </footer>
                </>
              )}
            </Sheet>
          )}
        </>
      )}
    </section>
  );
}

/** A reply belongs beside its request even when a later request finishes first. */
export function TeamConversation({
  items,
  runs,
  session,
  name,
  result,
}: {
  items: Item[];
  runs: Run[];
  session: Session;
  name: (id: string | null) => string;
  result: (run: Run) => ReactNode;
}) {
  const byRun = new Map(runs.map((run) => [run.run, run]));
  const groups = new Map<string, Item[]>();
  const order: (string | Item)[] = [];
  for (const item of items) {
    if (!item.run) {
      order.push(item);
      continue;
    }
    if (!groups.has(item.run)) {
      groups.set(item.run, []);
      order.push(item.run);
    }
    groups.get(item.run)!.push(item);
  }
  // A retry has a run but no duplicate user message.
  for (const run of runs) if (!groups.has(run.run)) order.push(run.run);
  const item = (i: Item) =>
    i.of === "message" ? (
      <article className={i.role} key={i.message}>
        <header>
          <b>
            {i.role === "assistant" &&
              (i.run && byRun.has(i.run) ? providerName(byRun.get(i.run)!.provider) : "Assistant") + " · "}
            {name(i.member)}
            {i.role === "user" && " · Shared"}
          </b>
          <time>{new Date(i.createdAt).toLocaleString()}</time>
        </header>
        {i.role === "assistant" ? <MarkdownContent text={i.text} localLinks={false} /> : i.text}
        {i.attachments?.map((a) => (
          <div key={a.attachment}>
            {a.name}
            <FileActions
              session={session}
              kind="attachment"
              name={a.name}
              body={{ tree: i.tree, chat: i.chat, attachment: a.attachment }}
            />
          </div>
        ))}
      </article>
    ) : (
      <details key={i.call}>
        <summary>
          {name(i.run ? (byRun.get(i.run)?.member ?? null) : null)} · {i.name} · {i.status}
        </summary>
        <pre className="team-preview">{i.detail}</pre>
      </details>
    );
  return (
    <>
      {order.map((entry) => {
        if (typeof entry !== "string") return item(entry);
        const run = byRun.get(entry);
        return (
          <section key={"run:" + entry}>
            {groups.get(entry)?.map(item)}
            {run && result(run)}
          </section>
        );
      })}
    </>
  );
}
