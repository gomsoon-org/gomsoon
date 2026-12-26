import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { expect, it, onTestFinished } from "vitest";

const desktop = fileURLToPath(new URL("../", import.meta.url));

async function appFixture() {
  const config = load(await readFile(join(desktop, "electron-builder.yml"), "utf8"));
  expect(config.mac.sign).toBeTypeOf("string");
  const { sign } = await import(join(desktop, config.mac.sign));
  const root = await mkdtemp(join(tmpdir(), "guest-sign-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "Test.app");
  const contents = join(app, "Contents");
  const helper = join(contents, "Resources/team/TeamGuest");
  await mkdir(join(contents, "Resources/team"), { recursive: true });
  await mkdir(join(contents, "MacOS"));
  // Both copies are disposable Mach-O fixtures. No prebuilt desktop app is needed.
  await copyFile("/usr/bin/true", join(contents, "MacOS/Test"));
  await copyFile("/usr/bin/true", helper);
  await writeFile(join(contents, "Info.plist"), [
    '<plist version="1.0"><dict>',
    "<key>CFBundleIdentifier</key><string>com.gomsoon.test</string>",
    "<key>CFBundleExecutable</key><string>Test</string>",
    "<key>CFBundlePackageType</key><string>APPL</string></dict></plist>",
  ].join(""));
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", helper], { stdio: "pipe" });
  const options = {
    app, identity: "-", identityValidation: false, platform: "darwin",
    preAutoEntitlements: false, preEmbedProvisioningProfile: false,
    optionsForFile: () => ({
      entitlements: join(desktop, config.mac.entitlementsInherit),
      hardenedRuntime: true, timestamp: "none",
    }),
  };
  return { app, helper, sign, options };
}

const macTest = it.runIf(process.platform === "darwin");

macTest("uses the packaging hook to re-sign only the VM helper with virtualization", async () => {
  const { app, helper, sign, options } = await appFixture();
  await sign(options);
  const verify = (path, requirement) =>
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", "-R=" + requirement, path], { stdio: "pipe" });
  verify(helper, 'identifier "com.gomsoon.TeamGuest" and entitlement["com.apple.security.virtualization"] exists');
  verify(app, 'entitlement["com.apple.security.cs.allow-jit"] exists and ! (entitlement["com.apple.security.virtualization"] exists)');
}, 60_000);

macTest("fails packaging if the signer skipped a helper with an existing development signature", async () => {
  const { helper, sign, options } = await appFixture();
  execFileSync("/usr/bin/codesign", [
    "--force", "--sign", "-", "--identifier", "com.gomsoon.TeamGuest",
    "--entitlements", join(desktop, "build/entitlements.team.plist"), helper,
  ], { stdio: "pipe" });
  await expect(sign({ ...options, ignore: (file) => file.endsWith("/TeamGuest") })).rejects.toThrow(/TeamGuest/);
}, 60_000);

macTest("fails packaging when the helper is absent", async () => {
  const { helper, sign, options } = await appFixture();
  await rm(helper);
  await expect(sign(options)).rejects.toThrow(/TeamGuest/);
}, 60_000);
