import { describe, expect, it } from "vitest";
import { findUpdate } from "./updates.js";

function release(tag: string, assets: string[], extra: { draft?: boolean; prerelease?: boolean } = {}) {
  return { tag_name: tag, draft: false, prerelease: false, assets: assets.map((name) => ({ name })), ...extra };
}

const macAssets = ["latest-mac.yml"];
const apkAssets = (version: string) => [`Gomsoon-${version}-android.apk`, "SHA256SUMS-android.txt"];

describe("findUpdate", () => {
  it("offers a newer release that has a download for the platform", () => {
    const releases = [release("v0.2.0", [...macAssets, ...apkAssets("0.2.0")])];

    expect(findUpdate(releases, "mac", "0.1.0")).toEqual({ version: "0.2.0", tag: "v0.2.0" });
    expect(findUpdate(releases, "android", "0.1.0")).toEqual({ version: "0.2.0", tag: "v0.2.0" });
  });

  it("offers nothing when the installed version is current or newer", () => {
    const releases = [release("v0.2.0", macAssets)];

    expect(findUpdate(releases, "mac", "0.2.0")).toBeNull();
    expect(findUpdate(releases, "mac", "0.3.0")).toBeNull();
  });

  it("compares versions as numbers and picks the highest, whatever the order", () => {
    const releases = [release("v0.9.0", macAssets), release("v0.10.0", macAssets), release("v0.2.0", macAssets)];

    expect(findUpdate(releases, "mac", "0.1.0")?.version).toBe("0.10.0");
  });

  it("follows the platform's own tags and ignores the other platform's", () => {
    const releases = [
      release("desktop-v0.3.0", macAssets),
      release("android-v0.4.0", [...apkAssets("0.4.0"), ...macAssets]),
    ];

    expect(findUpdate(releases, "mac", "0.1.0")?.tag).toBe("desktop-v0.3.0");
    expect(findUpdate(releases, "android", "0.1.0")?.tag).toBe("android-v0.4.0");
  });

  it("passes over a newer release that has no download for the platform yet", () => {
    const releases = [release("v0.3.0", apkAssets("0.3.0")), release("v0.2.0", macAssets)];

    expect(findUpdate(releases, "mac", "0.1.0")?.version).toBe("0.2.0");
  });

  it("wants the APK and its checksum file, named for that version", () => {
    expect(findUpdate([release("v0.2.0", ["Gomsoon-0.2.0-android.apk"])], "android", "0.1.0")).toBeNull();
    expect(findUpdate([release("v0.2.0", apkAssets("0.1.0"))], "android", "0.1.0")).toBeNull();
  });

  it("ignores drafts, prereleases and tags that are not plain versions", () => {
    const releases = [
      release("v0.2.0", macAssets, { draft: true }),
      release("v0.3.0", macAssets, { prerelease: true }),
      release("v0.4.0-beta.1", macAssets),
      release("v0.5.0/../../x", macAssets),
      release("nightly", macAssets),
    ];

    expect(findUpdate(releases, "mac", "0.1.0")).toBeNull();
  });

  it("treats an installed prerelease as older than its own final release only", () => {
    const releases = [release("v0.2.4", macAssets)];

    expect(findUpdate(releases, "mac", "0.2.4-beta.1")?.version).toBe("0.2.4");
    expect(findUpdate(releases, "mac", "0.2.5-beta.1")).toBeNull();
    expect(findUpdate(releases, "mac", "0.3.0-rc.1")).toBeNull();
  });

  it("skips entries it cannot read", () => {
    const releases = [null, "v9.9.9", { tag_name: 3 }, { tag_name: "v9.9.9" }, release("v0.2.0", macAssets)];

    expect(findUpdate(releases, "mac", "0.1.0")?.version).toBe("0.2.0");
  });

  it("offers nothing when the answer is not a list or the installed version is unreadable", () => {
    expect(findUpdate({ message: "rate limited" }, "mac", "0.1.0")).toBeNull();
    expect(findUpdate([release("v0.2.0", macAssets)], "mac", "dev")).toBeNull();
  });
});
