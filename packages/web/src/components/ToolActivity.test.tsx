// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { ChatToolCall } from "@gomsoon/protocol";
import { ToolActivity } from "./ToolActivity";
import { SubagentOpenContext } from "./SubagentsPane";
import { workLabel } from "./conversation";

const sampleCall: ChatToolCall = {
  id: "call-1",
  name: "Read",
  kind: "read",
  status: "running",
  summary: "packages/web/src/App.tsx",
  input: '{"file_path":"packages/web/src/App.tsx"}',
};

describe("ToolActivity mode transitions", () => {
  it("does not let programmatic live detailed open toggle corrupt drawerOpen across mode switches", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const node = document.body.appendChild(document.createElement("div"));
    const root = createRoot(node);
    const work = workLabel([sampleCall], 0);

    try {
      // 1. Mount live in detailed mode -> <details> is open programmatically
      act(() => {
        root.render(
          <ToolActivity
            calls={[sampleCall]}
            thoughts={[]}
            streaming={true}
            hasText={false}
            work={work}
            notes={[]}
            displayMode="detailed"
          />,
        );
      });
      const details = node.querySelector("details.ws-activity") as HTMLDetailsElement;
      expect(details).toBeTruthy();
      expect(details.open).toBe(true);

      // Simulate native toggle event fired when <details open> mounts in React 19
      act(() => {
        details.dispatchEvent(new Event("toggle"));
      });

      // 2. Switch live from detailed -> compact: drawer must stay collapsed because user did not open any card
      act(() => {
        root.render(
          <ToolActivity
            calls={[sampleCall]}
            thoughts={[]}
            streaming={true}
            hasText={false}
            work={work}
            notes={[]}
            displayMode="compact"
          />,
        );
      });
      expect(details.open).toBe(false);

      // 3. Switch compact -> detailed -> compact: drawer remains collapsed and DOM node stays mounted
      act(() => {
        root.render(
          <ToolActivity
            calls={[sampleCall]}
            thoughts={[]}
            streaming={true}
            hasText={false}
            work={work}
            notes={[]}
            displayMode="detailed"
          />,
        );
      });
      expect(node.querySelector("details.ws-activity")).toBe(details);
      expect(details.open).toBe(true);
      act(() => {
        details.dispatchEvent(new Event("toggle"));
      });
      act(() => {
        root.render(
          <ToolActivity
            calls={[sampleCall]}
            thoughts={[]}
            streaming={true}
            hasText={false}
            work={work}
            notes={[]}
            displayMode="compact"
          />,
        );
      });
      expect(details.open).toBe(false);

      // 4. Switch compact -> balanced -> detailed: same <details> element stays mounted (no focus/scroll loss)
      act(() => {
        root.render(
          <ToolActivity
            calls={[sampleCall]}
            thoughts={[]}
            streaming={true}
            hasText={false}
            work={work}
            notes={[]}
            displayMode="balanced"
          />,
        );
      });
      expect(node.querySelector("details.ws-activity")).toBe(details);
      expect(details.open).toBe(false);
    } finally {
      act(() => root.unmount());
      node.remove();
    }
  });

  it("renders an Open button on create_agent tool cards when SubagentOpenContext is provided", () => {
    const onOpen = vi.fn();
    const node = document.createElement("div");
    document.body.appendChild(node);
    const root = createRoot(node);
    const call = {
      id: "call-sub-1",
      name: "mcp__gomsoon__create_agent",
      status: "done" as const,
      summary: "Spec Review",
      output: '{"agentId":"chat-sub-1"}',
    };
    try {
      act(() => {
        root.render(
          <SubagentOpenContext.Provider value={onOpen}>
            <ToolActivity
              calls={[call]}
              thoughts={[]}
              streaming={false}
              hasText={false}
              work={{ failed: 0, text: "1 subagent", summary: "1 subagent" }}
              notes={[]}
              displayMode="detailed"
            />
          </SubagentOpenContext.Provider>,
        );
      });
      const openBtn = node.querySelector<HTMLButtonElement>(".ws-tool-open-btn");
      expect(openBtn).not.toBeNull();
      act(() => openBtn!.click());
      expect(onOpen).toHaveBeenCalledWith("chat-sub-1");
    } finally {
      act(() => root.unmount());
      node.remove();
    }
  });
});
