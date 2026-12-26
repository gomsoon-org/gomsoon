/**
 * The team window's page on a network that is only memory: what WebRTC would
 * do, without any connection leaving the test. Used by the team tests alone.
 */
import { randomBytes, randomInt } from "node:crypto";
import { servePeer, type PeerCommand, type PeerEngine, type PeerEvent } from "./transport.js";

/**
 * Two computers' WebRTC, in memory. As with the real one, a connection opens only
 * when each side's certificate is the one the other side was told to expect.
 * Everything above it, down to the page's own code, is the real thing.
 */
export class Network {
  route: [string, string] = ["host", "host"];
  blocked = false;
  /** The certificate of someone who sits between, ending both connections and passing frames on. */
  between: string | undefined;
  readonly connections: Connection[] = [];
  /** Everything that went over a data channel. */
  readonly carried: Buffer[] = [];
  /** How many more pieces a data channel takes before it throws. */
  room = Infinity;

  connect = (): RTCPeerConnection => {
    const connection = new Connection(this);
    this.connections.push(connection);
    return connection as unknown as RTCPeerConnection;
  };

  settle(): void {
    for (const a of this.connections) {
      const b = this.connections.find((other) => other !== a && other.session === a.remote?.session);
      if (a.pair || a.state !== "new" || !a.offers || !a.local || !b?.local || b.state !== "new") continue;
      if (b.remote?.session !== a.session) continue;
      const trusted = (seen: string, real: string) => seen === real || seen === this.between;
      const ok = !this.blocked && trusted(a.remote!.print, b.print) && trusted(b.remote!.print, a.print);
      a.pair = b;
      b.pair = a;
      setImmediate(() => {
        if (!ok) return [a, b].forEach((side) => side.become("failed"));
        const near = a.channel!;
        const far = new Channel(this);
        near.other = far;
        far.other = near;
        b.channel = far;
        [a, b].forEach((side) => side.become("connected"));
        b.ondatachannel?.({ channel: far });
        for (const channel of [near, far]) channel.open();
      });
    }
  }

  reroute(kind: string): void {
    this.route = [kind, "host"];
    for (const connection of this.connections) connection.sctp.transport.iceTransport.onselectedcandidatepairchange?.();
  }
}

class Channel {
  binaryType = "blob";
  readyState = "connecting";
  bufferedAmount = 0;
  other: Channel | undefined;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
  constructor(private readonly net: Network) {}
  open(): void {
    this.readyState = "open";
    this.onopen?.();
  }
  send(data: Uint8Array): void {
    if (this.readyState !== "open") throw new Error("InvalidStateError");
    if (data.byteLength > 256 * 1024) throw new Error("Message too large for the channel");
    if (this.net.room-- <= 0) throw new Error("OperationError");
    const copy = new Uint8Array(data);
    this.net.carried.push(Buffer.from(copy));
    // Unsent until the other side has it, which is never within the same task.
    this.bufferedAmount += copy.byteLength;
    setImmediate(() => {
      this.bufferedAmount -= copy.byteLength;
      if (this.other?.readyState === "open") this.other.onmessage?.({ data: copy.buffer });
    });
  }
  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    setImmediate(() => {
      this.onclose?.();
      this.other?.close();
    });
  }
}

class Connection {
  readonly session = String(randomInt(1, 2 ** 47));
  readonly print = [...randomBytes(32)].map((byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join(":");
  local: true | undefined;
  remote: { session: string; print: string } | undefined;
  offers = false;
  state = "new";
  connectionState = "new";
  pair: Connection | undefined;
  channel: Channel | undefined;
  onicecandidate: ((event: { candidate: object | null }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((event: { channel: Channel }) => void) | null = null;
  readonly sctp = { transport: { iceTransport: { onselectedcandidatepairchange: null as null | (() => void) } } };
  constructor(private readonly net: Network) {}

  createDataChannel(): Channel {
    this.offers = true;
    return (this.channel = new Channel(this.net));
  }
  private description(type: "offer" | "answer") {
    const sdp = [
      "v=0", `o=- ${this.session} 2 IN IP4 127.0.0.1`, "s=-", "t=0 0", "a=group:BUNDLE 0", "a=extmap-allow-mixed",
      "a=msid-semantic: WMS", "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "c=IN IP4 0.0.0.0",
      "a=ice-ufrag:abcd", `a=ice-pwd:${"p".repeat(24)}`, "a=ice-options:trickle", `a=fingerprint:sha-256 ${this.print}`,
      `a=setup:${type === "offer" ? "actpass" : "active"}`, "a=mid:0", "a=sctp-port:5000",
      "a=max-message-size:262144", "",
    ].join("\r\n");
    return { type, sdp };
  }
  async createOffer() { return this.description("offer"); }
  async createAnswer() { return this.description("answer"); }
  async setLocalDescription(): Promise<void> {
    this.local = true;
    setImmediate(() => this.onicecandidate?.({
      candidate: { candidate: "candidate:1 1 udp 2130706431 127.0.0.1 50000 typ host", sdpMid: "0", sdpMLineIndex: 0 },
    }));
    this.net.settle();
  }
  async setRemoteDescription({ sdp }: { sdp: string }): Promise<void> {
    this.remote = {
      session: /^o=- (\d+) /m.exec(sdp)![1]!,
      print: /^a=fingerprint:sha-256 (\S+)/m.exec(sdp)![1]!,
    };
    this.net.settle();
  }
  async addIceCandidate(): Promise<void> {
    if (!this.remote) throw new Error("InvalidStateError");
  }
  async getStats() {
    const [local, remote] = this.net.route;
    return new Map<string, object>([
      ["T", { id: "T", type: "transport", selectedCandidatePairId: "P" }],
      ["P", { id: "P", type: "candidate-pair", localCandidateId: "L", remoteCandidateId: "R" }],
      ["L", { id: "L", type: "local-candidate", candidateType: local }],
      ["R", { id: "R", type: "remote-candidate", candidateType: remote }],
    ]);
  }
  become(state: string): void {
    if (this.state === "closed") return;
    this.state = this.connectionState = state;
    this.onconnectionstatechange?.();
  }
  close(): void {
    if (this.state === "closed") return;
    this.state = this.connectionState = "closed";
    this.channel?.close();
  }
}

/** The page's code, reached the way the app reaches it, with the messages copied as between processes. */
export function page(net: Network) {
  const listeners = new Set<(event: PeerEvent) => void>();
  let command: (command: PeerCommand) => void = () => {};
  servePeer({
    post: (event) => {
      const copy = structuredClone(event);
      queueMicrotask(() => listeners.forEach((listener) => listener(copy)));
    },
    onCommand: (listener) => { command = listener; },
  }, net.connect);
  const commands: PeerCommand[] = [];
  const engine: PeerEngine = {
    send: (sent) => {
      const copy = structuredClone(sent);
      commands.push(copy);
      queueMicrotask(() => command(copy));
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { engine, commands };
}
