import { describe, expect, it } from "vitest";
import type { PtyTerminalManager, TerminalSubscriber } from "./pty-manager.js";
import { TerminalStreams } from "./terminal-streams.js";

function setup(windowChars?: number, historyChars = 20) {
  const subscribers = new Set<TerminalSubscriber>();
  const sent: Record<string, unknown>[] = [];
  const redraws: string[] = [];
  let scrollback = "";
  const manager = {
    getSnapshot: (id: string) => (id === "t1" ? { data: scrollback, status: "running" } : null),
    subscribe: (_id: string, sub: TerminalSubscriber) => {
      subscribers.add(sub);
      return () => subscribers.delete(sub);
    },
    redrawIfCut: (id: string) => redraws.push(id),
  } as unknown as PtyTerminalManager;
  const streams = new TerminalStreams(manager, (m) => sent.push(m), { windowChars });
  const output = (data: string) => {
    scrollback = (scrollback + data).slice(-historyChars);
    for (const sub of subscribers) sub.onData?.(data);
  };
  const exit = (exitCode: number) => {
    for (const sub of subscribers) sub.onExit?.({ exitCode });
  };
  return { streams, sent, output, exit, subscribers, redraws };
}

describe("TerminalStreams", () => {
  it("stops at the window, then resumes from a fresh snapshot once the client has caught up", () => {
    const { streams, sent, output } = setup(10);
    streams.handle({ type: "terminal_attach", terminalId: "t1" });
    output("12345678");
    output("abcdef");
    output("z");
    expect(sent.map((m) => m["data"])).toEqual(["", "12345678"]);

    streams.handle({ type: "terminal_ack", terminalId: "t1", chars: 4 });
    expect(sent).toHaveLength(2);
    streams.handle({ type: "terminal_ack", terminalId: "t1", chars: 4 });
    expect(sent.at(-1)).toMatchObject({ type: "terminal_snapshot", data: "12345678abcdefz" });

    streams.handle({ type: "terminal_ack", terminalId: "t1", chars: 15 });
    output("ok");
    expect(sent.at(-1)).toMatchObject({ type: "terminal_output", data: "ok" });
  });

  it("sends the full history, then streams new output behind it", () => {
    const { streams, sent, output } = setup(10);
    output("x".repeat(50));
    streams.handle({ type: "terminal_attach", terminalId: "t1" });
    output("new");
    // Acknowledging part of the history does not free room for output.
    streams.handle({ type: "terminal_ack", terminalId: "t1", chars: 12 });
    output("12345678");
    expect(sent.map((m) => [m["type"], m["data"]])).toEqual([
      ["terminal_snapshot", "x".repeat(20)],
      ["terminal_output", "new"],
    ]);
  });

  it("sends a paired device a long history in marked pieces and asks for a redraw", () => {
    const { streams, sent, output, redraws } = setup(64_000, 128_000);
    const history = "a".repeat(15_999) + "\u{1F600}" + "b".repeat(20_000);
    output(history);
    streams.handle({ type: "terminal_attach", terminalId: "t1" });
    expect(sent.map((m) => [m["type"], m["replay"]])).toEqual([
      ["terminal_snapshot", undefined],
      ["terminal_output", true],
      ["terminal_output", true],
    ]);
    expect(sent[0]!["data"]).toBe("a".repeat(15_999));
    expect(sent.map((m) => m["data"]).join("")).toBe(history);
    expect(redraws).toEqual(["t1"]);
  });

  it("does not ask for another redraw when the repaint itself overflows the window", () => {
    const { streams, sent, output, redraws } = setup(10);
    streams.handle({ type: "terminal_attach", terminalId: "t1" });
    for (let i = 0; i < 5; i += 1) {
      // Each redraw request makes the program print more than the window holds.
      if (redraws.length > i) output("x".repeat(50));
      streams.handle({ type: "terminal_ack", terminalId: "t1", chars: 1000 });
    }
    expect(redraws).toEqual(["t1"]);
    expect(sent.filter((m) => m["type"] === "terminal_snapshot")).toHaveLength(2);
  });

  it("reports an exit once: directly, or through the snapshot when the client is behind", () => {
    const { streams, sent, output, exit } = setup(10);
    streams.handle({ type: "terminal_attach", terminalId: "t1" });
    exit(0);
    expect(sent.at(-1)).toMatchObject({ type: "terminal_exit", exitCode: 0 });
    output("12345678");
    output("abcdef");
    exit(1);
    streams.handle({ type: "terminal_ack", terminalId: "t1", chars: 8 });
    expect(sent.filter((m) => m["type"] === "terminal_exit")).toHaveLength(1);
    expect(sent.at(-1)).toMatchObject({ type: "terminal_snapshot" });
  });

  it("never holds output back without a window", () => {
    const { streams, sent, output } = setup();
    streams.handle({ type: "terminal_attach", terminalId: "t1" });
    for (let i = 0; i < 50; i += 1) output("x".repeat(100_000));
    expect(sent).toHaveLength(51);
  });

  it("keeps one subscription per terminal and drops it on detach and dispose", () => {
    const { streams, sent, output, subscribers } = setup(100);
    streams.handle({ type: "terminal_attach", terminalId: "missing" });
    streams.handle({ type: "terminal_attach", terminalId: "t1" });
    streams.handle({ type: "terminal_attach", terminalId: "t1" });
    expect(subscribers.size).toBe(1);
    streams.handle({ type: "terminal_detach", terminalId: "t1" });
    output("late");
    expect(sent.filter((m) => m["type"] === "terminal_output")).toEqual([]);
    streams.handle({ type: "terminal_attach", terminalId: "t1" });
    streams.dispose();
    expect(subscribers.size).toBe(0);
  });
});
