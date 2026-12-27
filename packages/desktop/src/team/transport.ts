/**
 * The page's side of a team connection: WebRTC and nothing else. It decides
 * nothing about who is at the other end. The hidden window loads this file as it
 * is compiled, so it can import types only.
 */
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

export interface PeerBridge {
  post(event: PeerEvent): void;
  onCommand(listener: (command: PeerCommand) => void): void;
}

/** The same two directions, as the main process sees them. */
export interface PeerEngine {
  send(command: PeerCommand): void;
  onEvent(listener: (event: PeerEvent) => void): () => void;
}

interface Session {
  connection: RTCPeerConnection;
  channel?: RTCDataChannel;
  /** Commands for one connection run in the order they came. */
  work: Promise<unknown>;
  /** What is told after the channel has opened keeps that order. */
  told: Promise<unknown>;
  pieces: Uint8Array[];
  size: number;
}

/** The kinds of the candidates that carry this connection now; empty when it does not say. */
async function route(connection: RTCPeerConnection): Promise<{ local: string; remote: string }> {
  const stats = new Map<string, Record<string, string>>();
  (await connection.getStats()).forEach((value: Record<string, string>, id: string) => stats.set(id, value));
  const transport = [...stats.values()].find((item) => item["type"] === "transport" && item["selectedCandidatePairId"]);
  const pair = stats.get(transport?.["selectedCandidatePairId"] ?? "");
  return {
    local: stats.get(pair?.["localCandidateId"] ?? "")?.["candidateType"] ?? "",
    remote: stats.get(pair?.["remoteCandidateId"] ?? "")?.["candidateType"] ?? "",
  };
}

export function servePeer(
  bridge: PeerBridge,
  connect: (config: RTCConfiguration) => RTCPeerConnection = (config) => new RTCPeerConnection(config),
): void {
  const sessions = new Map<string, Session>();

  const end = (id: string): void => {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    session.channel?.close();
    session.connection.close();
    bridge.post({ ev: "closed", id });
  };

  const wire = (id: string, session: Session, channel: RTCDataChannel): void => {
    session.channel = channel;
    channel.binaryType = "arraybuffer";
    const report = (ev: "open" | "route") => {
      session.told = session.told
        .then(async () => {
          const now = await route(session.connection);
          if (sessions.has(id)) bridge.post({ ev, id, ...now });
        })
        .catch(() => end(id));
    };
    channel.onopen = () => {
      report("open");
      const ice = session.connection.sctp?.transport.iceTransport;
      if (ice) ice.onselectedcandidatepairchange = () => report("route");
    };
    channel.onclose = () => end(id);
    channel.onmessage = ({ data }) => {
      const piece = new Uint8Array(data as ArrayBuffer);
      session.size += piece.byteLength - 1;
      if (piece.byteLength < 1 || session.size > MAX_MESSAGE_BYTES) return end(id);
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
      session.told = session.told.then(() => bridge.post({ ev: "frame", id, data: message }));
    };
  };

  const send = (id: string, session: Session, data: Uint8Array): void => {
    const { channel } = session;
    if (channel?.readyState !== "open") return;
    if (data.byteLength > MAX_MESSAGE_BYTES || channel.bufferedAmount > MAX_UNSENT_BYTES) return end(id);
    let at = 0;
    try {
      do {
        const part = data.subarray(at, at + PIECE_BYTES);
        at += part.byteLength;
        const piece = new Uint8Array(part.byteLength + 1);
        piece[0] = at >= data.byteLength ? 1 : 0;
        piece.set(part, 1);
        channel.send(piece);
      } while (at < data.byteLength);
    } catch {
      // The other side holds part of a message, and the next one would be read as the rest of it.
      end(id);
    }
  };

  const describe = async (id: string, session: Session, description: RTCSessionDescriptionInit) => {
    const { connection } = session;
    // Candidates come only after the description they belong to.
    const early: RTCIceCandidate[] = [];
    const tell = ({ candidate, sdpMid, sdpMLineIndex }: RTCIceCandidate) =>
      bridge.post({ ev: "candidate", id, candidate, sdpMid: sdpMid!, sdpMLineIndex: sdpMLineIndex! });
    let described = false;
    connection.onicecandidate = ({ candidate }) => {
      if (!candidate?.candidate) return;
      if (described) tell(candidate);
      else early.push(candidate);
    };
    await connection.setLocalDescription(description);
    bridge.post({ ev: "description", id, type: description.type as "offer" | "answer", sdp: description.sdp! });
    described = true;
    early.forEach(tell);
  };

  const open = async (id: string, offer: boolean, stun: string[]) => {
    const connection = connect({ iceServers: stun.length ? [{ urls: stun }] : [] });
    const session: Session = { connection, work: Promise.resolve(), told: Promise.resolve(), pieces: [], size: 0 };
    sessions.set(id, session);
    connection.onconnectionstatechange = () => {
      // "disconnected" can recover by itself.
      if (connection.connectionState === "failed" || connection.connectionState === "closed") end(id);
    };
    if (offer) {
      wire(id, session, connection.createDataChannel("team"));
      session.work = connection.createOffer().then((description) => describe(id, session, description)).catch(() => end(id));
    } else {
      connection.ondatachannel = ({ channel }) => {
        if (!session.channel) wire(id, session, channel);
      };
    }
  };

  bridge.onCommand((command) => {
    if (command.op === "open") {
      void open(command.id, command.offer, command.stun).catch(() => end(command.id));
      return;
    }
    const session = sessions.get(command.id);
    if (!session) return;
    if (command.op === "close") return end(command.id);
    if (command.op === "send") return send(command.id, session, command.data);
    session.work = session.work
      .then(async () => {
        const { connection } = session;
        if (command.op === "candidate") {
          const { candidate, sdpMid, sdpMLineIndex } = command;
          await connection.addIceCandidate({ candidate, sdpMid, sdpMLineIndex });
          return;
        }
        await connection.setRemoteDescription({ type: command.type, sdp: command.sdp });
        if (command.type === "offer") await describe(command.id, session, await connection.createAnswer());
      })
      .catch(() => end(command.id));
  });
}

const bridge = (globalThis as { gomsoonTeamPeer?: PeerBridge }).gomsoonTeamPeer;
if (bridge) servePeer(bridge);
