import type { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logToFile } from "./log-file.js";

describe("the log file of the Mac app", () => {
  let dir: string;
  let stop: (() => void) | undefined;
  const real = { error: console.error, warn: console.warn };
  const read = (name = "gomsoon.log") => readFileSync(join(dir, "logs", name), "utf8");
  const mode = (...path: string[]) => statSync(join(dir, ...path)).mode & 0o777;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gomsoon-log-"));
    console.error = vi.fn();
    console.warn = vi.fn();
  });
  afterEach(() => {
    stop?.();
    stop = undefined;
    Object.assign(console, real);
    rmSync(dir, { recursive: true, force: true });
  });

  it("holds errors and warnings, and only its owner can read it", () => {
    const shown = console.error;
    stop = logToFile(join(dir, "logs"));
    console.error("Chat turn failed:", "exit code 1");
    console.warn("[gomsoon] %s was skipped:", "a.json", new Error("not JSON"));
    expect(shown).toHaveBeenCalledWith("Chat turn failed:", "exit code 1");
    expect(read()).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z error Chat turn failed: exit code 1\n/);
    expect(read()).toMatch(/Z warn \[gomsoon\] a\.json was skipped: Error: not JSON\n/);
    expect([mode("logs"), mode("logs", "gomsoon.log")]).toEqual([0o700, 0o600]);
  });

  it("holds the error that ends the app", () => {
    stop = logToFile(join(dir, "logs"));
    (process as EventEmitter).emit("uncaughtExceptionMonitor", new Error("boom"));
    expect(read()).toMatch(/Z crash Error: boom\n/);
  });

  it("goes on after a restart and makes an older file private", () => {
    stop = logToFile(join(dir, "logs"));
    console.error("first");
    stop();
    console.error("not logged");
    chmodSync(join(dir, "logs", "gomsoon.log"), 0o644);
    stop = logToFile(join(dir, "logs"));
    console.error("second");
    expect(read()).toMatch(/first\n.*second\n$/);
    expect(mode("logs", "gomsoon.log")).toBe(0o600);
  });

  it("drops the oldest part when it grows too large", () => {
    stop = logToFile(join(dir, "logs"), 1_000);
    for (let i = 0; i < 100; i += 1) console.error(`line ${i} ${"x".repeat(50)}`);
    expect(readdirSync(join(dir, "logs")).sort()).toEqual(["gomsoon.log", "gomsoon.old.log"]);
    expect(read().length).toBeLessThanOrEqual(1_000);
    expect(read("gomsoon.old.log").length).toBeLessThanOrEqual(1_000);
    expect(read()).toContain("line 99 ");
    for (const letter of ["y", "\uD55C"]) {
      console.error(letter.repeat(5_000));
      expect(statSync(join(dir, "logs", "gomsoon.log")).size).toBeLessThanOrEqual(1_000);
    }
  });

  it("never stops the app when it cannot be written", () => {
    writeFileSync(join(dir, "logs"), "a file where the folder should be");
    const shown = console.error;
    stop = logToFile(join(dir, "logs"));
    expect(() => console.error("still shown")).not.toThrow();
    expect(shown).toHaveBeenCalledWith("still shown");
    rmSync(join(dir, "logs"));
    console.error("now it can");
    expect(read()).toContain("now it can");
    expect([mode("logs"), mode("logs", "gomsoon.log")]).toEqual([0o700, 0o600]);
  });
});
