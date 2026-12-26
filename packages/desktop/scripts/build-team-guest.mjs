import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") process.exit(0);

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const output = join(root, "dist", "native", "team");
const source = join(root, "native", "team");
mkdirSync(output, { recursive: true });

// A deterministic newc archive can be appended to either upstream initramfs.
// Use root ownership and fixed metadata, independent of the build machine.
function entry(name, body, mode) {
  const filename = Buffer.from(name + "\0");
  const fields = [1, mode, 0, 0, 1, 0, body.length, 0, 0, 0, 0, filename.length, 0];
  const header = Buffer.from("070701" + fields.map((value) => value.toString(16).padStart(8, "0")).join(""));
  const padding = (size) => Buffer.alloc((4 - size % 4) % 4);
  return Buffer.concat([header, filename, padding(header.length + filename.length), body, padding(body.length)]);
}

writeFileSync(join(output, "boot.cpio"), Buffer.concat([
  entry("team-init", readFileSync(join(source, "init.sh")), 0o100755),
  entry("guest-init.sh", readFileSync(join(source, "guest-init.sh")), 0o100644),
  entry("guest-agent.cjs", readFileSync(join(source, "guest-agent.cjs")), 0o100644),
  entry("TRAILER!!!", Buffer.alloc(0), 0),
]));
for (const file of ["image-manifest.json", "build-image.sh"]) {
  copyFileSync(join(source, file), join(output, file));
}

const staging = mkdtempSync(join(output, ".build-"));
const executable = join(output, "TeamGuest");
const run = (command, args) => execFileSync(command, args, { stdio: "inherit" });
try {
  const slices = ["arm64", "x86_64"].map((arch) => {
    const slice = join(staging, arch);
    run("/usr/bin/xcrun", ["swiftc", "-target", arch + "-apple-macos13.0", "-parse-as-library",
      "-O", join(root, "native", "TeamGuest.swift"), "-o", slice]);
    return slice;
  });
  run("/usr/bin/lipo", ["-create", ...slices, "-output", executable]);
  // The packaging hook replaces this development signature with the app identity.
  run("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", "com.gomsoon.TeamGuest",
    "--options", "runtime", "--entitlements", join(root, "build", "entitlements.team.plist"), executable]);
  run("/usr/bin/codesign", ["--verify", "--strict", "--all-architectures", executable]);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
