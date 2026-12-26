/**
 * Requests in a shared project, on the host: one request of one member is one
 * run, with its own VM and its own copy of the files. Runs do not wait for each
 * other, in one chat or across chats.
 *
 * Nothing here changes a project. A run's work is collected into a folder of the
 * host's own and recorded; applying it is for whatever is installed as
 * `publish`. A request is never asked of a provider a second time unless its
 * author asks for that. A run that may not change the project by itself asks
 * its author, and only its author can answer.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  TeamRequestSchema, type Actor, type ChatAttachment, type TeamEvent, type TeamRequest, type TeamResponse,
} from "@gomsoon/protocol";
import type { AttachmentHold } from "../attachments/store.js";
import { handoff } from "./context.js";
import { openGuest, type Guest } from "./guest.js";
import { allHistory, teamFile, type Entry } from "./history.js";
import { listAllowed } from "./ignore.js";
import {
  TeamError, transact, type HeldReason, type RunState, type TeamErrorCode, type TeamRun, type TeamState,
} from "./journal.js";
import { ProviderRunError, runProvider, type ProviderRunFailure, type RunSharing, type ToolStep } from "./provider.js";
import { authorized, bindGuest, permits, track } from "./roster.js";
import { releaseSnapshot, snapshot, snapshotChanges, type Snapshot, type SnapshotChanges } from "./snapshot.js";
import { callTeamTool } from "./tools.js";

type Request<Action extends TeamRequest["action"]> = Extract<TeamRequest, { action: Action }>;
type Links = Awaited<ReturnType<Guest["collect"]>>;
type Upload = ChatAttachment & { path: string };
/** An attached file as the history names it, with the text the run is given. */
type Attached = ReturnType<typeof teamFile> & { text: string };

export interface TurnRuntime {
  openGuest: typeof openGuest;
  bindGuest: typeof bindGuest;
  runProvider: typeof runProvider;
}

/** What the coordinator needs of the daemon that holds the team folder. */
export interface TurnsHost {
  read(share: string): Promise<TeamEvent[]>;
  append(share: string, request: string, entries: Entry[], allow?: () => boolean): Promise<void>;
  /** A chat's uploaded file, while it is still the plain file the host stored. */
  upload(chat: string, id: string): Promise<Upload | undefined>;
  hold(chat: string, ids: string[]): Promise<AttachmentHold>;
  /** Whether a chat is one of the host's own, as against one made for the team. */
  knows(chat: string): boolean;
  /** The turn of their own that the owner has going in one of the host's chats. */
  turn(chat: string): string | undefined;
  /** False when the chat was left alone, because a turn other than `stops` is running in it. */
  setArchived(chat: string, archived: boolean, stops?: string): Promise<boolean>;
  /** Puts a question to one member alone. Returns how to withdraw it. */
  ask(share: string, member: string, question: TeamResponse): () => void;
  /** Told of a completed run with nothing holding its changes, once that is saved. */
  publish?(share: string, run: string): Promise<void>;
  runtime?: Partial<TurnRuntime>;
}

export type ArchiveAnswer =
  | { archived: true }
  | { confirmation: string; runs: { run: string; member: string }[] };

/** A run that this daemon is carrying out. */
interface Live {
  abort: AbortController;
  done: Promise<void>;
  /** The question its author has been asked and has not answered. */
  waiting?: { permission: string; withdraw(): void; answer(allowed: boolean): void };
  /** Set when the provider is gone, after which nothing is asked. */
  over?: boolean;
}

/** What is known of how a run ended, before the record says so. */
interface End {
  failure?: TeamErrorCode | "usage_limit";
  /** Whether the VM was given the files, so that there may be work. */
  staged: boolean;
  collected: boolean;
  /** Missing when the result could not be compared. */
  changes?: { held: HeldReason | null; changed: boolean };
}

/** A guest that still holds work nobody could collect. */
interface Stranded {
  share: string;
  guest: Guest;
  snapshot: Snapshot;
}

/** All attached files of one request together, as text the run is given. */
const attachedLimit = 256 * 1024;
const textLimit = 256 * 1024;

/** Whether the actor may stop, or ask again, a run of `author`. No role gives that for another's. */
export const canStop = (actor: Actor, author: string): boolean => actor.member === author;

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const note = (what: string) => (error: unknown) => console.error(what, error);

/** What this member was already answered under this request ID, if anything. */
function answered(state: Readonly<TeamState>, actor: Actor, request: TeamRequest): string | undefined {
  const found = state.requests.find((r) => r.member === actor.member && r.request === request.request);
  if (!found) return undefined;
  const result = found.result as { run: string; digest: string };
  // A repeat asks the same thing; anything else under the ID is a mistake.
  if (result.digest !== hash([request.action, request.body])) throw new TeamError("invalid");
  return result.run;
}

const answer = (state: TeamState, actor: Actor, request: TeamRequest, run: string) =>
  void state.requests.push({
    member: actor.member, request: request.request,
    result: { run, digest: hash([request.action, request.body]) },
  });

function permitted(state: Readonly<TeamState>, actor: Actor) {
  if (!permits(state, actor)) throw new TeamError("not_allowed");
}

const found = (state: Readonly<TeamState>, id: string): TeamRun => {
  const run = state.runs?.find((r) => r.id === id);
  if (!run) throw new TeamError("not_found");
  return run;
};

const update = <T>(share: string, id: string, change: (run: TeamRun, state: TeamState) => T) =>
  transact(share, (state) => change(found(state, id), state));

const unfinished = (run: TeamRun) => run.state === "queued" || run.state === "running";

/** Asks a run to stop. One that only waits for a limit ends here. */
function halt(run: TeamRun, why: "cancel" | "archive"): "stopping" | "ended" | "over" {
  if (unfinished(run)) {
    run.stop ??= why;
    return "stopping";
  }
  if (run.state !== "limited") return "over";
  Object.assign(run, { state: "cancelled", stop: why });
  return "ended";
}

const runState = (run: TeamRun, state: RunState): Entry => ({
  type: "state",
  body: {
    of: "run", tree: run.tree, chat: run.chat, run: run.id, member: run.member, provider: run.provider,
    // A run waiting for a limit is not running; the limit event says why.
    state: state === "limited" ? "queued" : state,
  },
});

const limit = (run: TeamRun, state: "waiting" | "cleared"): Entry =>
  ({ type: "limit", body: { run: run.id, state } });

const permissionState = (run: string, permission: string, state: "waiting" | "resolved"): Entry =>
  ({ type: "permission", body: { run, permission, state } });

/** What the history is told when a request is accepted. */
function opening(run: TeamRun, files: Attached[]): Entry[] {
  const place = { tree: run.tree, chat: run.chat };
  const entries: Entry[] = [];
  if (run.title) {
    entries.push({ type: "chat", body: { of: "chat", ...place, title: run.title, archived: false, truncated: false } });
  }
  // A retry asks again what its chat already shows.
  if (!run.retryOf) {
    const attachments = files.map(({ text: _text, ...file }) => file);
    entries.push({
      type: "chat",
      body: {
        of: "message", ...place, message: `u-${run.id}`, member: run.member, run: run.id, role: "user",
        text: run.prompt, createdAt: new Date().toISOString(), ...(files.length ? { attachments } : {}),
      },
    });
  }
  return [...entries, runState(run, "queued")];
}

/** What the history is told when a run has ended. */
function closing(run: TeamRun): Entry[] {
  // A question that was never answered is not waited on any more.
  const entries: Entry[] = run.permission ? [permissionState(run.id, run.permission, "resolved")] : [];
  if (run.state === "limited") entries.push(limit(run, "waiting"));
  entries.push(runState(run, run.state));
  if (run.state === "failed") {
    const code = run.failure && run.failure !== "usage_limit" ? run.failure : "failed";
    entries.push({ type: "error", body: { code, run: run.id } });
  }
  if (run.held && run.changed) {
    entries.push({
      type: "file",
      body: {
        of: "change", tree: run.tree, change: run.id, run: run.id, revision: 0, state: "held", reason: run.held,
      },
    });
  }
  return entries;
}

function latestChat(events: TeamEvent[], tree: string, chat: string) {
  const bodies = events.flatMap((event) =>
    event.type === "chat" && event.body.of === "chat" && event.body.chat === chat ? [event.body] : []);
  const latest = bodies.at(-1);
  if (!latest || latest.tree !== tree) throw new TeamError("not_found");
  return latest;
}

function openChat(events: TeamEvent[], tree: string, chat: string) {
  if (latestChat(events, tree, chat).archived) throw new TeamError("not_allowed");
}

function requireTree(events: TeamEvent[], tree: string) {
  const states = events.flatMap((event) =>
    event.type === "state" && event.body.of === "tree" && event.body.tree === tree ? [event.body.state] : []);
  if (states.at(-1) !== "active") throw new TeamError("not_found");
}

/** The events of one chat and of the requests made in it. */
function related(events: TeamEvent[], chat: string): TeamEvent[] {
  const runs = new Set(events.flatMap((event) =>
    event.type === "state" && event.body.of === "run" && event.body.chat === chat ? [event.body.run] : []));
  return events.filter((event) => {
    if (event.type === "chat") return event.body.chat === chat;
    if (event.type === "state") {
      return event.body.of === "member" || (event.body.of === "run" && event.body.chat === chat);
    }
    if (event.type === "file") return event.body.of === "change" && runs.has(event.body.run);
    return event.type === "limit" && runs.has(event.body.run);
  });
}

/** Everything a run is told, fixed when it is accepted. */
function compose(events: TeamEvent[], run: TeamRun, files: Attached[]): string {
  const asked = [
    run.prompt,
    ...files.map((file) => `Attached file ${JSON.stringify(file.name)}:\n${file.text}`),
  ].filter(Boolean).join("\n\n");
  const before = handoff(related(events, run.chat));
  return before ? `${before}\n\nThe current request:\n${asked}` : asked;
}

const titleOf = (text: string, fallback = "Chat") =>
  text.split("\n").map((line) => line.replace(/\p{Cc}+/gu, " ").trim()).find(Boolean)?.slice(0, 80).trim() || fallback;

/** Reads the stored file itself, never whatever a link in its place would lead to. */
async function textOf(upload: Upload): Promise<string> {
  const handle = await open(upload.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== upload.size) throw new TeamError("not_found");
    const bytes = await handle.readFile();
    // Only text can be put into a request as it is.
    if (bytes.includes(0)) throw new TeamError("unsupported");
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new TeamError("unsupported");
    }
  } finally {
    await handle.close();
  }
}

async function sync(path: string) {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** A file of the host's own that is either whole or not there. */
async function writeWhole(folder: string, name: string, text: string) {
  const part = join(folder, name + ".part");
  const file = await open(part, "w", 0o600);
  try {
    await file.writeFile(text);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(part, join(folder, name));
  await sync(folder);
}

/** What the run left unreadable cannot be asked to sync. */
const sealed = (error: NodeJS.ErrnoException) => {
  if (error.code !== "EACCES") throw error;
};

/** A result counts as kept only once it is on disk. */
async function syncTree(folder: string): Promise<void> {
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(sealed) ?? []) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) await syncTree(path);
    else await sync(path).catch(sealed);
  }
  await sync(folder).catch(sealed);
}

/**
 * Takes a guest's work into a new result folder beside the run's copies.
 * Returns the reported links, or nothing when the work is still only in the guest.
 */
async function gather(guest: Guest, taken: Snapshot): Promise<Links | undefined> {
  const home = dirname(taken.root);
  const result = join(home, "result");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // links.json stands for a whole result: it goes first and is put back last.
      await rm(join(home, "links.json"), { force: true });
      await rm(result, { recursive: true, force: true });
      await mkdir(result, { mode: 0o700 });
      const links = await guest.collect(result);
      await syncTree(result);
      await writeWhole(home, "links.json", JSON.stringify(links));
      return links;
    } catch (error) {
      console.error("A shared run's work could not be collected:", error);
    }
  }
  return undefined;
}

/** Fixes how a run ended, in one step with the check of its author's access. */
function conclude(record: TeamRun, state: TeamState, end: End) {
  const role = state.members.find((m) => m.id === record.member)?.role;
  const removed = !role || !permits(state, { share: state.share, member: record.member, role, epoch: record.epoch });
  const outcome: RunState = removed || record.stop ? "cancelled"
    : end.failure === "usage_limit" ? "limited"
    : end.failure === "interrupted" ? "interrupted"
    : end.failure || !end.collected ? "failed" : "completed";
  Object.assign(record, {
    state: outcome,
    failure: end.failure ?? (end.staged && !end.collected ? "failed" : undefined),
    snapshot: end.staged ? record.snapshot : undefined,
    collected: end.collected,
    changed: !end.staged ? false : end.changes?.changed ?? true,
    held: !end.staged ? null : removed ? "requester_removed" : !end.collected ? "unsupported"
      : outcome !== "completed" ? "interrupted" : end.changes ? end.changes.held : "unsupported",
  });
  if (outcome === "completed" && !state.completed.includes(record.id)) state.completed.push(record.id);
}

/** The end of a run, beside its work, for a daemon that could not put it in the record. */
async function keepEnd(taken: Snapshot, end: End): Promise<void> {
  const home = dirname(taken.root);
  await writeWhole(home, "end.json", JSON.stringify(end));
}

const keptEnd = (run: TeamRun): Promise<End | undefined> => run.snapshot
  ? readFile(join(dirname(run.snapshot.root), "end.json"), "utf8").then((text) => JSON.parse(text) as End)
    .catch(() => undefined)
  : Promise.resolve(undefined);

/** Whether a run's work was collected, whatever was recorded about it. */
const kept = (run: TeamRun) => run.snapshot
  ? access(join(dirname(run.snapshot.root), "links.json")).then(() => true, () => false)
  : Promise.resolve(false);

/**
 * A run's kept work, for comparing and applying it: the run, the copies it
 * started from, the folder it was collected into and the links reported then.
 * Host-only: whoever calls it decides who may see what of it.
 */
export async function collected(share: string, id: string) {
  const run = await transact(share, (state) => structuredClone(state.runs?.find((r) => r.id === id)));
  if (!run?.collected || !run.snapshot) return undefined;
  const home = dirname(run.snapshot.root);
  const links = JSON.parse(await readFile(join(home, "links.json"), "utf8")) as Links;
  return { run, snapshot: run.snapshot, result: join(home, "result"), links };
}

interface Writer {
  say(entry: Entry): void;
  reply(text: string): void;
  /** Whether everything said so far is saved. */
  written(): Promise<boolean>;
}

/** Puts one run's reply and tool calls into the history, in the order they happen. */
function historyWriter(host: TurnsHost, actor: Actor, run: TeamRun, live: Live): Writer {
  const queue: Entry[] = [];
  let writing: Promise<void> | undefined;
  let message: string | undefined;
  let broken = false;

  async function drain() {
    while (queue.length) {
      // Nothing a member without access has asked for is added to what others read.
      await host.append(actor.share, run.request, queue.splice(0), () => authorized(actor))
        .catch((error: unknown) => {
          // A reply that cannot be kept is not paid for any further.
          broken = true;
          live.abort.abort();
          console.error("A shared run's reply could not be saved:", error);
        });
    }
    writing = undefined;
  }
  function say(entry: Entry) {
    queue.push(entry);
    writing ??= drain();
  }

  return {
    say,
    reply(text: string) {
      for (let at = 0; at < text.length; at += textLimit) {
        const part = text.slice(at, at + textLimit);
        const last = queue.at(-1);
        // What waits for the disk goes as one event.
        if (last?.type === "chat" && (last.body.of === "delta" || last.body.of === "message") &&
            last.body.message === message && last.body.text.length + part.length <= textLimit) {
          last.body.text += part;
          continue;
        }
        const place = { tree: run.tree, chat: run.chat };
        if (message) say({ type: "chat", body: { of: "delta", ...place, message, run: run.id, text: part } });
        else {
          message = `a-${run.id}`;
          say({
            type: "chat",
            body: {
              of: "message", ...place, message, member: run.member, run: run.id, role: "assistant", text: part,
              createdAt: new Date().toISOString(),
            },
          });
        }
      }
    },
    async written() {
      while (writing) await writing;
      return !broken;
    },
  };
}

const toolNames: Record<string, string> = { run_command: "Command", read_file: "Read", write_file: "Write" };

/** A tool call as members may see it: a file is named only when it was shared from the start. */
function toolEntry(run: TeamRun, shared: ReadonlySet<string>, { step, tool, args, status, output }: ToolStep) {
  const name = toolNames[tool];
  if (!name) return undefined;
  const command = tool === "run_command" && Array.isArray(args?.argv) ? args.argv.map(String).join(" ") : "";
  const path = tool !== "run_command" && shared.has(args?.path) ? String(args.path) : "";
  const detail = command ? [command, status === "running" ? "" : output].filter(Boolean).join("\n") : path;
  return {
    type: "chat",
    body: {
      of: "tool", tree: run.tree, chat: run.chat, run: run.id, call: `c-${run.id}-${step}`, name, status,
      detail: detail.slice(0, textLimit) || null,
    },
  } satisfies Entry;
}

const reasons: Record<ProviderRunFailure, TeamErrorCode | "usage_limit"> = {
  signed_out: "sign_in_required", usage_limit: "usage_limit", cancelled: "interrupted",
  unavailable: "unavailable", failed: "failed",
};

function reason(error: unknown, asked: boolean): TeamErrorCode | "usage_limit" {
  if (error instanceof ProviderRunError) return reasons[error.code];
  console.error("A shared run failed:", error);
  if (error instanceof TeamError) return error.code;
  return asked ? "failed" : "isolation_failed";
}

export function createTurns(host: TurnsHost) {
  const runtime: TurnRuntime = { openGuest, bindGuest, runProvider, ...host.runtime };
  const running = new Map<string, Live>();
  const stranded = new Map<string, Stranded>();
  const gates = new Map<string, Promise<unknown>>();
  const publications = new Set<Promise<void>>();
  /** Runs that are over and whose end is not yet saved and told. */
  const unsaved = new Map<string, { share: string; end: End }>();
  let retrying: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  /** One decision about a share's requests and chats at a time. No run is carried out inside. */
  function gated<T>(share: string, work: () => Promise<T>): Promise<T> {
    const next = (gates.get(share) ?? Promise.resolve()).then(async () => {
      if (closed) throw new TeamError("unavailable");
      // What is decided now has to know how the runs before it ended.
      await settle(share);
      return work();
    });
    gates.set(share, next.catch(() => {}));
    return next;
  }

  const previous = (actor: Actor, request: TeamRequest) => transact(actor.share, (state) => {
    permitted(state, actor);
    return answered(state, actor, request);
  });

  /** Tells the history how a run ended, hands a clean one on, and records both as done. */
  async function report(share: string, run: TeamRun) {
    // A try that failed after writing the history does not write it twice.
    const told = (await host.read(share)).some((event) => run.state === "limited"
      ? event.type === "limit" && event.body.run === run.id
      : event.type === "state" && event.body.of === "run" && event.body.run === run.id && event.body.state === run.state);
    if (!told) await host.append(share, run.request, closing(run));
    if (run.state === "completed" && !run.held && host.publish) {
      const published = host.publish(share, run.id).catch(note("A shared result could not be handed on:"));
      publications.add(published);
      void published.then(() => publications.delete(published));
    }
    await update(share, run.id, (record) => {
      record.reported = true;
      delete record.permission;
    });
  }

  /** Saves and tells how a run ended. Saving it again changes nothing. */
  async function finish(share: string, id: string, end: End) {
    const run = await update(share, id, (record, state) => {
      if (unfinished(record)) conclude(record, state, end);
      return structuredClone(record);
    });
    if (!run.reported) await report(share, run);
    unsaved.delete(id);
  }

  /** Tries the ends that are not saved yet. Nothing is asked of a provider for any of them. */
  async function settle(share: string) {
    for (const [id, left] of unsaved) {
      if (left.share === share) await finish(share, id, left.end).catch(note("How a shared run ended is not saved yet:"));
    }
  }

  function retryLater(delay = 1_000) {
    if (closed || retrying || !unsaved.size) return;
    retrying = setTimeout(async () => {
      // Taking a turn at each share's gate is what tries its ends again.
      await Promise.all([...new Set([...unsaved.values()].map(({ share }) => share))]
        .map((share) => gated(share, async () => {}).catch(() => {})));
      retrying = undefined;
      retryLater(Math.min(delay * 2, 60_000));
    }, delay);
    retrying.unref();
  }

  /** Asks the run's author about one call, and waits however long the answer takes. */
  async function permit(actor: Actor, run: TeamRun, live: Live, writer: Writer, tool: string, args: any) {
    const detail = tool === "run_command" ? JSON.stringify(args.argv) : `${JSON.stringify(args.path)}\n${args.content}`;
    // What cannot be shown whole cannot be agreed to.
    if (detail.length > textLimit) return false;
    const permission = `perm-${randomUUID()}`;
    // A question that cannot be kept is not asked, and the call does not run.
    const kept = await update(actor.share, run.id, (record) => void (record.permission = permission))
      .then(() => true, (error: unknown) => void console.error("A shared run's question could not be saved:", error));
    if (!kept) return false;
    writer.say(permissionState(run.id, permission, "waiting"));
    if (!await writer.written() || live.over || live.abort.signal.aborted || !authorized(actor)) return false;
    return new Promise<boolean>((answer) => {
      live.waiting = {
        permission, answer,
        withdraw: host.ask(actor.share, actor.member, {
          version: 1, share: actor.share, request: run.request, type: "permission",
          body: { run: run.id, permission, tool: toolNames[tool]!, detail },
        }),
      };
    });
  }

  async function execute(actor: Actor, run: TeamRun, prompt: string, live: Live) {
    const writer = historyWriter(host, actor, run, live);
    const who = { share: actor.share, member: actor.member, provider: run.provider };
    const bound: (() => void)[] = [];
    let untrack = () => {};
    let guest: Guest | undefined;
    let taken: Snapshot | undefined;
    let staged = false;
    let asked = false;
    let finished = false;
    let failure: TeamErrorCode | "usage_limit" | undefined;
    const stopped = () => live.abort.signal.aborted || !authorized(actor);

    try {
      // Losing access stops the run, and is answered only once its work is safe.
      untrack = track(actor, () => {
        live.abort.abort();
        return live.done;
      });
      if (!stopped()) guest = await runtime.openGuest(run.id, "default");
      if (guest && !stopped()) {
        bound.push(await runtime.bindGuest(actor, guest));
        const copies = (taken = await snapshot(actor, run.tree));
        await update(actor.share, run.id, (record) => void (record.snapshot = copies));
        await guest.stage(copies.root);
        staged = true;
      }
      if (guest && staged && !stopped()) {
        const shared = new Set(await listAllowed(actor, run.tree));
        writer.say(runState(run, "running"));
        await update(actor.share, run.id, (record) => void (record.state = "running"));
        const sharing: RunSharing = {
          read: (name, args) => callTeamTool(actor, name, args),
          progress: (step) => {
            const entry = toolEntry(run, shared, step);
            if (entry) writer.say(entry);
          },
          readOnly: run.mode === "plan",
          // Every mode stays inside the run's own VM; only this one stops to ask.
          ...(run.mode === "ask"
            ? { permit: (tool: string, args: unknown) => permit(actor, run, live, writer, tool, args) }
            : {}),
        };
        if (await writer.written() && !stopped()) {
          asked = true;
          for await (const text of runtime.runProvider(guest, who, prompt, live.abort.signal, sharing)) {
            if (!authorized(actor)) break;
            writer.reply(text);
          }
          finished = true;
        }
      }
    } catch (error) {
      failure = reason(error, asked);
    }
    live.over = true;
    live.waiting?.withdraw();
    live.waiting?.answer(false);
    live.waiting = undefined;
    if (!await writer.written()) failure = "failed";
    if (!finished) failure ??= "interrupted";

    const links = guest && staged ? await gather(guest, taken!) : undefined;
    if (guest && staged && !links) {
      // The work is only in the guest, so the guest stays.
      stranded.set(run.id, { share: actor.share, guest, snapshot: taken! });
    } else if (guest) {
      await guest.close().catch(note("A shared run's VM could not be closed:"));
      for (const forget of bound) forget();
    }
    untrack();

    let changes: SnapshotChanges | undefined;
    if (links) {
      const reviewer = authorized(actor) ? actor : await transact(actor.share, (state) => {
        const owner = state.members.find((m) => m.role === "owner")!;
        return { share: state.share, member: owner.id, role: owner.role, epoch: owner.epoch };
      });
      changes = await snapshotChanges(reviewer, taken!, join(dirname(taken!.root), "result"), links)
        .catch((error: unknown) => void console.error("A shared result could not be checked:", error)) ?? undefined;
    }
    // Copies that no guest was given hold nothing to compare with.
    if (taken && !staged) await releaseSnapshot(taken).catch(note("Unused copies could not be removed:"));

    const end: End = {
      failure, staged, collected: !!links,
      ...(changes ? { changes: { held: changes.held, changed: changes.files.length > 0 } } : {}),
    };
    if (taken && staged) await keepEnd(taken, end).catch(note("A shared run's end could not be kept:"));
    // If it cannot be saved now it is tried again; the provider is never asked twice for it.
    await finish(actor.share, run.id, end).catch((error: unknown) => {
      console.error("How a shared run ended could not be saved:", error);
      unsaved.set(run.id, { share: actor.share, end });
      retryLater();
    });
  }

  function launch(actor: Actor, run: TeamRun, prompt: string) {
    const live: Live = { abort: new AbortController(), done: Promise.resolve() };
    running.set(run.id, live);
    live.done = execute(actor, run, prompt, live)
      .catch(note("How a shared run ended could not be saved:"))
      .finally(() => running.delete(run.id));
  }

  async function attached(chat: string, ids: string[]): Promise<Attached[]> {
    const files: Attached[] = [];
    let total = 0;
    for (const id of new Set(ids)) {
      const upload = await host.upload(chat, id);
      if (!upload) throw new TeamError("not_found");
      // Checked before anything is asked of the provider, so nothing is paid for half a request.
      if ((total += upload.size) > attachedLimit) throw new TeamError("unsupported");
      files.push({ ...teamFile(chat, id, upload), text: await textOf(upload) });
    }
    return files;
  }

  /** Records a new run and its request in one step, puts it in the history and only then starts it. */
  async function start(
    actor: Actor, request: Request<"send" | "retry">, run: TeamRun, files: Attached[], events: TeamEvent[],
    retried?: TeamRun,
  ): Promise<string> {
    const hold = run.attachments?.length ? await host.hold(run.chat, run.attachments) : undefined;
    try {
      await transact(actor.share, (state) => {
        permitted(state, actor);
        if (retried) {
          const before = found(state, retried.id);
          if (before.retriedAs) throw new TeamError("stale");
          before.retriedAs = run.id;
          if (before.state === "limited") before.state = "cancelled";
        }
        (state.runs ??= []).push(run);
        answer(state, actor, request, run.id);
      });
      const superseded = retried?.state === "limited"
        ? [limit(retried, "cleared"), runState(retried, "cancelled")] : [];
      try {
        await host.append(actor.share, run.request, [...superseded, ...opening(run, files)]);
      } catch (error) {
        // Nothing was asked of anyone yet, so the request can be sent afresh.
        await transact(actor.share, (state) => {
          state.runs = state.runs!.filter((r) => r.id !== run.id);
          state.requests = state.requests.filter((r) => r.member !== actor.member || r.request !== request.request);
          if (retried) Object.assign(found(state, retried.id), { state: retried.state, retriedAs: undefined });
        }).catch(note("A request that did not start is still recorded:"));
        throw error;
      }
    } catch (error) {
      hold?.release();
      throw error;
    }
    await hold?.commit().catch(note("Sent files could not be marked:"));
    launch(actor, run, compose(events, run, files));
    return run.id;
  }

  async function send(actor: Actor, request: Request<"send">): Promise<string> {
    const prior = await previous(actor, request);
    if (prior) return prior;
    const { tree, chat: named, provider, text, mode, model, reasoningEffort, attachments = [] } = request.body;
    // Only what has been shown to stay inside the VM can be chosen: one provider, its defaults.
    if (provider !== "codex" || model !== undefined || reasoningEffort !== undefined) {
      throw new TeamError("unsupported");
    }
    const events = await allHistory(actor);
    requireTree(events, tree);
    if (named) openChat(events, tree, named);
    // A new chat has no uploads of its own yet.
    else if (attachments.length) throw new TeamError("not_found");
    const chat = named ?? `chat-${randomUUID()}`;
    const files = await attached(chat, attachments);
    return start(actor, request, {
      id: `run-${randomUUID()}`, request: request.request, member: actor.member, epoch: actor.epoch,
      // Nobody's own settings are taken over: without a choice the author is asked.
      tree, chat, provider, prompt: text, mode: mode ?? "ask", state: "queued",
      ...(attachments.length ? { attachments } : {}),
      ...(named ? {} : { title: titleOf(text) }),
    }, files, events);
  }

  async function retry(actor: Actor, request: Request<"retry">): Promise<string> {
    const prior = await previous(actor, request);
    if (prior) return prior;
    const old = await transact(actor.share, (state) => structuredClone(found(state, request.body.run)));
    if (!canStop(actor, old.member)) throw new TeamError("not_allowed");
    if (old.retriedAs || unfinished(old) || old.state === "completed") throw new TeamError("stale");
    // What it says about ending comes before what is said about asking again.
    await running.get(old.id)?.done;
    const events = await allHistory(actor);
    openChat(events, old.tree, old.chat);
    const files = await attached(old.chat, old.attachments ?? []);
    const { tree, chat, provider, prompt, mode, attachments } = old;
    return start(actor, request, {
      id: `run-${randomUUID()}`, request: request.request, member: actor.member, epoch: actor.epoch,
      tree, chat, provider, prompt, mode, state: "queued", retryOf: old.id,
      ...(attachments ? { attachments } : {}),
    }, files, events, old);
  }

  async function cancel(actor: Actor, request: Request<"cancel">): Promise<string> {
    const { run, left } = await transact(actor.share, (state) => {
      permitted(state, actor);
      const prior = answered(state, actor, request);
      if (prior) return { run: structuredClone(found(state, prior)), left: "over" as const };
      const target = found(state, request.body.run);
      if (!canStop(actor, target.member)) throw new TeamError("not_allowed");
      answer(state, actor, request, target.id);
      const left = halt(target, "cancel");
      return { run: structuredClone(target), left };
    });
    const live = running.get(run.id);
    if (left === "stopping") live?.abort.abort();
    if (left === "ended") {
      await live?.done;
      await host.append(actor.share, run.request, [limit(run, "cleared"), runState(run, "cancelled")]);
    }
    return run.id;
  }

  /** The author's own answer to the question their run is waiting on. */
  async function consent(actor: Actor, request: Request<"consent">): Promise<string> {
    const prior = await previous(actor, request);
    if (prior) return prior;
    const { body } = request;
    // Trusting the host is agreed to when signing in, not for a run.
    if (body.to !== "permission") throw new TeamError("unsupported");
    const { run: id, permission, decision } = body;
    const run = await transact(actor.share, (state) => {
      permitted(state, actor);
      const target = found(state, id);
      if (!canStop(actor, target.member)) throw new TeamError("not_allowed");
      const live = running.get(id);
      if (target.stop || target.permission !== permission || live?.waiting?.permission !== permission) {
        throw new TeamError("stale");
      }
      delete target.permission;
      answer(state, actor, request, id);
      return structuredClone(target);
    });
    // The run may have ended meanwhile; the question is answered in the history all the same.
    const live = running.get(id);
    const waiting = live?.waiting?.permission === permission ? live.waiting : undefined;
    if (waiting) live!.waiting = undefined;
    waiting?.withdraw();
    try {
      await host.append(actor.share, run.request, [permissionState(id, permission, "resolved")]);
    } finally {
      waiting?.answer(decision === "allow_once");
    }
    return id;
  }

  return {
    /** Takes a request from a member's authenticated connection. Returns the run it stands for. */
    async accept(actor: Actor, message: TeamRequest): Promise<string> {
      const parsed = TeamRequestSchema.safeParse(message);
      if (!parsed.success) throw new TeamError("invalid");
      const request = parsed.data;
      if (request.share !== actor.share) throw new TeamError("not_allowed");
      if (request.action === "send") return gated(actor.share, () => send(actor, request));
      if (request.action === "retry") return gated(actor.share, () => retry(actor, request));
      if (request.action === "cancel") return gated(actor.share, () => cancel(actor, request));
      if (request.action === "consent") return gated(actor.share, () => consent(actor, request));
      throw new TeamError("invalid");
    },

    /**
     * Puts a chat away for everyone. When that would stop runs, the first answer
     * lists them and a second request has to name it; only the owner can confirm
     * stopping another member's.
     */
    archive(actor: Actor, message: Request<"archive">): Promise<ArchiveAnswer> {
      const parsed = TeamRequestSchema.safeParse(message);
      if (!parsed.success || parsed.data.action !== "archive") return Promise.reject(new TeamError("invalid"));
      const { share, body: { tree, chat, confirmation } } = parsed.data;
      if (share !== actor.share) return Promise.reject(new TeamError("not_allowed"));
      return gated(actor.share, async () => {
        const current = latestChat(await allHistory(actor), tree, chat);
        // Putting a host chat away stops the owner's own turn too, so that turn is listed with the runs.
        const turn = host.knows(chat) ? host.turn(chat) : undefined;
        type Pending = Pick<TeamRun, "id" | "member">;
        const pending = (state: TeamState): (TeamRun | Pending)[] => [
          ...(state.runs ?? []).filter((run) => run.chat === chat && (unfinished(run) || run.state === "limited")),
          ...(turn ? [{
            id: `own-${hash([chat, turn]).slice(0, 32)}`, member: state.members.find((m) => m.role === "owner")!.id,
          }] : []),
        ];
        const nameOf = (runs: Pending[]) =>
          `confirm-${hash([share, chat, actor.member, runs.map((run) => run.id).sort()]).slice(0, 32)}`;
        const listed = await transact(share, (state) => {
          permitted(state, actor);
          const runs = pending(state);
          if (!confirmation) {
            return runs.length
              ? { confirmation: nameOf(runs), runs: runs.map(({ id, member }) => ({ run: id, member })) }
              : undefined;
          }
          // Good for exactly what was listed.
          if (runs.length && confirmation !== nameOf(runs)) throw new TeamError("stale");
          if (actor.role !== "owner" && runs.some((run) => !canStop(actor, run.member))) {
            throw new TeamError("not_allowed");
          }
          return undefined;
        });
        if (listed) return listed;
        // The host's own turn first: if another one has started, nothing at all is stopped.
        if (!current.archived && host.knows(chat) && !await host.setArchived(chat, true, turn)) {
          throw new TeamError("stale");
        }
        const stops = await transact(share, (state) => {
          permitted(state, actor);
          // The owner's own turn is stopped by putting the chat away, not here.
          return pending(state).flatMap((run) =>
            "state" in run ? [{ left: halt(run, "archive"), run: structuredClone(run) }] : []);
        });
        for (const { run, left } of stops) {
          if (left === "stopping") running.get(run.id)?.abort.abort();
          if (left !== "ended") continue;
          await running.get(run.id)?.done;
          await host.append(share, run.request, [limit(run, "cleared"), runState(run, "cancelled")]);
        }
        if (!current.archived) {
          await host.append(share, parsed.data.request, [{ type: "chat", body: { ...current, archived: true } }]);
        }
        return { archived: true };
      });
    },

    restore(actor: Actor, message: Request<"restore">): Promise<void> {
      const parsed = TeamRequestSchema.safeParse(message);
      if (!parsed.success || parsed.data.action !== "restore") return Promise.reject(new TeamError("invalid"));
      const { share, body: { tree, chat } } = parsed.data;
      if (share !== actor.share) return Promise.reject(new TeamError("not_allowed"));
      return gated(actor.share, async () => {
        const current = latestChat(await allHistory(actor), tree, chat);
        if (!current.archived) return;
        if (host.knows(chat)) await host.setArchived(chat, false);
        await host.append(share, parsed.data.request, [{ type: "chat", body: { ...current, archived: false } }]);
      });
    },

    /**
     * For a daemon that has just started: runs the last one did not see end are
     * recorded as interrupted and told so. None of them is started again.
     */
    recover(share: string): Promise<void> {
      // In turn with requests: one that is being started has not been left behind.
      return gated(share, async () => {
        const open = await transact(share, (state) =>
          structuredClone((state.runs ?? []).filter((run) => unfinished(run) && !running.has(run.id))));
        const ends = new Map<string, End>();
        for (const run of open) {
          const end = await keptEnd(run);
          if (end) ends.set(run.id, end);
        }
        const left = await transact(share, (state) => (state.runs ?? []).flatMap((run) => {
          if (running.has(run.id)) return [];
          const end = ends.get(run.id);
          if (end && unfinished(run)) conclude(run, state, end);
          else if (unfinished(run)) {
            const active = !state.ended && state.members.some((m) => m.id === run.member && m.state === "active");
            Object.assign(run, {
              state: "interrupted", failure: "interrupted", collected: false, changed: !!run.snapshot,
              held: !run.snapshot ? null : active ? "interrupted" : "requester_removed",
            });
          }
          return run.reported ? [] : [structuredClone(run)];
        }));
        for (const run of left) {
          // The last daemon may have collected the work and died before saying so.
          if (!run.collected && await kept(run)) {
            await update(share, run.id, (record) => void (record.collected = true));
          }
          const told = (await host.read(share)).some((event) =>
            event.type === "state" && event.body.of === "run" && event.body.run === run.id);
          if (!told) await host.append(share, run.request, opening(run, []));
          await report(share, run);
        }
      });
    },

    /** For a daemon that is stopping: runs are stopped and their work kept before this answers. */
    async close(): Promise<void> {
      closed = true;
      await Promise.all(gates.values());
      const lives = [...running.values()];
      for (const live of lives) live.abort.abort();
      await Promise.all(lives.map((live) => live.done));
      clearTimeout(retrying);
      // A retry that had already fired is waited for, then each end gets a last try.
      await Promise.all(gates.values());
      for (const share of new Set([...unsaved.values()].map((left) => left.share))) await settle(share);
      await Promise.all(publications);
      for (const [id, { share, guest, snapshot: taken }] of stranded) {
        stranded.delete(id);
        // The last chance: the guest goes with the daemon.
        if (await gather(guest, taken)) {
          await update(share, id, (record) => void (record.collected = true))
            .catch(note("Collected work could not be recorded:"));
        }
        await guest.close().catch(note("A shared run's VM could not be closed:"));
      }
    },
  };
}

export type Turns = ReturnType<typeof createTurns>;

let turns: Turns | undefined;

/** Installed by the daemon that holds the team folder. */
export function configureTeamTurns(installed: Turns | undefined): void {
  turns = installed;
}

const current = (): Promise<Turns> =>
  turns ? Promise.resolve(turns) : Promise.reject(new TeamError("unavailable"));

export const accept = (actor: Actor, request: TeamRequest): Promise<string> =>
  current().then((installed) => installed.accept(actor, request));
export const archive = (actor: Actor, request: Request<"archive">): Promise<ArchiveAnswer> =>
  current().then((installed) => installed.archive(actor, request));
export const restore = (actor: Actor, request: Request<"restore">): Promise<void> =>
  current().then((installed) => installed.restore(actor, request));
