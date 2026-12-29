// @vitest-environment jsdom
import { Capacitor } from "@capacitor/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AttachButton } from "./AttachButton";

it.each(["ios", "android"])("reads only on Paste image and keeps the menu usable after denial on %s", async platform => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("Capacitor", Capacitor);
  vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
  vi.spyOn(Capacitor, "getPlatform").mockReturnValue(platform);
  vi.spyOn(Capacitor, "isPluginAvailable").mockImplementation(name => name === "ClipboardImage");
  const host = document.createElement("div");
  const root = createRoot(host);
  const file = new File(["image"], "screen.png", { type: "image/png" });
  const paste = vi.fn().mockResolvedValueOnce({ ok: false, message: "Denied" }).mockResolvedValue({ ok: true, file });
  const files = vi.fn();
  const notice = vi.fn();
  const open = () => act(() => host.querySelector<HTMLButtonElement>(".att-add")!.click());
  const buttons = () => Array.from(host.querySelectorAll<HTMLButtonElement>(".att-menu button"));
  try {
    act(() => root.render(<AttachButton onFiles={files} onNotice={notice} pasteFromClipboard={paste} />));
    open();
    expect(buttons().map(b => b.textContent)).toEqual(["Photos", "Paste image", "Camera", "Files"]);
    expect(paste).not.toHaveBeenCalled();
    await act(async () => buttons()[1]!.click());
    expect(notice).toHaveBeenCalledWith("Denied");
    expect(files).not.toHaveBeenCalled();
    open();
    await act(async () => buttons()[1]!.click());
    expect(files.mock.calls).toEqual([[[file]]]);
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps older native clients without the plugin usable", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("Capacitor", Capacitor);
  vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
  vi.spyOn(Capacitor, "isPluginAvailable").mockReturnValue(false);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() => root.render(<AttachButton onFiles={vi.fn()} />));
    act(() => host.querySelector<HTMLButtonElement>(".att-add")!.click());
    expect(host.textContent).toContain("Photos");
    expect(host.textContent).not.toContain("Paste image");
    expect(host.textContent).toContain("Files");
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
