import { describe, expect, it } from "vitest";
import { TerminalOutput } from "./terminal-output.js";

describe("TerminalOutput", () => {
  it("reads any kept part by its position and says when it is gone", () => {
    const output = new TerminalOutput(10);
    output.append("0123456789");
    output.append("abcdefghij");
    output.append("XYZ");
    expect(output.end).toBe(23);
    expect(output.read(13, 4)).toBe("defg");
    expect(output.read(20, 100)).toBe("XYZ");
    expect(output.read(0, 5)).toBeNull();
  });

  it("does not cut an emoji in half", () => {
    const output = new TerminalOutput(100);
    output.append("a\u{1F600}b");
    expect(output.read(0, 2)).toBe("a");
    expect(output.read(1, 1)).toBe("\u{1F600}");
  });

  it("starts a tail at a line or an escape sequence, with the modes that were on there", () => {
    const output = new TerminalOutput(1_000);
    output.append("\x1b[?1049h\x1b[?25l\x1b[?1000;1006hold text\r\nsecond line\r\nthird");
    const all = output.tail(1_000);
    expect(all).toEqual({ start: 0, prefix: "" });
    const cut = output.tail(10);
    expect(output.read(cut.start, 100)).toBe("third");
    expect(cut.prefix).toBe("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");
    output.append("\x1b[?1049l$ ");
    expect(output.tail(2)).toEqual({ start: output.end - 2, prefix: "\x1b[?1049l\x1b[?25l\x1b[?1000h\x1b[?1006h" });
  });

  it("remembers the modes of output that it no longer keeps", () => {
    const output = new TerminalOutput(20);
    output.append("\x1b[?1049h");
    for (let i = 0; i < 20; i += 1) output.append(`line ${i}\r\n`);
    expect(output.tail(10).prefix).toBe("\x1b[?1049h");
    output.append("\x1bc");
    for (let i = 0; i < 20; i += 1) output.append(`line ${i}\r\n`);
    expect(output.tail(10).prefix).toBe("");
  });
});
