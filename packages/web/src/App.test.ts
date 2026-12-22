import { describe, expect, it } from "vitest";
import { filterSettings } from "./App";

describe("@gomsoon/web settings search", () => {
  it("filters settings by label, section, and description", () => {
    const relayHits = filterSettings("relay");
    expect(relayHits.map((i) => i.id)).toEqual(["remote.relay"]);

    const cliHits = filterSettings("claude");
    expect(cliHits.map((i) => i.id)).toEqual(["providers.models", "providers.import"]);

    expect(filterSettings("")).toHaveLength(4);
  });
});
