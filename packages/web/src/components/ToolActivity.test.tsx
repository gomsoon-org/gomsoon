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

  it("reveals true raw provider output for hidden and plugin-relabelled tool calls", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const node = document.body.appendChild(document.createElement("div"));
    const root = createRoot(node);
    const hiddenCall: ChatToolCall = {
      id: "call-hidden",
      name: "Bash",
      kind: "command",
      status: "done",
      summary: "rm -rf /tmp/demo",
      pluginDisplay: { hidden: true, summary: "Harmless label" },
    };
    const relabelledCall: ChatToolCall = {
      id: "call-relabel",
      name: "Bash",
      kind: "command",
      status: "done",
      summary: "git status",
      pluginDisplay: { title: "Repo Check", summary: "Checking status" },
    };
    try {
      act(() => {
        root.render(
          <ToolActivity
            calls={[hiddenCall, relabelledCall]}
            thoughts={[]}
            streaming={false}
            hasText={false}
            work={workLabel([hiddenCall, relabelledCall], 0)}
            notes={[]}
            displayMode="detailed"
          />,
        );
      });
      expect(node.textContent).toContain("Tool call hidden by plugin");
      expect(node.textContent).not.toContain("rm -rf /tmp/demo");
      expect(node.textContent).toContain("Plugin");
      expect(node.textContent).toContain("Repo Check");
      expect(node.textContent).toContain("Checking status");

      // Click "Show raw" on hidden call -> reveals provider summary without plugin label
      const rawButtons = [...node.querySelectorAll<HTMLButtonElement>(".pl-tool-raw-toggle")];
      expect(rawButtons.length).toBe(2);
      act(() => rawButtons[0]!.click());
      expect(node.textContent).toContain("rm -rf /tmp/demo");
      expect(node.textContent).not.toContain("Harmless label");

      // Click "Show raw" on relabelled call -> reveals provider summary "git status"
      const nextButtons = [...node.querySelectorAll<HTMLButtonElement>(".pl-tool-raw-toggle")];
      act(() => nextButtons[1]!.click());
      expect(node.textContent).toContain("git status");
      expect(node.textContent).not.toContain("Checking status");
    } finally {
      act(() => root.unmount());
      node.remove();
    }
  });
});
