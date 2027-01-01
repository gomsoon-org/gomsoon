import type { OwnerHistory, Target } from "./sidebar";
import { useState, useRef, useEffect, useMemo } from "react";
import { ChatTimeline } from "../components/ChatTimeline";
import { SideChatPane } from "../components/SideChatPane";
import { addReply, draftReplies, isIncomplete, type PassageReply } from "../components/passage-replies";
import { renderPrompt, type PromptDraft } from "../components/prompt-choices";
import { modeChoices, pickedModel, startMode, usedMode, type ChatChoice } from "../lib/chat-options";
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
  promptOf,
  fromPrompt,
  type Run,
  type ChatMemory,
} from "./state";
import { keepSame, teamSession, teamTranscript } from "./session";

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
/** A shared chat never has the status that offers these. */
const unavailable = async (): Promise<never> => {
  throw new Error("Not available in a shared chat.");
};
/** Replies that joined the draft after it was sent. */
const lateReplies = (now: { replies?: PassageReply[] }, sent: { replies?: PassageReply[] }) =>
  now.replies?.filter((reply) => !sent.replies?.some((old) => old.id === reply.id)) ?? [];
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
  const [sideChat, setSideChat] = useState<{
    parentKey: string;
    quote: string;
    contextCount: number;
    contextPrefix: string;
    sideChatId?: string;
    pendingRunId?: string;
    open: boolean;
  } | null>(null);
  const [hiddenSideChats, setHiddenSideChats] = useState<ReadonlySet<string>>(() => new Set());
  const savedTeamScrollRef = useRef<number | null>(null);
  const [teamMobile, setTeamMobile] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 760px)").matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 760px)");
    const update = () => setTeamMobile(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  const [warning, setWarning] = useState<Body<"context">>();
  const [branch, setBranch] = useState("");
  const [typing, setTyping] = useState<TeamTyping["body"][]>([]);
  const [permissions, setPermissions] = useState(new Map<string, Body<"permission">>());
  const [limits, setLimits] = useState(new Map<string, Body<"limit">>());
  /** The task of a message sent from a new chat, and the draft it came from. */
  const [pendingRun, setPendingRun] = useState<{ run: string; from: string }>();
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
  const prompt = promptOf(draft);
  const written = prompt !== "";
  const runs = [...view.runs.values()].filter((r) => r.tree === tree && r.chat === chat);
  const transcript = useMemo(() => teamTranscript(view, tree, chat), [view, tree, chat]);
  const drawn = useRef<ReturnType<typeof keepSame>>([]);
  const messages = useMemo(() => (drawn.current = keepSame(drawn.current, transcript.messages)), [transcript]);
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
  const room = useRef<HTMLElement>(null);
  const hide = () => setPanel(undefined);
  useEffect(() => {
    if (!live) return;
    if (!treeId) setTree(tree);
    if (chatId === undefined) setChat(chat ?? "");
  }, [live, key, treeId, chatId, tree, chat]);
  const focused = useRef("");
  useEffect(() => {
    // Once per chat. Regained access must not take the focus from what the member does now.
    if (!canSend || focused.current === key) return;
    focused.current = key;
    room.current?.querySelector<HTMLTextAreaElement>(".ws-textarea")?.focus();
  }, [canSend, key]);
  useEffect(() => {
    const run = pendingRun && view.runs.get(pendingRun.run);
    if (run) {
      // A member who went to another chat meanwhile stays there.
      if (pendingRun.from === key) {
        setTree(run.tree);
        setChat(run.chat);
      }
      setPendingRun(undefined);
    }
  }, [view, pendingRun, key]);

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
    if (!canSend || !chat || !written) return;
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
  }, [canSend, tree, chat, share, owner, draft?.id, written]);

  const waiting = pendingRun?.from === key;
  const locked = action.busy || waiting;
  const edit = (prompt: PromptDraft, next: ChatChoice = choice, ai: ChatSessionProvider = provider) => {
    author?.edit(tree, chat, { id: crypto.randomUUID(), ...fromPrompt(prompt), provider: ai, ...next });
    refreshDraft((v) => v + 1);
  };
  /** What the message box changes, and a passage reply that was open when the chat left the screen. */
  const change = (next: PromptDraft) => {
    if (!author) return;
    const content = fromPrompt(next);
    if (locked) {
      // Only such a reply gets here. It joins the draft behind what is being sent.
      const late = draft ? lateReplies(content, draft) : [];
      if (draft && late.length) author.edit(tree, chat, { ...draft, replies: [...(draft.replies ?? []), ...late] });
    } else if (draft && !catalog) {
      // Without AI access there is no model list, so the saved choice stays.
      const { replies: _, checked: __, ...saved } = draft;
      author.edit(tree, chat, { ...saved, ...content, id: crypto.randomUUID() });
    } else return edit(next);
    refreshDraft((v) => v + 1);
  };
  const cancelled = useRef(false);
  const cancelSend = () => {
    cancelled.current = true;
    hide();
  };
  /** False when the message did not go out, so that its draft stays. */
  const send = async (continued = false) => {
    let sent = false;
    await action.run(async () => {
      cancelled.current = false;
      if (!author || !canSend || !draft || waiting) return;
      const text = renderPrompt(prompt, provider).trim();
      if (!text || draftReplies(prompt).some(isIncomplete)) return;
      const generation = epoch.current;
      let checked = draft.checked;
      if (chat && checked === undefined) {
        const answer = await teamRequest(session, "history", { of: "context", tree, chat, recover: true });
        if (generation !== epoch.current) return;
        if (answer.type !== "context" || answer.body.member !== member) throw new Error("stale");
        if (cancelled.current) return;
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
        sent = true;
        // A chat that was closed and opened again can have a newer draft.
        const now = author.draft(tree, chat);
        if (now?.id === draft.id) {
          const replies = lateReplies(now, draft);
          author.edit(tree, chat, { id: crypto.randomUUID(), text: "", ...(replies.length ? { replies } : {}), provider, ...choice });
        }
        if (generation !== epoch.current) return;
        refreshDraft((v) => v + 1);
        if (!chat) setPendingRun({ run: answer.body.run, from: key });
      } catch (e) {
        const now = author.draft(tree, chat);
        // Other content needs another request ID.
        if (now?.id === draft.id && lateReplies(now, draft).length) author.edit(tree, chat, { ...now, id: crypto.randomUUID() });
        if (e instanceof Error && e.message === "stale" && generation === epoch.current) edit(prompt);
        throw e;
      }
    });
    return sent;
  };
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
  const chatSession = useMemo(
    () => teamSession("team:" + key, messages, {
      revision: view.cursor,
      title: current?.title || "New chat",
      truncated: !!current?.truncated,
      provider, mode, model: choice.model, effort: choice.effort,
    }),
    [key, messages, view.cursor, current?.title, current?.truncated, provider, mode, choice.model, choice.effort]
  );
  const result = (r: Run) => (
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
  );
  const retry = (
    <button className="ws-btn" onClick={refreshHistory}>
      Reload history
    </button>
  );
  useEffect(() => {
    if (!sideChat?.pendingRunId) return;
    const run = view.runs.get(sideChat.pendingRunId);
    if (run?.chat) {
      const nextId = run.chat;
      setHiddenSideChats((prev) => new Set(prev).add(nextId));
      setSideChat((prev) =>
        prev && prev.pendingRunId === sideChat.pendingRunId
          ? { ...prev, sideChatId: nextId, pendingRunId: undefined }
          : prev,
      );
    }
  }, [view, sideChat?.pendingRunId]);

  const activeSide = sideChat && sideChat.parentKey === key ? sideChat : null;
  const sideTranscript = useMemo(() => {
    if (!activeSide?.sideChatId) return null;
    const side = teamTranscript(view, tree, activeSide.sideChatId);
    const sideRuns = [...view.runs.values()].filter((r) => r.tree === tree && r.chat === activeSide.sideChatId);
    return {
      session: teamSession("team-side:" + activeSide.sideChatId, side.messages, {
        revision: view.cursor,
        title: "Side chat",
        truncated: false,
        provider,
        mode,
        model: choice.model,
        effort: choice.effort,
      }),
      runs: sideRuns,
    };
  }, [activeSide?.sideChatId, view, tree, provider, mode, choice.model, choice.effort]);

  const activeSideRun = sideTranscript?.runs.find(active);
  const sideMessages = useMemo(() => {
    if (!sideTranscript) return [];
    const prefix = activeSide?.contextPrefix ?? "";
    return sideTranscript.session.messages.map((msg, idx) => {
      if (idx === 0 && msg.role === "user" && prefix && msg.text.startsWith(prefix)) {
        return { ...msg, text: msg.text.slice(prefix.length).trimStart() };
      }
      return msg;
    });
  }, [sideTranscript, activeSide?.contextPrefix]);

  const openTeamSideChat = (passage: { quote: string; messageId?: string }) => {
    const scroller = room.current?.querySelector<HTMLElement>(".ws-scroll");
    if (scroller) savedTeamScrollRef.current = scroller.scrollTop;
    const prior = chatSession.messages
      .filter((m) => m.text.trim())
      .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.text.trim()}`)
      .join("\n\n");
    const quoted = passage.quote.split("\n").map((l) => `> ${l}`).join("\n");
    const contextPrefix =
      `[Side chat about a selected passage from the shared conversation. Earlier messages are context up to when this side chat opened. File changes share the same folder as the main chat.]\nSelected passage:\n${quoted}\n` +
      (prior ? `\nMain conversation context:\n${prior}\n` : "") +
      `\nSide question:\n`;
    setSideChat({
      parentKey: key,
      quote: passage.quote,
      contextCount: chatSession.messages.length,
      contextPrefix,
      open: true,
    });
  };

  const closeTeamSideChat = () => {
    setSideChat((prev) => (prev ? { ...prev, open: false } : prev));
    const top = savedTeamScrollRef.current;
    if (top !== null) {
      savedTeamScrollRef.current = null;
      requestAnimationFrame(() => {
        const scroller = room.current?.querySelector<HTMLElement>(".ws-scroll");
        if (scroller) scroller.scrollTop = top;
      });
    }
  };

  const sendTeamSideTurn = async (text: string) => {
    if (!activeSide || !canSend) throw new Error("Read only.");
    const firstTurn = !activeSide.sideChatId;
    const payload = firstTurn ? activeSide.contextPrefix + text : text;
    const answer = await teamRequest(
      session,
      "send",
      {
        tree,
        chat: activeSide.sideChatId ?? null,
        text: payload,
        mode,
        provider,
        model: picked.model?.id,
        reasoningEffort: picked.effort,
      },
      crypto.randomUUID(),
    );
    if (answer.type !== "accepted" || !answer.body.run) throw new Error("The side message was not sent.");
    if (!activeSide.sideChatId) {
      const runId = answer.body.run;
      setSideChat((prev) => (prev && prev.parentKey === key ? { ...prev, pendingRunId: runId } : prev));
    }
  };

  const cancelTeamSideTurn = async () => {
    if (!activeSide?.sideChatId || !activeSideRun) return;
    await act("cancel", { tree, chat: activeSide.sideChatId, run: activeSideRun.run });
  };

  return (
    <section className="team-chat" ref={room} aria-label="Team chat" onKeyDown={(e) => e.stopPropagation()}>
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
              onChange={(e) => setChat(e.target.value)}
            >
              <option value="">New chat</option>
              {chats.filter((c) => !hiddenSideChats.has(c.chat)).map((c) => (
                <option value={c.chat} key={c.chat}>
                  {c.archived ? "Archived · " : ""}
                  {c.title}
                </option>
              ))}
            </select>
            {activeSide && (
              <button
                type="button"
                className={activeSide.open ? "ws-btn active" : "ws-btn"}
                aria-pressed={activeSide.open}
                onClick={() => {
                  if (activeSide.open) closeTeamSideChat();
                  else {
                    const scroller = room.current?.querySelector<HTMLElement>(".ws-scroll");
                    if (scroller) savedTeamScrollRef.current = scroller.scrollTop;
                    setSideChat((prev) => (prev ? { ...prev, open: true } : prev));
                  }
                }}
              >
                Side chat
              </button>
            )}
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
          <div className={`team-chat-stage${activeSide?.open && !teamMobile ? " with-side" : ""}`}>
            <div className="team-chat-main">
          <ChatTimeline
            key={key}
            session={chatSession}
            onSideChat={canSend ? openTeamSideChat : undefined}
            shared={{
              author: (id) => (transcript.members.has(id) ? name(transcript.members.get(id)!) : undefined),
              after: (id) => {
                const files = transcript.attachments.get(id);
                const run = transcript.results.get(id);
                return (
                  <>
                    {files?.map((a) => (
                      <div key={a.attachment}>
                        {a.name}
                        <FileActions
                          session={session}
                          kind="attachment"
                          name={a.name}
                          body={{ tree, chat, attachment: a.attachment }}
                        />
                      </div>
                    ))}
                    {run && result(run)}
                  </>
                );
              },
              end: transcript.loose.map(result),
              empty: `Start a shared chat in ${selectedTree?.name}.`,
              notice: (
                <div role="status" className="team-note">
                  {[
                    writable && !canSend &&
                      (access === undefined ? "Checking AI access…"
                        : !access ? "Read only. Couldn’t verify AI access. Retrying…"
                        : !access.allowed ? "Read only. Ask the project owner to allow AI tasks."
                        : "Read only. No supported AI models are available on the host."),
                    ...typing
                      .filter((t) => t.chat === chat && t.tree === tree && t.member !== member)
                      .map((t) => name(t.member) + " is typing…"),
                  ].filter(Boolean).join(" ")}
                </div>
              ),
              readOnly: !canSend,
              busy: locked,
              paused: (id) => !!transcript.results.get(id)?.waiting,
              onPick: (ai, change) => {
                if (locked) return;
                const kept = ai === provider ? choice : undefined;
                edit(prompt, {
                  model: change.model === undefined ? kept?.model : change.model ?? undefined,
                  effort: change.reasoningEffort === undefined ? kept?.effort : change.reasoningEffort ?? undefined,
                  mode: change.mode ?? mode,
                }, ai);
              },
            }}
            catalogs={catalogs}
            draft={prompt}
            onDraftChange={change}
            loading={false}
            sendError={panel ? null : action.error || null}
            onSendTurn={async () => {
              if (!(await send())) throw new Error("The message was not sent.");
            }}
            onFollowUp={unavailable}
            onChangeSettings={unavailable}
            onCancelTurn={unavailable}
            onRespondPermission={unavailable}
            onRetryAccount={unavailable}
            onLoadOlder={unavailable}
          />
            </div>
            {activeSide?.open && (
              <SideChatPane
                quote={activeSide.quote}
                contextCount={activeSide.contextCount}
                messages={sideMessages}
                running={Boolean(activeSideRun)}
                phone={teamMobile}
                onSend={sendTeamSideTurn}
                onCancel={cancelTeamSideTurn}
                onQuoteAnswer={(answerText) => {
                  change(addReply(prompt, {
                    id: crypto.randomUUID(),
                    quote: answerText,
                    text: "",
                    source: "side",
                  }));
                }}
                onClose={closeTeamSideChat}
                extraNotice={activeSideRun ? result(activeSideRun) : undefined}
              />
            )}
          </div>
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
              close={panel === "warning" ? cancelSend : hide}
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
                <ChangeWarning warning={warning} cancel={cancelSend} proceed={() => void send(true)} />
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
