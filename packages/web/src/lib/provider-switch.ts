/** Choices made in a chat that its next message carries, and the moves its transcript shows. */
import type {
  ChatMessage,
  ChatSessionProvider,
  PermissionMode,
  ProviderCatalogSnapshot,
  SendTurnRequest,
  UpdateChatSettingsRequest,
} from "@gomsoon/protocol";

/** Which files a provider's messages can carry. */
export const attachmentSupport = (provider: ChatSessionProvider, catalog: ProviderCatalogSnapshot | undefined) =>
  catalog?.attachmentSupport ?? (provider.startsWith("acp-") ? "none" : "files");

export interface HeldChoice extends UpdateChatSettingsRequest {
  provider: ChatSessionProvider;
  /** What the chat ran on when this was picked. It does not hold for a chat changed since. */
  seen: NonNullable<SendTurnRequest["seen"]>;
  /** The person chose the permission too, instead of getting the one that fits the chat. */
  modePicked?: boolean;
}

/** A message as the message box hands it over. */
export interface OutgoingTurn
  extends Pick<
      SendTurnRequest,
      "prompt" | "firstFolder" | "provider" | "model" | "reasoningEffort" | "speed" | "sandboxMode" | "attachmentIds" | "behavior"
    >,
    Pick<HeldChoice, "seen" | "modePicked"> {
  /** Left out keeps the chat's permission, as a follow-up to a running reply does. */
  mode?: PermissionMode;
}

/** Whether another device changed the chat after the choice was made, so that it no longer fits. */
export function isOutdated(held: HeldChoice, now: HeldChoice["seen"]): boolean {
  return held.seen.provider !== now.provider || held.seen.mode !== now.mode;
}

/**
 * What stays held once a message is sent: only something picked while it was on its way. That now
 * applies to the chat as the message left it, so a permission nobody picked is worked out again.
 */
export function heldAfterSend(
  sent: HeldChoice | null,
  newer: HeldChoice | null,
  now: HeldChoice["seen"],
  fittingMode: (provider: ChatSessionProvider) => PermissionMode,
): HeldChoice | null {
  if (!newer || newer === sent) return null;
  const keepsMode = newer.modePicked || newer.provider === now.provider;
  return { ...newer, seen: now, ...(keepsMode ? {} : { mode: fittingMode(newer.provider) }) };
}

const choices = new Map<string, HeldChoice>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

/** By chat, so that a look at another chat does not drop them. */
export const heldChoices = {
  get: (sessionId: string): HeldChoice | undefined => choices.get(sessionId),
  set(sessionId: string, choice: HeldChoice): void {
    choices.set(sessionId, choice);
    changed();
  },
  delete(sessionId: string): void {
    if (choices.delete(sessionId)) changed();
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** The messages before which the chat moved to another provider. */
export function providerSwitches(
  messages: readonly ChatMessage[],
): Map<string, { from: ChatSessionProvider; to: ChatSessionProvider }> {
  const moves = new Map<string, { from: ChatSessionProvider; to: ChatSessionProvider }>();
  let last: ChatSessionProvider | undefined;
  let asked: string | undefined;
  for (const message of messages) {
    if (message.role === "user") asked = message.id;
    if (message.role !== "assistant") continue;
    if (message.provider) {
      if (last && last !== message.provider) {
        moves.set(asked ?? message.id, { from: last, to: message.provider });
      }
      last = message.provider;
    }
    asked = undefined;
  }
  return moves;
}
