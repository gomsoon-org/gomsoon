import { dump, load } from "js-yaml";
import { describe, expect, it } from "vitest";
import { mergeMacManifests } from "./merge-mac-manifest.mjs";

function manifest(arch, { version = "0.2.0", releaseDate = "2026-01-01T00:00:00.000Z" } = {}) {
  const zip = { url: `Gomsoon-${version}-${arch}.zip`, sha512: `${arch}-zip`, size: 2 };
  const dmg = { url: `Gomsoon-${version}-${arch}.dmg`, sha512: `${arch}-dmg`, size: 3 };
  return dump({ version, files: [zip, dmg], path: zip.url, sha512: zip.sha512, releaseDate });
}

describe("mergeMacManifests", () => {
  it("lists the downloads of both architectures", () => {
    const merged = load(mergeMacManifests([manifest("arm64"), manifest("x64")]));

    expect(merged.version).toBe("0.2.0");
    expect(merged.files.map((file) => file.url)).toEqual([
      "Gomsoon-0.2.0-arm64.zip",
      "Gomsoon-0.2.0-arm64.dmg",
      "Gomsoon-0.2.0-x64.zip",
      "Gomsoon-0.2.0-x64.dmg",
    ]);
    expect(merged.path).toBe("Gomsoon-0.2.0-arm64.zip");
    expect(merged.sha512).toBe("arm64-zip");
  });

  it("keeps the latest release date", () => {
    const merged = load(
      mergeMacManifests([
        manifest("arm64", { releaseDate: "2026-01-02T00:00:00.000Z" }),
        manifest("x64", { releaseDate: "2026-01-01T00:00:00.000Z" }),
      ]),
    );

    expect(merged.releaseDate).toBe("2026-01-02T00:00:00.000Z");
  });

  it("refuses manifests of different versions", () => {
    expect(() => mergeMacManifests([manifest("arm64"), manifest("x64", { version: "0.2.1" })])).toThrow(/version/);
  });

  it("refuses the same file twice", () => {
    expect(() => mergeMacManifests([manifest("arm64"), manifest("arm64")])).toThrow(/twice/);
  });

  it("refuses a manifest without a zip, which is what the updater installs", () => {
    const dmgOnly = dump({ version: "0.2.0", files: [{ url: "Gomsoon-0.2.0-x64.dmg", sha512: "a", size: 1 }] });

    expect(() => mergeMacManifests([manifest("arm64"), dmgOnly])).toThrow(/zip/);
  });

  it("refuses a file without a checksum", () => {
    const unchecked = dump({ version: "0.2.0", files: [{ url: "Gomsoon-0.2.0-x64.zip", size: 1 }] });

    expect(() => mergeMacManifests([manifest("arm64"), unchecked])).toThrow(/sha512/);
  });
});
