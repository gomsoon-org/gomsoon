// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  Divider,
  closeSplitPane,
  fileKey,
  openInSecondarySplit,
  setPrimaryView,
  setSecondaryView,
  splitViews,
  toggleSplit,
  useChatPanels,
  type OpenFile,
} from "./ChatPanels";
import { FileTabs, WORKBENCH_TAB_DRAG_MIME } from "./FilePanel";
import { WorkspaceWorkbench, type WorkspaceWorkbenchProps } from "./WorkspaceWorkbench";

vi.mock("../api", async (load) => ({
  ...(await load<typeof import("../api")>()),
  fetchWorkspaceDiff: vi.fn(async () => ({
    workspaceId: "ws-1",
    scope: "uncommitted",
    branch: "main",
    files: [],
    truncated: false,
  })),
  fetchWorkspacePullRequest: vi.fn(async () => ({
    workspaceId: "ws-1",
    branch: "main",
    status: "none",
    fetchedAt: "2027-01-02T00:00:00.000Z",
    pr: null,
  })),
  fetchReplyFile: vi.fn(async () => ({
    type: "text/plain",
    text: async () => "sample file content",
  })),
}));

vi.mock("./PtyTerminal", () => ({
  PtyTerminal: () => <div data-testid="mock-terminal">Terminal</div>,
}));

vi.mock("./DiffViewer", () => ({
  DiffViewer: () => <div data-testid="mock-diff">Diff</div>,
}));

vi.mock("./PrReviewPanel", () => ({
  PrReviewPanel: () => <div data-testid="mock-pr">PR</div>,
}));

let el: HTMLElement;
let root: ReturnType<typeof createRoot>;
let observedUpperWidth = 1280;
let resizeCallbacks: Array<() => void> = [];

const fileA: OpenFile = { messageId: "m1", path: "/Users/dev/report.html" };
const fileB: OpenFile = { messageId: "m2", path: "/Users/dev/notes.md" };
const tools = ["diff", "terminal"] as const;

const EMPTY_ACCOUNTS_SNAPSHOT = { hydrated: false, accounts: { providers: {} } };

function makeWorkbenchProps(overrides: Partial<WorkspaceWorkbenchProps> = {}): WorkspaceWorkbenchProps {
  const sessionId = overrides.session?.sessionId ?? "sess-1";
  return {
    hostKey: null,
    workspace: {
      id: "ws-1",
      name: "gomsoon",
      cwd: "/Users/dev/gomsoon",
      createdAt: "2027-01-02T00:00:00.000Z",
      updatedAt: "2027-01-02T00:00:00.000Z",
      git: {
        repository: "gomsoon",
        branch: "main",
        linked: true,
      },
    } as WorkspaceWorkbenchProps["workspace"],
    isMobileViewport: false,
    phoneNav: {
      onOpenMenu: () => {},
      onNewChat: () => {},
    } as unknown as WorkspaceWorkbenchProps["phoneNav"],
    session: {
      sessionId,
      workspaceId: "ws-1",
      projectId: "ws-1",
      provider: "claude",
      title: "Split test",
      cwd: "/Users/dev/gomsoon",
      status: "idle",
      activeTurnId: null,
      messages: [],
      pendingPermissions: [],
      revision: 1,
      createdAt: "2027-01-02T00:00:00.000Z",
      updatedAt: "2027-01-02T00:00:00.000Z",
    } as unknown as WorkspaceWorkbenchProps["session"],
    catalogs: [],
    draft: "",
    onDraftChange: () => {},
    sessionLoading: false,
    sendError: null,
    isImported: false,
    wsClient: null,
    wsConnected: false,
    connectionReady: false,
    unreadable: false,
    onReloadChat: async () => null,
    onRewind: async () => {},
    onLoadOlder: async () => {},
    terminals: [],
    subscribeTerminalEvents: () => () => {},
    onSendTurn: async () => {},
    onFollowUp: async () => false,
    onChangeSettings: async () => {},
    onCancelTurn: async () => {},
    onRespondPermission: async () => {},
    accountsStore: {
      getSnapshot: () => EMPTY_ACCOUNTS_SNAPSHOT,
      subscribe: () => () => {},
    } as unknown as WorkspaceWorkbenchProps["accountsStore"],
    isRemoteHost: false,
    onOpenAccountSettings: () => {},
    ...overrides,
  };
}

function SplitHarness({
  sessionId,
  allowSplit = true,
  initialFiles = [fileA, fileB],
}: {
  sessionId: string;
  allowSplit?: boolean;
  initialFiles?: OpenFile[];
}) {
  const { layout, change } = useChatPanels(null, sessionId);
  const [seeded, setSeeded] = useState(false);
  if (!seeded && layout.files.length === 0 && initialFiles.length > 0 && !layout.splitView) {
    setSeeded(true);
    change({ files: initialFiles, view: fileKey(initialFiles[0]!) });
  }
  const { primary, secondary } = splitViews(layout, tools, allowSplit);
  const isSplit = Boolean(primary && secondary);

  return (
    <div
      className={`va-tools${isSplit ? " split-x" : " tabbed"}`}
      data-split={isSplit ? "true" : "false"}
      data-ratio={layout.splitRatio}
    >
      {primary && (
        <div className="va-split-pane" data-pane="primary">
          <FileTabs
            files={layout.files}
            tools={tools}
            view={primary}
            diffCount={3}
            find={null}
            paneRole={isSplit ? "primary" : "single"}
            onView={(next) => change((prev) => setPrimaryView(prev, tools, next))}
            onClose={() => {}}
            onClosePanel={() => {}}
            onToggleSplit={() => change((prev) => toggleSplit(prev, tools))}
            onDropTab={(key) => change((prev) => (isSplit ? setPrimaryView(prev, tools, key) : openInSecondarySplit(prev, tools, key)))}
            onCloseSplit={isSplit ? () => change((prev) => closeSplitPane(prev, "primary", tools)) : undefined}
          />
          <div data-testid="primary-content">{primary}</div>
        </div>
      )}
      {isSplit && secondary && (
        <>
          <Divider
            vertical
            fromLeft
            label="Resize split panes"
            value={layout.splitRatio}
            resize={(splitRatio) => change({ splitRatio })}
            collapse={(edge) => change((prev) => closeSplitPane(prev, edge === "start" ? "primary" : "secondary", tools))}
          />
          <div className="va-split-pane" data-pane="secondary">
            <FileTabs
              files={layout.files}
              tools={tools}
              view={secondary}
              diffCount={3}
              find={null}
              paneRole="secondary"
              onView={(next) => change((prev) => setSecondaryView(prev, tools, next))}
              onClose={() => {}}
              onClosePanel={() => {}}
              onDropTab={(key) => change((prev) => setSecondaryView(prev, tools, key))}
              onCloseSplit={() => change((prev) => closeSplitPane(prev, "secondary", tools))}
            />
            <div data-testid="secondary-content">{secondary}</div>
          </div>
        </>
      )}
    </div>
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  observedUpperWidth = 1280;
  resizeCallbacks = [];
  vi.stubGlobal("ResizeObserver", class {
    private cb: () => void;
    constructor(cb: () => void) {
      this.cb = cb;
      resizeCallbacks.push(cb);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const width = this.classList.contains("va-upper") ? observedUpperWidth : 0;
    return {
      x: 0, y: 0, top: 0, left: 0, right: width, bottom: 720, width, height: 720,
      toJSON: () => ({}),
    } as DOMRect;
  });
  localStorage.clear();
  Element.prototype.scrollIntoView = () => {};
  el = document.body.appendChild(document.createElement("div"));
  root = createRoot(el);
});

afterEach(() => {
  act(() => root.unmount());
  el.remove();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("toggles split mode, switches independent pane tabs, and collapses cleanly", async () => {
  await act(async () => root.render(<SplitHarness sessionId="chat-1" />));
  expect(el.querySelector('[data-pane="secondary"]')).toBeNull();

  const splitBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Split pane"]');
  expect(splitBtn).toBeTruthy();
  await act(async () => splitBtn!.click());

  expect(el.querySelector('[data-testid="primary-content"]')?.textContent).toBe(fileKey(fileA));
  expect(el.querySelector('[data-testid="secondary-content"]')?.textContent).toBe("diff");

  const secondaryTermBtn = [...el.querySelectorAll<HTMLButtonElement>('[data-pane="secondary"] button')]
    .find((b) => b.textContent === "Terminal");
  expect(secondaryTermBtn).toBeTruthy();
  await act(async () => secondaryTermBtn!.click());
  expect(el.querySelector('[data-testid="secondary-content"]')?.textContent).toBe("terminal");
  expect(el.querySelector('[data-testid="primary-content"]')?.textContent).toBe(fileKey(fileA));

  const closeSplitBtn = el.querySelector<HTMLButtonElement>('[data-pane="secondary"] button[aria-label="Close split pane"]');
  expect(closeSplitBtn).toBeTruthy();
  await act(async () => closeSplitBtn!.click());
  expect(el.querySelector('[data-pane="secondary"]')).toBeNull();
  expect(el.querySelector('[data-testid="primary-content"]')?.textContent).toBe(fileKey(fileA));
});

it("clamps split ratio via keyboard resize and collapses on Escape", async () => {
  await act(async () => root.render(<SplitHarness sessionId="chat-resize" />));
  await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Split pane"]')!.click());

  const divider = el.querySelector<HTMLElement>('.va-divider[aria-label="Resize split panes"]');
  expect(divider).toBeTruthy();
  expect(divider!.getAttribute("aria-valuenow")).toBe("50");

  for (let i = 0; i < 8; i++) {
    await act(async () => {
      divider!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
  }
  expect(divider!.getAttribute("aria-valuenow")).toBe("80");

  for (let i = 0; i < 15; i++) {
    await act(async () => {
      divider!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
  }
  expect(divider!.getAttribute("aria-valuenow")).toBe("20");

  await act(async () => {
    divider!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(el.querySelector('[data-pane="secondary"]')).toBeNull();
});

it("restores split layout per session across remounts and chat switches", async () => {
  await act(async () => root.render(<SplitHarness key="chat-a" sessionId="chat-a" />));
  await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Split pane"]')!.click());
  const divider = el.querySelector<HTMLElement>('.va-divider[aria-label="Resize split panes"]')!;
  await act(async () => {
    divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(el.querySelector(".va-tools")?.getAttribute("data-ratio")).toBe("55");

  await act(async () => root.render(<SplitHarness key="chat-b" sessionId="chat-b" />));
  expect(el.querySelector('[data-pane="secondary"]')).toBeNull();

  await act(async () => root.render(<SplitHarness key="chat-a-2" sessionId="chat-a" />));
  expect(el.querySelector('[data-pane="secondary"]')).toBeTruthy();
  expect(el.querySelector(".va-tools")?.getAttribute("data-ratio")).toBe("55");
});

it("exercises real WorkspaceWorkbench split toggle, non-bubbling tab drop, narrow auto-collapse, and mobile fallback", async () => {
  const key = 'gomsoon.panels:[null,"sess-wb"]';
  localStorage.setItem(key, JSON.stringify({
    diff: false, pr: false, terminal: false, side: false, subagents: false, plan: false,
    width: 42, split: 50, selected: null,
    files: [fileA],
    view: fileKey(fileA),
    splitView: null,
    splitRatio: 50,
  }));

  const props = makeWorkbenchProps({
    session: {
      ...makeWorkbenchProps().session,
      sessionId: "sess-wb",
    },
  });

  await act(async () => root.render(<WorkspaceWorkbench key="wb-1" {...props} />));

  // Dropping a tab on the nested .reply-tabs bar splits once without bubbling to .va-tools
  const bar = el.querySelector<HTMLElement>('.reply-tabs[aria-label="Side panel"]')!;
  expect(bar).toBeTruthy();
  const dataTransfer = {
    types: [WORKBENCH_TAB_DRAG_MIME],
    dropEffect: "none",
    getData: (mime: string) => (mime === WORKBENCH_TAB_DRAG_MIME ? "terminal" : ""),
  };
  await act(async () => {
    const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, "dataTransfer", { value: dataTransfer });
    bar.dispatchEvent(dropEvent);
  });

  expect(el.querySelector('.va-tools.split-x')).toBeTruthy();
  expect(el.querySelector('.va-upper.with-split-tools')).toBeTruthy();
  expect(el.querySelector('[data-pane="secondary"] [data-testid="mock-terminal"]')).toBeTruthy();

  // Shrinking container width below split fit threshold auto-collapses to single-pane
  observedUpperWidth = 870;
  await act(async () => { resizeCallbacks.forEach((cb) => cb()); });
  expect(el.querySelector('.va-tools.split-x')).toBeNull();
  expect(el.querySelector('.va-tools.tabbed')).toBeTruthy();

  // Widening container restores split automatically
  observedUpperWidth = 1280;
  await act(async () => { resizeCallbacks.forEach((cb) => cb()); });
  expect(el.querySelector('.va-tools.split-x')).toBeTruthy();

  // Mobile viewport falls back to single-pane without split panes
  await act(async () => root.render(<WorkspaceWorkbench key="wb-1" {...props} isMobileViewport={true} />));
  expect(el.querySelector('.va-tools.split-x')).toBeNull();
});

it("processes each requestedSubagent nonce once so tab switching and closing persist on desktop and phone", async () => {
  const makeChild = (id: string, title: string) => ({
    sessionId: id,
    workspaceId: "ws-1",
    projectId: "ws-1",
    parentSessionId: "sess-sub",
    provider: "claude" as const,
    nativeId: null,
    model: "claude-opus-5-6",
    mode: "auto" as const,
    revision: 1,
    activeTurnId: null,
    transcriptTruncated: false,
    title,
    cwd: "/Users/dev/gomsoon",
    status: "waiting_permission" as const,
    sidebarOutcome: "needs_input" as const,
    createdAt: "2027-01-02T00:00:00.000Z",
    updatedAt: "2027-01-02T00:00:00.000Z",
    messages: [],
    pendingPermissions: [
      {
        id: `perm-${id}`,
        sessionId: id,
        turnId: "turn-1",
        status: "pending" as const,
        toolName: "MCP google_helper",
        summary: "Fallback",
        confirmation: { message: `Confirm for ${title}`, question: `Allow ${title}?` },
        createdAt: "2027-01-02T00:00:01.000Z",
      },
    ],
    error: null,
  });

  for (const isMobileViewport of [false, true]) {
    const subA = makeChild("sub-a", "Agent A");
    const subB = makeChild("sub-b", "Agent B");
    const onConsume = vi.fn();
    const baseProps = makeWorkbenchProps({
      isMobileViewport,
      session: {
        ...makeWorkbenchProps().session,
        sessionId: "sess-sub",
      },
      onConsumeRequestedSubagent: onConsume,
    });
    const req1 = { parentId: "sess-sub", subagentId: "sub-a", nonce: 1 };

    await act(async () => {
      root.render(
        <WorkspaceWorkbench
          key={`wb-sub-${isMobileViewport}`}
          {...baseProps}
          subagents={[subA, subB]}
          requestedSubagent={req1}
        />,
      );
    });
    expect(onConsume).toHaveBeenCalledTimes(1);
    expect(onConsume).toHaveBeenCalledWith(1);
    expect(el.textContent).toContain("Confirm for Agent A");

    // Switching to Agent B must stick even if the parent re-renders with a new subagents array and the same request.
    const tabB = [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) =>
      b.textContent?.includes("Agent B"),
    )!;
    expect(tabB).toBeTruthy();
    await act(async () => {
      tabB.click();
    });
    expect(el.textContent).toContain("Confirm for Agent B");

    await act(async () => {
      root.render(
        <WorkspaceWorkbench
          key={`wb-sub-${isMobileViewport}`}
          {...baseProps}
          subagents={[subA, subB]}
          requestedSubagent={req1}
        />,
      );
    });
    expect(el.textContent).toContain("Confirm for Agent B");
    expect(onConsume).toHaveBeenCalledTimes(1);

    // Closing the subagents pane must stay closed across re-renders with fresh subagents arrays.
    const closeBtn = el.querySelector<HTMLButtonElement>(
      isMobileViewport ? 'button[aria-label="Back to parent chat"]' : 'button[aria-label="Close subagents"]',
    )!;
    expect(closeBtn).toBeTruthy();
    await act(async () => {
      closeBtn.click();
    });
    expect(el.querySelector(isMobileViewport ? ".subagents-screen-phone" : ".subagents-pane")).toBeNull();

    await act(async () => {
      root.render(
        <WorkspaceWorkbench
          key={`wb-sub-${isMobileViewport}`}
          {...baseProps}
          subagents={[subA, subB]}
          requestedSubagent={req1}
        />,
      );
    });
    expect(el.querySelector(isMobileViewport ? ".subagents-screen-phone" : ".subagents-pane")).toBeNull();

    // A new notification with a fresh nonce re-opens the requested subagent.
    await act(async () => {
      root.render(
        <WorkspaceWorkbench
          key={`wb-sub-${isMobileViewport}`}
          {...baseProps}
          subagents={[subA, subB]}
          requestedSubagent={{ parentId: "sess-sub", subagentId: "sub-a", nonce: 2 }}
        />,
      );
    });
    expect(onConsume).toHaveBeenCalledTimes(2);
    expect(onConsume).toHaveBeenLastCalledWith(2);
    expect(el.textContent).toContain("Confirm for Agent A");
  }
});
