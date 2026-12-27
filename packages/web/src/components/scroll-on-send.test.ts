import { describe, expect, it, vi } from "vitest";
import {
  createBottomScrollController,
  scrollElementToBottom,
  shouldScrollToBottomOnFollowUp,
  shouldScrollToBottomOnTurn,
  type ScrollableElement,
} from "./scroll-on-send";

function makeScroller(initial?: { scrollTop?: number; scrollHeight?: number; clientHeight?: number }) {
  const calls: ScrollToOptions[] = [];
  const el: ScrollableElement & { scrollHeight: number; clientHeight: number } = {
    scrollTop: initial?.scrollTop ?? 0,
    scrollHeight: initial?.scrollHeight ?? 2000,
    clientHeight: initial?.clientHeight ?? 500,
    scrollTo(options: ScrollToOptions) {
      calls.push(options);
      if (options.behavior !== "smooth" && typeof options.top === "number") {
        el.scrollTop = Math.max(0, Math.min(options.top, el.scrollHeight - el.clientHeight));
      }
    },
  };
  return { el, calls };
}

describe("scroll-on-send policy", () => {
  it("scrolls for normal prompts and steers, but keeps scroll position when queueing", () => {
    expect(shouldScrollToBottomOnTurn({})).toBe(true);
    expect(shouldScrollToBottomOnTurn({ behavior: undefined })).toBe(true);
    expect(shouldScrollToBottomOnTurn({ behavior: "steer" })).toBe(true);
    expect(shouldScrollToBottomOnTurn({ behavior: "queue" })).toBe(false);
  });

  it("scrolls for follow-up queue actions only when resume/steer-all succeeds", () => {
    expect(shouldScrollToBottomOnFollowUp({ action: "resume" }, true)).toBe(true);
    expect(shouldScrollToBottomOnFollowUp({ action: "resume" }, false)).toBe(false);
    expect(shouldScrollToBottomOnFollowUp({ action: "edit" }, true)).toBe(false);
    expect(shouldScrollToBottomOnFollowUp({ action: "delete" }, true)).toBe(false);
  });

  it("jumps immediately to the bottom on send even when scrolled far up and composing", () => {
    const { el, calls } = makeScroller({ scrollTop: 100, scrollHeight: 2000, clientHeight: 500 });
    const showJump = vi.fn();
    const ctrl = createBottomScrollController({
      getElement: () => el,
      onShowJumpChange: showJump,
    });

    // User scrolled up to read earlier messages.
    ctrl.handleScroll();
    expect(ctrl.isSticking()).toBe(false);
    expect(showJump).toHaveBeenLastCalledWith(true);

    // User submits a normal prompt while draft is still non-empty (before network resolves).
    expect(ctrl.onTurnSubmitStart({})).toBe(true);
    expect(calls).toEqual([{ top: 2000, behavior: "auto" }]);
    expect(el.scrollTop).toBe(1500);
    expect(ctrl.isSticking()).toBe(true);
    expect(showJump).toHaveBeenLastCalledWith(false);

    // New user message arrives before draft clears, then send settles: still pins to new bottom.
    el.scrollHeight = 2300;
    ctrl.followIfSticking(true); // composing still true -> skipped
    expect(el.scrollTop).toBe(1500);
    expect(ctrl.onTurnSubmitSettled({})).toBe(true);
    expect(el.scrollTop).toBe(1800);
    expect(calls.at(-1)).toEqual({ top: 2300, behavior: "auto" });
  });

  it("jumps immediately to the bottom on steer while running", () => {
    const { el, calls } = makeScroller({ scrollTop: 50, scrollHeight: 2000, clientHeight: 500 });
    const ctrl = createBottomScrollController({ getElement: () => el });
    ctrl.handleScroll();
    expect(ctrl.isSticking()).toBe(false);

    expect(ctrl.onTurnSubmitStart({ behavior: "steer" })).toBe(true);
    expect(el.scrollTop).toBe(1500);
    expect(calls).toEqual([{ top: 2000, behavior: "auto" }]);
    expect(ctrl.isSticking()).toBe(true);
  });

  it("preserves scroll position and detached state when queueing a follow-up", () => {
    const { el, calls } = makeScroller({ scrollTop: 120, scrollHeight: 2000, clientHeight: 500 });
    const showJump = vi.fn();
    const ctrl = createBottomScrollController({
      getElement: () => el,
      onShowJumpChange: showJump,
    });
    ctrl.handleScroll();
    expect(ctrl.isSticking()).toBe(false);

    expect(ctrl.onTurnSubmitStart({ behavior: "queue" })).toBe(false);
    expect(ctrl.onTurnSubmitSettled({ behavior: "queue" })).toBe(false);
    expect(calls).toEqual([]);
    expect(el.scrollTop).toBe(120);
    expect(ctrl.isSticking()).toBe(false);

    // Subsequent streaming output does not pull the reader away.
    el.scrollHeight = 2500;
    ctrl.followIfSticking(false);
    expect(el.scrollTop).toBe(120);
  });

  it("scrolls to the bottom when promoting/resuming queued prompts succeeds, not on failure or edit/delete", () => {
    const { el, calls } = makeScroller({ scrollTop: 80, scrollHeight: 2000, clientHeight: 500 });
    const ctrl = createBottomScrollController({ getElement: () => el });
    ctrl.handleScroll();
    expect(ctrl.isSticking()).toBe(false);

    expect(ctrl.onFollowUpSettled({ action: "edit" }, true)).toBe(false);
    expect(ctrl.onFollowUpSettled({ action: "delete" }, true)).toBe(false);
    expect(ctrl.onFollowUpSettled({ action: "resume" }, false)).toBe(false);
    expect(calls).toEqual([]);
    expect(ctrl.isSticking()).toBe(false);

    expect(ctrl.onFollowUpSettled({ action: "resume" }, true)).toBe(true);
    expect(el.scrollTop).toBe(1500);
    expect(calls).toEqual([{ top: 2000, behavior: "auto" }]);
    expect(ctrl.isSticking()).toBe(true);
  });

  it("respects a manual scroll up that happens while send is still in flight", () => {
    const { el } = makeScroller({ scrollTop: 100, scrollHeight: 2000, clientHeight: 500 });
    const ctrl = createBottomScrollController({ getElement: () => el });
    ctrl.handleScroll();

    // Send starts -> jumps to bottom.
    ctrl.onTurnSubmitStart({});
    expect(el.scrollTop).toBe(1500);
    expect(ctrl.isSticking()).toBe(true);

    // Reader manually scrolls back up while the request is in flight.
    el.scrollTop = 200;
    ctrl.handleScroll();
    expect(ctrl.isSticking()).toBe(false);

    // Request settles -> does NOT yank the reader back down.
    el.scrollHeight = 2300;
    expect(ctrl.onTurnSubmitSettled({})).toBe(false);
    expect(el.scrollTop).toBe(200);
    expect(ctrl.isSticking()).toBe(false);
  });

  it("also works for elements without scrollTo (e.g. TeamChat direct scrollTop)", () => {
    const el: ScrollableElement & { scrollHeight: number; clientHeight: number } = {
      scrollTop: 50,
      scrollHeight: 1200,
      clientHeight: 400,
    };
    const putTop = scrollElementToBottom(el, "auto");
    expect(el.scrollTop).toBe(1200);
    expect(putTop).toBe(1200);
  });
});
