import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Vault } from "@gomsoon/daemon/dist/shared-projects/invite.js";
import { teamVault } from "@gomsoon/daemon/dist/shared-projects/vault.js";

const prefix = "gomsoon-team-v2:";
const master = "master.key";

function unwrap(vault: Vault, wrapped: Buffer): Buffer {
  const text = vault.decryptString(wrapped);
  const key = Buffer.from(text.slice(prefix.length), "base64url");
  if (key.length !== 32 || prefix + key.toString("base64url") !== text) throw new Error("Invalid team key");
  return key;
}

/**
 * Only Electron can open the OS key store. Give the daemon one key for v2.
 * Publish the entire directory at once and leave the original files intact.
 * Once v2 exists it is authoritative, even if its key cannot be opened.
 */
export async function unlockTeam(folder: string, vault: Vault): Promise<Buffer> {
  if (!vault.isEncryptionAvailable()) throw new Error("No key store is available");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const current = join(folder, "v2");
  const load = async () => unwrap(vault, await readFile(join(current, master)));
  const files = await readdir(folder);
  if (files.includes("v2")) return load();

  const key = randomBytes(32);
  const wrapped = vault.encryptString(prefix + key.toString("base64url"));
  if (!unwrap(vault, wrapped).equals(key)) throw new Error("Cannot save team key");
  const next = teamVault(key);
  const staging = await mkdtemp(join(folder, ".v2-"));
  const save = (name: string, bytes: Buffer) =>
    writeFile(join(staging, name), bytes, { flag: "wx", mode: 0o600, flush: true });
  try {
    await save(master, wrapped);
    for (const name of files) {
      if (name === "device.key" || name === "route.key" || name === "shares.sealed") {
        const text = vault.decryptString(await readFile(join(folder, name)));
        await save(name, next.encryptString(text));
      } else if (/^shares\.sealed\.left-[a-f0-9]{64}$/.test(name)) {
        // A failed membership save may have left only this mark to prevent rejoining.
        await save(name, Buffer.alloc(0));
      }
    }
    await rename(staging, current);
    return key;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    // A simultaneous first unlock may have published its complete directory first.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ENOTEMPTY") return load();
    throw error;
  }
}
