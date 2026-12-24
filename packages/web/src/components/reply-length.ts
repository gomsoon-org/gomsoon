/** How long the reply being written is. A plugin's note may have landed below it. */
export function replyLength(messages: readonly { text: string; plugin?: unknown }[]): number {
  for (let at = messages.length - 1; at >= 0; at -= 1) {
    if (!messages[at]!.plugin) return messages[at]!.text.length;
  }
  return 0;
}
