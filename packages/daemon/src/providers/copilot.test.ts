import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { copilotFixture } from "../chat/copilot-fixture.js";
import { copilotAdapter, isCopilotAuthError, withCopilot } from "./copilot.js";
import { CustomAgents } from "./custom.js";
import { ProviderRegistry } from "./registry.js";

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function writeFixture() {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-copilot-test-"));
  tempDirs.push(dir);
  const script = join(dir, "copilot.mjs");
  await writeFile(script, copilotFixture);
  return { dir, script };
}

describe("GitHub Copilot provider adapter", () => {
  it("does not replace an existing host registration or add Copilot twice", () => {
    const existing = { source: "plugin:custom-copilot", adapter: { ...copilotAdapter } };
    expect(withCopilot([existing])).toEqual([existing]);
    expect(withCopilot(withCopilot())).toHaveLength(1);
  });

  it("adds --acp once in buildLaunchSpec and preserves prefix arguments", () => {
    const defaultSpec = copilotAdapter.buildLaunchSpec({
      config: DaemonConfigSchema.parse({}),
    });
    expect(defaultSpec.command).toBe("copilot");
    expect(defaultSpec.args).toEqual(["--acp"]);

    const overriddenSpec = copilotAdapter.buildLaunchSpec({
      config: DaemonConfigSchema.parse({
        providers: { copilot: { command: ["/usr/local/bin/copilot", "--acp", "--stdio"] } },
      }),
    });
    expect(overriddenSpec.command).toBe("/usr/local/bin/copilot");
    expect(overriddenSpec.args).toEqual(["--acp", "--stdio"]);
  });

  it("distinguishes a missing executable from an installed but signed-out Copilot CLI", async () => {
    const { script } = await writeFixture();

    await expect(
      copilotAdapter.discoverModels({
        config: DaemonConfigSchema.parse({
          providers: { copilot: { command: ["/missing/gomsoon/copilot"] } },
        }),
      }),
    ).rejects.toMatchObject({
      code: "binary_not_found",
      message: expect.stringContaining("GitHub Copilot CLI"),
    });

    await expect(
      copilotAdapter.discoverModels({
        config: DaemonConfigSchema.parse({
          providers: { copilot: { command: [process.execPath, script] } },
        }),
        baseEnv: { ...process.env, COPILOT_SESSION_AUTH_ERROR: "1" },
      }),
    ).rejects.toMatchObject({
      code: "auth_required",
      message: expect.stringMatching(/not signed in|sign in/i),
    });

    await expect(
      copilotAdapter.discoverModels({
        config: DaemonConfigSchema.parse({
          providers: { copilot: { command: [process.execPath, script] } },
        }),
        baseEnv: { ...process.env, COPILOT_EXIT_AUTH: "1" },
      }),
    ).rejects.toMatchObject({
      code: "auth_required",
      message: expect.stringMatching(/not signed in|sign in/i),
    });
  });

  it("discovers Copilot models and attachment capabilities over ACP", async () => {
    const { script } = await writeFixture();
    const result = await copilotAdapter.discoverModels({
      config: DaemonConfigSchema.parse({
        providers: { copilot: { command: [process.execPath, script] } },
      }),
    });
    expect(result.binaryPath).toBe(process.execPath);
    expect(result.attachmentSupport).toBe("images");
    expect(result.models).toEqual([
      expect.objectContaining({ id: "claude-sonnet-4.5", provider: "copilot", isDefault: true }),
      expect.objectContaining({ id: "gpt-5", provider: "copilot", isDefault: false }),
    ]);
  });

  it("does not expose unsupported reasoning levels even if ACP advertises them", async () => {
    const { script } = await writeFixture();
    const result = await copilotAdapter.discoverModels({
      config: DaemonConfigSchema.parse({
        providers: { copilot: { command: [process.execPath, script] } },
      }),
      baseEnv: { ...process.env, COPILOT_INCLUDE_REASONING: "1" },
    });
    expect(result.models).toEqual([
      expect.objectContaining({
        id: "claude-sonnet-4.5",
        supportsReasoningEffort: false,
        reasoningLevels: [],
      }),
      expect.objectContaining({
        id: "gpt-5",
        supportsReasoningEffort: false,
        reasoningLevels: [],
      }),
    ]);
  });

  it("does not misclassify token limit errors or benign token logs as signed-out", () => {
    expect(
      isCopilotAuthError(Object.assign(new Error("Token limit exceeded"), { acpCode: -32000 })),
    ).toBe(false);
    expect(
      isCopilotAuthError(new Error("Process exited with status 4"), "Using GitHub token from env"),
    ).toBe(false);
  });

  it("blocks adding a duplicate custom copilot --acp agent when Copilot is registered", async () => {
    const { dir } = await writeFixture();
    const registry = new ProviderRegistry(() => DaemonConfigSchema.parse({}), {
      identityDirectory: join(dir, "identity"),
      registrations: withCopilot(),
    });
    try {
      const customAgents = new CustomAgents(dir);
      const res = customAgents.save(
        { name: "My Copilot", executable: "copilot", args: ["--acp"], env: {}, enabled: true },
        registry,
      );
      expect(res.status).toBe(409);
    } finally {
      await registry.dispose();
    }
  });

  it("reports non-auth startup crashes separately from missing or signed-out states", async () => {
    const { script } = await writeFixture();
    await expect(
      copilotAdapter.discoverModels({
        config: DaemonConfigSchema.parse({
          providers: { copilot: { command: [process.execPath, script] } },
        }),
        baseEnv: { ...process.env, COPILOT_EXIT_CRASH: "1" },
      }),
    ).rejects.toMatchObject({
      code: "protocol_error",
      message: expect.stringContaining("GitHub Copilot"),
    });
  });
});
