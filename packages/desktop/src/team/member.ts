/**
 * A member's computer's side of the shares it has joined. It keeps each one's
 * return link, sealed, connects and reconnects, hands on history in the host's
 * order without gaps or repeats, and writes downloads where the user chose.
 * Nothing of a share is kept here but that link and those downloads.
 *
 * Leaving closes a share here at once. The wish is kept with the link until the
 * host says the membership is over, and nothing short of that says it is.
 */
import { createHash, randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { TeamError } from "@gomsoon/daemon/dist/team/journal.js";
import { teamPipe, type TeamPipe } from "@gomsoon/daemon/dist/team/wire.js";
import {
  TeamEventSchema, TeamRequestSchema, TeamResponseSchema, TeamTypingSchema, type TeamEvent, type TeamResponse,
  type TeamTyping,
} from "@gomsoon/protocol";
import { parseTeamLink, type Vault } from "./invite.js";
import type { Departed, JoinEvents } from "./peer.js";
import type { TeamChannel } from "./transport.js";

const EVENT_PAGE = 500;
/** Events that came ahead of their turn. Any beyond this are asked for again. */
const MAX_AHEAD = 5_000;
const RETRY_MS = 2_000;
const MAX_RETRY_MS = 5 * 60_000;
/** How often a host that is there may say nothing before this computer stops asking by itself. */
const TRIES = 5;

export type MemberState =
  "connecting" | "waiting" | "connected" | "disconnected" | "stopped" | "leaving" | "left" | "refused";

export type MemberUpdate =
  /** `share` is null while joining, before the host has said which it is. `code` is what the owner compares. */
  | { type: "status"; share: string | null; state: MemberState; code?: string; reason?: string }
  /** An event of the shared history, who is typing, or an answer for this computer alone. */
  | { type: "message"; share: string; message: TeamEvent | TeamTyping | TeamResponse };

export interface MemberOptions {
  /** Where the return links are kept, sealed by `vault`. */
  file: string;
  vault: Vault;
  /** Joins by the invitation the app holds under this name. */
  join(invitation: string, signal: AbortSignal, events: JoinEvents): Promise<TeamChannel>;
  /** Comes back with a saved return link. */
  resume(link: string, signal: AbortSignal, events: JoinEvents): Promise<TeamChannel>;
  /** Tells the host of a saved return link that this computer has left. */
  depart(link: string, signal: AbortSignal): Promise<Departed>;
  tell(update: MemberUpdate): void;
  retryMs?: number;
  tries?: number;
}

interface Asked {
  /** The app asked this for itself; the page is not told the answer. */
  quiet: boolean;
  /** Takes one answer. True when no more are expected. */
  answer(response: TeamResponse): boolean;
  fail(error: Error): void;
}

/** Where the parts of one file go: a file being written, or memory. */
interface Into {
  write(bytes: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesWritten: number }>;
}

interface Incoming {
  handle: Into;
  size: number;
  got: number;
  broken: boolean;
}

interface Joined {
  /** Admitted despite a failed write, after checking the list and leave mark. */
  temporary?: boolean;
  share: string;
  link: string;
  wanted: boolean;
  /** Left here, and the host has not said so yet. */
  leaving: boolean;
  /** Given up on until the user asks again. */
  stopped: boolean;
  /** Silent answers since the last connection. */
  silent: number;
  pipe?: TeamPipe;
  /** Which connection attempt is the current one; what an earlier one says no longer counts. */
  attempt?: object;
  opening?: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  delay: number;
  /** The last event handed on. */
  seq: number;
  ahead: Map<number, TeamEvent>;
  /** The catch-up under way, if one is. */
  catching?: Promise<void>;
  asked: Map<string, Asked>;
  incoming: Map<string, Incoming>;
}

/** A file of a tree, of a message or of a held change. */
export type FileAction = "download" | "attachment" | "heldFile";

/**
 * Writes a file whole or not at all: beside its place first, and put there only
 * once `fill` has finished.
 */
export async function writeWhole(destination: string, fill: (handle: FileHandle) => Promise<void>): Promise<void> {
  const temporary = `${destination}.${randomUUID()}.part`;
  const handle = await open(temporary, "wx");
  try {
    await fill(handle);
    await handle.sync();
    await handle.close();
    await rename(temporary, destination);
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(temporary, { force: true });
    throw error;
  }
}

interface Saved {
  share: string;
  link: string;
  leaving?: true;
  stopped?: true;
}

const unavailable = () => new TeamError("unavailable");
const reasonOf = (error: unknown) => (error as { reason?: string }).reason ?? "failed";

export function teamMember(options: MemberOptions) {
  const { file, vault, tell } = options;
  const firstDelay = options.retryMs ?? RETRY_MS;
  const shares = new Map<string, Joined>();
  /** Joins under way, to give up on when the app closes. */
  const passing = new Set<AbortController>();
  let writing = Promise.resolve();
  let closed = false;

  const status = (share: string | null, state: MemberState, more: { code?: string; reason?: string } = {}) =>
    tell({ type: "status", share, state, ...more });

  /**
   * Says by being there that a membership was left, for when the sealed list
   * cannot be written. It holds nothing and needs no key store. It is named after
   * the return link, so that it speaks of that one membership and of no later one.
   */
  const leftMark = (link: string) => `${file}.left-${createHash("sha256").update(link).digest("hex")}`;
  /** Whether a membership bears that mark. Throws when this cannot be told. */
  const marked = (link: string) => lstat(leftMark(link)).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  /** Takes the mark away, and says whether it is surely gone. */
  function unmark(link: string): boolean {
    try {
      rmSync(leftMark(link), { force: true });
      return true;
    } catch {
      return false;
    }
  }

  async function saved(): Promise<Saved[]> {
    let bytes: Buffer;
    try {
      bytes = await readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw unavailable();
    }
    // One that cannot be read is an error, so that it is never written over.
    if (!vault.isEncryptionAvailable()) throw unavailable();
    const list = JSON.parse(vault.decryptString(bytes)) as Saved[];
    return list.filter(({ share, link }) => {
      const read = parseTeamLink(link);
      return read && "label" in read && read.share === share;
    });
  }

  function keep(change: (list: Saved[]) => Saved[]): Promise<void> {
    const next = writing.catch(() => {}).then(async () => {
      const list = change(await saved());
      if (!vault.isEncryptionAvailable()) throw unavailable();
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${randomUUID()}`;
      const handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(vault.encryptString(JSON.stringify(list)));
        await handle.sync();
        await handle.close();
        await rename(temporary, file);
      } catch (error) {
        await handle.close().catch(() => {});
        await rm(temporary, { force: true });
        throw error;
      }
    });
    writing = next;
    return next;
  }

  async function unsave(share: string): Promise<void> {
    let links: string[] = [];
    await keep((list) => {
      links = list.filter((entry) => entry.share === share).map((entry) => entry.link);
      return list.filter((entry) => entry.share !== share);
    });
    // One that stays behind is of that membership alone, and a join of it removes it first.
    links.forEach(unmark);
  }

  /** Writes down where one share stands. A leave given up on gets a fresh round at the next start. */
  const record = ({ share, link, leaving, stopped }: Joined) => keep((list) => [
    ...list.filter((entry) => entry.share !== share),
    { share, link, ...(leaving ? { leaving: true as const } : stopped ? { stopped: true as const } : {}) },
  ]);

  const joined = ({ share, link, leaving, stopped }: Saved): Joined => ({
    share, link, wanted: !stopped, leaving: !!leaving, stopped: !!stopped, silent: 0, delay: firstDelay, seq: 0,
    ahead: new Map(), asked: new Map(), incoming: new Map(),
  });

  /** Drops the current connection; whatever waited on it fails. */
  function detach(at: Joined) {
    at.attempt = undefined;
    const { pipe } = at;
    at.pipe = undefined;
    pipe?.close();
    for (const asked of at.asked.values()) asked.fail(unavailable());
    at.asked.clear();
    at.incoming.clear();
  }

  function later(at: Joined) {
    clearTimeout(at.timer);
    if (closed || !at.wanted) return;
    at.timer = setTimeout(() => void reach(at), at.delay);
    at.delay = Math.min(at.delay * 2, MAX_RETRY_MS);
  }

  function lost(at: Joined) {
    detach(at);
    status(at.share, "disconnected");
    later(at);
  }

  function stop(at: Joined) {
    at.wanted = false;
    clearTimeout(at.timer);
    at.opening?.abort();
    at.opening = undefined;
    detach(at);
  }

  function handOn(at: Joined, event: TeamEvent) {
    if (event.seq <= at.seq) return;
    // The next in turn is always taken, so that what waits can move on. One further
    // ahead than there is room for is dropped here and asked for again.
    if (event.seq === at.seq + 1 || at.ahead.size < MAX_AHEAD) at.ahead.set(event.seq, event);
    for (let next; (next = at.ahead.get(at.seq + 1));) {
      at.ahead.delete(++at.seq);
      tell({ type: "message", share: at.share, message: next });
    }
    if (at.ahead.size && !at.catching) void catchUp(at);
  }

  function hear(at: Joined, value: unknown) {
    const message = value as { share?: unknown; type?: unknown; seq?: unknown };
    if (message.share !== at.share) return;
    if (message.seq !== undefined) {
      const event = TeamEventSchema.safeParse(value);
      if (event.success) handOn(at, event.data);
      return;
    }
    const typing = TeamTypingSchema.safeParse(value);
    if (typing.success) return tell({ type: "message", share: at.share, message: typing.data });
    const answer = TeamResponseSchema.safeParse(value);
    if (!answer.success) return;
    const asked = at.asked.get(answer.data.request);
    if (asked?.answer(answer.data)) at.asked.delete(answer.data.request);
    if (!asked?.quiet) tell({ type: "message", share: at.share, message: answer.data });
  }

  async function take(at: Joined, transfer: string, bytes: Uint8Array) {
    const file = at.incoming.get(transfer);
    if (!file || file.broken) return;
    if (file.got + bytes.byteLength > file.size) return void (file.broken = true);
    try {
      for (let done = 0; done < bytes.byteLength;) {
        done += (await file.handle.write(bytes, done, bytes.byteLength - done, file.got + done)).bytesWritten;
      }
      file.got += bytes.byteLength;
    } catch {
      file.broken = true;
    }
  }

  function attach(at: Joined, channel: TeamChannel) {
    at.delay = firstDelay;
    at.silent = 0;
    at.ahead.clear();
    at.catching = undefined;
    at.pipe = teamPipe(channel, {
      message: (value) => hear(at, value),
      // Acknowledged once written, so the host sends no faster than the disk takes it.
      chunk: (transfer, bytes) => take(at, transfer, bytes),
    });
    status(at.share, "connected");
    void catchUp(at);
  }

  /** Another silent answer. True when that makes enough of them to stop asking. */
  const silentEnough = (at: Joined) => ++at.silent >= (options.tries ?? TRIES);

  function giveUp(at: Joined) {
    at.wanted = false;
    at.stopped = true;
  }

  /** Tells the host of a leave. Only the host's own word ends the matter. */
  async function sayLeft(at: Joined): Promise<void> {
    const opening = (at.opening = new AbortController());
    status(at.share, "leaving");
    try {
      const { cleared } = await options.depart(at.link, opening.signal);
      // Unless it was forgotten, or joined anew, meanwhile.
      if (shares.get(at.share) !== at) return;
      at.wanted = false;
      shares.delete(at.share);
      await unsave(at.share).catch(() => {});
      status(at.share, "left", cleared ? {} : { reason: "cleanup_pending" });
    } catch (error) {
      if (at.opening !== opening) return;
      at.opening = undefined;
      const reason = reasonOf(error);
      // Silence is all a host has for someone who is no member, so it proves nothing either way.
      if ((reason === "unanswered" || reason === "refused") && silentEnough(at)) {
        giveUp(at);
        status(at.share, "leaving", { reason: "unconfirmed" });
      } else {
        status(at.share, "leaving", { reason });
        later(at);
      }
    } finally {
      if (at.opening === opening) at.opening = undefined;
    }
  }

  async function reach(at: Joined): Promise<void> {
    // One that a join has replaced, or that was forgotten, has nothing left to say.
    if (closed || at.pipe || at.opening || shares.get(at.share) !== at) return;
    clearTimeout(at.timer);
    const opening = (at.opening = new AbortController());
    // Looked at before the host is told anything. Not knowing is no wish to leave,
    // and no ground to connect on either.
    const left = at.leaving || await marked(at.link).catch(() => undefined);
    // Given up on meanwhile.
    if (at.opening !== opening) return;
    if (left !== false) {
      at.opening = undefined;
      if (left) {
        at.leaving = true;
        return sayLeft(at);
      }
      status(at.share, "disconnected", { reason: "unavailable" });
      return later(at);
    }
    const attempt = (at.attempt = {});
    let gone = false;
    status(at.share, "connecting");
    try {
      const channel = await options.resume(at.link, opening.signal, {
        onClose: () => {
          gone = true;
          if (at.attempt === attempt && at.pipe) lost(at);
        },
      });
      if (at.attempt !== attempt || !at.wanted) return channel.close();
      if (gone) return lost(at);
      attach(at, channel);
    } catch (error) {
      if (at.attempt !== attempt) return;
      const reason = reasonOf(error);
      status(at.share, reason === "refused" ? "refused" : "disconnected", { reason });
      // The host answers, and says this membership is over: the link is of no more use.
      if (reason === "refused") {
        at.temporary = false;
        at.wanted = false;
        await unsave(at.share).catch(() => {});
      } else if (reason === "unanswered" && silentEnough(at)) {
        // The host is there and says nothing, as it does to anyone who is no longer a member.
        giveUp(at);
        await record(at).catch(() => {});
        status(at.share, "stopped", { reason });
      } else later(at);
    } finally {
      if (at.opening === opening) at.opening = undefined;
    }
  }

  function message(at: Joined, request: string, action: string, body: object) {
    const parsed = TeamRequestSchema.safeParse({ version: 1, share: at.share, request, action, body });
    if (!parsed.success || at.asked.has(request)) throw new TeamError("invalid");
    return parsed.data;
  }

  /** One request and its first answer. Typing has none. */
  function ask(
    at: Joined | undefined, action: string, body: object, request: string = randomUUID(), quiet = false,
  ): Promise<TeamResponse | undefined> {
    return new Promise((resolve, reject) => {
      if (!at?.pipe) return reject(unavailable());
      const sent = message(at, request, action, body);
      const expectsNone = sent.action === "typing";
      if (!expectsNone) {
        at.asked.set(request, {
          quiet,
          fail: reject,
          answer: (answer) => {
            // These speak of a run, under its request's ID, and answer nothing.
            if (answer.type === "limit" || answer.type === "permission") return false;
            if (answer.type === "error") reject(new TeamError(answer.body.code));
            else resolve(answer);
            return true;
          },
        });
      }
      at.pipe.send(sent).then(() => expectsNone && resolve(undefined), () => reject(unavailable()));
    });
  }

  /** Asks for what was missed, a page at a time. */
  async function pages(at: Joined) {
    try {
      let before: number;
      do {
        before = at.seq;
        await ask(at, "history", { of: "events", after: at.seq, limit: EVENT_PAGE }, randomUUID(), true);
      } while (at.seq > before && (at.seq - before >= EVENT_PAGE || at.ahead.size));
    } catch {
      // The connection went; the next one catches up.
    }
  }

  /** One catch-up at a time: whoever asks during one waits for that one. */
  function catchUp(at: Joined): Promise<void> {
    if (at.catching) return at.catching;
    const run: Promise<void> = pages(at).finally(() => {
      if (at.catching === run) at.catching = undefined;
    });
    return (at.catching = run);
  }

  async function find(share: string): Promise<Joined> {
    const known = shares.get(share);
    if (known) return known;
    const entry = (await saved()).find((found) => found.share === share);
    if (!entry) throw new TeamError("not_found");
    const at = shares.get(share) ?? joined(entry);
    shares.set(share, at);
    return at;
  }

  /** Tries now, as the user asked. For a share that was left, that is to say so again. */
  async function connect(share: string): Promise<void> {
    const at = await find(share);
    const given = at.stopped && !at.leaving;
    Object.assign(at, { wanted: true, stopped: false, silent: 0, delay: firstDelay });
    if (given) await record(at).catch(() => {});
    await reach(at);
  }

  async function forget(share: string): Promise<void> {
    const at = shares.get(share);
    if (at) stop(at);
    shares.delete(share);
    await unsave(share);
  }

  /**
   * Asks for one file and hands its parts to what `into` gives for its size.
   * When it gives nothing this is done at once, and the parts that still come
   * are taken and dropped.
   */
  async function receive(
    share: string, action: FileAction, body: object, into: (size: number) => Into | undefined,
  ): Promise<void> {
    const at = shares.get(share);
    if (!at?.pipe) throw unavailable();
    const request = randomUUID();
    const sent = message(at, request, action, body);
    let transfer: string | undefined;
    let dropped = false;
    try {
      await new Promise<void>((resolve, reject) => {
        if (!at.pipe) return reject(unavailable());
        at.asked.set(request, {
          quiet: true,
          fail: reject,
          answer: (answer) => {
            if ((answer.type === "download" || answer.type === "attachment" || answer.type === "heldFile") && !transfer) {
              transfer = answer.body.transfer;
              const handle = into(answer.body.size);
              if (handle) at.incoming.set(transfer, { handle, size: answer.body.size, got: 0, broken: false });
              else {
                dropped = true;
                resolve();
              }
              return false;
            }
            const file = transfer ? at.incoming.get(transfer) : undefined;
            if (answer.type === "error") reject(new TeamError(answer.body.code));
            else if (answer.type !== "transfer") reject(new TeamError("failed"));
            else if (answer.body.state === "failed") reject(new TeamError(answer.body.code));
            else if (dropped || (file && !file.broken && file.got === file.size)) resolve();
            else reject(new TeamError("failed"));
            return true;
          },
        });
        at.pipe.send(sent).catch(() => reject(unavailable()));
      });
    } finally {
      if (transfer) at.incoming.delete(transfer);
    }
  }

  return {
    async join(invitation: string, name: string): Promise<string> {
      if (closed) throw unavailable();
      const opening = new AbortController();
      passing.add(opening);
      const attempt = {};
      let link = "";
      let at: Joined | undefined;
      let gone = false;
      status(null, "connecting");
      try {
        const channel = await options.join(invitation, opening.signal, {
          name,
          onCode: (code) => status(null, "waiting", { code }),
          onJoined: (returning) => { link = returning; },
          onClose: () => {
            gone = true;
            if (at?.attempt === attempt && at.pipe) lost(at);
          },
        });
        const share = parseTeamLink(link)?.share;
        if (!share || closed) {
          channel.close();
          throw unavailable();
        }
        const earlier = shares.get(share);
        if (earlier) stop(earlier);
        at = joined({ share, link });
        at.attempt = attempt;
        shares.set(share, at);
        /** Not taken up: what was written down about this membership stays as it was. */
        const held = (cause?: unknown) => {
          channel.close();
          if (shares.get(share) === at) shares.delete(share);
          status(share, "refused", { reason: "unsaved" });
          return new TeamError("unavailable", { cause });
        };
        // Joined either way; without a key store it lasts only as long as the app.
        // Except where a leave of this membership is written down, or may be: a
        // later start would carry it out.
        /** Whether the saved list asks to leave it. Unknown until the list is read. */
        let asked: boolean | undefined;
        let unsaved = false;
        await keep((list) => {
          asked = list.some((entry) => entry.link === link && entry.leaving);
          return [...list.filter((entry) => entry.share !== share), { share, link }];
        }).catch(async (error: unknown) => {
          if (asked !== false || await marked(link).catch(() => true)) throw held(error);
          unsaved = true;
        });
        // The mark goes only now that the list says joined, and stays for a leave asked for since.
        if (!at.leaving && !unmark(link)) throw held();
        if (unsaved && at.attempt === attempt) {
          at.temporary = true;
          status(share, "connecting", { reason: "unsaved" });
        }
        // Left, disconnected, joined again or closed while the link was being saved.
        if (at.attempt !== attempt) channel.close();
        else if (gone) lost(at);
        else attach(at, channel);
        return share;
      } catch (error) {
        if (!at) status(null, "refused", { reason: reasonOf(error) });
        throw error;
      } finally {
        passing.delete(opening);
      }
    },

    connect,

    /** Takes up every saved share again, as when the app starts. */
    async resumeAll(): Promise<void> {
      await Promise.allSettled((await saved()).map(async ({ share }) => {
        const at = await find(share);
        // Given up on before: whether to try again is the user's to say.
        if (at.stopped) return status(share, "stopped", { reason: "unanswered" });
        await reach(at);
      }));
    },

    /** Stops reaching for a share until asked again. Its return link is kept. */
    disconnect(share: string): void {
      const at = shares.get(share);
      if (!at) return;
      stop(at);
      status(share, "stopped");
    },

    /** A vault failure must not take away leave or owner controls. Never include a join still being checked. */
    liveShares() {
      return [...shares.values()].flatMap(at => !closed && (at.pipe || at.leaving || at.temporary) ? [{
        share: at.share, connected: !!at.pipe && !at.leaving,
        ...(at.temporary ? { unsaved: true } : {}),
        ...(at.leaving ? { leaving: true } : {}),
        ...(at.stopped ? { stopped: true } : {}),
      }] : []);
    },

    async shares(): Promise<{ share: string; connected: boolean; leaving?: true; stopped?: true; unsaved?: true }[]> {
      // Keep the saved list authoritative for reconnects. Only the window sees this overlay.
      const entries = new Map<string, Saved & { unsaved?: true }>((await saved()).map(entry => [entry.share, entry]));
      for (const at of shares.values()) {
        if (!closed && at.temporary && entries.get(at.share)?.link !== at.link) {
          entries.set(at.share, { share: at.share, link: at.link, unsaved: true });
        }
      }
      return Promise.all([...entries.values()].map(async entry => {
        const { share, link, leaving, stopped } = entry;
        const current = shares.get(share);
        const at = current?.link === link ? current : undefined;
        const left = at?.leaving || leaving || await marked(link).catch(() => false);
        return {
          share, connected: !!at?.pipe && !left,
          ...("unsaved" in entry ? { unsaved: true as const } : {}),
          ...(left ? { leaving: true as const } : {}),
          ...((at ? at.stopped : stopped) ? { stopped: true as const } : {}),
        };
      }));
    },

    /** A repeat of a request under the same `request` ID is carried out once. */
    request: (share: string, action: string, body: object, request?: string) =>
      ask(shares.get(share), action, body, request),

    /** Asks for a file of a tree, message or held change and puts it at `destination`, whole or not at all. */
    async save(share: string, action: FileAction, body: object, destination: string): Promise<void> {
      if (!shares.get(share)?.pipe) throw unavailable();
      await writeWhole(destination, (handle) => receive(share, action, body, () => handle));
    },

    /**
     * The same file for this computer to show, kept in memory alone. One longer
     * than `limit` gives its size and no bytes.
     */
    async view(share: string, action: FileAction, body: object, limit: number): Promise<{ size: number; bytes?: Buffer }> {
      let size = 0;
      let bytes: Buffer | undefined;
      await receive(share, action, body, (length) => {
        size = length;
        if (length > limit) return undefined;
        const into = bytes = Buffer.alloc(length);
        return {
          write: async (part, offset, count, position) => {
            into.set(part.subarray(offset, offset + count), position);
            return { bytesWritten: count };
          },
        };
      });
      return { size, ...(bytes ? { bytes } : {}) };
    },

    /**
     * Closes the share here at once and keeps the wish to leave until the host
     * says it is done, which comes as a `left` status.
     */
    async leave(share: string): Promise<void> {
      const at = shares.get(share) ?? await find(share);
      stop(at);
      Object.assign(at, { wanted: true, leaving: true, stopped: false, silent: 0, delay: firstDelay });
      status(share, "leaving");
      try {
        await record(at);
      } catch (error) {
        // The saved list still says joined, and must not be taken at that after a
        // restart. A rejoin saves behind this one, so it takes the mark away only
        // once it has written the list.
        try {
          writeFileSync(leftMark(at.link), "", { mode: 0o600 });
        } catch {
          // The caller hears that the leave was not written down.
        }
        throw error;
      } finally {
        // Said even when it cannot be written down; the caller hears of that.
        void reach(at);
      }
    },

    forget,

    /** Hands the whole history and what still waits on again, for a page that has just been loaded. */
    async replay(share: string): Promise<void> {
      const at = shares.get(share);
      if (!at?.pipe) throw unavailable();
      // One under way asked for what came after an earlier point, so it cannot serve.
      while (at.catching) await at.catching;
      at.seq = 0;
      at.ahead.clear();
      await catchUp(at);
      // Questions are no part of the history. A connection made meanwhile is told them by itself.
      await ask(at, "history", { of: "pending" }, randomUUID(), true).catch(() => {});
    },

    /** After sleep: what is waiting to reconnect tries now. */
    wake(): void {
      for (const at of shares.values()) {
        if (!at.wanted || at.pipe || at.opening) continue;
        at.delay = firstDelay;
        void reach(at);
      }
    },

    close(): void {
      closed = true;
      for (const at of shares.values()) stop(at);
      for (const giving of passing) giving.abort();
    },
  };
}

export type TeamMember = ReturnType<typeof teamMember>;
