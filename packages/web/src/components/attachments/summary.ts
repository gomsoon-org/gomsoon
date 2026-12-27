import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE } from "@gomsoon/protocol";
import type { ComposerItem } from "../../attachments/drafts";

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Sending the same file again cannot make it smaller, so it can only be removed. */
export const isTooLarge = (item: ComposerItem) =>
  item.status === "failed" && item.size > MAX_ATTACHMENT_BYTES;

/** Share of all picked bytes the Mac holds, so one large file still shows movement. */
function uploadedPercent(items: readonly ComposerItem[]): number {
  const total = items.reduce((sum, item) => sum + item.size, 0);
  if (total === 0) return 0;
  const sent = items.reduce(
    (sum, item) => sum + item.size * (item.status === "done" ? 1 : item.progress),
    0,
  );
  return Math.floor((sent / total) * 100);
}

export function summaryText(items: readonly ComposerItem[]): string {
  const failed = items.filter((item) => item.status === "failed").length;
  const done = items.filter((item) => item.status === "done").length;
  const pending = items.length - done - failed;
  if (failed) {
    const tooLarge = items.filter(isTooLarge).length;
    const what =
      tooLarge === failed ? `${count(tooLarge, "file")} too large` : `${failed} of ${items.length} failed`;
    // Uploads still running keep showing, so one failure does not hide them.
    return pending ? `${what} · ${done} of ${items.length} done` : what;
  }
  if (pending) return `Uploading ${uploadedPercent(items)}% · ${done} of ${items.length} done`;
  const photos = items.filter((item) => item.mimeType.startsWith("image/")).length;
  const files = items.length - photos;
  const kinds = [photos ? count(photos, "photo") : "", files ? count(files, "file") : ""];
  return `${count(items.length, "attachment")} · ${kinds.filter(Boolean).join(", ")}`;
}

export function readyToSend(draft: string, items: readonly ComposerItem[]): boolean {
  if (items.length > MAX_ATTACHMENTS_PER_MESSAGE) return false;
  if (items.some((item) => item.status !== "done")) return false;
  return draft.trim().length > 0 || items.length > 0;
}

export function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
