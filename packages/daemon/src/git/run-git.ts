import { execFile } from "node:child_process";

/**
 * Git on a repository Gomsoon does not control: the repository's hooks, file monitor and diff
 * tool never run, and the daemon's own environment may not point git at another repository.
 * A caller that reads or writes file content also passes `resolveFilterNeutralizationEnv`.
 */
const GIT_TIMEOUT_MS = 15_000;

/** Variables that would send git somewhere other than the folder it is run in. */
const REPOSITORY_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_CEILING_DIRECTORIES",
];

function gitEnv(extraEnv: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    LC_ALL: "C",
  };
  for (const name of REPOSITORY_ENV) delete env[name];
  return { ...env, ...extraEnv };
}

export interface GitExecResult {
  /** -1 when git did not run to an exit of its own: not started, killed or cut off. */
  exitCode: number;
  stdout: string;
  stderr: string;
  maxBufferExceeded: boolean;
}

const BASE_SAFE_GIT_ARGS: readonly string[] = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "safe.bareRepository=explicit",
  "-c",
  "diff.external=",
  "-c",
  "diff.submodule=short",
  "-c",
  "core.quotepath=false",
];

export function runGit(
  cwd: string,
  args: string[],
  maxBuffer = 16 * 1024 * 1024,
  extraEnv?: Record<string, string>,
  options: { timeoutMs?: number; input?: string; signal?: AbortSignal } = {},
): Promise<GitExecResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ exitCode: -1, stdout: "", stderr: "aborted", maxBufferExceeded: false });
  }
  return new Promise((resolvePromise) => {
    const child = execFile(
      "git",
      [...BASE_SAFE_GIT_ARGS, ...args],
      {
        cwd,
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer,
        encoding: "utf8",
        env: gitEnv(extraEnv),
        signal: options.signal,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ exitCode: 0, stdout, stderr, maxBufferExceeded: false });
          return;
        }
        // A number when git exited; a name, or nothing, when it did not.
        const { code } = error as { code?: unknown };
        const maxBufferExceeded = code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        const exited = typeof code === "number";
        resolvePromise({
          // Never 1 for those: callers read that as git answering "no".
          exitCode: exited ? code : -1,
          stdout: stdout ?? "",
          stderr: exited ? (stderr ?? "") : stderr || error.message,
          maxBufferExceeded,
        });
      },
    );
    if (options.input !== undefined) {
      // Git that ended early says why through its exit, not through this pipe.
      child.stdin?.on("error", () => {});
      child.stdin?.end(options.input);
    }
  });
}

/** Overrides for the filters, merge drivers and hooks a repository's own config would run. */
export async function resolveFilterNeutralizationEnv(
  repoRoot: string,
): Promise<Record<string, string>> {
  const res = await runGit(repoRoot, [
    "config",
    "--includes",
    "--show-scope",
    "--name-only",
    "-z",
    "--get-regexp",
    "^(filter\\..*\\.(clean|smudge|process|required)|merge\\..*\\.driver|hook\\..*\\.(command|event))$",
  ]);
  // git config --get-regexp exits 1 when no keys match; any other non-zero exit fails closed.
  if (res.exitCode !== 0 && res.exitCode !== 1) {
    throw new Error(
      res.stderr.trim() || "Failed to inspect repository git filter configuration",
    );
  }
  if (res.exitCode === 1 || !res.stdout) {
    return {};
  }
  const tokens = res.stdout.split("\0");
  const names = new Set<string>();
  const mergeDrivers = new Set<string>();
  const hooks = new Set<string>();
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const scope = tokens[i];
    const key = tokens[i + 1];
    if (scope !== "local" && scope !== "worktree") continue;
    if (!key) continue;
    const hook = /^hook\.([\s\S]+)\.(?:command|event)$/i.exec(key)?.[1];
    if (hook) hooks.add(hook);
    const driver = /^merge\.([\s\S]+)\.driver$/i.exec(key)?.[1];
    if (driver) mergeDrivers.add(driver);
    const match = /^filter\.([\s\S]+)\.(?:clean|smudge|process|required)$/i.exec(key);
    if (match?.[1]) {
      names.add(match[1]);
    }
  }
  if (names.size === 0 && mergeDrivers.size === 0 && hooks.size === 0) {
    return {};
  }
  // Use GIT_CONFIG_COUNT/KEY_n/VALUE_n so filter names containing '=' are neutralized safely.
  const env: Record<string, string> = {};
  let idx = 0;
  const pushOverride = (key: string, value: string) => {
    env[`GIT_CONFIG_KEY_${idx}`] = key;
    env[`GIT_CONFIG_VALUE_${idx}`] = value;
    idx += 1;
  };
  for (const name of names) {
    pushOverride(`filter.${name}.clean`, "");
    pushOverride(`filter.${name}.smudge`, "");
    pushOverride(`filter.${name}.process`, "");
    pushOverride(`filter.${name}.required`, "false");
  }
  // A driver that always fails leaves a conflict: nothing is called merged on its word.
  for (const name of mergeDrivers) pushOverride(`merge.${name}.driver`, "false");
  for (const name of hooks) pushOverride(`hook.${name}.enabled`, "false");
  env["GIT_CONFIG_COUNT"] = String(idx);
  return env;
}
