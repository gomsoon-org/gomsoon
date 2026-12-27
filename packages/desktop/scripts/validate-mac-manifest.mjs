import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { load } from "js-yaml";

export function validateMacManifest(source, version) {
  const manifest = load(source);
  if (!version || manifest.version !== version) throw new Error("Unexpected release version");
  const base = `Gomsoon-${version}-arm64`;
  const zip = `${base}.zip`;
  const seen = new Set();
  for (const file of manifest.files) {
    if (file.url !== zip && file.url !== `${base}.dmg`) throw new Error(`Unexpected file for arm64: ${file.url}`);
    if (!file.sha512) throw new Error(`${file.url} has no sha512`);
    if (seen.has(file.url)) throw new Error(`${file.url} is listed twice`);
    seen.add(file.url);
  }
  if (!seen.has(zip)) throw new Error("The updater requires a zip");
  if (manifest.path !== zip) throw new Error("Unexpected updater path");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  validateMacManifest(readFileSync(process.argv[2], "utf8"), process.argv[3]);
}
