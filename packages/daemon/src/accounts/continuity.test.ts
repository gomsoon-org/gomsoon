import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildStructuredContextHandoff,
  detectGeminiSessionFileSupport,
  findClaudeSessionJsonl,
  snapshotDirectoryState,
  snapshotsEqual,
  stageClaudeForkSourceJsonl,
  writeGeminiHandoffSessionFile,
} from "./continuity.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("continuity helpers", () => {
  it("locates Claude session JSONL inside account config dir and rejects invalid session IDs", async () => {
    const dir = await makeTempDir("gomsoon-cont-claude-");
    const cwd = join(dir, "my-repo");
    const configDir = join(dir, "acct1");
    await mkdir(cwd, { recursive: true });
    const encoded = cwd.replace(/[^a-zA-Z0-9_-]/g, "-");
    const projectDir = join(configDir, "projects", encoded);
    await mkdir(projectDir, { recursive: true });
    const jsonlPath = join(projectDir, "sess-abc-123.jsonl");
    await writeFile(jsonlPath, '{"type":"user"}\n', "utf8");

    expect(await findClaudeSessionJsonl(configDir, cwd, "sess-abc-123")).toBe(jsonlPath);
    expect(await findClaudeSessionJsonl(configDir, cwd, "../escape")).toBeNull();
    expect(await findClaudeSessionJsonl(configDir, cwd, "missing-id")).toBeNull();
  });

  it("snapshots directory state and detects mutations for Claude write-isolation verification", async () => {
    const dir = await makeTempDir("gomsoon-cont-snap-");
    const filePath = join(dir, "sess.jsonl");
    await writeFile(filePath, '{"a":1}\n', "utf8");

    const before = await snapshotDirectoryState(dir);
    const same = await snapshotDirectoryState(dir);
    expect(snapshotsEqual(before, same)).toBe(true);

    await writeFile(filePath, '{"a":1}\n{"b":2}\n', "utf8");
    const after = await snapshotDirectoryState(dir);
    expect(snapshotsEqual(before, after)).toBe(false);
  });

  it("detects Gemini --session-file support via CLI --help and exports valid handoff session file", async () => {
    const dir = await makeTempDir("gomsoon-cont-gemini-");
    const supportedBin = join(dir, "fake-gemini-supported.mjs");
    await writeFile(
      supportedBin,
      '#!/usr/bin/env node\nconsole.log("Options:\\n  --acp\\n  --session-file <path>  Import session");\n',
      "utf8",
    );
    await chmod(supportedBin, 0o755);

    const unsupportedBin = join(dir, "fake-gemini-old.mjs");
    await writeFile(
      unsupportedBin,
      '#!/usr/bin/env node\nconsole.log("Options:\\n  --acp\\n");\n',
      "utf8",
    );
    await chmod(unsupportedBin, 0o755);

    const testEnv = { PATH: process.env["PATH"] ?? "" };
    expect(await detectGeminiSessionFileSupport(supportedBin, testEnv)).toBe(true);
    expect(await detectGeminiSessionFileSupport(unsupportedBin, testEnv)).toBe(false);

    const outPath = await writeGeminiHandoffSessionFile(dir, "chat-1", [
      {
        id: "m1",
        role: "user",
        text: "Fix tests",
        timestamp: "2026-12-23T00:00:00.000Z",
        streaming: false,
        toolCalls: [],
      },
      {
        id: "m2",
        role: "assistant",
        text: "Checked package.json",
        timestamp: "2026-12-23T00:01:00.000Z",
        streaming: false,
        toolCalls: [{ id: "tc-1", name: "Read", status: "done", summary: "package.json" }],
      },
    ]);
    const raw = JSON.parse(await readFile(outPath, "utf8")) as { messages: unknown[] };
    expect(raw.messages).toHaveLength(2);
  });

  it("builds bounded structured context handoff preserving prior transcript, partial output, and tool-call state", () => {
    const prompt = buildStructuredContextHandoff({
      priorMessages: [
        {
          id: "u1",
          role: "user",
          text: "Inspect auth module",
          timestamp: "2026-12-23T00:00:00.000Z",
          streaming: false,
          toolCalls: [],
        },
        {
          id: "a1",
          role: "assistant",
          text: "Auth module uses OAuth2.",
          timestamp: "2026-12-23T00:00:10.000Z",
          streaming: false,
          toolCalls: [],
        },
      ],
      currentUserPrompt: "Refactor token refresh and run tests",
      partialAssistantText: "I updated token-refresh.ts and started running vitest.",
      currentTurnToolCalls: [
        {
          id: "tc-1",
          name: "Edit",
          status: "done",
          summary: "src/token-refresh.ts",
          output: "Applied edit successfully",
        },
        {
          id: "tc-2",
          name: "Bash",
          status: "running",
          summary: "pnpm test",
        },
      ],
      reason: "quota_exhausted",
    });

    expect(prompt).toContain("Inspect auth module");
    expect(prompt).toContain("Auth module uses OAuth2.");
    expect(prompt).toContain("Refactor token refresh and run tests");
    expect(prompt).toContain("I updated token-refresh.ts");
    expect(prompt).toContain("[done] Edit (src/token-refresh.ts)");
    expect(prompt).toContain("[interrupted] Bash (pnpm test)");
    expect(prompt).toContain("without blindly repeating");
  });

  it("rejects symlinks and leading-dash session IDs in findClaudeSessionJsonl, detects symlink additions in snapshots, and redacts secrets in handoffs", async () => {
    const dir = await makeTempDir("gomsoon-cont-sec-");
    const cwd = join(dir, "repo");
    const configDir = join(dir, "acct1");
    await mkdir(cwd, { recursive: true });
    const outsideSecret = join(dir, "secret.jsonl");
    await writeFile(outsideSecret, '{"token":"sk-ant-supersecret123456"}\n', "utf8");

    const encoded = cwd.replace(/[^a-zA-Z0-9_-]/g, "-");
    const projectDir = join(configDir, "projects", encoded);
    await mkdir(projectDir, { recursive: true });
    await symlink(outsideSecret, join(projectDir, "symlink-sess.jsonl"));

    // M-05: symlink escape must be rejected
    expect(await findClaudeSessionJsonl(configDir, cwd, "symlink-sess")).toBeNull();
    // M-06: leading dash session ID must be rejected
    expect(await findClaudeSessionJsonl(configDir, cwd, "-bad-flag")).toBeNull();

    // M-05: snapshotDirectoryState must detect symlink creation
    const snapDir = join(dir, "snap");
    await mkdir(snapDir, { recursive: true });
    const snapBefore = await snapshotDirectoryState(snapDir);
    await symlink(outsideSecret, join(snapDir, "evil-link"));
    const snapAfter = await snapshotDirectoryState(snapDir);
    expect(snapshotsEqual(snapBefore, snapAfter)).toBe(false);

    // M-15: secrets are redacted in structured context handoff and Gemini handoff session file
    const prompt = buildStructuredContextHandoff({
      priorMessages: [
        {
          id: "u1",
          role: "user",
          text: "Use Bearer super-secret-token-xyz",
          timestamp: "2026-12-23T00:00:00.000Z",
          streaming: false,
          toolCalls: [],
        },
      ],
      currentUserPrompt: "Continue",
      partialAssistantText: "Found key sk-ant-secretvalue99999",
      currentTurnToolCalls: [
        {
          id: "tc-1",
          name: "Bash",
          status: "done",
          summary: "env",
          output: "API_KEY=ghp_1234567890abcdef",
        },
      ],
      reason: "quota_exhausted",
      secretValues: ["super-secret-token-xyz"],
    });
    expect(prompt).not.toContain("super-secret-token-xyz");
    expect(prompt).not.toContain("sk-ant-secretvalue99999");
    expect(prompt).not.toContain("ghp_1234567890abcdef");
  });

  it("redacts staged Claude fork JSONL, redacts boundary-straddling tool secrets before slicing, and writes Gemini ToolCallRecord schema", async () => {
    const baseDir = await makeTempDir("gomsoon-pass2-continuity-");
    const srcJsonl = join(baseDir, "source.jsonl");
    await writeFile(
      srcJsonl,
      `${JSON.stringify({
        type: "assistant",
        message: {
          content: "Leaked key sk-ant-secretvalue99999 and AIzaSyD1234567890abcdefghij and custom-secret-val",
        },
      })}\n`,
      "utf8",
    );

    // P2-M03: stageClaudeForkSourceJsonl redacts secrets while keeping source intact
    const { stageDir, stagedJsonlPath } = await stageClaudeForkSourceJsonl(baseDir, srcJsonl, [
      "custom-secret-val",
    ]);
    const stagedRaw = await readFile(stagedJsonlPath, "utf8");
    expect(stagedRaw).not.toContain("sk-ant-secretvalue99999");
    expect(stagedRaw).not.toContain("AIzaSyD1234567890abcdefghij");
    expect(stagedRaw).not.toContain("custom-secret-val");
    expect(JSON.parse(stagedRaw.trim()).message.content).toContain("[REDACTED]");
    // Original source file remains untouched
    expect(await readFile(srcJsonl, "utf8")).toContain("custom-secret-val");
    await rm(stageDir, { recursive: true, force: true });

    // P2-M04 + P2-M09: secret straddling char 600 must be redacted BEFORE slicing,
    // and Gemini handoff session file must export args/result/timestamp + projectHash.
    const boundaryOutput = `${"x".repeat(585)} Bearer secretTokenStraddlingBoundary1234567890 trailing`;
    const handoffPrompt = buildStructuredContextHandoff({
      priorMessages: [],
      currentUserPrompt: "Continue",
      partialAssistantText: "",
      currentTurnToolCalls: [
        {
          id: "tc-boundary",
          name: "Bash",
          status: "done",
          summary: "cmd",
          output: boundaryOutput,
        },
      ],
      reason: "quota_exhausted",
    });
    expect(handoffPrompt).not.toContain("secretTokenStraddlingBoundary");

    const geminiFile = await writeGeminiHandoffSessionFile(
      baseDir,
      "sess-gem-1",
      [
        {
          id: "m1",
          role: "user",
          text: "Run check",
          timestamp: "2026-12-23T02:00:00.000Z",
          streaming: false,
          toolCalls: [],
        },
        {
          id: "m2",
          role: "assistant",
          text: "Checking",
          timestamp: "2026-12-23T02:00:01.000Z",
          streaming: false,
          toolCalls: [
            {
              id: "tc-1",
              name: "run_shell_command",
              status: "done",
              summary: "ls",
              input: JSON.stringify({ command: "ls -la" }),
              output: boundaryOutput,
            },
          ],
        },
      ],
      [],
      "/tmp/project-a",
    );
    const parsedGemini = JSON.parse(await readFile(geminiFile, "utf8"));
    expect(typeof parsedGemini.projectHash).toBe("string");
    expect(parsedGemini.projectHash).toHaveLength(64);
    const tc = parsedGemini.messages[1].toolCalls[0];
    expect(tc.args).toEqual({ command: "ls -la" });
    expect(tc.timestamp).toBe("2026-12-23T02:00:01.000Z");
    expect(tc.result[0].functionResponse.response.output).not.toContain(
      "secretTokenStraddlingBoundary",
    );
    expect(tc.result[0].functionResponse.response.output).toContain("[REDACTED]");

    // P3-M02 + P3-M09: key-aware JSON redaction in staged JSONL and Gemini tool args (opaque token values + __proto__ safety)
    const opaqueJsonl = join(baseDir, "opaque.jsonl");
    await writeFile(
      opaqueJsonl,
      `${JSON.stringify({
        type: "assistant",
        tool_use: {
          input: {
            access_token: "opaque-value-no-prefix-999",
            client_secret: "opaque-client-secret-888",
            normal: "ok",
          },
        },
      })}\n`,
      "utf8",
    );
    const stagedOpaque = await stageClaudeForkSourceJsonl(baseDir, opaqueJsonl);
    const parsedStaged = JSON.parse((await readFile(stagedOpaque.stagedJsonlPath, "utf8")).trim());
    expect(parsedStaged.tool_use.input.access_token).toBe("[REDACTED]");
    expect(parsedStaged.tool_use.input.client_secret).toBe("[REDACTED]");
    expect(parsedStaged.tool_use.input.normal).toBe("ok");
    await rm(stagedOpaque.stageDir, { recursive: true, force: true });
  });
});
