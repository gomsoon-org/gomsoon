// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ChatSessionStateSchema } from "@gomsoon/protocol";
import { ChatTimeline } from "./ChatTimeline";
import { type PromptDraft } from "./prompt-choices";
import { withoutSentDraft } from "../failed-sends";
import * as api from "../api";

it.each([false, true])(
  "keeps failed replies and sends just the revised answers (phone=%s)",
  async (phone) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    URL.createObjectURL = () => "blob:file";
    URL.revokeObjectURL = () => {};
    vi.spyOn(api, "getActiveRemoteHost").mockReturnValue(
      phone ? ({ deviceId: "phone" } as NonNullable<ReturnType<typeof api.getActiveRemoteHost>>) : null,
    );
    vi.spyOn(api, "fetchReplyFile").mockResolvedValue({
      type: "text/html",
      text: async () => readFileSync("../../docs/answer-sheet-example.html", "utf8"),
    } as Blob);
    const session = ChatSessionStateSchema.parse({
      sessionId: "chat",
      workspaceId: "w",
      provider: "claude",
      title: "Chat",
      cwd: "/repo",
      status: "idle",
      updatedAt: new Date().toISOString(),
      messages: [
        {
          id: "m",
          role: "assistant",
          text: "[Choose](</tmp/round.html>)",
          timestamp: new Date().toISOString(),
        },
      ],
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const sends: string[] = [];
    function Fixture() {
      const [draft, set] = useState<PromptDraft>("Context");
      const [error, fail] = useState<string | null>(null);
      return (
        <ChatTimeline
          session={session}
          phone={phone}
          catalogs={[]}
          worktreeBase="origin/main"
          mainFolderAvailable
          draft={draft}
          onDraftChange={set}
          loading={false}
          sendError={error}
          onSendTurn={async ({ prompt }) => {
            sends.push(prompt);
            if (sends.length === 1) {
              fail("Offline");
              throw Error("Offline");
            }
            fail(null);
            set(withoutSentDraft({ chat: draft }, "chat", prompt).chat);
          }}
          onFollowUp={async () => true}
          onChangeSettings={async () => {}}
          onCancelTurn={async () => {}}
          onRespondPermission={async () => {}}
          onRetryAccount={async () => null}
          onLoadOlder={async () => undefined}
        />
      );
    }
    const click = async (selector: string) =>
      act(async () => {
        host.querySelector<HTMLButtonElement>(selector)!.click();
      });
    const text = () => host.querySelector<HTMLTextAreaElement>(".ws-textarea")!.value;
    const send = phone ? ".phone-disc.send" : ".ws-composer-wrap .ws-btn.primary";
    try {
      act(() => root.render(<Fixture />));
      await click(".reply-link");
      await click(".answer-option button");
      expect(text()).toBe("Context\nQ1: A");
      expect(sends).toEqual([]);
      await click(send);
      expect(text()).toBe("Context\nQ1: A");
      expect(host.textContent).toContain("Offline");
      await click(send);
      expect(text()).toBe("");
      expect(sends).toEqual(["Context\nQ1: A", "Context\nQ1: A"]);
      await click(".answer-option + .answer-option button");
      expect(text()).toBe("Q1: B");
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  },
);
