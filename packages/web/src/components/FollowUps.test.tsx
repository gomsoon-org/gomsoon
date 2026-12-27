import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { findButton } from "../test-support/find-button";
import { FollowUpQueueView, type FollowUpQueueViewProps } from "./FollowUps";

const props = (overrides: Partial<FollowUpQueueViewProps> = {}): FollowUpQueueViewProps => ({
  queue: [
    { id: "q1", prompt: "Also update the docs" },
    { id: "q2", prompt: "", attachmentIds: ["f1", "f2"] },
  ],
  paused: false,
  busy: true,
  editing: null,
  saving: false,
  onEditing: vi.fn(),
  onSave: vi.fn(),
  onDelete: vi.fn(),
  onResume: vi.fn(),
  ...overrides,
});

describe("FollowUpQueueView", () => {
  it("lists what waits and steers it all into a running reply", () => {
    const onResume = vi.fn();
    const view = FollowUpQueueView(props({ onResume }));
    const html = renderToStaticMarkup(view);
    expect(html).toContain("Queued · 2");
    expect(html).toContain("Also update the docs");
    expect(html).toContain("2 files");
    expect(html).not.toContain("Paused");
    findButton(view, "Steer all").props.onClick();
    expect(onResume).toHaveBeenCalled();
  });

  it("offers to resume a paused queue", () => {
    const html = renderToStaticMarkup(<FollowUpQueueView {...props({ paused: true, busy: false })} />);
    expect(html).toContain("Paused");
    expect(html).toContain(">Resume<");
  });

  it("starts an edit with the message's text and deletes by ID", () => {
    const onEditing = vi.fn();
    const onDelete = vi.fn();
    const view = FollowUpQueueView(props({ onEditing, onDelete }));
    findButton(view, "Edit").props.onClick();
    expect(onEditing).toHaveBeenCalledWith({ id: "q1", prompt: "Also update the docs" });
    findButton(view, "Delete").props.onClick();
    expect(onDelete).toHaveBeenCalledWith("q1");
  });

  it("saves no empty message, which the daemon would refuse", () => {
    const save = (prompt: string) =>
      findButton(FollowUpQueueView(props({ editing: { id: "q1", prompt } })), "Save").props.disabled;
    expect(save(" ")).toBe(true);
    expect(save("Also the changelog")).toBe(false);
  });
});
