import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadIdentity } from "@gomsoon/daemon/dist/shared-projects/invite.js";
import { teamVault } from "@gomsoon/daemon/dist/shared-projects/vault.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { unlockTeam } from "./unlock.js";

let folder: string;
let current: string;
// A separate key stands in for the OS key store.
const storage = teamVault(randomBytes(32));

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "gomsoon-unlock-"));
  current = join(folder, "v2");
});
afterEach(async () => { await rm(folder, { recursive: true, force: true }); });

describe("unlocking team keys", () => {
  it("uses a single wrapped master key even when first opens overlap", async () => {
    const root = join(folder, "new");
    const keys = await Promise.all(Array.from({ length: 3 }, () => unlockTeam(root, storage)));
    const key = await unlockTeam(root, storage);
    expect(key).toHaveLength(32);
    for (const opened of keys) expect(opened).toEqual(key);
    expect(await readdir(root)).toEqual(["v2"]);
    const file = join(root, "v2", "master.key");
    const wrapped = await readFile(file);
    expect(wrapped.includes(key)).toBe(false);
    expect(wrapped.includes(key.toString("base64url"))).toBe(false);
    expect(storage.decryptString(wrapped)).toContain(key.toString("base64url"));
    if (process.platform !== "win32") {
      expect((await stat(join(root, "v2"))).mode & 0o777).toBe(0o700);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
  });

  it("preserves identity, route, memberships and offline leaves without changing the originals", async () => {
    const device = await loadIdentity(join(folder, "device.key"), storage);
    const route = randomBytes(32).toString("base64url");
    const shares = JSON.stringify([{ share: "share-1", link: "private return link", leaving: true }]);
    const left = "shares.sealed.left-" + "a".repeat(64);
    await writeFile(join(folder, "route.key"), storage.encryptString(route));
    await writeFile(join(folder, "shares.sealed"), storage.encryptString(shares));
    await writeFile(join(folder, left), "");
    const originals = new Map<string, Buffer>();
    for (const name of await readdir(folder)) originals.set(name, await readFile(join(folder, name)));

    const key = await unlockTeam(folder, storage);
    const vault = teamVault(key);
    expect((await loadIdentity(join(current, "device.key"), vault)).id).toBe(device.id);
    for (const [name, original] of originals) {
      expect(await readFile(join(folder, name))).toEqual(original);
      const migrated = await readFile(join(current, name));
      if (name === left) expect(migrated).toHaveLength(0);
      else {
        expect(migrated).not.toEqual(original);
        expect(vault.decryptString(migrated)).toBe(storage.decryptString(original));
        expect(migrated.includes(storage.decryptString(original))).toBe(false);
      }
    }
    // An empty membership list after migration must not bring old memberships back.
    await writeFile(join(current, "shares.sealed"), vault.encryptString("[]"));
    await rm(join(current, left));
    expect(await unlockTeam(folder, storage)).toEqual(key);
    expect(vault.decryptString(await readFile(join(current, "shares.sealed")))).toBe("[]");
    expect(await readdir(current)).not.toContain(left);
  });

  it("publishes nothing when a legacy record cannot be opened, then retries cleanly", async () => {
    const identity = await loadIdentity(join(folder, "device.key"), storage);
    const file = join(folder, "shares.sealed");
    await writeFile(file, "broken");
    await expect(unlockTeam(folder, storage)).rejects.toThrow();
    expect((await readdir(folder)).sort()).toEqual(["device.key", "shares.sealed"]);
    expect(await readFile(file, "utf8")).toBe("broken");
    await writeFile(file, storage.encryptString("[]"));
    const key = await unlockTeam(folder, storage);
    expect((await loadIdentity(join(current, "device.key"), teamVault(key))).id).toBe(identity.id);
  });

  it("never replaces a missing, corrupt or inaccessible key in an existing vault", async () => {
    await expect(unlockTeam(folder, { ...storage, isEncryptionAvailable: () => false })).rejects.toThrow();
    expect(await readdir(folder)).toEqual([]);
    await mkdir(current);
    await expect(unlockTeam(folder, storage)).rejects.toThrow();
    expect(await readdir(current)).toEqual([]);
    for (const original of [Buffer.from("bad"), storage.encryptString("short")]) {
      const file = join(current, "master.key");
      await writeFile(file, original);
      await expect(unlockTeam(folder, storage)).rejects.toThrow();
      expect(await readFile(file)).toEqual(original);
    }
  });
});
