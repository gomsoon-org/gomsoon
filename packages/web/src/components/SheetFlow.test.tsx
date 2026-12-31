// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MarkdownContent } from "./MarkdownContent";
import { ReplyFiles, SheetContext } from "./ReplyFiles";
import { draftText, type PromptDraft } from "./prompt-choices";
import { withoutSentDraft } from "../failed-sends";

const host = vi.hoisted(() => ({ deviceId: "" }));
vi.mock("../api", async (load) => ({
  ...(await load<typeof import("../api")>()),
  replyVersion: () => "v1",
  getActiveRemoteHost: () => (host.deviceId ? host : null),
  fetchReplyFile: async () => ({
    type: "text/html",
    text: async () => readFileSync("../../docs/answer-sheet-example.html", "utf8"),
  }),
}));

it.each(["", "paired"])("links only the current chat to the rendered sheet (%s)", async (device) => {
  host.deviceId = device;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("gomsoonDesktop", device ? undefined : { localLinks: true });
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  URL.createObjectURL = () => "blob:test";
  URL.revokeObjectURL = () => {};
  const el = document.body.appendChild(document.createElement("div"));
  const root = createRoot(el);
  let draft: PromptDraft = "";
  function Fixture({ sessionId }: { sessionId: string }) {
    const [value, set] = useState<PromptDraft>("Context");
    draft = value;
    return (
      <SheetContext.Provider value={{ sessionId, draft: value, onDraftChange: set }}>
        <ReplyFiles sessionId="original" messageId="message">
          <MarkdownContent text="[Choose](</tmp/round.html>)" />
        </ReplyFiles>
        <button
          id="sent"
          onClick={() => set(withoutSentDraft({ chat: value }, "chat", draftText(value)).chat)}
        >
          Send
        </button>
      </SheetContext.Provider>
    );
  }
  const render = (sessionId = "original") => act(() => root.render(<Fixture sessionId={sessionId} />));
  const click = async (selector: string) =>
    act(async () => {
      el.querySelector<HTMLButtonElement>(selector)!.click();
    });
  try {
    render();
    await click(".reply-link");
    await click(".answer-option button");
    expect(draftText(draft)).toBe("Context\nQ1: A");
    await click(".reply-link");
    await click(".reply-link");
    expect(el.querySelector(".answer-option button")?.getAttribute("aria-pressed")).toBe("true");
    render("other");
    expect(el.querySelector(".answer-sheet")).toBeNull();
    expect(draftText(draft)).toBe("Context\nQ1: A");
    render();
    await click("#sent");
    expect(draftText(draft)).toBe("");
    await click(".reply-link");
    await click(".reply-link");
    expect(draftText(draft)).toBe("");
    expect(el.querySelector(".answer-status")?.textContent).toBe("Sent");
  } finally {
    act(() => root.unmount());
    el.remove();
    vi.unstubAllGlobals();
  }
});
