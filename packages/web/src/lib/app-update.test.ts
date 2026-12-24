import { describe, expect, it, vi } from "vitest";
import { createAndroidUpdates, createDesktopUpdates, type DesktopUpdateBridge, describeUpdate } from "./app-update";

function release(version: string) {
  return {
    tag_name: `v${version}`,
    draft: false,
    prerelease: false,
    assets: [{ name: `Gomsoon-${version}-android.apk` }, { name: "SHA256SUMS-android.txt" }],
  };
}

function android(releases: unknown = [release("0.2.0")]) {
  const deps = {
    currentVersion: vi.fn(async () => "0.1.0"),
    fetchReleases: vi.fn(async () => releases),
    install: vi.fn(async (_tag: string) => {}),
  };
  return { updates: createAndroidUpdates(deps), deps };
}

describe("createAndroidUpdates", () => {
  it("says a newer version is available", async () => {
    const { updates } = android();
    const seen = vi.fn();
    updates.subscribe(seen);

    await updates.check();

    expect(updates.state()).toEqual({ status: "available", version: "0.2.0" });
    expect(seen).toHaveBeenCalledOnce();
  });

  it("takes back an offer whose release was withdrawn", async () => {
    const { updates, deps } = android();
    await updates.check();
    deps.fetchReleases.mockResolvedValueOnce([release("0.1.0")]);

    await updates.check();
    await updates.apply();

    expect(updates.state()).toEqual({ status: "none" });
    expect(deps.install).not.toHaveBeenCalled();
  });

  it("stays quiet when there is nothing newer or the list cannot be read", async () => {
    const { updates, deps } = android([release("0.1.0")]);

    await updates.check();
    deps.fetchReleases.mockRejectedValueOnce(new Error("offline"));
    await updates.check();

    expect(updates.state()).toEqual({ status: "none" });
  });

  it("hands the release tag to the installer and keeps offering it, since the user can cancel", async () => {
    const { updates, deps } = android();
    await updates.check();

    const applied = updates.apply();
    expect(updates.state()).toEqual({ status: "working", version: "0.2.0" });
    await applied;

    expect(deps.install).toHaveBeenCalledWith("v0.2.0");
    expect(updates.state()).toEqual({ status: "available", version: "0.2.0" });
  });

  it("starts one download however often the button is pressed", async () => {
    const { updates, deps } = android();
    await updates.check();

    await Promise.all([updates.apply(), updates.apply()]);

    expect(deps.install).toHaveBeenCalledOnce();
  });

  it.each([
    ["needs-permission", "needs-permission"],
    ["download-failed", "download"],
    ["wrong-checksum", "download"],
    ["different-signature", "rejected"],
    ["not-newer", "rejected"],
  ])("reports %s and lets the user try again", async (code, reason) => {
    const { updates, deps } = android();
    deps.install.mockRejectedValueOnce(Object.assign(new Error(code), { code }));
    await updates.check();

    await updates.apply();
    expect(updates.state()).toEqual({ status: "failed", version: "0.2.0", reason });
    await updates.apply();

    expect(deps.install).toHaveBeenCalledTimes(2);
  });

  it("keeps a failure on screen when the next check finds the same version", async () => {
    const { updates, deps } = android();
    deps.install.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "needs-permission" }));
    await updates.check();
    await updates.apply();

    await updates.check();

    expect(updates.state()).toMatchObject({ status: "failed" });
  });
});

describe("createDesktopUpdates", () => {
  function desktop(initial: unknown) {
    let push: (state: unknown) => void = () => {};
    const bridge: DesktopUpdateBridge = {
      getState: vi.fn(async () => initial),
      install: vi.fn(async () => {}),
      onState: (listener) => {
        push = listener;
        return () => {};
      },
    };
    return { updates: createDesktopUpdates(bridge), bridge, push: (state: unknown) => push(state) };
  }

  it("shows only an update that is ready to install", async () => {
    const { updates, push } = desktop({ status: "downloading", version: "0.2.0" });
    await updates.check();
    expect(updates.state()).toEqual({ status: "none" });

    push({ status: "ready", version: "0.2.0" });
    expect(updates.state()).toEqual({ status: "ready", version: "0.2.0" });

    push({ status: "idle" });
    expect(updates.state()).toEqual({ status: "none" });
  });

  it("asks the app to install only when one is ready", async () => {
    const { updates, bridge, push } = desktop({ status: "idle" });
    await updates.check();
    await updates.apply();
    expect(bridge.install).not.toHaveBeenCalled();

    push({ status: "ready", version: "0.2.0" });
    await updates.apply();

    expect(bridge.install).toHaveBeenCalledOnce();
  });
});

describe("describeUpdate", () => {
  it("says nothing when there is no update", () => {
    expect(describeUpdate({ status: "none" })).toBeNull();
  });

  it("offers the phone a download and promises to keep the pairing", () => {
    expect(describeUpdate({ status: "available", version: "0.2.0" })).toEqual({
      title: "Version 0.2.0 is available",
      note: "Your pairing is kept.",
      action: "Update",
      busy: false,
    });
  });

  it("disables the button while the phone downloads", () => {
    expect(describeUpdate({ status: "working", version: "0.2.0" })).toMatchObject({
      action: "Updating…",
      busy: true,
    });
  });

  it("tells the Mac that quitting installs it too", () => {
    expect(describeUpdate({ status: "ready", version: "0.2.0" })).toEqual({
      title: "Version 0.2.0 is ready",
      note: "Also installed when you quit.",
      action: "Restart to update",
      busy: false,
    });
  });

  it("says what went wrong and lets the user try again", () => {
    const notes = (["needs-permission", "download", "rejected"] as const).map((reason) =>
      describeUpdate({ status: "failed", version: "0.2.0", reason }),
    );
    expect(notes.map((notice) => notice?.note)).toEqual([
      "Allow Gomsoon to install apps, then tap Update again.",
      "The download failed.",
      "The download could not be verified, so it was not installed.",
    ]);
    expect(notes.map((notice) => notice?.action)).toEqual(["Update", "Try again", "Try again"]);
  });
});
