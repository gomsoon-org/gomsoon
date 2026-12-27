/**
 * One member device's connection to the host. The connection is made for the
 * Actor that the device was authenticated as; no message can say otherwise.
 * Requests are taken one at a time, and everything sent is checked against the
 * member's access right before it leaves.
 */
import {
  TeamIdSchema, type Actor, type ChatSessionProvider, type TeamEvent, type TeamResponse, type TeamTyping,
} from "@gomsoon/protocol";
import { codeOf, HOST_DEVICE, perform, response, teamRequest, type Sink } from "./commands.js";
import { PART_BYTES, type Download } from "./download.js";
import { guarded } from "./files.js";
import { allHistory, refreshHistory } from "./history.js";
import { TeamError } from "./journal.js";
import { watchLogin, type LoginEvent } from "./login.js";
import { actorFor, authorized, memberLogin, track } from "./roster.js";
import { watch } from "./timeline.js";
import { teamPipe, type Frames } from "./wire.js";

/** How many requests may wait their turn, and how many files may be on their way at once. */
const MAX_WAITING = 64;
const MAX_TRANSFERS = 4;

/**
 * Carries out one request and returns the history it caused so far, or the page
 * of events it asked for. What is for one device alone is not among them, and
 * neither are a file's bytes, which only a connection carries.
 */
export function dispatch(actor: Actor, message: unknown): Promise<TeamEvent[]> {
  return guarded(async () => {
    const request = teamRequest(actor, message);
    const events: TeamEvent[] = [];
    await perform(actor, request, { event: (event) => events.push(event), answer: () => {} });
    if (request.action === "history") return events;
    // Whoever has just left or ended the share reads nothing more.
    if (!authorized(actor)) return [];
    return (await allHistory(actor)).filter((event) => event.request === request.request);
  });
}

/** Where one connection's messages go: over a team channel, or to the host's own window. */
interface Outlet {
  send(message: object): Promise<unknown>;
  /** Reads the next part when there is room for it. Settles once it was taken, with false after the last. */
  chunk(transfer: string, length: number, read: () => Promise<Uint8Array | undefined>): Promise<boolean>;
  close(): void;
}

/**
 * One connection of one member: live events and questions, requests taken one at
 * a time, and what they set going. `close` ends it, also when access ends.
 */
function session(actor: Actor, outlet: Outlet): { take(value: unknown): void; close(): void } {
  let watcher: ReturnType<typeof watch> | undefined;
  let forget: (() => void) | undefined;
  let queue = Promise.resolve();
  let waiting = 0;
  let transfers = 0;
  let closed = false;
  const logins = new Map<ChatSessionProvider, () => void>();
  const close = () => {
    if (closed) return;
    closed = true;
    watcher?.close();
    for (const stop of logins.values()) stop();
    forget?.();
    outlet.close();
  };
  // Access is asked about again right here. A message that cannot leave has nobody to be told.
  const send = async (message: object) => {
    if (closed || !authorized(actor)) return close();
    await outlet.send(message).catch(() => {});
  };
  const answering = (request: string) => ({ share: actor.share, request });

  function signIn(provider: ChatSessionProvider, request: string) {
    logins.get(provider)?.();
    let said = "";
    const say = (event: LoginEvent) => {
      if (event.state === said) return;
      said = event.state;
      void send(response(answering(request), "login", event.state === "pending"
        ? { state: "pending", provider, verificationUrl: event.verificationUrl, userCode: event.userCode }
        : { state: event.state, provider }));
    };
    const failed = () => say({ state: "unavailable" });
    // Started first, so that what is watched below is this sign-in and not an earlier one.
    const outcome = memberLogin(actor, provider);
    let earlier = true;
    logins.set(provider, watchLogin({ share: actor.share, member: actor.member, provider }, (event) => {
      // How an earlier sign-in ended says nothing about this one.
      if (!earlier || event.state === "pending" || event.state === "ready") say(event);
    }));
    earlier = false;
    void outcome.then((result) => result === "unavailable" && failed(), failed);
  }

  function transfer(id: string, request: string, file: Download) {
    const end = (body: { state: "done" } | { state: "failed"; code: ReturnType<typeof codeOf> }) =>
      send(response(answering(request), "transfer", { transfer: id, ...body }));
    if (transfers >= MAX_TRANSFERS) return void end({ state: "failed", code: "unavailable" });
    transfers++;
    void (async () => {
      try {
        // A part is read, and with that looked at again, only when it is about to leave.
        const parts = file.chunks()[Symbol.asyncIterator]();
        while (await outlet.chunk(id, PART_BYTES, async () => (await parts.next()).value));
        await end({ state: "done" });
      } catch (error) {
        // A connection that ended has nobody left to tell.
        if (!closed) await end({ state: "failed", code: codeOf(error) });
      } finally {
        transfers--;
      }
    })();
  }

  const sink: Sink = {
    event: send,
    answer: send,
    live: {
      typing: (tree, chat, active) => watcher!.typing(tree, chat, active),
      pending: () => watcher!.pending(),
      signIn,
      transfer,
    },
  };

  function take(value: unknown) {
    if (closed) return;
    if (++waiting > MAX_WAITING) return close();
    queue = queue.then(async () => {
      try {
        await perform(actor, teamRequest(actor, value), sink);
      } catch (error) {
        const id = TeamIdSchema.safeParse((value as { request?: unknown } | null)?.request);
        // Without a request ID there is nothing to answer.
        if (!id.success) close();
        else await send(response(answering(id.data), "error", { code: codeOf(error) }));
      } finally {
        waiting--;
      }
    });
  }

  try {
    forget = track(actor, close);
  } catch {
    close();
    return { take, close };
  }
  watcher = watch(actor, (message) => void send(message));
  // This member's own joining may not have been told yet.
  void refreshHistory(actor.share).catch(() => {});
  return { take, close };
}

/** Serves one authenticated member connection until it, or their access, ends. */
export function serveMember(actor: Actor, channel: Frames): () => void {
  // The owner's own window has the host's path, and no connection is the owner's.
  if (actor.role !== "member" || !authorized(actor)) {
    channel.close();
    return () => {};
  }
  const pipe = teamPipe(channel, {
    allowed: () => authorized(actor),
    message: (value) => connection.take(value),
    closed: () => connection.close(),
  });
  const connection = session(actor, pipe);
  return connection.close;
}

/**
 * The host's own window as the share's owner, over no network. `hear` gets what a
 * member's connection would be sent, and `bytes` the parts of a file.
 */
export async function serveOwner(
  share: string,
  hear: (message: TeamEvent | TeamTyping | TeamResponse) => void,
  bytes: (transfer: string, part: Uint8Array) => void = () => {},
): Promise<{ send(message: unknown): void; close(): void }> {
  const actor = await actorFor(share, HOST_DEVICE);
  if (!actor) throw new TeamError("not_allowed");
  const connection = session(actor, {
    send: async (message) => hear(message as TeamEvent),
    chunk: async (transfer, _, read) => {
      const part = await read();
      if (part) bytes(transfer, part);
      return !!part;
    },
    close: () => {},
  });
  return { send: connection.take, close: connection.close };
}
