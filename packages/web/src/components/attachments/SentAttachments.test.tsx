// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { backStack } from "../../lib/back-stack";

vi.mock("../../attachments/previews", () => ({
  cachedPreview: () => null,
  loadPreview: vi.fn(async () => false),
}));

const loadAttachmentBlob = vi.fn();
vi.mock("../../attachments/download", () => ({
  loadAttachmentBlob: (...args: unknown[]) => loadAttachmentBlob(...args),
}));

import { SentAttachments } from "./SentAttachments";

afterEach(() => {
  loadAttachmentBlob.mockReset();
  vi.unstubAllGlobals();
});

it("opens a sent image in the viewer, shows loading/retry states, and leaves non-images unclickable", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const createObjectURL = vi.fn(() => "blob:sent-photo");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
  const prototype = HTMLDialogElement.prototype;
  const original = Object.getOwnPropertyDescriptors(prototype);
  Object.assign(prototype, { showModal: vi.fn(), close: vi.fn() });

  let resolveBlob!: (blob: Blob) => void;
  let rejectBlob!: (err: Error) => void;
  loadAttachmentBlob
    .mockImplementationOnce(
      () => new Promise<Blob>((_res, rej) => { rejectBlob = rej; }),
    )
    .mockImplementationOnce(
      () => new Promise<Blob>((res) => { resolveBlob = res; }),
    );

  const host = document.createElement("div");
  const root = createRoot(host);
  const attachments = [
    { id: "img-1", name: "photo.png", mimeType: "image/png", size: 172_000 },
    { id: "doc-1", name: "spec.pdf", mimeType: "application/pdf", size: 42_000 },
  ];

  try {
    act(() => root.render(<SentAttachments sessionId="chat-1" attachments={attachments} />));
    const buttons = host.querySelectorAll<HTMLButtonElement>(".att-preview");
    expect(buttons).toHaveLength(1);

    // Click sent image -> opens dialog in loading state.
    act(() => buttons[0]!.click());
    expect(document.querySelector("dialog")).not.toBeNull();
    expect(document.querySelector("dialog")?.textContent).toContain("Loading image");
    expect(loadAttachmentBlob).toHaveBeenCalledTimes(1);
    expect(loadAttachmentBlob).toHaveBeenCalledWith(
      "chat-1",
      "img-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // Re-rendering the parent while open must not restart the in-flight download.
    act(() => root.render(<SentAttachments sessionId="chat-1" attachments={[...attachments]} />));
    expect(loadAttachmentBlob).toHaveBeenCalledTimes(1);

    // First attempt fails -> shows error + Retry button.
    await act(async () => {
      rejectBlob(new Error("offline"));
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Unable to open this image.");
    const retry = document.querySelector<HTMLButtonElement>(".att-viewer-retry");
    expect(retry).not.toBeNull();

    // Retry succeeds -> renders image and revokes URL on back.
    act(() => retry!.click());
    expect(document.querySelector("dialog")?.textContent).toContain("Loading image");
    const blob = new Blob(["png"], { type: "image/png" });
    await act(async () => {
      resolveBlob(blob);
    });
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(document.querySelector<HTMLImageElement>("dialog img")?.getAttribute("src")).toBe("blob:sent-photo");

    act(() => {
      backStack.back();
    });
    expect(document.querySelector("dialog")).toBeNull();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:sent-photo");
  } finally {
    act(() => root.unmount());
    Reflect.deleteProperty(prototype, "showModal");
    Reflect.deleteProperty(prototype, "close");
    Object.defineProperties(prototype, original);
  }
});
