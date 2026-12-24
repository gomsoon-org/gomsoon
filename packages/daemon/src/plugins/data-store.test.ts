import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPluginDataStore } from "./data-store.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "gomsoon-plugin-data-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("plugin data store", () => {
  it("returns a saved value after a restart", async () => {
    await createPluginDataStore(dir).write("word-count", "settings", { limit: 3 });
    await expect(createPluginDataStore(dir).read("word-count", "settings")).resolves.toEqual({
      limit: 3,
    });
  });

  it("returns undefined for a document that was never saved", async () => {
    await expect(createPluginDataStore(dir).read("word-count", "settings")).resolves.toBeUndefined();
  });

  it("keeps the documents of two plugins apart", async () => {
    const store = createPluginDataStore(dir);
    await store.write("one", "settings", 1);
    await store.write("two", "settings", 2);
    await expect(store.read("one", "settings")).resolves.toBe(1);
    await expect(store.read("two", "settings")).resolves.toBe(2);
  });

  it("writes files that only the owner can read", async () => {
    await createPluginDataStore(dir).write("word-count", "settings", {});
    const file = path.join(dir, "word-count", "settings.json");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
  });

  it("leaves one whole value after writes that overlap", async () => {
    const store = createPluginDataStore(dir);
    const values = Array.from({ length: 20 }, (_, index) => ({ index, text: "x".repeat(5000) }));
    await Promise.all(values.map((value) => store.write("word-count", "list", value)));
    expect(values).toContainEqual(await store.read("word-count", "list"));
    expect(await readdir(path.join(dir, "word-count"))).toEqual(["list.json"]);
  });

  it("removes one document, and then everything of a plugin", async () => {
    const store = createPluginDataStore(dir);
    await store.write("word-count", "a", 1);
    await store.write("word-count", "b", 2);
    await store.remove("word-count", "a");
    await expect(store.read("word-count", "a")).resolves.toBeUndefined();
    await expect(store.read("word-count", "b")).resolves.toBe(2);
    await store.removeAll("word-count");
    expect(await readdir(dir)).toEqual([]);
  });

  it.each(["..", "../other", "a/b", "", "Word", ".hidden"])(
    "refuses the plugin id %j",
    async (id) => {
      const store = createPluginDataStore(dir);
      await expect(store.write(id, "settings", 1)).rejects.toThrow("plugin id");
      await expect(store.removeAll(id)).rejects.toThrow("plugin id");
    },
  );

  it.each(["..", "../x", "a/b", "", ".hidden"])("refuses the document name %j", async (name) => {
    await expect(createPluginDataStore(dir).write("word-count", name, 1)).rejects.toThrow(
      "document name",
    );
  });

  it.each([undefined, () => 1, 1n])("refuses a value that is not JSON (%s)", async (value) => {
    await expect(createPluginDataStore(dir).write("word-count", "settings", value)).rejects.toThrow(
      "JSON",
    );
  });

  it("names a damaged file without repeating what is in it", async () => {
    const store = createPluginDataStore(dir);
    await store.write("word-count", "settings", 1);
    await writeFile(path.join(dir, "word-count", "settings.json"), "token-abc123 not json");
    const error = await store.read("word-count", "settings").then(
      () => null,
      (reason: Error) => reason,
    );
    expect(error?.message).toContain("settings.json");
    expect(error?.message).not.toContain("token-abc123");
  });
});
