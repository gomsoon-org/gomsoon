import type { RemoteClientFrame, WsClientMessage } from "@gomsoon/protocol";
import type { PtyTerminalManager, TerminalView } from "./pty-manager.js";

/**
 * Output a paired device may have in flight before it must acknowledge some of it. Other messages,
 * such as a chat, wait behind it, so it is about two seconds on a 16 KB/s link.
 */
export const REMOTE_TERMINAL_WINDOW_CHARS = 32_000;
/** How long a paired device that lost its connection keeps the size of its terminals. */
export const REMOTE_SIZE_GRACE_MS = 60_000;

/**
 * A paired device drops a connection that completes no message for a while, so on a slow link
 * a long history must arrive in several messages.
 */
const REMOTE_PIECE_CHARS = 16_000;
/** Further behind than this, a client skips to the newest output. */
const MAX_BEHIND_CHARS = 256_000;
/** What it gets of the output before that point. */
const SKIP_TAIL_CHARS = 32_000;

type TerminalClientMessage = WsClientMessage | Extract<RemoteClientFrame, { type: "terminal_ack" }>;

interface TerminalStreamsOptions {
  /** Names the client, and stays the same when a paired device reconnects. */
  client: string;
  /** Without it, output is sent as it arrives. */
  windowChars?: number;
  graceMs?: number;
}

interface AttachedTerminal {
  unsubscribe: () => void;
  /** The position up to which the client was sent the output. */
  sent: number;
  /** Output before this position was printed earlier, so its queries must not be answered. */
  replayEnd: number;
  unacked: number;
  /** Size changes that wait for the output before them. */
  sizes: Array<{ at: number; message: Record<string, unknown> }>;
  exit?: Record<string, unknown>;
  /**
   * After a skip the program has to repaint, once the client has caught up. If the repaint makes
   * the client skip again, asking for more of them would never end.
   */
  repaint: "none" | "due" | "asked" | "too-large";
}

/** The terminals one client is watching. */
export class TerminalStreams {
  private readonly attached = new Map<string, AttachedTerminal>();
  private readonly client: string;
  private readonly windowChars: number;
  private readonly pieceChars: number;
  private readonly graceMs: number;

  constructor(
    private readonly manager: PtyTerminalManager,
    private readonly send: (message: Record<string, unknown>) => void,
    options: TerminalStreamsOptions,
  ) {
    this.client = options.client;
    this.windowChars = options.windowChars ?? Infinity;
    this.pieceChars = options.windowChars === undefined ? Infinity : REMOTE_PIECE_CHARS;
    this.graceMs = options.graceMs ?? 0;
  }

  handle(message: TerminalClientMessage): void {
    switch (message.type) {
      case "terminal_attach":
        this.attach(message.terminalId);
        return;
      case "terminal_detach":
        this.detach(message.terminalId);
        return;
      case "terminal_input":
        this.manager.write(message.terminalId, message.data);
        return;
      case "terminal_resize":
        // A client that does not show the terminal could not give the size back.
        if (!this.attached.has(message.terminalId)) return;
        this.manager.resize(message.terminalId, message.cols, message.rows, {
          client: this.client,
          take: message.claim !== false,
        });
        return;
      case "terminal_ack":
        this.acknowledge(message.terminalId, message.chars);
    }
  }

  dispose(): void {
    for (const id of [...this.attached.keys()]) this.detach(id, this.graceMs);
  }

  private attach(terminalId: string): void {
    const view = this.manager.view(terminalId);
    // Entered before the old one leaves, so that attaching again does not give the size away.
    this.manager.enter(terminalId, this.client);
    this.detach(terminalId);
    if (!view) return;
    const stream: AttachedTerminal = {
      unsubscribe: () => undefined,
      sent: 0,
      replayEnd: 0,
      unacked: 0,
      sizes: [],
      repaint: "none",
    };
    this.attached.set(terminalId, stream);
    this.sendSnapshot(terminalId, stream, view);
    this.pump(terminalId, stream);
    stream.unsubscribe = this.manager.subscribe(terminalId, {
      onData: (data) => this.pump(terminalId, stream, data),
      onExit: ({ exitCode, signal }) => {
        stream.exit = { type: "terminal_exit", terminalId, exitCode, signal };
        this.pump(terminalId, stream);
      },
      onSize: () => {
        const { end, ...size } = this.sizeOf(this.manager.view(terminalId)!);
        // Dragging a window makes many. Only the last one at the same place matters.
        if (stream.sizes.at(-1)?.at === end) stream.sizes.pop();
        stream.sizes.push({ at: end, message: { type: "terminal_size", terminalId, ...size } });
        this.pump(terminalId, stream);
      },
    });
    this.manager.redrawIfCut(terminalId);
  }

  private detach(terminalId: string, graceMs = 0): void {
    const stream = this.attached.get(terminalId);
    if (!stream) return;
    stream.unsubscribe();
    this.attached.delete(terminalId);
    this.manager.leave(terminalId, this.client, graceMs);
  }

  private acknowledge(terminalId: string, chars: number): void {
    const stream = this.attached.get(terminalId);
    if (!stream) return;
    stream.unacked = Math.max(0, stream.unacked - chars);
    this.pump(terminalId, stream);
    if (stream.unacked > 0) return;
    if (stream.repaint === "due") {
      stream.repaint = "asked";
      this.manager.redrawIfCut(terminalId);
    } else {
      stream.repaint = "none";
    }
  }

  /** Sends what the window has room for. `latest` is the output that just arrived. */
  private pump(terminalId: string, stream: AttachedTerminal, latest?: string): void {
    for (;;) {
      while (stream.sizes[0] && stream.sizes[0].at <= stream.sent) {
        this.send(stream.sizes.shift()!.message);
      }
      const room = Math.min(this.windowChars - stream.unacked, this.pieceChars);
      if (room <= 0) return;
      const end = this.manager.endOf(terminalId);
      const behind = end - stream.sent;
      if (behind <= 0) break;
      if (behind > MAX_BEHIND_CHARS && this.windowChars !== Infinity) {
        stream.repaint =
          stream.repaint === "asked" || stream.repaint === "too-large" ? "too-large" : "due";
        this.sendSnapshot(terminalId, stream, this.manager.view(terminalId, SKIP_TAIL_CHARS)!);
        continue;
      }
      const replay = stream.sent < stream.replayEnd;
      const until = Math.min(stream.sizes[0]?.at ?? end, replay ? stream.replayEnd : end);
      const max = Math.min(room, until - stream.sent);
      const data =
        latest?.length === behind && behind <= max
          ? latest
          : this.manager.read(terminalId, stream.sent, max);
      if (data === null) return;
      stream.sent += data.length;
      stream.unacked += data.length;
      this.send({ type: "terminal_output", terminalId, data, ...(replay ? { replay } : {}) });
    }
    if (stream.exit) {
      this.send(stream.exit);
      stream.exit = undefined;
    }
  }

  /** Starts the client's screen over from `view`; `pump` sends the rest of it. */
  private sendSnapshot(terminalId: string, stream: AttachedTerminal, view: TerminalView): void {
    const room = Math.min(this.windowChars - stream.unacked, this.pieceChars);
    // Never cut the history: full-screen programs redraw only what changed since their last full draw.
    const first = this.manager.read(terminalId, view.start, room) ?? "";
    const { end, ...size } = this.sizeOf(view);
    const data = view.prefix + first;
    stream.sent = view.start + first.length;
    stream.replayEnd = end;
    stream.sizes = [];
    stream.unacked += data.length;
    const { status, exitCode } = view;
    this.send({ type: "terminal_snapshot", terminalId, status, exitCode, ...size, data });
  }

  private sizeOf({ cols, rows, sizeOwner, status, end }: TerminalView) {
    // An ended program cannot redraw, so each client shows what it left in its own size.
    const mine = sizeOwner === this.client || status === "exited";
    const size = mine ? "mine" : sizeOwner === null ? "free" : "other";
    return { cols, rows, size, end };
  }
}
