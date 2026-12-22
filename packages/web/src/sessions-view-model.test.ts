import { describe, expect, it } from "vitest";
import type { ImportedSessionRecord, WorkspaceRecord } from "@gomsoon/protocol";
import {
  buildBulkImportSummary,
  formatRelativeTime,
  groupSessionsByWorkspace,
  sumPendingActiveSessions,
} from "./sessions-view-model";

describe("@gomsoon/web sessions view-model", () => {
  const workspaces: WorkspaceRecord[] = [
    {
      id: "ws-1",
      name: "gomsoon",
      cwd: "/Users/dev/Desktop/projects/gomsoon",
      createdAt: "2026-12-22T01:00:00.000Z",
      updatedAt: "2026-12-22T01:00:00.000Z",
    },
    {
      id: "ws-2",
      name: "sample",
      cwd: "/Users/dev/Desktop/projects/sample",
      createdAt: "2026-12-22T01:00:00.000Z",
      updatedAt: "2026-12-22T01:00:00.000Z",
    },
  ];

  const sessions: ImportedSessionRecord[] = [
    {
      id: "s-1",
      workspaceId: "ws-1",
      provider: "antigravity",
      nativeId: "ag-1",
      cwd: "/Users/dev/Desktop/projects/gomsoon",
      title: "Bulk import architecture",
      firstPromptPreview: "Import all active sessions",
      lastPromptPreview: "Import all active sessions",
      updatedAt: "2026-12-22T08:00:00.000Z",
      importedAt: "2026-12-22T08:01:00.000Z",
      archivedAt: null,
      messageCount: 8,
      transcriptTruncated: false,
    },
    {
      id: "s-2",
      workspaceId: "ws-1",
      provider: "claude",
      nativeId: "cl-1",
      cwd: "/Users/dev/Desktop/projects/gomsoon",
      title: "Archived experiment",
      firstPromptPreview: "Old",
      lastPromptPreview: "Old",
      updatedAt: "2026-12-22T05:00:00.000Z",
      importedAt: "2026-12-22T05:01:00.000Z",
      archivedAt: "2026-12-22T06:00:00.000Z",
      messageCount: 2,
      transcriptTruncated: false,
    },
    {
      id: "s-3",
      workspaceId: "ws-2",
      provider: "codex",
      nativeId: "cx-1",
      cwd: "/Users/dev/Desktop/projects/sample",
      title: "Fix custom model selection",
      firstPromptPreview: "Keep minor version",
      lastPromptPreview: "Keep minor version",
      updatedAt: "2026-12-22T07:00:00.000Z",
      importedAt: "2026-12-22T07:01:00.000Z",
      archivedAt: null,
      messageCount: 5,
      transcriptTruncated: false,
    },
  ];

  it("groups active imported sessions by workspace and filters by keyword", () => {
    const grouped = groupSessionsByWorkspace(workspaces, sessions, "");
    expect(grouped).toHaveLength(2);
    expect(grouped[0]?.workspace.id).toBe("ws-1");
    expect(grouped[0]?.sessions.map((s) => s.id)).toEqual(["s-1"]);
    expect(grouped[1]?.workspace.id).toBe("ws-2");
    expect(grouped[1]?.sessions.map((s) => s.id)).toEqual(["s-3"]);

    const filtered = groupSessionsByWorkspace(workspaces, sessions, "minor");
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.sessions.map((s) => s.id)).toEqual(["s-3"]);

    const withArchived = groupSessionsByWorkspace(workspaces, sessions, "", {
      includeArchived: true,
    });
    expect(withArchived[0]?.sessions.map((s) => s.id)).toEqual(["s-1", "s-2"]);
  });

  it("sums pending active sessions and formats bulk import summary and relative time", () => {
    expect(sumPendingActiveSessions({ claude: 4, codex: 2, antigravity: 10 })).toBe(16);
    expect(
      buildBulkImportSummary({
        importedCount: 16,
        skippedAlreadyImportedCount: 3,
        workspacesCreated: 2,
        failedCount: 0,
      }),
    ).toContain("16 active sessions");
    expect(
      formatRelativeTime("2026-12-22T08:00:00.000Z", Date.parse("2026-12-22T08:05:00.000Z")),
    ).toBe("5m ago");
  });
});
