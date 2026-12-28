import { expect, it } from "vitest";
import { providerName, rememberProviderNames } from "./provider-labels";

it("names a custom agent as the host does, and never shows its generated ID", () => {
  expect(providerName("acp-0b6f")).toBe("Custom agent");
  rememberProviderNames([{ provider: "acp-0b6f", displayName: "Local agent" }]);
  expect(providerName("acp-0b6f")).toBe("Local agent");
  // A later list without names, from an older daemon, does not erase it.
  rememberProviderNames([{ provider: "acp-0b6f" }]);
  expect(providerName("acp-0b6f")).toBe("Local agent");
});

it("keeps built-in names and other extension IDs", () => {
  rememberProviderNames([{ provider: "claude", displayName: "Something else" }]);
  expect(providerName("claude")).toBe("Claude Code");
  expect(providerName("custom-cli")).toBe("custom-cli");
});
