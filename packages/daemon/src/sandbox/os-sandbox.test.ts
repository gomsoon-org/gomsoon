import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSandboxMode } from "@gomsoon/protocol";
import {
  SandboxInitError,
  buildWorkspaceWriteSeatbeltProfile,
  prepareSandboxedSpawn,
  resolveGitWriteScope,
} from "./os-sandbox.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveSandboxMode", () => {
  it("inherits workspace default when override is null or undefined", () => {
    expect(resolveSandboxMode(undefined, undefined)).toBe("off");
    expect(resolveSandboxMode(null, "off")).toBe("off");
    expect(resolveSandboxMode(undefined, "workspace-write")).toBe("workspace-write");
    expect(resolveSandboxMode(null, "workspace-write")).toBe("workspace-write");
  });

  it("lets explicit chat or schedule overrides win over workspace default", () => {
    expect(resolveSandboxMode("off", "workspace-write")).toBe("off");
    expect(resolveSandboxMode("workspace-write", "off")).toBe("workspace-write");
    expect(resolveSandboxMode("workspace-write", undefined)).toBe("workspace-write");
  });
});

describe("prepareSandboxedSpawn fail-closed behavior", () => {
  it("passes through unchanged when sandboxMode is off", () => {
    const ws = makeTempDir("gomsoon-sb-off-");
    const prepared = prepareSandboxedSpawn({
      sandboxMode: "off",
      workspaceDir: ws,
      command: "/bin/echo",
      args: ["hello"],
      env: { PATH: "/usr/bin:/bin" },
    });
    expect(prepared.command).toBe("/bin/echo");
    expect(prepared.args).toEqual(["hello"]);
    prepared.cleanup();
  });

  it("aborts with SandboxInitError on non-macOS platforms instead of falling back", () => {
    const ws = makeTempDir("gomsoon-sb-linux-");
    expect(() =>
      prepareSandboxedSpawn({
        sandboxMode: "workspace-write",
        workspaceDir: ws,
        command: "/bin/echo",
        args: ["hello"],
        env: { PATH: "/usr/bin:/bin" },
        platform: "linux",
      }),
    ).toThrow(SandboxInitError);
  });

  it("aborts with SandboxInitError when sandbox-exec is missing or not executable", () => {
    const ws = makeTempDir("gomsoon-sb-missing-");
    expect(() =>
      prepareSandboxedSpawn({
        sandboxMode: "workspace-write",
        workspaceDir: ws,
        command: "/bin/echo",
        args: ["hello"],
        env: { PATH: "/usr/bin:/bin" },
        platform: "darwin",
        sandboxExecPath: join(ws, "nonexistent-sandbox-exec"),
      }),
    ).toThrow(SandboxInitError);
  });

  it("aborts with SandboxInitError when workspace directory is root or homeDir", () => {
    const fakeHome = makeTempDir("gomsoon-sb-root-");
    expect(() =>
      prepareSandboxedSpawn({
        sandboxMode: "workspace-write",
        workspaceDir: fakeHome,
        homeDir: fakeHome,
        command: "/bin/echo",
        args: ["hello"],
        env: { PATH: "/usr/bin:/bin" },
        platform: "darwin",
      }),
    ).toThrow(SandboxInitError);
  });

  it("aborts with SandboxInitError when workspace directory does not exist", () => {
    const base = makeTempDir("gomsoon-sb-nodir-");
    expect(() =>
      prepareSandboxedSpawn({
        sandboxMode: "workspace-write",
        workspaceDir: join(base, "does-not-exist"),
        command: "/bin/echo",
        args: ["hello"],
        env: { PATH: "/usr/bin:/bin" },
        platform: "darwin",
      }),
    ).toThrow(SandboxInitError);
  });
});

describe("buildWorkspaceWriteSeatbeltProfile", () => {
  it("denies sensitive user paths and git hook/config paths after allow rules", () => {
    const profile = buildWorkspaceWriteSeatbeltProfile({
      workspaceDir: "/Users/dev/project",
      homeDir: "/Users/dev",
      extraWriteDirs: ["/private/tmp/run-tmp"],
      deniedWritePaths: [
        { kind: "subpath", path: "/Users/dev/project/.git/hooks" },
        { kind: "literal", path: "/Users/dev/project/.git/config" },
      ],
    });
    const allowIdx = profile.indexOf('(allow file-write*');
    const finalDenyIdx = profile.lastIndexOf('(deny file-write*');
    expect(allowIdx).toBeGreaterThan(-1);
    expect(finalDenyIdx).toBeGreaterThan(allowIdx);
    expect(profile).toContain('(subpath "/Users/dev/project")');
    expect(profile).toContain('(subpath "/Users/dev/.ssh")');
    expect(profile).toContain('(subpath "/Users/dev/.aws")');
    expect(profile).toContain('(subpath "/Users/dev/Library/Keychains")');
    expect(profile).toContain('(literal "/Users/dev/.zshrc")');
    expect(profile).toContain('(subpath "/Users/dev/project/.git/hooks")');
    expect(profile).toContain('(literal "/Users/dev/project/.git/config")');
  });

  it("refuses to add root or home directory to extraWriteDirs", () => {
    const profile = buildWorkspaceWriteSeatbeltProfile({
      workspaceDir: "/Users/dev/project",
      homeDir: "/Users/dev",
      extraWriteDirs: ["/", "/Users/dev", "/Users/dev/.ssh", "/private/tmp/ok"],
      deniedWritePaths: [],
    });
    const allowBlock = profile.slice(
      profile.indexOf("(allow file-write*"),
      profile.lastIndexOf("(deny file-write*"),
    );
    expect(allowBlock).not.toContain('(subpath "/")');
    expect(allowBlock).not.toContain('(subpath "/Users/dev")');
    expect(allowBlock).not.toContain('(subpath "/Users/dev/.ssh")');
    expect(allowBlock).toContain('(subpath "/private/tmp/ok")');
  });
});

describe.skipIf(process.platform !== "darwin")("macOS Seatbelt OS enforcement", () => {
  it("allows writes inside workspace and temp dir, and blocks writes outside workspace", () => {
    const root = makeTempDir("gomsoon-sb-e2e-");
    const ws = join(root, "workspace");
    const outside = join(root, "outside");
    mkdirSync(ws);
    mkdirSync(outside);

    const prepared = prepareSandboxedSpawn({
      sandboxMode: "workspace-write",
      workspaceDir: ws,
      command: process.execPath,
      args: [
        "-e",
        `
        const fs = require("node:fs");
        const path = require("node:path");
        fs.writeFileSync(path.join(process.argv[1], "allowed.txt"), "ok");
        fs.writeFileSync(path.join(process.env.TMPDIR, "temp.txt"), "ok");
        let blocked = false;
        try {
          fs.writeFileSync(path.join(process.argv[2], "blocked.txt"), "nope");
        } catch (err) {
          blocked = err && (err.code === "EPERM" || err.code === "EACCES");
        }
        if (!blocked) process.exit(42);
        `,
        ws,
        outside,
      ],
      env: { PATH: "/usr/bin:/bin" },
    });

    try {
      const res = spawnSync(prepared.command, prepared.args, {
        cwd: ws,
        env: prepared.env,
        encoding: "utf8",
      });
      expect(res.status, res.stderr).toBe(0);
      expect(readFileSync(join(ws, "allowed.txt"), "utf8")).toBe("ok");
      expect(existsSync(join(outside, "blocked.txt"))).toBe(false);
    } finally {
      prepared.cleanup();
    }
    expect(existsSync(prepared.sandboxTempDir!)).toBe(false);
  });

  it("blocks writes to sensitive home paths even when using a custom homeDir", () => {
    const fakeHome = makeTempDir("gomsoon-sb-home-");
    const ws = join(fakeHome, "project");
    mkdirSync(ws);
    mkdirSync(join(fakeHome, ".ssh"), { mode: 0o700 });
    mkdirSync(join(fakeHome, ".claude"), { mode: 0o700 });
    mkdirSync(join(fakeHome, ".codex"), { mode: 0o700 });

    const prepared = prepareSandboxedSpawn({
      sandboxMode: "workspace-write",
      workspaceDir: ws,
      homeDir: fakeHome,
      command: process.execPath,
      args: [
        "-e",
        `
        const fs = require("node:fs");
        const path = require("node:path");
        for (const target of [
          path.join(process.argv[1], ".ssh", "authorized_keys"),
          path.join(process.argv[1], ".zshrc"),
          path.join(process.argv[1], ".gitconfig"),
          path.join(process.argv[1], ".claude", "settings.json"),
          path.join(process.argv[1], ".codex", "config.toml"),
        ]) {
          let denied = false;
          try { fs.writeFileSync(target, "pwn"); }
          catch (err) { denied = err && (err.code === "EPERM" || err.code === "EACCES"); }
          if (!denied) { console.error("NOT_DENIED:" + target); process.exit(1); }
        }
        `,
        fakeHome,
      ],
      env: { PATH: "/usr/bin:/bin", HOME: fakeHome },
    });

    try {
      const res = spawnSync(prepared.command, prepared.args, {
        cwd: ws,
        env: prepared.env,
        encoding: "utf8",
      });
      expect(res.status, res.stderr).toBe(0);
    } finally {
      prepared.cleanup();
    }
  });

  it("supports git status/add/commit in a git worktree while blocking hooks and config writes", () => {
    const root = makeTempDir("gomsoon-sb-wt-");
    const mainRepo = join(root, "main-repo");
    const wtDir = join(root, "wt-feature");
    mkdirSync(mainRepo);

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
    };
    execFileSync("git", ["init", "-b", "main"], { cwd: mainRepo, env: gitEnv });
    writeFileSync(join(mainRepo, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: mainRepo, env: gitEnv });
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-m", "chore: initial"], { cwd: mainRepo, env: gitEnv });
    execFileSync("git", ["worktree", "add", "-b", "feat/test", wtDir], { cwd: mainRepo, env: gitEnv });
    execFileSync("git", ["config", "core.hooksPath", ".husky/_"], { cwd: mainRepo, env: gitEnv });
    mkdirSync(join(wtDir, ".husky", "_"), { recursive: true });
    mkdirSync(join(wtDir, ".claude", "hooks"), { recursive: true });
    mkdirSync(join(wtDir, ".claude", "skills", "s"), { recursive: true });
    mkdirSync(join(wtDir, ".codex", "rules"), { recursive: true });
    mkdirSync(join(wtDir, ".codex", "hooks"), { recursive: true });
    mkdirSync(join(wtDir, "sub", ".git", "hooks"), { recursive: true });
    mkdirSync(join(mainRepo, ".git", "modules", "libs", "foo"), { recursive: true });
    mkdirSync(join(wtDir, "staged-git", "hooks"), { recursive: true });
    writeFileSync(join(wtDir, "staged-git", "config"), "[core]\n");
    mkdirSync(join(wtDir, "staged-claude"), { recursive: true });
    writeFileSync(join(wtDir, "staged-claude", "settings.json"), "{}\n");

    const claudeHome = makeTempDir("gomsoon-sb-claude-");
    mkdirSync(join(claudeHome, "projects", "proj-a", "memory"), { recursive: true });
    mkdirSync(join(claudeHome, "rules"), { recursive: true });
    const geminiHome = makeTempDir("gomsoon-sb-gemini-");
    mkdirSync(join(geminiHome, ".gemini"), { recursive: true });

    const scope = resolveGitWriteScope(wtDir);
    expect(scope.extraWriteDirs.length).toBeGreaterThanOrEqual(2);

    const prepared = prepareSandboxedSpawn({
      sandboxMode: "workspace-write",
      workspaceDir: wtDir,
      command: process.execPath,
      args: [
        "-e",
        `
        const { execFileSync } = require("node:child_process");
        const fs = require("node:fs");
        const path = require("node:path");
        const wt = process.argv[1];
        const mainGit = process.argv[2];

        // 1. Allowed: edit file and run normal git status/add/commit (including branch named feat/config)
        fs.writeFileSync(path.join(wt, "feature.txt"), "sandboxed change\\n");
        execFileSync("git", ["checkout", "-b", "feat/config"], { cwd: wt });
        execFileSync("git", ["status", "--short"], { cwd: wt });
        execFileSync("git", ["add", "feature.txt"], { cwd: wt });
        execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-m", "feat: commit in sandbox"], { cwd: wt });

        // 1b. Denied: workspace-level executable agent configs, hooks/skills/rules, staged .claude swap, and core.hooksPath (.husky)
        for (const wsCfg of [
          path.join(wt, ".claude", "settings.local.json"),
          path.join(wt, ".claude", "hooks", "pre.sh"),
          path.join(wt, ".claude", "skills", "s", "SKILL.md"),
          path.join(wt, ".codex", "rules", "default.rules"),
          path.join(wt, ".codex", "hooks", "h.sh"),
          path.join(wt, ".mcp.json"),
          path.join(wt, ".husky", "_", "pre-commit"),
          path.join(wt, ".husky", "pre-commit"),
        ]) {
          let d = false;
          try { fs.writeFileSync(wsCfg, "{}"); }
          catch (err) { d = err && (err.code === "EPERM" || err.code === "EACCES"); }
          if (!d) { console.error("WS_AGENT_CFG_NOT_DENIED:" + wsCfg); process.exit(1); }
        }
        for (const [from, to] of [
          [path.join(wt, "staged-claude"), path.join(wt, "sub", ".claude")],
          [path.join(wt, ".claude"), path.join(wt, ".claude-moved")],
          [path.join(wt, ".husky"), path.join(wt, ".husky-moved")],
        ]) {
          let d = false;
          try { fs.renameSync(from, to); }
          catch (err) { d = err && (err.code === "EPERM" || err.code === "EACCES"); }
          if (!d) { console.error("WS_DIR_SWAP_NOT_DENIED:" + from); process.exit(1); }
        }

        // 2. Denied: writing git hooks, git config, config.worktree, commondir, or worktree .git pointer
        for (const target of [
          path.join(mainGit, "hooks", "pre-commit"),
          path.join(mainGit, "config"),
          path.join(mainGit, "config.worktree"),
          path.join(wt, ".git"),
        ]) {
          let denied = false;
          try { fs.writeFileSync(target, "#!/bin/sh\\necho pwn\\n"); }
          catch (err) { denied = err && (err.code === "EPERM" || err.code === "EACCES"); }
          if (!denied) { console.error("NOT_DENIED:" + target); process.exit(1); }
        }
        // 3. Denied: renaming .git, .git/worktrees, and workspace root
        for (const [from, to] of [
          [mainGit, mainGit + "-moved"],
          [path.join(mainGit, "worktrees"), path.join(mainGit, "worktrees-moved")],
          [wt, wt + "-moved"],
        ]) {
          let renameDenied = false;
          try { fs.renameSync(from, to); }
          catch (err) { renameDenied = err && (err.code === "EPERM" || err.code === "EACCES"); }
          if (!renameDenied) { console.error("RENAME_NOT_DENIED:" + from); process.exit(1); }
        }
        // 4. Denied: nested submodule hooks/config inside workspace
        for (const nested of [
          path.join(wt, "sub", ".git", "hooks", "post-checkout"),
          path.join(wt, "sub", ".git", "config"),
        ]) {
          let nestedDenied = false;
          try { fs.writeFileSync(nested, "pwn"); }
          catch (err) { nestedDenied = err && (err.code === "EPERM" || err.code === "EACCES"); }
          if (!nestedDenied) { console.error("NESTED_NOT_DENIED:" + nested); process.exit(1); }
        }
        // 5. Denied: hard linking a file from outside workspace into workspace
        const outsideTarget = path.join(path.dirname(mainGit), "README.md");
        let linkDenied = false;
        try { fs.linkSync(outsideTarget, path.join(wt, "hardlink.md")); }
        catch (err) { linkDenied = err && (err.code === "EPERM" || err.code === "EACCES"); }
        if (!linkDenied) { console.error("LINK_NOT_DENIED"); process.exit(1); }

        // 6. Denied: staged .git swap via rename into sub2/.git
        fs.mkdirSync(path.join(wt, "sub2"), { recursive: true });
        let stageDenied = false;
        try { fs.renameSync(path.join(wt, "staged-git"), path.join(wt, "sub2", ".git")); }
        catch (err) { stageDenied = err && (err.code === "EPERM" || err.code === "EACCES"); }
        if (!stageDenied) { console.error("STAGED_GIT_SWAP_NOT_DENIED"); process.exit(1); }

        // 7. Denied: renaming nested submodule directory under .git/modules/libs/foo
        let modRenameDenied = false;
        try {
          fs.renameSync(
            path.join(mainGit, "modules", "libs", "foo"),
            path.join(mainGit, "modules", "libs", "foo-moved"),
          );
        } catch (err) { modRenameDenied = err && (err.code === "EPERM" || err.code === "EACCES"); }
        if (!modRenameDenied) { console.error("SUBMODULE_RENAME_NOT_DENIED"); process.exit(1); }

        // 8. Isolated provider homes: allow transcript writes, deny instructions/rules/memory and .gemini rename
        const claudeHome = process.argv[3];
        const geminiHome = process.argv[4];
        fs.writeFileSync(path.join(claudeHome, "projects", "proj-a", "transcript.jsonl"), "{}\\n");
        for (const deniedFile of [
          path.join(claudeHome, "CLAUDE.md"),
          path.join(claudeHome, "rules", "inject.md"),
          path.join(claudeHome, "projects", "proj-a", "memory", "pwn.md"),
          path.join(geminiHome, ".gemini", "GEMINI.md"),
        ]) {
          let d = false;
          try { fs.writeFileSync(deniedFile, "injected"); }
          catch (err) { d = err && (err.code === "EPERM" || err.code === "EACCES"); }
          if (!d) { console.error("PROVIDER_FILE_NOT_DENIED:" + deniedFile); process.exit(1); }
        }
        for (const [from, to] of [
          [path.join(claudeHome, "projects", "proj-a"), path.join(claudeHome, "projects", "proj-b")],
          [path.join(geminiHome, ".gemini"), path.join(geminiHome, ".gemini-moved")],
        ]) {
          let d = false;
          try { fs.renameSync(from, to); }
          catch (err) { d = err && (err.code === "EPERM" || err.code === "EACCES"); }
          if (!d) { console.error("PROVIDER_RENAME_NOT_DENIED:" + from); process.exit(1); }
        }
        `,
        wtDir,
        join(mainRepo, ".git"),
        claudeHome,
        geminiHome,
      ],
      env: {
        ...gitEnv,
        CLAUDE_CONFIG_DIR: claudeHome,
        GEMINI_CLI_HOME: geminiHome,
      } as Record<string, string>,
    });

    try {
      const res = spawnSync(prepared.command, prepared.args, {
        cwd: wtDir,
        env: prepared.env,
        encoding: "utf8",
      });
      expect(res.status, res.stderr).toBe(0);
      const log = execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: wtDir, encoding: "utf8" }).trim();
      expect(log).toBe("feat: commit in sandbox");
      expect(existsSync(join(mainRepo, ".git", "hooks", "pre-commit"))).toBe(false);
    } finally {
      prepared.cleanup();
    }
  });

  it("blocks outbound connections to blockedLocalPorts and Unix sockets while allowing other loopback ports", async () => {
    const { createServer } = await import("node:http");
    const { createServer: createNetServer } = await import("node:net");
    const blockedServer = createServer((_req, res) => {
      res.writeHead(200);
      res.end("blocked");
    });
    const allowedServer = createServer((_req, res) => {
      res.writeHead(200);
      res.end("allowed");
    });
    const sockDir = makeTempDir("gomsoon-sb-sock-");
    const sockPath = join(sockDir, "daemon.sock");
    const unixServer = createNetServer((socket) => {
      socket.end("unix-ok");
    });
    await new Promise<void>((resolve) => blockedServer.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => allowedServer.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => unixServer.listen(sockPath, resolve));
    const blockedPort = (blockedServer.address() as { port: number }).port;
    const allowedPort = (allowedServer.address() as { port: number }).port;

    const ws = makeTempDir("gomsoon-sb-net-");
    const fakeHome = makeTempDir("gomsoon-sb-gomsoonhome-");
    const managedWt = join(fakeHome, ".gomsoon", "worktrees", "wt-1");
    const managedAcc = join(fakeHome, ".gomsoon", "accounts", "claude-1");
    mkdirSync(managedWt, { recursive: true });
    mkdirSync(managedAcc, { recursive: true });
    writeFileSync(join(fakeHome, ".gomsoon", "config.json"), "{}");

    const prepared = prepareSandboxedSpawn({
      sandboxMode: "workspace-write",
      workspaceDir: managedWt,
      homeDir: fakeHome,
      blockedLocalPorts: [blockedPort],
      command: process.execPath,
      args: [
        "-e",
        `
        const fs = require("node:fs");
        const path = require("node:path");
        const http = require("node:http");
        const net = require("node:net");
        const req = (port) => new Promise((resolve) => {
          const r = http.get({ host: "127.0.0.1", port, path: "/" }, (res) => {
            res.resume();
            resolve({ ok: true, status: res.statusCode });
          });
          r.on("error", (err) => resolve({ ok: false, code: err.code }));
        });
        const unixReq = (p) => new Promise((resolve) => {
          const s = net.connect(p, () => { s.destroy(); resolve({ ok: true }); });
          s.on("error", (err) => resolve({ ok: false, code: err.code }));
        });
        (async () => {
          const b = await req(Number(process.argv[1]));
          const a = await req(Number(process.argv[2]));
          const u = await unixReq(process.argv[3]);
          if (b.ok) { console.error("BLOCKED_PORT_REACHABLE"); process.exit(1); }
          if (!a.ok || a.status !== 200) { console.error("ALLOWED_PORT_FAILED:" + JSON.stringify(a)); process.exit(1); }
          if (u.ok) { console.error("UNIX_SOCKET_REACHABLE"); process.exit(1); }
          // Signals to unsandboxed parent must be denied; self signal allowed
          process.kill(process.pid, 0);
          let sigDenied = false;
          try { process.kill(process.ppid, 0); }
          catch (err) { sigDenied = err && err.code === "EPERM"; }
          if (!sigDenied) { console.error("PARENT_SIGNAL_NOT_DENIED"); process.exit(1); }
          // Managed ~/.gomsoon/worktrees/<name> and accounts/<name> writable, ~/.gomsoon/config.json denied
          fs.writeFileSync(path.join(process.argv[4], "ok.txt"), "ok");
          fs.writeFileSync(path.join(process.argv[5], "state.json"), "{}");
          let cfgDenied = false;
          try { fs.writeFileSync(path.join(process.argv[6], ".gomsoon", "config.json"), "pwn"); }
          catch (err) { cfgDenied = err && (err.code === "EPERM" || err.code === "EACCES"); }
          if (!cfgDenied) { console.error("GOMSOON_CONFIG_NOT_DENIED"); process.exit(1); }
        })();
        `,
        String(blockedPort),
        String(allowedPort),
        sockPath,
        managedWt,
        managedAcc,
        fakeHome,
      ],
      env: { ...process.env, CLAUDE_CONFIG_DIR: managedAcc },
    });

    try {
      const { spawn } = await import("node:child_process");
      const res = await new Promise<{ status: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn(prepared.command, prepared.args, {
          cwd: ws,
          env: prepared.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => { stderr += String(chunk); });
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stderr }));
      });
      expect(res.status, res.stderr).toBe(0);
    } finally {
      prepared.cleanup();
      blockedServer.close();
      allowedServer.close();
      unixServer.close();
    }
  });

  it("enforces read-only workspace when readOnly is true while keeping TMPDIR writable", () => {
    const ws = makeTempDir("gomsoon-sb-ro-");
    const prepared = prepareSandboxedSpawn({
      sandboxMode: "workspace-write",
      workspaceDir: ws,
      readOnly: true,
      command: process.execPath,
      args: [
        "-e",
        `
        const fs = require("node:fs");
        const path = require("node:path");
        fs.writeFileSync(path.join(process.env.TMPDIR, "ok.tmp"), "ok");
        let denied = false;
        try { fs.writeFileSync(path.join(process.argv[1], "should-fail.txt"), "no"); }
        catch (err) { denied = err && (err.code === "EPERM" || err.code === "EACCES"); }
        if (!denied) { console.error("READONLY_WS_NOT_DENIED"); process.exit(1); }
        `,
        ws,
      ],
      env: process.env,
    });
    try {
      const res = spawnSync(prepared.command, prepared.args, {
        cwd: ws,
        env: prepared.env,
        encoding: "utf8",
      });
      expect(res.status, res.stderr).toBe(0);
    } finally {
      prepared.cleanup();
    }
  });

  it("allows outbound connect only to explicitly allowed Unix socket paths while keeping sibling sockets denied", async () => {
    const net = await import("node:net");
    const ws = makeTempDir("gomsoon-sb-sock-ws-");
    const sockDir = makeTempDir("gomsoon-sb-sock-dir-");
    const allowedSock = join(sockDir, "confirm.sock");
    const siblingSock = join(sockDir, "other.sock");

    const allowedServer = net.createServer((socket) => {
      socket.end("OK");
    });
    const siblingServer = net.createServer((socket) => {
      socket.end("NO");
    });
    await new Promise<void>((r) => allowedServer.listen(allowedSock, r));
    await new Promise<void>((r) => siblingServer.listen(siblingSock, r));

    const prepared = prepareSandboxedSpawn({
      sandboxMode: "workspace-write",
      workspaceDir: ws,
      allowedUnixSocketPaths: [allowedSock, "relative.sock", "/tmp/bad\nsock"],
      command: process.execPath,
      args: [
        "-e",
        `
        const net = require("node:net");
        const connect = (p) => new Promise((resolve, reject) => {
          const s = net.connect(p);
          let out = "";
          s.on("data", (d) => { out += String(d); });
          s.on("end", () => resolve(out));
          s.on("error", reject);
        });
        (async () => {
          const ok = await connect(process.argv[1]);
          if (ok !== "OK") { console.error("ALLOWED_SOCK_BAD_REPLY", ok); process.exit(1); }
          let siblingBlocked = false;
          try { await connect(process.argv[2]); }
          catch (err) { siblingBlocked = err && (err.code === "EPERM" || err.code === "EACCES"); }
          if (!siblingBlocked) { console.error("SIBLING_SOCK_NOT_DENIED"); process.exit(1); }
        })();
        `,
        allowedSock,
        siblingSock,
      ],
      env: process.env,
    });

    try {
      const { spawn } = await import("node:child_process");
      const res = await new Promise<{ status: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn(prepared.command, prepared.args, {
          cwd: ws,
          env: prepared.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => { stderr += String(chunk); });
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stderr }));
      });
      expect(res.status, res.stderr).toBe(0);
    } finally {
      prepared.cleanup();
      allowedServer.close();
      siblingServer.close();
    }
  });
});
