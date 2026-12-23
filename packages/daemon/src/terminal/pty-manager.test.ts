import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PtyTerminalManager } from "./pty-manager.js";

const managers: PtyTerminalManager[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (managers.length > 0) {
    managers.pop()!.disposeAll();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("PtyTerminalManager", () => {
  it("spawns a PTY in workspace cwd, streams output, replays scrollback, resizes, and cleans up", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gomsoon-pty-"));
    tempDirs.push(dir);

    const manager = new PtyTerminalManager();
    managers.push(manager);

    const term = manager.create({
      workspaceId: "ws-1",
      cwd: dir,
      cols: 90,
      rows: 26,
      shell: "/bin/sh",
    });

    expect(term.status).toBe("running");
    expect(term.cols).toBe(90);
    expect(term.rows).toBe(26);

    const received: string[] = [];
    const unsubscribe = manager.subscribe(term.id, {
      onData: (chunk) => received.push(chunk),
    });

    manager.write(term.id, "echo GOMSOON_PTY_HELLO && pwd\n");

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const poll = () => {
        if (received.join("").includes("GOMSOON_PTY_HELLO")) {
          resolve();
          return;
        }
        if (Date.now() > deadline) {
          reject(new Error(`Timed out waiting for PTY output. Got: ${received.join("")}`));
          return;
        }
        setTimeout(poll, 30);
      };
      poll();
    });

    const snapshot = manager.getSnapshot(term.id);
    expect(snapshot?.data).toContain("GOMSOON_PTY_HELLO");

    // Resize clamping
    const resized = manager.resize(term.id, 120, 34);
    expect(resized?.cols).toBe(120);
    expect(resized?.rows).toBe(34);

    unsubscribe();
    expect(manager.kill(term.id)).toBe(true);
    expect(manager.list()).toHaveLength(0);
  });

  it("makes the program repaint only after old output was dropped", async () => {
    const manager = new PtyTerminalManager();
    managers.push(manager);
    const { id } = manager.create({ workspaceId: "w", cwd: tmpdir(), cols: 90, rows: 26, shell: "/bin/sh" });
    let received = "";
    manager.subscribe(id, { onData: (chunk) => (received += chunk) });
    const sizes = () => received.match(/size=\d+ \d+/g) ?? [];
    const program = `
      const o = process.stdout;
      o.on("resize", () => o.write("size=" + o.rows + " " + o.columns + "\\n"));
      o.write("rea" + "dy");
      process.stdin.once("data", () => o.write("x".repeat(140000) + "fil" + "led"));
    `;
    manager.write(id, `'${process.execPath}' -e '${program.replace(/\n\s*/g, " ")}'\n`);
    await vi.waitFor(() => expect(received).toContain("ready"), 5000);
    manager.redrawIfCut(id);
    manager.write(id, "\n");
    await vi.waitFor(() => expect(received).toContain("filled"), 5000);
    expect(sizes()).toEqual([]);

    manager.redrawIfCut(id);
    // A client that attaches also sends its size at once; that must not cut the redraw short.
    manager.resize(id, 91, 26);
    await vi.waitFor(() => expect(sizes()).toEqual(["size=25 90", "size=26 91"]), 5000);
  });

  it("rejects creating a PTY for a non-existent directory", () => {
    const manager = new PtyTerminalManager();
    managers.push(manager);

    expect(() =>
      manager.create({
        workspaceId: "ws-missing",
        cwd: "/nonexistent/gomsoon-pty-path-999999",
      }),
    ).toThrow(/directory/i);
  });
});
