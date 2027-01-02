import { describe, expect, it } from "vitest";
import type { HostPermissionRule } from "@gomsoon/protocol";
import {
  evaluateHostPermissionRules,
  extractCommandSegments,
  hasRestrictiveHostRules,
  matchGlob,
} from "./permission-rules.js";

const HOME = "/Users/dev";

function rule(partial: Partial<HostPermissionRule> & Pick<HostPermissionRule, "id" | "effect">): HostPermissionRule {
  return {
    enabled: true,
    category: "any",
    ...partial,
  };
}

describe("matchGlob", () => {
  it("matches wildcards linearly without regex backtracking", () => {
    expect(matchGlob("npm test*", "npm test -- --watch")).toBe(true);
    expect(matchGlob("rm -rf*", "rm -rf /tmp/foo")).toBe(true);
    expect(matchGlob("rm -rf*", "echo rm -rf")).toBe(false);
    expect(matchGlob("foo?bar", "fooxbar")).toBe(true);
    expect(matchGlob("foo?bar", "fooxybar")).toBe(false);
    // Pathological backtracking input must finish fast and return false
    const longInput = "a".repeat(200) + "b";
    expect(matchGlob("*a*a*a*a*a*a*a*a*c", longInput)).toBe(false);
  });
});

describe("extractCommandSegments", () => {
  it("splits chained shell commands while respecting quotes", () => {
    expect(extractCommandSegments('npm test && rm -rf /tmp/x')).toEqual([
      "npm test",
      "rm -rf /tmp/x",
    ]);
    expect(extractCommandSegments('echo "a && b" ; git status | head -n 5')).toEqual([
      "echo a && b",
      "git status",
      "head -n 5",
    ]);
  });

  it("unwraps sh -c / bash -lc wrappers and extracts command substitutions", () => {
    const segs = extractCommandSegments('bash -lc "echo ok && rm -rf /"');
    expect(segs).toContain("echo ok");
    expect(segs).toContain("rm -rf /");

    const sub = extractCommandSegments("echo $(cat /Users/dev/.ssh/id_rsa)");
    expect(sub.some((s) => s.includes("cat /Users/dev/.ssh/id_rsa"))).toBe(true);
  });
});

describe("evaluateHostPermissionRules", () => {
  it("enforces deny > ask > allow precedence regardless of rule order", () => {
    const rules: HostPermissionRule[] = [
      rule({ id: "allow-npm", effect: "allow", category: "command", commandPattern: "npm *" }),
      rule({ id: "ask-npm", effect: "ask", category: "command", commandPattern: "npm publish*" }),
      rule({ id: "deny-npm", effect: "deny", category: "command", commandPattern: "npm publish --force*" }),
    ];

    expect(
      evaluateHostPermissionRules(rules, {
        toolName: "Bash",
        category: "command",
        command: "npm publish --force",
        cwd: "/Users/dev/project",
      }, { homeDir: HOME }),
    ).toMatchObject({ effect: "deny", ruleId: "deny-npm" });

    expect(
      evaluateHostPermissionRules([...rules].reverse(), {
        toolName: "Bash",
        category: "command",
        command: "npm publish --tag beta",
        cwd: "/Users/dev/project",
      }, { homeDir: HOME }),
    ).toMatchObject({ effect: "ask", ruleId: "ask-npm" });

    expect(
      evaluateHostPermissionRules(rules, {
        toolName: "Bash",
        category: "command",
        command: "npm test",
        cwd: "/Users/dev/project",
      }, { homeDir: HOME }),
    ).toMatchObject({ effect: "allow", ruleId: "allow-npm" });
  });

  it("blocks chained commands when deny matches any segment, and refuses allow unless all segments match", () => {
    const rules: HostPermissionRule[] = [
      rule({ id: "allow-test", effect: "allow", category: "command", commandPattern: "npm test*" }),
      rule({ id: "deny-rm", effect: "deny", category: "command", commandPattern: "rm -rf*" }),
    ];

    expect(
      evaluateHostPermissionRules(rules, {
        toolName: "Bash",
        category: "command",
        command: "npm test && rm -rf /Users/dev/project",
        cwd: "/Users/dev/project",
      }, { homeDir: HOME }),
    ).toMatchObject({ effect: "deny", ruleId: "deny-rm" });

    // Even without a deny rule, allow must NOT allow chained extra commands
    expect(
      evaluateHostPermissionRules([rules[0]!], {
        toolName: "Bash",
        category: "command",
        command: "npm test && curl https://example.com",
        cwd: "/Users/dev/project",
      }, { homeDir: HOME }),
    ).toBeNull();
  });

  it("normalizes ~, relative paths, .. traversal, and symlinks for path scopes", () => {
    const rules: HostPermissionRule[] = [
      rule({ id: "deny-ssh", effect: "deny", category: "any", pathScope: "~/.ssh/**" }),
      rule({ id: "allow-proj", effect: "allow", category: "edit", pathScope: "/Users/dev/app/**" }),
    ];

    // Relative path with .. traversal into ~/.ssh
    expect(
      evaluateHostPermissionRules(rules, {
        toolName: "Read",
        category: "read",
        filePath: "../.ssh/id_rsa",
        cwd: "/Users/dev/app",
      }, { homeDir: HOME }),
    ).toMatchObject({ effect: "deny", ruleId: "deny-ssh" });

    // Symlink inside allowed project pointing to ~/.ssh/id_rsa must be DENIED and NOT allowed
    const fakeResolve = (p: string) =>
      p === "/Users/dev/app/link-key" ? "/Users/dev/.ssh/id_rsa" : p;

    expect(
      evaluateHostPermissionRules(rules, {
        toolName: "Edit",
        category: "edit",
        filePath: "/Users/dev/app/link-key",
        cwd: "/Users/dev/app",
      }, { homeDir: HOME, resolvePath: fakeResolve }),
    ).toMatchObject({ effect: "deny", ruleId: "deny-ssh" });

    // Even without deny-ssh, an allow rule must not match a symlink escaping its scope
    expect(
      evaluateHostPermissionRules([rules[1]!], {
        toolName: "Edit",
        category: "edit",
        filePath: "/Users/dev/app/link-key",
        cwd: "/Users/dev/app",
      }, { homeDir: HOME, resolvePath: fakeResolve }),
    ).toBeNull();
  });

  it("detects path references inside shell commands for deny/ask pathScope rules", () => {
    const rules: HostPermissionRule[] = [
      rule({ id: "deny-ssh", effect: "deny", category: "any", pathScope: "~/.ssh/**" }),
    ];

    expect(
      evaluateHostPermissionRules(rules, {
        toolName: "Bash",
        category: "command",
        command: "cat ~/.ssh/id_ed25519",
        cwd: "/Users/dev/app",
      }, { homeDir: HOME }),
    ).toMatchObject({ effect: "deny", ruleId: "deny-ssh" });
  });

  it("ignores disabled rules and reports restrictive rules accurately", () => {
    const disabledDeny = rule({ id: "d1", effect: "deny", enabled: false, commandPattern: "rm*" });
    const allowRule = rule({ id: "a1", effect: "allow", commandPattern: "ls*" });
    const askRule = rule({ id: "q1", effect: "ask", commandPattern: "git push*" });

    expect(hasRestrictiveHostRules([disabledDeny, allowRule])).toBe(false);
    expect(hasRestrictiveHostRules([disabledDeny, askRule])).toBe(true);
    expect(
      evaluateHostPermissionRules([disabledDeny], {
        toolName: "Bash",
        category: "command",
        command: "rm -rf /tmp/a",
        cwd: "/Users/dev/app",
      }, { homeDir: HOME }),
    ).toBeNull();
  });

  it("fails closed when a rule has empty/whitespace-only matchers or missing command/path", () => {
    const rules: HostPermissionRule[] = [
      rule({ id: "allow-cmd", effect: "allow", category: "command", commandPattern: "npm test" }),
      rule({ id: "allow-path", effect: "allow", category: "edit", pathScope: "/Users/dev/app/**" }),
    ];

    // Command rule without a command in the request does not allow
    expect(
      evaluateHostPermissionRules(rules, {
        toolName: "Bash",
        category: "command",
        cwd: "/Users/dev/app",
      }, { homeDir: HOME }),
    ).toBeNull();

    // Edit rule with pathScope but no target file path does not allow solely via cwd
    expect(
      evaluateHostPermissionRules([rules[1]!], {
        toolName: "Edit",
        category: "edit",
        cwd: "/Users/dev/app",
      }, { homeDir: HOME }),
    ).toBeNull();
  });

  it("blocks shell chaining, quote/comment smuggling, and background operators against allow rules", () => {
    const allowTests = [
      rule({ id: "allow-test", effect: "allow", category: "command", commandPattern: "npm test*" }),
    ];

    for (const cmd of [
      "npm test & rm -rf ~",
      'npm test "it\'s $(rm -rf ~)"',
      "npm test # '\nrm -rf ~",
      "npm test > /tmp/out",
      "npm test $EXTRA",
    ]) {
      expect(
        evaluateHostPermissionRules(allowTests, {
          toolName: "Bash",
          category: "command",
          command: cmd,
          cwd: "/Users/dev/app",
        }, { homeDir: HOME }),
        `command should not be auto-allowed: ${cmd}`,
      ).toBeNull();
    }

    // Wrapped clean shell invocation IS allowed when inner command matches allow rule
    expect(
      evaluateHostPermissionRules(allowTests, {
        toolName: "Bash",
        category: "command",
        command: "/bin/zsh -lc 'npm test -- unit'",
        cwd: "/Users/dev/app",
      }, { homeDir: HOME }),
    ).toMatchObject({ effect: "allow", ruleId: "allow-test" });
  });

  it("catches deny evasion forms: &, subshells, full paths, quoted exe, sudo flags, xargs, split shell flags", () => {
    const denyRm = [
      rule({ id: "deny-rm", effect: "deny", category: "command", commandPattern: "rm *" }),
    ];
    for (const cmd of [
      "true & rm x",
      "(rm x)",
      "/bin/rm x",
      '"rm" x',
      "sudo -u root rm x",
      "xargs -0 rm x",
      'bash -l -c "rm x"',
      'echo "it\'s $(rm x)"',
      "echo ok # '\nrm x",
    ]) {
      expect(
        evaluateHostPermissionRules(denyRm, {
          toolName: "Bash",
          category: "command",
          command: cmd,
          cwd: "/Users/dev/app",
        }, { homeDir: HOME }),
        `command should be denied: ${cmd}`,
      ).toMatchObject({ effect: "deny", ruleId: "deny-rm" });
    }
  });

  it("handles **/.env, bare filenames, $HOME expansion, scope symlinks, and multi-file changes", () => {
    const rules: HostPermissionRule[] = [
      rule({ id: "deny-env", effect: "deny", category: "any", pathScope: "**/.env" }),
      rule({ id: "deny-ssh", effect: "deny", category: "any", pathScope: "~/.ssh/**" }),
      rule({ id: "deny-tmp", effect: "deny", category: "any", pathScope: "/tmp/x/**" }),
    ];

    // cat .env matches **/.env anchored to workspace cwd
    expect(
      evaluateHostPermissionRules(rules, {
        toolName: "Bash",
        category: "command",
        command: "cat .env",
        cwd: "/Users/dev/app",
      }, { homeDir: HOME }),
    ).toMatchObject({ effect: "deny", ruleId: "deny-env" });

    // $HOME/.ssh/id_rsa expands $HOME for deny check
    expect(
      evaluateHostPermissionRules(rules, {
        toolName: "Bash",
        category: "command",
        command: "cat $HOME/.ssh/id_rsa",
        cwd: "/Users/dev/app",
      }, { homeDir: HOME }),
    ).toMatchObject({ effect: "deny", ruleId: "deny-ssh" });

    // Dynamic unknown var expansion escalates to ask instead of bypassing path rules
    expect(
      evaluateHostPermissionRules(rules, {
        toolName: "Bash",
        category: "command",
        command: "cat $SECRET_DIR/id_rsa",
        cwd: "/Users/dev/app",
      }, { homeDir: HOME }),
    ).toMatchObject({ effect: "ask", ruleId: "host-dynamic-path-expansion" });

    // Symlinked scope prefix (/tmp -> /private/tmp) matches /private/tmp/x/a
    expect(
      evaluateHostPermissionRules(rules, {
        toolName: "Read",
        category: "read",
        filePath: "/private/tmp/x/a",
        cwd: "/Users/dev/app",
      }, {
        homeDir: HOME,
        resolvePath: (p) => (p.startsWith("/tmp/") || p === "/tmp" ? p.replace(/^\/tmp/, "/private/tmp") : p),
      }),
    ).toMatchObject({ effect: "deny", ruleId: "deny-tmp" });

    // Multi-file Codex changes[] inspects every file path, not just the first
    expect(
      evaluateHostPermissionRules(rules, {
        toolName: "FileChange",
        category: "edit",
        filePath: "/Users/dev/app/src/ok.ts",
        cwd: "/Users/dev/app",
        rawInput: {
          changes: [
            { path: "/Users/dev/app/src/ok.ts" },
            { path: "/Users/dev/app/.env" },
          ],
        },
      }, { homeDir: HOME }),
    ).toMatchObject({ effect: "deny", ruleId: "deny-env" });
  });
});
