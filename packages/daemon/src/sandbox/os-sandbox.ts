import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SandboxMode } from "@gomsoon/protocol";

export const DEFAULT_SEATBELT_PATH = "/usr/bin/sandbox-exec";

export class SandboxInitError extends Error {
  readonly code = "SANDBOX_INIT_FAILED";
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SandboxInitError";
  }
}

export interface DeniedWriteRule {
  kind: "subpath" | "literal";
  path: string;
  /** Optional Seatbelt operation; defaults to `file-write*`. */
  op?: "file-write*" | "file-write-unlink";
}

export interface GitWriteScope {
  extraWriteDirs: string[];
  deniedWritePaths: DeniedWriteRule[];
}

export interface SeatbeltProfileOptions {
  workspaceDir: string;
  homeDir: string;
  extraWriteDirs: readonly string[];
  deniedWritePaths: readonly DeniedWriteRule[];
  extraRegexDenies?: readonly string[];
  extraCreateRegexDenies?: readonly string[];
  extraUnlinkRegexDenies?: readonly string[];
  blockedLocalPorts?: readonly number[];
  /** Exact local Unix domain socket paths allowed for outbound connect (e.g., turn confirmation socket). */
  allowedUnixSocketPaths?: readonly string[];
  /** When true, omit workspace and git directories from writable roots (e.g. Plan / read-only exec). */
  readOnly?: boolean;
}

export interface PrepareSandboxedSpawnInput {
  sandboxMode: SandboxMode;
  workspaceDir: string;
  command: string;
  args: readonly string[];
  env: Record<string, string | undefined>;
  /** Override for tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Override for tests; defaults to `/usr/bin/sandbox-exec`. */
  sandboxExecPath?: string;
  /** Override for tests; defaults to `os.homedir()`. */
  homeDir?: string;
  /** Localhost TCP ports blocked for outbound connections (e.g., daemon main HTTP/WS API). */
  blockedLocalPorts?: readonly number[];
  /** Exact local Unix domain socket paths allowed for outbound connect (e.g., turn confirmation socket). */
  allowedUnixSocketPaths?: readonly string[];
  /** When true, keep the workspace read-only while still allowing per-run temp/cache and provider state. */
  readOnly?: boolean;
}

export interface PreparedSandboxedSpawn {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
  /** Dedicated scratch directory holding the Seatbelt profile and per-run TMPDIR/cache. */
  sandboxTempDir?: string;
  /** Removes the per-run Seatbelt profile and temp directory. Safe to call multiple times. */
  cleanup: () => void;
}

const SENSITIVE_HOME_SUBPATHS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  join(".config", "gh"),
  join(".config", "gcloud"),
  join("Library", "Keychains"),
  join("Library", "LaunchAgents"),
  join("Library", "LaunchDaemons"),
  join("Library", "Application Support", "Gomsoon"),
] as const;

const SENSITIVE_HOME_LITERALS = [
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".zlogout",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".profile",
  ".gitconfig",
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".claude.json",
  join(".gomsoon", "config.json"),
  join(".gomsoon", "schedules.json"),
  join(".gomsoon", "agent-tools.json"),
] as const;

const FORBIDDEN_WORKSPACE_ROOTS = [
  "/",
  "/Users",
  "/Applications",
  "/System",
  "/Library",
  "/usr",
  "/opt",
  "/opt/homebrew",
  "/private/tmp",
  "/tmp",
  "/private/etc",
  "/etc",
  "/private/var",
  "/var",
] as const;

/**
 * Isolated provider state roots explicitly injected via env (e.g. Gomsoon account homes).
 * Executable configs, hooks, skills, agents, and credential files inside them are denied below.
 */
const ISOLATED_PROVIDER_ENV_KEYS = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GEMINI_CLI_HOME",
] as const;

/**
 * Narrow session/transcript subdirectories under default provider home dirs so default
 * logins can still write session transcripts/locks without making config/hooks/auth writable.
 */
const NARROW_PROVIDER_STATE_SUBDIRS = [
  join(".claude", "todos"),
  join(".claude", "debug"),
  join(".codex", "sessions"),
  join(".gemini", "tmp"),
] as const;

const PROTECTED_PROVIDER_SUBPATHS = [
  "hooks",
  "plugins",
  "agents",
  "skills",
  "commands",
  "rules",
  "memory",
  "output-styles",
  "workflows",
  "policies",
  ".agents",
] as const;

const PROTECTED_PROVIDER_LITERALS = [
  "settings.json",
  "settings.local.json",
  "config.toml",
  "config.json",
  "hooks.json",
  "auth.json",
  "credentials.json",
  ".credentials.json",
  "mcp.json",
  ".claude.json",
  "CLAUDE.md",
  "AGENTS.md",
  "AGENTS.override.md",
  "GEMINI.md",
] as const;

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function escapePosixEre(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsPath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep));
}

function canonicalPath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    const resolved = resolve(targetPath);
    const parent = dirname(resolved);
    if (parent !== resolved) {
      try {
        return join(realpathSync(parent), relative(parent, resolved));
      } catch {
        return resolved;
      }
    }
    return resolved;
  }
}

function isSensitivePath(target: string, homeReal: string): boolean {
  for (const rel of SENSITIVE_HOME_SUBPATHS) {
    const full = canonicalPath(join(homeReal, rel));
    if (containsPath(full, target) || containsPath(target, full)) return true;
  }
  for (const rel of SENSITIVE_HOME_LITERALS) {
    const full = canonicalPath(join(homeReal, rel));
    if (target === full) return true;
  }
  return false;
}

function isSafeWritableRoot(dir: string, homeReal: string): boolean {
  if (!dir || !isAbsolute(dir)) return false;
  const real = canonicalPath(dir);
  if (real === "/" || real === homeReal || containsPath(real, homeReal)) return false;
  for (const forbidden of FORBIDDEN_WORKSPACE_ROOTS) {
    if (real === forbidden || real === canonicalPath(forbidden)) return false;
  }
  // Protect `~/.gomsoon` itself and its state files/plugins, while allowing individual
  // managed worktrees (`~/.gomsoon/worktrees/<name>`) and isolated account homes (`~/.gomsoon/accounts/<name>`).
  const gomsoonHome = canonicalPath(join(homeReal, ".gomsoon"));
  if (containsPath(gomsoonHome, real)) {
    const allowedParents = [
      canonicalPath(join(gomsoonHome, "worktrees")),
      canonicalPath(join(gomsoonHome, "accounts")),
    ];
    const inAllowedSubdir = allowedParents.some(
      (parent) => real !== parent && containsPath(parent, real),
    );
    if (!inAllowedSubdir) return false;
  }
  if (isSensitivePath(real, homeReal)) return false;
  return true;
}

function filterSafeExtraWriteDirs(dirs: readonly string[], homeReal: string): string[] {
  const unique = new Set<string>();
  for (const raw of dirs) {
    if (!isSafeWritableRoot(raw, homeReal)) continue;
    unique.add(canonicalPath(raw));
  }
  return [...unique];
}

function looksLikeGitDir(dir: string): boolean {
  return existsSync(join(dir, "HEAD")) || existsSync(join(dir, "objects"));
}

function protectGitDir(gitDirReal: string, deniedWritePaths: DeniedWriteRule[], repoRootDir?: string): void {
  deniedWritePaths.push(
    { kind: "subpath", path: join(gitDirReal, "hooks") },
    { kind: "literal", path: join(gitDirReal, "config") },
    { kind: "literal", path: join(gitDirReal, "config.worktree") },
    { kind: "literal", path: join(gitDirReal, "commondir") },
    { kind: "literal", path: join(gitDirReal, "gitdir") },
    // Prevent renaming or unlinking the git directory itself to bypass path-based denies.
    { kind: "literal", path: gitDirReal, op: "file-write-unlink" },
  );
  // If core.hooksPath is configured in git config (e.g. Husky), protect that hooks directory
  // and its ancestor directories inside the repository against writes and renames.
  try {
    const cfg = readFileSync(join(gitDirReal, "config"), "utf8");
    const match = /^\s*hooksPath\s*=\s*(.+)$/im.exec(cfg);
    if (match?.[1]) {
      const rawPath = match[1].trim().replace(/^["']|["']$/g, "");
      if (rawPath && rawPath !== "/dev/null") {
        const base = repoRootDir ? canonicalPath(repoRootDir) : dirname(gitDirReal);
        const hooksReal = canonicalPath(isAbsolute(rawPath) ? rawPath : resolve(base, rawPath));
        deniedWritePaths.push(
          { kind: "subpath", path: hooksReal },
          { kind: "literal", path: hooksReal, op: "file-write-unlink" },
        );
        // Protect parent directories between repo root and hooksPath (e.g. `.husky` for `.husky/_`).
        if (containsPath(base, hooksReal) && hooksReal !== base) {
          let cur = dirname(hooksReal);
          while (cur !== base && containsPath(base, cur)) {
            deniedWritePaths.push(
              { kind: "subpath", path: cur },
              { kind: "literal", path: cur, op: "file-write-unlink" },
            );
            cur = dirname(cur);
          }
        }
      }
    }
  } catch {
    // No readable config file.
  }
}

/**
 * Inspects `<workspaceDir>/.git` (or enclosing repo `.git` for subfolders) so
 * `git status`/`add`/`commit` work inside regular repos, subfolders, and Git worktrees
 * while protecting `hooks`, `config`, `config.worktree`, `commondir`, and `.git` pointers.
 */
export function resolveGitWriteScope(workspaceDir: string, homeDir = homedir()): GitWriteScope {
  const wsReal = canonicalPath(workspaceDir);
  const homeReal = canonicalPath(homeDir);
  const extraWriteDirs: string[] = [];
  const deniedWritePaths: DeniedWriteRule[] = [
    { kind: "subpath", path: join(wsReal, ".git", "hooks") },
    { kind: "literal", path: join(wsReal, ".git", "config") },
    { kind: "literal", path: join(wsReal, ".git", "config.worktree") },
  ];

  // Walk up to find the nearest `.git` entry if workspaceDir is a repository subfolder.
  let probe = wsReal;
  let dotGit: string | null = null;
  let stat: ReturnType<typeof lstatSync> | null = null;
  while (true) {
    const candidate = join(probe, ".git");
    try {
      stat = lstatSync(candidate);
      dotGit = candidate;
      break;
    } catch {
      const parent = dirname(probe);
      if (parent === probe || parent === "/" || parent === homeReal) break;
      probe = parent;
    }
  }

  if (!dotGit || !stat) {
    deniedWritePaths.push({ kind: "literal", path: join(wsReal, ".git") });
    return { extraWriteDirs, deniedWritePaths };
  }

  if (stat.isSymbolicLink()) {
    // Protect the symlink itself from replacement, then inspect its canonical target.
    deniedWritePaths.push({ kind: "literal", path: dotGit });
    const targetReal = canonicalPath(dotGit);
    if (isSafeWritableRoot(targetReal, homeReal) && looksLikeGitDir(targetReal)) {
      extraWriteDirs.push(targetReal);
      protectGitDir(targetReal, deniedWritePaths, dirname(dotGit));
    }
    return { extraWriteDirs, deniedWritePaths };
  }

  if (stat.isDirectory()) {
    const gitDirReal = canonicalPath(dotGit);
    if (gitDirReal !== join(wsReal, ".git") && isSafeWritableRoot(gitDirReal, homeReal) && looksLikeGitDir(gitDirReal)) {
      extraWriteDirs.push(gitDirReal);
    }
    protectGitDir(gitDirReal, deniedWritePaths, dirname(dotGit));
    return { extraWriteDirs, deniedWritePaths };
  }

  if (stat.isFile()) {
    deniedWritePaths.push({ kind: "literal", path: dotGit });
    try {
      const content = readFileSync(dotGit, "utf8");
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (match?.[1]) {
        const gitDirReal = canonicalPath(resolve(dirname(dotGit), match[1].trim()));
        if (isSafeWritableRoot(gitDirReal, homeReal) && looksLikeGitDir(gitDirReal)) {
          extraWriteDirs.push(gitDirReal);
          protectGitDir(gitDirReal, deniedWritePaths, dirname(dotGit));

          const commonDirFile = join(gitDirReal, "commondir");
          try {
            const commonRel = readFileSync(commonDirFile, "utf8").trim();
            if (commonRel) {
              const commonReal = canonicalPath(resolve(gitDirReal, commonRel));
              if (isSafeWritableRoot(commonReal, homeReal) && looksLikeGitDir(commonReal)) {
                extraWriteDirs.push(commonReal);
                protectGitDir(commonReal, deniedWritePaths, dirname(dotGit));
              }
            }
          } catch {
            // No commondir file; gitDirReal alone is sufficient.
          }
        }
      }
    } catch {
      // Unreadable `.git` file; workspace remains sandboxed without adding extra dirs.
    }
  }

  return { extraWriteDirs, deniedWritePaths };
}

export function buildWorkspaceWriteSeatbeltProfile(options: SeatbeltProfileOptions): string {
  const wsReal = canonicalPath(options.workspaceDir);
  const homeReal = canonicalPath(options.homeDir);
  if (!isSafeWritableRoot(wsReal, homeReal)) {
    throw new SandboxInitError(
      `Refusing to enable Workspace-Write sandbox on broad or sensitive root (${wsReal}).`,
    );
  }
  const extraDirs = filterSafeExtraWriteDirs(options.extraWriteDirs, homeReal);

  const allowEntries = [
    '(literal "/dev/null")',
    '(literal "/dev/zero")',
    '(literal "/dev/tty")',
    '(literal "/dev/dtracehelper")',
    '(regex #"^/dev/ttys[0-9]+$")',
    ...(options.readOnly ? [] : [`(subpath "${escapeSeatbeltString(wsReal)}")`]),
    ...extraDirs.map((dir) => `(subpath "${escapeSeatbeltString(dir)}")`),
  ];

  const denyWriteAll = new Set<string>();
  const denyWriteUnlink = new Set<string>();

  const addDeny = (rule: DeniedWriteRule) => {
    const resolved = canonicalPath(rule.path);
    const set = rule.op === "file-write-unlink" ? denyWriteUnlink : denyWriteAll;
    set.add(`(${rule.kind} "${escapeSeatbeltString(resolved)}")`);
    if (resolved !== rule.path && isAbsolute(rule.path)) {
      set.add(`(${rule.kind} "${escapeSeatbeltString(rule.path)}")`);
    }
  };

  // Deny renaming/unlinking writable roots so path-based deny rules cannot be sidestepped by rename.
  addDeny({ kind: "literal", path: wsReal, op: "file-write-unlink" });
  for (const dir of extraDirs) {
    addDeny({ kind: "literal", path: dir, op: "file-write-unlink" });
  }

  for (const rel of SENSITIVE_HOME_SUBPATHS) {
    addDeny({ kind: "subpath", path: join(homeReal, rel) });
  }
  for (const rel of SENSITIVE_HOME_LITERALS) {
    addDeny({ kind: "literal", path: join(homeReal, rel) });
  }
  // Protect default provider executable configs, hooks, plugins, and credential files.
  for (const providerDir of [".claude", ".codex", ".gemini"]) {
    const base = join(homeReal, providerDir);
    for (const sub of PROTECTED_PROVIDER_SUBPATHS) {
      addDeny({ kind: "subpath", path: join(base, sub) });
    }
    for (const lit of PROTECTED_PROVIDER_LITERALS) {
      addDeny({ kind: "literal", path: join(base, lit) });
    }
  }
  for (const rule of options.deniedWritePaths) {
    addDeny(rule);
  }

  // POSIX ERE regex denies for git hooks, config, and pointer files (anchored to `.git/`,
  // `.git/worktrees/<name>/`, or `.git/modules/.../` so branches like `refs/heads/feat/config` still work),
  // plus workspace-level executable agent configs, hooks, rules, skills, agents, and commands.
  // Accepted risk: tracked prose files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`) inside the active
  // workspace remain writable in Workspace-Write mode so developers can edit repo docs normally.
  const gitRegexDenies = [
    '(regex #"/\\.[gG][iI][tT](/([wW][oO][rR][kK][tT][rR][eE][eE][sS]/[^/]+|[mM][oO][dD][uU][lL][eE][sS]/.*))?/([hH][oO][oO][kK][sS](/.*)?|[cC][oO][nN][fF][iI][gG](\\.worktree)?|[cC][oO][mM][mM][oO][nN][dD][iI][rR]|[gG][iI][tT][dD][iI][rR])$")',
    '(regex #"/\\.[cC][lL][aA][uU][dD][eE]/([sS][eE][tT][tT][iI][nN][gG][sS](\\.[lL][oO][cC][aA][lL])?\\.[jJ][sS][oO][nN]|([hH][oO][oO][kK][sS]|[aA][gG][eE][nN][tT][sS]|[sS][kK][iI][lL][lL][sS]|[cC][oO][mM][mM][aA][nN][dD][sS])(/.*)?)$")',
    '(regex #"/\\.[mM][cC][pP]\\.[jJ][sS][oO][nN]$")',
    '(regex #"/\\.[cC][oO][dD][eE][xX]/([cC][oO][nN][fF][iI][gG]\\.[tT][oO][mM][lL]|[hH][oO][oO][kK][sS]\\.[jJ][sS][oO][nN]|([hH][oO][oO][kK][sS]|[rR][uU][lL][eE][sS])(/.*)?)$")',
    '(regex #"/\\.[gG][eE][mM][iI][nN][iI]/[sS][eE][tT][tT][iI][nN][gG][sS]\\.[jJ][sS][oO][nN]$")',
    ...(options.extraRegexDenies ?? []),
  ];
  const wsPattern = escapeSeatbeltString(escapePosixEre(wsReal));
  // Deny creating or renaming into any `.git` entry, `.git/modules` subtree, or workspace agent
  // config directories (`.claude`, `.codex`, `.gemini`) to prevent staged directory swaps.
  const gitCreateRegexDenies = [
    '(regex #"/\\.[gG][iI][tT]$")',
    '(regex #"/\\.[gG][iI][tT]/[mM][oO][dD][uU][lL][eE][sS](/.*)?$")',
    `(regex #"^${wsPattern}(/.*)?/\\.([cC][lL][aA][uU][dD][eE]|[cC][oO][dD][eE][xX]|[gG][eE][mM][iI][nN][iI])$")`,
    ...(options.extraCreateRegexDenies ?? []),
  ];
  // Deny renaming/unlinking git directory containers (`.git`, `.git/worktrees`, and any
  // directory depth under `.git/modules`) and workspace agent config directories without
  // blocking git lockfile unlinks (`.git/index.lock`).
  const gitUnlinkRegexDenies = [
    '(regex #"/\\.[gG][iI][tT](/[wW][oO][rR][kK][tT][rR][eE][eE][sS](/[^/]+)?)?$")',
    '(require-all (vnode-type DIRECTORY) (regex #"/\\.[gG][iI][tT]/[mM][oO][dD][uU][lL][eE][sS](/.*)?$"))',
    `(regex #"^${wsPattern}(/.*)?/\\.([cC][lL][aA][uU][dD][eE]|[cC][oO][dD][eE][xX]|[gG][eE][mM][iI][nN][iI])$")`,
    ...(options.extraUnlinkRegexDenies ?? []),
  ];

  const blockedPorts = (options.blockedLocalPorts ?? []).filter(
    (p) => Number.isInteger(p) && p > 0 && p <= 65535,
  );
  const allowedUnixSockets = new Set<string>();
  for (const raw of options.allowedUnixSocketPaths ?? []) {
    if (!raw || !isAbsolute(raw) || /[\0\r\n]/.test(raw)) continue;
    allowedUnixSockets.add(resolve(raw));
    allowedUnixSockets.add(canonicalPath(raw));
  }
  const networkDenyBlock = [
    '(deny network-outbound (remote unix-socket))',
    '(allow network-outbound (remote unix-socket (path-literal "/private/var/run/syslog")))',
    '(allow network-outbound (remote unix-socket (path-literal "/var/run/syslog")))',
    '(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
    '(allow network-outbound (remote unix-socket (path-literal "/var/run/mDNSResponder")))',
    ...[...allowedUnixSockets].map(
      (sockPath) =>
        `(allow network-outbound (remote unix-socket (path-literal "${escapeSeatbeltString(sockPath)}")))`,
    ),
    ...(blockedPorts.length > 0
      ? [`(deny network-outbound\n  ${blockedPorts.map((p) => `(remote ip "localhost:${p}")`).join("\n  ")})`]
      : []),
  ].join("\n");

  const unlinkEntries = [...denyWriteUnlink, ...gitUnlinkRegexDenies];
  const unlinkBlock =
    unlinkEntries.length > 0
      ? `\n(deny file-write-unlink\n  ${unlinkEntries.join("\n  ")})`
      : "";

  return `(version 1)
(allow default)
(deny job-creation)
(deny lsopen)
(deny appleevent-send)
(deny signal)
(allow signal (target same-sandbox))
(deny user-preference-write)
(deny file-link)
${networkDenyBlock}
(deny file-write*)
(allow file-write*
  ${allowEntries.join("\n  ")})
(deny file-write*
  ${[...denyWriteAll, ...gitRegexDenies].join("\n  ")})
(deny file-write-create
  ${gitCreateRegexDenies.join("\n  ")})${unlinkBlock}
`;
}

export function isSandboxExecAvailable(sandboxExecPath = DEFAULT_SEATBELT_PATH): boolean {
  try {
    accessSync(sandboxExecPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Verifies the host macOS Seatbelt runtime is present and executable.
 * Used for fail-closed checks including providers that apply their own Seatbelt profile.
 */
export function assertMacSeatbeltRuntime(options: {
  platform?: NodeJS.Platform;
  sandboxExecPath?: string;
} = {}): string {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new SandboxInitError(
      "OS write sandboxing (Workspace-Write) is currently supported only on macOS. Disable the sandbox or run on macOS.",
    );
  }
  const sandboxExec = options.sandboxExecPath ?? DEFAULT_SEATBELT_PATH;
  if (!isSandboxExecAvailable(sandboxExec)) {
    throw new SandboxInitError(
      `OS write sandbox runtime (${sandboxExec}) is not available or not executable on this Mac. Execution aborted to avoid running unsandboxed.`,
    );
  }
  return sandboxExec;
}

function protectProviderRoot(root: string, denied: DeniedWriteRule[]): void {
  for (const sub of PROTECTED_PROVIDER_SUBPATHS) {
    denied.push({ kind: "subpath", path: join(root, sub) });
  }
  for (const lit of PROTECTED_PROVIDER_LITERALS) {
    denied.push({ kind: "literal", path: join(root, lit) });
  }
  denied.push({ kind: "literal", path: join(root, ".agents"), op: "file-write-unlink" });
}

function collectExtraWriteDirsAndProtections(
  env: Record<string, string | undefined>,
  homeReal: string,
): {
  dirs: string[];
  denied: DeniedWriteRule[];
  regexDenies: string[];
  createRegexDenies: string[];
  unlinkRegexDenies: string[];
} {
  const dirs: string[] = [];
  const denied: DeniedWriteRule[] = [];
  const regexDenies: string[] = [];
  const createRegexDenies: string[] = [];
  const unlinkRegexDenies: string[] = [];

  // Narrow default provider session-state subdirectories (never config/hooks/auth).
  for (const rel of NARROW_PROVIDER_STATE_SUBDIRS) {
    const full = join(homeReal, rel);
    if (existsSync(full)) dirs.push(full);
  }

  // Isolated provider state directories explicitly injected via env (e.g. Gomsoon account homes),
  // with executable configs, hooks, plugins, instructions, and memory denied at top level,
  // nested `.gemini/`, and `projects/<slug>/memory`.
  for (const key of ISOLATED_PROVIDER_ENV_KEYS) {
    const value = env[key]?.trim();
    if (!value || !isAbsolute(value)) continue;
    dirs.push(value);
    protectProviderRoot(value, denied);
    const rootReal = canonicalPath(value);
    const rootPattern = escapeSeatbeltString(escapePosixEre(rootReal));
    regexDenies.push(`(regex #"^${rootPattern}/projects/[^/]+/memory(/.*)?$")`);
    createRegexDenies.push(`(regex #"^${rootPattern}/projects/[^/]+/memory$")`);
    unlinkRegexDenies.push(`(regex #"^${rootPattern}/projects(/[^/]+)?$")`);
    if (key === "GEMINI_CLI_HOME") {
      const geminiDir = join(value, ".gemini");
      protectProviderRoot(geminiDir, denied);
      denied.push({ kind: "literal", path: geminiDir, op: "file-write-unlink" });
    }
  }
  return { dirs, denied, regexDenies, createRegexDenies, unlinkRegexDenies };
}

/**
 * Prepares a command invocation under the requested OS write sandbox.
 * Fails closed with `SandboxInitError` when `workspace-write` cannot be initialized.
 */
export function prepareSandboxedSpawn(input: PrepareSandboxedSpawnInput): PreparedSandboxedSpawn {
  if (input.sandboxMode === "off") {
    return {
      command: input.command,
      args: [...input.args],
      env: { ...input.env },
      cleanup: () => undefined,
    };
  }

  const sandboxExec = assertMacSeatbeltRuntime({
    platform: input.platform,
    sandboxExecPath: input.sandboxExecPath,
  });

  let wsReal: string;
  try {
    const stat = lstatSync(input.workspaceDir);
    if (!stat.isDirectory() && !stat.isSymbolicLink()) {
      throw new Error("not a directory");
    }
    wsReal = realpathSync(input.workspaceDir);
  } catch (error) {
    throw new SandboxInitError(
      `OS write sandbox could not resolve workspace directory (${input.workspaceDir}). Execution aborted to avoid running unsandboxed.`,
      { cause: error },
    );
  }

  const homeReal = canonicalPath(input.homeDir ?? homedir());
  if (!isSafeWritableRoot(wsReal, homeReal)) {
    throw new SandboxInitError(
      `Refusing to enable Workspace-Write sandbox on root, system, or home directory (${wsReal}).`,
    );
  }

  let sandboxTempDir: string | undefined;
  try {
    sandboxTempDir = realpathSync(mkdtempSync(join(tmpdir(), "gomsoon-sb-")));
    chmodSync(sandboxTempDir, 0o700);
    const runTmpDir = join(sandboxTempDir, "tmp");
    const runCacheDir = join(sandboxTempDir, "cache");
    mkdirSync(runTmpDir, { mode: 0o700 });
    mkdirSync(runCacheDir, { mode: 0o700 });

    const gitScope = input.readOnly ? { extraWriteDirs: [], deniedWritePaths: [] } : resolveGitWriteScope(wsReal, homeReal);
    const providerScope = collectExtraWriteDirsAndProtections(input.env, homeReal);
    const profile = buildWorkspaceWriteSeatbeltProfile({
      workspaceDir: wsReal,
      homeDir: homeReal,
      extraWriteDirs: [runTmpDir, runCacheDir, ...gitScope.extraWriteDirs, ...providerScope.dirs],
      deniedWritePaths: [...gitScope.deniedWritePaths, ...providerScope.denied],
      extraRegexDenies: providerScope.regexDenies,
      extraCreateRegexDenies: providerScope.createRegexDenies,
      extraUnlinkRegexDenies: providerScope.unlinkRegexDenies,
      blockedLocalPorts: input.blockedLocalPorts,
      allowedUnixSocketPaths: input.allowedUnixSocketPaths,
      readOnly: input.readOnly,
    });

    const profilePath = join(sandboxTempDir, "workspace-write.sb");
    writeFileSync(profilePath, profile, { mode: 0o600 });

    let cleaned = false;
    const dirToClean = sandboxTempDir;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      try {
        rmSync(dirToClean, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup
      }
    };

    return {
      command: sandboxExec,
      args: ["-f", profilePath, input.command, ...input.args],
      env: {
        ...input.env,
        TMPDIR: runTmpDir,
        XDG_CACHE_HOME: runCacheDir,
        NPM_CONFIG_CACHE: join(runCacheDir, "npm"),
      },
      sandboxTempDir: dirToClean,
      cleanup,
    };
  } catch (error) {
    if (sandboxTempDir) {
      try {
        rmSync(sandboxTempDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    if (error instanceof SandboxInitError) throw error;
    throw new SandboxInitError(
      `OS write sandbox failed to initialize its Seatbelt profile: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
