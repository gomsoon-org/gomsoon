import type { FollowUpAction, SendTurnRequest } from "@gomsoon/protocol";

export interface ScrollableElement {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  scrollTo?: (options: ScrollToOptions) => void;
}

export const BOTTOM_THRESHOLD_PX = 80;

/** Direct turns and steers jump to the end; queueing keeps the reader's place. */
export function shouldScrollToBottomOnTurn(turn: Pick<SendTurnRequest, "behavior">): boolean {
  return turn.behavior !== "queue";
}

/** Promoting/resuming queued prompts scrolls once the host accepts it. */
export function shouldScrollToBottomOnFollowUp(
  action: Pick<FollowUpAction, "action">,
  succeeded: boolean,
): boolean {
  return succeeded && action.action === "resume";
}

export function isAtBottom(el: Pick<ScrollableElement, "scrollTop" | "scrollHeight" | "clientHeight">): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_THRESHOLD_PX;
}

export function scrollElementToBottom(
  el: ScrollableElement | null,
  behavior: ScrollBehavior = "auto",
): number | null {
  if (!el) return null;
  if (typeof el.scrollTo === "function") {
    el.scrollTo({ top: el.scrollHeight, behavior });
  } else {
    el.scrollTop = el.scrollHeight;
  }
  // A glide is still where it started, which the reader may jump back to.
  return behavior === "auto" ? el.scrollTop : -1;
}

export interface BottomScrollController {
  readonly isSticking: () => boolean;
  setSticking: (sticking: boolean, putTop?: number) => void;
  scrollToBottom: (behavior?: ScrollBehavior) => void;
  handleScroll: () => void;
  followIfSticking: (composing: boolean) => void;
  onTurnSubmitStart: (turn: Pick<SendTurnRequest, "behavior">) => boolean;
  onTurnSubmitSettled: (turn: Pick<SendTurnRequest, "behavior">) => boolean;
  onFollowUpSettled: (action: Pick<FollowUpAction, "action">, succeeded: boolean) => boolean;
}

export function createBottomScrollController(options: {
  getElement: () => ScrollableElement | null;
  onShowJumpChange?: (show: boolean) => void;
}): BottomScrollController {
  let sticking = true;
  let putTop = 0;

  const scrollToBottom = (behavior: ScrollBehavior = "auto") => {
    const nextPutTop = scrollElementToBottom(options.getElement(), behavior);
    if (nextPutTop === null) return;
    putTop = nextPutTop;
    sticking = true;
    options.onShowJumpChange?.(false);
  };

  return {
    isSticking: () => sticking,
    setSticking: (next, nextPutTop) => {
      sticking = next;
      if (nextPutTop !== undefined) putTop = nextPutTop;
      options.onShowJumpChange?.(!next);
    },
    scrollToBottom,
    handleScroll: () => {
      const el = options.getElement();
      if (!el) return;
      const atBottom = isAtBottom(el);
      // Its own scroll can be heard after more has arrived, which is not the reader leaving.
      if (!atBottom && el.scrollTop === putTop) return;
      sticking = atBottom;
      options.onShowJumpChange?.(!atBottom);
    },
    followIfSticking: (composing) => {
      if (sticking && !composing) scrollToBottom("auto");
    },
    onTurnSubmitStart: (turn) => {
      if (!shouldScrollToBottomOnTurn(turn)) return false;
      scrollToBottom("auto");
      return true;
    },
    onTurnSubmitSettled: (turn) => {
      if (!shouldScrollToBottomOnTurn(turn) || !sticking) return false;
      scrollToBottom("auto");
      return true;
    },
    onFollowUpSettled: (action, succeeded) => {
      if (!shouldScrollToBottomOnFollowUp(action, succeeded)) return false;
      scrollToBottom("auto");
      return true;
    },
  };
}
