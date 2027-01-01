import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { ChatMessage, ForkPreview, ForkRequest } from "@gomsoon/protocol";
import { runGit } from "../git/run-git.js";

export class ForkError extends Error {}

// The workspace record is the durable receipt even if writing the chat failed.
export function forkWorkspaceId(sessionId: string, cwd: string, request: ForkRequest) {
  const key = JSON.stringify([sessionId, request.messageId, request.requestId, cwd, request.preview]);
  return "ws-fork-" + createHash("sha256").update(key).digest("hex");
}

async function commit(cwd: string, ref: string) {
  const result = await runGit(cwd, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    ref + "^{commit}",
  ]);
  return result.exitCode === 0 ? result.stdout.trim() : undefined;
}

const COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

async function readHeadFast(cwd: string): Promise<string | undefined> {
  const dotGit = join(cwd, ".git");
  const info = await lstat(dotGit);
  let gitDir = dotGit;
  if (info.isFile()) {
    const line = (await readFile(dotGit, "utf8")).trim();
    if (!line.startsWith("gitdir:")) return undefined;
    gitDir = resolve(cwd, line.slice("gitdir:".length).trim());
  } else if (!info.isDirectory()) {
    return undefined;
  }

  let commonDir = gitDir;
  try {
    const common = (await readFile(join(gitDir, "commondir"), "utf8")).trim();
    if (common) commonDir = resolve(gitDir, common);
  } catch {
    // Normal repository without a separate commondir.
  }

  const head = (await readFile(join(gitDir, "HEAD"), "utf8")).trim();
  if (COMMIT_SHA.test(head)) return head;
  if (!head.startsWith("ref:")) return undefined;
  const ref = head.slice("ref:".length).trim();
  if (!ref || ref.startsWith("/") || ref.includes("..")) return undefined;

  for (const base of commonDir === gitDir ? [gitDir] : [gitDir, commonDir]) {
    try {
      const sha = (await readFile(join(base, ref), "utf8")).trim();
      if (COMMIT_SHA.test(sha)) return sha;
    } catch {
      // Fall through to packed-refs.
    }
  }

  try {
    const packed = await readFile(join(commonDir, "packed-refs"), "utf8");
    const suffix = ` ${ref}`;
    for (const raw of packed.split(/\r?\n/)) {
      if (!raw || raw.startsWith("#") || raw.startsWith("^") || !raw.endsWith(suffix)) continue;
      const sha = raw.slice(0, raw.length - suffix.length).trim();
      if (COMMIT_SHA.test(sha)) return sha;
    }
  } catch {
    // No packed-refs file.
  }
  return undefined;
}

export async function headAt(cwd: string) {
  if (!cwd || !existsSync(join(cwd, ".git"))) return undefined;
  try {
    const fast = await readHeadFast(cwd);
    if (fast) return fast;
  } catch {
    // Fall back to git rev-parse for unusual repository layouts.
  }
  return commit(cwd, "HEAD").catch(() => undefined);
}

async function walk(root: string, destination?: string) {
  let bytes = 0,
    excluded = 0;
  async function visit(src: string, dest?: string) {
    if ((await realpath(src)) !== src) throw new ForkError("Folder changed. Review it again.");
    for (const name of await readdir(src)) {
      const path = join(src, name);
      const target = dest && join(dest, name);
      const info = await lstat(path);
      if (name === ".git" || !(info.isDirectory() || info.isFile())) {
        excluded++;
      } else if (info.isDirectory()) {
        if (target) await mkdir(target, { mode: 0o700 });
        await visit(path, target);
      } else {
        bytes += info.size;
        if (!target) continue;
        if ((await realpath(src)) !== src) throw new ForkError("Folder changed. Review it again.");
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const now = await file.stat();
          if (!now.isFile() || now.ino !== info.ino || now.dev !== info.dev)
            throw new ForkError("File changed during copy.");
          const out = await open(target, "wx", info.mode & 0o700);
          try {
            await pipeline(file.createReadStream(), out.createWriteStream());
          } finally {
            await out.close();
          }
        } finally {
          await file.close();
        }
      }
    }
  }
  await visit(root, destination);
  return { bytes, excluded };
}

export async function forkPreview(folder: string, recorded?: string): Promise<ForkPreview> {
  const cwd = await realpath(folder);
  const git = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  const failure = new ForkError("Cannot verify this checkout. Check Git and folder access.");
  if (git.exitCode === 0) {
    if ((await realpath(git.stdout.replace(/\n$/, ""))) !== cwd)
      throw new ForkError("Open the repository root to fork this chat.");
    const head = await headAt(cwd);
    if (head) {
      const saved = recorded && (await commit(cwd, recorded)) === recorded;
      return { kind: "git", commit: saved ? recorded : head, fallback: !saved };
    }
    const symbolic = await runGit(cwd, ["symbolic-ref", "-q", "HEAD"]);
    const history = await runGit(cwd, ["rev-list", "--all", "--max-count=1"]);
    if (
      history.exitCode !== 0 ||
      history.stdout.trim() ||
      symbolic.exitCode !== 0 ||
      !symbolic.stdout.startsWith("refs/heads/") ||
      (await runGit(cwd, ["show-ref", "--verify", "--quiet", symbolic.stdout.trim()])).exitCode !== 1
    )
      throw failure;
  } else {
    if (git.exitCode !== 128 || !git.stderr.includes("not a git repository")) throw failure;
    for (let dir = cwd; ; dir = dirname(dir)) {
      if (
        await lstat(join(dir, ".git")).catch((e) => {
          if (e.code !== "ENOENT") throw e;
        })
      )
        throw failure;
      if (dir === dirname(dir)) break;
    }
  }
  return { kind: "copy", fallback: true, ...(await walk(cwd)) };
}

export async function copyFolder(folder: string, home: string, preview: ForkPreview) {
  const cwd = await realpath(folder);
  const root = join(await realpath(home), "forks");
  const rel = relative(cwd, root);
  if (!rel || (rel !== ".." && !rel.startsWith(".." + sep)))
    throw new ForkError("Cannot copy a folder into itself.");
  await mkdir(root, { recursive: true, mode: 0o700 });
  if ((await realpath(root)) !== root) throw new ForkError("Invalid fork destination.");
  const dest = await mkdtemp(join(root, basename(cwd).slice(0, 40) + "-"));
  try {
    const actual = await walk(cwd, dest);
    if (actual.bytes !== preview.bytes || actual.excluded !== preview.excluded)
      throw new ForkError("Files changed. Review the fork again.");
    return dest;
  } catch (error) {
    await rm(dest, { recursive: true, force: true });
    throw error;
  }
}

// During steering the stored reply follows all intervening prompts. If the cut
// lands on one of them, materialize only the portions shown before each prompt.
export function forkHistory(messages: ChatMessage[], index: number): ChatMessage[] {
  const result: ChatMessage[] = [];
  const included = new Set(messages.slice(0, index + 1).map((m) => m.id));
  const offsets = new Map<string, { text: number; tools: number; thoughts: number; timestamp: string }>();
  for (const message of structuredClone(messages.slice(0, index + 1))) {
    delete message.rewind;
    const cut = message.steerAt;
    if (cut && !included.has(cut.replyId)) {
      const reply = messages.find((m) => m.id === cut.replyId);
      if (!reply) throw new ForkError("The earlier reply is unavailable.");
      const start = offsets.get(reply.id);
      const text = reply.text.slice(start?.text ?? 0, cut.text);
      const toolCalls = reply.toolCalls.slice(start?.tools ?? 0, cut.tools);
      const count = (reply.thoughts?.findIndex((t) => t.id === cut.lastThoughtId) ?? -1) + 1;
      const thoughts = reply.thoughts?.slice(start?.thoughts ?? 0, count);
      if (text || toolCalls.length || thoughts?.length) {
        result.push(
          structuredClone({
            id: reply.id + ":before:" + message.id,
            role: "assistant",
            provider: reply.provider,
            timestamp: start?.timestamp ?? reply.timestamp,
            endedAt: message.timestamp,
            streaming: false,
            text,
            toolCalls,
            thoughts,
          }),
        );
      }
      offsets.set(reply.id, { text: cut.text, tools: cut.tools, timestamp: message.timestamp, thoughts: count });
      delete message.steerAt;
    }
    result.push(message);
  }
  return result;
}
