import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findEntry, readManifest } from "./manifest.js";

let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "gomsoon-manifest-"));
  dir = path.join(root, "plugin");
  await mkdir(dir);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const manifest = (value: unknown) =>
  writeFile(path.join(dir, "gomsoon-plugin.json"), JSON.stringify(value));
const valid = { id: "word-count", requirements: { gomsoon: ">=0.1.0" } };

describe("readManifest", () => {
  it("reads the smallest manifest, naming the plugin after its id", async () => {
    await manifest(valid);
    await expect(readManifest(dir)).resolves.toEqual({
      id: "word-count",
      name: "word-count",
      description: null,
      version: null,
      requirement: ">=0.1.0",
      build: [],
    });
  });

  it("reads every field and ignores fields it does not know", async () => {
    await manifest({
      ...valid,
      name: "Word count",
      description: "Counts words",
      version: "1.2.0",
      build: [["npm", "ci"]],
      later: true,
    });
    await expect(readManifest(dir)).resolves.toMatchObject({
      name: "Word count",
      description: "Counts words",
      version: "1.2.0",
      build: [["npm", "ci"]],
    });
  });

  it("says which file is missing", async () => {
    await expect(readManifest(dir)).rejects.toThrow("gomsoon-plugin.json was not found");
  });

  it.each([
    [{ requirements: { gomsoon: ">=0.1.0" } }, "id"],
    [{ id: "Word Count", requirements: { gomsoon: ">=0.1.0" } }, "id"],
    [{ id: "a" }, "requirements.gomsoon"],
    [{ id: "a", requirements: { gomsoon: ">=0.1.0", app: ">=1" } }, "requirements.app"],
    [{ ...valid, build: ["npm ci"] }, "build"],
    [{ ...valid, build: [[]] }, "build"],
    [{ ...valid, name: 3 }, "name"],
    [[], "object"],
  ])("refuses %j", async (value, problem) => {
    await manifest(value);
    await expect(readManifest(dir)).rejects.toThrow(problem);
  });

  it("does not repeat the content of a file it cannot read as JSON", async () => {
    await writeFile(path.join(dir, "gomsoon-plugin.json"), "token-abc123");
    const error = await readManifest(dir).catch((reason: Error) => reason);
    expect((error as Error).message).toContain("not valid JSON");
    expect((error as Error).message).not.toContain("token-abc123");
  });

  it("refuses a manifest that is a link out of the plugin folder", async () => {
    await writeFile(path.join(root, "outside.json"), JSON.stringify(valid));
    await symlink(path.join(root, "outside.json"), path.join(dir, "gomsoon-plugin.json"));
    await expect(readManifest(dir)).rejects.toThrow("outside the plugin folder");
  });
});

describe("findEntry", () => {
  it("prefers daemon.ts and accepts daemon.js", async () => {
    await writeFile(path.join(dir, "daemon.js"), "");
    await expect(findEntry(dir)).resolves.toMatch(/daemon\.js$/);
    await writeFile(path.join(dir, "daemon.ts"), "");
    await expect(findEntry(dir)).resolves.toMatch(/daemon\.ts$/);
  });

  it("says which file is missing", async () => {
    await expect(findEntry(dir)).rejects.toThrow("daemon.ts was not found");
  });

  it("refuses an entry that is a link out of the plugin folder", async () => {
    await writeFile(path.join(root, "outside.ts"), "");
    await symlink(path.join(root, "outside.ts"), path.join(dir, "daemon.ts"));
    await expect(findEntry(dir)).rejects.toThrow("outside the plugin folder");
  });
});
