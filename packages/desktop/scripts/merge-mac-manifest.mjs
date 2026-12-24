// Each architecture is built on its own runner and writes its own latest-mac.yml. The app reads a
// single one from the release, so the two have to be joined before they are uploaded.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { dump, load } from "js-yaml";

export function mergeMacManifests(sources) {
  const manifests = sources.map((source) => load(source));
  const [first] = manifests;
  const files = [];
  const seen = new Set();
  for (const manifest of manifests) {
    if (manifest.version !== first.version) {
      throw new Error(`Cannot merge version ${manifest.version} into version ${first.version}`);
    }
    if (!manifest.files?.some((file) => file.url.endsWith(".zip"))) {
      throw new Error("A manifest has no zip, which is what the updater installs");
    }
    for (const file of manifest.files) {
      if (!file.sha512) throw new Error(`${file.url} has no sha512`);
      if (seen.has(file.url)) throw new Error(`${file.url} is listed twice`);
      seen.add(file.url);
      files.push(file);
    }
  }
  const releaseDate = manifests
    .map((manifest) => manifest.releaseDate)
    .filter(Boolean)
    // An unquoted date is parsed into a Date, a quoted one stays text.
    .map((date) => new Date(date).toISOString())
    .sort()
    .at(-1);
  return dump({ ...first, files, ...(releaseDate ? { releaseDate } : {}) }, { lineWidth: -1 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output, ...inputs] = process.argv.slice(2);
  if (!output || inputs.length < 2) {
    console.error("usage: merge-mac-manifest.mjs <output> <manifest> <manifest> [...]");
    process.exit(2);
  }
  writeFileSync(output, mergeMacManifests(inputs.map((input) => readFileSync(input, "utf8"))));
}
