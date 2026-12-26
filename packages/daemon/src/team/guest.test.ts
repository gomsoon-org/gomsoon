import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareImage, verifyHelper } from "./guest-image.js";
import { configureGuestRuntime, guestAction, openGuest } from "./guest.js";

const roots: string[] = [];
async function folder() {
  const root = await mkdtemp(join(tmpdir(), "team-guest-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

it("blocks missing entitlement", () => {
  expect(guestAction(true, false, true)).toBe("blocked");
  expect(guestAction(true, true, true)).toBe("start");
});

it("requires both device support and verified boot files", () => {
  expect(guestAction(false, true, true)).toBe("blocked");
  expect(guestAction(true, true, false)).toBe("blocked");
});

it("never accepts a path as an image or a run identifier", async () => {
  await expect(openGuest("run-1", "/Users/dev/untrusted")).rejects.toThrow(/image/i);
  await expect(openGuest("../private", "default")).rejects.toThrow(/run/i);
  await expect(openGuest(undefined as unknown as string, "default")).rejects.toThrow(/run/i);
});

it("never executes a host command when the helper is untrusted", async () => {
  const root = await folder();
  const marker = join(root, "ran");
  await writeFile(join(root, "TeamGuest"), "#!/bin/sh\ntouch " + JSON.stringify(marker) + "\n", { mode: 0o700 });
  configureGuestRuntime({ resources: root, cache: join(root, "cache"), packaged: false });
  await expect(openGuest("run", "default")).rejects.toThrow(/unavailable|signature/i);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(join(root, "cache"))).toBe(false);
});

async function imageFixture() {
  const resources = await folder();
  const cache = await folder();
  const host = { resources, cache, packaged: false };
  const image = {
    sha256: "a".repeat(64),
    kernel: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    initramfs: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
  };
  await writeFile(join(resources, "image-manifest.json"), JSON.stringify({ arm64: image }));
  await writeFile(join(resources, "boot.cpio"), "init");
  await writeFile(join(resources, "build-image.sh"), [
    'printf x >> "$(dirname "$0")/downloads"',
    'printf abc > "$2/kernel"',
    'printf hello > "$2/initramfs"',
  ].join("\n"));
  return host;
}

it("prepares one verified download for concurrent runs and keeps their boot files private", async () => {
  const host = await imageFixture();
  const { resources, cache } = host;
  const [first, second] = await Promise.all([prepareImage(host, "arm64"), prepareImage(host, "arm64")]);
  expect(await readFile(join(resources, "downloads"), "utf8")).toBe("x");
  expect(first.boot).not.toBe(second.boot);
  await first.cleanup();
  expect(await readFile(join(second.boot, "kernel"), "utf8")).toBe("abc");
  expect(await readFile(join(second.boot, "initramfs"), "utf8")).toBe("hello\0\0\0init");
  await second.cleanup();
  const [cached] = await readdir(cache);
  await writeFile(join(cache, cached, "initramfs"), "changed");
  await expect(prepareImage(host, "arm64")).rejects.toThrow(/integrity/i);
  expect(await readFile(join(resources, "downloads"), "utf8")).toBe("x");
});

const macTest = it.runIf(process.platform === "darwin");

function signFixture(path: string) {
  const plist = fileURLToPath(new URL("../../../desktop/build/entitlements.team.plist", import.meta.url));
  execFileSync("/usr/bin/codesign", [
    "--force", "--sign", "-", "--identifier", "com.gomsoon.TeamGuest", "--entitlements", plist, path,
  ], { stdio: "pipe" });
}

macTest("rejects a valid ad hoc virtualization helper in a packaged app before preparing the cache", async () => {
  const root = await folder();
  const resources = join(root, "Test.app/Contents/Resources/team");
  const helper = join(resources, "TeamGuest");
  const cache = join(root, "cache");
  await mkdir(resources, { recursive: true });
  await copyFile("/usr/bin/true", helper);
  signFixture(helper);
  expect(await verifyHelper({ resources, cache, packaged: false }, helper)).toBe(true);
  configureGuestRuntime({ resources, cache, packaged: true });
  await expect(openGuest("run", "default")).rejects.toThrow(/signature|entitlement/i);
  expect(existsSync(cache)).toBe(false);
});

// A real child process that answers the preflight and then ignores lifetime EOF
// briefly before exiting on its own. No network, guest image or prebuilt helper.
async function helperFixture() {
  const host = await imageFixture();
  const helper = join(host.resources, "TeamGuest");
  execFileSync("/usr/bin/cc", ["-x", "c", "-", "-o", helper], {
    input: [
      "#include <stdio.h>",
      "#include <unistd.h>",
      "int main(int count, char **args) {",
      '  if (count == 2) { puts("arm64"); return 0; }',
      '  puts("READY"); fflush(stdout); sleep(2); return 0;',
      "}",
    ].join("\n"),
  });
  signFixture(helper);
  configureGuestRuntime(host);
  return host;
}

macTest("cleans private boot files if the helper disappears after preflight", async () => {
  const { resources, cache } = await helperFixture();
  await appendFile(join(resources, "build-image.sh"), '\nmv "$(dirname "$0")/TeamGuest" "$2/missing"\n');
  await expect(openGuest("run", "default")).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(cache)).toEqual(["arm64-" + "a".repeat(64)]);
}, 20_000);

macTest("reports a shutdown deadline when the helper does not respond to EOF", async () => {
  await helperFixture();
  const guest = await openGuest("run", "default");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const closing = expect(guest.close()).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(6_000);
    await closing;
  } finally {
    vi.useRealTimers();
  }
}, 20_000);

const resources = process.env.GOMSOON_TEST_GUEST_RESOURCES ??
  fileURLToPath(new URL("../../../desktop/dist/native/team/", import.meta.url));

// Opt in on a Mac with virtualization. Only this suite may fetch the pinned image.
describe.runIf(process.env.GOMSOON_TEST_GUEST === "1")("real Linux guest", () => {
  it("checks both Mac slices and refuses a valid signature without the entitlement", async () => {
    const root = await folder();
    const helper = join(root, "TeamGuest");
    await copyFile(join(resources, "TeamGuest"), helper);
    const archs = execFileSync("/usr/bin/lipo", ["-archs", helper], { encoding: "utf8" });
    expect(archs.trim().split(/\s+/).sort()).toEqual(["arm64", "x86_64"]);
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", "com.gomsoon.TeamGuest", helper],
      { stdio: "pipe" });
    configureGuestRuntime({ resources: root, cache: join(root, "cache"), packaged: false });
    await expect(openGuest("run", "default")).rejects.toThrow(/signature|entitlement/i);
    expect(existsSync(join(root, "cache"))).toBe(false);
  });

  it("boots a clean VM twice and keeps Linux commands off the host", async () => {
    const cache = await folder();
    configureGuestRuntime({ resources, cache, packaged: false });
    const marker = join(cache, "host-marker");
    const guest = await openGuest("run-1", "default");
    try {
      expect(await guest.exec(["sh", "-c", 'test "$(uname -s)" = Linux && test "$(id -u)" != 0'])).toBe(0);
      expect(await guest.exec(["sh", "-c", 'test "$PWD" = /work && touch sentinel'])).toBe(0);
      expect(await guest.exec(["test", "-f", "sentinel"])).toBe(0);
      expect(await guest.exec(["sh", "-c", 'test "$(ls /sys/class/net)" = lo && test ! -e /Users/dev'])).toBe(0);
      expect(await guest.exec(["sh", "-c", 'test ! -r /dev/hvc0 && test ! -w /dev/hvc0'])).toBe(0);
      expect(await guest.exec(["sh", "-c", 'test "$#" = 2 && test -z "$1" && test "$2" = "a b\nc\n"', "sh", "", "a b\nc\n"])).toBe(0);
      expect(await guest.exec(["sh", "-c", "printf 'EXIT 0\\n'; exit 23"])).toBe(23);
      expect(await guest.exec(["touch", marker])).not.toBe(0);
      expect(existsSync(marker)).toBe(false);
      await expect(guest.exec(["/usr/bin/xcodebuild", "-version"])).rejects.toThrow(/macOS/i);
      await expect(guest.exec(["xcrun", "swift"])).rejects.toThrow(/macOS/i);
      await expect(guest.exec([])).rejects.toThrow(/command/i);
      await expect(guest.exec(["echo", "\0"])).rejects.toThrow(/command/i);
    } finally {
      await guest.close();
    }
    await expect(guest.exec(["touch", marker])).rejects.toThrow(/closed/i);
    expect(existsSync(marker)).toBe(false);

    const fresh = await openGuest("run-2", "default");
    try {
      expect(await fresh.exec(["test", "!", "-e", "sentinel"])).toBe(0);
      const interrupted = expect(fresh.exec(["sleep", "120"])).rejects.toThrow(/closed/i);
      await fresh.close();
      await interrupted;
    } finally {
      await fresh.close();
    }
    const images = await readdir(cache);
    expect(images).toHaveLength(1);
    const kernel = join(cache, images[0], "kernel");
    await rm(kernel);
    await writeFile(kernel, "unverified");
    await expect(openGuest("run-3", "default")).rejects.toThrow(/integrity/i);
  }, 240_000);
});
