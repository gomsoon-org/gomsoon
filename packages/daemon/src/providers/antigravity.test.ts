import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  agyModelId,
  parseAgyModels,
  parseAgyQuotaNotice,
  readAgyQuota,
} from "./antigravity.js";
import { ProviderRegistry } from "./registry.js";

// The shape `agy models` 1.6.1 prints on stdout.
const MODEL_LIST = [
  "gemini-4-neon-high\tGemini Neon (High)",
  "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
  "gemini-4-neon-low\tGemini Neon (Low)",
  "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
  "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
].join("\n");

describe("parseAgyModels", () => {
  it("lists each model once with its effort levels", () => {
    expect(parseAgyModels(MODEL_LIST)).toMatchObject([
      {
        id: "gemini-4-neon",
        label: "Gemini Neon",
        provider: "antigravity",
        supportsReasoningEffort: true,
        reasoningLevels: ["low", "high", "xhigh"],
        reasoningLabels: {low: "Low", high: "High", xhigh: "XHigh"},
      },
      {
        id: "gemini-pro-orchestrator-neon",
        label: "Orchestrator (Neon)",
        supportsReasoningEffort: false,
        reasoningLevels: [],
      },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", reasoningLevels: ["medium"] },
    ]);
  });

  it("skips lines that are not a model", () => {
    expect(parseAgyModels("Fetching available models...\n\n")).toEqual([]);
  });
});

describe("agyModelId", () => {
  it("names the model and effort the way agy does", () => {
    expect(agyModelId("gemini-4-neon", "low")).toBe("gemini-4-neon-low");
    expect(agyModelId("gemini-4-neon-high", "low")).toBe("gemini-4-neon-low");
    expect(agyModelId("gemini-4-neon-high")).toBe("gemini-4-neon-high");
    expect(agyModelId("gemini-4-neon")).toBe("gemini-4-neon");
    expect(agyModelId(undefined, "low")).toBeUndefined();
  });
});

describe("parseAgyQuotaNotice", () => {
  // Both texts were printed by agy 1.6.1.
  it("reads the reset time out of a quota notice", () => {
    expect(
      parseAgyQuotaNotice(
        "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 122h23m4s.\n",
      ),
    ).toMatchObject({ resetsInMs: (122 * 3600 + 23 * 60 + 4) * 1000 });
    expect(
      parseAgyQuotaNotice(
        "\n⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 3h8m46s.\n",
      ),
    ).toMatchObject({ resetsInMs: (3 * 3600 + 8 * 60 + 46) * 1000 });
  });

  it("leaves ordinary answers alone", () => {
    expect(parseAgyQuotaNotice("The API says: quota reached. Resets in 1h.")).toBeNull();
    expect(parseAgyQuotaNotice("⚠ Do not delete this folder.")).toBeNull();
    expect(
      parseAgyQuotaNotice("⚠ Quota reached.\nHere is how to handle that in your code."),
    ).toBeNull();
    // A refusal from agy always says when it resets.
    expect(
      parseAgyQuotaNotice("⚠ API rate limit exceeded: your key was throttled. Add a backoff."),
    ).toBeNull();
  });

  it("does not take another limit for a quota refusal", () => {
    expect(readAgyQuota("Context window token limit exceeded")).toBeNull();
    expect(readAgyQuota("RESOURCE_EXHAUSTED (code 429): try later")).toMatchObject({
      resetsInMs: null,
    });
  });
});

describe("Antigravity in the provider registry", () => {
  let dir: string | undefined;
  let registry: ProviderRegistry | undefined;

  afterEach(async () => {
    await registry?.dispose();
    registry = undefined;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function discover(script: string, env: Record<string, string> = {}) {
    dir = await mkdtemp(join(tmpdir(), "gomsoon-agy-catalog-"));
    const cli = join(dir, "agy");
    await writeFile(cli, `#!/usr/bin/env node\n${script}\n`, "utf8");
    await chmod(cli, 0o755);
    const config = DaemonConfigSchema.parse({
      providers: { antigravity: { command: cli, env } },
    });
    registry = new ProviderRegistry(() => config);
    return registry.discoverProvider("antigravity");
  }

  it("lists models from the CLI with its own environment", async () => {
    const snapshot = await discover(
      `if (process.argv[2] !== "models") process.exit(9);
       process.stderr.write("Fetching available models...\\n");
       process.stdout.write(process.env.AGY_MARK + "-model\\tMarked model\\n");`,
      { AGY_MARK: "own" },
    );
    expect(snapshot).toMatchObject({ available: true, models: [{ id: "own-model" }] });
  });

  it("says to sign in when agy is signed out", async () => {
    const snapshot = await discover(
      `process.stderr.write("Error: Please sign in to view available models. Launch the CLI without arguments to sign in.\\n");
       process.exit(1);`,
    );
    expect(snapshot.available).toBe(false);
    expect(snapshot.error?.message).toMatch(/not signed in.*agy/i);
  });

  it("reports a CLI that is not installed", async () => {
    const config = DaemonConfigSchema.parse({
      providers: { antigravity: { command: "/nonexistent/agy" } },
    });
    registry = new ProviderRegistry(() => config);
    const snapshot = await registry.discoverProvider("antigravity");
    expect(snapshot.error?.code).toBe("binary_not_found");
  });

  it("builds an ACP launch with the effort in the model ID", () => {
    const config = DaemonConfigSchema.parse({});
    registry = new ProviderRegistry(() => config);
    const spec = registry.buildLaunchSpec("antigravity", {
      model: "gemini-4-neon",
      reasoningEffort: "low",
    });
    expect(spec).toMatchObject({
      command: "agy",
      args: ["acp", "--stdio"],
      model: "gemini-4-neon-low",
    });
  });
});
