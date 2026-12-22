import { execFile } from "node:child_process";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type {
  GitDiffFile,
  GitDiffFileStatus,
  GitDiffScope,
  WorkspaceDiffResponse,
} from "@gomsoon/protocol";
import { WorkspaceDiffResponseSchema } from "@gomsoon/protocol";

const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const DEFAULT_MAX_FILE_PATCH_BYTES = 128 * 1024;
const DEFAULT_MAX_TOTAL_PATCH_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_FILES = 150;
const GIT_TIMEOUT_MS = 15_000;
const BINARY_PROBE_BYTES = 8192;

export class GitDiffError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitDiffError";
  }
}

export interface ComputeGitDiffOptions {
  workspaceId: string;
  cwd: string;
  scope?: GitDiffScope;
  maxFilePatchBytes?: number;
  maxTotalPatchBytes?: number;
  maxFiles?: number;
}

interface GitExecResult {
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

function runGit(
  cwd: string,
  args: string[],
  maxBuffer = 16 * 1024 * 1024,
  extraEnv?: Record<string, string>,
): Promise<GitExecResult> {
  return new Promise((resolvePromise) => {
    execFile(
      "git",
      [...BASE_SAFE_GIT_ARGS, ...args],
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_NO_LAZY_FETCH: "1",
          ...(extraEnv ?? {}),
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ exitCode: 0, stdout, stderr, maxBufferExceeded: false });
          return;
        }
        const errWithCode = error as NodeJS.ErrnoException & { code?: number | string };
        const maxBufferExceeded = errWithCode.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        const code = typeof errWithCode.code === "number" ? errWithCode.code : 1;
        resolvePromise({
          exitCode: code,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          maxBufferExceeded,
        });
      },
    );
  });
}

async function resolveFilterNeutralizationEnv(
  repoRoot: string,
): Promise<Record<string, string>> {
  const res = await runGit(repoRoot, [
    "config",
    "--includes",
    "--show-scope",
    "--name-only",
    "-z",
    "--get-regexp",
    "^filter\\..*\\.(clean|smudge|process|required)$",
  ]);
  // git config --get-regexp exits 1 when no keys match; any other non-zero exit fails closed.
  if (res.exitCode !== 0 && res.exitCode !== 1) {
    throw new GitDiffError(
      res.stderr.trim() || "Failed to inspect repository git filter configuration",
    );
  }
  if (res.exitCode === 1 || !res.stdout) {
    return {};
  }
  const tokens = res.stdout.split("\0");
  const names = new Set<string>();
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const scope = tokens[i];
    const key = tokens[i + 1];
    if (scope !== "local" && scope !== "worktree") continue;
    if (!key) continue;
    const match = /^filter\.(.+)\.(?:clean|smudge|process|required)$/i.exec(key);
    if (match?.[1]) {
      names.add(match[1]);
    }
  }
  if (names.size === 0) {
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
  env["GIT_CONFIG_COUNT"] = String(idx);
  return env;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  const sliced = buf.subarray(0, maxBytes).toString("utf8");
  return {
    text: `${sliced}\n... [diff truncated at ${maxBytes} bytes]`,
    truncated: true,
  };
}

function parseNameStatusZ(raw: string): Map<string, { status: GitDiffFileStatus; oldPath?: string }> {
  const parts = raw.split("\0");
  const result = new Map<string, { status: GitDiffFileStatus; oldPath?: string }>();

  for (let i = 0; i < parts.length; i += 1) {
    const code = parts[i];
    if (!code) continue;
    const lead = code[0];
    if (lead === "R" || lead === "C") {
      const oldPath = parts[i + 1];
      const newPath = parts[i + 2];
      i += 2;
      if (newPath) {
        result.set(newPath, {
          status: lead === "R" ? "renamed" : "added",
          oldPath: oldPath || undefined,
        });
      }
      continue;
    }

    const filePath = parts[i + 1];
    i += 1;
    if (!filePath) continue;
    const status: GitDiffFileStatus =
      lead === "A" ? "added" : lead === "D" ? "deleted" : "modified";
    result.set(filePath, { status });
  }

  return result;
}

function parseNumstatZ(
  raw: string,
): Array<{ path: string; additions: number; deletions: number; binary: boolean }> {
  const fields = raw.split("\0");
  const entries: Array<{ path: string; additions: number; deletions: number; binary: boolean }> = [];

  for (let i = 0; i < fields.length - 1; i += 1) {
    const line = fields[i]!;
    if (!line) continue;
    const firstTab = line.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = line.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;

    const addStr = line.slice(0, firstTab);
    const delStr = line.slice(firstTab + 1, secondTab);
    let filePath = line.slice(secondTab + 1);

    // Rename entries in -z numstat have empty path followed by oldPath and newPath NUL fields.
    if (!filePath) {
      i += 1; // oldPath
      filePath = fields[++i] ?? "";
    }
    if (!filePath) continue;

    const binary = addStr === "-" || delStr === "-";
    entries.push({
      path: filePath,
      additions: binary ? 0 : Number.parseInt(addStr, 10) || 0,
      deletions: binary ? 0 : Number.parseInt(delStr, 10) || 0,
      binary,
    });
  }

  return entries;
}

async function resolveDefaultBaseRef(cwd: string): Promise<string | null> {
  const originHead = await runGit(cwd, [
    "symbolic-ref",
    "--quiet",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  if (originHead.exitCode === 0 && originHead.stdout.trim()) {
    return originHead.stdout.trim();
  }

  for (const candidate of ["origin/main", "main", "origin/master", "master"]) {
    const check = await runGit(cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${candidate}^{commit}`,
    ]);
    if (check.exitCode === 0) {
      return candidate;
    }
  }
  return null;
}

async function readUntrackedFileDiff(
  repoRoot: string,
  repoRealRoot: string,
  relPath: string,
  maxBytes: number,
): Promise<GitDiffFile> {
  const fullPath = resolve(repoRoot, relPath);
  const rootWithSep = repoRoot.endsWith("/") ? repoRoot : `${repoRoot}/`;
  if (fullPath !== repoRoot && !fullPath.startsWith(rootWithSep)) {
    return {
      path: relPath,
      status: "untracked",
      additions: 0,
      deletions: 0,
      binary: false,
      truncated: true,
      patch: "Path outside repository root",
    };
  }

  let fileSize = 0;
  try {
    const st = await lstat(fullPath);
    if (st.isSymbolicLink()) {
      const target = await readlink(fullPath).catch(() => "(unreadable symlink)");
      return {
        path: relPath,
        status: "untracked",
        additions: 1,
        deletions: 0,
        binary: false,
        truncated: false,
        patch: `@@ -0,0 +1,1 @@\n+symlink -> ${target}`,
      };
    }
    if (!st.isFile()) {
      return {
        path: relPath,
        status: "untracked",
        additions: 0,
        deletions: 0,
        binary: false,
        truncated: false,
        patch: "",
      };
    }
    const realFile = await realpath(fullPath);
    const realRootWithSep = repoRealRoot.endsWith("/") ? repoRealRoot : `${repoRealRoot}/`;
    if (realFile !== repoRealRoot && !realFile.startsWith(realRootWithSep)) {
      return {
        path: relPath,
        status: "untracked",
        additions: 0,
        deletions: 0,
        binary: false,
        truncated: true,
        patch: "Path resolves outside repository root",
      };
    }
    fileSize = st.size;
  } catch {
    return {
      path: relPath,
      status: "untracked",
      additions: 0,
      deletions: 0,
      binary: false,
      truncated: false,
      patch: "",
    };
  }

  const readLimit = Math.min(fileSize, Math.max(maxBytes + 1024, BINARY_PROBE_BYTES));
  const handle = await open(fullPath, "r");
  let buf: Buffer;
  try {
    buf = Buffer.alloc(readLimit);
    const { bytesRead } = await handle.read(buf, 0, readLimit, 0);
    buf = buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }

  const probe = buf.subarray(0, Math.min(buf.length, BINARY_PROBE_BYTES));
  if (probe.includes(0)) {
    return {
      path: relPath,
      status: "untracked",
      additions: 0,
      deletions: 0,
      binary: true,
      truncated: false,
      patch: `Binary file ${relPath} (${fileSize} bytes)`,
    };
  }

  const content = buf.toString("utf8");
  const rawLines = content.length === 0 ? [] : content.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const header = `@@ -0,0 +1,${rawLines.length} @@\n`;
  const body = rawLines.map((line) => `+${line}`).join("\n");
  const fullPatch = `${header}${body}`;
  const fileTruncated = fileSize > buf.byteLength;
  const capped = truncateUtf8(fullPatch, maxBytes);

  return {
    path: relPath,
    status: "untracked",
    additions: rawLines.length,
    deletions: 0,
    binary: false,
    truncated: fileTruncated || capped.truncated,
    patch:
      fileTruncated && !capped.truncated
        ? `${capped.text}\n... [file truncated at ${readLimit} bytes]`
        : capped.text,
  };
}

export async function computeWorkspaceGitDiff(
  options: ComputeGitDiffOptions,
): Promise<WorkspaceDiffResponse> {
  const scope: GitDiffScope = options.scope ?? "uncommitted";
  const maxFilePatchBytes = options.maxFilePatchBytes ?? DEFAULT_MAX_FILE_PATCH_BYTES;
  const maxTotalPatchBytes = options.maxTotalPatchBytes ?? DEFAULT_MAX_TOTAL_PATCH_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const generatedAt = new Date().toISOString();

  const top = await runGit(options.cwd, ["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0 || !top.stdout.trim()) {
    return WorkspaceDiffResponseSchema.parse({
      workspaceId: options.workspaceId,
      cwd: options.cwd,
      isGitRepo: false,
      scope,
      branch: null,
      baseRef: null,
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      files: [],
      generatedAt,
    });
  }

  const repoRoot = resolve(top.stdout.trim());
  const repoRealRoot = await realpath(repoRoot).catch(() => repoRoot);

  const branchRes = await runGit(repoRoot, ["symbolic-ref", "--short", "HEAD"]);
  const headCheck = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  const hasHead = headCheck.exitCode === 0;
  const branch =
    branchRes.exitCode === 0 && branchRes.stdout.trim()
      ? branchRes.stdout.trim()
      : hasHead
        ? headCheck.stdout.trim().slice(0, 8)
        : "HEAD";

  let compareBase = hasHead ? "HEAD" : EMPTY_TREE_SHA;
  let baseRef: string | null = hasHead ? "HEAD" : null;

  if (scope === "branch" && hasHead) {
    const detectedBase = await resolveDefaultBaseRef(repoRoot);
    if (detectedBase) {
      baseRef = detectedBase;
      const mergeBaseRes = await runGit(repoRoot, [
        "merge-base",
        "--end-of-options",
        detectedBase,
        "HEAD",
      ]);
      if (mergeBaseRes.exitCode === 0 && mergeBaseRes.stdout.trim()) {
        compareBase = mergeBaseRes.stdout.trim();
      } else {
        compareBase = detectedBase;
      }
    } else {
      baseRef = null;
    }
  }

  const filterNeutralizeEnv = await resolveFilterNeutralizationEnv(repoRoot);
  const diffBaseArgs = [
    "--literal-pathspecs",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--submodule=short",
    "--ignore-submodules=dirty",
  ];

  const [numstatRes, nameStatusRes, untrackedRes] = await Promise.all([
    runGit(repoRoot, [...diffBaseArgs, "--numstat", "-z", compareBase, "--"], undefined, filterNeutralizeEnv),
    runGit(repoRoot, [...diffBaseArgs, "--name-status", "-z", compareBase, "--"], undefined, filterNeutralizeEnv),
    runGit(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"], undefined, filterNeutralizeEnv),
  ]);

  if (numstatRes.exitCode !== 0 || nameStatusRes.exitCode !== 0 || untrackedRes.exitCode !== 0) {
    const detail =
      numstatRes.stderr.trim() ||
      nameStatusRes.stderr.trim() ||
      untrackedRes.stderr.trim() ||
      "git diff command failed";
    throw new GitDiffError(detail);
  }

  const statusMap = parseNameStatusZ(nameStatusRes.stdout);
  const numstats = parseNumstatZ(numstatRes.stdout);
  const untrackedPaths = untrackedRes.stdout.split("\0").filter((p) => p.length > 0);

  const files: GitDiffFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let totalPatchBytes = 0;
  let truncated = false;

  for (const entry of numstats) {
    if (files.length >= maxFiles) {
      truncated = true;
      break;
    }

    const meta = statusMap.get(entry.path) ?? { status: "modified" as const };
    totalAdditions += entry.additions;
    totalDeletions += entry.deletions;

    if (entry.binary) {
      files.push({
        path: entry.path,
        oldPath: meta.oldPath,
        status: meta.status,
        additions: 0,
        deletions: 0,
        binary: true,
        truncated: false,
        patch: `Binary file ${entry.path} changed`,
      });
      continue;
    }

    const remainingBudget = Math.max(0, maxTotalPatchBytes - totalPatchBytes);
    const fileLimit = Math.min(maxFilePatchBytes, remainingBudget);

    let patchText = "";
    let fileTruncated = false;

    if (fileLimit <= 0) {
      fileTruncated = true;
      truncated = true;
      patchText = "... [diff omitted: total workspace diff budget reached]";
    } else {
      const pathspecs = meta.oldPath ? [meta.oldPath, entry.path] : [entry.path];
      const patchRes = await runGit(
        repoRoot,
        [
          ...diffBaseArgs,
          "--no-color",
          "-M",
          "-U3",
          compareBase,
          "--",
          ...pathspecs,
        ],
        Math.max(fileLimit * 4, 2 * 1024 * 1024),
        filterNeutralizeEnv,
      );
      if (patchRes.exitCode !== 0 && !patchRes.maxBufferExceeded) {
        throw new GitDiffError(patchRes.stderr.trim() || `git diff failed for ${entry.path}`);
      }
      const capped = truncateUtf8(patchRes.stdout, fileLimit);
      patchText =
        patchRes.maxBufferExceeded && !capped.truncated
          ? `${capped.text}\n... [diff truncated: patch exceeded buffer limit]`
          : capped.text;
      fileTruncated = capped.truncated || patchRes.maxBufferExceeded;
      if (fileTruncated) truncated = true;
      totalPatchBytes += Buffer.byteLength(patchText, "utf8");
    }

    files.push({
      path: entry.path,
      oldPath: meta.oldPath,
      status: meta.status,
      additions: entry.additions,
      deletions: entry.deletions,
      binary: false,
      truncated: fileTruncated,
      patch: patchText,
    });
  }

  for (const relPath of untrackedPaths) {
    if (files.length >= maxFiles) {
      truncated = true;
      break;
    }
    const remainingBudget = Math.max(0, maxTotalPatchBytes - totalPatchBytes);
    const fileLimit = Math.min(maxFilePatchBytes, remainingBudget);

    if (fileLimit <= 0) {
      truncated = true;
      files.push({
        path: relPath,
        status: "untracked",
        additions: 0,
        deletions: 0,
        binary: false,
        truncated: true,
        patch: "... [diff omitted: total workspace diff budget reached]",
      });
      continue;
    }

    const diffFile = await readUntrackedFileDiff(repoRoot, repoRealRoot, relPath, fileLimit);
    totalAdditions += diffFile.additions;
    totalPatchBytes += Buffer.byteLength(diffFile.patch, "utf8");
    if (diffFile.truncated) truncated = true;
    files.push(diffFile);
  }

  // Sort deterministically by path.
  files.sort((a, b) => a.path.localeCompare(b.path));

  return WorkspaceDiffResponseSchema.parse({
    workspaceId: options.workspaceId,
    cwd: options.cwd,
    isGitRepo: true,
    scope,
    branch,
    baseRef,
    totalAdditions,
    totalDeletions,
    truncated,
    files,
    generatedAt,
  });
}
