import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { expect, it } from "vitest";

const desktop = fileURLToPath(new URL("../", import.meta.url));

it.runIf(process.platform === "darwin")("uses the packaging hook to re-sign only the VM helper with virtualization", async () => {
  const config = load(await readFile(join(desktop, "electron-builder.yml"), "utf8"));
  expect(config.mac.sign).toBeTypeOf("string");
  const { sign } = await import(join(desktop, config.mac.sign));
  const root = await mkdtemp(join(tmpdir(), "guest-sign-"));
  try {
    const app = join(root, "Test.app");
    const contents = join(app, "Contents");
    const helper = join(contents, "Resources/team/TeamGuest");
    const source = join(desktop, "dist/native/team/TeamGuest");
    await mkdir(join(contents, "Resources/team"), { recursive: true });
    await mkdir(join(contents, "MacOS"));
    await copyFile(source, join(contents, "MacOS/Test"));
    await copyFile(source, helper);
    await writeFile(join(contents, "Info.plist"), [
      '<plist version="1.0"><dict>',
      "<key>CFBundleIdentifier</key><string>com.gomsoon.test</string>",
      "<key>CFBundleExecutable</key><string>Test</string>",
      "<key>CFBundlePackageType</key><string>APPL</string></dict></plist>",
    ].join(""));
    // Remove the development entitlement. The packaging step must restore it.
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", helper], { stdio: "pipe" });
    await sign({
      app, identity: "-", identityValidation: false, platform: "darwin",
      preAutoEntitlements: false, preEmbedProvisioningProfile: false,
      optionsForFile: () => ({
        entitlements: join(desktop, config.mac.entitlementsInherit),
        hardenedRuntime: true, timestamp: "none",
      }),
    });
    const verify = (path, requirement) =>
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", "-R=" + requirement, path], { stdio: "pipe" });
    verify(helper, 'identifier "com.gomsoon.TeamGuest" and entitlement["com.apple.security.virtualization"] exists');
    verify(app, 'entitlement["com.apple.security.cs.allow-jit"] exists and ! (entitlement["com.apple.security.virtualization"] exists)');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
