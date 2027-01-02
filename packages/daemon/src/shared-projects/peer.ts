/**
 * A team connection, from the main process: setting it up, proving which device
 * is at the other end, and ending it. The hidden page does the WebRTC; what is
 * sent there is decided here.
 *
 * The guest joins the host's route on the setup server. The host answers only a
 * link or a member it knows. Over the channel the host proves first that it holds
 * the key the link names, so the invite secret reaches that host and nobody else.
 * Team data passes only once the roster has the guest's device as a member.
 * A member who comes back only to leave is told it has, and gets no team data.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { claimStatus, enroll } from "../team/enrollment.js";
import { refreshHistory } from "../team/history.js";
import { TeamSaveError, transact } from "../team/journal.js";
import { actorFor, authorized, leave, track } from "../team/roster.js";
import { TeamRequestSchema, transition, type Actor } from "@gomsoon/protocol";
import { deriveRelayRouteId, generateRelayRouteSecret } from "@gomsoon/relay/route-auth";
import type { SignalingClientMessage, SignalingServerMessage, SignalingSignal } from "@gomsoon/relay/signaling";
import {
  fingerprintOf, formatTeamLink, linkKind, loadIdentity, parseTeamLink, prove, proven, sealed,
  type DeviceIdentity, type Vault,
} from "./invite.js";
import { MAX_MESSAGE_BYTES, type PeerEngine, type PeerEvent, type TeamChannel } from "./transport.js";

export interface TeamConfig {
  signaling: string;
  stun: string[];
}

/** Whether a route's kind of candidate goes from one computer to the other, not through a relay. */
export function direct(kind: string): boolean {
  return kind === "host" || kind === "srflx" || kind === "prflx";
}

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** The desktop supplies its defaults. A standalone daemon needs explicit configuration. */
export function readTeamConfig(env: Record<string, string | undefined>): TeamConfig | undefined {
  const signaling = env["GOMSOON_TEAM_SIGNALING_URL"];
  if (!signaling) return;
  const url = new URL(signaling);
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && LOOPBACK.has(url.hostname))) {
    throw new Error("The team setup server has to be reached over wss");
  }
  const stun = (env["GOMSOON_TEAM_STUN_URLS"] ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  // A TURN server would relay the team's data.
  if (!stun.every((item) => /^stun:[A-Za-z0-9.[\]:-]+$/.test(item))) {
    throw new Error("Only STUN servers may be configured");
  }
  return { signaling, stun };
}


export interface TeamSetup extends TeamConfig {
  /** The setup server alone knows whether this proof earns an exception. */
  operatorProof?(): string | undefined;
  identity(): Promise<DeviceIdentity>;
  engine(): Promise<PeerEngine>;
  /** How long one step of setting up may take. */
  setupMs?: number;
  /** How often a waiting guest asks whether the owner has decided. */
  statusMs?: number;
  /** The first wait before the host reaches for the setup server again. */
  retryMs?: number;
}

export interface JoinEvents {
  /** Shown to the owner. Needed with an invite. */
  name?: string;
  /** The number the owner compares before approving. */
  onCode?(code: string): void;
  /** The link to come back with. It holds no secret. */
  onJoined?(link: string): void;
  onClose?(): void;
}

export interface HostOptions {
  /** Proves the host's route to the setup server. */
  routeSecret: string;
  /** `closed` fires when the connection ends, whatever ended it. */
  onMember(actor: Actor, channel: TeamChannel, closed: AbortSignal): void;
  /** A guest has claimed an invite of `share` and waits for the owner. */
  onClaim?(share: string): void;
}

export interface TeamHost {
  /**
   * Ends once the setup server has the host waiting, the next time it does if it
   * does not now. Rejects when the host is closed first.
   */
  ready(): Promise<void>;
  /** The invite link for an invite of the roster's. */
  link(share: string, invite: string, secret: string): Promise<string>;
  /** After sleep, when the setup server may have dropped the host unnoticed. */
  reconnectNow(): void;
  close(): void;
}

/** The host's word that a membership is over. `cleared`: nothing of the member's is left to clear up there. */
export interface Departed {
  cleared: boolean;
}

export interface TeamPeer {
  connect(url: string, signal: AbortSignal, events?: JoinEvents): Promise<TeamChannel>;
  /** Gives up the membership of a return link. Resolves only on the host's own word. */
  depart(url: string, signal: AbortSignal): Promise<Departed>;
  host(options: HostOptions): TeamHost;
}

export type TeamConnectReason =
  | "unavailable" | "invalid" | "signaling" | "host_offline" | "rate" | "connections" | "capacity"
  | "unanswered" | "direct_failed" | "relay" | "wrong_device" | "refused" | "closed"
  | "replaced";

/** What the setup server may say for itself. */
const RETRY_REASONS = ["host_offline", "rate", "connections", "capacity"] as const;

export class TeamConnectError extends Error {
  constructor(readonly reason: TeamConnectReason, readonly retryAfterMs?: number) {
    super(`The team connection failed: ${reason}`);
  }
}

const SETUP_MS = 25_000;
const STATUS_MS = 2_000;
const RETRY_MS = 5_000;
const MAX_RETRY_MS = 60_000;
/** Lets a refusal arrive before the connection is closed under it. */
const LINGER_MS = 1_000;
/** Guests the host is still setting up or waiting for the owner on. */
const MAX_UNADMITTED = 16;
const MAX_HANDSHAKE_BYTES = 4 * 1024;
/** Frames kept until someone listens. */
const MAX_UNHEARD_BYTES = 2 * MAX_MESSAGE_BYTES;

type Fields = Record<string, unknown>;

const write = (message: Fields) => Buffer.from(JSON.stringify(message));

/** A handshake message, or an empty one for anything else. */
function read(data: Uint8Array): Fields {
  if (data.byteLength > MAX_HANDSHAKE_BYTES) return {};
  try {
    const found: unknown = JSON.parse(Buffer.from(data).toString());
    return typeof found === "object" && found !== null ? (found as Fields) : {};
  } catch {
    return {};
  }
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** A signal as far as the setup server can be believed about its shape. */
function signalFrom(value: unknown): SignalingSignal | undefined {
  if (typeof value !== "object" || value === null) return;
  const { kind, sdp, candidate, sdpMid, sdpMLineIndex } = value as Fields;
  if ((kind === "offer" || kind === "answer") && typeof sdp === "string") return { kind, sdp };
  if (kind === "candidate" && typeof candidate === "string" && typeof sdpMid === "string"
      && typeof sdpMLineIndex === "number") {
    return { kind, candidate, sdpMid, sdpMLineIndex };
  }
}

type Ending = "closed" | "relay" | "direct_failed";

/** One WebRTC connection in the page. */
class Connection {
  private readonly id = randomUUID();
  /** The two certificates, as the descriptions name them. */
  own = "";
  other = "";
  opened = false;
  ended = false;
  onSignal: (signal: SignalingSignal) => void = () => {};
  onOpen: () => void = () => {};
  onFrame: (data: Uint8Array) => void = () => {};
  onEnd: (why: Ending) => void = () => {};
  private readonly unlisten: () => void;

  constructor(private readonly engine: PeerEngine, offer: boolean, stun: string[]) {
    this.unlisten = engine.onEvent((event) => {
      if (event.id === this.id && !this.ended) this.hear(event);
    });
    engine.send({ op: "open", id: this.id, offer, stun });
  }

  private hear(event: PeerEvent): void {
    if (event.ev === "description") {
      this.own = fingerprintOf(event.sdp) ?? "";
      if (!this.own) return this.end("direct_failed");
      this.onSignal({ kind: event.type, sdp: event.sdp });
    } else if (event.ev === "candidate") {
      const { candidate, sdpMid, sdpMLineIndex } = event;
      this.onSignal({ kind: "candidate", candidate, sdpMid, sdpMLineIndex });
    } else if (event.ev === "open" || event.ev === "route") {
      if (!direct(event.local) || !direct(event.remote)) return this.end("relay");
      if (event.ev === "open") {
        this.opened = true;
        this.onOpen();
      }
    } else if (event.ev === "frame") {
      // Nothing is taken before the route has been seen to be direct.
      if (this.opened) this.onFrame(event.data);
    } else {
      this.end(this.opened ? "closed" : "direct_failed");
    }
  }

  /** What the other side sent over the setup server. */
  take(value: unknown): void {
    const signal = signalFrom(value);
    if (this.ended || !signal) return;
    const description = signal.kind === "candidate" ? signal.candidate : signal.sdp;
    if (description.includes(" typ relay")) return this.end("relay");
    if (signal.kind === "candidate") {
      const { candidate, sdpMid, sdpMLineIndex } = signal;
      this.engine.send({ op: "candidate", id: this.id, candidate, sdpMid, sdpMLineIndex });
      return;
    }
    const other = fingerprintOf(signal.sdp);
    if (!other || this.other) return this.end("direct_failed");
    this.other = other;
    this.engine.send({ op: "description", id: this.id, type: signal.kind, sdp: signal.sdp });
  }

  send(data: Uint8Array): void {
    // A copy of its own: a view of a shared buffer would take the rest of it along.
    if (!this.ended) this.engine.send({ op: "send", id: this.id, data: new Uint8Array(data) });
  }

  end(why: Ending = "closed"): void {
    if (this.ended) return;
    this.ended = true;
    this.unlisten();
    this.engine.send({ op: "close", id: this.id });
    this.onEnd(why);
  }
}

/** The channel the rest of the app gets. `allowed` is asked before anything passes. */
function channelOn(connection: Connection, allowed: () => boolean) {
  const unheard: Uint8Array[] = [];
  let unheardBytes = 0;
  let listener: ((data: Uint8Array) => void) | undefined;
  const permitted = () => {
    if (allowed()) return true;
    connection.end();
    return false;
  };
  const channel: TeamChannel = {
    send: (data) => {
      if (data.byteLength > MAX_MESSAGE_BYTES) throw new RangeError("The message is too large");
      if (!connection.ended && permitted()) connection.send(data);
    },
    close: () => connection.end(),
    onFrame: (fn) => {
      listener = fn;
      for (const data of unheard.splice(0)) if (permitted()) fn(data);
    },
  };
  connection.onFrame = (data) => {
    if (!permitted()) return;
    if (listener) return listener(data);
    unheardBytes += data.byteLength;
    if (unheardBytes > MAX_UNHEARD_BYTES) connection.end();
    else unheard.push(data);
  };
  return channel;
}

interface SetupServer {
  send(message: SignalingClientMessage): void;
  close(): void;
}

function reachSetupServer(
  url: string,
  onMessage: (message: SignalingServerMessage) => void,
  onClosed: () => void,
): SetupServer {
  const socket = new WebSocket(url);
  let waiting: string[] | undefined = [];
  socket.onopen = () => {
    for (const message of waiting!) socket.send(message);
    waiting = undefined;
  };
  socket.onmessage = ({ data }) => {
    let message: unknown;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (typeof message === "object" && message !== null) onMessage(message as SignalingServerMessage);
  };
  let gone = false;
  const lost = () => {
    if (!gone) onClosed();
    gone = true;
  };
  // Node's socket reports a refused connection as an error alone, with no close.
  socket.onerror = socket.onclose = lost;
  return {
    send: (message) => {
      if (waiting) waiting.push(JSON.stringify(message));
      else if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
    },
    close: () => {
      gone = true;
      socket.onmessage = null;
      socket.onopen = () => socket.close();
      socket.close();
    },
  };
}

/** The parts of this computer a connection needs, or why there is none. */
async function prepare(setup: TeamSetup) {
  try {
    return { identity: await setup.identity(), engine: await setup.engine() };
  } catch {
    throw new TeamConnectError("unavailable");
  }
}

/** Reaches the host of a link: to get its channel, or, with `leaving`, only to leave. */
async function dial(
  setup: TeamSetup, url: string, signal: AbortSignal, events: JoinEvents, leaving: boolean,
): Promise<TeamChannel | Departed> {
  const link = parseTeamLink(url);
  if (!link || ("invite" in link && (leaving || !events.name))) throw new TeamConnectError("invalid");
  signal.throwIfAborted();
  const { identity, engine } = await prepare(setup);
  signal.throwIfAborted();
  const setupMs = setup.setupMs ?? SETUP_MS;
  const { route, share, host } = link;

  return new Promise<TeamChannel | Departed>((resolve, reject) => {
    let connection: Connection | undefined;
    let channel: TeamChannel | undefined;
    let proofSeen = false;
    let code = "";
    let settled = false;
    let asking: ReturnType<typeof setInterval> | undefined;

    const settle = () => {
      settled = true;
      clearTimeout(deadline);
      clearInterval(asking);
      signal.removeEventListener("abort", abort);
      server.close();
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settle();
      connection?.end();
      reject(error);
    };
    const failed = (reason: TeamConnectReason) => fail(new TeamConnectError(reason));
    const abort = () => fail(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const deadline = setTimeout(() => failed(connection?.other && !connection.opened ? "direct_failed" : "unanswered"), setupMs);

    const hear = (data: Uint8Array) => {
      const message = read(data);
      const at = connection!;
      if (!proofSeen) {
        // Signed by the host: its own certificate comes first.
        const device = message["t"] === "host"
          ? proven(text(message["key"]), text(message["proof"]), "host", share, at.other, at.own)
          : undefined;
        if (device !== host) return failed("wrong_device");
        proofSeen = true;
        at.send(write({
          t: "hello",
          key: identity.key,
          proof: prove(identity, "guest", share, at.own, at.other),
          ...("invite" in link
            ? { invite: link.invite, secret: link.secret, name: events.name }
            : { label: link.label, ...(leaving ? { leave: true } : {}) }),
        }));
      } else if (leaving) {
        if (message["t"] !== "left") return failed("refused");
        settle();
        at.end();
        resolve({ cleared: message["cleared"] === true });
      } else if (message["t"] === "pending" && /^\d{6}$/.test(text(message["code"])) && !code) {
        code = text(message["code"]);
        clearTimeout(deadline);
        asking = setInterval(() => at.send(write({ t: "status" })), setup.statusMs ?? STATUS_MS);
        events.onCode?.(code);
      } else if (message["t"] === "member" && text(message["label"])) {
        at.send(write({ t: "ready" }));
        settle();
        channel = channelOn(at, () => true);
        events.onJoined?.(formatTeamLink({ route, share, host, label: text(message["label"]) }));
        resolve(channel);
      } else {
        failed("refused");
      }
    };

    const start = () => {
      const made = new Connection(engine, true, setup.stun);
      made.onSignal = (sent) => server.send({ type: "signal", signal: sent });
      // The setup server has done its part.
      made.onOpen = () => server.close();
      made.onFrame = hear;
      made.onEnd = (why) => {
        if (channel) events.onClose?.();
        else failed(why);
      };
      return made;
    };

    const server = reachSetupServer(
      setup.signaling,
      (message) => {
        if (message.type === "joined") connection ??= start();
        else if (message.type === "signal") connection?.take(message.signal);
        else if (message.type === "retry") {
          const reason = RETRY_REASONS.find((known) => known === message.reason) ?? "signaling";
          fail(new TeamConnectError(reason, message.retryAfterMs));
        }
      },
      () => {
        if (!connection?.opened) failed("signaling");
      },
    );
    server.send({
      type: "join", route, share, operator: setup.operatorProof?.(),
      // The setup server calls a returning guest's label `member`, and reads nothing into it.
      ...("invite" in link ? { invite: link.invite } : { member: link.label }),
    });
  });
}

/** What a guest asks to be answered by: a link's invite, or its membership's return label. */
type Label = { invite: string } | { label: string };

/**
 * Whether the host should answer at all: an answer tells the other side where the
 * host is. The label is unproven; it admits nobody.
 */
function answerable(share: string, label: Label): Promise<boolean> {
  return transact(share, (state) => {
    if (state.ended) return false;
    const current = (is: (member: (typeof state.members)[number]) => boolean) =>
      state.members.some((m) => m.role === "member" && m.state === "active" && is(m));
    if ("label" in label) return current((m) => m.returnLabel === label.label);
    const invite = state.invites.find((i) => i.id === label.invite);
    if (!invite) return false;
    // Whether the link's time is up, by the protocol's own rule.
    const issued = { issued: invite.issued, state: "open" as const };
    if (transition(issued, "claim", "anyone", Date.now()).state === "closed") return false;
    // A used invite is answered for the guest who was approved while away.
    return invite.state !== "closed" || current((m) => m.id === invite.member);
  }).catch(() => false);
}

/** The label this member returns with. None for the owner, who is never a guest. */
const returnLabelOf = (actor: Actor) => transact(actor.share, (state) =>
  state.members.find((m) => m.id === actor.member && m.role === "member")?.returnLabel);

/** A guest that is being set up, then perhaps a member. */
function serve(
  setup: TeamSetup,
  { identity, engine }: { identity: DeviceIdentity; engine: PeerEngine },
  share: string,
  label: Label,
  options: HostOptions,
  onSettled: () => void,
): Connection {
  const connection = new Connection(engine, false, setup.stun);
  const closed = new AbortController();
  let device: string | undefined;
  let member: Actor | undefined;
  let claim: { invite: string; secret: string; device: string } | undefined;
  let forget: (() => void) | undefined;
  let busy = false;
  let refused = false;
  let waiting = true;
  let deadline: ReturnType<typeof setTimeout>;
  const patience = () => {
    clearTimeout(deadline);
    deadline = setTimeout(() => connection.end(), setup.setupMs ?? SETUP_MS);
  };
  const settled = () => {
    clearTimeout(deadline);
    if (waiting) onSettled();
    waiting = false;
  };
  patience();

  const refuse = () => {
    refused = true;
    connection.send(write({ t: "refused" }));
    clearTimeout(deadline);
    deadline = setTimeout(() => connection.end(), LINGER_MS);
  };

  /** `approved` is the member an invite's approval made, for a guest that came with that invite. */
  const admit = async (approved?: string) => {
    if (connection.ended) return;
    const actor = await actorFor(share, device!);
    const own = actor && await returnLabelOf(actor);
    // The device may hold another membership by now: a connection takes only the one it asked
    // about, by its approved invite or by its return label.
    if (!actor || !own || (approved !== undefined && actor.member !== approved) ||
        ("label" in label && own !== label.label)) return refuse();
    if (connection.ended) return;
    forget = track(actor, () => connection.end());
    settled();
    patience();
    member = actor;
    connection.send(write({ t: "member", label: own }));
  };

  /** What the guest asked before it heard has all arrived; team data follows. */
  const hand = (actor: Actor) => {
    clearTimeout(deadline);
    options.onMember(actor, channelOn(connection, () => authorized(actor)), closed.signal);
  };

  /** Ends the membership a returning guest asks to leave, and says so once that is saved. */
  const depart = async (label: string) => {
    const actor = await actorFor(share, device!);
    if (!actor || await returnLabelOf(actor) !== label) return refuse();
    // Clearing up takes its own time; the guest has its own limit on waiting.
    clearTimeout(deadline);
    let cleared = true;
    try {
      await leave(actor);
    } catch (error) {
      // Not on disk: a restart may give the membership back, so nothing is claimed.
      if (error instanceof TeamSaveError) return connection.end();
      cleared = false;
    }
    if (await actorFor(share, device!)) return connection.end();
    await refreshHistory(share).catch(() => {});
    connection.send(write({ t: "left", cleared }));
    deadline = setTimeout(() => connection.end(), LINGER_MS);
  };

  const hello = async (message: Fields) => {
    // Signed by the guest: its own certificate comes first.
    device = message["t"] === "hello"
      ? proven(text(message["key"]), text(message["proof"]), "guest", share, connection.other, connection.own)
      : undefined;
    if (!device) return refuse();
    if ("label" in label) {
      if (message["label"] !== label.label) return refuse();
      return message["leave"] === true ? depart(label.label) : admit();
    }
    const request = TeamRequestSchema.safeParse({
      version: 1, share, request: "join", action: "claim",
      body: { invite: message["invite"], secret: message["secret"], name: message["name"] },
    });
    if (!request.success || request.data.action !== "claim" || request.data.body.invite !== label.invite) {
      return refuse();
    }
    const { invite, secret, name } = request.data.body;
    // Approved while the guest was away; otherwise this is a claim, or the same one again.
    const status = await claimStatus(share, invite, device, secret).catch(() => undefined);
    if (status?.state === "approved") return admit(status.member);
    const code = await enroll(share, invite, device, name, secret);
    claim = { invite, secret, device };
    // The owner is to hear that someone waits.
    options.onClaim?.(share);
    patience();
    connection.send(write({ t: "pending", code }));
  };

  const status = async () => {
    const found = await claimStatus(share, claim!.invite, claim!.device, claim!.secret);
    if (connection.ended) return;
    if (found.state === "approved") return admit(found.member);
    if (found.state === "closed") return refuse();
    patience();
  };

  connection.onOpen = () => connection.send(write({
    t: "host", key: identity.key, proof: prove(identity, "host", share, connection.own, connection.other),
  }));
  connection.onFrame = (data) => {
    const message = read(data);
    // One step at a time. A waiting guest asks again.
    if (busy || refused) return;
    if (member) return message["t"] === "ready" ? hand(member) : undefined;
    const step = !device ? hello(message) : claim && message["t"] === "status" ? status() : undefined;
    if (!step) return refuse();
    busy = true;
    void step.catch(refuse).finally(() => { busy = false; });
  };
  connection.onEnd = () => {
    settled();
    forget?.();
    closed.abort();
  };
  return connection;
}

/** One wait that any number can share. It ends once: with nothing, or with why it never will. */
function deferred() {
  let pending = true;
  let settle!: (error?: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    settle = (error) => {
      pending = false;
      if (error) reject(error);
      else resolve();
    };
  });
  // A host may be closed with nobody waiting for it.
  promise.catch(() => {});
  return { promise, settle, pending: () => pending };
}

function hostRoute(setup: TeamSetup, options: HostOptions): TeamHost {
  const connections = new Set<Connection>();
  /** Setups still passing messages over the server, by the server's name for them. */
  let guests = new Map<string, (signal: SignalingSignal) => void>();
  let unadmitted = 0;
  let server: SetupServer | undefined;
  let closed = false;
  let delay = setup.retryMs ?? RETRY_MS;
  let again: ReturnType<typeof setTimeout> | undefined;
  let waiting = deferred();

  /** The server no longer has the host waiting. A wait not yet ended goes on; a later one is new. */
  const lost = () => {
    if (!waiting.pending()) waiting = deferred();
  };

  const later = (at = delay) => {
    lost();
    server?.close();
    server = undefined;
    clearTimeout(again);
    // Spread out, so that hosts do not all come back at once.
    again = setTimeout(wait, at * (1 + Math.random()));
    delay = Math.min(delay * 2, MAX_RETRY_MS);
  };

  const accept = (from: SetupServer, peer: string, share: string, label: Label) => {
    if (unadmitted >= MAX_UNADMITTED) return;
    unadmitted += 1;
    const early: SignalingSignal[] = [];
    let take: (signal: SignalingSignal) => void = (signal) => void early.push(signal);
    const entry = (signal: SignalingSignal) => take(signal);
    guests.set(peer, entry);
    const drop = () => {
      unadmitted -= 1;
      guests.delete(peer);
    };
    void (async () => {
      if (!(await answerable(share, label))) return drop();
      const parts = await prepare(setup);
      // The guest left, or the host did, while this was looked up.
      if (closed || guests.get(peer) !== entry) return void (unadmitted -= 1);
      const connection = serve(setup, parts, share, label, options, () => void (unadmitted -= 1));
      connections.add(connection);
      const ending = connection.onEnd;
      connection.onEnd = (why) => {
        connections.delete(connection);
        ending(why);
      };
      connection.onSignal = (signal) => from.send({ type: "signal", peer, signal });
      take = (signal) => connection.take(signal);
      early.splice(0).forEach(take);
    })().catch(drop);
  };

  function wait(): void {
    if (closed) return;
    server?.close();
    guests = new Map();
    const current: SetupServer = reachSetupServer(
      setup.signaling,
      (message) => {
        if (message.type === "waiting") {
          delay = setup.retryMs ?? RETRY_MS;
          waiting.settle();
        } else if (message.type === "retry") {
          const asked = message.retryAfterMs;
          later(Number.isFinite(asked) ? Math.min(Math.max(asked, delay), MAX_RETRY_MS) : delay);
        } else if (message.type === "peer" && text(message.peer)) {
          const label = "invite" in message ? { invite: text(message.invite) } : { label: text(message.member) };
          accept(current, message.peer, message.share, label);
        } else if (message.type === "signal" && "peer" in message) {
          guests.get(message.peer)?.(message.signal);
        } else if (message.type === "gone") {
          // Also what a guest does once connected: its connection stays.
          guests.delete(message.peer);
        }
      },
      () => later(),
    );
    server = current;
    current.send({ type: "wait", secret: options.routeSecret, operator: setup.operatorProof?.() });
  }

  wait();
  return {
    ready: () => waiting.promise,
    link: async (share, invite, secret) => {
      const { identity } = await prepare(setup);
      const route = deriveRelayRouteId(options.routeSecret);
      return formatTeamLink({ route, share, host: identity.id, invite, secret });
    },
    reconnectNow: () => {
      if (closed) return;
      clearTimeout(again);
      lost();
      wait();
    },
    close: () => {
      closed = true;
      lost();
      waiting.settle(new TeamConnectError("unavailable"));
      clearTimeout(again);
      server?.close();
      for (const connection of [...connections]) connection.end();
    },
  };
}

export function teamPeer(setup: TeamSetup): TeamPeer {
  return {
    connect: (url, signal, events = {}) => dial(setup, url, signal, events, false) as Promise<TeamChannel>,
    depart: (url, signal) => dial(setup, url, signal, {}, true) as Promise<Departed>,
    host: (options) => hostRoute(setup, options),
  };
}

let configured: TeamPeer | undefined;

/** Which device and settings `connectTeam` uses. None until the app sets it. */
export function useTeamPeer(peer: TeamPeer | undefined): void {
  configured = peer;
}

export function connectTeam(url: string, signal: AbortSignal, events?: JoinEvents): Promise<TeamChannel> {
  return configured ? configured.connect(url, signal, events) : Promise.reject(new TeamConnectError("unavailable"));
}

export interface TeamApp {
  ordinary(): boolean | undefined;
  useOrdinary(enabled: boolean): void;
  /** Ends once the host is reaching for the setup server, or says why it cannot. */
  hosting: Promise<void>;
  link(share: string, invite: string, secret: string): Promise<string>;
  /**
   * Holds a team link in place of the one held, and says which one that is: a
   * name for it that holds nothing of it. A team link that cannot be read
   * leaves none. Other links are not the team's and change nothing.
   */
  openLink(url: string): string | undefined;
  /**
   * Joins with the link the user agreed to, by what `openLink` said of it. When
   * another has replaced it since, the user has to be asked again.
   */
  join(link: string, signal: AbortSignal, events: JoinEvents): Promise<TeamChannel>;
  /** Comes back with a link that `onJoined` gave. An invite link is not one. */
  resume(link: string, signal: AbortSignal, events: JoinEvents): Promise<TeamChannel>;
  /** Gives up the membership of such a link. */
  depart(link: string, signal: AbortSignal): Promise<Departed>;
  reconnectNow(): void;
  close(): void;
}
export interface TeamAppOptions {
  /** The desktop only needs an incoming connection for existing shares or when inviting. */
  hasShares?: () => Promise<boolean>;
  env: Record<string, string | undefined>;
  /** Where this computer's own team keys are kept. */
  folder: string;
  vault: Vault;
  engine(): Promise<PeerEngine>;
  onMember: HostOptions["onMember"];
  onClaim?: HostOptions["onClaim"];
}
/** The team side of the app. Nothing of it starts without a configured setup server. */
export function startTeam(options: TeamAppOptions): TeamApp | undefined {
  const config = readTeamConfig(options.env);
  if (!config) return;
  const { folder, vault, engine, onMember, onClaim } = options;
  let loaded: Promise<DeviceIdentity> | undefined;
  const identity = () => (loaded ??= loadIdentity(join(folder, "device.key"), vault));
  // Only the route already entrusted to this setup server can prove operator status.
  // The setting is a public route ID. The page never sees the sealed route secret.
  let operator: string | undefined;
  let ordinary = true;
  const peer = teamPeer({ ...config, identity, engine, operatorProof: () => ordinary ? undefined : operator });
  useTeamPeer(peer);
  let host: TeamHost | undefined;
  let held: { id: string; url: string } | undefined;
  let closed = false;
  let opening: Promise<void> | undefined;
  const listen = () => opening ??= sealed(join(folder, "route.key"), vault, generateRelayRouteSecret).then((routeSecret) => {
    if (options.env["GOMSOON_TEAM_OPERATOR_ROUTE"] === deriveRelayRouteId(routeSecret)) operator = routeSecret;
    if (!closed) host = peer.host({ routeSecret, onMember, onClaim });
  });
  const hosting = options.hasShares && !options.env["GOMSOON_TEAM_OPERATOR_ROUTE"]
    ? options.hasShares().then(active => active ? listen() : undefined)
    : listen();
  return {
    hosting,
    ordinary: () => operator ? ordinary : undefined,
    useOrdinary(enabled) {
      if (!operator || enabled === ordinary) return;
      ordinary = enabled;
      host?.reconnectNow();
    },
    link: async (share, invite, secret) => {
      await hosting;
      await listen();
      if (!host) throw new TeamConnectError("unavailable");
      return host.link(share, invite, secret);
    },
    openLink: (url) => {
      if (linkKind(url) !== "team") return;
      // The newest team link is the one meant: one that cannot be read leaves none.
      if (!parseTeamLink(url)) held = undefined;
      else if (held?.url !== url) held = { id: randomUUID(), url };
      return held?.id;
    },
    join: (link, signal, events) => {
      if (held && held.id !== link) return Promise.reject(new TeamConnectError("replaced"));
      return peer.connect(held?.url ?? "", signal, events);
    },
    resume: (link, signal, events) => {
      const read = parseTeamLink(link);
      return read && "label" in read ? peer.connect(link, signal, events) : Promise.reject(new TeamConnectError("invalid"));
    },
    depart: (link, signal) => peer.depart(link, signal),
    reconnectNow: () => host?.reconnectNow(),
    close: () => {
      closed = true;
      host?.close();
      useTeamPeer(undefined);
    },
  };
}
