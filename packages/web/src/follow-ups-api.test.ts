import { afterEach, describe, expect, it, vi } from "vitest";
import { sendFollowUpAction } from "./api";
import { sharedRemoteClient } from "./remote-client";

const session = {
  sessionId: "s/1",
  workspaceId: "w1",
  provider: "claude",
  title: "Chat",
  cwd: "/repo",
  updatedAt: "2026-12-27T00:00:00.000Z",
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("sendFollowUpAction", () => {
  it("posts to the chat on this Mac", async () => {
    const fetch = vi.fn(async (_path: string, _init?: RequestInit) => Response.json({ session }));
    vi.stubGlobal("fetch", fetch);
    await sendFollowUpAction("s/1", { action: "delete", id: "q1" });
    expect(fetch.mock.calls[0]![0]).toBe("/api/chat/sessions/s%2F1/follow-ups");
    expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "POST", body: '{"action":"delete","id":"q1"}' });
  });

  it("goes to the paired Mac in remote mode", async () => {
    vi.spyOn(sharedRemoteClient, "isRemoteMode").mockReturnValue(true);
    const request = vi.spyOn(sharedRemoteClient, "requestJson").mockResolvedValue({ session });
    const answer = await sendFollowUpAction("s/1", { action: "resume" });
    expect(request).toHaveBeenCalledWith("/api/chat/sessions/s%2F1/follow-ups", {
      method: "POST",
      body: '{"action":"resume"}',
      timeoutMs: undefined,
    });
    expect(answer.sessionId).toBe("s/1");
  });
});
