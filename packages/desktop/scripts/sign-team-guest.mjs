import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

// Use the same signer and temporary keychain that electron-builder selected.
// Override its inherited entitlements only for the dedicated VM executable.
export async function sign(options) {
  if (!options.identity) throw new Error("Missing signing identity for TeamGuest");
  const builder = createRequire(createRequire(import.meta.url).resolve("electron-builder"));
  const { sign: signApp } = builder("app-builder-lib/out/codeSign/macCodeSign.js");
  const helper = join(realpathSync(options.app), "Contents/Resources/team/TeamGuest");
  let matchedHelper = false;
  const build = fileURLToPath(new URL("../build/", import.meta.url));
  await signApp({
    ...options,
    optionsForFile(file) {
      const settings = options.optionsForFile(file);
      if (basename(file) !== "TeamGuest" || realpathSync(file) !== helper) return settings;
      matchedHelper = true;
      return {
        ...settings,
        entitlements: join(build, "entitlements.team.plist"),
        additionalArguments: [...(settings.additionalArguments ?? []), "--identifier", "com.gomsoon.TeamGuest"],
      };
    },
  });
  if (!matchedHelper) throw new Error("TeamGuest was missing or skipped during signing");
  execFileSync("/usr/bin/codesign", [
    "--verify", "--strict", "--all-architectures",
    '-R=identifier "com.gomsoon.TeamGuest" and entitlement["com.apple.security.virtualization"] exists',
    helper,
  ]);
}
