import { describe, expect, it } from "vitest";
import {
  buildCommonUserPathEntries,
  extractSentinelPath,
  mergeGuiProcessPath,
  PATH_SENTINEL_END,
  PATH_SENTINEL_START,
} from "./path-hydrate.js";

describe("desktop GUI PATH hydration", () => {
  it("extracts PATH cleanly even when shell rc emits MOTD or banner noise", () => {
    const noisy = `Welcome to zsh!\nSome warning\n${PATH_SENTINEL_START}/opt/homebrew/bin:/Users/dev/.nvm/versions/node/v22/bin:/usr/bin${PATH_SENTINEL_END}\nBye\n`;
    expect(extractSentinelPath(noisy)).toBe(
      "/opt/homebrew/bin:/Users/dev/.nvm/versions/node/v22/bin:/usr/bin",
    );
    expect(extractSentinelPath("no markers here")).toBeNull();
  });

  it("prepends login shell and user toolchain bins ahead of Finder's /usr/bin without duplicates", () => {
    const merged = mergeGuiProcessPath({
      existingPath: "/usr/bin:/bin:/usr/sbin:/sbin",
      shellPath: "/Users/dev/.nvm/versions/node/v22/bin:/opt/homebrew/bin:/usr/bin",
      fallbackDirs: buildCommonUserPathEntries("/Users/dev"),
      sep: ":",
    });
    const parts = merged.split(":");
    expect(parts[0]).toBe("/Users/dev/.nvm/versions/node/v22/bin");
    expect(parts.indexOf("/opt/homebrew/bin")).toBeLessThan(parts.indexOf("/usr/bin"));
    expect(parts.indexOf("/Users/dev/.volta/bin")).toBeLessThan(parts.indexOf("/usr/bin"));
    expect(parts.indexOf("/Users/dev/.local/share/mise/shims")).toBeLessThan(parts.indexOf("/usr/bin"));
    expect(parts.filter((p) => p === "/usr/bin")).toHaveLength(1);
    expect(parts.every((p) => !p.includes("\n"))).toBe(true);
  });
});
