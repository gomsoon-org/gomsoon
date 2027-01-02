import { describe, expect, it } from "vitest";
import type { ChatToolCall } from "@gomsoon/protocol";
import type { UnifiedSidebarSession } from "../workspace-state";
import {
  collectSubagentTree,
  escalateSidebarStatus,
  extractToolSubagentId,
  isSubagentSession,
  rootParentId,
} from "./subagents";

function makeUnified(
  id: string,
  overrides: Partial<UnifiedSidebarSession> = {},
): UnifiedSidebarSession {
  return {
    id,
    workspaceId: "ws-1",
    projectId: "ws-1",
    provider: "codex",
    title: id,
    cwd: "/Users/dev/project",
    updatedAt: "2027-01-01T10:00:00.000Z",
    isImported: false,
    status: "idle",
    pendingPermissionCount: 0,
    ...overrides,
  };
}

describe("subagents helpers", () => {
  it("identifies subagent sessions by parentSessionId or parentId", () => {
    expect(isSubagentSession({ parentSessionId: "chat-1" })).toBe(true);
    expect(isSubagentSession({ parentId: "chat-1" })).toBe(true);
    expect(isSubagentSession({})).toBe(false);
  });

  it("collects direct and nested subagents in stable creation order and excludes side chats", () => {
    const sessions = [
      { sessionId: "root", createdAt: "2027-01-01T09:00:00.000Z", updatedAt: "2027-01-01T10:00:00.000Z" },
      { sessionId: "child-2", parentSessionId: "root", createdAt: "2027-01-01T09:05:00.000Z", updatedAt: "2027-01-01T09:06:00.000Z" },
      { sessionId: "child-1", parentSessionId: "root", createdAt: "2027-01-01T09:01:00.000Z", updatedAt: "2027-01-01T09:10:00.000Z" },
      { sessionId: "grandchild", parentSessionId: "child-1", createdAt: "2027-01-01T09:02:00.000Z", updatedAt: "2027-01-01T09:03:00.000Z" },
      { sessionId: "side", parentSessionId: "root", sideChat: { parentSessionId: "root" }, createdAt: "2027-01-01T09:03:00.000Z", updatedAt: "2027-01-01T09:04:00.000Z" },
      { sessionId: "other", createdAt: "2027-01-01T09:00:00.000Z", updatedAt: "2027-01-01T09:00:00.000Z" },
    ];
    expect(collectSubagentTree(sessions, "root").map((s) => s.sessionId)).toEqual([
      "child-1",
      "grandchild",
      "child-2",
    ]);
  });

  it("escalates child needs_input above all, running work above child failures, and child failures above idle/done", () => {
    const runningParent = makeUnified("p1", { status: "running" });
    const idleParent = makeUnified("p3", { status: "idle", sidebarOutcome: "done" });
    const quotaParent = makeUnified("p4", { status: "waiting_for_quota" });
    const awaitingParent = makeUnified("p5", { status: "idle", sidebarOutcome: "waiting" });
    const failedParent = makeUnified("p6", { status: "error" });
    const waitingChild = makeUnified("c1", { parentId: "p1", status: "waiting_permission", pendingPermissionCount: 1 });
    const failedChild = makeUnified("c2", { parentId: "p1", status: "error" });
    const restartFailedChild = makeUnified("c2b", { parentId: "p5", status: "idle", sidebarOutcome: "failed" });
    const doneChild = makeUnified("c3", { parentId: "p1", status: "idle", sidebarOutcome: "done" });
    const runningChild = makeUnified("c4", { parentId: "p3", status: "running" });
    const awaitingChild = makeUnified("c5", { parentId: "p3", status: "idle", sidebarOutcome: "waiting" });

    expect(escalateSidebarStatus(runningParent, [waitingChild, failedChild])).toBe("needs_input");
    expect(escalateSidebarStatus(runningParent, [failedChild, doneChild])).toBe("active");
    expect(escalateSidebarStatus(runningParent, [doneChild])).toBe("active");
    expect(escalateSidebarStatus(awaitingParent, [restartFailedChild, runningChild, doneChild])).toBe("active");
    expect(escalateSidebarStatus(awaitingParent, [restartFailedChild, doneChild])).toBe("failed");
    expect(escalateSidebarStatus(awaitingParent, [awaitingChild, restartFailedChild])).toBe("failed");
    expect(escalateSidebarStatus(idleParent, [failedChild, runningChild])).toBe("active");
    expect(escalateSidebarStatus(idleParent, [runningChild, doneChild])).toBe("active");
    expect(escalateSidebarStatus(idleParent, [awaitingChild])).toBe("active");
    expect(escalateSidebarStatus(idleParent, [failedChild, doneChild])).toBe("failed");
    expect(escalateSidebarStatus(idleParent, [doneChild])).toBe("done");
    expect(escalateSidebarStatus(quotaParent, [runningChild])).toBe("waiting");
    expect(escalateSidebarStatus(quotaParent, [failedChild, runningChild])).toBe("waiting");
    expect(escalateSidebarStatus(quotaParent, [failedChild])).toBe("failed");
    expect(escalateSidebarStatus(quotaParent, [waitingChild])).toBe("needs_input");
    expect(escalateSidebarStatus(failedParent, [runningChild])).toBe("failed");
    expect(
      escalateSidebarStatus(makeUnified("p2", { status: "waiting_permission", pendingPermissionCount: 1 }), [failedChild]),
    ).toBe("needs_input");
  });

  it("resolves root parent ID across multi-level subagent chains and handles cycles safely", () => {
    const map = {
      root: { sessionId: "root" },
      child: { sessionId: "child", parentSessionId: "root" },
      grand: { sessionId: "grand", parentSessionId: "child" },
      loopA: { sessionId: "loopA", parentSessionId: "loopB" },
      loopB: { sessionId: "loopB", parentSessionId: "loopA" },
    };
    expect(rootParentId(map, "grand")).toBe("root");
    expect(rootParentId(map, "child")).toBe("root");
    expect(rootParentId(map, "root")).toBeNull();
    expect(rootParentId(map, "loopA")).toBe("loopB");
  });

  it("extracts subagent chat IDs from create_agent output and agent tool inputs", () => {
    const created: ChatToolCall = {
      id: "t1",
      name: "mcp__gomsoon__create_agent",
      status: "done",
      summary: "Spec Review",
      output: '{"agentId":"chat-abc-123","next":"End your turn"}',
    };
    const statusCheck: ChatToolCall = {
      id: "t2",
      name: "send_agent_message",
      status: "done",
      summary: "",
      input: '{"agentId":"chat-def-456","prompt":"continue"}',
    };
    const unrelated: ChatToolCall = {
      id: "t3",
      name: "read_file",
      status: "done",
      summary: "README.md",
      output: "plain text",
    };

    expect(extractToolSubagentId(created)).toBe("chat-abc-123");
    expect(extractToolSubagentId(statusCheck)).toBe("chat-def-456");
    expect(extractToolSubagentId(unrelated)).toBeNull();
  });
});
