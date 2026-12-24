import { randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import * as pty from "node-pty";
import type { TerminalSessionSummary } from "@gomsoon/protocol";

const require = createRequire(import.meta.url);
const MAX_SCROLLBACK_CHARS = 128_000;
/** How long the changed height stays, so that programs such as top notice it. */
const REDRAW_MS = 200;
const MIN_COLS = 20;
const MAX_COLS = 400;
const MIN_ROWS = 5;
const MAX_ROWS = 160;

let darwinSpawnHelperChecked = false;

export interface CreateTerminalOptions {
  workspaceId: string;
  cwd: string;
  cols?: number;
  rows?: number;
  shell?: string;
  env?: NodeJS.ProcessEnv;
  /** Run this instead of an interactive shell; the terminal ends with its exit code. */
  script?: string;
}

export interface TerminalSubscriber {
  onData?: (chunk: string) => void;
  onExit?: (info: { exitCode: number | null; signal?: number }) => void;
}

interface ActiveTerminal {
  summary: TerminalSessionSummary;
  proc: pty.IPty;
  scrollback: string;
  /** Older output was dropped, so the scrollback alone may not rebuild a full-screen program. */
  scrollbackCut: boolean;
  redrawTimer?: ReturnType<typeof setTimeout>;
  subscribers: Set<TerminalSubscriber>;
}

export function clampTerminalSize(
  cols: number,
  rows: number,
): { cols: number; rows: number } {
  const safeCols = Number.isFinite(cols) ? Math.floor(cols) : 80;
  const safeRows = Number.isFinite(rows) ? Math.floor(rows) : 24;
  return {
    cols: Math.min(Math.max(safeCols, MIN_COLS), MAX_COLS),
    rows: Math.min(Math.max(safeRows, MIN_ROWS), MAX_ROWS),
  };
}

// Ensure prebuilt darwin spawn-helper has +x mode on macOS.
export function ensureNodePtySpawnHelperExecutable(): void {
  if (process.platform !== "darwin" || darwinSpawnHelperChecked) {
    return;
  }
  darwinSpawnHelperChecked = true;
  try {
    const pkgJsonPath = require.resolve("node-pty/package.json");
    const root = dirname(pkgJsonPath);
    for (const arch of ["darwin-arm64", "darwin-x64"]) {
      const helper = join(root, "prebuilds", arch, "spawn-helper");
      if (!existsSync(helper)) continue;
      try {
        accessSync(helper, constants.X_OK);
      } catch {
        chmodSync(helper, 0o755);
      }
    }
  } catch {
    // Best-effort helper check.
  }
}

export function resolveDefaultShell(preferred?: string): string {
  const candidates = [
    preferred,
    process.env["SHELL"],
    process.platform === "win32" ? "powershell.exe" : "/bin/zsh",
    "/bin/bash",
    "/bin/sh",
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (process.platform === "win32") return candidate;
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return "/bin/sh";
}

export class PtyTerminalManager {
  private readonly terminals = new Map<string, ActiveTerminal>();
  private readonly onListChanged?: (terminals: TerminalSessionSummary[]) => void;
  private readonly isRemoving?: (folder: string) => boolean;
  private disposed = false;

  constructor(
    options: {
      onListChanged?: (terminals: TerminalSessionSummary[]) => void;
      /** Whether a folder is being removed, so that no shell may start in it. */
      isRemoving?: (folder: string) => boolean;
    } = {},
  ) {
    this.onListChanged = options.onListChanged;
    this.isRemoving = options.isRemoving;
  }

  list(workspaceId?: string): TerminalSessionSummary[] {
    const items: TerminalSessionSummary[] = [];
    for (const entry of this.terminals.values()) {
      if (workspaceId && entry.summary.workspaceId !== workspaceId) continue;
      items.push({ ...entry.summary });
    }
    return items.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }

  get(terminalId: string): TerminalSessionSummary | null {
    const entry = this.terminals.get(terminalId);
    return entry ? { ...entry.summary } : null;
  }

  getSnapshot(
    terminalId: string,
  ): { data: string; status: "running" | "exited"; exitCode?: number | null } | null {
    const entry = this.terminals.get(terminalId);
    if (!entry) return null;
    return {
      data: entry.scrollback,
      status: entry.summary.status,
      exitCode: entry.summary.exitCode,
    };
  }

  create(options: CreateTerminalOptions): TerminalSessionSummary {
    if (this.disposed) {
      throw new Error("Terminal manager is shutting down");
    }
    if (this.isRemoving?.(options.cwd)) {
      throw new Error(`This folder is being removed: ${options.cwd}`);
    }
    let dirStat;
    try {
      dirStat = statSync(options.cwd);
    } catch {
      throw new Error(`Workspace directory does not exist: ${options.cwd}`);
    }
    if (!dirStat.isDirectory()) {
      throw new Error(`Workspace path is not a directory: ${options.cwd}`);
    }

    ensureNodePtySpawnHelperExecutable();
    const { cols, rows } = clampTerminalSize(options.cols ?? 80, options.rows ?? 24);
    const shell = resolveDefaultShell(options.shell);

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.env ?? process.env)) {
      if (typeof v === "string") {
        env[k] = v;
      }
    }
    env["TERM"] = env["TERM"] || "xterm-256color";
    env["COLORTERM"] = "truecolor";

    const id = `term-${randomUUID()}`;
    const login = process.platform === "win32" || shell.endsWith("/sh") ? [] : ["-l"];
    const args = options.script === undefined ? login : [...login, "-c", options.script];
    const proc = pty.spawn(shell, args, {
      name: "xterm-256color",
      cols,
      rows,
      cwd: options.cwd,
      env,
    });

    const summary: TerminalSessionSummary = {
      id,
      workspaceId: options.workspaceId,
      cwd: options.cwd,
      shell,
      cols,
      rows,
      status: "running",
      createdAt: new Date().toISOString(),
    };

    const active: ActiveTerminal = {
      summary,
      proc,
      scrollback: "",
      scrollbackCut: false,
      subscribers: new Set(),
    };

    proc.onData((chunk: string) => {
      const next = active.scrollback + chunk;
      active.scrollbackCut ||= next.length > MAX_SCROLLBACK_CHARS;
      active.scrollback =
        next.length > MAX_SCROLLBACK_CHARS
          ? next.slice(next.length - MAX_SCROLLBACK_CHARS)
          : next;
      for (const sub of active.subscribers) {
        sub.onData?.(chunk);
      }
    });

    proc.onExit(({ exitCode, signal }) => {
      active.summary.status = "exited";
      active.summary.exitCode = typeof exitCode === "number" ? exitCode : null;
      for (const sub of active.subscribers) {
        sub.onExit?.({ exitCode: active.summary.exitCode, signal });
      }
      this.onListChanged?.(this.list());
    });

    this.terminals.set(id, active);
    this.onListChanged?.(this.list());
    return { ...summary };
  }

  subscribe(terminalId: string, subscriber: TerminalSubscriber): () => void {
    const entry = this.terminals.get(terminalId);
    if (!entry) {
      return () => undefined;
    }
    entry.subscribers.add(subscriber);
    return () => {
      entry.subscribers.delete(subscriber);
    };
  }

  write(terminalId: string, data: string): boolean {
    const entry = this.terminals.get(terminalId);
    if (!entry || entry.summary.status !== "running") {
      return false;
    }
    try {
      entry.proc.write(data);
      return true;
    } catch {
      return false;
    }
  }

  resize(terminalId: string, cols: number, rows: number): TerminalSessionSummary | null {
    const entry = this.terminals.get(terminalId);
    if (!entry || entry.summary.status !== "running") {
      return null;
    }
    const clamped = clampTerminalSize(cols, rows);
    // During a redraw the timer applies the new size.
    if (!entry.redrawTimer) {
      try {
        entry.proc.resize(clamped.cols, clamped.rows);
      } catch {
        return null;
      }
    }
    entry.summary.cols = clamped.cols;
    entry.summary.rows = clamped.rows;
    return { ...entry.summary };
  }

  /** Makes the running program repaint when the scrollback no longer holds its whole screen. */
  redrawIfCut(terminalId: string): void {
    const entry = this.terminals.get(terminalId);
    if (!entry?.scrollbackCut || entry.redrawTimer || entry.summary.status !== "running") return;
    const applySize = (rows: number) => {
      try {
        entry.proc.resize(entry.summary.cols, rows);
      } catch {
        // Process already exited.
      }
    };
    applySize(entry.summary.rows - 1);
    entry.redrawTimer = setTimeout(() => {
      entry.redrawTimer = undefined;
      if (entry.summary.status === "running") applySize(entry.summary.rows);
    }, REDRAW_MS);
    entry.redrawTimer.unref();
  }

  private terminatePty(entry: ActiveTerminal): void {
    if (entry.summary.status !== "running") return;
    try {
      // Send SIGHUP first so interactive login shells (zsh/bash) hang up their background jobs cleanly.
      entry.proc.kill("SIGHUP");
    } catch {
      return;
    }
    const timer = setTimeout(() => {
      if (entry.summary.status === "running") {
        try {
          entry.proc.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    }, 400);
    timer.unref();
  }

  kill(terminalId: string): boolean {
    const entry = this.terminals.get(terminalId);
    if (!entry) return false;
    this.terminals.delete(terminalId);
    entry.subscribers.clear();
    this.terminatePty(entry);
    this.onListChanged?.(this.list());
    return true;
  }

  disposeAll(): void {
    this.disposed = true;
    for (const entry of this.terminals.values()) {
      entry.subscribers.clear();
      this.terminatePty(entry);
    }
    this.terminals.clear();
  }
}
