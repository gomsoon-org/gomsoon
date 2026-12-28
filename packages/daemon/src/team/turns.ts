/**
 * Requests in a shared project, on the host: one request of one member is one
 * run, with its own VM and its own copy of the files. Runs do not wait for each
 * other, in one chat or across chats.
 *
 * A run changes nothing of the project itself. Its work is collected into a
 * folder of the host's own and recorded, and publication applies it from there,
 * unless `publish` is installed in its place. A request is never asked of a provider a second time unless its
 * author asks for that. A run that may not change the project by itself asks
 * its author, and only its author can answer.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  TeamRequestSchema, type TeamProviderCatalog, type ProviderId, type PermissionMode, type Actor, type ChatAttachment, type TeamEvent, type TeamRequest, type TeamResponse,
} from "@gomsoon/protocol";
import type { AttachmentHold } from "../attachments/store.js";
import { preparePublication, publicationQueue, releaseDiscarded, resolveHeld } from "./conflicts.js";
import { handoff } from "./context.js";
import { openGuest, type Guest } from "./guest.js";
import { allHistory, teamFile, type Entry } from "./history.js";
import { listAllowed } from "./ignore.js";
import {
  answer, answered, committed, owe, readGroups, readRecorder, type ReadGroup, TeamError, transact, type HeldReason, type RunState, type TeamErrorCode, type TeamRun,
  type TeamState,
} from "./journal.js";
import { ProviderRunError, runProvider, type ProviderRunFailure, type RunSharing, type ToolStep } from "./provider.js";
import { createPublisher } from "./publish.js";
import { permitsAI, canRunAI, authorized, bindGuest, lapsed, permits, track } from "./roster.js";
import { fileVersion, readSnapshot, relatedVersion, releaseSnapshot, snapshot, snapshotChanges, type Snapshot, type SnapshotChanges } from "./snapshot.js";
import { callTeamTool } from "./tools.js";

type Request<Action extends TeamRequest["action"]> = Extract<TeamRequest, { action: Action }>;
type Links = Awaited<ReturnType<Guest["collect"]>>;
type Upload = ChatAttachment & { path: string };
/** An attached file as the history names it, with the text the run is given. */
type Attached = ReturnType<typeof teamFile> & { text: string };

export function validateChoice(catalogs: TeamProviderCatalog[], provider: ProviderId,
  model?: string, effort?: string, mode?: PermissionMode) {
  const catalog = catalogs.find(c => c.provider === provider);
  const chosen = catalog?.models.find(m => model ? m.id === model : m.isDefault);
  if (!catalog || (model && !chosen) || (effort && !chosen?.reasoningLevels.includes(effort)) ||
      (mode && !catalog.accessModes.includes(mode))) throw new TeamError("unsupported");
}

export interface TurnRuntime {
  catalogs?(share: string): Promise<TeamProviderCatalog[]>;
  openGuest: typeof openGuest;
  bindGuest: typeof bindGuest;
  providers: Readonly<Partial<Record<TeamRun["provider"], typeof runProvider>>>;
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
  ask(share: string, member: string, question: TeamResponse, stands?: () => boolean): () => void;
  /**
   * In place of publication: told of a run whose changes nothing holds, once
   * that is saved. A nudge only; `publicationQueue` is owed. When unset, such a
   * run's changes are applied to the project.
   */
  publish?(share: string, run: string): Promise<void>;
  runtime?: Partial<TurnRuntime>;
}

export type ArchiveAnswer =
  | { archived: true }
  | { confirmation: string; runs: { run: string; member: string }[] };

/** A run that this daemon is carrying out. */
interface Live {
  actor: Actor;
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

/** What the history is told when a run no longer waits for a limit and will not run. */
const givenUp = (run: TeamRun): Entry[] => [limit(run, "cleared"), runState(run, "cancelled")];

/** The same event however its fields are ordered. */
const spelled = (value: unknown) => JSON.stringify(value, (_key, held: unknown) =>
  held && typeof held === "object" && !Array.isArray(held) ? Object.fromEntries(Object.entries(held).sort()) : held);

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

/**
 * Only the authenticated caller learns what changed. Fingerprints never enter public history.
 * Records that cannot be read fail the whole check, unless the caller can `recover`: then the
 * answer says so and its version names the loss, which a message has to acknowledge.
 */
export async function chatContext(
  actor: Actor, tree?: string, chat?: string, events?: TeamEvent[], recover = false,
): Promise<{ member: string; paths: string[]; version: string | null; unreadable?: true }> {
  if (!tree && !chat) return { member: actor.member, paths: [], version: null };
  if (!tree || !chat) throw new TeamError("invalid");
  events ??= await allHistory(actor);
  openChat(events, tree, chat);
  // Read one matching run at a time. Only the newest observation per path
  // survives, including publications interleaved with other runs' reads.
  const calls = new Map<string, number>();
  const direct = new Map<string, Map<string, number>>();
  const applied = new Map<string, number>();
  for (const event of events) {
    const body = event.body;
    if (event.type === "chat" && event.body.of === "tool" && event.body.run &&
        event.body.tree === tree && event.body.chat === chat && event.body.status === "done") {
      const { call, run, detail, name } = event.body;
      calls.set(call, event.seq);
      if (detail && (name === "Read" || name === "Write")) {
        if (!direct.has(run)) direct.set(run, new Map());
        direct.get(run)!.set(detail, event.seq);
      }
    }
    if ("of" in body && body.of === "change" && body.tree === tree && body.state === "applied") {
      applied.set(body.run, event.seq);
    }
  }
  const before = new Map<string, string>();
  const latest = new Map<string, number>();
  const observe = (path: string, version: string, seq: number | undefined) => {
    if (seq && seq > (latest.get(path) ?? 0)) {
      latest.set(path, seq);
      before.set(path, version);
    }
  };
  const lost: string[] = [];
  for (const run of committed(actor.share)?.runs ?? []) {
    if (run.tree !== tree || run.chat !== chat) continue;
    const seen = direct.get(run.id);
    if (run.readIndex !== undefined) {
      const groups = await readGroups(actor.share, run.id, run.readIndex).catch((error: unknown) => {
        if (!recover) throw error;
        lost.push(run.id + ":" + run.readIndex!.digest);
        return [];
      });
      for (const [call, files] of groups) {
        for (const [path, version] of files) observe(path, version, Math.max(calls.get(call) ?? 0, seen?.get(path) ?? 0));
      }
    }
    for (const [path, version, call] of run.used ?? []) observe(path, version, call ? calls.get(call) : seen?.get(path));
    for (const [path, version] of run.applied ?? []) observe(path, version, applied.get(run.id));
  }
  const paths: string[] = [];
  const version = before.size ? await relatedVersion(actor, tree, [...before.keys()], { before, changed: paths }) : null;
  if (!lost.length) return { member: actor.member, paths, version };
  // Never "nothing changed": the loss stays in the version for as long as the records do not read.
  const named = `lost-${hash([actor.share, tree, chat, lost, version]).slice(0, 32)}`;
  return { member: actor.member, paths, version: named, unreadable: true };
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

function grantLapsed(state: Readonly<TeamState>, run: TeamRun) {
  const author = state.members.find(m => m.id === run.member);
  return !author || (author.role !== "owner" &&
    (!author.aiAccess || (author.aiEpoch ?? 0) !== (run.aiEpoch ?? 0)));
}

/** Fixes how a run ended, in one step with the check of its author's access. */
function conclude(record: TeamRun, state: TeamState, end: End) {
  const removed = lapsed(state, record);
  const outcome: RunState = removed || grantLapsed(state, record) || record.stop ? "cancelled"
    : end.failure === "usage_limit" ? "limited"
    : end.failure === "interrupted" ? "interrupted"
    // A plan's copies are thrown away, so there is nothing it has to collect.
    : end.failure || (!end.collected && record.mode !== "plan") ? "failed" : "completed";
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
  const run = await transact(share, (state) => state.publications.some((p) => p.run === id && p.state === "discarded")
    ? undefined : structuredClone(state.runs?.find((r) => r.id === id)));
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

type Reads = Map<string, ReadGroup[1]>;

/** Puts one run's reply and tool calls into the history, in the order they happen. */
function historyWriter(host: TurnsHost, actor: Actor, run: TeamRun, live: Live, reads: Reads): Writer {
  const append = readRecorder(actor.share, run.id);
  const queue: Entry[] = [];
  let writing: Promise<void> | undefined;
  let message: string | undefined;
  let broken = false;

  async function drain() {
    while (queue.length) {
      // Nothing a member without access has asked for is added to what others read.
      const batch = queue.splice(0);
      if (broken) continue;
      const groups: ReadGroup[] = [];
      for (const event of batch) {
        if (event.type !== "chat" || event.body.of !== "tool" || event.body.status !== "done") continue;
        const { call } = event.body;
        const files = reads.get(call);
        if (files) {
          groups.push([call, files]);
          reads.delete(call);
        }
      }
      const saveUsed = groups.length
        ? append(groups).then(index => update(actor.share, run.id, record => void (record.readIndex = index)))
        : Promise.resolve();
      await saveUsed.then(() => host.append(actor.share, run.request, batch, () => authorized(actor)))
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

const toolNames: Record<string, string> = {
  run_command: "Command", read_file: "Read", write_file: "Write", install_packages: "Command",
};
const installCommand = "npm ci";

/** A tool call as members may see it: a file is named only when it was shared from the start. */
function toolEntry(run: TeamRun, shared: ReadonlySet<string>, { step, tool, args, status, output }: ToolStep) {
  const name = toolNames[tool];
  if (!name) return undefined;
  const command = tool === "install_packages" ? installCommand
    : tool === "run_command" && Array.isArray(args?.argv) ? args.argv.map(String).join(" ") : "";
  const path = name !== "Command" && shared.has(args?.path) ? String(args.path) : "";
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
  const runtime: TurnRuntime = { openGuest, bindGuest, providers: { codex: runProvider }, ...host.runtime };
  const running = new Map<string, Live>();
  const stranded = new Map<string, Stranded>();
  const gates = new Map<string, Promise<unknown>>();
  const publications = new Set<Promise<void>>();
  /** Runs that are over and whose end is not yet saved and told. */
  const unsaved = new Map<string, { share: string; end: End }>();
  /** Shares whose history could not be told of a saved decision. */
  const behind = new Set<string>();
  const telling = new Map<string, Promise<unknown>>();
  /** How to forget what watches for the removal of those who wait for a limit. */
  const watches = new Map<string, () => void>();
  let retrying: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const publisher = createPublisher({ told: (share) => catchUp(share) });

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

  /** The last event the history holds, or none when it cannot be read. */
  const seen = (share: string) => host.read(share).then((events) => events.at(-1)?.seq ?? 0, () => 0);

  /** Writes what saved decisions still have to tell, in the order they were made. */
  function tell(share: string): Promise<void> {
    const next = (telling.get(share) ?? Promise.resolve()).then(async () => {
      for (;;) {
        const first = await transact(share, (state) => structuredClone(state.untold?.[0]));
        if (!first) break;
        const entry = first.entries[0]!;
        const written = (await host.read(share)).some((event) => event.seq > first.after &&
          event.request === first.request && event.type === entry.type && spelled(event.body) === spelled(entry.body));
        if (!written) await host.append(share, first.request, first.entries);
        await transact(share, (state) => void state.untold!.shift());
      }
      behind.delete(share);
    });
    telling.set(share, next.catch(() => {}));
    return next;
  }

  /** The same for a decision that already holds: what cannot be written now is tried again. */
  const catchUp = (share: string) => tell(share).catch((error: unknown) => {
    console.error("A shared project's history is behind:", error);
    behind.add(share);
    retryLater();
  });

  /** Gives up the waits for a limit that their authors can no longer come back to. */
  async function lapse(share: string) {
    const lost = (run: TeamRun, state: Readonly<TeamState>) => run.state === "limited" && (lapsed(state, run) || grantLapsed(state, run));
    if (await transact(share, (state) => !!state.runs?.some((run) => lost(run, state)))) {
      const after = await seen(share);
      await transact(share, (state) => {
        for (const run of state.runs!.filter((run) => lost(run, state))) {
          run.state = "cancelled";
          // An end that is not told yet is told as it now stands.
          if (run.reported) owe(state, run.request, after, givenUp(run));
        }
      });
    }
    await catchUp(share);
  }

  /** Keeps a wait for a limit within reach of its author's removal. */
  async function watchWait(actor: Actor) {
    const key = [actor.share, actor.member, actor.epoch].join(" ");
    if (watches.has(key)) return;
    try {
      // A daemon that is stopping leaves this to the next one.
      watches.set(key, track(actor, () => closed ? undefined : lapse(actor.share)));
    } catch {
      // The access went while the wait was being recorded.
      await lapse(actor.share).catch(note("A wait nobody can come back to is still recorded:"));
    }
  }

  /** A nudge to publish. The queue in the record is what is owed, so a lost one loses nothing. */
  function handOn(share: string, id: string): void {
    const published = (host.publish ? host.publish(share, id) : publisher.wake(share))
      .catch(note("A shared result could not be handed on:"));
    publications.add(published);
    void published.then(() => publications.delete(published));
  }

  /** Tells the history how a run ended, hands a clean one on, and records both as done. */
  async function report(share: string, run: TeamRun) {
    const events = await host.read(share);
    const after = events.at(-1)?.seq ?? 0;
    const waited = events.some((event) => event.type === "limit" && event.body.run === run.id);
    // A try that failed after writing the history does not write it twice.
    const told = run.state === "limited" ? waited : events.some((event) =>
      event.type === "state" && event.body.of === "run" && event.body.run === run.id && event.body.state === run.state);
    // A wait that was told and then given up before that was recorded is cleared with its end.
    if (!told) await host.append(share, run.request, [...(waited ? [limit(run, "cleared")] : []), ...closing(run)]);
    await update(share, run.id, (record, state) => {
      record.reported = true;
      delete record.permission;
      // Given up while its wait was being told: the history hears of that next.
      if (run.state === "limited" && record.state === "cancelled") owe(state, run.request, after, givenUp(run));
    });
    await catchUp(share);
    if (run.state === "limited") sayWaiting(share, run);
    if (run.state === "completed" && !run.held && run.mode !== "plan") handOn(share, run.id);
  }

  /**
   * A retry ends the wait of the run it asks again, and tells it with its own
   * opening. A daemon that died in between left the history waiting.
   */
  async function reconcileRetries(share: string) {
    const retried = await transact(share, (state) => structuredClone((state.runs ?? [])
      .filter((run) => run.retriedAs && run.state === "cancelled")));
    if (!retried.length) return;
    const events = await host.read(share);
    for (const run of retried) {
      const said = (state: "waiting" | "cleared") => events.some((event) =>
        event.type === "limit" && event.body.run === run.id && event.body.state === state);
      if (said("waiting") && !said("cleared")) await host.append(share, run.request, givenUp(run));
    }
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

  /** Tries what is not saved or told yet. Nothing is asked of a provider for any of it. */
  async function settle(share: string) {
    for (const [id, left] of unsaved) {
      if (left.share === share) await finish(share, id, left.end).catch(note("How a shared run ended is not saved yet:"));
    }
    await lapse(share).catch(note("A shared project could not be brought up to date:"));
  }

  const waiting = () => new Set([...[...unsaved.values()].map(({ share }) => share), ...behind]);

  function retryLater(delay = 1_000) {
    if (closed || retrying || !waiting().size) return;
    retrying = setTimeout(async () => {
      // Taking a turn at each share's gate is what tries it again.
      await Promise.all([...waiting()].map((share) => gated(share, async () => {}).catch(() => {})));
      retrying = undefined;
      retryLater(Math.min(delay * 2, 60_000));
    }, delay);
    retrying.unref();
  }

  /** A command was refused an address nobody approved: the owner alone is asked, and it stays refused. */
  function askOwner(actor: Actor, run: TeamRun, origin: string): (() => void) | undefined {
    const state = committed(actor.share);
    const owner = state?.members.find((member) => member.role === "owner");
    if (!state || !owner) return undefined;
    return host.ask(actor.share, owner.id, {
      version: 1, share: actor.share, request: run.request, type: "origin",
      body: { origin, run: run.id, member: actor.member, policy: state.fileGrants?.policy ?? 0 },
    } as TeamResponse);
  }

  /** How to withdraw what each waiting author is privately told. */
  const waits = new Map<string, () => void>();

  /**
   * Tells the author alone what their run waits for, on each connection until
   * the wait ends. The provider gives no time here, and nothing runs by itself.
   */
  function sayWaiting(share: string, run: TeamRun): void {
    waits.get(run.id)?.();
    waits.set(run.id, host.ask(share, run.member, {
      version: 1, share, request: run.request, type: "limit",
      body: { run: run.id, provider: run.provider, resumeAt: null },
    } as TeamResponse, () => {
      const state = committed(share);
      const now = state?.runs?.find((found) => found.id === run.id);
      return !closed && now?.state === "limited" && !lapsed(state!, now);
    }));
  }

  /** Asks the run's author about one call, and waits however long the answer takes. */
  async function permit(actor: Actor, run: TeamRun, live: Live, writer: Writer, tool: string, args: any) {
    const detail = tool === "install_packages"
      ? installCommand + ": install the lockfile's packages, then run their scripts without the registry"
      : tool === "run_command" ? JSON.stringify(args.argv) : `${JSON.stringify(args.path)}\n${args.content}`;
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
    const reads: Reads = new Map();
    const used = new Set<string>();
    const writer = historyWriter(host, actor, run, live, reads);
    const who = { share: actor.share, member: actor.member, provider: run.provider };
    const bound: (() => void)[] = [];
    let untrack = () => {};
    let guest: Guest | undefined;
    let taken: Snapshot | undefined;
    let staged = false;
    let asked = false;
    let finished = false;
    let failure: TeamErrorCode | "usage_limit" | undefined;
    const stopped = () => {
      const state = committed(actor.share);
      return live.abort.signal.aborted || !state || !permitsAI(state, actor) || grantLapsed(state, run);
    };

    try {
      // Losing access stops the run, and is answered only once its work is safe.
      untrack = track(actor, async () => {
        live.abort.abort();
        await live.done;
        // It may have ended waiting for a limit.
        if (!closed) await lapse(actor.share);
      });
      if (!stopped()) guest = await runtime.openGuest(run.id, "default");
      if (guest && !stopped()) {
        bound.push(await runtime.bindGuest(actor, guest, (origin) => askOwner(actor, run, origin)));
        const copies = (taken = await snapshot(actor, run.tree));
        await update(actor.share, run.id, (record) => void (record.snapshot = copies));
        await guest.stage(copies.root);
        staged = true;
      }
      if (guest && staged && !stopped()) {
        const shared = new Set(await listAllowed(actor, run.tree));
        const base = new Map((await readSnapshot(taken!)).record.entries.map(file => [file.path, fileVersion(file)]));
        writer.say(runState(run, "running"));
        await update(actor.share, run.id, (record) => void (record.state = "running"));
        const sharing: RunSharing = {
          model: run.model, reasoningEffort: run.reasoningEffort, authorized: () => !stopped(),
          read: (name, args) => callTeamTool(actor, name, args),
          progress: (step) => {
            const entry = toolEntry(run, shared, step);
            if (entry) {
              const { name, status, detail, call } = entry.body;
              if (status === "done") {
                const paths = name === "Command" ? step.reads ?? [] : detail ? [detail] : [];
                const files: ReadGroup[1] = [];
                for (const path of paths) {
                  if (!shared.has(path) || !base.has(path) || used.has(path)) continue;
                  used.add(path);
                  files.push([path, base.get(path)!]);
                }
                if (files.length) reads.set(call, files);
              }
              writer.say(entry);
            }
          },
          readOnly: run.mode === "plan",
          // Team tools run outside the provider CLI, so its own reviewer cannot approve them.
          ...(run.mode === "ask" || run.mode === "edits" || run.mode === "review"
            ? { permit: (tool: string, args: unknown) => permit(actor, run, live, writer, tool, args) }
            : {}),
        };
        if (await writer.written() && !stopped()) {
          const provide = runtime.providers[run.provider];
          if (!provide) throw new TeamError("unsupported");
          asked = true;
          for await (const text of provide(guest, who, prompt, live.abort.signal, sharing)) {
            if (stopped()) break;
            writer.reply(text);
          }
          finished = !stopped();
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

    // Nothing in a plan's scratch copy is ever taken out of its VM.
    const gathers = staged && run.mode !== "plan";
    const links = guest && gathers ? await gather(guest, taken!) : undefined;
    if (guest && gathers && !links) {
      // The work is only in the guest, so the guest stays.
      stranded.set(run.id, { share: actor.share, guest, snapshot: taken! });
    } else if (guest) {
      await guest.close().catch(note("A shared run's VM could not be closed:"));
      for (const forget of bound) forget();
    }

    let changes: Pick<SnapshotChanges, "held"> & { changed: boolean } | undefined;
    if (links) {
      const reviewer = authorized(actor) ? actor : await transact(actor.share, (state) => {
        const owner = state.members.find((m) => m.role === "owner")!;
        return { share: state.share, member: owner.id, role: owner.role, epoch: owner.epoch };
      });
      changes = await snapshotChanges(reviewer, taken!, join(dirname(taken!.root), "result"), links)
        .then(({ held, files }) => ({ held, changed: files.length > 0 }), (error: unknown) => {
          // A tree that cannot be read just now says nothing against the work, which
          // publication compares in full before it writes any of it.
          if (error instanceof TeamError && error.code === "unavailable") return { held: null, changed: true };
          console.error("A shared result could not be checked:", error);
          return undefined;
        });
    }
    // Copies that no guest was given, or that nothing is collected from, hold nothing to compare with.
    if (taken && !gathers) await releaseSnapshot(taken).catch(note("Unused copies could not be removed:"));

    const end: End = { failure, staged: gathers, collected: !!links, ...(changes ? { changes } : {}) };
    if (taken && gathers) await keepEnd(taken, end).catch(note("A shared run's end could not be kept:"));
    // If it cannot be saved now it is tried again; the provider is never asked twice for it.
    await finish(actor.share, run.id, end).catch((error: unknown) => {
      console.error("How a shared run ended could not be saved:", error);
      unsaved.set(run.id, { share: actor.share, end });
      retryLater();
    });
    // Watched before the run lets go, so that no removal falls between the two.
    if (failure === "usage_limit") await watchWait(actor);
    untrack();
  }

  function launch(actor: Actor, run: TeamRun, prompt: string) {
    const live: Live = { actor, abort: new AbortController(), done: Promise.resolve() };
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
    const context = run.title ? null
      : await chatContext(actor, run.tree, run.chat, events, request.action === "send");
    if (request.action === "send") {
      // Only a client that was told of unreadable records can name them.
      if (context?.unreadable && request.body.checked === undefined) throw new TeamError("failed");
      if (request.body.checked !== undefined && request.body.checked !== (context?.version ?? null)) {
        throw new TeamError("stale");
      }
    }
    const hold = run.attachments?.length ? await host.hold(run.chat, run.attachments) : undefined;
    try {
      await transact(actor.share, (state) => {
        if (!permitsAI(state, actor) || grantLapsed(state, run)) throw new TeamError("not_allowed");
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
    const reminder = (context?.unreadable
      ? "\n\nThe record of which files this chat read could not be read. Do not assume any file is unchanged: " +
        "read every project file you depend on again before working." : "") +
      (context?.paths.length ? "\n\nRe-read these changed files before working: " + JSON.stringify(context.paths) : "");
    launch(actor, run, compose(events, run, files) + reminder);
    return run.id;
  }

  async function checkChoice(actor: Actor, choice: Pick<TeamRun, "provider" | "model" | "reasoningEffort" | "mode">) {
    const { provider, model, reasoningEffort, mode } = choice;
    if (!canRunAI(actor)) throw new TeamError("not_allowed");
    if (!runtime.providers[provider]) throw new TeamError("unsupported");
    if (runtime.catalogs) validateChoice(await runtime.catalogs(actor.share), provider, model, reasoningEffort, mode);
    else if (model !== undefined || reasoningEffort !== undefined) throw new TeamError("unsupported");
  }

  async function send(actor: Actor, request: Request<"send">): Promise<string> {
    const aiEpoch = currentGrant(actor);
    const prior = await previous(actor, request);
    if (prior) return prior;
    const { tree, chat: named, provider, text, mode, model, reasoningEffort, attachments = [] } = request.body;
    await checkChoice(actor, { provider, model, reasoningEffort, mode: mode ?? "ask" });
    await tell(actor.share);
    const events = await allHistory(actor);
    requireTree(events, tree);
    if (named) openChat(events, tree, named);
    // A new chat has no uploads of its own yet.
    else if (attachments.length) throw new TeamError("not_found");
    const chat = named ?? `chat-${randomUUID()}`;
    const files = await attached(chat, attachments);
    return start(actor, request, {
      id: `run-${randomUUID()}`, aiEpoch, request: request.request, member: actor.member, epoch: actor.epoch,
      // Nobody's own settings are taken over: without a choice the author is asked.
      tree, chat, provider, model, reasoningEffort, prompt: text, mode: mode ?? "ask", state: "queued",
      ...(attachments.length ? { attachments } : {}),
      ...(named ? {} : { title: titleOf(text) }),
    }, files, events);
  }

  async function retry(actor: Actor, request: Request<"retry">): Promise<string> {
    const aiEpoch = currentGrant(actor);
    const prior = await previous(actor, request);
    if (prior) return prior;
    const old = await transact(actor.share, (state) => structuredClone(found(state, request.body.run)));
    if (!canStop(actor, old.member)) throw new TeamError("not_allowed");
    await checkChoice(actor, old);
    if (old.retriedAs || unfinished(old) || old.state === "completed") throw new TeamError("stale");
    // What it says about ending comes before what is said about asking again.
    await running.get(old.id)?.done;
    await tell(actor.share);
    const events = await allHistory(actor);
    openChat(events, old.tree, old.chat);
    const files = await attached(old.chat, old.attachments ?? []);
    const { tree, chat, provider, prompt, mode, attachments } = old;
    return start(actor, request, {
      id: `run-${randomUUID()}`, aiEpoch, request: request.request, member: actor.member, epoch: actor.epoch,
      tree, chat, provider, model: old.model, reasoningEffort: old.reasoningEffort, prompt, mode, state: "queued", retryOf: old.id,
      ...(attachments ? { attachments } : {}),
    }, files, events, old);
  }

  async function cancel(actor: Actor, request: Request<"cancel">): Promise<string> {
    const after = await seen(actor.share);
    const { run, left } = await transact(actor.share, (state) => {
      permitted(state, actor);
      const prior = answered(state, actor, request);
      if (prior) return { run: structuredClone(found(state, prior)), left: "over" as const };
      const target = found(state, request.body.run);
      if (!canStop(actor, target.member)) throw new TeamError("not_allowed");
      answer(state, actor, request, target.id);
      const left = halt(target, "cancel");
      if (left === "ended" && target.reported) owe(state, target.request, after, givenUp(target));
      return { run: structuredClone(target), left };
    });
    const live = running.get(run.id);
    if (left === "stopping") live?.abort.abort();
    if (left === "ended") {
      await live?.done;
      await catchUp(actor.share);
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
    const after = await seen(actor.share);
    await transact(actor.share, (state) => {
      permitted(state, actor);
      const target = found(state, id);
      if (!canStop(actor, target.member)) throw new TeamError("not_allowed");
      const live = running.get(id);
      if (target.stop || target.permission !== permission || live?.waiting?.permission !== permission) {
        throw new TeamError("stale");
      }
      delete target.permission;
      answer(state, actor, request, id);
      owe(state, target.request, after, [permissionState(id, permission, "resolved")]);
    });
    // The run may have ended meanwhile; the question is answered in the history all the same.
    const live = running.get(id);
    const waiting = live?.waiting?.permission === permission ? live.waiting : undefined;
    if (waiting) live!.waiting = undefined;
    waiting?.withdraw();
    // The decision is saved, so it holds whether or not the history can be told now.
    await catchUp(actor.share);
    waiting?.answer(decision === "allow_once");
    return id;
  }

  /** Its requester's or the owner's word on a held change. */
  async function resolve(actor: Actor, request: Request<"resolve">): Promise<string> {
    const { tree, change, revision, resolution } = request.body;
    await transact(actor.share, (state) => {
      permitted(state, actor);
      if (found(state, change).tree !== tree) throw new TeamError("not_found");
    });
    await tell(actor.share);
    await resolveHeld(actor, change, resolution, { request: request.request, revision });
    await catchUp(actor.share);
    if (await transact(actor.share, (state) => publicationQueue(state).includes(change))) handOn(actor.share, change);
    return change;
  }

  return {
    interruptMemberAI(share: string, member: string) {
      for (const live of running.values()) {
        if (live.actor.share === share && live.actor.member === member) live.abort.abort();
      }
    },

    async stopMemberAI(share: string, member: string) {
      const lives = await gated(share, async () => {
        const after = await seen(share);
        const ids = await transact(share, state => {
          const stopped: string[] = [];
          for (const run of state.runs ?? []) {
            if (run.member !== member || !grantLapsed(state, run)) continue;
            const result = halt(run, "cancel");
            if (result === "stopping") stopped.push(run.id);
            if (result === "ended" && run.reported) owe(state, run.request, after, givenUp(run));
          }
          return stopped;
        });
        return ids.flatMap(id => {
          const live = running.get(id);
          live?.abort.abort();
          return live ? [live] : [];
        });
      });
      await Promise.all(lives.map(live => live.done));
      await catchUp(share);
    },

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
      if (request.action === "resolve") return gated(actor.share, () => resolve(actor, request));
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
        // A repeat is told what it was told before, whatever has been decided since.
        const prior = await transact(share, (state) => {
          permitted(state, actor);
          return answered<ArchiveAnswer>(state, actor, parsed.data);
        });
        if (prior) return prior;
        await tell(share);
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
            if (!runs.length) return undefined;
            const list = { confirmation: nameOf(runs), runs: runs.map(({ id, member }) => ({ run: id, member })) };
            answer(state, actor, parsed.data, list);
            return list;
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
        const after = await seen(share);
        const done = { archived: true as const };
        const stops = await transact(share, (state) => {
          permitted(state, actor);
          // The owner's own turn is stopped by putting the chat away, not here.
          const stopped = pending(state).flatMap((run) => {
            if (!("state" in run)) return [];
            const left = halt(run, "archive");
            if (left === "ended" && run.reported) owe(state, run.request, after, givenUp(run));
            return [{ left, run: structuredClone(run) }];
          });
          if (!current.archived) {
            owe(state, parsed.data.request, after, [{ type: "chat", body: { ...current, archived: true } }]);
          }
          answer(state, actor, parsed.data, done);
          return stopped;
        });
        for (const { run, left } of stops) {
          if (left === "stopping") running.get(run.id)?.abort.abort();
          if (left === "ended") await running.get(run.id)?.done;
        }
        await catchUp(share);
        return done;
      });
    },

    restore(actor: Actor, message: Request<"restore">): Promise<void> {
      const parsed = TeamRequestSchema.safeParse(message);
      if (!parsed.success || parsed.data.action !== "restore") return Promise.reject(new TeamError("invalid"));
      const { share, body: { tree, chat } } = parsed.data;
      if (share !== actor.share) return Promise.reject(new TeamError("not_allowed"));
      return gated(actor.share, async () => {
        const prior = await transact(share, (state) => {
          permitted(state, actor);
          return answered<true>(state, actor, parsed.data);
        });
        if (prior) return;
        await tell(share);
        const current = latestChat(await allHistory(actor), tree, chat);
        if (current.archived && host.knows(chat)) await host.setArchived(chat, false);
        const after = await seen(share);
        await transact(share, (state) => {
          permitted(state, actor);
          if (current.archived) {
            owe(state, parsed.data.request, after, [{ type: "chat", body: { ...current, archived: false } }]);
          }
          answer(state, actor, parsed.data, true);
        });
        await catchUp(share);
      });
    },

    /**
     * For whatever publishes: a queued run compared now, or nothing when it was
     * held instead, which members are told before this answers.
     */
    prepare(share: string, run: string) {
      return gated(share, async () => {
        const plan = await preparePublication(share, run);
        await catchUp(share);
        return plan;
      });
    },

    /**
     * For a daemon that has just started: runs the last one did not see end are
     * recorded as interrupted and told so. None of them is started again.
     */
    async recover(share: string): Promise<void> {
      // Before anything can read a tree that the last daemon was writing.
      await publisher.recover(share);
      // In turn with requests: one that is being started has not been left behind.
      await gated(share, async () => {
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
            const work = run.mode !== "plan" && !!run.snapshot;
            Object.assign(run, {
              state: "interrupted", failure: "interrupted", collected: false, changed: work,
              held: !work ? null : active ? "interrupted" : "requester_removed",
            });
          }
          return run.reported ? [] : [structuredClone(run)];
        }));
        // The last daemon may have collected a run's work and died before saying
        // so, also of a run whose end it had already told.
        const unmarked = await transact(share, (state) => structuredClone((state.runs ?? []).filter((run) =>
          !run.collected && !running.has(run.id) &&
          !state.publications.some((entry) => entry.run === run.id && entry.state === "discarded"))));
        for (const run of unmarked) {
          if (await kept(run)) await update(share, run.id, (record) => void (record.collected = true));
        }
        await reconcileRetries(share);
        for (const run of left) {
          const told = (await host.read(share)).some((event) =>
            event.type === "state" && event.body.of === "run" && event.body.run === run.id);
          if (!told) await host.append(share, run.request, opening(run, []));
          await report(share, run);
        }
        const limits = await transact(share, (state) => (state.runs ?? []).flatMap((run) => {
          const role = state.members.find((m) => m.id === run.member)?.role;
          return run.state === "limited" && role ? [{ share, member: run.member, role, epoch: run.epoch }] : [];
        }));
        for (const actor of limits) await watchWait(actor);
        for (const run of await transact(share, (state) => structuredClone(
          (state.runs ?? []).filter((run) => run.state === "limited")))) sayWaiting(share, run);
        await releaseDiscarded(share, true);
        await catchUp(share);
      });
      // A completion whose nudge was lost is still in the record.
      for (const id of await transact(share, publicationQueue)) handOn(share, id);
    },

    /** For a daemon that is stopping: runs are stopped and their work kept before this answers. */
    async close(): Promise<void> {
      closed = true;
      // What is not being written yet waits in the record for the next daemon.
      const published = publisher.close();
      await Promise.all(gates.values());
      for (const forget of watches.values()) forget();
      watches.clear();
      const lives = [...running.values()];
      for (const live of lives) live.abort.abort();
      await Promise.all(lives.map((live) => live.done));
      clearTimeout(retrying);
      // A retry that had already fired is waited for, then each end gets a last try.
      await Promise.all(gates.values());
      for (const share of waiting()) await settle(share);
      await Promise.all([published, ...publications]);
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
export const prepare = (share: string, run: string) =>
  current().then((installed) => installed.prepare(share, run));


export async function stopMemberAI(share: string, member: string) {
  await turns?.stopMemberAI(share, member);
}

export function interruptMemberAI(share: string, member: string) {
  turns?.interruptMemberAI(share, member);
}

function currentGrant(actor: Actor) {
  if (!canRunAI(actor)) throw new TeamError("not_allowed");
  return committed(actor.share)?.members.find(m => m.id === actor.member)?.aiEpoch ?? 0;
}
