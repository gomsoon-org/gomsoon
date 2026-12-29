import { describe, expect, it } from "vitest";
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE } from "@gomsoon/protocol";
import { AttachmentDrafts, type DraftDeps } from "./drafts";

function file(name: string, size = 3, type = "application/pdf"): File {
  const blob = new File([new Uint8Array(Math.min(size, 16))], name, { type });
  Object.defineProperty(blob, "size", { value: size });
  return blob;
}

function setup(options: { failNames?: string[]; hold?: boolean } = {}) {
  const failures = new Set(options.failNames);
  const uploaded: Array<{ session: string; id: string; name: string }> = [];
  const removed: string[] = [];
  const releases: Array<() => void> = [];
  let next = 0;
  const deps: DraftDeps = {
    newId: () => `upload-${String((next += 1)).padStart(12, "0")}`,
    prepare: async (source) => ({ name: source.name, mimeType: source.type, blob: source }),
    upload: async (session, item, { onProgress, signal }) => {
      uploaded.push({ session, id: item.id, name: item.name });
      onProgress?.(1, 2);
      if (options.hold) {
        await new Promise<void>((resolve, reject) => {
          releases.push(resolve);
          signal?.addEventListener("abort", () => reject(new Error("Upload cancelled")));
        });
      }
      if (failures.delete(item.name)) throw new Error("connection lost");
      return { id: item.id, name: item.name, mimeType: item.mimeType, size: item.blob.size };
    },
    remove: async (_session, id) => removed.push(id),
  };
  return { drafts: new AttachmentDrafts(deps), uploaded, removed, releases };
}

const states = (drafts: AttachmentDrafts, session = "s1") =>
  drafts.items(session).map((item) => `${item.name}:${item.status}`);

describe("attachment drafts", () => {
  it("uploads the picked files one after another and keeps them per chat", async () => {
    const { drafts, uploaded } = setup();
    drafts.add("s1", [file("a.pdf"), file("b.pdf")]);
    expect(states(drafts)).toEqual(["a.pdf:waiting", "b.pdf:waiting"]);
    await drafts.idle();
    expect(states(drafts)).toEqual(["a.pdf:done", "b.pdf:done"]);
    expect(uploaded.map((u) => u.name)).toEqual(["a.pdf", "b.pdf"]);
    expect(drafts.items("s2")).toEqual([]);
  });

  it("keeps the other files when one fails, and retries it with the same id", async () => {
    const { drafts, uploaded } = setup({ failNames: ["b.pdf"] });
    drafts.add("s1", [file("a.pdf"), file("b.pdf"), file("c.pdf")]);
    await drafts.idle();
    expect(states(drafts)).toEqual(["a.pdf:done", "b.pdf:failed", "c.pdf:done"]);
    drafts.retry("s1", drafts.items("s1")[1]!.id);
    await drafts.idle();
    expect(states(drafts)).toEqual(["a.pdf:done", "b.pdf:done", "c.pdf:done"]);
    expect(uploaded[1]!.id).toBe(uploaded[3]!.id);
  });

  it("cancels and deletes a removed file, also while it is uploading", async () => {
    const { drafts, removed, uploaded } = setup({ hold: true });
    drafts.add("s1", [file("a.pdf"), file("b.pdf")]);
    await new Promise((r) => setTimeout(r, 0));
    const [a, b] = drafts.items("s1");
    drafts.remove("s1", a!.id);
    drafts.remove("s1", b!.id);
    await drafts.idle();
    expect(drafts.items("s1")).toEqual([]);
    expect(uploaded.map((u) => u.name)).toEqual(["a.pdf"]);
    await new Promise((r) => setTimeout(r, 0));
    // Deleted at once, and again when the cancelled request ends, in case it landed after that.
    expect(removed).toEqual([a!.id, a!.id]);
  });

  it("does not let a removed upload whose request hangs hold up the next file", async () => {
    const uploaded: string[] = [];
    let next = 0;
    const drafts = new AttachmentDrafts({
      newId: () => `upload-${String((next += 1)).padStart(12, "0")}`,
      prepare: async (source) => ({ name: source.name, mimeType: source.type, blob: source }),
      upload: async (_session, item) => {
        uploaded.push(item.name);
        // The first request never answers and ignores the abort, like a stuck relay call.
        if (item.name === "stuck.pdf") await new Promise(() => undefined);
        return { id: item.id, name: item.name, mimeType: item.mimeType, size: item.blob.size };
      },
      remove: async () => undefined,
    });
    drafts.add("s1", [file("stuck.pdf")]);
    drafts.add("s2", [file("next.pdf")]);
    await new Promise((r) => setTimeout(r, 0));
    drafts.remove("s1", drafts.items("s1")[0]!.id);
    await drafts.idle();
    expect(states(drafts, "s2")).toEqual(["next.pdf:done"]);
  });

  it("drops sent files without deleting them on the Mac", async () => {
    const { drafts, removed } = setup();
    drafts.add("s1", [file("a.pdf"), file("b.pdf")]);
    await drafts.idle();
    drafts.release("s1", [drafts.items("s1")[0]!.id]);
    expect(states(drafts)).toEqual(["b.pdf:done"]);
    expect(removed).toEqual([]);
  });

  it("refuses files that are too large and more than a message holds", async () => {
    const { drafts, uploaded } = setup();
    drafts.add("s1", [file("huge.pdf", MAX_ATTACHMENT_BYTES + 1)]);
    await drafts.idle();
    expect(drafts.items("s1")[0]).toMatchObject({ status: "failed", error: "Larger than 50 MB" });
    expect(uploaded).toEqual([]);

    drafts.add("s1", Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE }, (_, i) => file(`${i}.pdf`)));
    expect(drafts.items("s1")).toHaveLength(MAX_ATTACHMENTS_PER_MESSAGE);
    expect(drafts.notice("s1")).toBe("Added 99 of 100. A message holds up to 100 files.");
  });

  it("tells subscribers about each change with a new list", async () => {
    const { drafts } = setup();
    let changes = 0;
    drafts.subscribe(() => (changes += 1));
    const empty = drafts.items("s1");
    drafts.add("s1", [file("a.pdf")]);
    expect(drafts.items("s1")).not.toBe(empty);
    await drafts.idle();
    expect(changes).toBeGreaterThan(1);
    expect(drafts.items("s1")).toBe(drafts.items("s1"));
  });

  it("moves on when a file is removed while it is still being prepared", async () => {
    const uploaded: string[] = [];
    let next = 0;
    const drafts = new AttachmentDrafts({
      newId: () => `upload-${(next += 1)}`,
      prepare: (source) =>
        source.name === "stuck.pdf"
          ? new Promise(() => undefined)
          : Promise.resolve({ name: source.name, mimeType: source.type, blob: source }),
      upload: async (_session, item) => {
        uploaded.push(item.name);
        return { id: item.id, name: item.name, mimeType: item.mimeType, size: item.blob.size };
      },
      remove: async () => undefined,
    });
    drafts.add("s1", [file("stuck.pdf"), file("next.pdf")]);
    await Promise.resolve();
    drafts.remove("s1", drafts.items("s1")[0]!.id);
    await drafts.idle();
    expect(uploaded).toEqual(["next.pdf"]);
  });

  describe("when the connection drops", () => {
    /** `drops` gives, per upload attempt, the bytes held when the connection breaks; null completes. */
    function link(drops: Array<number | null>) {
      let reconnect: (() => void) | null = null;
      let online = true;
      let next = 0;
      const attempts: string[] = [];
      const drafts = new AttachmentDrafts({
        newId: () => `upload-${(next += 1)}`,
        prepare: async (source) => ({ name: source.name, mimeType: source.type, blob: source }),
        upload: async (_session, item, { onProgress }) => {
          attempts.push(item.id);
          const held = drops.length ? drops.shift()! : null;
          if (held !== null) {
            onProgress?.(held, item.blob.size);
            online = false;
            throw new Error("Remote relay disconnected");
          }
          return { id: item.id, name: item.name, mimeType: item.mimeType, size: item.blob.size };
        },
        remove: async () => undefined,
        reconnection: () =>
          online ? null : new Promise<void>((resolve) => (reconnect = resolve)),
      });
      const settle = () => new Promise((r) => setTimeout(r, 0));
      return {
        drafts,
        attempts,
        settle,
        async comeBack() {
          online = true;
          reconnect?.();
          await settle();
        },
      };
    }

    it("waits and continues the same upload once it is back, then the files behind it", async () => {
      const { drafts, attempts, settle, comeBack } = link([1]);
      drafts.add("s1", [file("a.pdf"), file("b.pdf")]);
      await settle();
      expect(states(drafts)).toEqual(["a.pdf:waiting", "b.pdf:waiting"]);
      expect(attempts).toEqual(["upload-1"]);
      await comeBack();
      await drafts.idle();
      expect(states(drafts)).toEqual(["a.pdf:done", "b.pdf:done"]);
      expect(attempts).toEqual(["upload-1", "upload-1", "upload-2"]);
    });

    it("lets a waiting file be removed", async () => {
      const { drafts, attempts, settle } = link([1]);
      drafts.add("s1", [file("a.pdf")]);
      await settle();
      drafts.remove("s1", "upload-1");
      await drafts.idle();
      expect(drafts.items("s1")).toEqual([]);
      expect(attempts).toEqual(["upload-1"]);
    });

    it("fails a file after three drops in a row without new bytes", async () => {
      const { drafts, attempts, settle, comeBack } = link([1, 1, 1, 1]);
      drafts.add("s1", [file("a.pdf")]);
      await settle();
      for (let i = 0; i < 5; i += 1) await comeBack();
      expect(drafts.items("s1")[0]).toMatchObject({
        status: "failed",
        error: "Remote relay disconnected",
      });
      expect(attempts).toHaveLength(4);
    });

    it("keeps going while each connection gets more bytes across", async () => {
      const { drafts, settle, comeBack } = link([1, 2, 3, 4, 5, 6]);
      drafts.add("s1", [file("a.pdf", 16)]);
      await settle();
      for (let i = 0; i < 6; i += 1) await comeBack();
      expect(states(drafts)).toEqual(["a.pdf:done"]);
    });
  });
});

it("restores sent files alongside a draft without uploading or deleting them", async () => {
  const { drafts, uploaded, removed } = setup();
  drafts.add("s1", [file("draft.pdf")]);
  const sent = { id: "sent", name: "sent.pdf", mimeType: "application/pdf", size: 3 };
  drafts.restore("s1", [sent]);
  drafts.restore("s1", [sent]);
  await drafts.idle();
  expect(states(drafts)).toEqual(["draft.pdf:done", "sent.pdf:done"]);
  expect(uploaded.map(item => item.name)).toEqual(["draft.pdf"]);
  drafts.remove("s1", "sent");
  expect(states(drafts)).toEqual(["draft.pdf:done"]);
  expect(removed).toEqual([]);
});

it("stages files locally for unsent drafts and uploads them when the session is created", async () => {
  const { drafts, uploaded, removed } = setup();
  drafts.add("draft:ws-1:worktree", [file("a.pdf"), file("b.pdf")], { deferUpload: true });
  await drafts.idle();
  expect(states(drafts, "draft:ws-1:worktree")).toEqual(["a.pdf:done", "b.pdf:done"]);
  expect(uploaded).toEqual([]);

  const firstId = drafts.items("draft:ws-1:worktree")[0]!.id;
  drafts.remove("draft:ws-1:worktree", firstId);
  expect(removed).toEqual([]);
  expect(states(drafts, "draft:ws-1:worktree")).toEqual(["b.pdf:done"]);

  const uploadedIds = await drafts.uploadDeferred("draft:ws-1:worktree", "real-session-1", [
    drafts.items("draft:ws-1:worktree")[0]!.id,
  ]);
  expect(uploadedIds).toHaveLength(1);
  expect(uploaded.map((item) => item.name)).toEqual(["b.pdf"]);
  // Moving uploaded files transfers them to the real session and clears the draft key.
  drafts.moveUploaded("draft:ws-1:worktree", "real-session-1", uploadedIds);
  expect(drafts.items("draft:ws-1:worktree")).toEqual([]);
  expect(states(drafts, "real-session-1")).toEqual(["b.pdf:done"]);
});

it("stores and notifies per-session notices until cleared or replaced by an upload", async () => {
  const { drafts } = setup();
  let notifications = 0;
  drafts.subscribe(() => {
    notifications += 1;
  });

  drafts.setNotice("s1", "No image in clipboard.");
  expect(drafts.notice("s1")).toBe("No image in clipboard.");
  expect(drafts.notice("s2")).toBeNull();
  expect(notifications).toBe(1);

  drafts.setNotice("s1", "No image in clipboard.");
  expect(notifications).toBe(1);

  drafts.add("s1", [file("pasted.png")]);
  expect(drafts.notice("s1")).toBeNull();
  await drafts.idle();
});

it("keeps same-name photos distinct and scoped to the active draft", async () => {
  const { drafts } = setup();
  const first = file("image.png", 3, "image/png");
  const second = file("image.png", 5, "image/png");
  drafts.add("chat", [first, second, file("other.pdf")]);
  const ids = drafts.items("chat").map(item => item.id);
  expect(drafts.originalImage("chat", ids[0]!)).toBe(first);
  await drafts.idle();
  expect(drafts.originalImage("chat", ids[1]!)).toBe(second);
  expect(drafts.originalImage("other", ids[0]!)).toBeUndefined();
  expect(drafts.originalImage("chat", ids[2]!)).toBeUndefined();
  drafts.release("chat", [ids[0]!]);
  expect(drafts.originalImage("chat", ids[0]!)).toBeUndefined();
});
