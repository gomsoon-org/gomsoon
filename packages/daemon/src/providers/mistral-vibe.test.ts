import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { ChatRuntimeManager } from "../chat/chat-runtime.js";
import { mistralVibeFixture } from "../chat/mistral-vibe-fixture.js";
import {
  MISTRAL_VIBE_ID,
  MISTRAL_VIBE_NAME,
  mapMistralVibeError,
  mistralVibeAdapter,
  withMistralVibe,
} from "./mistral-vibe.js";
import { ProviderRegistry } from "./registry.js";

describe("Mistral Vibe provider adapter", () => {
  it("prevents duplicate registrations and yields when another source owns mistral-vibe", async () => {
    const existing = { source: "plugin:custom-vibe", adapter: { ...mistralVibeAdapter } };
    expect(withMistralVibe([existing])).toEqual([existing]);
    expect(withMistralVibe(withMistralVibe())).toHaveLength(1);
    expect(mistralVibeAdapter.id).toBe(MISTRAL_VIBE_ID);
    expect(mistralVibeAdapter.displayName).toBe(MISTRAL_VIBE_NAME);

    // If a plugin previously claimed mistral-vibe in owners.json, daemon startup must not crash.
    const identityDirectory = await mkdtemp(join(tmpdir(), "gomsoon-vibe-owner-"));
    try {
      const pluginOwner = createHash("sha256").update("plugin:external-vibe").digest("hex");
      await writeFile(
        join(identityDirectory, "owners.json"),
        JSON.stringify({ "mistral-vibe": pluginOwner }),
      );
      const registry = new ProviderRegistry(() => DaemonConfigSchema.parse({}), {
        identityDirectory,
        registrations: withMistralVibe([], identityDirectory),
      });
      expect(registry.has(MISTRAL_VIBE_ID)).toBe(false);
      await registry.dispose();
    } finally {
      await rm(identityDirectory, { recursive: true, force: true });
    }
  });

  it("resolves vibe-acp independently from the interactive vibe command", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gomsoon-vibe-bin-"));
    try {
      const binDir = join(dir, "bin");
      await mkdir(binDir, { recursive: true });
      // Only interactive `vibe` exists on PATH; `vibe-acp` does not.
      const interactive = join(binDir, "vibe");
      await writeFile(interactive, "#!/bin/sh\necho interactive\n");
      await chmod(interactive, 0o755);

      const config = DaemonConfigSchema.parse({});
      const spec = mistralVibeAdapter.buildLaunchSpec({ config, baseEnv: { PATH: binDir, HOME: dir } });
      expect(spec.command).toBe("vibe-acp");
      expect(spec.args).toEqual([]);

      await expect(
        mistralVibeAdapter.discoverModels({
          config,
          baseEnv: { PATH: binDir, HOME: dir },
        }),
      ).rejects.toMatchObject({
        code: "binary_not_found",
        provider: "mistral-vibe",
        message: expect.stringContaining("vibe-acp"),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("detects and runs vibe-acp installed in ~/.local/bin using configOptions", async () => {
    const home = await mkdtemp(join(tmpdir(), "gomsoon-vibe-local-bin-"));
    try {
      const localBin = join(home, ".local", "bin");
      await mkdir(localBin, { recursive: true });
      const script = join(home, "fixture.mjs");
      await writeFile(script, mistralVibeFixture);
      const wrapper = join(localBin, "vibe-acp");
      await writeFile(
        wrapper,
        `#!/bin/sh\nVIBE_USE_CONFIG_OPTIONS=1 exec "${process.execPath}" "${script}" "$@"\n`,
      );
      await chmod(wrapper, 0o755);

      const config = DaemonConfigSchema.parse({});
      const baseEnv = { PATH: "/usr/bin:/bin", HOME: home };
      const result = await mistralVibeAdapter.discoverModels({ config, baseEnv });

      expect(result.binaryPath).toBe(wrapper);
      expect(result.models).toEqual([
        expect.objectContaining({
          id: "devstral-2",
          label: "Devstral 2",
          provider: "mistral-vibe",
          isDefault: true,
          supportsReasoningEffort: false,
          reasoningLevels: [],
        }),
        expect.objectContaining({
          id: "mistral-large-latest",
          label: "Mistral Large",
          provider: "mistral-vibe",
          isDefault: false,
          supportsReasoningEffort: false,
          reasoningLevels: [],
        }),
      ]);
      expect(result.attachmentSupport).toBe("none");

      // Also verify an actual ACP turn resolves ~/.local/bin and uses session/set_config_option.
      const providerRegistry = new ProviderRegistry(() => config, {
        identityDirectory: join(home, "identity"),
        registrations: withMistralVibe(),
        baseEnv,
      });
      const runtime = await ChatRuntimeManager.create({
        homeDir: join(home, "daemon"),
        getConfig: () => config,
        providerRegistry,
        baseEnv,
        resolveWorkspace: (id) => ({
          id,
          name: "ws",
          cwd: home,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      });
      try {
        const session = await runtime.createSession({
          workspaceId: "ws-1",
          provider: MISTRAL_VIBE_ID,
          model: "mistral-large-latest",
        });
        await runtime.sendTurn(session.sessionId, { prompt: "hello" });
        await runtime.waitForIdle(session.sessionId);
        expect(runtime.peekSession(session.sessionId)?.messages.at(-1)?.text).toBe("new hello");
      } finally {
        await runtime.dispose();
        await providerRegistry.dispose();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reports missing host configuration, VIBE_HOME, and early-exit stderr", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gomsoon-vibe-auth-"));
    try {
      const script = join(dir, "fixture.mjs");
      await writeFile(script, mistralVibeFixture);
      const makeConfig = (env: Record<string, string>) =>
        DaemonConfigSchema.parse({
          providers: { "mistral-vibe": { command: [process.execPath, script], env } },
        });

      await expect(
        mistralVibeAdapter.discoverModels({
          config: makeConfig({ VIBE_UNAUTHENTICATED: "1", VIBE_HOME: "/custom/vibe" }),
        }),
      ).rejects.toMatchObject({
        provider: "mistral-vibe",
        message: expect.stringContaining("/custom/vibe/config.toml"),
      });

      await expect(
        mistralVibeAdapter.discoverModels({
          config: makeConfig({ VIBE_CONFIG_ERROR: "invalid toml at line 3" }),
        }),
      ).rejects.toMatchObject({
        provider: "mistral-vibe",
        message: expect.stringContaining("invalid toml at line 3"),
      });

      await expect(
        mistralVibeAdapter.discoverModels({
          config: makeConfig({ VIBE_AUTH_UNSUPPORTED: "1", VIBE_SESSION_AUTH_ERROR: "1" }),
        }),
      ).rejects.toMatchObject({
        provider: "mistral-vibe",
        message: expect.stringContaining("vibe --setup"),
      });

      await expect(
        mistralVibeAdapter.discoverModels({
          config: makeConfig({ VIBE_EXIT_CODE: "2", VIBE_STDERR: "broken host config" }),
        }),
      ).rejects.toMatchObject({
        code: "process_exit",
        provider: "mistral-vibe",
        stderr: expect.stringContaining("broken host config"),
      });

      // Falls through cleanly when _auth/status is unsupported (-32601) and session/new succeeds.
      const ok = await mistralVibeAdapter.discoverModels({
        config: makeConfig({ VIBE_AUTH_UNSUPPORTED: "1", VIBE_IMAGES: "1" }),
      });
      expect(ok.models).toHaveLength(2);
      expect(ok.attachmentSupport).toBe("images");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("explains missing vibe-acp and early exit stderr during a turn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gomsoon-vibe-turn-err-"));
    try {
      const script = join(dir, "fixture.mjs");
      await writeFile(script, mistralVibeFixture);
      const missingConfig = DaemonConfigSchema.parse({});
      const missingRegistry = new ProviderRegistry(() => missingConfig, {
        identityDirectory: join(dir, "id-1"),
        registrations: withMistralVibe(),
        baseEnv: { PATH: dir, HOME: dir },
      });
      const missingRuntime = await ChatRuntimeManager.create({
        homeDir: join(dir, "d-1"),
        getConfig: () => missingConfig,
        providerRegistry: missingRegistry,
        baseEnv: { PATH: dir, HOME: dir },
        resolveWorkspace: (id) => ({
          id,
          name: "ws",
          cwd: dir,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      });
      try {
        const session = await missingRuntime.createSession({
          workspaceId: "ws-1",
          provider: MISTRAL_VIBE_ID,
        });
        await missingRuntime.sendTurn(session.sessionId, { prompt: "hello" });
        await missingRuntime.waitForIdle(session.sessionId);
        expect(missingRuntime.peekSession(session.sessionId)?.error).toContain("vibe-acp");
      } finally {
        await missingRuntime.dispose();
        await missingRegistry.dispose();
      }

      const exitConfig = DaemonConfigSchema.parse({
        providers: {
          "mistral-vibe": {
            command: [process.execPath, script],
          },
        },
      });
      const exitEnv = {
        ...process.env,
        VIBE_EXIT_CODE: "2",
        VIBE_STDERR: "missing mistral config",
      };
      const exitRegistry = new ProviderRegistry(() => exitConfig, {
        identityDirectory: join(dir, "id-2"),
        registrations: withMistralVibe(),
        baseEnv: exitEnv,
      });
      const exitRuntime = await ChatRuntimeManager.create({
        homeDir: join(dir, "d-2"),
        getConfig: () => exitConfig,
        providerRegistry: exitRegistry,
        baseEnv: exitEnv,
        resolveWorkspace: (id) => ({
          id,
          name: "ws",
          cwd: dir,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      });
      try {
        const session = await exitRuntime.createSession({
          workspaceId: "ws-1",
          provider: MISTRAL_VIBE_ID,
        });
        await exitRuntime.sendTurn(session.sessionId, { prompt: "hello" });
        await exitRuntime.waitForIdle(session.sessionId);
        expect(exitRuntime.peekSession(session.sessionId)?.error).toContain("missing mistral config");
      } finally {
        await exitRuntime.dispose();
        await exitRegistry.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("bounds a stalled initialize and cleans up the child process", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gomsoon-vibe-stall-"));
    const pidFile = join(dir, "pid");
    try {
      const stalled =
        "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)";
      await expect(
        mistralVibeAdapter.discoverModels({
          timeoutMs: 800,
          config: DaemonConfigSchema.parse({
            providers: {
              "mistral-vibe": { command: [process.execPath, "-e", stalled, pidFile] },
            },
          }),
        }),
      ).rejects.toMatchObject({ code: "timeout", provider: "mistral-vibe" });

      const pid = Number(await readFile(pidFile, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects unsupported access modes and maps -32000 setup errors", () => {
    const config = DaemonConfigSchema.parse({});
    expect(() =>
      mistralVibeAdapter.buildLaunchSpec({ config, modeId: "auto" }),
    ).toThrow(/Ask mode/);
    expect(mapMistralVibeError(-32000, "Missing key")).toContain("vibe --setup");
    expect(mapMistralVibeError(-32000, "Missing key", { VIBE_HOME: "/alt/vibe" })).toContain(
      "/alt/vibe/config.toml",
    );
    expect(mapMistralVibeError(-32001, "Other error")).toBe("Other error");
  });
});
