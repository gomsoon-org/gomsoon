import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const downloads = new Map<string, Promise<void>>();
export const guestEnv = { PATH: "/usr/bin:/bin" };

export interface GuestRuntime {
  resources: string;
  cache: string;
  packaged: boolean;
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

/** One entry of the "newc" archive the kernel unpacks over the initial RAM disk. */
function archiveEntry(name: string, body: Buffer, mode: number) {
  const filename = Buffer.from(name + "\0");
  const fields = [1, mode, 0, 0, 1, 0, body.length, 0, 0, 0, 0, filename.length, 0];
  const header = Buffer.from("070701" + fields.map((value) => value.toString(16).padStart(8, "0")).join(""));
  const padding = (size: number) => Buffer.alloc((4 - size % 4) % 4);
  return Buffer.concat([header, filename, padding(header.length + filename.length), body, padding(body.length)]);
}

async function verifiedFile(path: string, digest: string, limit = 64 * 1024 * 1024): Promise<Buffer> {
  const info = await lstat(path);
  if (!info.isFile() || info.size > limit) throw new Error("Guest image integrity failure");
  const bytes = await readFile(path);
  if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error("Guest image integrity failure");
  return bytes;
}

async function ensureImage(runtime: GuestRuntime, arch: string, directory: string) {
  const existing = await lstat(directory).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing) {
    if (!existing.isDirectory()) throw new Error("Guest image integrity failure");
    return;
  }
  const staging = await mkdtemp(join(runtime.cache, ".download-"));
  try {
    await run("/bin/sh", [join(runtime.resources, "build-image.sh"), arch, staging], { env: guestEnv });
    // Another guest may have finished the same download first.
    await rename(staging, directory).catch((error) => {
      if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function prepareImage(runtime: GuestRuntime, arch: "arm64" | "x64") {
  const manifest = JSON.parse(await readFile(join(runtime.resources, "image-manifest.json"), "utf8"));
  const image = manifest[arch];
  if (!/^[a-f0-9]{64}$/.test(image?.sha256)) throw new Error("Invalid guest image manifest");
  await mkdir(runtime.cache, { recursive: true, mode: 0o700 });
  // Node, npm and the C++ runtime, from a publisher's content-addressed layer.
  const toolchain = image.toolchain;
  if (toolchain && !/^[a-f0-9]{64}$/.test(toolchain.sha256)) throw new Error("Invalid guest image manifest");
  const directory = join(runtime.cache, arch + "-" + image.sha256 + (toolchain ? "-" + toolchain.sha256.slice(0, 16) : ""));
  const download = downloads.get(directory) ?? ensureImage(runtime, arch, directory)
    .finally(() => downloads.delete(directory));
  downloads.set(directory, download);
  await download;
  // Use exactly the bytes checked here, even if the cache changes before boot.
  const [kernel, ramdisk, init, tools] = await Promise.all([
    verifiedFile(join(directory, "kernel"), image.kernel),
    verifiedFile(join(directory, "initramfs"), image.initramfs),
    readFile(join(runtime.resources, "boot.cpio")),
    toolchain && verifiedFile(join(directory, "toolchain"), toolchain.sha256, 128 * 1024 * 1024),
  ]);
  const boot = await mkdtemp(join(runtime.cache, ".boot-"));
  const cleanup = () => rm(boot, { recursive: true, force: true });
  try {
    const options = { flag: "wx", mode: 0o400 };
    await writeFile(join(boot, "kernel"), kernel, options);
    const padding = Buffer.alloc((4 - ramdisk.length % 4) % 4);
    // The guest unpacks the layer itself, so the host never extracts its files.
    const archive = tools ? [
      archiveEntry("toolchain", Buffer.alloc(0), 0o040755),
      archiveEntry("toolchain/node.tar.gz", tools, 0o100400),
      archiveEntry("TRAILER!!!", Buffer.alloc(0), 0),
    ] : [];
    await writeFile(join(boot, "initramfs"), Buffer.concat([ramdisk, padding, ...archive, init]), options);
    return { boot, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
