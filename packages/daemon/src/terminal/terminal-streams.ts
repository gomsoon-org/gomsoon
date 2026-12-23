import type { RemoteClientFrame, WsClientMessage } from "@gomsoon/protocol";
import type { PtyTerminalManager } from "./pty-manager.js";

/** New output a paired device may have in flight before it must acknowledge some of it. */
export const REMOTE_TERMINAL_WINDOW_CHARS = 64_000;

/**
 * A paired device drops a connection that completes no message for a while, so on a slow link
 * a long history must arrive in several messages.
 */
const REMOTE_HISTORY_PIECE_CHARS = 16_000;

type TerminalClientMessage = WsClientMessage | Extract<RemoteClientFrame, { type: "terminal_ack" }>;

interface AttachedTerminal {
  unsubscribe: () => void;
  /** Counted apart from output, so a long history does not use up the window. */
  unackedSnapshot: number;
  unacked: number;
  /** Output was skipped; the client gets a fresh snapshot once it has caught up. */
  behind: boolean;
}

/** The terminals one client is watching. Without `windowChars`, output is sent as it arrives. */
export class TerminalStreams {
  private readonly attached = new Map<string, AttachedTerminal>();
  private readonly windowChars: number;

  constructor(
    private readonly manager: PtyTerminalManager,
    private readonly send: (message: Record<string, unknown>) => void,
    options: { windowChars?: number } = {},
  ) {
    this.windowChars = options.windowChars ?? Infinity;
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
        this.manager.resize(message.terminalId, message.cols, message.rows);
        return;
      case "terminal_ack":
        this.acknowledge(message.terminalId, message.chars);
    }
  }

  dispose(): void {
    for (const stream of this.attached.values()) stream.unsubscribe();
    this.attached.clear();
  }

  private attach(terminalId: string): void {
    this.detach(terminalId);
    const stream: AttachedTerminal = {
      unsubscribe: () => undefined,
      unackedSnapshot: 0,
      unacked: 0,
      behind: false,
    };
    if (!this.sendSnapshot(terminalId, stream)) return;
    stream.unsubscribe = this.manager.subscribe(terminalId, {
      onData: (data) => {
        if (stream.behind || stream.unacked + data.length > this.windowChars) {
          stream.behind = true;
          return;
        }
        stream.unacked += data.length;
        this.send({ type: "terminal_output", terminalId, data });
      },
      onExit: ({ exitCode, signal }) => {
        // The pending snapshot already carries the exit code.
        if (stream.behind) return;
        this.send({ type: "terminal_exit", terminalId, exitCode, signal });
      },
    });
    this.attached.set(terminalId, stream);
    // Only here: a repaint larger than the window would otherwise cause the next snapshot, forever.
    this.manager.redrawIfCut(terminalId);
  }

  private detach(terminalId: string): void {
    this.attached.get(terminalId)?.unsubscribe();
    this.attached.delete(terminalId);
  }

  private acknowledge(terminalId: string, chars: number): void {
    const stream = this.attached.get(terminalId);
    if (!stream) return;
    const ofSnapshot = Math.min(chars, stream.unackedSnapshot);
    stream.unackedSnapshot -= ofSnapshot;
    stream.unacked = Math.max(0, stream.unacked - (chars - ofSnapshot));
    if (stream.behind && stream.unackedSnapshot === 0 && stream.unacked === 0) {
      stream.behind = false;
      this.sendSnapshot(terminalId, stream);
    }
  }

  private sendSnapshot(terminalId: string, stream: AttachedTerminal): boolean {
    const snapshot = this.manager.getSnapshot(terminalId);
    if (!snapshot) return false;
    // Never cut the history: full-screen programs redraw only what changed since their last full draw.
    stream.unackedSnapshot = snapshot.data.length;
    const [first = "", ...rest] =
      this.windowChars === Infinity ? [snapshot.data] : splitText(snapshot.data);
    this.send({ type: "terminal_snapshot", terminalId, ...snapshot, data: first });
    for (const data of rest) this.send({ type: "terminal_output", terminalId, data, replay: true });
    return true;
  }
}

function splitText(text: string): string[] {
  const pieces: string[] = [];
  for (let start = 0; start < text.length; ) {
    let end = start + REMOTE_HISTORY_PIECE_CHARS;
    // Keep both halves of an emoji in one message.
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end -= 1;
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
}
