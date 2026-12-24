/** A file a clone brings along, which Gomsoon reads without trusting what it is. */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

const MAX_BYTES = 64 * 1024;

/** Undefined when there is none. A link, a device or anything oversized is refused. */
export async function readRepositoryFile(folder: string, name: string): Promise<string | undefined> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(join(folder, name), flags).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    if (error.code === "ELOOP") throw new Error(`${name} is not a regular file`);
    throw error;
  });
  if (!handle) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${name} is not a regular file`);
    if (info.size > MAX_BYTES) throw new Error(`${name} is too large`);
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}
