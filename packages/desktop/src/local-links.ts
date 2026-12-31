import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname } from "node:path";
import { expandHomeLocalPath, LOCAL_LINE_SUFFIX_RE } from "@gomsoon/protocol";

interface FileOpener {
  openPath(path: string): Promise<string>;
  showItemInFolder(path: string): void;
}

const documentType = /^\.(html?|pdf|png|jpe?g|gif|webp|heic|tiff?|bmp|svg|txt|md|rtf|csv|docx?|xlsx?|pptx?|pages|numbers|key|odt|ods|odp)$/i;

/** The file or folder a link means, with every symlink followed. */
async function targetOf(input: unknown): Promise<string> {
  if (typeof input !== "string" || /[\\\x00-\x1f]/.test(input)) {
    throw new Error("Invalid local path");
  }
  const expanded = expandHomeLocalPath(input, homedir());
  if (!expanded || !/^\/[^/]/.test(expanded)) {
    throw new Error("Invalid local path");
  }
  // Prefer a literal filename over a line suffix (:42, #L10-L20) or percent-escapes.
  try {
    return await realpath(expanded);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT" &&
        (LOCAL_LINE_SUFFIX_RE.test(expanded) || /%[\da-f]{2}/i.test(expanded))) {
      let fallback = expanded.replace(LOCAL_LINE_SUFFIX_RE, "");
      if (!/%(?:0[0-9a-f]|1[0-9a-f]|2f|5c)/i.test(fallback)) {
        try {
          fallback = decodeURIComponent(fallback);
        } catch {
          throw error;
        }
      }
      if (!/^\/[^/]/.test(fallback) || /[\\\x00-\x1f]/.test(fallback)) throw new Error("Invalid local path");
      return await realpath(fallback);
    }
    throw error;
  }
}

export async function revealLocalLink(input: unknown, shell: Pick<FileOpener, "showItemInFolder">): Promise<void> {
  shell.showItemInFolder(await targetOf(input));
}

export async function openLocalLink(input: unknown, shell: FileOpener): Promise<void> {
  // Check the target, not the name on a symlink. Never launch scripts or app bundles.
  const path = await targetOf(input);
  const info = await stat(path);
  const ext = extname(path);
  if ((info.isFile() && !(info.mode & 0o111) && documentType.test(ext)) ||
      (info.isDirectory() && !ext)) {
    const error = await shell.openPath(path);
    if (error) throw new Error(error);
  } else {
    shell.showItemInFolder(path);
  }
}
