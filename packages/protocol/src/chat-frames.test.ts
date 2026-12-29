import { expect, it } from "vitest";
import { ChatSessionStateSchema, ChatFrameWriter, ChatFrameReader } from "./index.js";

const at = "2026-12-29T00:00:00.000Z";
const session = ChatSessionStateSchema.parse({
  sessionId: "demo", workspaceId: "w", cwd: "/Users/dev", provider: "claude", updatedAt: at,
  title: "Demo", status: "running", revision: 1,
  messages: [{ id: "a", role: "assistant", text: "x".repeat(424000), timestamp: at }],
});
const event = (revision: number, text = session.messages[0]!.text) => ({
  type: "chat_session_updated" as const,
  session: { ...session, revision, status: revision === 1 ? "running" as const : "idle" as const,
    messages: [{ ...session.messages[0]!, text }] },
});
const wire = (value: unknown) => JSON.parse(JSON.stringify(value));

it("sends just the change and reconstructs the exact chat independently of streamed edits", () => {
  const writer = new ChatFrameWriter();
  const reader = new ChatFrameReader();
  const first = reader.read(wire(writer.write(event(1))))!;
  (first.session as typeof session).messages[0]!.text = "partial";
  const patch = writer.write(event(2));
  expect(JSON.stringify(patch).length).toBeLessThan(1000);
  expect(reader.read(wire(patch))).toEqual(wire(event(2)));
  for (const next of [event(3, session.messages[0]!.text + "🌍"), event(4, "short"), event(5, "")]) {
    expect(reader.read(wire(writer.write(next)))).toMatchObject(wire(next));
  }
});

it("rejects a missing baseline even when revisions coincide and starts fresh on reconnect", () => {
  const writer = new ChatFrameWriter();
  const reader = new ChatFrameReader();
  reader.read(wire(writer.write(event(1))));
  writer.write(event(2));
  const patch = wire(writer.write(event(2)));
  expect(reader.read(patch)).toBeNull();
  expect(new ChatFrameReader().read(patch)).toBeNull();
  expect(new ChatFrameReader().read(wire(new ChatFrameWriter().write(event(2))))).toMatchObject(wire(event(2)));
});
