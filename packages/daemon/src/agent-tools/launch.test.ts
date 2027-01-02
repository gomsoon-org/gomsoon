import { describe, expect, it } from "vitest";
import {
  CONFIRM_SOCKET_ENV,
  CONFIRM_TOKEN_ENV,
  SESSION_ID_ENV,
  WORKSPACE_ID_ENV,
  withConfirmEnv,
  withSessionEnv,
} from "./launch.js";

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

describe("withConfirmEnv", () => {
  it("sets confirmation socket and token without mutating input env", () => {
    const base = { PATH: "/usr/bin" };
    const next = withConfirmEnv(base, {
      socketPath: "/tmp/gomsoon/confirm.sock",
      token: "tok-1234",
    });
    expect(next[CONFIRM_SOCKET_ENV]).toBe("/tmp/gomsoon/confirm.sock");
    expect(next[CONFIRM_TOKEN_ENV]).toBe("tok-1234");
    expect(base).toEqual({ PATH: "/usr/bin" });
  });

  it("strips inherited confirmation socket and token when given null", () => {
    const next = withConfirmEnv(
      {
        PATH: "/usr/bin",
        [CONFIRM_SOCKET_ENV]: "/tmp/old.sock",
        [CONFIRM_TOKEN_ENV]: "tok-old",
      },
      null,
    );
    expect(CONFIRM_SOCKET_ENV in next).toBe(false);
    expect(CONFIRM_TOKEN_ENV in next).toBe(false);
    expect(next["PATH"]).toBe("/usr/bin");
  });
});
