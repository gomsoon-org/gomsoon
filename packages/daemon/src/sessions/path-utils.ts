import { realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

function stripTrailingSeparators(input: string): string {
  if (input.length <= 1) return input;
  return input.replace(/\/+$/, "") || "/";
}

function normalizeUnicode(input: string): string {
  return process.platform === "darwin" ? input.normalize("NFC") : input;
}

export async function canonicalizePath(input: string): Promise<string> {
  const trimmed = input.trim();
  try {
    return stripTrailingSeparators(normalizeUnicode(await realpath(trimmed)));
  } catch {
    return stripTrailingSeparators(normalizeUnicode(resolve(trimmed)));
  }
}

export function resolveWorkspaceName(cwd: string): string {
  const cleaned = stripTrailingSeparators(cwd);
  const name = basename(cleaned);
  return name && name !== "/" ? name : cleaned || "workspace";
}

export function isPathInsideDir(parentDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidatePath));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function isRealPathInsideDir(
  parentDir: string,
  candidatePath: string,
): Promise<boolean> {
  try {
    const [realParent, realCandidate] = await Promise.all([
      realpath(parentDir),
      realpath(candidatePath),
    ]);
    return isPathInsideDir(realParent, realCandidate);
  } catch {
    return false;
  }
}
