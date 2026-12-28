import { isBuiltinProvider, type ChatSessionProvider, type ProviderId } from "@gomsoon/protocol";

const PROVIDER_LABELS: Record<ProviderId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
};

/** Names the host gave its own agents. Their IDs are unique, so hosts cannot mix them up. */
const hostNames = new Map<string, string>();

/** Keeps the names in a provider or agent list, before anything renders from it. */
export function rememberProviderNames(
  entries: readonly { provider: string; displayName?: string }[],
): void {
  for (const { provider, displayName } of entries) {
    // A paired Mac's list is not checked field by field.
    const name = typeof displayName === "string" ? displayName.trim() : "";
    if (name && !isBuiltinProvider(provider)) hostNames.set(provider, name);
  }
}

export function providerName(id: ChatSessionProvider): string {
  if (isBuiltinProvider(id)) return PROVIDER_LABELS[id];
  return hostNames.get(id) ?? (id.startsWith("acp-") ? "Custom agent" : id);
}
