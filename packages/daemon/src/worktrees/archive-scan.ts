import type { Dirent } from "node:fs";

const MAX_PARALLEL_READS = 16;

// Both archive checks must visit ignored build trees too. Keep a small batch of
// reads in flight. Callers push children onto the same queue as they consume it.
export async function* drainFolders(
  pending: string[],
  read: (folder: string) => Promise<Dirent[]>,
) {
  while (pending.length) {
    const batch = pending.splice(-MAX_PARALLEL_READS);
    const entries = await Promise.all(batch.map(read));
    for (const [i, folder] of batch.entries()) yield { folder, entries: entries[i]! };
  }
}
