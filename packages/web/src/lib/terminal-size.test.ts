import type { Terminal as XtermTerminal } from "@xterm/xterm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SharedTerminalSize } from "./terminal-size";

describe("the size of a terminal that several devices show", () => {
  let Terminal: new (options: object) => XtermTerminal;
  let term: XtermTerminal;
  let sent: object[];
  let room: { cols: number; rows: number } | null;
  let now: number;
  let size: SharedTerminalSize;

  beforeAll(async () => {
    vi.stubGlobal("self", globalThis);
    const xterm = await import("@xterm/xterm");
    Terminal = ("Terminal" in xterm ? xterm : (xterm as { default: typeof xterm }).default).Terminal;
    return () => vi.unstubAllGlobals();
  });
  beforeEach(() => {
    term = new Terminal({ cols: 80, rows: 24 });
    sent = [];
    room = { cols: 40, rows: 30 };
    now = 1_000_000;
    size = new SharedTerminalSize({
      term,
      room: () => room,
      send: (message) => sent.push(message),
      onOwner: () => undefined,
      now: () => now,
    });
  });
  const shown = () => [term.cols, term.rows];
  const snapshot = (owner?: "mine" | "other" | "free", cols = 120, rows = 40) =>
    size.snapshot(owner ? { status: "running", cols, rows, size: owner } : { status: "running" });

  it("is that of the Mac until the phone is used", () => {
    size.attached();
    snapshot("other");
    expect(shown()).toEqual([120, 40]);
    expect(sent).toEqual([]);
    size.used();
    expect(sent).toEqual([{ cols: 40, rows: 30, claim: true }]);
    // The screen changes with the output, not before the daemon says so.
    expect(shown()).toEqual([120, 40]);
    size.changed({ cols: 40, rows: 30, size: "mine" });
    expect(shown()).toEqual([40, 30]);
    // Every key counts as use, but there is nothing left to ask for.
    size.used();
    expect(sent).toHaveLength(1);
    size.changed({ cols: 120, rows: 40, size: "other" });
    expect(shown()).toEqual([120, 40]);
    expect(size.owner).toBe("other");
  });

  it("is taken right away by the device that just opened the terminal", () => {
    size.used();
    size.attached();
    expect(sent).toEqual([]);
    snapshot("other");
    expect(sent).toEqual([{ cols: 40, rows: 30, claim: true }]);
  });

  it("is not taken back by a device that only reconnects", () => {
    size.used();
    size.attached();
    snapshot("other");
    now += 10 * 60_000;
    size.detached();
    size.attached();
    snapshot("other");
    expect(sent).toHaveLength(1);
    // Brought to the front while the connection was down.
    size.detached();
    size.used();
    expect(sent).toHaveLength(1);
    size.attached();
    snapshot("other");
    expect(sent.at(-1)).toEqual({ cols: 40, rows: 30, claim: true });
  });

  it("stays with the device that took it when the other one reconnects soon after", () => {
    size.used();
    size.attached();
    snapshot("other");
    size.changed({ cols: 40, rows: 30, size: "mine" });
    size.used();
    size.changed({ cols: 120, rows: 40, size: "other" });
    size.detached();
    now += 5_000;
    size.attached();
    snapshot("other");
    expect(sent).toHaveLength(1);
  });

  it("goes to whoever shows the terminal when nobody uses it", () => {
    size.attached();
    snapshot("free");
    expect(sent).toEqual([{ cols: 40, rows: 30, claim: false }]);
    size.changed({ cols: 40, rows: 30, size: "mine" });
    size.changed({ cols: 40, rows: 30, size: "free" });
    expect(sent).toHaveLength(2);
  });

  it("follows the window of the device that sets it", () => {
    size.attached();
    snapshot("mine", 40, 30);
    expect(sent).toEqual([]);
    room = { cols: 60, rows: 30 };
    size.roomChanged();
    size.roomChanged();
    expect(sent).toEqual([{ cols: 60, rows: 30, claim: false }]);
    room = null;
    size.roomChanged();
    room = { cols: 900, rows: 300 };
    size.roomChanged();
    expect(sent.at(-1)).toEqual({ cols: 400, rows: 160, claim: false });
    size.changed({ cols: 90, rows: 30, size: "other" });
    room = { cols: 50, rows: 30 };
    size.roomChanged();
    expect(sent).toHaveLength(2);
    expect(shown()).toEqual([90, 30]);
  });

  it("keeps up with a window that changed while the size was asked for", () => {
    size.attached();
    snapshot("other");
    size.used();
    room = { cols: 40, rows: 12 };
    size.roomChanged();
    size.changed({ cols: 40, rows: 30, size: "mine" });
    expect(sent.at(-1)).toEqual({ cols: 40, rows: 12, claim: false });
    size.changed({ cols: 40, rows: 12, size: "mine" });
    expect(sent).toHaveLength(2);
  });

  it("is each device's own once the program has ended, and before there is one", () => {
    size.roomChanged();
    expect(shown()).toEqual([40, 30]);
    size.attached();
    snapshot("other");
    size.ended();
    expect(shown()).toEqual([40, 30]);
    room = { cols: 50, rows: 30 };
    size.roomChanged();
    expect(shown()).toEqual([50, 30]);
    expect(sent).toEqual([]);
  });

  it("is that of the last device to resize with a daemon that does not say whose it is", () => {
    size.attached();
    snapshot();
    expect(shown()).toEqual([40, 30]);
    expect(sent).toEqual([{ cols: 40, rows: 30 }]);
    expect(size.owner).toBeNull();
    expect(size.accepts("\x1b[?1;2c")).toBe(true);
  });

  it("decides which device answers the program", async () => {
    const answers: string[] = [];
    term.onData((data) => answers.push(data));
    const ask = "\x1b[c\x1b[>c\x1b[6n\x1b[5n\x1b[?25$p\x1bP$qm\x1b\\\x1b[?1004h";
    await new Promise<void>((resolve) => term.write(ask, resolve));
    expect(answers.length).toBeGreaterThanOrEqual(6);
    answers.push("\x1b]11;rgb:0d0d/0d0d/0f0f\x1b\\", "\x1b]4;1;rgb:ff/00/00\x07", "\x1b[I", "\x1b[O");

    size.attached();
    expect(answers.filter((data) => size.accepts(data))).toEqual([]);
    snapshot("other");
    expect(answers.filter((data) => size.accepts(data))).toEqual([]);
    for (const typed of ["a", "ls -l\r", "\x1b", "\x1b[A", "\x1bOP", "\x1b[200~c\x1b[201~", "\x1b[3~"]) {
      expect(size.accepts(typed)).toBe(true);
    }
    snapshot("mine");
    expect(answers.every((data) => size.accepts(data))).toBe(true);
  });
});
