import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChatSessionState } from "@gomsoon/protocol";

// Freeze the old deriveTitle rule here. A future display limit must not change eligibility.
export function legacyPrompt(state: ChatSessionState): string | undefined {
  if (state.archivedAt || state.importedAt || state.titleSource !== undefined) return;
  const first = state.messages.find((message) => message.role === "user");
  // Scheduled runs supplied their own title, often identical to a short prompt.
  if (!first || first.id.startsWith("msg-schedule-")) return;
  const single = first.text.replace(/\s+/g, " ").trim();
  if (!single) return;
  const title = single.length <= 72 ? single : `${single.slice(0, 71)}…`;
  if (state.title === title) return first.text;
}

/** A release-independent checkpoint. Only session IDs are recorded, never prompts or titles. */
export async function migrateTitles(
  homeDir: string,
  sessions: Iterable<ChatSessionState>,
  rename: (state: ChatSessionState, prompt: string) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  const file = join(homeDir, ".chat-title-migration-v1");
  const saved = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  const attempted = new Set(saved.split("\n"));
  if (attempted.has("done")) return;

  // The runtime supplies its live map iterator, excluding tombstones and chats since deleted.
  for (const state of sessions) {
    if (signal.aborted) return;
    const key = JSON.stringify(state.sessionId);
    if (attempted.has(key)) continue;
    const prompt = legacyPrompt(state);
    if (!prompt) continue;
    try {
      await rename(state, prompt);
    } catch {
      // A failed request leaves the old title and must not keep the rest from running.
    }
    if (signal.aborted) return;
    await appendFile(file, key + "\n", { mode: 0o600 });
    attempted.add(key);
  }
  if (!signal.aborted) await appendFile(file, "done\n", { mode: 0o600 });
}
