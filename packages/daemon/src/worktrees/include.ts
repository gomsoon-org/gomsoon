/**
 * Copies the ignored files a repository lists in `.worktreeinclude`, such as `.env`, from the
 * checkout a worktree was made from. Nothing is overwritten and no link is followed.
 */
import { constants } from "node:fs";
import { copyFile, lstat, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mustGit } from "./repository.js";
import { readRepositoryFile } from "./repository-file.js";

export const INCLUDE_FILE = ".worktreeinclude";

export interface Copied {
  copied: string[];
  warnings: string[];
}

/** The listed files a shared project lets into a new worktree, and how each is copied. */
export interface IncludedFiles {
  has(path: string): boolean;
  /** Writes `destination`, a new file. False when something is there already. */
  copy(path: string, destination: string): Promise<boolean>;
}

/** `shared` narrows the listed files and takes over their copying. */
export async function copyIncluded(source: string, target: string, shared?: IncludedFiles): Promise<Copied> {
  const result: Copied = { copied: [], warnings: [] };
  const include = join(source, INCLUDE_FILE);
  let patterns: string | undefined;
  try {
    patterns = await readRepositoryFile(source, INCLUDE_FILE);
  } catch (error) {
    result.warnings.push(`Nothing was copied: ${(error as Error).message}`);
  }
  if (patterns === undefined) return result;

  const list = async (args: string[]) =>
    (await mustGit(source, ["ls-files", "-z", "--others", "--ignored", ...args]))
      .split("\0")
      .filter(Boolean);
  const ignored = await list(["--exclude-standard", "--directory"]);
  const files = new Set(ignored.filter((path) => !path.endsWith("/")));
  const folders = ignored.filter((path) => path.endsWith("/"));
  // A folder ignored as a whole, such as node_modules/, is only entered when a line names it.
  const named = patterns
    .split("\n")
    .map((line) => line.trim().replace(/^\//, ""))
    .filter((line) => line && !line.startsWith("#") && !line.startsWith("!"));
  const wanted = (path: string) => {
    if (files.has(path)) return true;
    const folder = folders.find((candidate) => path.startsWith(candidate));
    return folder !== undefined && named.some((line) => line.startsWith(folder));
  };

  let withheld = false;
  for (const path of await list([`--exclude-from=${include}`])) {
    if (!wanted(path)) continue;
    if (shared && !shared.has(path)) {
      withheld = true;
      continue;
    }
    try {
      if (await copy(source, target, path, shared)) result.copied.push(path);
    } catch (error) {
      result.warnings.push(`${path} was not copied: ${(error as Error).message}`);
    }
  }
  if (withheld) result.warnings.push(`Files listed in ${INCLUDE_FILE} were not copied: this project is shared`);
  return result;
}

async function copy(source: string, target: string, path: string, shared?: IncludedFiles): Promise<boolean> {
  if (!shared && !(await lstat(join(source, path))).isFile()) return false;
  // Each folder on the way must be a real one, so a link in the checkout cannot lead outside.
  let folder = target;
  for (const part of dirname(path).split("/")) {
    if (part === ".") continue;
    folder = join(folder, part);
    await mkdir(folder).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(folder)).isDirectory()) throw new Error(`${folder} is not a folder`);
  }
  if (shared) return shared.copy(path, join(target, path));
  try {
    await copyFile(join(source, path), join(target, path), constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  return true;
}
