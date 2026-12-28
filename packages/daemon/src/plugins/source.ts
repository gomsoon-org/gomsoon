/** Where a plugin comes from, and how one exact commit of it is downloaded. */
import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

export type PluginSource =
  | { kind: "github"; repository: string; url: string }
  | { kind: "folder"; path: string };

export interface FetchedCommit {
  commit: string;
  subject: string;
  committedAt: string;
}

const run = promisify(execFile);
const FULL_COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const GITHUB_REPOSITORY =
  /^(?:(?:https:\/\/)?github\.com\/)?([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.][A-Za-z0-9_.-]*?)(?:\.git)?\/?$/;

export function parseSource(input: string, home: string = os.homedir()): PluginSource {
  const text = input.trim();
  if (text.startsWith("~/")) return { kind: "folder", path: path.join(home, text.slice(2)) };
  if (path.isAbsolute(text)) return { kind: "folder", path: path.normalize(text) };
  const match = GITHUB_REPOSITORY.exec(text);
  const [, owner, name] = match ?? [];
  if (!owner || !name || name === "." || name === "..") {
    throw new Error("Enter a GitHub owner/repository or a folder path");
  }
  const repository = `${owner}/${name}`;
  return { kind: "github", repository, url: `https://github.com/${repository}.git` };
}

export async function latestCommit(url: string): Promise<string> {
  const output = await download(["ls-remote", "--", url, "HEAD"]);
  const commit = output.split(/\s/)[0] ?? "";
  if (!FULL_COMMIT.test(commit)) throw new Error("Could not download the plugin: it has no commit");
  return commit;
}

/** Puts the files of `commit` into `dest`, which must not exist yet. No repository code runs. */
export async function fetchCommit(url: string, commit: string, dest: string): Promise<FetchedCommit> {
  if (!FULL_COMMIT.test(commit)) throw new Error("Expected a full commit id");
  await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
  try {
    await mkdir(dest, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(`${dest} already exists`);
  }
  try {
    await download(["-C", dest, "init", "-q"]);
    await download([
      ...["-C", dest, "fetch", "-q", "--depth", "1", "--no-tags", "--no-recurse-submodules"],
      ...["--", url, commit],
    ]);
    await download(["-C", dest, "checkout", "-q", "--detach", commit]);
    const log = await download(["-C", dest, "log", "-1", "--format=%H%x00%s%x00%cI"]);
    const [head = "", subject = "", committedAt = ""] = log.trim().split("\0");
    if (head !== commit) throw new Error("Git did not return the requested plugin commit");
    await rm(path.join(dest, ".git"), { recursive: true, force: true });
    return { commit: head, subject, committedAt };
  } catch (error) {
    await rm(dest, { recursive: true, force: true });
    throw error;
  }
}

async function download(args: string[]): Promise<string> {
  // The Mac's own git setup must neither run code here nor change what git prints.
  const safe = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "log.showSignature=false"];
  try {
    const { stdout } = await run("git", [...safe, ...args], {
      encoding: "utf8",
      timeout: 120_000,
      // Never stop to ask for a password, and leave large-file pointers as they are.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1" },
    });
    return stdout;
  } catch (error) {
    const lines = (error as { stderr?: string }).stderr?.trim().split("\n") ?? [];
    // git names the fault first; its last line is often only the end of a sentence.
    const reason = lines.find((line) => /^(?:fatal|error):/.test(line)) ?? lines.at(-1);
    throw new Error(`Could not download the plugin: ${reason || (error as Error).message}`);
  }
}
