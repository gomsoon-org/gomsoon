// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOfficeFilePath, isPreviewableFilePath, officeExtensionLabel } from "../lib/file-preview";

const fetchReplyFileMock = vi.fn();

vi.mock("../api", async (load) => ({
  ...(await load<typeof import("../api")>()),
  getActiveRemoteHost: () => null,
  fetchReplyFile: (...args: unknown[]) => fetchReplyFileMock(...args),
  replyVersion: () => "office:abc",
}));

import { ReplyPane } from "./ReplyFiles";

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("URL", {
    ...URL,
    createObjectURL: () => "blob:office-preview",
    revokeObjectURL: () => {},
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  fetchReplyFileMock.mockReset();
  vi.unstubAllGlobals();
});

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("office preview helpers and UI", () => {
  it("recognizes docx, xlsx, and pptx as previewable office files", () => {
    for (const path of ["/Users/dev/a.docx", "/Users/dev/b.XLSX", "/Users/dev/c.pptx#L1"]) {
      expect(isOfficeFilePath(path)).toBe(true);
      expect(isPreviewableFilePath(path)).toBe(true);
    }
    expect(officeExtensionLabel("/Users/dev/deck.pptx")).toBe("PPTX");
    expect(isOfficeFilePath("/Users/dev/notes.md")).toBe(false);
  });

  it("shows converting status and renders converted HTML inside the isolated iframe", async () => {
    let resolveBlob!: (blob: Blob) => void;
    fetchReplyFileMock.mockImplementation(
      () =>
        new Promise<Blob>(resolve => {
          resolveBlob = resolve;
        }),
    );

    act(() => {
      root.render(<ReplyPane source={{ sessionId: "s1", messageId: "m1" }} path="/Users/dev/roadmap.docx" find={null} />);
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Converting document");

    resolveBlob({
      type: "text/html",
      size: 24,
      text: async () => "<h1>Roadmap Preview</h1>",
    } as unknown as Blob);
    await flush();

    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("srcdoc")).toContain("Roadmap Preview");
  });

  it("renders a non-blocking actionable status card when office preview is unavailable", async () => {
    fetchReplyFileMock.mockRejectedValue(
      Object.assign(new Error("OS sandbox runtime is not available on this host."), {
        status: 503,
        code: "office_runtime_unavailable",
      }),
    );

    act(() => {
      root.render(<ReplyPane source={{ sessionId: "s1", messageId: "m1" }} path="/Users/dev/slides.pptx" find={null} />);
    });
    await flush();

    expect(container.textContent).toContain("Office preview unavailable");
    expect(container.textContent).toContain("PPTX");
    expect(container.textContent).toContain("OS sandbox runtime is not available");
    const retryBtn = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "Try again");
    expect(retryBtn).toBeTruthy();
  });
});
