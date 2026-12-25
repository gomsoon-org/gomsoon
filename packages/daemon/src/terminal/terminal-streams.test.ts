import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PtyTerminalManager } from "./pty-manager.js";
import { TerminalStreams } from "./terminal-streams.js";

/** The program in the terminal: `print` is its output, `sizes` what it was resized to. */
const program = vi.hoisted(() => ({
  print: (_data: string) => {},
  exit: (_code: number) => {},
  typed: [] as string[],
  sizes: [] as Array<[number, number]>,
}));

vi.mock("node-pty", () => ({
  spawn: () => {
    program.typed = [];
    program.sizes = [];
    return {
      onData: (cb: (data: string) => void) => (program.print = cb),
      onExit: (cb: (info: { exitCode: number }) => void) =>
        (program.exit = (exitCode) => cb({ exitCode })),
      write: (data: string) => program.typed.push(data),
      resize: (cols: number, rows: number) => program.sizes.push([cols, rows]),
      kill: () => {},
    };
  },
}));

let manager: PtyTerminalManager;
let id: string;
beforeEach(() => {
  vi.useFakeTimers();
  manager = new PtyTerminalManager();
  id = manager.create({ workspaceId: "w1", cwd: tmpdir(), cols: 80, rows: 24 }).id;
});
afterEach(() => {
  manager.disposeAll();
  vi.useRealTimers();
});

type Message = Record<string, unknown> & { type: string; data?: string };

/** A client that shows what it was sent, and acknowledges only when told to. */
function connect(client: string, windowChars?: number) {
  const sent: Message[] = [];
  let acked = 0;
  const streams = new TerminalStreams(manager, (m) => sent.push(m as Message), {
    client,
    windowChars,
    graceMs: windowChars === undefined ? 0 : 60_000,
  });
  const lengths = () => sent.reduce((sum, m) => sum + (m.data?.length ?? 0), 0);
  return {
    streams,
    sent,
    attach: () => streams.handle({ type: "terminal_attach", terminalId: id }),
    detach: () => streams.handle({ type: "terminal_detach", terminalId: id }),
    resize: (cols: number, rows: number, claim?: boolean) =>
      streams.handle({ type: "terminal_resize", terminalId: id, cols, rows, claim }),
    inFlight: () => lengths() - acked,
    /** Acknowledges everything that arrives, like a client on a link that keeps up. */
    ackAll: () => {
      for (let chars; (chars = lengths() - acked); ) {
        acked += chars;
        streams.handle({ type: "terminal_ack", terminalId: id, chars });
      }
    },
    /** What the screen was drawn from: all text since the last snapshot. */
    shown: () =>
      sent
        .slice(sent.findLastIndex((m) => m.type === "terminal_snapshot"))
        .map((m) => m.data ?? "")
        .join(""),
    snapshots: () => sent.filter((m) => m.type === "terminal_snapshot").length,
    size: () => sent.findLast((m) => m.type === "terminal_size" || m.type === "terminal_snapshot"),
  };
}

const lines = (count: number, tag = "line") =>
  Array.from({ length: count }, (_, i) => `${tag} ${i} ${"x".repeat(80)}\r\n`).join("");

describe("output to a client on a slow link", () => {
  it("never has more than the window in flight, history included", () => {
    program.print(lines(1_000));
    const phone = connect("phone", 32_000);
    phone.attach();
    expect(phone.inFlight()).toBeLessThanOrEqual(32_000);
    program.print("new output");
    expect(phone.inFlight()).toBeLessThanOrEqual(32_000);
    phone.ackAll();
    expect(phone.shown()).toBe(`${lines(1_000)}new output`);
    expect(phone.sent.filter((m) => !m["replay"]).map((m) => m.data).slice(1)).toEqual(["new output"]);
  });

  it("continues where it stopped instead of sending the history again", () => {
    const phone = connect("phone", 32_000);
    phone.attach();
    // About twice what the window holds arrives before each acknowledgement.
    let all = "";
    for (let i = 0; i < 20; i += 1) {
      const chunk = lines(600, `part ${i}`);
      for (let at = 0; at < chunk.length; at += 1_000) program.print(chunk.slice(at, at + 1_000));
      all += chunk;
      phone.ackAll();
    }
    expect(phone.snapshots()).toBe(1);
    expect(phone.shown()).toBe(all);
  });

  it("shows all of one repaint that is larger than the history", () => {
    program.print(lines(2_000));
    const phone = connect("phone", 32_000);
    phone.attach();
    phone.ackAll();
    const repaint = `\x1b[Htop row${"\x1b[1mcell".repeat(25_000)}bottom`;
    program.print(repaint);
    phone.ackAll();
    expect(phone.snapshots()).toBe(1);
    expect(phone.shown().endsWith(repaint)).toBe(true);
  });

  it("skips to the newest output when it is far behind, and has a full-screen program repaint", () => {
    program.print("\x1b[?1049h");
    const phone = connect("phone", 32_000);
    phone.attach();
    program.print(lines(20_000));
    phone.ackAll();
    const again = phone.sent.findLast((m) => m.type === "terminal_snapshot")!;
    expect(phone.snapshots()).toBe(2);
    expect(again.data!.startsWith("\x1b[?1049h")).toBe(true);
    expect(phone.shown().length).toBeLessThan(40_000);
    expect(phone.shown().endsWith("\r\n")).toBe(true);
    expect(program.sizes).toEqual([[80, 23]]);
    vi.advanceTimersByTime(1_000);
    expect(program.sizes).toEqual([[80, 23], [80, 24]]);
  });

  it("stops asking for a repaint that is itself too much to follow", () => {
    const phone = connect("phone", 32_000);
    phone.attach();
    let asked = 0;
    for (let i = 0; i < 6; i += 1) {
      if (i === 0 || program.sizes.length > asked) program.print(lines(20_000));
      asked = program.sizes.length;
      phone.ackAll();
      vi.advanceTimersByTime(1_000);
      phone.ackAll();
    }
    expect(program.sizes).toEqual([[80, 23], [80, 24]]);
  });

  it("asks for a repaint again when the program falls behind another time later", () => {
    const phone = connect("phone", 32_000);
    phone.attach();
    const burst = () => {
      program.print(lines(20_000));
      phone.ackAll();
      vi.advanceTimersByTime(1_000);
    };
    burst();
    burst();
    phone.ackAll();
    const before = program.sizes.length;
    burst();
    expect(program.sizes.length).toBe(before + 2);
  });

  it("reports an exit after the output before it", () => {
    const phone = connect("phone", 10);
    phone.attach();
    program.print("12345678");
    program.print("the end");
    program.exit(3);
    expect(phone.sent.some((m) => m.type === "terminal_exit")).toBe(false);
    phone.ackAll();
    expect(phone.shown()).toBe("12345678the end");
    expect(phone.sent.at(-1)).toMatchObject({ type: "terminal_exit", exitCode: 3 });
    expect(phone.sent.filter((m) => m.type === "terminal_exit")).toHaveLength(1);
  });

  it("holds nothing back from a client on this computer", () => {
    const mac = connect("mac");
    mac.attach();
    for (let i = 0; i < 50; i += 1) program.print("x".repeat(100_000));
    expect(mac.sent).toHaveLength(51);
  });

  it("keeps one subscription per terminal and drops it on detach and dispose", () => {
    const phone = connect("phone", 100);
    phone.streams.handle({ type: "terminal_attach", terminalId: "missing" });
    phone.attach();
    phone.attach();
    program.print("once");
    expect(phone.sent.filter((m) => m.type === "terminal_output")).toHaveLength(1);
    phone.detach();
    program.print("late");
    phone.attach();
    phone.streams.dispose();
    program.print("later");
    expect(phone.sent.filter((m) => m.type === "terminal_output")).toHaveLength(1);
  });
});

describe("one terminal on two devices", () => {
  it("has the size of the device in use and tells the other one", () => {
    const mac = connect("mac");
    const phone = connect("phone", 32_000);
    mac.attach();
    mac.resize(120, 40, true);
    phone.attach();
    expect(phone.size()).toMatchObject({ cols: 120, rows: 40, size: "other" });
    // A phone that only reconnected does not take the size.
    phone.resize(48, 30, false);
    expect(program.sizes).toEqual([[120, 40]]);

    phone.resize(48, 30, true);
    expect(program.sizes.at(-1)).toEqual([48, 30]);
    expect(phone.size()).toMatchObject({ cols: 48, rows: 30, size: "mine" });
    expect(mac.size()).toMatchObject({ cols: 48, rows: 30, size: "other" });
    mac.resize(130, 40, false);
    expect(program.sizes.at(-1)).toEqual([48, 30]);
  });

  it("changes the size at the same place in the output for both", () => {
    const mac = connect("mac");
    const phone = connect("phone", 32_000);
    mac.attach();
    mac.resize(120, 40, true);
    phone.attach();
    const before = lines(1_000, "wide");
    program.print(before);
    mac.resize(100, 40, true);
    program.print("after");
    phone.ackAll();
    const at = phone.sent.findIndex((m) => m.type === "terminal_size" && m["cols"] === 100);
    const text = (from: number, to?: number) =>
      phone.sent.slice(from, to).map((m) => m.data ?? "").join("");
    expect(text(0, at)).toBe(before);
    expect(text(at)).toBe("after");
  });

  it("tells a slow client only the newest of the sizes that follow each other", () => {
    const phone = connect("phone", 100);
    phone.attach();
    program.print("x".repeat(300));
    const mac = connect("mac");
    mac.attach();
    for (let cols = 100; cols < 200; cols += 1) mac.resize(cols, 40);
    phone.ackAll();
    const sizes = phone.sent.filter((m) => m.type === "terminal_size");
    expect(sizes).toEqual([expect.objectContaining({ cols: 199, rows: 40, size: "other" })]);
  });

  it("offers the size to the other device when the one in use closes the terminal", () => {
    const mac = connect("mac");
    const phone = connect("phone", 32_000);
    mac.attach();
    phone.attach();
    phone.resize(48, 30, true);
    phone.detach();
    expect(mac.size()).toMatchObject({ size: "free" });
    mac.resize(120, 40, false);
    expect(program.sizes.at(-1)).toEqual([120, 40]);
  });

  it("keeps the size for a phone whose connection drops, for a minute", () => {
    const mac = connect("mac");
    mac.attach();
    const phone = connect("phone", 32_000);
    phone.attach();
    phone.resize(48, 30, true);
    phone.streams.dispose();
    vi.advanceTimersByTime(30_000);
    expect(mac.size()).toMatchObject({ size: "other" });
    const again = connect("phone", 32_000);
    again.attach();
    expect(again.size()).toMatchObject({ size: "mine" });
    vi.advanceTimersByTime(60_000);
    expect(mac.size()).toMatchObject({ size: "other" });
    again.streams.dispose();
    vi.advanceTimersByTime(60_000);
    expect(mac.size()).toMatchObject({ size: "free" });
  });

  it("lets a client from before sizes were shared take the size, as it always did", () => {
    const mac = connect("mac");
    const old = connect("old", 32_000);
    mac.attach();
    mac.resize(120, 40, true);
    old.attach();
    old.resize(48, 30);
    expect(program.sizes.at(-1)).toEqual([48, 30]);
    expect(mac.size()).toMatchObject({ size: "other" });
  });

  it("does not treat an ended terminal as sized for another device", () => {
    const phone = connect("phone", 32_000);
    const mac = connect("mac");
    mac.attach();
    mac.resize(120, 40, true);
    program.exit(0);
    phone.attach();
    expect(phone.size()).toMatchObject({ status: "exited", size: "mine" });
  });
});
