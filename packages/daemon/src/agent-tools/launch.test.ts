import { describe, expect, it } from "vitest";
import { SESSION_ID_ENV, WORKSPACE_ID_ENV, withSessionEnv } from "./launch.js";

describe("withSessionEnv", () => {
  it("sets session and workspace IDs without mutating the input env", () => {
    const base = { PATH: "/usr/bin" };
    const next = withSessionEnv(base, {
      sessionId: "chat-1234",
      workspaceId: "ws-5678",
    });
    expect(next[SESSION_ID_ENV]).toBe("chat-1234");
    expect(next[WORKSPACE_ID_ENV]).toBe("ws-5678");
    expect(next["PATH"]).toBe("/usr/bin");
    expect(base).toEqual({ PATH: "/usr/bin" });
  });

  it("strips inherited session and workspace IDs when given null", () => {
    const next = withSessionEnv(
      {
        PATH: "/usr/bin",
        [SESSION_ID_ENV]: "chat-old",
        [WORKSPACE_ID_ENV]: "ws-old",
      },
      null,
    );
    expect(SESSION_ID_ENV in next).toBe(false);
    expect(WORKSPACE_ID_ENV in next).toBe(false);
    expect(next["PATH"]).toBe("/usr/bin");
  });
});
