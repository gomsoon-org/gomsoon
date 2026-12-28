import { isBuiltinProvider, type ChatSessionProvider, type ProviderId } from "@gomsoon/protocol";

const PROVIDER_LABELS: Record<ProviderId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  antigravity: "Antigravity",
};

export function providerName(id: ChatSessionProvider): string {
  return isBuiltinProvider(id) ? PROVIDER_LABELS[id] : id;
}
