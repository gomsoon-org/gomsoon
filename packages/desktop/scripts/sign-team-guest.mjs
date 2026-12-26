import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Use the same signer and temporary keychain that electron-builder selected.
// Override its inherited entitlements only for the dedicated VM executable.
export async function sign(options) {
  const builder = createRequire(createRequire(import.meta.url).resolve("electron-builder"));
  const { sign: signApp } = builder("app-builder-lib/out/codeSign/macCodeSign.js");
  const helper = resolve(options.app, "Contents/Resources/team/TeamGuest");
  const build = fileURLToPath(new URL("../build/", import.meta.url));
  await signApp({
    ...options,
    optionsForFile(file) {
      const settings = options.optionsForFile(file);
      if (file !== helper) return settings;
      return {
        ...settings,
        entitlements: join(build, "entitlements.team.plist"),
        additionalArguments: [...(settings.additionalArguments ?? []), "--identifier", "com.gomsoon.TeamGuest"],
      };
    },
  });
}
