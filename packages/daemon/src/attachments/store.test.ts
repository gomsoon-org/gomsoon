import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentError, AttachmentStore } from "./store.js";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("pixels"),
]);
const ID = "11111111-2222-3333-4444-555555555555";
const OTHER = "99999999-2222-3333-4444-555555555555";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function newStore() {
  const home = await mkdtemp(join(tmpdir(), "gomsoon-att-"));
  dirs.push(home);
  return { home, store: new AttachmentStore(home) };
}

function create(store: AttachmentStore, over: Record<string, unknown> = {}, id = ID) {
  return store.create("chat-1", {
    uploadId: id,
    name: "photo.png",
    mimeType: "image/png",
    size: PNG.length,
    ...over,
  });
}

const b64 = (buf: Buffer) => buf.toString("base64");

describe("AttachmentStore", () => {
  it("stores an upload sent in chunks as a private file", async () => {
    const { home, store } = await newStore();
    expect(await create(store)).toMatchObject({ received: 0, complete: false });
    expect(await store.append("chat-1", ID, 0, b64(PNG.subarray(0, 5)))).toMatchObject({
      received: 5,
      complete: false,
    });
    expect(await store.append("chat-1", ID, 5, b64(PNG.subarray(5)))).toMatchObject({
      received: PNG.length,
      complete: true,
    });
    const [file] = await store.resolve("chat-1", [ID]);
    expect(relative(home, file!.path)).toBe(join("attachments", "chat-1", ID, "photo.png"));
    expect(await readFile(file!.path)).toEqual(PNG);
    expect((await stat(file!.path)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(file!.path))).mode & 0o777).toBe(0o700);
    expect(file!.imageType).toBe("image/png");
  });

  it("resumes: a repeated create or chunk adds nothing and reports what is already there", async () => {
    const { store } = await newStore();
    await create(store);
    await store.append("chat-1", ID, 0, b64(PNG.subarray(0, 5)));
    expect((await create(store)).received).toBe(5);
    expect((await store.append("chat-1", ID, 0, b64(PNG.subarray(0, 5)))).received).toBe(5);
    expect((await store.append("chat-1", ID, 9, b64(PNG.subarray(9)))).received).toBe(5);
    await Promise.all([
      store.append("chat-1", ID, 5, b64(PNG.subarray(5))),
      store.append("chat-1", ID, 5, b64(PNG.subarray(5))),
    ]);
    const [file] = await store.resolve("chat-1", [ID]);
    expect(await readFile(file!.path)).toEqual(PNG);
  });

  it("refuses bytes past the declared size and a second file under the same id", async () => {
    const { store } = await newStore();
    await create(store, { size: 3 });
    await expect(store.append("chat-1", ID, 0, b64(PNG))).rejects.toThrow(AttachmentError);
    await expect(create(store, { size: 4 })).rejects.toThrow(/different file/);
    await expect(store.resolve("chat-1", [ID])).rejects.toThrow(/not finished/);
    await expect(store.resolve("chat-1", [OTHER])).rejects.toThrow(/not found/);
    await expect(store.resolve("chat-2", [ID])).rejects.toThrow(/not found/);
  });

  it("keeps a hostile file name inside the attachment folder", async () => {
    const { home, store } = await newStore();
    const hostile = [
      "../../../etc/passwd",
      "..",
      "a\nb\u0000.png",
      "meta.json",
      "preview.jpg",
      `${"\uAE34".repeat(200)}.pdf`,
    ];
    for (const [i, name] of hostile.entries()) {
      const id = `${i}`.repeat(32);
      await create(store, { name, size: 0 }, id);
      const [file] = await store.resolve("chat-1", [id]);
      expect(dirname(file!.path)).toBe(join(home, "attachments", "chat-1", id));
      expect(file!.name).not.toMatch(/[\/\\\u0000-\u001f]/);
      expect(file!.name).not.toMatch(/^\./);
      expect(Buffer.byteLength(file!.name)).toBeLessThanOrEqual(200);
    }
    await expect(store.create("../evil", { uploadId: ID, name: "a", mimeType: "", size: 0 })).rejects.toThrow(
      AttachmentError,
    );
  });

  it("decides what is an image from the bytes, not from what the client says", async () => {
    const { store } = await newStore();
    await create(store, { name: "fake.png", size: 5 });
    await store.append("chat-1", ID, 0, b64(Buffer.from("hello")));
    const [file] = await store.resolve("chat-1", [ID]);
    expect(file!.imageType).toBeNull();
  });

  it("removes an unsent attachment but keeps one that a message shows", async () => {
    const { store } = await newStore();
    await create(store, { preview: b64(Buffer.from("small")) });
    expect(await store.preview("chat-1", ID)).toBe(b64(Buffer.from("small")));
    expect(await store.remove("chat-1", ID)).toBe(true);
    expect(await store.remove("chat-1", ID)).toBe(false);

    await create(store);
    await store.append("chat-1", ID, 0, b64(PNG));
    await (await store.reserve("chat-1", [ID])).commit();
    expect(await store.remove("chat-1", ID)).toBe(false);
    expect(await store.resolve("chat-1", [ID])).toHaveLength(1);
  });

  it("keeps a file while any request holds it, and for good once one saves its message", async () => {
    const { store } = await newStore();
    const other = "r".repeat(32);
    await create(store);
    await store.create("chat-1", { uploadId: other, name: "n", mimeType: "", size: 0 });
    const first = await store.reserve("chat-1", [ID]);
    const second = await store.reserve("chat-1", [ID]);
    // Giving up twice must not take away the other request's hold.
    first.release();
    first.release();
    expect(await store.remove("chat-1", ID)).toBe(false);
    await second.commit();
    const third = await store.reserve("chat-1", [ID]);
    third.release();
    expect(await store.remove("chat-1", ID)).toBe(false);
  });

  it("undoes the part of a reservation made before a missing file", async () => {
    const { store } = await newStore();
    await create(store);
    await expect(store.reserve("chat-1", [ID, "m".repeat(32)])).rejects.toThrow(/not found/);
    expect(await store.remove("chat-1", ID)).toBe(true);
  });

  it("sweeps day-old unsent uploads and the folders of deleted chats", async () => {
    const { home, store } = await newStore();
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const age = (...parts: string[]) => utimes(join(home, "attachments", ...parts), old, old);
    const finish = async (sessionId: string, id: string) => {
      await store.create(sessionId, { uploadId: id, name: "n", mimeType: "", size: 0 });
    };
    const sent = "s".repeat(32);
    const stale = "t".repeat(32);
    const fresh = "f".repeat(32);
    const orphan = "o".repeat(32);
    await finish("chat-1", sent);
    await finish("chat-1", stale);
    await finish("chat-1", fresh);
    await finish("chat-gone", sent);
    await (await store.reserve("chat-1", [sent])).commit();
    await (await store.reserve("chat-gone", [sent])).commit();
    await (await store.reserve("chat-1", [stale])).commit();
    await age("chat-1", sent);
    await age("chat-1", stale);
    await age("chat-gone");
    await mkdir(join(home, "chat-sessions"), { recursive: true });
    // The saved chat lists `sent`; `stale` is marked sent, but no saved message lists it.
    await mkdir(join(home, "attachments", "chat-1", orphan), { recursive: true });
    await age("chat-1", orphan);
    await writeFile(
      join(home, "chat-sessions", "chat-1.json"),
      JSON.stringify({ messages: [{ attachments: [{ id: sent }] }] }),
    );

    await store.sweep(join(home, "chat-sessions"));

    await expect(store.resolve("chat-1", [sent, fresh])).resolves.toHaveLength(2);
    await expect(store.resolve("chat-1", [stale])).rejects.toThrow(/not found/);
    await expect(stat(join(home, "attachments", "chat-1", orphan))).rejects.toThrow(/ENOENT/);
    await expect(stat(join(home, "attachments", "chat-gone"))).rejects.toThrow(/ENOENT/);
  });

  it("reads a finished attachment in chunks and sniffs its image type", async () => {
    const { store } = await newStore();
    const big = Buffer.concat([PNG, Buffer.alloc(120 * 1024, 0x61)]);
    await create(store, { name: "large.png", mimeType: "application/octet-stream", size: big.length });
    const chunkSize = 96 * 1024;
    for (let offset = 0; offset < big.length; offset += chunkSize) {
      await store.append("chat-1", ID, offset, b64(big.subarray(offset, offset + chunkSize)));
    }

    const first = await store.readChunk("chat-1", ID, 0);
    expect(first.offset).toBe(0);
    expect(first.size).toBe(big.length);
    expect(first.mimeType).toBe("image/png");
    expect(first.done).toBe(false);
    const firstBytes = Buffer.from(first.data, "base64");
    expect(firstBytes.length).toBe(chunkSize);

    const second = await store.readChunk("chat-1", ID, firstBytes.length);
    expect(second.offset).toBe(firstBytes.length);
    expect(second.size).toBe(big.length);
    expect(second.done).toBe(true);
    const assembled = Buffer.concat([firstBytes, Buffer.from(second.data, "base64")]);
    expect(assembled).toEqual(big);
  });

  it("refuses chunk reads for unfinished, missing, cross-session, or out-of-range requests", async () => {
    const { store } = await newStore();
    await create(store);
    await expect(store.readChunk("chat-1", ID, 0)).rejects.toMatchObject({ statusCode: 409 });
    await store.append("chat-1", ID, 0, b64(PNG.subarray(0, 5)));
    await expect(store.readChunk("chat-1", ID, 0)).rejects.toMatchObject({ statusCode: 409 });

    await store.append("chat-1", ID, 5, b64(PNG.subarray(5)));
    await expect(store.readChunk("chat-1", ID, -1)).rejects.toMatchObject({ statusCode: 400 });
    await expect(store.readChunk("chat-1", ID, PNG.length + 1)).rejects.toMatchObject({ statusCode: 400 });
    await expect(store.readChunk("chat-2", ID, 0)).rejects.toMatchObject({ statusCode: 404 });
    await expect(store.readChunk("chat-1", OTHER, 0)).rejects.toMatchObject({ statusCode: 404 });
    await expect(store.readChunk("../evil", ID, 0)).rejects.toMatchObject({ statusCode: 400 });
  });
});
