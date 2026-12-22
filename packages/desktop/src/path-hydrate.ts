import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";

export const PATH_SENTINEL_START = "__GOMSOON_PATH_START__";
export const PATH_SENTINEL_END = "__GOMSOON_PATH_END__";

export function extractSentinelPath(rawStdout: string): string | null {
  const startIdx = rawStdout.indexOf(PATH_SENTINEL_START);
  if (startIdx === -1) return null;
  const contentStart = startIdx + PATH_SENTINEL_START.length;
  const endIdx = rawStdout.indexOf(PATH_SENTINEL_END, contentStart);
  if (endIdx === -1) return null;
  return rawStdout.slice(contentStart, endIdx).trim();
}

export function buildCommonUserPathEntries(home = homedir()): string[] {
  return [
    join(home, ".local/bin"),
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    join(home, ".volta/bin"),
    join(home, ".local/share/mise/shims"),
    join(home, ".asdf/shims"),
    join(home, "Library/pnpm"),
    join(home, ".fnm/current/bin"),
    join(home, ".npm-global/bin"),
    join(home, ".bun/bin"),
    join(home, ".cargo/bin"),
  ];
}

const SYSTEM_PATH_DIRS = new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);

// Merge PATH so user shell entries and common user/Homebrew/toolchain dirs take precedence
// BEFORE Finder's minimal system PATH (/usr/bin:/bin:/usr/sbin:/sbin), deduplicated in order.
export function mergeGuiProcessPath(options: {
  existingPath: string;
  shellPath?: string | null;
  fallbackDirs?: readonly string[];
  sep?: string;
}): string {
  const sep = options.sep ?? delimiter;
  const seen = new Set<string>();
  const ordered: string[] = [];

  const add = (entry: string) => {
    const trimmed = entry.trim();
    if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r")) return;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      ordered.push(trimmed);
    }
  };

  const shellEntries = options.shellPath ? options.shellPath.split(sep) : [];
  for (const entry of shellEntries) {
    if (!SYSTEM_PATH_DIRS.has(entry.trim())) {
      add(entry);
    }
  }
  for (const entry of options.fallbackDirs ?? []) {
    add(entry);
  }
  for (const entry of shellEntries) {
    add(entry);
  }
  for (const entry of options.existingPath.split(sep)) {
    add(entry);
  }

  return ordered.join(sep);
}

export function probeLoginShellPath(shell: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "win32") return null;
  const shellName = basename(shell).toLowerCase();
  const cmd =
    shellName === "fish"
      ? `printf "${PATH_SENTINEL_START}%s${PATH_SENTINEL_END}" (string join : $PATH)`
      : `printf "${PATH_SENTINEL_START}%s${PATH_SENTINEL_END}" "$PATH"`;

  // Try interactive login shell first so ~/.zshrc toolchains (nvm, fnm, volta, mise, pnpm) load,
  // then fall back to non-interactive login shell.
  const argSets: string[][] =
    shellName === "fish" ? [["-ilc", cmd], ["-lc", cmd]] : [["-ilc", cmd], ["-lc", cmd]];

  for (const args of argSets) {
    try {
      const stdout = execFileSync(shell, args, {
        timeout: 2500,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          ...process.env,
          DISABLE_AUTO_UPDATE: "true",
          ZSH_DISABLE_COMPFIX: "true",
        },
      });
      const extracted = extractSentinelPath(stdout);
      if (extracted) return extracted;
    } catch {
      // Try next fallback shell mode.
    }
  }
  return null;
}

export function hydrateGuiProcessPath(env: NodeJS.ProcessEnv = process.env): void {
  if (process.platform === "win32") return;
  const shell = env["SHELL"] || "/bin/zsh";
  const shellPath = process.platform === "darwin" ? probeLoginShellPath(shell) : null;
  env["PATH"] = mergeGuiProcessPath({
    existingPath: env["PATH"] ?? "",
    shellPath,
    fallbackDirs: buildCommonUserPathEntries(),
  });
}
