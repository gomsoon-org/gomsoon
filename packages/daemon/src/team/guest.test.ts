import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  appendFile, chmod, copyFile, link, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resultWriter, sourceFrames, type FileFrame } from "./guest-files.js";
import { prepareImage, verifyHelper } from "./guest-image.js";
import { configureGuest, configureProviderGuest } from "./guest-policy.js";
import { configureGuestRuntime, guestAction, openGuest, startCli, type Guest } from "./guest.js";
import { newcArchive } from "./newc.js";

const roots: string[] = [];
async function folder() {
  const root = await mkdtemp(join(tmpdir(), "team-guest-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});
const macTest = it.runIf(process.platform === "darwin");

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

macTest("writes an archive the system cpio reads back with its modes", async () => {
  const out = await folder();
  execFileSync("/usr/bin/env", ["cpio", "-idm"], {
    cwd: out,
    stdio: ["pipe", "pipe", "pipe"],
    input: newcArchive([
      ["tools", Buffer.alloc(0), 0o040755],
      ["tools/run", Buffer.from("hello"), 0o100755],
    ]),
  });
  expect(await readdir(out, { recursive: true })).toEqual(["tools", "tools/run"]);
  expect(await readFile(join(out, "tools/run"), "utf8")).toBe("hello");
  expect((await lstat(join(out, "tools/run"))).mode & 0o777).toBe(0o755);
});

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

it.runIf(process.platform === "darwin")("adds the pinned toolchain archive to the boot files and refuses a changed one", async () => {
  const host = await imageFixture();
  const manifestPath = join(host.resources, "image-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.arm64.toolchain = { sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" };
  await writeFile(manifestPath, JSON.stringify(manifest));
  await appendFile(join(host.resources, "build-image.sh"), '\nprintf hello > "$2/toolchain"\n');
  const prepared = await prepareImage(host, "arm64");
  const ramdisk = await readFile(join(prepared.boot, "initramfs"));
  await prepared.cleanup();
  // Read it back the way the kernel would: the upstream bytes, then an archive.
  const archive = join(await folder(), "toolchain.cpio");
  await writeFile(archive, ramdisk.subarray("hello\0\0\0".length, -"init".length));
  const listed = execFileSync("/usr/bin/env", ["cpio", "-it"], { input: await readFile(archive), encoding: "utf8" });
  expect(listed.trim().split("\n")).toEqual(["toolchain", "toolchain/node.tar.gz"]);
  expect(ramdisk.subarray(0, 8).toString()).toBe("hello\0\0\0");
  expect(ramdisk.subarray(-4).toString()).toBe("init");
  const [cached] = await readdir(host.cache);
  await writeFile(join(host.cache, cached, "toolchain"), "changed");
  await expect(prepareImage(host, "arm64")).rejects.toThrow(/integrity/i);
});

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

// A guest that answers a request with whatever it likes.
async function replyingHelper(reply: string) {
  const host = await imageFixture();
  const helper = join(host.resources, "TeamGuest");
  execFileSync("/usr/bin/cc", ["-x", "c", "-", "-o", helper], {
    input: [
      "#include <stdio.h>",
      "#include <unistd.h>",
      "static char line[131072];",
      "int main(int count, char **args) {",
      '  if (count == 2) { puts("arm64"); return 0; }',
      '  puts("READY"); fflush(stdout);',
      "  if (fgets(line, sizeof line, stdin)) puts(" + JSON.stringify(reply) + ");",
      "  fflush(stdout); sleep(2); return 0;",
      "}",
    ].join("\n"),
  });
  signFixture(helper);
  configureGuestRuntime(host);
}

macTest.each([
  '{"t":"exit","code":999}',
  '{"t":"exit","code":"0"}',
  '{"t":"staged"}',
  '{"t":"open","id":"1"}',
  "EXIT 0",
  "null",
])("stops a guest that answers a command with %s", async (reply) => {
  await replyingHelper(reply);
  const guest = await openGuest("run", "default");
  try {
    await expect(guest.exec(["true"])).rejects.toThrow(/invalid guest response/i);
    await expect(guest.exec(["true"])).rejects.toThrow(/closed/i);
  } finally {
    await guest.close();
  }
}, 20_000);

macTest("closes a guest that reports processes outliving their step", async () => {
  await replyingHelper('{"t":"survivors"}');
  const guest = await openGuest("run", "default");
  try {
    await expect(guest.exec(["true"])).rejects.toThrow(/survived/i);
    await expect(guest.exec(["true"])).rejects.toThrow(/closed/i);
  } finally {
    await guest.close();
  }
}, 20_000);

// A guest that notes each request and answers its commands with success. With
// `held`, it answers the first only once it has been told to stop it.
async function notingHelper(held: boolean) {
  const host = await imageFixture();
  const helper = join(host.resources, "TeamGuest");
  const noted = join(host.resources, "noted");
  execFileSync("/usr/bin/cc", ["-x", "c", "-", "-o", helper], {
    input: [
      "#include <stdio.h>",
      "#include <string.h>",
      "#include <unistd.h>",
      "static char line[131072];",
      "int main(int count, char **args) {",
      '  if (count == 2) { puts("arm64"); return 0; }',
      '  FILE *noted = fopen(' + JSON.stringify(noted) + ', "w"), *stops = fdopen(4, "r");',
      '  int held = ' + Number(held) + ';',
      '  puts("READY"); fflush(stdout);',
      "  while (fgets(line, sizeof line, stdin)) {",
      "    fputs(line, noted); fflush(noted);",
      '    int captured = strstr(line, "\\"capture\\":true") != NULL;',
      "    if (held && fgets(line, sizeof line, stops)) { fputs(line, noted); fflush(noted); held = 0; }",
      '    if (captured) puts("{\\"t\\":\\"out\\",\\"data\\":\\"b2sK\\"}");',
      '    puts("{\\"t\\":\\"exit\\",\\"code\\":0}"); fflush(stdout);',
      "  }",
      "  sleep(1); return 0;",
      "}",
    ].join("\n"),
  });
  signFixture(helper);
  configureGuestRuntime(host);
  return async () => (await readFile(noted, "utf8").catch(() => "")).split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { t: string; step: number; argv?: string[] });
}

macTest("installs with scripts off and then offline, and shows what both printed", async () => {
  const noted = await notingHelper(false);
  const guest = await openGuest("run", "default");
  try {
    const printed: string[] = [];
    expect(await guest.install({ output: (chunk) => printed.push(String(chunk)) })).toBe(0);
    expect(printed).toEqual(["ok\n", "ok\n"]);
    const asked = await noted();
    expect(asked.map(({ t, step }) => [t, step])).toEqual([["exec", 1], ["exec", 2]]);
    expect(asked.map(({ argv }) => [argv!.slice(0, 2), argv!.at(-1)]))
      .toEqual([[["npm", "ci"], "--ignore-scripts"], [["npm", "ci"], "--offline"]]);
  } finally {
    await guest.close();
  }
}, 20_000);

macTest("stops an install through its step, and starts no script after that", async () => {
  const noted = await notingHelper(true);
  const guest = await openGuest("run", "default");
  try {
    let stop = () => {};
    const cancel = new Promise<void>((resolve) => { stop = resolve; });
    const installed = guest.install({ cancel });
    // Bounded by the test's own limit.
    while (!(await noted()).length) await new Promise((resolve) => setTimeout(resolve, 10));
    stop();
    // The first phase still answers with success: what matters is that no second one follows.
    expect(await installed).not.toBe(0);
    expect((await noted()).map(({ t, step }) => [t, step])).toEqual([["exec", 1], ["stop", 1]]);
  } finally {
    await guest.close();
  }
}, 20_000);

macTest("keeps a provider VM free of project files and commands, in either order", async () => {
  await replyingHelper('{"t":"exit","code":0}');
  const source = await folder();
  const result = await folder();
  const reserved = await openGuest("provider-run", "default");
  try {
    await configureProviderGuest(reserved, "share", "claude");
    await expect(reserved.stage(source)).rejects.toThrow(/provider/i);
    await expect(reserved.exec(["true"])).rejects.toThrow(/provider/i);
    await expect(reserved.install()).rejects.toThrow(/provider/i);
    await expect(reserved.collect(result)).rejects.toThrow(/provider/i);
    await expect(configureGuest(reserved, "share")).rejects.toThrow(/provider/i);
  } finally {
    await reserved.close();
  }
  const uses: ((guest: Awaited<ReturnType<typeof openGuest>>) => Promise<unknown>)[] = [
    (guest) => guest.exec(["true"]),
    (guest) => guest.stage(source).catch(() => {}),
    (guest) => guest.install().catch(() => {}),
    (guest) => guest.collect(result).catch(() => {}),
    (guest) => configureGuest(guest, "share"),
  ];
  for (const use of uses) {
    await replyingHelper('{"t":"exit","code":0}');
    const project = await openGuest("project-run", "default");
    try {
      // Claimed as soon as it is asked for, before the guest has answered.
      const used = use(project);
      await expect(configureProviderGuest(project, "share", "claude")).rejects.toThrow(/unused/i);
      if (use !== uses[0]) await project.close();
      await used.catch(() => {});
    } finally {
      await project.close();
    }
  }
}, 60_000);

it("refuses to test a packaged overlay that differs from the sources", async () => {
  const packaged = await folder();
  await writeFile(join(packaged, "boot.cpio"), "an earlier build");
  const script = fileURLToPath(new URL("../../../desktop/scripts/boot-archive.mjs", import.meta.url));
  expect(() => execFileSync(process.execPath, [script, packaged, packaged], { stdio: "pipe" })).toThrow(/stale/i);
});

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

// Accepts every stage, and answers a collection with one file.
async function transferringHelper() {
  const host = await imageFixture();
  const helper = join(host.resources, "TeamGuest");
  const reply = (...lines: object[]) => JSON.stringify(lines.map((line) => JSON.stringify(line)).join("\n"));
  execFileSync("/usr/bin/cc", ["-x", "c", "-", "-o", helper], {
    input: [
      "#include <stdio.h>",
      "#include <string.h>",
      "static char line[131072];",
      "int main(int count, char **args) {",
      '  if (count == 2) { puts("arm64"); return 0; }',
      '  puts("READY"); fflush(stdout);',
      "  while (fgets(line, sizeof line, stdin)) {",
      '    if (strstr(line, "stage-end")) puts(' + reply({ t: "staged" }) + ");",
      '    if (strstr(line, "collect")) puts(' + reply({ t: "file", path: "written", mode: 0o644 }, { t: "collected" }) + ");",
      "    fflush(stdout);",
      "  }",
      "  return 0;",
      "}",
    ].join("\n"),
  });
  signFixture(helper);
  configureGuestRuntime(host);
}

/** An empty folder is staged first, so the guest still accepts a second one. */
async function keepsResultsOutOfEverySource(guest: Guest) {
  const first = await folder();
  const second = await sourceTree();
  await guest.stage(first);
  await guest.stage(second);
  await expect(guest.collect(join(second, "empty"))).rejects.toThrow(/source/i);
  await expect(guest.collect(first)).rejects.toThrow(/source/i);
  expect(await readdir(join(second, "empty"))).toEqual([]);
  expect(await readdir(first)).toEqual([]);
}

macTest("keeps results out of every folder it was given, not only the first", async () => {
  await transferringHelper();
  const guest = await openGuest("run", "default");
  try {
    await keepsResultsOutOfEverySource(guest);
    const result = await folder();
    await guest.collect(result);
    expect(await readdir(result)).toEqual(["written"]);
  } finally {
    await guest.close();
  }
}, 20_000);

async function sourceTree() {
  const root = await folder();
  await mkdir(join(root, "bin"), { mode: 0o755 });
  await mkdir(join(root, "empty"), { mode: 0o700 });
  await writeFile(join(root, "bin/run.sh"), "#!/bin/sh\n");
  await chmod(join(root, "bin/run.sh"), 0o755);
  await writeFile(join(root, "data.bin"), Buffer.alloc(200_000, 7), { mode: 0o640 });
  await chmod(join(root, "data.bin"), 0o640);
  return root;
}

async function transfer(source: string, result: string) {
  const writer = await resultWriter(result, source);
  for await (const frame of await sourceFrames(source)) await writer.add(frame);
  await writer.finish();
}

it("carries files, folders and modes through a transfer", async () => {
  const source = await sourceTree();
  const result = await folder();
  await transfer(source, result);
  expect((await readdir(result, { recursive: true })).sort()).toEqual(["bin", "bin/run.sh", "data.bin", "empty"]);
  expect((await lstat(join(result, "bin/run.sh"))).mode & 0o7777).toBe(0o755);
  expect((await lstat(join(result, "data.bin"))).mode & 0o7777).toBe(0o640);
  expect((await lstat(join(result, "empty"))).mode & 0o7777).toBe(0o700);
  expect(await readFile(join(result, "data.bin"))).toEqual(Buffer.alloc(200_000, 7));
});

describe.skipIf(process.platform === "win32")("unsupported input", () => {
  it.each([
    ["symbolic link", (root: string) => symlink("/etc/hosts", join(root, "bin/link"))],
    ["link that climbs out of the tree", (root: string) => symlink("../../outside", join(root, "bin/link"))],
    ["link that climbs after going down", (root: string) => symlink("run.sh/../../..", join(root, "bin/link"))],
    ["hard link", (root: string) => link(join(root, "data.bin"), join(root, "bin/again"))],
    ["FIFO", async (root: string) => void execFileSync("mkfifo", [join(root, "bin/pipe")])],
    ["special mode", (root: string) => chmod(join(root, "bin/run.sh"), 0o4755)],
    ["node_modules", (root: string) => mkdir(join(root, "bin/node_modules"))],
  ])("rejects a %s before anything is staged", async (_name, add) => {
    const root = await sourceTree();
    await add(root);
    await expect(sourceFrames(root)).rejects.toThrow(/unsupported/i);
  });

  it("rejects a linked root", async () => {
    const root = await sourceTree();
    const alias = join(await folder(), "alias");
    await symlink(root, alias);
    await expect(sourceFrames(alias)).rejects.toThrow(/unsupported/i);
  });
});

it("collects only into an empty private directory apart from the source", async () => {
  const source = await sourceTree();
  const used = await folder();
  await writeFile(join(used, "keep"), "mine");
  await expect(resultWriter(used, source)).rejects.toThrow(/empty private/i);
  const shared = await folder();
  await chmod(shared, 0o755);
  await expect(resultWriter(shared, source)).rejects.toThrow(/empty private/i);
  const alias = join(await folder(), "alias");
  await symlink(await folder(), alias);
  await expect(resultWriter(alias, source)).rejects.toThrow(/empty private/i);
  await expect(resultWriter(source, source)).rejects.toThrow(/empty private|source/i);
  await expect(resultWriter(join(source, "empty"), source)).rejects.toThrow(/source/i);
  expect(await readFile(join(used, "keep"), "utf8")).toBe("mine");
});

const dir = (path: string, mode = 0o755): FileFrame => ({ t: "dir", path, mode });
const file = (path: string, mode = 0o644): FileFrame => ({ t: "file", path, mode });

it.each<[string, unknown[]]>([
  ["a parent path", [file("../outside")]],
  ["a nested parent path", [dir("a"), file("a/../../outside")]],
  ["an absolute path", [file("/Users/dev/outside")]],
  ["an empty segment", [dir("a"), file("a//b")]],
  ["a NUL", [file("a\0b")]],
  ["a folder that was never sent", [file("missing/file")]],
  ["the same name twice", [file("a"), file("a")]],
  ["a special mode", [file("a", 0o4755)]],
  ["a link", [{ t: "link", path: "a", target: "/Users/dev" }]],
  ["a link that climbs out", [{ t: "link", path: "a", target: "../outside" }]],
  ["a link that climbs through another", [
    dir("d"), { t: "link", path: "d/up", target: ".." }, { t: "link", path: "a", target: "d/up/.." },
  ]],
  ["a link with a parent path", [{ t: "link", path: "../a", target: "b" }]],
  ["a link in a folder that was never sent", [{ t: "link", path: "missing/a", target: "b" }]],
  ["a file over a link", [{ t: "link", path: "a", target: "b" }, file("a")]],
  ["a link over a file", [file("a"), { t: "link", path: "A", target: "b" }]],
  ["an unsupported entry with a parent path", [{ t: "unsupported", path: "../a" }]],
  ["an unsupported entry in a folder that was never sent", [{ t: "unsupported", path: "missing/a" }]],
  ["a file over an unsupported entry", [{ t: "unsupported", path: "a" }, file("a")]],
  ["an unsupported entry over a file", [file("a"), { t: "unsupported", path: "a" }]],
  ["content without a file", [dir("other"), { t: "chunk", data: "eA==" }]],
])("rejects %s from the guest and leaves the result empty", async (_name, frames) => {
  const parent = await folder();
  const result = join(parent, "result");
  await mkdir(result, { mode: 0o700 });
  const writer = await resultWriter(result);
  await writer.add(dir("kept", 0o500));
  await writer.add(file("kept/file", 0o400));
  await expect((async () => {
    for (const frame of frames) await writer.add(frame as FileFrame);
  })()).rejects.toThrow(/unsupported|invalid/i);
  await writer.abort();
  expect(await readdir(result)).toEqual([]);
  expect(await readdir(parent)).toEqual(["result"]);
});

it("notes an entry the host will not take by name alone, and makes nothing for it", async () => {
  const result = await folder();
  const writer = await resultWriter(result);
  await writer.add(file("kept"));
  // Whatever else comes with it is not kept.
  await writer.add({ t: "unsupported", path: "odd", target: "/Users/dev/private" } as unknown as FileFrame);
  await writer.finish();
  expect(writer.links).toEqual([{ path: "odd", unsupported: true }]);
  expect(await readdir(result)).toEqual(["kept"]);
});

macTest("rejects names that would merge on a case-insensitive Mac volume", async () => {
  const result = await folder();
  const writer = await resultWriter(result);
  await writer.add(file("Readme"));
  await expect(writer.add(file("README"))).rejects.toThrow(/unsupported/i);
  await writer.abort();
  expect(await readdir(result)).toEqual([]);
});

// Never an earlier build's overlay: it is assembled from the sources here, or a
// packaged one is first matched against them.
async function testResources() {
  const script = fileURLToPath(new URL("../../../desktop/scripts/boot-archive.mjs", import.meta.url));
  return execFileSync(process.execPath, [script, await folder(), process.env.GOMSOON_TEST_GUEST_RESOURCES ?? ""],
    { encoding: "utf8" }).trim();
}

// Opt in on a Mac with virtualization. Only this suite may fetch the pinned image.
// Answers each request line that contains a marker with the given messages.
async function scriptedHelper(rules: [string, object[]][], cli = false) {
  const host = await imageFixture();
  if (cli) {
    const path = join(host.resources, "image-manifest.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    manifest.arm64.cli = { codex: { sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" } };
    await writeFile(path, JSON.stringify(manifest));
    await appendFile(join(host.resources, "build-image.sh"), '\n[ "$3" != codex ] || printf hello > "$2/cli"\n');
  }
  const helper = join(host.resources, "TeamGuest");
  const cases = rules.map(([marker, replies]) => "    if (strstr(line, " + JSON.stringify(marker) + ")) puts(" +
    JSON.stringify(replies.map((reply) => JSON.stringify(reply)).join("\n")) + ");");
  execFileSync("/usr/bin/cc", ["-x", "c", "-", "-o", helper], {
    input: [
      "#include <stdio.h>",
      "#include <string.h>",
      "static char line[131072];",
      "int main(int count, char **args) {",
      '  if (count == 2) { puts("arm64"); return 0; }',
      '  puts("READY"); fflush(stdout);',
      "  while (fgets(line, sizeof line, stdin)) {",
      ...cases,
      "    fflush(stdout);",
      "  }",
      "  return 0;",
      "}",
    ].join("\n"),
  });
  signFixture(helper);
  configureGuestRuntime(host);
}

macTest("gives a command its input and returns what it prints", async () => {
  await scriptedHelper([['"input":"aGk=","capture":true', [
    { t: "out", data: Buffer.from("hel").toString("base64") },
    { t: "out", data: Buffer.from("lo").toString("base64") },
    { t: "exit", code: 3 },
  ]]]);
  const guest = await openGuest("run", "default");
  try {
    const chunks: Buffer[] = [];
    expect(await guest.exec(["cat"], { input: Buffer.from("hi"), output: (chunk) => chunks.push(chunk) })).toBe(3);
    expect(Buffer.concat(chunks).toString()).toBe("hello");
  } finally {
    await guest.close();
  }
}, 20_000);

macTest("stops a guest that prints for a command nothing is listening to", async () => {
  await scriptedHelper([['"exec"', [{ t: "out", data: "aGk=" }, { t: "exit", code: 0 }]]]);
  const guest = await openGuest("run", "default");
  try {
    await expect(guest.exec(["true"])).rejects.toThrow(/invalid guest response/i);
  } finally {
    await guest.close();
  }
}, 20_000);

macTest("stops only the step that is running, over a port of its own", async () => {
  const host = await imageFixture();
  const helper = join(host.resources, "TeamGuest");
  execFileSync("/usr/bin/cc", ["-x", "c", "-", "-o", helper], {
    input: [
      "#include <poll.h>",
      "#include <stdio.h>",
      "#include <string.h>",
      "static char line[4096], asked[256];",
      "static void reply(int code) { printf(\"{\\\"t\\\":\\\"exit\\\",\\\"code\\\":%d}\\n\", code); fflush(stdout); }",
      "int main(int count, char **args) {",
      '  if (count == 2) { puts("arm64"); return 0; }',
      '  puts("READY"); fflush(stdout);',
      "  FILE *stops = fdopen(4, \"r\");",
      "  while (fgets(line, sizeof line, stdin)) {",
      '    if (strstr(line, "done-at-once")) reply(0);',
      // Fails if anything was written for the step that had already ended.
      '    if (strstr(line, "next-step")) { struct pollfd port = { 4, POLLIN, 0 }; reply(poll(&port, 1, 200) ? 1 : 0); }',
      '    if (strstr(line, "until-stopped")) reply(stops && fgets(asked, sizeof asked, stops) &&',
      '      strstr(asked, "{\\"t\\":\\"stop\\",\\"step\\":3}") ? 130 : 1);',
      "  }",
      "  return 0;",
      "}",
    ].join("\n"),
  });
  signFixture(helper);
  configureGuestRuntime(host);
  const guest = await openGuest("run", "default");
  try {
    let late!: () => void;
    const cancel = new Promise<void>((resolve) => { late = resolve; });
    expect(await guest.exec(["done-at-once"], { cancel })).toBe(0);
    late();
    await cancel;
    expect(await guest.exec(["next-step"])).toBe(0);
    expect(await guest.exec(["until-stopped"], { cancel: Promise.resolve() })).toBe(130);
  } finally {
    await guest.close();
  }
}, 20_000);

macTest("relays the provider CLI only on a guest reserved for it", async () => {
  const rules: [string, object[]][] = [
    ['"t":"cli","token":"', [{ t: "cli-started" }]],
    ['"t":"cli-in","data":"ping\\n"', [{ t: "cli-out", data: "pong\n" }, { t: "cli-exit" }]],
  ];
  await scriptedHelper(rules, true);
  const events = { data: () => {}, end: () => {} };
  for (const reserve of [
    async (_guest: Guest) => {},
    (guest: Guest) => configureGuest(guest, "share"),
    (guest: Guest) => configureProviderGuest(guest, "share", "claude"),
  ]) {
    const other = await openGuest("run", "codex");
    try {
      await reserve(other);
      await expect(startCli(other, events)).rejects.toThrow(/provider|role/i);
    } finally {
      await other.close();
    }
  }
  const guest = await openGuest("run", "codex");
  try {
    await configureProviderGuest(guest, "share", "codex");
    let received = "";
    let ended!: () => void;
    const end = new Promise<void>((resolve) => { ended = resolve; });
    const cli = await startCli(guest, { data: (text) => { received += text; }, end: () => ended() });
    await expect(startCli(guest, events)).rejects.toThrow(/already/i);
    await cli.write("ping\n");
    await end;
    expect(received).toBe("pong\n");
  } finally {
    await guest.close();
  }
}, 60_000);

macTest("tells the provider CLI its guest is gone when the guest closes", async () => {
  await scriptedHelper([['"t":"cli"', [{ t: "cli-started" }]]], true);
  const guest = await openGuest("run", "codex");
  await configureProviderGuest(guest, "share", "codex");
  let ended = false;
  const cli = await startCli(guest, { data: () => {}, end: () => { ended = true; } });
  await guest.close();
  expect(ended).toBe(true);
  await expect(cli.write("late\n")).rejects.toThrow(/closed/i);
}, 20_000);

macTest("adds the pinned provider CLI only to that provider's boot files and refuses a changed one", async () => {
  const host = await imageFixture();
  await expect(prepareImage(host, "arm64", "codex")).rejects.toThrow(/CLI unavailable/i);
  const manifestPath = join(host.resources, "image-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.arm64.cli = { codex: { sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" } };
  await writeFile(manifestPath, JSON.stringify(manifest));
  await appendFile(join(host.resources, "build-image.sh"), '\n[ "$3" != codex ] || printf hello > "$2/cli"\n');
  const plain = await prepareImage(host, "arm64");
  expect((await readFile(join(plain.boot, "initramfs"), "utf8")).includes("toolchain/cli")).toBe(false);
  await plain.cleanup();
  const prepared = await prepareImage(host, "arm64", "codex");
  const ramdisk = await readFile(join(prepared.boot, "initramfs"));
  await prepared.cleanup();
  const listed = execFileSync("/usr/bin/env", ["cpio", "-it"], {
    input: ramdisk.subarray("hello\0\0\0".length, -"init".length), encoding: "utf8", stdio: "pipe",
  });
  expect(listed.trim().split("\n")).toEqual(["toolchain", "toolchain/cli", "toolchain/cli/codex.tar.gz"]);
  const cached = (await readdir(host.cache)).find((name) => name.startsWith("cli-codex-"))!;
  await writeFile(join(host.cache, cached, "cli"), "changed");
  await expect(prepareImage(host, "arm64", "codex")).rejects.toThrow(/integrity/i);
});

macTest("can close again after a helper that was slow to stop has exited", async () => {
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
  // The fixture leaves on its own two seconds after it started.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  await expect(guest.close()).resolves.toBeUndefined();
}, 20_000);

// This check requires an already cached image. No download recipe is available in its resource folder.
it.runIf(process.env.GOMSOON_TEST_CACHED_GUEST)("reports only staged files accessed by a command in a real guest", async () => {
  const original = await testResources();
  const resources = await folder();
  for (const file of ["TeamGuest", "boot.cpio", "image-manifest.json"]) {
    await copyFile(join(original, file), join(resources, file));
  }
  const cache = process.env.GOMSOON_TEST_CACHED_GUEST!;
  configureGuestRuntime({ resources, cache, packaged: false });
  const source = await folder();
  await mkdir(join(source, "src"));
  await writeFile(join(source, "src/app.txt"), "test");
  await writeFile(join(source, "unrelated"), "not read");
  const guest = await openGuest("reads", "default");
  try {
    await guest.stage(source);
    const reads: string[] = [];
    const io = { readFiles: (paths: string[]) => reads.push(...paths) };
    expect(await guest.exec(["sh", "-c", "test -f unrelated && printf plain > new && cat new"], io)).toBe(0);
    expect(reads).toEqual([]);
    expect(await guest.exec(["sh", "-c", "cat src/app.txt >/dev/null"], io)).toBe(0);
    expect(reads).toEqual(["src/app.txt"]);
    expect(await guest.exec(["sh", "-c", "mv src renamed && ln -s /tmp src && test ! -r /dev/hvc0"], io)).toBe(0);
    expect(reads).toEqual(["src/app.txt"]);
  } finally {
    await guest.close();
  }
}, 30_000);

describe.runIf(process.env.GOMSOON_TEST_GUEST === "1")("real Linux guest", () => {
  // Speaks the guest's protocol itself, to fix which port the guest hears first.
  it("starts nothing for a step whose stop arrived before it", async () => {
    const resources = await testResources();
    const helper = join(resources, "TeamGuest");
    const arch = execFileSync(helper, ["--check"], { encoding: "utf8" }).trim() as "arm64" | "x64";
    const { boot, cleanup } = await prepareImage({ resources, cache: await folder(), packaged: false }, arch);
    const child = spawn(helper, [join(boot, "kernel"), join(boot, "initramfs")], {
      stdio: ["pipe", "pipe", "ignore", "pipe", "pipe"],
    });
    const gone = once(child, "close");
    const [control, lifetime, stops] = [child.stdin!, child.stdio[3]!, child.stdio[4] as NodeJS.WritableStream];
    const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
    const next = async () => (await lines.next()).value as string;
    const write = (to: NodeJS.WritableStream, message: object) => to.write(JSON.stringify(message) + "\n");
    const exec = (step: number, script: string, capture = false) =>
      write(control, { t: "exec", step, argv: ["sh", "-c", script], token: "none", capture });
    try {
      expect(await next()).toBe("READY");
      for (let step = 1; step <= 20; step++) {
        write(stops, { t: "stop", step });
        await new Promise((resolve) => setTimeout(resolve, 200));
        exec(step, "echo ran > marker-" + step);
        expect(JSON.parse(await next())).toEqual({ t: "exit", code: 130 });
      }
      exec(21, "ls; echo end", true);
      let printed = "";
      for (let message; (message = JSON.parse(await next())).t === "out";) {
        printed += Buffer.from(message.data, "base64").toString();
      }
      expect(printed).toBe("end\n");
    } finally {
      // The dedicated lifetime pipe is how this VM is powered off.
      lifetime.destroy();
      await gone;
      await cleanup();
    }
  }, 300_000);

  it("checks both Mac slices and refuses a valid signature without the entitlement", async () => {
    const resources = await testResources();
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

  it("keeps results out of every folder a real guest accepted", async () => {
    configureGuestRuntime({ resources: await testResources(), cache: await folder(), packaged: false });
    const guest = await openGuest("run", "default");
    try {
      await keepsResultsOutOfEverySource(guest);
      const result = await folder();
      await guest.collect(result);
      expect(await readFile(join(result, "bin/run.sh"), "utf8")).toBe("#!/bin/sh\n");
    } finally {
      await guest.close();
    }
  }, 120_000);

  it("boots a clean VM twice and keeps Linux commands off the host", async () => {
    const resources = await testResources();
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
