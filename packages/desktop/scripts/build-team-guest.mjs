import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootArchive } from "./boot-archive.mjs";

if (process.platform !== "darwin") process.exit(0);

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const output = join(root, "dist", "native", "team");
const source = join(root, "native", "team");
mkdirSync(output, { recursive: true });

writeFileSync(join(output, "boot.cpio"), bootArchive());
for (const file of ["image-manifest.json", "build-image.sh"]) {
  copyFileSync(join(source, file), join(output, file));
}

const executable = join(output, "TeamGuest");
const run = (command, args) => execFileSync(command, args, { stdio: "inherit" });
run("/usr/bin/xcrun", ["swiftc", "-target", "arm64-apple-macos13.0", "-parse-as-library",
  "-O", join(root, "native", "TeamGuest.swift"), "-o", executable]);
// The packaging hook replaces this development signature with the app identity.
run("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", "com.gomsoon.TeamGuest",
  "--options", "runtime", "--entitlements", join(root, "build", "entitlements.team.plist"), executable]);
run("/usr/bin/codesign", ["--verify", "--strict", "--all-architectures", executable]);
