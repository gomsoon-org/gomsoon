// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CommandCenterModal } from "./CommandCenterModal";

vi.mock("../plugins/app/instance", () => ({ usePlugins: () => ({ loaded: [] }) }));
vi.mock("../notifications/sound", () => ({ useNotificationSound: () => ({ available: false }) }));
vi.mock("../api", () => ({ searchMessages: vi.fn() }));

it.each([
  { platform: "MacIntel", mod: { metaKey: true } },
  { platform: "Linux", mod: { ctrlKey: true } },
])("starts a chat from the highlighted project on $platform", ({ platform, mod }) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const node = document.body.appendChild(document.createElement("div"));
  const root = createRoot(node);
  const reveal = vi.fn();
  const start = vi.fn(() => expect(node.querySelector("dialog")!.open).toBe(false));
  const action = vi.fn();
  const close = vi.fn();
  const projects = [
    { id: "one", name: "Demo", workspaceId: "one" },
    { id: "repo:two", name: "Demo two", workspaceId: "home", newWorktreeOnSend: true as const },
  ];
  const render = (open: boolean) => act(() => root.render(
    <CommandCenterModal open={open} projects={projects} project="" resume={false}
      sessions={[]} settingsItems={[]} toggles={{}} extra={[{ title: "Demo action", run: action }]} onClose={close}
      onSelectProject={reveal} onNewProjectChat={start} onSelectSession={vi.fn()}
      onSelectSetting={vi.fn()} onRunAction={vi.fn()} onMessage={vi.fn()} />
  ));
  try {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    HTMLDialogElement.prototype.close = function () { this.open = false; };
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    render(true);
    const input = node.querySelector("input")!;
    const search = (text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    search("Demo");
    const press = (key: string, options: KeyboardEventInit = {}) => act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...options }));
    });
    Object.defineProperty(navigator, "platform", { configurable: true, value: platform });
    press("Enter", { ...mod, repeat: true });
    press("Enter", { ...mod, isComposing: true });
    expect(close).not.toHaveBeenCalled();
    press("Enter");
    expect(reveal).toHaveBeenCalledWith("one");
    render(false);
    render(true);
    search("Demo");
    press("ArrowDown");
    press("Enter", mod);
    expect(start).toHaveBeenCalledWith(projects[1]);
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(2);
    render(false);
    render(true);
    search("Demo action");
    press("Enter", mod);
    expect(action).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    node.remove();
    vi.unstubAllGlobals();
  }
});
