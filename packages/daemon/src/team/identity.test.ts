import { describe, expect, it } from "vitest";
import { identityKey, ownedIds, type Identity } from "./identity.js";

const a: Identity = { share: "s", member: "a", provider: "codex" };

describe("member identity", () => {
  it("never routes to the host account", () => {
    expect(ownedIds(a, [{ ...a, id: "1", member: "host" }, { ...a, id: "2" }])).toEqual(["2"]);
  });

  it("never takes a row of another share or another provider", () => {
    expect(ownedIds(a, [
      { ...a, id: "1", share: "other" }, { ...a, id: "2", provider: "antigravity" }, { ...a, id: "3" },
    ])).toEqual(["3"]);
  });

  it("owns nothing for an incomplete identity, even against equally incomplete rows", () => {
    const partial = { share: "s", member: "", provider: "codex" };
    expect(ownedIds(partial, [{ ...partial, id: "1" }])).toEqual([]);
  });

  it("gives two identities different keys even when their parts run together", () => {
    expect(identityKey({ share: "ab", member: "c", provider: "codex" }))
      .not.toBe(identityKey({ share: "a", member: "bc", provider: "codex" }));
  });

  it("has no key for a missing or malformed part", () => {
    for (const who of [
      { ...a, member: "" }, { ...a, share: "../s" }, { ...a, provider: undefined as unknown as string },
    ]) {
      expect(() => identityKey(who)).toThrow(/identity/i);
    }
  });
});
