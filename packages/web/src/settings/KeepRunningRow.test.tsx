import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeepRunningRow } from "./KeepRunningRow";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("KeepRunningRow", () => {
  it("renders the desktop toggle when the Mac desktop bridge is present", () => {
    vi.stubGlobal("gomsoonDesktop", {
      desktopSettings: {
        get: async () => ({ keepRunningAfterQuit: false }),
        set: async (patch: { keepRunningAfterQuit: boolean }) => patch,
      },
    });

    const html = renderToStaticMarkup(<KeepRunningRow className="gm-setting-row" />);
    expect(html).toContain("Keep daemon running after quit");
    expect(html).toContain("Quit and Stop Daemon");
    expect(html).not.toContain("Available in the Mac app.");
  });

  it("shows the Mac app availability hint and disables the switch outside desktop", () => {
    vi.stubGlobal("gomsoonDesktop", undefined);

    const html = renderToStaticMarkup(<KeepRunningRow className="gm-setting-row" />);
    expect(html).toContain("Keep daemon running after quit");
    expect(html).toContain("Available in the Mac app.");
    expect(html).toContain("disabled");
  });
});
