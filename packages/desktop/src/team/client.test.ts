import { describe, expect, it, vi } from "vitest";
import { callShared } from "./client.js";

const download = { op: "save", share: "share-1", kind: "download", body: { tree: "tree-1", path: "src/app.ts" } };
const saved = { ok: true, value: { saved: true } } as const;

describe("calling shared projects from the app's page", () => {
  it("passes through calls and answers without supplying a destination", async () => {
    const handle = vi.fn(async () => ({ ok: false, code: "unsupported" } as const));
    const choose = vi.fn();
    const message = { op: "status" };
    expect(await callShared({ handle }, message, choose)).toEqual({ ok: false, code: "unsupported" });
    expect(handle).toHaveBeenCalledExactlyOnceWith(message);
    expect(choose).not.toHaveBeenCalled();
  });

  it.each([
    [download, "app.ts"],
    [{ ...download, op: "owner.save", kind: "heldFile" }, "app.ts"],
    [{ ...download, kind: "attachment", name: "/shared/photos/cat.png" }, "cat.png"],
    [{ ...download, kind: "attachment", name: ".." }, "file"],
    [{ ...download, body: { path: "" } }, "file"],
  ] as const)("asks for a destination for %o, suggesting only %s", async (message, name) => {
    const choose = vi.fn(async () => "/chosen/path");
    const handle = vi.fn(async () => saved);
    expect(await callShared({ handle }, { ...message, savePath: "/page/path" }, choose)).toEqual(saved);
    expect(choose).toHaveBeenCalledExactlyOnceWith(name);
    expect(handle).toHaveBeenCalledExactlyOnceWith(message, "/chosen/path");
  });

  it("does not reach the daemon when the dialog is cancelled", async () => {
    const handle = vi.fn();
    const reply = await callShared({ handle }, download, async () => undefined);
    expect(reply).toEqual({ ok: true, value: { saved: false } });
    expect(handle).not.toHaveBeenCalled();
  });

  it("rejects malformed save requests before opening a dialog", async () => {
    const handle = vi.fn();
    const choose = vi.fn();
    for (const invalid of [{ share: "" }, { kind: "other" }, { body: null }]) {
      expect(await callShared({ handle }, { ...download, ...invalid }, choose)).toEqual({ ok: false, code: "invalid" });
    }
    expect(choose).not.toHaveBeenCalled();
    expect(handle).not.toHaveBeenCalled();
  });

  it("never returns a dialog or bridge exception to the page", async () => {
    const fail = async () => { throw new Error("/private/path"); };
    const expected = { ok: false, code: "failed" };
    expect(await callShared({ handle: fail }, download, fail)).toEqual(expected);
    expect(await callShared({ handle: fail }, download, async () => "/chosen")).toEqual(expected);
    expect(await callShared({ handle: fail }, { op: "status" }, fail)).toEqual(expected);
  });
});
