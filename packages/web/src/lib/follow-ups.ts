/** Messages sent while the agent is still working: how they are sent and what waits its turn. */
import type { ActivityDisplay, ChatSessionState, ChatSessionStatus, FollowUpAction } from "@gomsoon/protocol";
import { comboLabel, isMacKeyboard } from "../shortcuts/shortcuts";
import type { OutgoingTurn } from "./provider-switch";

export type { ActivityDisplay, FollowUpAction };
export type FollowUpSettings = NonNullable<ChatSessionState["followUpSettings"]>;
export type FollowUpBehavior = FollowUpSettings["behavior"];
export type SendKey = FollowUpSettings["sendKey"];
export type QueuedFollowUp = Pick<
  NonNullable<ChatSessionState["queue"]>[number],
  "id" | "prompt" | "attachmentIds"
>;

export const DEFAULT_ACTIVITY_DISPLAY: ActivityDisplay = "compact";

export const ACTIVITY_DISPLAY_LABELS: Record<ActivityDisplay, string> = {
  compact: "Compact",
  balanced: "Balanced",
  detailed: "Detailed",
};

export const ACTIVITY_DISPLAY_DESCRIPTIONS: Record<ActivityDisplay, string> = {
  compact: "Single-line live status; expand on click.",
  balanced: "Slim live status bar above a single activity drawer.",
  detailed: "Inline activity stream while running, collapsing on completion.",
};

export const DEFAULT_FOLLOW_UP_SETTINGS: FollowUpSettings = {
  behavior: "steer",
  sendKey: "enter",
  activityDisplay: DEFAULT_ACTIVITY_DISPLAY,
};

export const BEHAVIOR_LABELS: Record<FollowUpBehavior, string> = { steer: "Steer", queue: "Queue" };

export const otherBehavior = (behavior: FollowUpBehavior): FollowUpBehavior =>
  behavior === "steer" ? "queue" : "steer";

/** Whether a message sent now is a follow-up to a turn that has not ended. */
export function isBusy(status: ChatSessionStatus): boolean {
  return status === "running" || status === "waiting_permission" || status === "waiting_for_quota";
}

export interface ComposerKeyPress {
  key: string;
  keyCode?: number;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing: boolean;
}

/**
 * What a key press in the message box asks for. Null leaves it to the box, which includes the
 * Enter that only picks a word in an input method (Safari reports that one as key code 229).
 */
export function composerKey(
  press: ComposerKeyPress,
  sendKey: SendKey,
  mobile = false,
): "default" | "opposite" | "newline" | null {
  if (press.key !== "Enter" || press.isComposing || press.keyCode === 229) return null;
  if (mobile) return "newline";
  const mod = press.metaKey || press.ctrlKey;
  if (sendKey === "enter") {
    if (press.shiftKey || press.altKey) return "newline";
    return mod ? "opposite" : "default";
  }
  if (!mod || press.shiftKey) return "newline";
  return press.altKey ? "opposite" : "default";
}

export function sendShortcuts(sendKey: SendKey, mac = isMacKeyboard()) {
  const label = (combo: string) => mac ? comboLabel(combo, true).replace("Enter", "↩") : comboLabel(combo, false);
  return sendKey === "enter"
    ? {
        default: label("Enter"),
        opposite: label("Mod+Enter"),
        newline: `${label("Shift+Enter")} or ${label("Alt+Enter")}`,
      }
    : { default: label("Mod+Enter"), opposite: label("Mod+Alt+Enter"), newline: label("Enter") };
}

/**
 * The request for a message as the chat is now. A reply that is under way keeps its AI, model and
 * permission, so none are sent with a follow-up to it. A wait for quota has no reply under way, and
 * a message may move it to another AI.
 */
export function asFollowUp(
  turn: OutgoingTurn,
  session: Pick<ChatSessionState, "status" | "provider" | "mode">,
  behavior: FollowUpBehavior,
): OutgoingTurn {
  if (!isBusy(session.status)) return turn;
  if (session.status === "waiting_for_quota") return { ...turn, behavior };
  return {
    prompt: turn.prompt,
    seen: { provider: session.provider, mode: session.mode },
    ...(turn.attachmentIds ? { attachmentIds: turn.attachmentIds } : {}),
    behavior,
  };
}
