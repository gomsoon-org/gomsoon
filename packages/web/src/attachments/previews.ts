import { fetchAttachmentPreview } from "../api";

/** Previews of attachments already seen, so a sent message shows them without asking again. */
const cache = new Map<string, string | null>();

export function cachedPreview(id: string): string | null {
  return cache.get(id) ?? null;
}

export function rememberPreview(id: string, preview: string | undefined): void {
  if (preview) cache.set(id, preview);
}

/** Returns true when a preview arrived that was not there before. */
export async function loadPreview(sessionId: string, id: string): Promise<boolean> {
  if (cache.has(id)) return false;
  try {
    const preview = await fetchAttachmentPreview(sessionId, id);
    cache.set(id, preview);
    return preview !== null;
  } catch {
    // Offline or a host change: the next render of this message asks again.
    return false;
  }
}
