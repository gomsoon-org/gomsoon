import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { teamVault } from "./vault.js";

describe("the daemon's team vault", () => {
  it("opens saved text on restart, using fresh randomness for each write", () => {
    const key = randomBytes(32);
    const first = teamVault(key);
    const next = teamVault(Buffer.from(key));
    expect(first.isEncryptionAvailable()).toBe(true);
    for (const text of ["", "member 🔑\nprivate link"]) {
      const bytes = first.encryptString(text);
      expect(bytes).not.toEqual(first.encryptString(text));
      if (text) expect(bytes.includes(text)).toBe(false);
      expect(next.decryptString(bytes)).toBe(text);
    }
  });

  it("rejects malformed keys, another vault's files, and damaged records", () => {
    expect(() => teamVault(randomBytes(31))).toThrow();
    const vault = teamVault(randomBytes(32));
    const bytes = vault.encryptString("private link");
    expect(() => teamVault(randomBytes(32)).decryptString(bytes)).toThrow();
    expect(() => vault.decryptString(Buffer.alloc(0))).toThrow();
    expect(() => vault.decryptString(bytes.subarray(0, -1))).toThrow();
    for (const index of [0, Math.floor(bytes.length / 2), bytes.length - 1]) {
      const damaged = Buffer.from(bytes);
      damaged[index] ^= 1;
      expect(() => vault.decryptString(damaged)).toThrow();
    }
  });
});
