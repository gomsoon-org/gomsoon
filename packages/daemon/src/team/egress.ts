/**
 * The only way out of a shared run's VM. The guest has no network interface, so
 * each loopback connection inside it arrives here over the control port and is
 * checked on the host. The role comes from a token the host issued, never from
 * anything the guest says about itself.
 */
import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as dial, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { Duplex, pipeline } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { TeamOriginSchema, type ChatSessionProvider } from "@gomsoon/protocol";
import { decideNetwork, isPublicAddress, providerOrigins, registryOrigin, type NetworkTarget } from "./network.js";

export type Grant = { kind: "provider"; provider: ChatSessionProvider } | { kind: "install" } | { kind: "command" };
export type StreamMessage =
  | { t: "open" | "eof" | "close"; id: number }
  | { t: "data"; id: number; data: string };
export interface Network {
  lookup(host: string): Promise<string[]>;
  connect(port: number, address: string): Duplex;
  secure(port: number, address: string, servername: string): Duplex;
}

const systemNetwork: Network = {
  lookup: async (host) => (await dnsLookup(host, { all: true })).map((entry) => entry.address),
  connect: (port, address) => dial(port, address),
  secure: (port, address, servername) => tlsConnect({ host: address, port, servername }),
};

const maxStreams = 256;
const maxHello = 32 * 1024;
const approvals = new Map<string, Set<string>>();
const gateways = new Set<Egress>();
/** Destinations the owner is being asked about, and how to withdraw each question. */
const questions = new Map<string, Map<string, () => void>>();
/** A project chooses the names it asks for, so only so many wait at once. */
const maxQuestions = 20;

export function assertShare(share: string) {
  if (typeof share !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(share)) throw new Error("Invalid share");
}

const bare = (hostname: string) => hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");

function isHostOrPrivate(address: string) {
  return !isPublicAddress(address) ||
    Object.values(networkInterfaces()).some((entries) => entries?.some((entry) => entry.address === address));
}

function isLocal(host: string) {
  return /(^|\.)(localhost|local|internal|home\.arpa)$/.test(host) || (isIP(host) !== 0 && isHostOrPrivate(host));
}

/**
 * The owner's decision about one destination of one share. Only the host's owner
 * command path may call this: nothing from a guest or a project reaches it.
 * Every connection is decided again, and removing a destination cuts its open ones.
 */
export async function allowDestination(share: string, origin: string, enabled: boolean): Promise<void> {
  assertShare(share);
  const url = URL.canParse(origin) ? new URL(origin) : undefined;
  // HTTPS only: a tunnel can be held to the approved name, plain HTTP cannot.
  if (!url || url.protocol !== "https:" || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash || isLocal(bare(url.hostname)) || typeof enabled !== "boolean") {
    throw new Error("Invalid destination");
  }
  const allowed = approvals.get(share) ?? new Set<string>();
  approvals.set(share, allowed);
  if (enabled) {
    allowed.add(url.origin);
    questions.get(share)?.get(url.origin)?.();
    questions.get(share)?.delete(url.origin);
    return;
  }
  allowed.delete(url.origin);
  for (const gateway of gateways) gateway.withdraw(share, url.origin);
}

/**
 * The owner declines a destination that is waiting to be approved: the question
 * is withdrawn and its place is free, and nothing is allowed. A later refused
 * connection may ask again. Returns false when nothing was waiting for it.
 */
export function dismissDestination(share: string, origin: string): boolean {
  const waiting = questions.get(share);
  const withdraw = waiting?.get(origin);
  if (!withdraw) return false;
  withdraw();
  waiting!.delete(origin);
  return true;
}

/** What the owner has approved for a share, as long as this daemon runs: none of it is kept. */
export const allowedDestinations = (share: string): string[] => [...(approvals.get(share) ?? [])].sort();

/**
 * Ends a share's network access: its approvals are forgotten, and every VM it
 * has loses its open connections and can make no new one. Call when sharing
 * ends. A VM bound to the share afterwards is the caller's to prevent.
 */
export async function dropShare(share: string): Promise<void> {
  assertShare(share);
  approvals.delete(share);
  for (const withdraw of questions.get(share)?.values() ?? []) withdraw();
  questions.delete(share);
  for (const gateway of gateways) gateway.end(share);
}

/** One permitted connection, kept so that it can be cut. */
interface Link {
  token: string;
  share: string;
  origin: string;
  byApproval: boolean;
  dead: boolean;
  streams: Duplex[];
}

/** The name a TLS ClientHello asks for; null until all of it has arrived. */
function helloName(bytes: Buffer): { name?: string } | null {
  if (bytes.length < 5) return null;
  if (bytes[0] !== 0x16 || bytes[1] !== 3) throw new Error("Not TLS");
  const end = 5 + bytes.readUInt16BE(3);
  if (bytes.length < end) return null;
  const hello = bytes.subarray(5, end);
  if (hello[0] !== 1 || 4 + hello.readUIntBE(1, 3) > hello.length) throw new Error("Not a whole ClientHello");
  let at = 38;
  at += 1 + hello.readUInt8(at);
  at += 2 + hello.readUInt16BE(at);
  at += 1 + hello.readUInt8(at);
  const last = at + 2 + hello.readUInt16BE(at);
  const names: string[] = [];
  for (at += 2; at < last; at += 4 + hello.readUInt16BE(at + 2)) {
    if (hello.readUInt16BE(at) !== 0) continue;
    if (hello.readUInt8(at + 6) !== 0) throw new Error("Unknown name type");
    names.push(hello.toString("latin1", at + 9, at + 9 + hello.readUInt16BE(at + 7)).toLowerCase());
  }
  if (names.length > 1) throw new Error("Two server names");
  return { name: names[0] };
}

/** Holds back a tunnel's first bytes until they name the permitted destination. */
function readHello(socket: Duplex, head: Buffer, host: string): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    let bytes: Buffer = Buffer.alloc(0);
    const finish = (result?: Buffer) => {
      socket.off("data", add).off("end", fail).off("close", fail).pause();
      resolve(result);
    };
    const fail = () => finish();
    function add(chunk: Buffer) {
      bytes = Buffer.concat([bytes, chunk]);
      try {
        const hello = helloName(bytes);
        if (hello) return finish(hello.name === (isIP(host) ? undefined : host) ? bytes : undefined);
        if (bytes.length > maxHello) finish();
      } catch {
        finish();
      }
    }
    socket.on("end", fail).on("close", fail);
    if (head.length) add(head);
    socket.on("data", add).resume();
  });
}

/** A registry answer's headers, without the ones that belong to one connection. */
function forwarded(headers: IncomingMessage["headers"]) {
  const hop = new Set(["connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade",
    ...String(headers.connection ?? "").toLowerCase().split(/[\s,]+/)]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !hop.has(name)));
}

/** The gateway of one VM. It denies everything until the VM belongs to a share. */
export class Egress {
  private share?: string;
  private role?: "project" | ChatSessionProvider;
  private ended = false;
  private readonly grants = new Map<string, Grant>();
  private readonly links = new Set<Link>();
  private readonly streams = new Map<number, Duplex>();
  private readonly waiting = new Map<number, () => void>();
  private readonly server = createServer();

  /**
   * Asks the owner about a destination that a command of this VM was refused for
   * want of approval. Returns how to withdraw the question.
   */
  asked?: (origin: string) => (() => void) | undefined;

  constructor(
    private readonly send: (message: StreamMessage) => Promise<void>,
    private readonly network: Network = systemNetwork,
  ) {
    // Everything here comes from the guest; a surprise must not end the daemon.
    this.server.on("connect", (request, socket: Duplex, head: Buffer) => {
      this.tunnel(request, socket, head).catch(() => socket.destroy());
    });
    this.server.on("request", (request, response) => {
      this.forward(request, response).catch(() => request.socket.destroy());
    });
    gateways.add(this);
  }

  /** Marks the VM as holding project files or commands, which it then stays. */
  claimProject() {
    if (this.role && this.role !== "project") throw new Error("This guest is reserved for a provider");
    this.role = "project";
  }

  /** The share whose project work this VM holds, while that share lasts. */
  projectShare(): string | undefined {
    return !this.ended && this.role === "project" ? this.share : undefined;
  }

  bind(share: string) {
    assertShare(share);
    this.claimProject();
    if (this.share !== undefined && this.share !== share) throw new Error("Guest belongs to another share");
    this.share = share;
  }

  /** Reserves a VM that nothing has used for one provider of one share. */
  bindProvider(share: string, provider: ChatSessionProvider) {
    assertShare(share);
    if (!Object.hasOwn(providerOrigins, provider)) throw new Error("Unknown provider");
    if (this.role) throw new Error("Only an unused guest can be reserved for a provider");
    this.role = provider;
    this.share = share;
  }

  /** A capability for one run step. It stops working when revoked. */
  grant(grant: Grant): string {
    if (grant.kind !== "provider") this.claimProject();
    else if (this.role !== grant.provider) throw new Error("This guest's role does not allow a provider");
    const token = randomBytes(24).toString("base64url");
    this.grants.set(token, grant);
    return token;
  }

  revoke(token: string) {
    this.grants.delete(token);
    for (const link of this.links) if (link.token === token) this.cut(link);
  }

  withdraw(share: string, origin: string) {
    for (const link of this.links) {
      if (link.byApproval && link.share === share && link.origin === origin) this.cut(link);
    }
  }

  end(share: string) {
    if (this.share !== share) return;
    this.ended = true;
    this.disconnect();
  }

  close() {
    this.disconnect();
    gateways.delete(this);
  }

  private disconnect() {
    this.grants.clear();
    for (const link of this.links) this.cut(link);
    for (const stream of this.streams.values()) stream.destroy();
  }

  /** Returns a promise when the guest should not be read until it settles. */
  receive(message: StreamMessage): Promise<void> | undefined {
    const { id } = message;
    if (!Number.isSafeInteger(id)) throw new Error("Invalid guest stream");
    const stream = this.streams.get(id);
    if (message.t === "open") {
      if (stream) throw new Error("Invalid guest stream");
      if (this.streams.size >= maxStreams) void this.send({ t: "close", id }).catch(() => {});
      else this.accept(id);
    } else if (message.t === "data") {
      if (typeof message.data !== "string") throw new Error("Invalid guest stream");
      if (stream && !stream.destroyed && !stream.readableEnded && !stream.push(Buffer.from(message.data, "base64"))) {
        return new Promise((resolve) => this.waiting.set(id, resolve));
      }
    } else if (message.t === "eof") {
      stream?.push(null);
    } else if (message.t === "close") {
      stream?.destroy();
    } else {
      throw new Error("Invalid guest stream");
    }
  }

  private accept(id: number) {
    const drained = () => {
      this.waiting.get(id)?.();
      this.waiting.delete(id);
    };
    const stream = new Duplex({
      read: drained,
      write: (chunk: Buffer, _encoding, done) => {
        this.send({ t: "data", id, data: chunk.toString("base64") }).then(() => done(), done);
      },
      final: (done) => {
        this.send({ t: "eof", id }).then(() => done(), done);
      },
      destroy: (error, done) => {
        drained();
        this.streams.delete(id);
        void this.send({ t: "close", id }).catch(() => {});
        done(error);
      },
    });
    stream.on("error", () => {});
    this.streams.set(id, stream);
    this.server.emit("connection", stream);
  }

  private cut(link: Link) {
    link.dead = true;
    this.links.delete(link);
    for (const stream of link.streams) stream.destroy();
  }

  private grantOf(request: IncomingMessage) {
    const header = /^Basic ([A-Za-z0-9+/=]+)$/.exec(request.headers["proxy-authorization"] ?? "")?.[1];
    const token = Buffer.from(header ?? "", "base64").toString().split(":")[1] ?? "";
    return { token, grant: this.grants.get(token) };
  }

  private ask(share: string, origin: string) {
    const own = questions.get(share) ?? new Map<string, () => void>();
    if (own.has(origin) || own.size >= maxQuestions || !TeamOriginSchema.safeParse(origin).success) return;
    const withdraw = this.asked?.(origin);
    if (withdraw) questions.set(share, own.set(origin, withdraw));
  }

  private async authorize(request: IncomingMessage, origin: string) {
    const { token, grant } = this.grantOf(request);
    const share = this.share;
    if (!grant || share === undefined || this.ended) return;
    const host = bare(new URL(origin).hostname);
    const target: NetworkTarget = isLocal(host) ? "private"
      : origin === registryOrigin ? "registry"
      : grant.kind === "provider" && providerOrigins[grant.provider]?.includes(origin) ? "provider"
      : "other";
    const permitted = (to: NetworkTarget) =>
      this.grants.has(token) && decideNetwork(grant.kind, to, approvals.get(share)?.has(origin) === true) === "allow";
    // Decide before resolving: a refused name must not reach any DNS server.
    if (!permitted(target)) {
      if (this.grants.has(token) && decideNetwork(grant.kind, target, false) === "ask") this.ask(share, origin);
      return;
    }
    const link: Link = { token, share, origin, byApproval: grant.kind === "command", dead: false, streams: [] };
    this.links.add(link);
    const addresses = isIP(host) ? [host] : await this.network.lookup(host).catch(() => []);
    // Connect to the address that was checked, so a later DNS answer cannot move it.
    const address = addresses.find((entry) => isIP(entry) === 4) ?? addresses[0];
    if (link.dead || !address || !permitted(addresses.some(isHostOrPrivate) ? "private" : target)) {
      this.links.delete(link);
      return;
    }
    return { link, address, host };
  }

  private async tunnel(request: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => {});
    const authority = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+):([0-9]{1,5})$/.exec(request.url ?? "");
    const url = authority && URL.canParse("https://" + request.url) ? new URL("https://" + request.url) : undefined;
    // Package downloads never get a tunnel: the host reads the registry for them.
    const allowed = url && this.grantOf(request).grant?.kind !== "install" &&
      await this.authorize(request, url.origin);
    // A revocation can land after the approval and before this point.
    if (!allowed || allowed.link.dead || socket.destroyed) {
      if (allowed) this.cut(allowed.link);
      socket.resume();
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    const { link, address, host } = allowed;
    const upstream = this.network.connect(Number(url.port || 443), address);
    const stop = () => this.cut(link);
    link.streams.push(socket, upstream);
    // Cutting is for failures and for the guest going away. A server that simply
    // hangs up is passed on as an end, after the bytes sent before it, which is
    // why these are pipes: pipeline() would destroy both sides.
    upstream.on("error", stop);
    socket.on("close", stop);
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const hello = await readHello(socket, head, host);
    if (!hello || link.dead) return stop();
    upstream.write(hello);
    socket.pipe(upstream).pipe(socket);
  }

  /**
   * The only plain request accepted: a package download. It is plain so that
   * the host, not the guest, makes the TLS connection and chooses what goes in.
   */
  private async forward(request: IncomingMessage, response: ServerResponse) {
    const refuse = () => {
      response.writeHead(403, { "content-length": 0, connection: "close" }).end();
    };
    const url = URL.canParse(request.url ?? "") ? new URL(request.url!) : undefined;
    if (this.grantOf(request).grant?.kind !== "install" || !["GET", "HEAD"].includes(request.method ?? "") ||
        url?.protocol !== "http:" || url.host !== new URL(registryOrigin).host || url.username || url.password) {
      return refuse();
    }
    const allowed = await this.authorize(request, registryOrigin);
    if (!allowed) return refuse();
    const { link, address, host } = allowed;
    if (link.dead) return refuse();
    if (response.destroyed) return this.cut(link);
    const headers = Object.fromEntries(["accept", "accept-encoding"].flatMap((name) =>
      request.headers[name] ? [[name, request.headers[name]]] : []));
    const upstream = httpRequest({
      method: request.method,
      path: url.pathname + url.search,
      headers: { ...headers, host: url.host },
      createConnection: () => {
        const connection = this.network.secure(443, address, host);
        link.streams.push(connection);
        return connection;
      },
    }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, forwarded(answer.headers));
      pipeline(answer, response, () => {});
    });
    link.streams.push(request.socket);
    upstream.on("error", () => request.socket.destroy());
    response.on("close", () => {
      this.links.delete(link);
      if (!response.writableFinished) upstream.destroy();
    });
    upstream.end();
  }
}
