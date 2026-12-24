import { describe, expect, it } from "vitest";
import { MAX_LINE_CHARS, MAX_LOG_ENTRIES, PluginLog } from "./logs.js";

describe("PluginLog", () => {
  const texts = (log: PluginLog) => log.entries().map((entry) => entry.text);

  it("joins chunks into lines", () => {
    const log = new PluginLog();
    log.write("stdout", "hel");
    log.write("stdout", "lo\nwor");
    expect(texts(log)).toEqual(["hello"]);
    log.write("stdout", "ld\n");
    expect(texts(log)).toEqual(["hello", "world"]);
  });

  it("keeps the two streams apart", () => {
    const log = new PluginLog();
    log.write("stdout", "a");
    log.write("stderr", "b\n");
    log.write("stdout", "c\n");
    expect(log.entries().map((e) => [e.stream, e.text])).toEqual([
      ["stderr", "b"],
      ["stdout", "ac"],
    ]);
  });

  it("cuts output that never ends a line", () => {
    const log = new PluginLog();
    for (let i = 0; i < 100; i += 1) log.write("stdout", "x".repeat(1000));
    log.flush();
    for (const text of texts(log)) expect(text.length).toBeLessThanOrEqual(MAX_LINE_CHARS);
    expect(texts(log).join("").length).toBeLessThanOrEqual(MAX_LOG_ENTRIES * MAX_LINE_CHARS);
  });

  it("keeps only the newest entries", () => {
    const log = new PluginLog();
    for (let i = 0; i < MAX_LOG_ENTRIES + 10; i += 1) log.system(`line ${i}`);
    expect(log.entries()).toHaveLength(MAX_LOG_ENTRIES);
    expect(texts(log)[0]).toBe("line 10");
  });

  it("takes a flood of empty lines at once", () => {
    const log = new PluginLog();
    const started = Date.now();
    log.write("stdout", "\n".repeat(3_000_000));
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(log.entries()).toHaveLength(MAX_LOG_ENTRIES);
  });
});
