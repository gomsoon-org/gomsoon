import { realpath, stat } from "node:fs/promises";
import { extname } from "node:path";

interface FileOpener {
  openPath(path: string): Promise<string>;
  showItemInFolder(path: string): void;
}

const documentType = /^\.(html?|pdf|png|jpe?g|gif|webp|heic|tiff?|bmp|svg|txt|md|rtf|csv|docx?|xlsx?|pptx?|pages|numbers|key|odt|ods|odp)$/i;

export async function openLocalLink(input: unknown, shell: FileOpener): Promise<void> {
  if (typeof input !== "string" || !/^\/[^/]/.test(input) || /[\\\x00-\x1f]/.test(input)) {
    throw new Error("Invalid local path");
  }
  // Check the target, not the name on a symlink. Never launch scripts or app bundles.
  const path = await realpath(input);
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
