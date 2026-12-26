/** Which connections a shared run may make. Pure decisions, enforced by egress.ts. */
import { BlockList, isIP } from "node:net";
import type { ChatSessionProvider } from "@gomsoon/protocol";

export type NetworkKind = "provider" | "install" | "command";
export type NetworkTarget = "provider" | "registry" | "private" | "other";

export const registryOrigin = "https://registry.npmjs.org";

/** Sign-in and model hosts for a personal subscription. API key hosts stay closed. */
export const providerOrigins: Record<ChatSessionProvider, readonly string[]> = {
  claude: ["https://api.anthropic.com", "https://claude.ai", "https://platform.claude.com"],
  codex: ["https://auth.openai.com", "https://chatgpt.com"],
  gemini: [
    "https://accounts.google.com", "https://oauth2.googleapis.com", "https://www.googleapis.com",
    "https://cloudcode-pa.googleapis.com",
  ],
  antigravity: [
    "https://accounts.google.com", "https://oauth2.googleapis.com", "https://www.googleapis.com",
    "https://antigravity.google", "https://cloudcode-pa.googleapis.com",
    "https://daily-cloudcode-pa.googleapis.com", "https://aicode.googleapis.com",
  ],
};

export function decideNetwork(kind: NetworkKind, target: NetworkTarget, approved: boolean): "allow" | "deny" | "ask" {
  if (target === "private") return "deny";
  if (kind === "provider") return target === "provider" ? "allow" : "deny";
  if (kind === "install") return target === "registry" ? "allow" : "deny";
  if (kind !== "command") return "deny";
  return approved ? "allow" : "ask";
}

const reserved = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) reserved.addSubnet(network, prefix, "ipv4");

// Only global unicast IPv6 is public, minus the ranges inside it that tunnel elsewhere.
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const reserved6 = new BlockList();
for (const [network, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  reserved6.addSubnet(network, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  if (address.includes("%")) return false;
  const family = isIP(address);
  if (family === 4) return !reserved.check(address, "ipv4");
  return family === 6 && global6.check(address, "ipv6") && !reserved6.check(address, "ipv6");
}
