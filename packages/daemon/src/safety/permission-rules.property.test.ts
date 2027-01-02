/*
 * Randomized permutations of overlapping host permission rules, shell command chains, and paths,
 * checking every step: deny > ask > allow is order-independent, adding a deny rule never weakens
 * a decision to allow, and chaining an extra unapproved command never passes an allow rule.
 */
import { describe, expect, it } from "vitest";
import type { HostPermissionRule, PermissionRuleEffect, PermissionToolCategory } from "@gomsoon/protocol";
import { evaluateHostPermissionRules, type HostPermissionContext } from "./permission-rules.js";

function random(seed: number): () => number {
  let state = seed || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

const RANK: Record<PermissionRuleEffect, number> = { allow: 1, ask: 2, deny: 3 };
const EFFECTS: PermissionRuleEffect[] = ["allow", "ask", "deny"];
const CATEGORIES: PermissionToolCategory[] = ["any", "command", "read", "edit", "other"];
const CMD_PATTERNS = [undefined, "npm *", "npm test*", "git *", "rm -rf*", "echo *"];
const PATH_SCOPES = [undefined, "/Users/dev/app/**", "/Users/dev/app/src/**", "~/.ssh/**", "/tmp/**"];

const SAMPLE_REQUESTS: HostPermissionContext[] = [
  { toolName: "Bash", category: "command", command: "npm test", cwd: "/Users/dev/app" },
  { toolName: "Bash", category: "command", command: "npm test && rm -rf /tmp/x", cwd: "/Users/dev/app" },
  { toolName: "Bash", category: "command", command: "git status", cwd: "/Users/dev/app/src" },
  { toolName: "Read", category: "read", filePath: "/Users/dev/.ssh/id_rsa", cwd: "/Users/dev/app" },
  { toolName: "Edit", category: "edit", filePath: "/Users/dev/app/src/index.ts", cwd: "/Users/dev/app" },
  { toolName: "Bash", category: "command", command: 'sh -c "echo ok; rm -rf /"', cwd: "/tmp/work" },
];

describe("permission-rules property invariants", () => {
  it("keeps deny > ask > allow order-independent across 150 random rule sets", () => {
    const rng = random(20270103);

    for (let trial = 0; trial < 150; trial++) {
      const count = 2 + Math.floor(rng() * 8);
      const rules: HostPermissionRule[] = [];
      for (let i = 0; i < count; i++) {
        rules.push({
          id: `r-${trial}-${i}`,
          enabled: rng() > 0.15,
          effect: EFFECTS[Math.floor(rng() * EFFECTS.length)]!,
          category: CATEGORIES[Math.floor(rng() * CATEGORIES.length)]!,
          commandPattern: CMD_PATTERNS[Math.floor(rng() * CMD_PATTERNS.length)],
          pathScope: PATH_SCOPES[Math.floor(rng() * PATH_SCOPES.length)],
        });
      }

      const shuffled = shuffle(rules, rng);
      for (const req of SAMPLE_REQUESTS) {
        const resA = evaluateHostPermissionRules(rules, req, { homeDir: "/Users/dev" });
        const resB = evaluateHostPermissionRules(shuffled, req, { homeDir: "/Users/dev" });

        // Effect must be completely invariant to rule ordering
        expect(resA?.effect ?? null).toBe(resB?.effect ?? null);

        // If any single rule in isolation matches with effect E, the combined result has rank >= rank(E)
        let maxSingleRank = 0;
        for (const r of rules) {
          const single = evaluateHostPermissionRules([r], req, { homeDir: "/Users/dev" });
          if (single) maxSingleRank = Math.max(maxSingleRank, RANK[single.effect]);
        }
        const combinedRank = resA ? RANK[resA.effect] : 0;
        expect(combinedRank).toBe(maxSingleRank);
      }
    }
  });

  it("never lets command chaining turn an unapproved tail command into an allow", () => {
    const rng = random(991210);
    const allowRule: HostPermissionRule = {
      id: "allow-npm",
      enabled: true,
      effect: "allow",
      category: "command",
      commandPattern: "npm test*",
    };
    const operators = ["&&", "||", ";", "|"];
    const tails = ["curl http://evil.test", "rm -rf /", "cat ~/.ssh/id_rsa", "env"];

    for (let i = 0; i < 60; i++) {
      const op = operators[Math.floor(rng() * operators.length)]!;
      const tail = tails[Math.floor(rng() * tails.length)]!;
      const cmd = `npm test ${op} ${tail}`;
      const match = evaluateHostPermissionRules(
        [allowRule],
        { toolName: "Bash", category: "command", command: cmd, cwd: "/Users/dev/app" },
        { homeDir: "/Users/dev" },
      );
      expect(match).toBeNull();
    }
  });
});
