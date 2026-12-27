import { randomUUID } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { ChatSessionStateSchema, type ChatSessionState } from "@gomsoon/protocol";

/** Raise when a cached summary of an older daemon can no longer stand in for its chat file. */
const VERSION = 1;

/**
 * Beside each archived chat file: everything in it but the transcript, so a start does not have
 * to parse it. The loader only takes names ending in ".json", so it never reads this as a chat.
 */
export const summaryCachePath = (chatFile: string) => `${chatFile}.summary`;

/** Changes whenever the chat file does. The device number is left out: it changes on remount. */
export async function fileStamp(chatFile: string): Promise<string> {
  const { ino, size, mtimeNs, ctimeNs } = await stat(chatFile, { bigint: true });
  return `${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

/** Null unless the cache was made from the chat file as it is now. */
export async function readSummaryCache(chatFile: string): Promise<ChatSessionState | null> {
  try {
    const cache = JSON.parse(await readFile(summaryCachePath(chatFile), "utf8"));
    if (cache.version !== VERSION || cache.stamp !== await fileStamp(chatFile)) return null;
    const summary = ChatSessionStateSchema.parse(cache.summary);
    return summary.archivedAt ? summary : null;
  } catch {
    return null;
  }
}

/**
 * `stamp` must be of the file that `session` came from, taken no later than it was read.
 * A failure only costs the next start a parse of the whole file.
 */
export async function writeSummaryCache(
  chatFile: string,
  stamp: string,
  session: ChatSessionState & { rewindHistory?: unknown },
): Promise<void> {
  const { rewindHistory: _rewindHistory, ...summary } = session;
  const file = summaryCachePath(chatFile);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify({ version: VERSION, stamp, summary: { ...summary, messages: [] } }),
      { encoding: "utf8", mode: 0o600 });
    await rename(temp, file);
  } catch {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

export function removeSummaryCache(chatFile: string): Promise<void> {
  return rm(summaryCachePath(chatFile), { force: true });
}
