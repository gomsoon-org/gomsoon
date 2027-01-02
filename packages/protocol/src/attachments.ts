import { z } from "zod";

export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 100;
/** Small enough that one chunk crosses an 8 KB/s relay link well before the request times out. */
export const ATTACHMENT_CHUNK_BYTES = 96 * 1024;
export const MAX_ATTACHMENT_PREVIEW_BYTES = 24 * 1024;

const base64 = (maxBytes: number) =>
  z
    .string()
    .max(Math.ceil(maxBytes / 3) * 4)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/, "Expected base64 data");

/** Chosen by the client, so a retried upload finds the same attachment. */
export const AttachmentIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

export const ChatAttachmentSchema = z.object({
  id: AttachmentIdSchema,
  name: z.string().min(1).max(255),
  mimeType: z.string().max(127),
  size: z.number().int().nonnegative(),
});
export type ChatAttachment = z.infer<typeof ChatAttachmentSchema>;

export const CreateAttachmentRequestSchema = z.object({
  uploadId: AttachmentIdSchema,
  name: z.string().min(1).max(1024),
  mimeType: z.string().max(127),
  size: z.number().int().nonnegative().max(MAX_ATTACHMENT_BYTES),
  /** A small JPEG of an image, shown where the file itself would be too large to send back. */
  preview: base64(MAX_ATTACHMENT_PREVIEW_BYTES).optional(),
});
export type CreateAttachmentRequest = z.infer<typeof CreateAttachmentRequestSchema>;

export const AttachmentChunkRequestSchema = z.object({
  offset: z.number().int().nonnegative(),
  data: base64(ATTACHMENT_CHUNK_BYTES),
});
export type AttachmentChunkRequest = z.infer<typeof AttachmentChunkRequestSchema>;

export const AttachmentChunkResponseSchema = z.object({
  offset: z.number().int().nonnegative(),
  size: z.number().int().nonnegative(),
  mimeType: z.string().max(127),
  data: base64(ATTACHMENT_CHUNK_BYTES),
  done: z.boolean(),
});
export type AttachmentChunkResponse = z.infer<typeof AttachmentChunkResponseSchema>;

export const AttachmentStatusSchema = z.object({
  attachment: ChatAttachmentSchema,
  /** Bytes the daemon holds; an interrupted upload continues from here. */
  received: z.number().int().nonnegative(),
  complete: z.boolean(),
});
export type AttachmentStatus = z.infer<typeof AttachmentStatusSchema>;
