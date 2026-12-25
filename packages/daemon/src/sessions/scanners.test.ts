import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractAntigravityTranscript,
  scanAntigravitySessions,
} from "./antigravity-scanner.js";
import { extractClaudeTranscript, scanClaudeSessions } from "./claude-scanner.js";
import { extractCodexTranscript, scanCodexSessions } from "./codex-scanner.js";

describe("native CLI session scanners", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it("scans Claude Code sessions, respects custom-title, skips noise, and extracts transcript with tool calls", async () => {
    const claudeDir = await makeTempDir("gomsoon-claude-");
    const projectDir = join(claudeDir, "projects", "-Users-cw-gomsoon");
    await mkdir(projectDir, { recursive: true });

    const validPath = join(projectDir, "claude-sess-1.jsonl");
    const validLines = [
      JSON.stringify({
        type: "user",
        isMeta: true,
        sessionId: "claude-sess-1",
        cwd: "/Users/dev/gomsoon",
        timestamp: "2026-12-22T01:00:00.000Z",
        message: { role: "user", content: "<local-command-caveat>ignored</local-command-caveat>" },
      }),
      JSON.stringify({
        type: "user",
        sessionId: "claude-sess-1",
        cwd: "/Users/dev/gomsoon",
        timestamp: "2026-12-22T01:01:00.000Z",
        message: { role: "user", content: "Fix sidebar sync race condition" },
      }),
      "{not valid json line",
      JSON.stringify({
        type: "assistant",
        sessionId: "claude-sess-1",
        cwd: "/Users/dev/gomsoon",
        timestamp: "2026-12-22T01:02:00.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Checking the daemon websocket handler." },
            {
              type: "tool_use",
              id: "tu-1",
              name: "Read",
              input: { file_path: "packages/daemon/src/index.ts" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "custom-title",
        sessionId: "claude-sess-1",
        customTitle: "Sidebar WS Race Fix",
      }),
    ];
    await writeFile(validPath, `${validLines.join("\n")}\n`, "utf8");

    // Sidechain subagent file should be excluded
    await writeFile(
      join(projectDir, "claude-sidechain.jsonl"),
      `${JSON.stringify({
        type: "user",
        isSidechain: true,
        sessionId: "claude-sidechain",
        cwd: "/Users/dev/gomsoon",
        timestamp: "2026-12-22T01:03:00.000Z",
        message: { role: "user", content: "Subagent internal prompt" },
      })}\n`,
      "utf8",
    );

    // Metadata generation prompt should be excluded
    await writeFile(
      join(projectDir, "claude-meta-gen.jsonl"),
      `${JSON.stringify({
        type: "user",
        sessionId: "claude-meta-gen",
        cwd: "/Users/dev/gomsoon",
        timestamp: "2026-12-22T01:04:00.000Z",
        message: {
          role: "user",
          content: "Generate metadata for a coding agent based on the user prompt. Foo",
        },
      })}\n`,
      "utf8",
    );

    // Claude slash-command XML tags should format into readable command text
    await writeFile(
      join(projectDir, "claude-cmd-1.jsonl"),
      `${JSON.stringify({
        type: "user",
        sessionId: "claude-cmd-1",
        cwd: "/Users/dev/gomsoon",
        timestamp: "2026-12-22T01:05:00.000Z",
        message: {
          role: "user",
          content:
            "<command-message>rigor-dev</command-message>\n<command-name>/rigor-dev</command-name>\n<command-args>issue #2</command-args>",
        },
      })}\n`,
      "utf8",
    );

    const found = await scanClaudeSessions({ claudeDir });
    expect(found).toHaveLength(2);
    const cmdSess = found.find((s) => s.nativeId === "claude-cmd-1");
    expect(cmdSess?.title).toBe("/rigor-dev issue #2");
    const sess1 = found.find((s) => s.nativeId === "claude-sess-1")!;
    expect(sess1).toMatchObject({
      provider: "claude",
      nativeId: "claude-sess-1",
      cwd: "/Users/dev/gomsoon",
      title: "Sidebar WS Race Fix",
      firstPromptPreview: "Fix sidebar sync race condition",
    });

    const transcript = await extractClaudeTranscript(sess1.sourcePath, {
      sessionId: "imp-claude-1",
      nativeId: "claude-sess-1",
    });
    expect(transcript.messages).toHaveLength(2);
    expect(transcript.messages[0]).toMatchObject({
      role: "user",
      text: "Fix sidebar sync race condition",
    });
    expect(transcript.messages[1]).toMatchObject({
      role: "assistant",
      text: "Checking the daemon websocket handler.",
    });
    expect(transcript.messages[1]!.toolCalls).toEqual([
      expect.objectContaining({
        id: "tu-1",
        name: "Read",
        status: "done",
      }),
    ]);
  });

  it("scans active Codex sessions, excludes archived_sessions, strips AGENTS.md boilerplate, and reads tool calls", async () => {
    const codexDir = await makeTempDir("gomsoon-codex-");
    const activeDir = join(codexDir, "sessions", "2026", "12", "22");
    const archivedDir = join(codexDir, "archived_sessions");
    await mkdir(activeDir, { recursive: true });
    await mkdir(archivedDir, { recursive: true });

    await writeFile(
      join(codexDir, "session_index.jsonl"),
      `${JSON.stringify({ id: "codex-1", thread_name: "Renamed Codex Thread" })}\n`,
      "utf8",
    );

    const activeFile = join(activeDir, "rollout-2026-12-22T10-00-00-codex-1.jsonl");
    const lines = [
      JSON.stringify({
        timestamp: "2026-12-22T02:00:00.000Z",
        type: "session_meta",
        payload: { id: "codex-1", cwd: "/Users/dev/sample" },
      }),
      JSON.stringify({
        timestamp: "2026-12-22T02:00:01.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "# AGENTS.md instructions\n<INSTRUCTIONS>rules</INSTRUCTIONS>" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-22T02:00:02.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Audit the relay frame ceiling" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-22T02:00:05.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "fc-1",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "pnpm test" }),
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-22T02:00:08.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Verified 1 MiB max payload limit." }],
        },
      }),
    ];
    await writeFile(activeFile, `${lines.join("\n")}\n`, "utf8");

    // Archived Codex session must NOT be discovered
    await writeFile(
      join(archivedDir, "rollout-2026-12-20T01-00-00-codex-archived.jsonl"),
      `${JSON.stringify({
        timestamp: "2026-12-20T01:00:00.000Z",
        type: "session_meta",
        payload: { id: "codex-archived", cwd: "/Users/dev/sample" },
      })}\n${JSON.stringify({
        timestamp: "2026-12-20T01:00:01.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Old archived session" }],
        },
      })}\n`,
      "utf8",
    );

    const found = await scanCodexSessions({ codexDir });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      provider: "codex",
      nativeId: "codex-1",
      cwd: "/Users/dev/sample",
      title: "Renamed Codex Thread",
      firstPromptPreview: "Audit the relay frame ceiling",
    });

    const transcript = await extractCodexTranscript(found[0]!.sourcePath, {
      sessionId: "imp-codex-1",
      nativeId: "codex-1",
    });
    expect(transcript.messages).toHaveLength(2);
    expect(transcript.messages[0]?.text).toBe("Audit the relay frame ceiling");
    expect(transcript.messages[1]?.text).toBe("Verified 1 MiB max payload limit.");
    expect(transcript.messages[1]?.toolCalls).toEqual([
      expect.objectContaining({ id: "fc-1", name: "exec_command" }),
    ]);
  });

  it("scans active Antigravity sessions, decodes percent-encoded file:// URIs, skips archived/internal, and reads brain transcript.jsonl", async () => {
    const geminiDir = await makeTempDir("gomsoon-gemini-");
    const agDir = join(geminiDir, "antigravity-cli");
    const cacheDir = join(agDir, "cache");
    const brainLogs = join(agDir, "brain", "ag-active-1", ".system_generated", "logs");
    await mkdir(cacheDir, { recursive: true });
    await mkdir(brainLogs, { recursive: true });

    await writeFile(
      join(cacheDir, "conversation_metadata.json"),
      JSON.stringify({
        conversations: {
          "ag-active-1": {
            is_internal: false,
            summary: {
              ID: "ag-active-1",
              Title: "Sample report review",
              Preview: "Check the report",
              NumSteps: 4,
              UpdatedAt: "2026-12-22T05:00:00.000Z",
              WorkspaceURIs: [
                "file:///Users/dev/Desktop/projects/%C3%BCbersicht",
              ],
              Archived: false,
              Internal: false,
            },
          },
          "ag-archived-1": {
            is_internal: false,
            summary: {
              ID: "ag-archived-1",
              Title: "Archived item",
              Preview: "Should not appear",
              NumSteps: 3,
              UpdatedAt: "2026-12-22T04:00:00.000Z",
              WorkspaceURIs: ["file:///Users/dev/Desktop/projects/gomsoon"],
              Archived: true,
              Internal: false,
            },
          },
          "ag-internal-1": {
            is_internal: true,
            summary: {
              ID: "ag-internal-1",
              Title: "Internal worker",
              Preview: "Hidden",
              NumSteps: 2,
              UpdatedAt: "2026-12-22T04:00:00.000Z",
              WorkspaceURIs: ["file:///Users/dev/Desktop/projects/gomsoon"],
              Archived: false,
              Internal: true,
            },
          },
          "ag-empty-1": {
            is_internal: false,
            summary: {
              ID: "ag-empty-1",
              Title: "",
              Preview: "",
              NumSteps: 0,
              UpdatedAt: "0001-01-01T00:00:00Z",
              WorkspaceURIs: ["file:///Users/dev/Desktop/projects/gomsoon"],
              Archived: false,
              Internal: false,
            },
          },
        },
      }),
      "utf8",
    );

    const agLines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-22T05:00:00Z",
        content: "<USER_REQUEST>\nCheck the report\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        type: "TOOL_CALL",
        tool_name: "read_file",
        status: "DONE",
        created_at: "2026-12-22T05:00:02Z",
        content: "report.md",
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-22T05:00:05Z",
        content: "The report review is done.",
      }),
    ];
    await writeFile(join(brainLogs, "transcript.jsonl"), `${agLines.join("\n")}\n`, "utf8");

    const found = await scanAntigravitySessions({ geminiDir });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      provider: "antigravity",
      nativeId: "ag-active-1",
      cwd: "/Users/dev/Desktop/projects/übersicht",
      title: "Sample report review",
      firstPromptPreview: "Check the report",
    });

    const transcript = await extractAntigravityTranscript(found[0]!, {
      sessionId: "imp-ag-1",
    });
    expect(transcript.messages).toHaveLength(2);
    expect(transcript.messages[0]?.text).toBe("Check the report");
    expect(transcript.messages[1]?.text).toBe("The report review is done.");
    expect(transcript.messages[1]?.toolCalls).toHaveLength(1);
  });

  it("unwraps Antigravity USER_REQUEST with trailing metadata blocks while preserving unwrapped messages mentioning tags", async () => {
    const geminiDir = await makeTempDir("gomsoon-ag-unwrap-");
    const agDir = join(geminiDir, "antigravity-cli");
    const cacheDir = join(agDir, "cache");
    const brainLogs = join(agDir, "brain", "ag-meta-1", ".system_generated", "logs");
    await mkdir(cacheDir, { recursive: true });
    await mkdir(brainLogs, { recursive: true });

    await writeFile(
      join(cacheDir, "conversation_metadata.json"),
      JSON.stringify({
        conversations: {
          "ag-meta-1": {
            is_internal: false,
            summary: {
              ID: "ag-meta-1",
              Title: "Metadata wrapper test",
              Preview: "Reply with the single word: ok",
              NumSteps: 6,
              UpdatedAt: "2026-12-25T12:00:00.000Z",
              WorkspaceURIs: ["file:///Users/dev/gomsoon"],
              Archived: false,
              Internal: false,
            },
          },
        },
      }),
      "utf8",
    );

    const agLines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-25T12:00:00Z",
        content: [
          "<USER_REQUEST>",
          "Reply with the single word: ok",
          "</USER_REQUEST>",
          "<ADDITIONAL_METADATA>",
          "The current local time is: 2026-12-25T12:00:00+11:00.",
          "<SKILL>Some skill note</SKILL>",
          "</ADDITIONAL_METADATA>",
          "<USER_SETTINGS_CHANGE>",
          "The user changed setting Model Selection.",
          "</USER_SETTINGS_CHANGE>",
        ].join("\n"),
      }),
      JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-12-25T12:01:00Z",
        content: [
          "<USER_REQUEST>",
          "Fix </USER_REQUEST> and <ADDITIONAL_METADATA> parsing",
          "</USER_REQUEST>",
          "<ADDITIONAL_METADATA>",
          "The current local time is: 2026-12-25T12:01:00+11:00.",
          "</ADDITIONAL_METADATA>",
        ].join("\n"),
      }),
      JSON.stringify({
        step_index: 2,
        type: "USER_INPUT",
        created_at: "2026-12-25T12:02:00Z",
        content: "Please inspect <USER_REQUEST> and <ADDITIONAL_METADATA> in logs",
      }),
      JSON.stringify({
        step_index: 3,
        type: "USER_INPUT",
        created_at: "2026-12-25T12:03:00Z",
        content: "<USER_REQUEST>example</USER_REQUEST> is how agy wraps prompts",
      }),
      JSON.stringify({
        step_index: 4,
        type: "USER_INPUT",
        created_at: "2026-12-25T12:04:00Z",
        content: "<USER_REQUEST>foo</USER_REQUEST>\n<ADDITIONAL_METADATA>unclosed",
      }),
    ];
    await writeFile(join(brainLogs, "transcript.jsonl"), `${agLines.join("\n")}\n`, "utf8");

    const found = await scanAntigravitySessions({ geminiDir });
    const transcript = await extractAntigravityTranscript(found[0]!, {
      sessionId: "imp-ag-meta",
    });
    expect(transcript.messages.map((m) => m.text)).toEqual([
      "Reply with the single word: ok",
      "Fix </USER_REQUEST> and <ADDITIONAL_METADATA> parsing",
      "Please inspect <USER_REQUEST> and <ADDITIONAL_METADATA> in logs",
      "<USER_REQUEST>example</USER_REQUEST> is how agy wraps prompts",
      "<USER_REQUEST>foo</USER_REQUEST>\n<ADDITIONAL_METADATA>unclosed",
    ]);
  });

  it("returns empty arrays for missing directories and throws on unreadable roots", async () => {
    const missing = join(tmpdir(), `gomsoon-missing-${Date.now()}`);
    await expect(scanClaudeSessions({ claudeDir: missing })).resolves.toEqual([]);
    await expect(scanCodexSessions({ codexDir: missing })).resolves.toEqual([]);
    await expect(scanAntigravitySessions({ geminiDir: missing })).resolves.toEqual([]);

    if (process.getuid?.() !== 0) {
      const denied = await makeTempDir("gomsoon-denied-");
      const projects = join(denied, "projects");
      await mkdir(projects, { recursive: true });
      await chmod(projects, 0o000);
      try {
        await expect(scanClaudeSessions({ claudeDir: denied })).rejects.toThrow();
      } finally {
        await chmod(projects, 0o700);
      }
    }
  });

  it("handles large files past 64 KiB boilerplate, refreshes renamed Codex titles, bounds transcripts to 200 messages, and blocks Antigravity path traversal", async () => {
    // 1. Antigravity path traversal via nativeId must not read outside brain/
    const geminiDir = await makeTempDir("gomsoon-ag-trav-");
    const agDir = join(geminiDir, "antigravity-cli");
    await mkdir(join(agDir, "cache"), { recursive: true });
    await writeFile(
      join(agDir, "cache", "conversation_metadata.json"),
      JSON.stringify({
        conversations: {
          "../../escape": {
            summary: {
              ID: "../../escape",
              Title: "Sneaky",
              Preview: "Sneaky preview",
              NumSteps: 1,
              UpdatedAt: "2026-12-22T05:00:00.000Z",
              WorkspaceURIs: ["file:///Users/dev/gomsoon"],
              Archived: false,
              Internal: false,
            },
          },
        },
      }),
      "utf8",
    );
    const agFound = await scanAntigravitySessions({ geminiDir });
    expect(agFound[0]?.transcriptPath).toBeUndefined();

    // 2. Large (>170 KiB) Codex session with 90 KiB boilerplate before first user prompt + title rename
    const codexDir = await makeTempDir("gomsoon-codex-large-");
    const activeDir = join(codexDir, "sessions", "2026", "12", "22");
    await mkdir(activeDir, { recursive: true });
    const bigBoilerplate = `# AGENTS.md instructions\n${"x".repeat(90_000)}`;
    const bigTail = "y".repeat(90_000);
    const largeFile = join(activeDir, "rollout-2026-12-22T08-00-00-codex-big.jsonl");
    await writeFile(
      largeFile,
      [
        JSON.stringify({
          timestamp: "2026-12-22T08:00:00.000Z",
          type: "session_meta",
          payload: { id: "codex-big", cwd: "/Users/dev/gomsoon" },
        }),
        JSON.stringify({
          timestamp: "2026-12-22T08:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: bigBoilerplate }],
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-22T08:00:02.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Real prompt buried past 90KB" }],
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-22T08:00:03.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: bigTail }],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      join(codexDir, "session_index.jsonl"),
      `${JSON.stringify({ id: "codex-big", thread_name: "Initial Title" })}\n`,
      "utf8",
    );
    const firstScan = await scanCodexSessions({ codexDir });
    expect(firstScan).toHaveLength(1);
    expect(firstScan[0]?.title).toBe("Initial Title");
    expect(firstScan[0]?.firstPromptPreview).toBe("Real prompt buried past 90KB");

    // Rename in session_index.jsonl with same line count -> cache must NOT return stale title
    await writeFile(
      join(codexDir, "session_index.jsonl"),
      `${JSON.stringify({ id: "codex-big", thread_name: "Renamed Title" })}\n`,
      "utf8",
    );
    const secondScan = await scanCodexSessions({ codexDir });
    expect(secondScan[0]?.title).toBe("Renamed Title");

    // 3. Streaming transcript cap bounds >200 messages cleanly
    const claudeDir = await makeTempDir("gomsoon-claude-cap-");
    const cProj = join(claudeDir, "projects", "-cap");
    await mkdir(cProj, { recursive: true });
    const capPath = join(cProj, "cap-1.jsonl");
    const manyLines: string[] = [];
    for (let i = 0; i < 205; i++) {
      manyLines.push(
        JSON.stringify({
          type: "user",
          uuid: `u-${i}`,
          sessionId: "cap-1",
          cwd: "/Users/dev/gomsoon",
          timestamp: "2026-12-22T08:00:00.000Z",
          message: { role: "user", content: `Turn ${i}` },
        }),
      );
    }
    await writeFile(capPath, `${manyLines.join("\n")}\n`, "utf8");
    const tr = await extractClaudeTranscript(capPath, {
      sessionId: "imp-cap",
      nativeId: "cap-1",
    });
    expect(tr.truncated).toBe(true);
    expect(tr.totalMessages).toBe(205);
    expect(tr.messages).toHaveLength(200);
    expect(tr.messages[0]?.text).toBe("Turn 5");
    expect(tr.messages[199]?.text).toBe("Turn 204");
  });
});
