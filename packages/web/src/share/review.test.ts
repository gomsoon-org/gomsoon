import { beforeEach, expect, it, vi } from "vitest";
import { ShareReview, type KeptShare, type ShareInbox } from "./review";

const photo = (index: number, name: string) =>
  ({ index, name, mimeType: "image/png", size: 3, path: `/shares/${name}` });
const share = (id: string, over: Partial<KeptShare> = {}): KeptShare => ({ id, text: "", files: [], problems: [], ...over });

let kept: KeptShare[];
let saved: Map<string, string>;
let inbox: ShareInbox;
const read = vi.fn(async (path: string) => new Blob([path]));
const storage = {
  getItem: (key: string) => saved.get(key) ?? null,
  setItem: (key: string, value: string) => void saved.set(key, value),
  removeItem: (key: string) => void saved.delete(key),
};
const open = () => new ShareReview({ inbox, read, storage });

beforeEach(() => {
  kept = [];
  saved = new Map();
  read.mockClear();
  inbox = {
    list: vi.fn(async () => structuredClone(kept)),
    remove: vi.fn(async (id, index) => {
      kept = kept.map(s => s.id === id ? { ...s, files: s.files.filter(f => f.index !== index) } : s);
    }),
    clear: vi.fn(async (ids) => { kept = kept.filter(s => !ids.includes(s.id)); }),
  };
});

it("shows nothing until something is shared", async () => {
  const review = open();
  await review.refresh();
  expect(review.snapshot()).toBeNull();
  kept = [share("a", { text: "https://a.example" })];
  await review.refresh();
  expect(review.snapshot()).toMatchObject({ message: "https://a.example", photos: [] });
});

it("adds a later share to the same review and keeps what was written", async () => {
  const review = open();
  kept = [share("a", { files: [photo(0, "one.png"), photo(1, "two.png")] })];
  await review.refresh();
  review.write("Look at the footer");
  kept = [...kept, share("b", { text: "https://b.example", problems: ["unsupported:clip.mp4"] })];
  await review.refresh();
  await review.refresh();
  expect(review.snapshot()!.message).toBe("Look at the footer\n\nhttps://b.example");
  expect(review.snapshot()!.photos.map(p => p.name)).toEqual(["one.png", "two.png"]);
  expect(review.snapshot()!.problems).toEqual([{ reason: "unsupported", name: "clip.mp4" }]);
});

it("keeps the written message when the app is closed and opened again", async () => {
  kept = [share("a", { text: "link", files: [photo(0, "one.png")] })];
  const before = open();
  await before.refresh();
  before.write("link and a note");
  const after = open();
  await after.refresh();
  expect(after.snapshot()).toMatchObject({ message: "link and a note", photos: [{ name: "one.png" }] });
});

it("removes one photo", async () => {
  kept = [share("a", { files: [photo(0, "one.png"), photo(1, "two.png")] })];
  const review = open();
  await review.refresh();
  await review.removePhoto(review.snapshot()!.photos[0]!);
  expect(review.snapshot()!.photos.map(p => p.name)).toEqual(["two.png"]);
});

it("hands everything over once and forgets it", async () => {
  kept = [share("a", { text: "note", files: [photo(0, "one.png"), photo(1, "two.png")] })];
  const review = open();
  await review.refresh();
  const put = vi.fn();
  await review.handOver(put);
  expect(put).toHaveBeenCalledTimes(1);
  const [text, files] = put.mock.calls[0]!;
  expect(text).toBe("note");
  expect(files.map((f: File) => [f.name, f.type])).toEqual([["one.png", "image/png"], ["two.png", "image/png"]]);
  expect(await Promise.all(files.map((f: File) => f.text()))).toEqual(["/shares/one.png", "/shares/two.png"]);
  expect(kept).toEqual([]);
  await review.refresh();
  expect(review.snapshot()).toBeNull();
});

it("does not add something that arrived after the user looked", async () => {
  kept = [share("a", { text: "seen" })];
  const review = open();
  await review.refresh();
  kept = [...kept, share("b", { text: "unseen" })];
  const put = vi.fn();
  const arriving = review.refresh();
  await expect(review.handOver(put)).rejects.toThrow("Something else was shared");
  await arriving;
  expect(put).not.toHaveBeenCalled();
  expect(review.snapshot()).toMatchObject({ message: "seen\n\nunseen", busy: false });
});

it("ignores a second tap while the first is still reading", async () => {
  kept = [share("a", { files: [photo(0, "one.png")] })];
  const review = open();
  await review.refresh();
  const put = vi.fn();
  await Promise.all([review.handOver(put), review.handOver(put)]);
  expect(put).toHaveBeenCalledTimes(1);
});

it("never offers a share again when forgetting it was cut off", async () => {
  kept = [share("a", { text: "note" })];
  const review = open();
  await review.refresh();
  vi.mocked(inbox.clear).mockRejectedValueOnce(new Error("closed"));
  await review.handOver(() => undefined);
  const after = open();
  await after.refresh();
  expect(after.snapshot()).toBeNull();
  expect(kept).toEqual([]);
});

it("keeps everything when a photo cannot be read or the draft refuses it", async () => {
  kept = [share("a", { text: "note", files: [photo(0, "one.png")] })];
  const review = open();
  await review.refresh();
  read.mockRejectedValueOnce(new Error("gone"));
  const put = vi.fn();
  await expect(review.handOver(put)).rejects.toThrow("gone");
  expect(put).not.toHaveBeenCalled();
  await expect(review.handOver(() => { throw new Error("The Mac changed"); })).rejects.toThrow("The Mac changed");
  expect(review.snapshot()).toMatchObject({ message: "note", photos: [{ name: "one.png" }], busy: false });
  expect(kept).toHaveLength(1);
});

it("leaves a share that arrives during the hand-over for its own review", async () => {
  kept = [share("a", { text: "first", files: [photo(0, "one.png")] })];
  const review = open();
  await review.refresh();
  let finish!: (blob: Blob) => void;
  read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const put = vi.fn();
  const moving = review.handOver(put);
  kept = [...kept, share("b", { text: "second" })];
  const arriving = review.refresh();
  finish(new Blob(["x"]));
  await Promise.all([moving, arriving]);
  expect(put.mock.calls[0]![0]).toBe("first");
  expect(review.snapshot()!.message).toBe("second");
});

it("drops everything on cancel", async () => {
  kept = [share("a", { text: "note" }), share("b", { files: [photo(0, "one.png")] })];
  const review = open();
  await review.refresh();
  await review.cancel();
  expect(review.snapshot()).toBeNull();
  expect(kept).toEqual([]);
  kept = [share("c", { text: "next" })];
  await review.refresh();
  expect(review.snapshot()!.message).toBe("next");
});
