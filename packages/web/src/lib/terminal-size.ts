import type { TerminalSizeOwner } from "../api";

interface Size {
  cols: number;
  rows: number;
}

/** What the daemon accepts. A pane smaller than the least is hidden or being laid out. */
const MIN: Size = { cols: 20, rows: 5 };
const MAX: Size = { cols: 400, rows: 160 };

/** Someone who used this device this long ago, and has not got the size yet, still wants it. */
const STILL_IN_USE_MS = 60_000;

/** Reports xterm sends by itself: answers to a program's questions, and focus changes. */
const REPORTS =
  /^(?:\x1b\[[?>]?[\d;]*(?:[cnRt]|\$y)|\x1b\](?:4|1[0-2]);[^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\|\x1b\[[IO])+$/;

interface Options {
  term: Size & { resize(cols: number, rows: number): void };
  room: () => Size | null;
  send: (message: Size & { claim?: boolean }) => void;
  onOwner: (owner: TerminalSizeOwner | null) => void;
  now?: () => number;
}

/**
 * A program draws for one size, so all devices that show its terminal share it. It is that of the
 * device in use. The daemon keeps track of whose it is; this is the side of one device. Call
 * `snapshot`, `changed` and `ended` at their place in the output, not when the message arrives.
 */
export class SharedTerminalSize {
  /** Null before the daemon has said, and with one that does not say. */
  owner: TerminalSizeOwner | null = null;
  private state: "detached" | "attached" | "unshared" | "shared" | "ended" = "detached";
  private usedAt = -Infinity;
  private asked: Size | null = null;
  private readonly now: () => number;

  constructor(private readonly options: Options) {
    this.now = options.now ?? Date.now;
  }

  attached(): void {
    this.state = "attached";
  }

  /** The connection is gone. Another device may well keep the size, so nothing changes here. */
  detached(): void {
    this.state = "detached";
  }

  /** The pane shows another terminal, or none. */
  forget(): void {
    this.state = "detached";
    this.setOwner(null);
    this.roomChanged();
  }

  snapshot(message: Partial<Size> & { status: "running" | "exited"; size?: TerminalSizeOwner }): void {
    const { cols, rows, size } = message;
    if (!cols || !rows || !size) {
      this.state = message.status === "exited" ? "ended" : "unshared";
      this.setOwner(null);
      this.roomChanged();
      return;
    }
    this.state = "shared";
    this.asked = null;
    this.changed({ cols, rows, size });
    if (size !== "mine" && this.now() - this.usedAt < STILL_IN_USE_MS) this.ask(true);
  }

  changed({ cols, rows, size }: Size & { size: TerminalSizeOwner }): void {
    if (this.state !== "shared") return;
    this.options.term.resize(cols, rows);
    if (size === "mine") {
      this.asked ??= { cols, rows };
      // From here on another device may take it, and a reconnect must not take it back.
      this.usedAt = -Infinity;
    } else {
      this.asked = null;
    }
    this.setOwner(size);
    // The pane may have changed since this size was asked for.
    if (size !== "other") this.ask(false);
  }

  /** The program cannot draw again, so what it left is shown in this device's own size. */
  ended(): void {
    this.state = "ended";
    this.setOwner(null);
    this.roomChanged();
  }

  /** The person looks at the terminal on this device: opened it, came back to it, or typed. */
  used(): void {
    if (this.state === "shared" && this.owner === "mine") return;
    this.usedAt = this.now();
    if (this.state === "shared") this.ask(true);
  }

  roomChanged(): void {
    if (this.state === "shared") {
      if (this.owner === "mine") this.ask(false);
      return;
    }
    if (this.state === "attached" || this.owner === "other") return;
    const room = this.room();
    if (!room) return;
    this.options.term.resize(room.cols, room.rows);
    if (this.state === "unshared") this.options.send(room);
  }

  /** False for what must not reach the program because another device answers it. */
  accepts(data: string): boolean {
    return this.owner === "mine" || this.state === "unshared" || !REPORTS.test(data);
  }

  private ask(claim: boolean): void {
    const room = this.room();
    if (!room) return;
    if (!claim && this.asked?.cols === room.cols && this.asked.rows === room.rows) return;
    this.asked = room;
    this.options.send({ ...room, claim });
  }

  /** The size that fits this device's pane, or null while it is hidden. */
  room(): Size | null {
    const room = this.options.room();
    if (!room || !(room.cols >= MIN.cols && room.rows >= MIN.rows)) return null;
    return { cols: Math.min(room.cols, MAX.cols), rows: Math.min(room.rows, MAX.rows) };
  }

  private setOwner(owner: TerminalSizeOwner | null): void {
    if (this.owner === owner) return;
    this.owner = owner;
    this.options.onOwner(owner);
  }
}
