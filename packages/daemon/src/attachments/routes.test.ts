import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { handleAttachmentApi } from "./routes.js";
import { AttachmentStore } from "./store.js";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("pixels"),
]);
const ID = "11111111-2222-3333-4444-555555555555";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function makeHost() {
  const home = await mkdtemp(join(tmpdir(), "gomsoon-att-route-"));
  dirs.push(home);
  const attachments = new AttachmentStore(home);
  return {
    attachments,
    getSession: async (sessionId: string) => (sessionId === "chat-1" ? { sessionId } : null),
  };
}

describe("handleAttachmentApi chunk download", () => {
  it("serves completed attachment bytes via GET /chunk and rejects bad offsets", async () => {
    const host = await makeHost();
    await host.attachments.create("chat-1", {
      uploadId: ID,
      name: "photo.png",
      mimeType: "image/png",
      size: PNG.length,
    });
    await host.attachments.append("chat-1", ID, 0, PNG.toString("base64"));

    const ok = await handleAttachmentApi(
      "GET",
      new URL(`http://localhost/api/chat/sessions/chat-1/attachments/${ID}/chunk`),
      async () => undefined,
      host,
    );
    expect(ok?.status).toBe(200);
    expect(ok?.body).toEqual({
      offset: 0,
      size: PNG.length,
      mimeType: "image/png",
      data: PNG.toString("base64"),
      done: true,
    });

    const slice = await handleAttachmentApi(
      "GET",
      new URL(`http://localhost/api/chat/sessions/chat-1/attachments/${ID}/chunk?offset=8`),
      async () => undefined,
      host,
    );
    expect(slice?.status).toBe(200);
    expect(slice?.body).toMatchObject({
      offset: 8,
      size: PNG.length,
      data: Buffer.from("pixels").toString("base64"),
      done: true,
    });

    const badOffset = await handleAttachmentApi(
      "GET",
      new URL(`http://localhost/api/chat/sessions/chat-1/attachments/${ID}/chunk?offset=-5`),
      async () => undefined,
      host,
    );
    expect(badOffset?.status).toBe(400);

    const missingSession = await handleAttachmentApi(
      "GET",
      new URL(`http://localhost/api/chat/sessions/chat-missing/attachments/${ID}/chunk`),
      async () => undefined,
      host,
    );
    expect(missingSession?.status).toBe(404);
  });
});
