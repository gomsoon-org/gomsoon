/**
 * File-watching hot-reload loop for `gomsoon plugin dev <id>`.
 * Watches an already-installed local folder plugin, debounces saves, coalesces overlapping
 * reloads, triggers daemon + UI recompilation via the daemon reload API, and surfaces build
 * errors cleanly without exiting the watch loop.
 */
import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PluginSummary } from "@gomsoon/protocol";

export interface PluginDevIo {
  out: (line: string) => void;
  error: (line: string) => void;
  signal?: AbortSignal;
}

export interface PluginDevOptions {
  id: string;
  io: PluginDevIo;
  call: <T>(path: string, method?: string, body?: unknown) => Promise<T>;
  debounceMs?: number;
}

const IGNORED_SEGMENTS = new Set([".git", "node_modules", "dist", ".DS_Store"]);
const WATCHED_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css", ".html"]);

export function shouldIgnoreWatchPath(filename: string | null): boolean {
  if (!filename) return false;
  const normalized = filename.replace(/\\/g, "/");
  const parts = normalized.split("/");
  for (const part of parts) {
    if (IGNORED_SEGMENTS.has(part)) return true;
  }
  const base = parts.at(-1) ?? "";
  if (base.endsWith("~") || base.endsWith(".swp") || base.endsWith(".tmp") || base.startsWith(".#")) {
    return true;
  }
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return true;
  return !WATCHED_EXTENSIONS.has(base.slice(dot).toLowerCase());
}

function timestamp(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

export async function runPluginDev(options: PluginDevOptions): Promise<number> {
  const { id, io, call, debounceMs = 150 } = options;
  const pluginPath = `/api/plugins/${encodeURIComponent(id)}`;
  const { plugin } = await call<{ plugin: PluginSummary }>(pluginPath);
  if (plugin.source.kind !== "folder") {
    io.error(
      `Plugin "${plugin.id}" is installed from GitHub. Install a local folder with \`gomsoon plugin install ./folder\` first.`,
    );
    return 1;
  }

  const watchDir = plugin.source.path;
  io.out(`Watching ${plugin.id} (${watchDir}) — press Ctrl+C to stop.`);

  let watcher: FSWatcher | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let reloading = false;
  const queuedFiles = new Set<string>();
  const pendingFiles = new Set<string>();
  let closed = false;
  const contentHashes = new Map<string, string>();
  const recentReloads: number[] = [];
  const LOOP_WINDOW_MS = 3_000;
  const MAX_RELOADS_IN_WINDOW = 6;

  const hasContentChanged = async (relName: string): Promise<boolean> => {
    const full = path.join(watchDir, relName);
    try {
      const data = await readFile(full);
      const digest = createHash("sha256").update(data).digest("hex");
      const prev = contentHashes.get(relName);
      contentHashes.set(relName, digest);
      return prev !== digest;
    } catch {
      contentHashes.delete(relName);
      return true;
    }
  };

  let stopWatching: ((code: number) => void) | null = null;

  const triggerReload = async (changedFiles: string[]) => {
    if (closed || changedFiles.length === 0) return;
    if (reloading) {
      for (const file of changedFiles) pendingFiles.add(file);
      return;
    }
    const actuallyChanged: string[] = [];
    for (const file of changedFiles) {
      if (file === "source file" || (await hasContentChanged(file))) {
        actuallyChanged.push(file);
      }
    }
    if (actuallyChanged.length === 0) return;
    const label = actuallyChanged.length === 1 ? actuallyChanged[0]! : `${actuallyChanged[0]!} (+${actuallyChanged.length - 1} more)`;
    const now = Date.now();
    while (recentReloads.length > 0 && now - recentReloads[0]! > LOOP_WINDOW_MS) {
      recentReloads.shift();
    }
    recentReloads.push(now);
    if (recentReloads.length > MAX_RELOADS_IN_WINDOW) {
      io.error(
        `[${timestamp()}] Stopped watching ${id}: detected rapid reload loop (${MAX_RELOADS_IN_WINDOW}+ reloads in ${LOOP_WINDOW_MS / 1000}s). Check if the plugin writes watched files in ${watchDir}.`,
      );
      stopWatching?.(1);
      return;
    }
    reloading = true;
    try {
      const { plugin: updated } = await call<{ plugin: PluginSummary }>(`${pluginPath}/reload`, "POST");
      if (closed) return;
      if (updated.status === "failed") {
        io.error(`[${timestamp()}] Reload failed for ${updated.id}: ${updated.error ?? "Unknown error"}`);
      } else {
        const uiTag = updated.app ? `, ui ${updated.app.hash.slice(0, 8)}` : "";
        io.out(`[${timestamp()}] Reloaded ${updated.id} (${updated.status}${uiTag}) — ${label}`);
      }
    } catch (error) {
      if (!closed) {
        const message = error instanceof Error ? error.message : String(error);
        io.error(`[${timestamp()}] Reload error for ${id}: ${message}`);
      }
    } finally {
      reloading = false;
      if (pendingFiles.size > 0 && !closed) {
        const nextBatch = [...pendingFiles];
        pendingFiles.clear();
        void triggerReload(nextBatch);
      }
    }
  };

  return new Promise<number>((resolve) => {
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      closed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      watcher?.close();
      watcher = null;
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      io.signal?.removeEventListener("abort", onAbort);
      resolve(code);
    };
    stopWatching = finish;

    const onSignal = () => {
      io.out(`Stopped watching ${id}.`);
      finish(0);
    };
    const onAbort = () => finish(0);

    if (io.signal?.aborted) {
      finish(0);
      return;
    }
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    io.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      watcher = watch(watchDir, { recursive: true }, (_eventType, filename) => {
        if (closed) return;
        const name = typeof filename === "string" ? filename : null;
        if (shouldIgnoreWatchPath(name)) return;
        queuedFiles.add(name || "source file");
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          const batch = [...queuedFiles];
          queuedFiles.clear();
          void triggerReload(batch);
        }, debounceMs);
      });
      watcher.on("error", (err) => {
        io.error(`Watch error for ${id}: ${err.message}`);
        finish(1);
      });
    } catch (error) {
      io.error(`Could not watch ${watchDir}: ${error instanceof Error ? error.message : String(error)}`);
      finish(1);
    }
  });
}
