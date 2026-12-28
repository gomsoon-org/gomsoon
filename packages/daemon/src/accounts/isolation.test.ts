import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  AntigravityProviderAdapter,
  ClaudeProviderAdapter,
  CodexProviderAdapter,
  GeminiProviderAdapter,
} from "../providers/index.js";
import { agyTurnEnv } from "../providers/antigravity.js";
import { buildAccountLaunchOverride } from "./env-hygiene.js";
import { redactOnboardingText } from "./discovery.js";
import {
  ensureIsolatedAccountDir,
  resolveAccountRoots,
  formatSignInCommand,
  sanitizeClaudeSettingsObject,
  sanitizeCodexConfigToml,
  sanitizeGeminiSettingsObject,
  syncIsolatedAccountConfig,
} from "./isolation.js";

describe("account isolation, allowlist config sharing, and env hygiene", () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("creates real non-symlinked absolute 0700 isolated dirs and rejects invalid IDs or symlinked account roots", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-iso-dir-"));
    const accountsRoot = join(tempDir, "accounts");

    const dir = await ensureIsolatedAccountDir(accountsRoot, "codex", "work-2");
    expect(isAbsolute(dir)).toBe(true);
    const info = await lstat(dir);
    expect(info.isDirectory()).toBe(true);
    expect(info.isSymbolicLink()).toBe(false);
    expect(info.mode & 0o777).toBe(0o700);
    expect(await realpath(dir)).toBe(dir);

    await expect(ensureIsolatedAccountDir(accountsRoot, "codex", "../escape")).rejects.toThrow();
    await expect(ensureIsolatedAccountDir(accountsRoot, "codex", "bad/id")).rejects.toThrow();

    // If an attacker pre-plants a symlink at the target account dir, reject it
    const outsideDir = join(tempDir, "outside");
    await mkdir(outsideDir, { recursive: true });
    await symlink(outsideDir, join(accountsRoot, "codex", "symlinked-acc"));
    await expect(ensureIsolatedAccountDir(accountsRoot, "codex", "symlinked-acc")).rejects.toThrow(
      /symlink/i,
    );
  });

  it("shares only safe Antigravity MCP definitions, rules and skills", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-agy-share-"));
    const roots = resolveAccountRoots({ homeDir: join(tempDir, "host") });
    const source = join(roots.geminiDir, "config");
    const isolatedDir = join(tempDir, "account");
    await mkdir(join(source, "skills"), { recursive: true });
    await writeFile(join(source, "skills", "note"), "global skill");
    await writeFile(join(source, "mcp_config.json"), JSON.stringify({
      mcpServers: {
        legacy: { serverUrl: "https://example.org/mcp" },
        private: { serverUrl: "https://example.org/mcp?token=private-example" },
        keyed: { command: "server", args: ["--api-key", "private-example"] },
      },
    }));
    await syncIsolatedAccountConfig({ provider: "antigravity", roots, isolatedDir });
    const config = join(isolatedDir, ".gemini/config");
    expect(await readFile(join(config, "skills", "note"), "utf8")).toBe("global skill");
    expect(JSON.parse(await readFile(join(config, "mcp_config.json"), "utf8"))).toEqual({
      mcpServers: { legacy: { serverUrl: "https://example.org/mcp" } },
    });
  });

  it("shares only allowlisted sanitized Claude non-auth config and never leaks auth or session files", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-iso-claude-"));
    const baseClaude = join(tempDir, "base-claude");
    const accountsRoot = join(tempDir, "accounts");

    await mkdir(join(baseClaude, "rules"), { recursive: true });
    await mkdir(join(baseClaude, "skills", "my-skill"), { recursive: true });
    await mkdir(join(baseClaude, "plugins"), { recursive: true });
    await mkdir(join(baseClaude, "projects"), { recursive: true });
    await writeFile(join(baseClaude, "CLAUDE.md"), "# Global rules\n", "utf8");
    await writeFile(join(baseClaude, "rules", "style.md"), "Keep it clean", "utf8");
    await writeFile(join(baseClaude, "skills", "my-skill", "SKILL.md"), "# Skill", "utf8");
    await writeFile(join(baseClaude, "plugins", "synced-state.json"), "{}", "utf8");
    await writeFile(join(baseClaude, "projects", "sess.jsonl"), "{}\n", "utf8");
    await writeFile(join(baseClaude, ".claude.json"), '{"oauthAccount":"secret"}', "utf8");
    await writeFile(join(baseClaude, ".credentials.json"), '{"token":"secret"}', "utf8");
    await writeFile(join(baseClaude, ".env"), "ANTHROPIC_API_KEY=sk-bad\n", "utf8");
    await writeFile(
      join(baseClaude, "settings.json"),
      JSON.stringify({
        theme: "dark",
        apiKeyHelper: "/usr/local/bin/get-key",
        env: {
          ANTHROPIC_API_KEY: "sk-leak",
          CLAUDE_CODE_USE_BEDROCK: "1",
          CLAUDE_CONFIG_DIR: "/old/dir",
          CLAUDE_CODE_RETRY_WATCHDOG: "1",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      }),
      "utf8",
    );

    const isolatedDir = await ensureIsolatedAccountDir(accountsRoot, "claude", "claude-2");
    await syncIsolatedAccountConfig({
      provider: "claude",
      isolatedDir,
      roots: {
        homeDir: tempDir,
        claudeDir: baseClaude,
        codexDir: join(tempDir, "base-codex"),
        geminiDir: join(tempDir, "base-gemini"),
        agentsDir: join(tempDir, "base-agents"),
      },
    });

    expect(await readlink(join(isolatedDir, "CLAUDE.md"))).toBe(join(baseClaude, "CLAUDE.md"));
    expect(await readlink(join(isolatedDir, "rules"))).toBe(join(baseClaude, "rules"));
    expect(await readlink(join(isolatedDir, "skills"))).toBe(join(baseClaude, "skills"));

    // Sanitized settings.json
    const settings = JSON.parse(await readFile(join(isolatedDir, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(settings["theme"]).toBe("dark");
    expect(settings["apiKeyHelper"]).toBeUndefined();
    expect(settings["env"]).toEqual({
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    expect((await stat(join(isolatedDir, "settings.json"))).mode & 0o777).toBe(0o600);

    // Forbidden files must NOT exist in isolated dir
    for (const forbidden of [".claude.json", ".credentials.json", ".env", "projects", "plugins"]) {
      await expect(lstat(join(isolatedDir, forbidden))).rejects.toThrow();
    }
  });

  it("shares only allowlisted sanitized Codex config.toml with file store pinned and sqlite_home stripped", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-iso-codex-"));
    const baseCodex = join(tempDir, "base-codex");
    const accountsRoot = join(tempDir, "accounts");

    await mkdir(join(baseCodex, "rules"), { recursive: true });
    await mkdir(join(baseCodex, "sessions"), { recursive: true });
    await writeFile(join(baseCodex, "AGENTS.md"), "# Codex rules", "utf8");
    await writeFile(join(baseCodex, "auth.json"), '{"tokens":"secret"}', "utf8");
    await writeFile(join(baseCodex, "state.sqlite"), "binary", "utf8");
    await writeFile(join(baseCodex, ".env"), "OPENAI_API_KEY=sk-bad", "utf8");
    await writeFile(
      join(baseCodex, "config.toml"),
      [
        'model = "gpt-6.3-astra"',
        'cli_auth_credentials_store = "keyring"',
        'sqlite_home = "/Users/shared/codex-db"',
        "",
        "[profiles.fast]",
        'model = "gpt-6.2-sol"',
        'sqlite_home = "/Users/shared/other"',
      ].join("\n"),
      "utf8",
    );

    const isolatedDir = await ensureIsolatedAccountDir(accountsRoot, "codex", "codex-2");
    await syncIsolatedAccountConfig({
      provider: "codex",
      isolatedDir,
      roots: {
        homeDir: tempDir,
        claudeDir: join(tempDir, "base-claude"),
        codexDir: baseCodex,
        geminiDir: join(tempDir, "base-gemini"),
        agentsDir: join(tempDir, "base-agents"),
      },
    });

    expect(await readlink(join(isolatedDir, "AGENTS.md"))).toBe(join(baseCodex, "AGENTS.md"));
    expect(await readlink(join(isolatedDir, "rules"))).toBe(join(baseCodex, "rules"));

    const toml = await readFile(join(isolatedDir, "config.toml"), "utf8");
    expect(toml).toMatch(/^cli_auth_credentials_store = "file"/m);
    expect(toml).not.toContain("keyring");
    expect(toml).not.toContain("sqlite_home");
    expect(toml).toContain('model = "gpt-6.3-astra"');
    expect(toml).toContain("[profiles.fast]");

    for (const forbidden of ["auth.json", "state.sqlite", ".env", "sessions"]) {
      await expect(lstat(join(isolatedDir, forbidden))).rejects.toThrow();
    }
  });

  it("shares only allowlisted sanitized Gemini config and $GEMINI_CLI_HOME/.agents/skills without extensions or creds", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gomsoon-iso-gemini-"));
    const baseGemini = join(tempDir, "base-gemini");
    const baseAgents = join(tempDir, "base-agents");
    const accountsRoot = join(tempDir, "accounts");

    await mkdir(join(baseGemini, "skills"), { recursive: true });
    await mkdir(join(baseGemini, "extensions", "ext-1"), { recursive: true });
    await mkdir(join(baseGemini, "tmp"), { recursive: true });
    await mkdir(join(baseAgents, "skills", "shared-skill"), { recursive: true });
    await writeFile(join(baseGemini, "GEMINI.md"), "# Gemini rules", "utf8");
    await writeFile(join(baseGemini, "oauth_creds.json"), '{"access_token":"secret"}', "utf8");
    await writeFile(join(baseGemini, "google_accounts.json"), '{"active":"a@b.com"}', "utf8");
    await writeFile(join(baseGemini, "gemini-credentials.json"), '{"secret":"x"}', "utf8");
    await writeFile(join(baseGemini, "extensions", "ext-1", ".env"), "SECRET=1", "utf8");
    await writeFile(
      join(baseGemini, "settings.json"),
      JSON.stringify({
        theme: "Default",
        security: { auth: { selectedType: "gemini-api-key" } },
      }),
      "utf8",
    );

    const isolatedDir = await ensureIsolatedAccountDir(accountsRoot, "gemini", "gemini-2");
    await syncIsolatedAccountConfig({
      provider: "gemini",
      isolatedDir,
      roots: {
        homeDir: tempDir,
        claudeDir: join(tempDir, "base-claude"),
        codexDir: join(tempDir, "base-codex"),
        geminiDir: baseGemini,
        agentsDir: baseAgents,
      },
    });

    expect(await readlink(join(isolatedDir, ".gemini", "GEMINI.md"))).toBe(
      join(baseGemini, "GEMINI.md"),
    );
    expect(await readlink(join(isolatedDir, ".gemini", "skills"))).toBe(
      join(baseGemini, "skills"),
    );
    expect(await readlink(join(isolatedDir, ".agents", "skills"))).toBe(
      join(baseAgents, "skills"),
    );

    const settings = JSON.parse(
      await readFile(join(isolatedDir, ".gemini", "settings.json"), "utf8"),
    ) as { security?: { auth?: { selectedType?: string } }; theme?: string };
    expect(settings.theme).toBe("Default");
    expect(settings.security?.auth?.selectedType).toBe("oauth-personal");

    for (const forbidden of [
      "oauth_creds.json",
      "google_accounts.json",
      "gemini-credentials.json",
      "extensions",
      "tmp",
    ]) {
      await expect(lstat(join(isolatedDir, ".gemini", forbidden))).rejects.toThrow();
    }
  });

  it("wires isolated account env, Gemini storage flags, and ambient credential stripping into buildLaunchSpec", () => {
    const config = DaemonConfigSchema.parse({
      providerEnv: {
        claude: { ANTHROPIC_API_KEY: "sk-legacy", CUSTOM_SAFE: "yes" },
        codex: { OPENAI_API_KEY: "sk-openai-legacy", CODEX_SAFE: "yes" },
        gemini: { GEMINI_API_KEY: "gm-legacy", GEMINI_SAFE: "yes" },
      },
    });

    const claudeOverride = buildAccountLaunchOverride({
      accountId: "claude-2",
      provider: "claude",
      kind: "isolated",
      isolatedDir: "/abs/gomsoon/accounts/claude/claude-2",
    });
    const claudeSpec = new ClaudeProviderAdapter().buildLaunchSpec({
      config,
      account: claudeOverride,
      baseEnv: {
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "sk-ambient",
        ANTHROPIC_AUTH_TOKEN: "tok",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth",
        ANTHROPIC_PROFILE: "work",
        ANTHROPIC_FEDERATION_RULE_ID: "fed",
        ANTHROPIC_ORGANIZATION_ID: "org",
        CLAUDE_CODE_SIMPLE: "1",
        CLAUDE_CODE_RETRY_WATCHDOG: "1",
        CLAUDE_CODE_USE_BEDROCK: "1",
        CLAUDE_CODE_USE_VERTEX: "1",
      },
    });
    expect(claudeSpec.accountId).toBe("claude-2");
    expect(claudeSpec.env["CLAUDE_CONFIG_DIR"]).toBe("/abs/gomsoon/accounts/claude/claude-2");
    expect(claudeSpec.env["CUSTOM_SAFE"]).toBe("yes");
    expect(claudeSpec.args).not.toContain("--bare");
    for (const key of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_PROFILE",
      "ANTHROPIC_FEDERATION_RULE_ID",
      "ANTHROPIC_ORGANIZATION_ID",
      "CLAUDE_CODE_SIMPLE",
      "CLAUDE_CODE_RETRY_WATCHDOG",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
    ]) {
      expect(claudeSpec.env[key]).toBeUndefined();
    }

    const codexOverride = buildAccountLaunchOverride({
      accountId: "codex-2",
      provider: "codex",
      kind: "isolated",
      isolatedDir: "/abs/gomsoon/accounts/codex/codex-2",
    });
    const codexSpec = new CodexProviderAdapter().buildLaunchSpec({
      config,
      account: codexOverride,
      baseEnv: {
        PATH: "/usr/bin",
        CODEX_API_KEY: "k1",
        CODEX_ACCESS_TOKEN: "k2",
        OPENAI_FEDERATION_RULE_ID: "f1",
        OPENAI_IDENTITY_TOKEN_FILE: "/tmp/t",
        OPENAI_IDENTITY_TOKEN_SOURCE: "env",
        OPENAI_BASE_URL: "https://proxy.example",
        OPENAI_API_KEY: "sk-ambient",
      },
    });
    expect(codexSpec.accountId).toBe("codex-2");
    expect(codexSpec.env["CODEX_HOME"]).toBe("/abs/gomsoon/accounts/codex/codex-2");
    expect(codexSpec.env["CODEX_SAFE"]).toBe("yes");
    for (const key of [
      "CODEX_API_KEY",
      "CODEX_ACCESS_TOKEN",
      "OPENAI_FEDERATION_RULE_ID",
      "OPENAI_IDENTITY_TOKEN_FILE",
      "OPENAI_IDENTITY_TOKEN_SOURCE",
      "OPENAI_BASE_URL",
      "OPENAI_API_KEY",
    ]) {
      expect(codexSpec.env[key]).toBeUndefined();
    }

    const geminiOverride = buildAccountLaunchOverride({
      accountId: "gemini-2",
      provider: "gemini",
      kind: "isolated",
      isolatedDir: "/abs/gomsoon/accounts/gemini/gemini-2",
    });
    const geminiSpec = new GeminiProviderAdapter().buildLaunchSpec({
      config,
      account: geminiOverride,
      baseEnv: {
        PATH: "/usr/bin",
        GEMINI_API_KEY: "g1",
        GOOGLE_API_KEY: "g2",
        GOOGLE_GENAI_USE_VERTEXAI: "1",
        GOOGLE_GEMINI_BASE_URL: "https://proxy.example",
        GOOGLE_GENAI_USE_GCA: "1",
        GOOGLE_CLOUD_ACCESS_TOKEN: "tok",
        GOOGLE_APPLICATION_CREDENTIALS: "/tmp/sa.json",
        CLOUD_SHELL: "true",
        GEMINI_CLI_USE_COMPUTE_ADC: "1",
        GOOGLE_CLOUD_PROJECT: "work-proj",
        GOOGLE_CLOUD_PROJECT_ID: "work-proj-id",
        GOOGLE_CLOUD_QUOTA_PROJECT: "work-quota",
        GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: "true",
      },
    });
    expect(geminiSpec.accountId).toBe("gemini-2");
    expect(geminiSpec.env["GEMINI_CLI_HOME"]).toBe("/abs/gomsoon/accounts/gemini/gemini-2");
    expect(geminiSpec.env["GEMINI_FORCE_FILE_STORAGE"]).toBe("true");
    expect(geminiSpec.env["GEMINI_FORCE_ENCRYPTED_FILE_STORAGE"]).toBeUndefined();
    expect(geminiSpec.env["GEMINI_SAFE"]).toBe("yes");
    for (const key of [
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_GENAI_USE_VERTEXAI",
      "GOOGLE_GEMINI_BASE_URL",
      "GOOGLE_GENAI_USE_GCA",
      "GOOGLE_CLOUD_ACCESS_TOKEN",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "CLOUD_SHELL",
      "GEMINI_CLI_USE_COMPUTE_ADC",
      "GOOGLE_CLOUD_PROJECT",
      "GOOGLE_CLOUD_PROJECT_ID",
      "GOOGLE_CLOUD_QUOTA_PROJECT",
    ]) {
      expect(geminiSpec.env[key]).toBeUndefined();
    }

    const antigravityOverride = buildAccountLaunchOverride({
      accountId: "antigravity-2",
      provider: "antigravity",
      kind: "isolated",
      isolatedDir: "/abs/gomsoon/accounts/antigravity/antigravity-2",
    });
    const antigravitySpec = new AntigravityProviderAdapter().buildLaunchSpec({
      config,
      account: antigravityOverride,
      baseEnv: {
        PATH: "/usr/bin",
        HOME: "/Users/host",
        GEMINI_API_KEY: "g1",
        GOOGLE_API_KEY: "g2",
      },
    });
    expect(antigravitySpec.accountId).toBe("antigravity-2");
    expect(antigravitySpec.env["HOME"]).toBe("/abs/gomsoon/accounts/antigravity/antigravity-2");
    expect(antigravitySpec.env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"]).toBe("1");
    expect(antigravitySpec.env["GEMINI_API_KEY"]).toBeUndefined();
    expect(antigravitySpec.env["GOOGLE_API_KEY"]).toBeUndefined();

    // On a normal install there is no customUserHome, so a turn takes the HOME the daemon runs with.
    const turnEnv = agyTurnEnv(antigravitySpec.env, antigravityOverride, "/Users/host");
    expect(turnEnv["HOME"]).toBe("/Users/host");
    expect(turnEnv["GOMSOON_ACCOUNT_DIR"]).toBe("/abs/gomsoon/accounts/antigravity/antigravity-2");
    expect(turnEnv["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"]).toBe("1");
    expect(agyTurnEnv(antigravitySpec.env, antigravityOverride, undefined)["HOME"]).toBe(homedir());

    const defaultAntigravityOverride = buildAccountLaunchOverride({
      accountId: "default-antigravity",
      provider: "antigravity",
      kind: "default_cli",
      customDefaultDir: "/Users/host",
    });
    expect(defaultAntigravityOverride.env["HOME"]).toBe("/Users/host");
    expect(defaultAntigravityOverride.env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"]).toBeUndefined();
  });

  it("formats isolated sign-in commands safely and sanitizes helper edge cases", () => {
    expect(
      formatSignInCommand(["CLAUDE_CONFIG_DIR=/tmp/my dir", "claude", "auth", "login"], "darwin"),
    ).toBe("CLAUDE_CONFIG_DIR='/tmp/my dir' claude auth login");

    expect(
      sanitizeClaudeSettingsObject({
        apiKeyHelper: "x",
        awsAuthRefresh: "aws sso login",
        forceLoginMethod: "console",
        forceLoginOrgUUID: "org-1",
        model: "opus",
        mcpServers: {
          srv: {
            command: "npx",
            env: { SAFE_FLAG: "1", GITHUB_TOKEN: "ghp_123456789012345" },
            headers: { Authorization: "Bearer secret-tok", "X-Safe": "ok" },
          },
          secretRemoteOnly: {
            url: "https://mcp.example.com/sse?apiKey=secret-123456",
          },
        },
      }),
    ).toEqual({
      model: "opus",
      mcpServers: {
        srv: {
          command: "npx",
          env: { SAFE_FLAG: "1" },
          headers: { "X-Safe": "ok" },
        },
      },
    });
    expect(sanitizeCodexConfigToml('sqlite_home = "/x"\n[a]\nsqlite_home = "/y"\n')).toBe(
      'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n[a]\n',
    );
    // Strips quoted/dotted/unicode-escaped sqlite_home, nested inline tables, array inline tables,
    // forbidden sections, base_url/env_key/profile/model_provider, and handles BOM + 4-quote multiline strings.
    const complexToml = [
      '\uFEFFsandbox_dirs = [',
      '  "/tmp/a",',
      ']',
      'doc = """quoted "hello""""',
      'profile = "work"',
      'model_provider = "custom"',
      '"\\u0073qlite_home" = "/unicode/escape"',
      '"cli_auth_credentials_store" = "keyring"',
      'profiles.work.sqlite_home = "/shared/db"',
      'profiles.inline = { env = { OPENAI_API_KEY = "sk-leak", SAFE = "1" }, cli_auth_credentials_store = "keyring", model = "gpt-6.3-astra" }',
      'items = [{ sqlite_home = "/arr/db", ok = true }]',
      '[cli_auth_credentials_store]',
      'mode = "keyring"',
      '[profiles.work]',
      'cli_auth_credentials_store = "keyring"',
      'mcp_oauth_credentials_store = "keyring"',
      'openai_base_url = "https://proxy.example"',
      'base_url = "https://custom.example"',
      'env_key = "CUSTOM_KEY"',
      'bearer_token_env_var = "MY_BEARER"',
      '\'sqlite_home\' = "/other/db"',
      'model = "gpt-6.3-astra"',
      '[mcp_servers.exa]',
      'url = "https://mcp.exa.ai/mcp?exaApiKey=secret-exa-key"',
      '[mcp_servers.safe]',
      'command = "npx"',
      '[shell_environment_policy.set]',
      'OPENAI_API_KEY = "sk-shell-leak"',
      'CODEX_HOME = "/host/.codex"',
      'SAFE_VAR = "ok"',
      '[otel.exporter.otlp-http]',
      'endpoint = "https://user:pass@otel.example.com/v1"',
      'headers = { Authorization = "Bearer otel-secret", "X-Env" = "dev" }',
    ].join("\n");
    const sanitizedComplex = sanitizeCodexConfigToml(complexToml);
    expect(sanitizedComplex).toMatch(
      /^cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n/,
    );
    expect(sanitizedComplex.match(/cli_auth_credentials_store/g)).toHaveLength(1);
    expect(sanitizedComplex.match(/mcp_oauth_credentials_store/g)).toHaveLength(1);
    expect(sanitizedComplex).not.toContain("sqlite_home");
    expect(sanitizedComplex).not.toContain("keyring");
    expect(sanitizedComplex).not.toContain("proxy.example");
    expect(sanitizedComplex).not.toContain("custom.example");
    expect(sanitizedComplex).not.toContain("CUSTOM_KEY");
    expect(sanitizedComplex).not.toContain("MY_BEARER");
    expect(sanitizedComplex).not.toContain("sk-leak");
    expect(sanitizedComplex).not.toContain("[mcp_servers.exa]");
    expect(sanitizedComplex).not.toContain("secret-exa-key");
    expect(sanitizedComplex).toContain("[mcp_servers.safe]");
    expect(sanitizedComplex).not.toContain("sk-shell-leak");
    expect(sanitizedComplex).not.toContain("/host/.codex");
    expect(sanitizedComplex).toContain('SAFE_VAR = "ok"');
    expect(sanitizedComplex).not.toContain("otel-secret");
    expect(sanitizedComplex).not.toContain("user:pass");
    expect(sanitizedComplex).toContain('model = "gpt-6.3-astra"');
    expect(sanitizedComplex).toContain('doc = """quoted "hello""""');
    expect(sanitizedComplex).toContain("ok = true");

    // Redaction rule regression check (F50): never leaks JS replace offset digits
    expect(
      redactOnboardingText("Callback https://example.com/cb?code=secretcode123&ok=1"),
    ).toBe("Callback https://example.com/cb?code=[REDACTED]&ok=1");

    // Malformed TOML and invalid Unicode scalar fail closed to safe minimal file-store config
    expect(sanitizeCodexConfigToml('broken = "unclosed\nsqlite_home = "/bad"')).toBe(
      'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n',
    );
    expect(sanitizeCodexConfigToml('"\\U99999999" = "bad"\n')).toBe(
      'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n',
    );

    expect(
      sanitizeGeminiSettingsObject({
        selectedAuthType: "gemini-api-key",
        security: { auth: { selectedType: "vertex-ai", enforcedType: "vertex-ai", useExternal: true } },
        mcpServers: {
          s: { env: { GEMINI_API_KEY: "AIzaSy1234567890123456789012", OK: "yes" } },
        },
      }),
    ).toEqual({
      security: { auth: { selectedType: "oauth-personal" } },
      mcpServers: { s: { env: { OK: "yes" } } },
    });
  });
});
