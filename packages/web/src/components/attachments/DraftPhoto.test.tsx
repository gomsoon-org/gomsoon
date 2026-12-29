// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { backStack } from "../../lib/back-stack";
import { AttachmentList } from "./AttachmentList";

it("opens the selected original and frees it on back without removing the draft", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const createObjectURL = vi.fn((_file: File) => "blob:photo");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
  const prototype = HTMLDialogElement.prototype;
  const original = Object.getOwnPropertyDescriptors(prototype);
  Object.assign(prototype, { showModal: vi.fn(), close: vi.fn() });
  const host = document.createElement("div");
  const root = createRoot(host);
  const remove = vi.fn();
  const rows = ["first", "second"].map(id => ({
    id, name: "image.png", size: 12, image: new File([id], "image.png", { type: "image/png" }),
  }));
  try {
    act(() => root.render(<AttachmentList rows={rows} showAll onShowAllChange={vi.fn()} onRemove={remove} />));
    expect(createObjectURL).not.toHaveBeenCalled();
    act(() => host.querySelectorAll<HTMLButtonElement>(".att-preview")[1]!.click());
    expect(createObjectURL.mock.calls[0]?.[0]).toBe(rows[1]!.image);
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!.click());
    expect(document.querySelector("dialog output")?.textContent).toBe("200%");
    act(() => { backStack.back(); });
    expect(document.querySelector("dialog")).toBeNull();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:photo");
    expect(remove).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    Reflect.deleteProperty(prototype, "showModal");
    Reflect.deleteProperty(prototype, "close");
    Object.defineProperties(prototype, original);
    vi.unstubAllGlobals();
  }
});
