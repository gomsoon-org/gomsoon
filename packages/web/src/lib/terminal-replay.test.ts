import type { Terminal as XtermTerminal } from "@xterm/xterm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { TerminalReplay } from "./terminal-replay";

describe("TerminalReplay", () => {
  let term: XtermTerminal;

  beforeAll(async () => {
    vi.stubGlobal("self", globalThis);
    const xterm = await import("@xterm/xterm");
    const { Terminal } = "Terminal" in xterm ? xterm : (xterm as { default: typeof xterm }).default;
    term = new Terminal();
    return () => vi.unstubAllGlobals();
  });

  it("marks answers to old terminal queries, and only those", async () => {
    const replay = new TerminalReplay();
    const answers: boolean[] = [];
    term.onData(() => answers.push(replay.active));
    const query = "\x1b[c";
    replay.write(term, `old ${query}`);
    replay.write(term, query);
    await new Promise<void>((resolve) => term.write(query, resolve));
    expect(answers).toEqual([true, true, false]);
  });
});
