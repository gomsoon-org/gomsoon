/** The guest's own files, as the archive appended to the pinned boot files. */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = join(root, "native", "team");

// A deterministic newc archive can be appended to either upstream initramfs.
// Use root ownership and fixed metadata, independent of the build machine.
function entry(name, body, mode) {
  const filename = Buffer.from(name + "\0");
  const fields = [1, mode, 0, 0, 1, 0, body.length, 0, 0, 0, 0, filename.length, 0];
  const header = Buffer.from("070701" + fields.map((value) => value.toString(16).padStart(8, "0")).join(""));
  const padding = (size) => Buffer.alloc((4 - size % 4) % 4);
  return Buffer.concat([header, filename, padding(header.length + filename.length), body, padding(body.length)]);
}

export function bootArchive() {
  const file = (name, as, mode) => entry(as, readFileSync(join(source, name)), mode);
  return Buffer.concat([
    file("init.sh", "team-init", 0o100755),
    file("guest-init.sh", "guest-init.sh", 0o100644),
    file("guest-agent.cjs", "guest-agent.cjs", 0o100644),
    file("guest-step.cjs", "guest-step.cjs", 0o100644),
    entry("TRAILER!!!", Buffer.alloc(0), 0),
  ]);
}

// Run directly, this gives a test its guest resources without trusting an
// earlier build: `node boot-archive.mjs <new folder> [packaged resources]`.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [into, packaged] = process.argv.slice(2);
  const archive = bootArchive();
  if (packaged) {
    if (!readFileSync(join(packaged, "boot.cpio")).equals(archive)) {
      throw new Error("The packaged guest overlay is stale");
    }
    console.log(packaged);
  } else {
    mkdirSync(into, { recursive: true });
    copyFileSync(join(root, "dist", "native", "team", "TeamGuest"), join(into, "TeamGuest"));
    for (const name of ["image-manifest.json", "build-image.sh"]) copyFileSync(join(source, name), join(into, name));
    writeFileSync(join(into, "boot.cpio"), archive);
    console.log(into);
  }
}
