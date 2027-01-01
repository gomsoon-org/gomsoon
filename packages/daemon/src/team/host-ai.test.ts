import { expect, it } from "vitest";
import { ProviderAccountSchema, type ProviderAccount } from "@gomsoon/protocol";
import { availableAccounts, publicCatalog } from "./host-ai.js";

import { validateChoice } from "./turns.js";
const now = new Date().toISOString();
const account = (id: string): ProviderAccount => ProviderAccountSchema.parse({
  id, provider: "codex", label: id, kind: "isolated", createdAt: now, updatedAt: now,
});
it("uses workspace order, excludes disabled accounts and respects pinned cooldowns", () => {
  const pool = { accounts: [account("work"), account("personal")], workspaceOrders: { repo: ["personal", "work"] },
    policy: { autoFallbackEnabled: false, waitOnAllExhaustedEnabled: true, prioritizeEarliestWeeklyReset: false } };
  expect(availableAccounts(pool, "repo").map(a => a.id)).toEqual(["personal"]);
  expect(availableAccounts(pool, "other").map(a => a.id)).toEqual(["work"]);
  pool.accounts[1]!.status = "cooldown";
  pool.accounts[1]!.cooldownUntil = "2099-01-01T00:00:00Z";
  expect(availableAccounts(pool, "repo")).toEqual([]);
  pool.policy.autoFallbackEnabled = true;
  expect(availableAccounts(pool, "repo").map(a => a.id)).toEqual(["work"]);
  pool.accounts[0]!.enabled = false;
  expect(availableAccounts(pool, "repo")).toEqual([]);
});

it("only sends usable model choices and checks effort against the selected model", () => {
  const catalog = publicCatalog({ provider:"codex", enabled:true, available:true, binaryPath:"/private/bin",
    discoveredAt:now, accessModes:["ask"], models:[{provider:"codex", id:"model", label:"Model", isDefault:true,
      description:"private", reasoningLevels:["medium"], supportsReasoningEffort:true}] })!;
  expect(JSON.stringify(catalog)).not.toContain("private");
  expect(() => validateChoice([catalog], "codex", "model", "medium", "ask")).not.toThrow();
  for (const args of [["model","high","ask"],["unknown","medium","ask"],["model","medium","full"]] as const)
    expect(() => validateChoice([catalog], "codex", args[0], args[1], args[2])).toThrow("unsupported");
});

it("hides the picker when a pinned account needs login and never reuses a disabled account", async () => {
  const {hostRuntime} = await import("./host-ai.js");
  const pinned = account("work");
  pinned.status = "reauth_required";
  const runtime = hostRuntime({
    pool: () => ({accounts:[account("other"),pinned], workspaceOrders:{project:["work","other"]},
      policy:{autoFallbackEnabled:false,waitOnAllExhaustedEnabled:true,prioritizeEarliestWeeklyReset:false}}),
    launch: async () => { throw new Error("unexpected launch"); },
    discover: async () => { throw new Error("unexpected model discovery"); },
  }, () => "project");
  expect(await runtime.catalogs("demo")).toEqual([]);
});
