import { describe, expect, it } from "vitest";
import { Presence } from "./presence.js";

function setup() {
  const env = { visible: true, focused: true, time: 0, connected: true };
  const sent: Array<string | null> = [];
  const presence = new Presence(
    { isVisible: () => env.visible, hasFocus: () => env.focused, now: () => env.time },
    (chatId) => {
      if (env.connected) sent.push(chatId);
      return env.connected;
    },
  );
  return { env, sent, presence };
}

describe("what this client has on screen", () => {
  it("reports the chat once, and none while the window is hidden or in the background", () => {
    const { env, sent, presence } = setup();
    presence.show("chat-1");
    presence.update();
    env.focused = false;
    presence.update();
    env.focused = true;
    env.visible = false;
    presence.update();
    env.visible = true;
    presence.update();
    expect(sent).toEqual(["chat-1", null, "chat-1"]);
  });

  it("counts the user as away after three minutes without input", () => {
    const { env, sent, presence } = setup();
    presence.show("chat-1");
    env.time = 179_999;
    presence.update();
    env.time = 180_000;
    presence.update();
    presence.input();
    expect(sent).toEqual(["chat-1", null, "chat-1"]);
  });

  it("says it again after a reconnect or a send that did not go", () => {
    const { env, sent, presence } = setup();
    env.connected = false;
    presence.show("chat-1");
    env.connected = true;
    presence.update();
    presence.reconnected();
    expect(sent).toEqual(["chat-1", "chat-1"]);
  });
});
