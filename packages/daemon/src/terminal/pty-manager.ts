import { randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import * as pty from "node-pty";
import type { TerminalSessionSummary } from "@gomsoon/protocol";
import { TerminalOutput } from "./terminal-output.js";

const require = createRequire(import.meta.url);
/** The history a client gets when it opens a terminal. */
export const SCROLLBACK_CHARS = 128_000;
/** Kept beyond that, so that a client on a slow link can catch up without a gap. */
const KEPT_CHARS = 512_000;
/** How long the changed height stays, so that programs such as top notice it. */
const REDRAW_MS = 200;
const MIN_COLS = 20;
const MAX_COLS = 400;
const MIN_ROWS = 5;
const MAX_ROWS = 160;

let darwinSpawnHelperChecked = false;

export interface CreateTerminalOptions {
  sessionId?: string;
  workspaceId: string;
  cwd: string;
  cols?: number;
  rows?: number;
  shell?: string;
  env?: NodeJS.ProcessEnv;
  /** Run this instead of an interactive shell; the terminal ends with its exit code. */
  script?: string;
  purpose?: TerminalSessionSummary["purpose"];
}

export interface TerminalSubscriber {
  onData?: (chunk: string) => void;
  onExit?: (info: { exitCode: number | null; signal?: number }) => void;
  /** The size, or the client that sets it, changed. */
  onSize?: () => void;
}

/** What a client needs to draw a terminal: where to read from, and the size the text was made for. */
export interface TerminalView {
  start: number;
  end: number;
  prefix: string;
  status: "running" | "exited";
  exitCode?: number | null;
  cols: number;
  rows: number;
  sizeOwner: string | null;
}

interface ActiveTerminal {
  summary: TerminalSessionSummary;
  proc: pty.IPty;
  /** Resolves once the process has ended, also after the terminal was dropped from the list. */
  exit: Promise<void>;
  output: TerminalOutput;
  redrawTimer?: ReturnType<typeof setTimeout>;
  subscribers: Set<TerminalSubscriber>;
  /** The client whose window the size fits. Other clients show the terminal scaled. */
  sizeOwner: string | null;
  viewers: Map<string, number>;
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

  /** Ends when the terminal's process does; at once for a terminal that is not there. */
  exited(terminalId: string): Promise<void> {
    return this.terminals.get(terminalId)?.exit ?? Promise.resolve();
  }

  getSnapshot(
    terminalId: string,
  ): { data: string; status: "running" | "exited"; exitCode?: number | null } | null {
    const view = this.view(terminalId);
    if (!view) return null;
    const { status, exitCode } = view;
    return { data: view.prefix + this.read(terminalId, view.start, Infinity)!, status, exitCode };
  }

  view(terminalId: string, chars = SCROLLBACK_CHARS): TerminalView | null {
    const entry = this.terminals.get(terminalId);
    if (!entry) return null;
    const { status, exitCode, cols, rows } = entry.summary;
    const { output, sizeOwner } = entry;
    return { ...output.tail(chars), end: output.end, status, exitCode, cols, rows, sizeOwner };
  }

  endOf(terminalId: string): number {
    return this.terminals.get(terminalId)?.output.end ?? 0;
  }

  /** Output from a position, or null when the terminal or that part of it is gone. */
  read(terminalId: string, from: number, max: number): string | null {
    return this.terminals.get(terminalId)?.output.read(from, max) ?? null;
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
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.purpose ? { purpose: options.purpose } : {}),
      id,
      workspaceId: options.workspaceId,
      cwd: options.cwd,
      shell,
      cols,
      rows,
      status: "running",
      createdAt: new Date().toISOString(),
    };

    let ended!: () => void;
    const active: ActiveTerminal = {
      summary,
      proc,
      exit: new Promise<void>((resolve) => (ended = resolve)),
      output: new TerminalOutput(KEPT_CHARS),
      subscribers: new Set(),
      sizeOwner: null,
      viewers: new Map(),
    };

    proc.onData((chunk: string) => {
      active.output.append(chunk);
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
      ended();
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

  /**
   * Fits the terminal to a client's window. With `take` false it does so only when no other client
   * sets the size, which is how a client that merely reconnected leaves the one in use alone.
   */
  resize(
    terminalId: string,
    cols: number,
    rows: number,
    by: { client: string; take: boolean } | null = null,
  ): TerminalSessionSummary | null {
    const entry = this.terminals.get(terminalId);
    if (!entry || entry.summary.status !== "running") {
      return null;
    }
    if (by && !by.take && entry.sizeOwner !== null && entry.sizeOwner !== by.client) return null;
    const clamped = clampTerminalSize(cols, rows);
    const owner = by ? by.client : entry.sizeOwner;
    const sameSize = clamped.cols === entry.summary.cols && clamped.rows === entry.summary.rows;
    if (sameSize && owner === entry.sizeOwner) return { ...entry.summary };
    // During a redraw the timer applies the new size.
    if (!sameSize && !entry.redrawTimer) {
      try {
        entry.proc.resize(clamped.cols, clamped.rows);
      } catch {
        return null;
      }
    }
    entry.summary.cols = clamped.cols;
    entry.summary.rows = clamped.rows;
    entry.sizeOwner = owner;
    for (const sub of entry.subscribers) sub.onSize?.();
    return { ...entry.summary };
  }

  /** Counts the connections through which a client shows the terminal; `leave` ends one. */
  enter(terminalId: string, client: string): void {
    const viewers = this.terminals.get(terminalId)?.viewers;
    viewers?.set(client, (viewers.get(client) ?? 0) + 1);
  }

  /**
   * Once the client no longer shows the terminal, another one may set the size. A lost connection
   * gets `graceMs` to come back first, so that a phone in use keeps the size.
   */
  leave(terminalId: string, client: string, graceMs = 0): void {
    const entry = this.terminals.get(terminalId);
    const count = entry?.viewers.get(client);
    if (!entry || !count) return;
    if (count > 1) entry.viewers.set(client, count - 1);
    else entry.viewers.delete(client);
    const release = () => {
      if (entry.sizeOwner !== client || entry.viewers.has(client)) return;
      entry.sizeOwner = null;
      for (const sub of entry.subscribers) sub.onSize?.();
    };
    if (graceMs > 0) setTimeout(release, graceMs).unref();
    else release();
  }

  /** Makes the running program repaint when the history no longer holds its whole screen. */
  redrawIfCut(terminalId: string): void {
    const entry = this.terminals.get(terminalId);
    if (!entry || entry.output.end <= SCROLLBACK_CHARS || entry.redrawTimer || entry.summary.status !== "running") return;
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

  closeChat(sessionId: string): void {
    for (const { summary } of this.terminals.values()) {
      if (summary.sessionId === sessionId) this.kill(summary.id);
    }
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
