import { describe, expect, it } from "vitest";
import {
  ChatMessageSchema,
  CreateAttachmentRequestSchema,
  SendTurnRequestSchema,
} from "./index.js";

const ID = "a".repeat(32);

describe("attachment wire types", () => {
  it("accepts a message made of attachments only, and still rejects an empty message", () => {
    expect(SendTurnRequestSchema.parse({ prompt: "  ", attachmentIds: [ID] }).prompt).toBe("");
    expect(() => SendTurnRequestSchema.parse({ prompt: "  " })).toThrow();
    expect(() => SendTurnRequestSchema.parse({ prompt: "", attachmentIds: [] })).toThrow();
    expect(() => SendTurnRequestSchema.parse({ prompt: "x", attachmentIds: ["../etc"] })).toThrow();
    expect(() =>
      SendTurnRequestSchema.parse({ prompt: "x", attachmentIds: Array(101).fill(ID) }),
    ).toThrow();
  });

  it("limits an upload to 50 MB", () => {
    const base = { uploadId: ID, name: "a.pdf", mimeType: "application/pdf" };
    expect(CreateAttachmentRequestSchema.parse({ ...base, size: 50 * 1024 * 1024 }).size).toBe(
      52428800,
    );
    expect(() =>
      CreateAttachmentRequestSchema.parse({ ...base, size: 50 * 1024 * 1024 + 1 }),
    ).toThrow();
  });

  it("keeps attachments on a saved message", () => {
    const attachment = { id: ID, name: "a.png", mimeType: "image/png", size: 3 };
    const message = ChatMessageSchema.parse({
      id: "m1",
      role: "user",
      text: "",
      timestamp: new Date().toISOString(),
      attachments: [attachment],
    });
    expect(message.attachments).toEqual([attachment]);
  });
});
