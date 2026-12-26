import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// Shared guests never clean up by signalling processes, in the guest, on the
// host or in tests. A step's processes end with the namespace that holds them,
// and anything else ends by powering off the VM that this run owns.
// This reads sources only. It runs none of them.
const signalling = /\b(kill|killall5?|pkill|skill|fuser)\b|\.kill\s*\(|cgroup\.kill|killSignal|\bSIG[A-Z]{2,}\b|AbortSignal|AbortController|\btimeout\s*:\s*[0-9]/;

it("contains no way of signalling processes", async () => {
  const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
  const files = [at("../../../desktop/native/TeamGuest.swift")];
  for (const folder of [at("../../../desktop/native/team/"), at("./")]) {
    for (const name of await readdir(folder)) {
      if (name !== basename(at(import.meta.url))) files.push(join(folder, name));
    }
  }
  const found: string[] = [];
  for (const file of files) {
    (await readFile(file, "utf8")).split("\n").forEach((line, index) => {
      if (signalling.test(line)) found.push(basename(file) + ":" + (index + 1) + " " + line.trim());
    });
  }
  expect(files.length).toBeGreaterThan(10);
  expect(found).toEqual([]);
});
