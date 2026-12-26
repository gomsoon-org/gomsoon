import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Network } from "./egress.js";
import { newcArchive } from "./newc.js";

const run = promisify(execFile);
const downloads = new Map<string, Promise<void>>();
export const guestEnv = { PATH: "/usr/bin:/bin" };

export interface GuestRuntime {
  resources: string;
  cache: string;
  packaged: boolean;
  /** How guest connections leave this host; the system's own when unset. */
  network?: Network;
}

export async function verifyHelper(runtime: GuestRuntime, helper: string): Promise<boolean> {
  let requirement = 'identifier "com.gomsoon.TeamGuest" and entitlement["com.apple.security.virtualization"] exists';
  if (runtime.packaged) {
    // Check the signed recipe, manifest and boot archive too. A development
    // signature must never substitute for the publisher in an installed app.
    const app = join(runtime.resources, "../../..");
    const { stderr } = await run("/usr/bin/codesign", ["--display", "--verbose=2", process.execPath], { env: guestEnv });
    const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(stderr)?.[1];
    if (!team) return false;
    const publisher = ' and anchor apple generic and certificate leaf[subject.OU] = "' + team + '"';
    await run("/usr/bin/codesign", ["--verify", "--strict", '-R=identifier "com.gomsoon.desktop"' + publisher, app],
      { env: guestEnv });
    requirement += publisher;
  }
  await run("/usr/bin/codesign", ["--verify", "--strict", "--all-architectures", "-R=" + requirement, helper],
    { env: guestEnv });
  return true;
}

async function verifiedFile(path: string, digest: string, limit = 64 * 1024 * 1024): Promise<Buffer> {
  const info = await lstat(path);
  if (!info.isFile() || info.size > limit) throw new Error("Guest image integrity failure");
  const bytes = await readFile(path);
  if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error("Guest image integrity failure");
  return bytes;
}

/** Downloads into a cache folder once: the boot files, or a provider's CLI. */
async function ensureImage(runtime: GuestRuntime, arch: string, directory: string, cli?: "codex") {
  const download = downloads.get(directory) ?? fetchImage(runtime, arch, directory, cli)
    .finally(() => downloads.delete(directory));
  downloads.set(directory, download);
  await download;
}

async function fetchImage(runtime: GuestRuntime, arch: string, directory: string, cli?: "codex") {
  const existing = await lstat(directory).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing) {
    if (!existing.isDirectory()) throw new Error("Guest image integrity failure");
    return;
  }
  const staging = await mkdtemp(join(runtime.cache, ".download-"));
  try {
    await run("/bin/sh", [join(runtime.resources, "build-image.sh"), arch, staging, ...(cli ? [cli] : [])],
      { env: guestEnv });
    // Another guest may have finished the same download first.
    await rename(staging, directory).catch((error) => {
      if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function prepareImage(runtime: GuestRuntime, arch: "arm64" | "x64", cli?: "codex") {
  const manifest = JSON.parse(await readFile(join(runtime.resources, "image-manifest.json"), "utf8"));
  const image = manifest[arch];
  if (!/^[a-f0-9]{64}$/.test(image?.sha256)) throw new Error("Invalid guest image manifest");
  await mkdir(runtime.cache, { recursive: true, mode: 0o700 });
  // Node, npm and the C++ runtime, from a publisher's content-addressed layer.
  const toolchain = image.toolchain;
  if (toolchain && !/^[a-f0-9]{64}$/.test(toolchain.sha256)) throw new Error("Invalid guest image manifest");
  const program = cli ? image.cli?.[cli] : undefined;
  if (cli && !/^[a-f0-9]{64}$/.test(program?.sha256)) throw new Error("Provider CLI unavailable");
  const directory = join(runtime.cache, arch + "-" + image.sha256 + (toolchain ? "-" + toolchain.sha256.slice(0, 16) : ""));
  await ensureImage(runtime, arch, directory);
  const programs = program && join(runtime.cache, "cli-" + cli + "-" + arch + "-" + program.sha256.slice(0, 16));
  if (programs) await ensureImage(runtime, arch, programs, cli);
  // Use exactly the bytes checked here, even if the cache changes before boot.
  const [kernel, ramdisk, init, tools, provider] = await Promise.all([
    verifiedFile(join(directory, "kernel"), image.kernel),
    verifiedFile(join(directory, "initramfs"), image.initramfs),
    readFile(join(runtime.resources, "boot.cpio")),
    toolchain && verifiedFile(join(directory, "toolchain"), toolchain.sha256, 128 * 1024 * 1024),
    programs && verifiedFile(join(programs, "cli"), program.sha256, 128 * 1024 * 1024),
  ]);
  const boot = await mkdtemp(join(runtime.cache, ".boot-"));
  const cleanup = () => rm(boot, { recursive: true, force: true });
  try {
    const options = { flag: "wx", mode: 0o400 };
    await writeFile(join(boot, "kernel"), kernel, options);
    const padding = Buffer.alloc((4 - ramdisk.length % 4) % 4);
    // The guest unpacks the layer itself, so the host never extracts its files.
    const entries: [string, Buffer, number][] = [];
    if (tools) entries.push(["toolchain/node.tar.gz", tools, 0o100400]);
    if (provider) {
      entries.push(["toolchain/cli", Buffer.alloc(0), 0o040755], ["toolchain/cli/" + cli + ".tar.gz", provider, 0o100400]);
    }
    const archive = entries.length
      ? newcArchive([["toolchain", Buffer.alloc(0), 0o040755], ...entries])
      : Buffer.alloc(0);
    await writeFile(join(boot, "initramfs"), Buffer.concat([ramdisk, padding, archive, init]), options);
    return { boot, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
