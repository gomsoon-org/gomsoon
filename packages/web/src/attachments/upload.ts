import {
  ATTACHMENT_CHUNK_BYTES,
  type AttachmentChunkRequest,
  type AttachmentStatus,
  type ChatAttachment,
  type CreateAttachmentRequest,
} from "@gomsoon/protocol";

export interface UploadApi {
  create(sessionId: string, request: CreateAttachmentRequest): Promise<AttachmentStatus>;
  chunk(sessionId: string, id: string, chunk: AttachmentChunkRequest): Promise<AttachmentStatus>;
}

export interface UploadFile {
  /** Kept across retries, so the daemon continues the same upload. */
  id: string;
  name: string;
  mimeType: string;
  blob: Blob;
  /** Small base64 JPEG shown in place of the full image. */
  preview?: string;
}

export interface UploadOptions {
  onProgress?: (sent: number, size: number) => void;
  signal?: AbortSignal;
}

export async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  // Converting in slices keeps the argument list within engine limits.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export async function uploadAttachment(
  api: UploadApi,
  sessionId: string,
  file: UploadFile,
  options: UploadOptions = {},
): Promise<ChatAttachment> {
  const stopIfCancelled = () => {
    if (options.signal?.aborted) throw new Error("Upload cancelled");
  };
  stopIfCancelled();
  let status = await api.create(sessionId, {
    uploadId: file.id,
    name: file.name,
    mimeType: file.mimeType,
    size: file.blob.size,
    ...(file.preview ? { preview: file.preview } : {}),
  });
  let stalled = 0;
  while (!status.complete) {
    options.onProgress?.(status.received, file.blob.size);
    stopIfCancelled();
    const offset = status.received;
    const data = await toBase64(file.blob.slice(offset, offset + ATTACHMENT_CHUNK_BYTES));
    status = await api.chunk(sessionId, file.id, { offset, data });
    // The daemon answers with what it holds; a second answer without progress means it cannot go on.
    stalled = status.received > offset ? 0 : stalled + 1;
    if (!status.complete && stalled > 1) throw new Error("Upload stalled");
  }
  options.onProgress?.(status.received, file.blob.size);
  return status.attachment;
}
