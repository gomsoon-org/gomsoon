import type { RTCDataChannel, RTCIceCandidate, RTCPeerConnection, RTCSessionDescription } from "werift";

/**
 * Messages between two team computers, whole and in order. Nothing says when one
 * has left or arrived, and the channel does not queue without bound: it closes
 * when a message is sent while more than 8 MiB of earlier ones are still unsent,
 * or when that much arrives before anyone listens. So a caller that sends much
 * has to pace itself: each side has the other acknowledge what it sent, and
 * keeps at most MAX_MESSAGE_BYTES unacknowledged. A message is at most that
 * large, so one of the largest size waits for the one before it.
 */
export type TeamChannel = {
  send: (data: Uint8Array) => void;
  close: () => void;
  onFrame: (fn: (data: Uint8Array) => void) => void;
};

export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** Well under what one data channel message may hold. */
const PIECE_BYTES = 16 * 1024;
/** With one more message on top, still within what the data channel itself will buffer. */
const MAX_UNSENT_BYTES = 8 * 1024 * 1024;

export type PeerCommand =
  | { op: "open"; id: string; offer: boolean; stun: string[] }
  | { op: "description"; id: string; type: "offer" | "answer"; sdp: string }
  | { op: "candidate"; id: string; candidate: string; sdpMid: string; sdpMLineIndex: number }
  | { op: "send"; id: string; data: Uint8Array }
  | { op: "close"; id: string };

/** `local` and `remote` are the kinds of the two candidates in use. */
export type PeerEvent =
  | { ev: "description"; id: string; type: "offer" | "answer"; sdp: string }
  | { ev: "candidate"; id: string; candidate: string; sdpMid: string; sdpMLineIndex: number }
  | { ev: "open"; id: string; local: string; remote: string }
  | { ev: "route"; id: string; local: string; remote: string }
  | { ev: "frame"; id: string; data: Uint8Array }
  | { ev: "closed"; id: string };

export interface PeerEngine {
  send(command: PeerCommand): void;
  onEvent(listener: (event: PeerEvent) => void): () => void;
}

interface Session {
  connection: RTCPeerConnection;
  channel?: RTCDataChannel;
  /** Commands for one connection run in the order they came. */
  work: Promise<unknown>;
  pieces: Uint8Array[];
  size: number;
}

/** The same ordered framing and negotiation for a live peer and the in-memory network. */
export function servePeer(
  connect: (stun: string[]) => RTCPeerConnection,
): PeerEngine & { close(): void } {
  const listeners = new Set<(event: PeerEvent) => void>();
  const post = (event: PeerEvent) => listeners.forEach((listener) => listener(event));
  let closed = false;
  const sessions = new Map<string, Session>();

  const end = (id: string, session: Session): void => {
    if (sessions.get(id) !== session) return;
    sessions.delete(id);
    session.channel?.close();
    void session.connection.close();
    post({ ev: "closed", id });
  };

  const wire = (id: string, session: Session, channel: RTCDataChannel): void => {
    session.channel = channel;
    channel.binaryType = "arraybuffer";
    const report = (ev: "open" | "route") => {
      if (sessions.get(id) !== session) return;
      const pair = session.connection.sctp?.transport.iceTransport.connection.nominated;
      post({ ev, id, local: pair?.localCandidate.type ?? "", remote: pair?.remoteCandidate.type ?? "" });
    };
    channel.onopen = () => {
      session.connection.oniceconnectionstatechange = () => report("route");
      report("open");
    };
    channel.onclose = () => end(id, session);
    channel.onmessage = ({ data }) => {
      if (sessions.get(id) !== session) return;
      if (!(data instanceof ArrayBuffer)) return end(id, session);
      const piece = new Uint8Array(data);
      session.size += piece.byteLength - 1;
      if (piece.byteLength < 1 || session.size > MAX_MESSAGE_BYTES) return end(id, session);
      session.pieces.push(piece.subarray(1));
      if (piece[0] !== 1) return;
      const message = new Uint8Array(session.size);
      let at = 0;
      for (const part of session.pieces) {
        message.set(part, at);
        at += part.byteLength;
      }
      session.pieces = [];
      session.size = 0;
      post({ ev: "frame", id, data: message });
    };
  };

  const send = (id: string, session: Session, data: Uint8Array): void => {
    const { channel } = session;
    if (channel?.readyState !== "open") return;
    if (data.byteLength > MAX_MESSAGE_BYTES || channel.bufferedAmount > MAX_UNSENT_BYTES) return end(id, session);
    let at = 0;
    try {
      do {
        const part = data.subarray(at, at + PIECE_BYTES);
        at += part.byteLength;
        const piece = Buffer.allocUnsafe(part.byteLength + 1);
        piece[0] = at >= data.byteLength ? 1 : 0;
        piece.set(part, 1);
        channel.send(piece);
      } while (at < data.byteLength);
    } catch {
      // The other side holds part of a message, and the next one would be read as the rest of it.
      end(id, session);
    }
  };

  const describe = async (id: string, session: Session, description: RTCSessionDescription) => {
    const { connection } = session;
    // Candidates come only after the description they belong to.
    const early: RTCIceCandidate[] = [];
    // ICE foundations are opaque identifiers. Give each one a decimal label for the signaling server.
    const foundations = new Map<string, number>();
    const tell = ({ candidate }: RTCIceCandidate) => {
      if (sessions.get(id) !== session) return;
      candidate = candidate.replace(/^candidate:(\S+)/, (_, foundation: string) => {
        if (!foundations.has(foundation)) foundations.set(foundation, foundations.size + 1);
        return `candidate:${foundations.get(foundation)}`;
      });
      post({ ev: "candidate", id, candidate, sdpMid: "0", sdpMLineIndex: 0 });
    };
    let described = false;
    connection.onicecandidate = ({ candidate }) => {
      if (!candidate?.candidate) return;
      if (described) tell(candidate);
      else early.push(candidate);
    };
    const { type } = description;
    if (type !== "offer" && type !== "answer") throw new Error("Unexpected SDP type");
    await connection.setLocalDescription({ type, sdp: description.sdp });
    if (sessions.get(id) !== session) return;
    // Only the origin address and unused media stream declaration differ from
    // the signaling server's data-only dialect. Leave ICE and DTLS untouched.
    const sdp = description.sdp
      .replace(/^(o=- \d+ \d+ IN IP4 )0\.0\.0\.0$/m, "$1127.0.0.1")
      .replace(/^a=msid-semantic:WMS \*$/m, "a=msid-semantic: WMS");
    post({ ev: "description", id, type, sdp });
    described = true;
    early.forEach(tell);
  };

  const open = (id: string, offer: boolean, stun: string[]) => {
    const connection = connect(stun);
    const session: Session = { connection, work: Promise.resolve(), pieces: [], size: 0 };
    sessions.set(id, session);
    connection.onconnectionstatechange = () => {
      // "disconnected" can recover by itself.
      if (connection.connectionState === "failed" || connection.connectionState === "closed") end(id, session);
    };
    if (offer) {
      wire(id, session, connection.createDataChannel("team"));
      session.work = connection.createOffer().then((description) => describe(id, session, description)).catch(() => end(id, session));
    } else {
      connection.ondatachannel = ({ channel }) => {
        if (!session.channel) wire(id, session, channel);
      };
    }
  };

  const handle = (command: PeerCommand) => {
    if (closed) return;
    if (command.op === "open") {
      if (sessions.has(command.id)) return;
      try {
        open(command.id, command.offer, command.stun);
      } catch {
        const session = sessions.get(command.id);
        if (session) end(command.id, session);
        else post({ ev: "closed", id: command.id });
      }
      return;
    }
    const session = sessions.get(command.id);
    if (!session) return;
    if (command.op === "close") return end(command.id, session);
    if (command.op === "send") return send(command.id, session, command.data);
    session.work = session.work
      .then(async () => {
        if (sessions.get(command.id) !== session) return;
        const { connection } = session;
        if (command.op === "candidate") {
          const { candidate, sdpMid, sdpMLineIndex } = command;
          await connection.addIceCandidate({ candidate, sdpMid, sdpMLineIndex });
          return;
        }
        await connection.setRemoteDescription({ type: command.type, sdp: command.sdp });
        if (command.type === "offer") await describe(command.id, session, await connection.createAnswer());
      })
      .catch(() => end(command.id, session));
  };

  return {
    send: handle,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      for (const [id, session] of sessions) end(id, session);
      listeners.clear();
    },
  };
}
