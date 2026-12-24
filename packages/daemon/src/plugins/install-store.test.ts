import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PluginError } from "./errors.js";
import { InstallStore, type InstalledPlugin } from "./install-store.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "gomsoon-install-store-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const record: InstalledPlugin = {
  id: "word-count",
  installId: "one",
  source: { kind: "folder", path: "/tmp/word-count" },
  directory: "/tmp/word-count",
  revision: null,
  enabled: true,
};
const file = () => path.join(dir, "installed.json");

describe("InstallStore", () => {
  it("starts with plugins turned off and none installed", async () => {
    const store = new InstallStore(file());
    await store.load();
    expect(store.enabled).toBe(false);
    expect(store.list()).toEqual([]);
  });

  it("remembers the switch and the plugins across a restart, privately", async () => {
    const store = new InstallStore(file());
    await store.load();
    await store.setEnabled(true);
    await store.put(record);
    const next = new InstallStore(file());
    await next.load();
    expect(next.enabled).toBe(true);
    expect(next.list()).toEqual([record]);
    expect((await stat(file())).mode & 0o777).toBe(0o600);
  });

  it("replaces and removes a record", async () => {
    const store = new InstallStore(file());
    await store.load();
    await store.put(record);
    await store.put({ ...record, enabled: false });
    expect(store.get("word-count")?.enabled).toBe(false);
    await store.remove("word-count");
    expect(store.list()).toEqual([]);
  });

  it("keeps every change when changes overlap", async () => {
    const store = new InstallStore(file());
    await store.load();
    await Promise.all(["a", "b", "c", "d"].map((id) => store.put({ ...record, id })));
    const next = new InstallStore(file());
    await next.load();
    expect(next.list().map((p) => p.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("leaves a damaged file as it is and refuses to overwrite it", async () => {
    await writeFile(file(), "{ broken");
    const store = new InstallStore(file());
    await expect(store.load()).rejects.toThrow("installed.json");
    await expect(store.put(record)).rejects.toThrow("installed.json");
    await expect(readFile(file(), "utf8")).resolves.toBe("{ broken");
  });

  it("says that it could not save in words the app can show", async () => {
    const store = new InstallStore(path.join(dir, "home", "installed.json"));
    await store.load();
    // A file where the folder should be.
    await writeFile(path.join(dir, "home"), "");
    await expect(store.put(record)).rejects.toBeInstanceOf(PluginError);
  });
});
