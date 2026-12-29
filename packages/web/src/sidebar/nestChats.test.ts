import type { WorkspaceSummary } from "@gomsoon/protocol";
import { describe, expect, it } from "vitest";
import { moveAmongSiblings, nestByParent, withDescendants } from "./nestChats";

const chat = (id: string, parentId?: string): WorkspaceSummary => ({
  id,
  projectId: "p",
  name: id,
  parentId,
  status: "idle",
  archived: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});
const shape = (rows: WorkspaceSummary[]) => nestByParent(rows).map((r) => `${r.ws.id}:${r.depth}`);

describe("chats started by other chats", () => {
  it("finds a chat with all chats below it, even in a loop", () => {
    const rows = [chat("leaf", "child"), chat("child", "root"), chat("root", "leaf"), chat("other")];
    expect(withDescendants(rows, "root")).toEqual(["root", "child", "leaf"]);
    expect(withDescendants(rows, "other")).toEqual(["other"]);
  });

  it("puts a chat under the chat that started it, keeping the list's order among siblings", () => {
    const rows = [chat("notes"), chat("test", "cause"), chat("logs", "cause"), chat("cause")];
    expect(shape(rows)).toEqual(["notes:0", "cause:0", "test:1", "logs:1"]);
  });

  it("nests further for agents started by agents", () => {
    expect(shape([chat("c", "b"), chat("b", "a"), chat("a")])).toEqual(["a:0", "b:1", "c:2"]);
  });

  it("keeps a chat at the top when its parent is not in the list", () => {
    expect(shape([chat("child", "elsewhere"), chat("other")])).toEqual(["child:0", "other:0"]);
  });

  it("never loses a chat when parents form a loop", () => {
    expect(shape([chat("a", "b"), chat("b", "a"), chat("self", "self")]).sort()).toEqual([
      "a:0",
      "b:1",
      "self:0",
    ]);
  });

  it("moves a chat past its sibling together with its own agents", () => {
    const nested = nestByParent([chat("p1"), chat("c1", "p1"), chat("p2")]);
    const after = (ids: string[]) =>
      nestByParent(ids.map((id) => nested.find((r) => r.ws.id === id)!.ws)).map((r) => r.ws.id);
    expect(after(moveAmongSiblings(nested, "p1", 1)!)).toEqual(["p2", "p1", "c1"]);
    expect(after(moveAmongSiblings(nested, "p2", -1)!)).toEqual(["p2", "p1", "c1"]);
    expect(moveAmongSiblings(nested, "c1", 1)).toBeNull();
    expect(moveAmongSiblings(nested, "p1", -1)).toBeNull();
  });
});
