import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withAttachmentPaths } from "../attachments/prompt.js";
import { ChatMessageSchema } from "@gomsoon/protocol";
import {
  buildProviderHandoff,
  buildStructuredContextHandoff,
  findClaudeSessionJsonl,
  snapshotDirectoryState,
  snapshotsEqual,
  stageClaudeForkSourceJsonl,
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
  it("keeps image bytes intact when staging a transcript for another account", async () => {
    const baseDir = await makeTempDir("gomsoon-cont-image-");
    const source = join(baseDir, "source.jsonl");
    // Base64 uses "/", so image data can look like the start of an OAuth code.
    const data = `iVBORw0KGgo+4/0AAAAAAAAAAAAAAAA${"Q".repeat(640)}==`;
    await writeFile(
      source,
      `${JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }],
        },
        toolUseResult: { type: "image", file: { base64: data } },
      })}\n`,
      "utf8",
    );
    const { stageDir, stagedJsonlPath } = await stageClaudeForkSourceJsonl(baseDir, source);
    const staged = JSON.parse((await readFile(stagedJsonlPath, "utf8")).trim());
    expect(staged.message.content[0].source.data).toBe(data);
    expect(staged.toolUseResult.file.base64).toBe(data);
    await rm(stageDir, { recursive: true, force: true });
  });

  it("redacts a secret in a base64 block that is not an image or PDF", async () => {
    const baseDir = await makeTempDir("gomsoon-cont-fake-image-");
    const source = join(baseDir, "source.jsonl");
    const secret = "SuperSecretValue1234567890";
    await writeFile(
      source,
      `${JSON.stringify({ source: { type: "base64", media_type: "text/plain", data: secret } })}\n`,
      "utf8",
    );
    const { stageDir, stagedJsonlPath } = await stageClaudeForkSourceJsonl(baseDir, source, [secret]);
    expect(await readFile(stagedJsonlPath, "utf8")).not.toContain(secret);
    await rm(stageDir, { recursive: true, force: true });
  });

  it("keeps the attachment folder with the file list when a handoff is trimmed", () => {
    const base = { timestamp: "", streaming: false, toolCalls: [] };
    const files = Array.from({ length: 5 }, (_, i) => ({
      id: String(i).padStart(32, "a"),
      name: `IMG_${i}.jpg`,
      mimeType: "image/jpeg",
      size: 1,
    }));
    const handoff = buildStructuredContextHandoff({
      priorMessages: withAttachmentPaths(
        [
          { ...base, id: "u", role: "user", text: "hello", attachments: files },
          { ...base, id: "a", role: "assistant", text: "z".repeat(11_850) },
        ],
        "/home/attachments/chat-1",
      ),
      currentUserPrompt: "now",
      partialAssistantText: "",
      currentTurnToolCalls: [],
      reason: "quota_exhausted",
    });
    expect(handoff).toContain("IMG_4.jpg");
    expect(handoff).toContain("/home/attachments/chat-1");
  });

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

    // M-15: secrets are redacted in structured context handoff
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

  it("redacts staged Claude fork JSONL and boundary-straddling tool secrets before slicing", async () => {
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

    // P2-M04 + P2-M09: secret straddling char 600 must be redacted BEFORE slicing.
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

    // P3-M02 + P3-M09: key-aware JSON redaction in staged JSONL (opaque token values + __proto__ safety)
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

describe("handing a chat to another provider", () => {
  const message = (role: "user" | "assistant" | "system", text: string, toolCalls: object[] = []) =>
    ChatMessageSchema.parse({ id: text.slice(0, 8) || "m", role, text, timestamp: "2026-01-01T00:00:00.000Z", toolCalls });
  const tool = (output: string, input = "ls") => ({ id: "t", name: "Bash", status: "done", summary: "ls", input, output });

  it("keeps the first request and the newest messages, with one gap, inside its limit", () => {
    const messages = [
      message("user", "FIRST request"),
      ...Array.from({ length: 60 }, (_, i) => message(i % 2 ? "user" : "assistant", `m${i} ${"x".repeat(1_500)}`)),
      message("system", "a plugin note"),
    ];
    const text = buildProviderHandoff({ priorMessages: messages, currentUserPrompt: "NOW" });
    expect(text.length).toBeLessThan(38_000);
    expect(text).toContain("FIRST request");
    expect(text).toContain("m59 ");
    expect(text).not.toContain("m2 ");
    expect(text).not.toContain("a plugin note");
    expect(text.split("[Earlier messages left out]")).toHaveLength(2);
    expect(text.indexOf("m58 ")).toBeLessThan(text.indexOf("m59 "));
    expect(text.trimEnd().endsWith("NOW")).toBe(true);
  });

  it("spends its room for tool results on the newest ones", () => {
    const messages = Array.from({ length: 10 }, (_, i) => message("assistant", `a${i}`, [tool(`result-${i} ${"y".repeat(5_000)}`)]));
    const text = buildProviderHandoff({ priorMessages: messages, currentUserPrompt: "NOW" });
    expect(text).toContain("result-9");
    expect(text).not.toContain("result-0");
    expect(text.length).toBeLessThan(12_000);
  });

  it("takes secrets out before it cuts, so no part of one is left", () => {
    const secret = "sk-abcdefghijklmnopqrstuvwxyz";
    for (let pad = 1_150; pad < 1_250; pad += 7) {
      const text = buildProviderHandoff({
        priorMessages: [message("assistant", secret, [tool(`${"z".repeat(pad)}${secret}${"z".repeat(2_000)}`, secret)])],
        currentUserPrompt: "NOW",
        secretValues: [secret],
      });
      expect(text).not.toContain("sk-abc");
      expect(text).not.toContain("uvwxyz");
    }
  });

  it("takes out what is left of a secret that was cut when the text was saved", () => {
    const secret = "opaque-value-0123456789";
    for (const n of [6, 12, secret.length - 1]) {
      const cut = tool(`the end ${secret.slice(0, n)}\n… [truncated]`, `${secret.slice(-n)} the start`);
      const input = {
        priorMessages: [message("assistant", `Error: ${secret.slice(0, n)}...`, [{ ...cut, name: `run ${secret}` }])],
        currentUserPrompt: "NOW",
        secretValues: [secret],
      };
      const text = buildProviderHandoff(input);
      expect(text).toContain("the end");
      expect(text).toContain("the start");
      expect(text).not.toContain("opaque");
      expect(text).not.toContain("456789");
    }
  });
});

it("masks even short configured agent secrets before handing off a message", () => {
  const input = { priorMessages: [], currentUserPrompt: "Token p4ss", agentSecrets: ["p4ss"] };
  expect(buildProviderHandoff(input)).not.toContain("p4ss");
  expect(buildStructuredContextHandoff({...input, partialAssistantText:"", currentTurnToolCalls:[], reason:"session_unavailable"})).not.toContain("p4ss");
});
