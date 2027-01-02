/** Event-driven refresh of remote base refs so squash-merge checks stay accurate without polling. */
import { runGit } from "../git/run-git.js";
import { defaultBase } from "./repository.js";

const ARCHIVE_FETCH_TIMEOUT_MS = 5_000;
const BACKGROUND_FETCH_TIMEOUT_MS = 10_000;
const ARCHIVE_COOLDOWN_MS = 3_000;
const BACKGROUND_COOLDOWN_MS = 15_000;

export type RemoteSyncMode = "background" | "archive";

interface RemoteTarget {
  remote: string;
  branch: string;
}

export class RemoteSync {
  private readonly inFlight = new Map<string, Promise<boolean>>();
  private readonly active = new Set<Promise<boolean>>();
  private readonly lastAttemptAt = new Map<string, number>();
  private readonly abort = new AbortController();
  private closed = false;

  async close(): Promise<void> {
    this.closed = true;
    this.abort.abort();
    const pending = [...this.active, ...this.inFlight.values()];
    this.inFlight.clear();
    await Promise.allSettled(pending);
  }

  /**
   * Fetches only the remote base branch into its remote-tracking ref (never touching local branches).
   * Always returns false instead of throwing when offline, unauthenticated, or timed out.
   */
  refresh(
    cwd: string,
    commonDir: string,
    baseRef: string | null | undefined,
    mode: RemoteSyncMode,
  ): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    const task = (async () => {
      try {
        const targets = await resolveRemoteTargets(cwd, baseRef, this.abort.signal);
        for (const target of targets) {
          if (this.closed || this.abort.signal.aborted) return false;
          if (await this.fetchTarget(cwd, commonDir, target, mode)) return true;
        }
        return false;
      } catch {
        return false;
      }
    })();
    this.active.add(task);
    void task.finally(() => this.active.delete(task));
    return task;
  }

  private async fetchTarget(
    cwd: string,
    commonDir: string,
    target: RemoteTarget,
    mode: RemoteSyncMode,
  ): Promise<boolean> {
    if (this.closed || this.abort.signal.aborted) return false;
    const key = `${commonDir}\0${target.remote}\0${target.branch}`;
    const existing = this.inFlight.get(key);
    if (existing) {
      return mode === "archive" ? waitAtMost(existing, ARCHIVE_FETCH_TIMEOUT_MS) : existing;
    }

    const cooldownMs = mode === "archive" ? ARCHIVE_COOLDOWN_MS : BACKGROUND_COOLDOWN_MS;
    const last = this.lastAttemptAt.get(key);
    if (last !== undefined && Date.now() - last < cooldownMs) return false;

    const timeoutMs = mode === "archive" ? ARCHIVE_FETCH_TIMEOUT_MS : BACKGROUND_FETCH_TIMEOUT_MS;
    const job = fetchRemoteBranch(cwd, target, timeoutMs, this.abort.signal)
      .catch(() => false)
      .finally(() => {
        this.lastAttemptAt.set(key, Date.now());
        if (this.inFlight.get(key) === job) this.inFlight.delete(key);
      });

    this.inFlight.set(key, job);
    return job;
  }
}

async function resolveRemoteTargets(
  cwd: string,
  baseRef: string | null | undefined,
  signal: AbortSignal,
): Promise<RemoteTarget[]> {
  if (signal.aborted) return [];
  const remotesRes = await runGit(cwd, ["remote"], undefined, undefined, {
    timeoutMs: ARCHIVE_FETCH_TIMEOUT_MS,
    signal,
  });
  if (remotesRes.exitCode !== 0 || signal.aborted) return [];
  const remotes = new Set(remotesRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean));
  if (remotes.size === 0) return [];

  const parse = (ref: string | null | undefined): RemoteTarget | null => {
    if (!ref) return null;
    const normalized = ref.replace(/^refs\/remotes\//, "");
    const slash = normalized.indexOf("/");
    if (slash <= 0 || slash === normalized.length - 1) return null;
    const remote = normalized.slice(0, slash);
    const branch = normalized.slice(slash + 1);
    return remotes.has(remote) ? { remote, branch } : null;
  };

  const targets: RemoteTarget[] = [];
  const add = (target: RemoteTarget | null) => {
    if (!target) return;
    if (!targets.some((t) => t.remote === target.remote && t.branch === target.branch)) {
      targets.push(target);
    }
  };

  add(parse(baseRef));
  if (signal.aborted) return [];
  try {
    add(parse(await defaultBase(cwd)));
  } catch {
    // Ignore when no default base can be resolved.
  }
  return targets;
}

async function fetchRemoteBranch(
  cwd: string,
  { remote, branch }: RemoteTarget,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  const refspec = `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`;
  const result = await runGit(
    cwd,
    [
      "-c",
      "credential.interactive=never",
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-auto-maintenance",
      "--",
      remote,
      refspec,
    ],
    undefined,
    {
      GCM_INTERACTIVE: "never",
      SSH_ASKPASS_REQUIRE: "never",
    },
    { timeoutMs, signal },
  );
  return result.exitCode === 0;
}

async function waitAtMost(promise: Promise<boolean>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
