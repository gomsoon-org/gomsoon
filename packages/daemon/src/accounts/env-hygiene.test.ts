import { describe, expect, it } from "vitest";
import { sanitizeHostStartupEnv } from "./env-hygiene.js";

describe("sanitizeHostStartupEnv", () => {
  it("restores HOME and removes leaked session and isolation vars when launched from an isolated account", () => {
    const env: NodeJS.ProcessEnv = {
      HOME: "/tmp/test-user/.gomsoon/accounts/antigravity/antigravity-1234abcd",
      GOMSOON_HOME: "/tmp/test-user/.gomsoon",
      GOMSOON_SESSION_ID: "chat-1",
      GOMSOON_WORKSPACE_ID: "ws-1",
      GOMSOON_MCP_TOKEN: "secret-token",
      GOMSOON_CONFIRM_SOCKET: "/tmp/test-user/.gomsoon/confirm.sock",
      GOMSOON_CONFIRM_TOKEN: "confirm-secret-token",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      GEMINI_FORCE_FILE_STORAGE: "true",
      CLAUDE_CONFIG_DIR: "/tmp/test-user/.gomsoon/accounts/claude/claude-9999",
      CODEX_HOME: "/tmp/test-user/.gomsoon/accounts/codex/codex-8888",
      GEMINI_CLI_HOME: "/tmp/test-user/.gomsoon/accounts/gemini/gemini-7777",
      PATH: "/usr/bin:/bin",
    };

    const result = sanitizeHostStartupEnv(env, { realHomeDir: "/tmp/test-user" });

    expect(result.restoredHome).toBe(true);
    expect(env.HOME).toBe("/tmp/test-user");
    expect(env.GOMSOON_HOME).toBe("/tmp/test-user/.gomsoon");
    expect(env.GOMSOON_SESSION_ID).toBeUndefined();
    expect(env.GOMSOON_WORKSPACE_ID).toBeUndefined();
    expect(env.GOMSOON_MCP_TOKEN).toBeUndefined();
    expect(env.GOMSOON_CONFIRM_SOCKET).toBeUndefined();
    expect(env.GOMSOON_CONFIRM_TOKEN).toBeUndefined();
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
    expect(env.GEMINI_FORCE_FILE_STORAGE).toBeUndefined();
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(env.CODEX_HOME).toBeUndefined();
    expect(env.GEMINI_CLI_HOME).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin:/bin");
  });

  it("preserves non-isolated HOME and custom provider home dirs (e.g. test temp dirs)", () => {
    const env: NodeJS.ProcessEnv = {
      HOME: "/tmp/custom-test-home",
      GOMSOON_HOME: "/tmp/test-user/.gomsoon",
      CLAUDE_CONFIG_DIR: "/tmp/custom-claude",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      GOMSOON_SESSION_ID: "chat-2",
    };

    const result = sanitizeHostStartupEnv(env, { realHomeDir: "/tmp/test-user" });

    expect(result.restoredHome).toBe(false);
    expect(env.HOME).toBe("/tmp/custom-test-home");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/tmp/custom-claude");
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
    expect(env.GOMSOON_SESSION_ID).toBeUndefined();
  });

  it("removes isolation vars when launched from an isolated turn that runs in the user's HOME", () => {
    const env: NodeJS.ProcessEnv = {
      HOME: "/tmp/test-user",
      GOMSOON_ACCOUNT_DIR: "/tmp/test-user/.gomsoon/accounts/antigravity/antigravity-1234abcd",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    };

    const result = sanitizeHostStartupEnv(env, { realHomeDir: "/tmp/test-user" });

    expect(result.restoredHome).toBe(false);
    expect(env.HOME).toBe("/tmp/test-user");
    expect(env.GOMSOON_ACCOUNT_DIR).toBeUndefined();
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
  });

  it("removes isolation vars of a turn whose daemon used another GOMSOON_HOME", () => {
    const env: NodeJS.ProcessEnv = {
      HOME: "/tmp/test-user",
      GOMSOON_HOME: "/tmp/dev-gomsoon",
      GOMSOON_ACCOUNT_DIR: "/private/tmp/other-gomsoon/accounts/antigravity/antigravity-1234abcd",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    };

    sanitizeHostStartupEnv(env, { realHomeDir: "/tmp/test-user" });

    expect(env.GOMSOON_ACCOUNT_DIR).toBeUndefined();
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
  });

  it("infers gomsoonHome from realHomeDir when GOMSOON_HOME is unset", () => {
    const env: NodeJS.ProcessEnv = {
      HOME: "/tmp/test-user/.gomsoon/accounts/antigravity/antigravity-abcd",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    };

    const result = sanitizeHostStartupEnv(env, { realHomeDir: "/tmp/test-user" });

    expect(result.restoredHome).toBe(true);
    expect(env.HOME).toBe("/tmp/test-user");
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
  });

  it("also checks default <realHome>/.gomsoon/accounts when GOMSOON_HOME points elsewhere", () => {
    const env: NodeJS.ProcessEnv = {
      HOME: "/tmp/test-user/.gomsoon/accounts/antigravity/antigravity-abcd",
      GOMSOON_HOME: "/tmp/dev-gomsoon",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    };

    const result = sanitizeHostStartupEnv(env, { realHomeDir: "/tmp/test-user" });

    expect(result.restoredHome).toBe(true);
    expect(env.HOME).toBe("/tmp/test-user");
    expect(env.GOMSOON_HOME).toBe("/tmp/dev-gomsoon");
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
  });
});
