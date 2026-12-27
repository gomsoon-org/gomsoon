import { dump } from "js-yaml";
import { describe, expect, it } from "vitest";
import { validateMacManifest } from "./validate-mac-manifest.mjs";

const version = "0.2.0";
const zip = { url: "Gomsoon-0.2.0-arm64.zip", sha512: "zip" };
const dmg = { url: "Gomsoon-0.2.0-arm64.dmg", sha512: "dmg" };

function check(files, overrides = {}) {
  validateMacManifest(dump({ version, files, path: zip.url, sha512: zip.sha512, ...overrides }), version);
}

describe("validateMacManifest", () => {
  it("accepts the Apple silicon release", () => {
    expect(() => check([zip, dmg])).not.toThrow();
  });

  it("rejects Intel downloads and fallback paths", () => {
    const intel = "Gomsoon-0.2.0-x64.zip";
    expect(() => check([zip, dmg, { ...zip, url: intel }])).toThrow(/arm64/);
    expect(() => check([zip, dmg], { path: intel })).toThrow(/path/);
  });

  it("rejects the wrong release version", () => {
    expect(() => check([zip, dmg], { version: "0.1.0" })).toThrow(/version/);
  });

  it("refuses duplicate files", () => {
    expect(() => check([zip, dmg, zip])).toThrow(/twice/);
  });

  it("requires the updater zip", () => {
    expect(() => check([dmg])).toThrow(/zip/);
  });

  it("requires checksums", () => {
    expect(() => check([zip, { ...dmg, sha512: "" }])).toThrow(/sha512/);
  });
});
