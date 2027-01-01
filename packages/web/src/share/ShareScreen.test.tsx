// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { backStack } from "../lib/back-stack";
import { draftWithShare, ShareScreen, type ShareScreenProps } from "./ShareScreen";

let node: HTMLDivElement;
let root: Root;
const spies = { onWrite: vi.fn(), onRemovePhoto: vi.fn(), onCancel: vi.fn(), onAdd: vi.fn(async () => undefined), onRetry: vi.fn(), onPair: vi.fn() };
const photo = (index: number, name: string) => ({ share: "a", index, name, mimeType: "image/png", size: 3, path: `/p/${index}` });
const base: ShareScreenProps = {
  review: { message: "", photos: [photo(0, "one.png"), photo(1, "two.png")], problems: [], busy: false },
  photoUrl: path => `local:${path}`,
  host: { name: "Studio Mac", phase: "connected" },
  chats: [{ id: "c1", title: "Fix login", place: "demo · main" }, { id: "c2", title: "Plan site", place: "Recents" }],
  projects: [{ id: "p1", name: "demo", workspaceId: "w1", newWorktreeOnSend: true }],
  draftOf: () => ({ written: false, files: 0, takesPhotos: true }),
  ...spies,
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  node = document.body.appendChild(document.createElement("div"));
  root = createRoot(node);
});
afterEach(() => {
  act(() => root.unmount());
  node.remove();
  vi.unstubAllGlobals();
});

const render = (over: Partial<ShareScreenProps> = {}) => act(() => root.render(<ShareScreen {...base} {...over} />));
const button = (name: string) =>
  [...node.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name)!;
const pick = (title: string) => act(() =>
  [...node.querySelectorAll("label")].find(l => l.textContent!.includes(title))!.querySelector("input")!.click());

it("names the Mac, shows each photo, and starts without a chat", () => {
  render();
  expect(node.textContent).toContain("Studio Mac");
  expect(node.textContent).toContain("Connected");
  expect([...node.querySelectorAll("img")].map(i => i.getAttribute("src"))).toEqual(["local:/p/0", "local:/p/1"]);
  expect(node.querySelector("input:checked")).toBeNull();
  expect(button("Add to draft").disabled).toBe(true);
});

it("adds to the chat that was picked last", async () => {
  render();
  pick("Fix login");
  pick("Plan site");
  await act(async () => button("Add to draft").click());
  expect(spies.onAdd).toHaveBeenCalledExactlyOnceWith({ chat: "c2" });
});

it("starts a new chat in Recents or in a project", async () => {
  render();
  pick("New chat");
  await act(async () => button("Add to draft").click());
  expect(spies.onAdd).toHaveBeenLastCalledWith({ workspaceId: null });
  const project = node.querySelector("select")!;
  act(() => { project.value = "p1"; project.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => button("Add to draft").click());
  expect(spies.onAdd).toHaveBeenLastCalledWith({ workspaceId: "w1", newWorktreeOnSend: true });
});

it("says when the chat already has a draft, and when the photos do not fit", () => {
  render({ draftOf: target => "chat" in target && target.chat === "c1" ? { written: true, files: 2, takesPhotos: true } : { written: false, files: 99, takesPhotos: true } });
  pick("Fix login");
  expect(node.textContent).toContain("Your unsent draft stays");
  pick("Plan site");
  expect(node.textContent).toContain("room for 1 more");
  expect(button("Add to draft").disabled).toBe(true);
});

it("keeps the content and waits while the Mac is offline", () => {
  render({ host: { name: "Studio Mac", phase: "offline" } });
  pick("Fix login");
  expect(button("Add to draft").disabled).toBe(true);
  expect(node.textContent).toContain("kept on this phone");
  act(() => button("Retry").click());
  expect(spies.onRetry).toHaveBeenCalled();
  render();
  expect(button("Add to draft").disabled).toBe(false);
});

it("asks to pair first when no Mac is paired", () => {
  render({ host: null });
  expect(node.querySelectorAll("input[type=radio]")).toHaveLength(0);
  act(() => button("Pair with Mac").click());
  expect(spies.onPair).toHaveBeenCalled();
  expect(button("Add to draft")).toBeUndefined();
});

it("drops the choice when that chat is gone", () => {
  render();
  pick("Fix login");
  render({ chats: [base.chats[1]!] });
  expect(button("Add to draft").disabled).toBe(true);
});

it("asks again when the project for a new chat is gone", () => {
  render();
  pick("New chat");
  const project = node.querySelector("select")!;
  act(() => { project.value = "p1"; project.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(button("Add to draft").disabled).toBe(false);
  render({ projects: [] });
  expect(button("Add to draft").disabled).toBe(true);
  expect(node.querySelector("select")!.selectedOptions[0]!.textContent).toBe("Choose a project");
});

it("holds photos back from an AI that does not accept them", () => {
  const draftOf = () => ({ written: false, files: 0, takesPhotos: false });
  render({ draftOf });
  pick("Fix login");
  expect(node.textContent).toContain("does not accept photos");
  expect(button("Add to draft").disabled).toBe(true);
  render({ draftOf, review: { ...base.review, message: "https://a.example", photos: [] } });
  expect(button("Add to draft").disabled).toBe(false);
});

it("removes a photo, and cancels from the button and from Android back", () => {
  render();
  act(() => button("Remove photo 2 of 2, two.png").click());
  expect(spies.onRemovePhoto).toHaveBeenCalledWith(base.review.photos[1]);
  act(() => button("Cancel").click());
  act(() => { backStack.back(); });
  expect(spies.onCancel).toHaveBeenCalledTimes(2);
});

it("explains what did not arrive and offers nothing empty", () => {
  render({ review: { message: " ", photos: [], busy: false, problems: [
    { reason: "unreadable", name: "a.png" }, { reason: "unreadable", name: "b.png" }, { reason: "unsupported", name: "clip.mp4" },
  ] } });
  const alert = node.querySelector("[role=alert]")!.textContent!;
  expect(alert).toContain("a.png, b.png");
  expect(alert).toContain("Share it again");
  expect(alert).toContain("clip.mp4");
  pick("Fix login");
  expect(button("Add to draft").disabled).toBe(true);
});

it("counts photos that came without a name", () => {
  const unnamed = { reason: "unreadable", name: "photo" };
  const named = ["a.png", "b.png", "c.png"].map((name) => ({ reason: "unreadable", name }));
  const alert = (problems: ShareScreenProps["review"]["problems"]) => {
    render({ review: { message: "", photos: [], busy: false, problems } });
    return node.querySelector("[role=alert]")!.textContent;
  };
  expect(alert([unnamed])).toContain("Could not open a photo.");
  expect(alert([unnamed, unnamed, named[0]!])).toContain("Could not open a.png, 2 photos.");
  expect(alert([...named, unnamed, unnamed])).toContain("Could not open a.png, b.png, c.png and 2 more.");
});

it("shows why adding failed and lets the user try again", async () => {
  spies.onAdd.mockRejectedValueOnce(new Error("one.png could not be read"));
  render();
  pick("Fix login");
  await act(async () => button("Add to draft").click());
  expect(node.querySelector("[role=alert]")!.textContent).toContain("one.png could not be read");
  expect(button("Add to draft").disabled).toBe(false);
});

it("locks the screen while the content is being added", () => {
  render();
  pick("Fix login");
  render({ review: { ...base.review, busy: true } });
  expect(button("Adding…").disabled).toBe(true);
  expect(button("Cancel").disabled).toBe(true);
  act(() => { backStack.back(); });
  expect(spies.onCancel).not.toHaveBeenCalled();
});

it("puts shared text below a draft, even when the draft ends with the same words", () => {
  expect(draftWithShare("", "link")).toBe("link");
  expect(draftWithShare("Fix this\n", "link")).toBe("Fix this\n\nlink");
  expect(draftWithShare("say ok", "ok")).toBe("say ok\n\nok");
  expect(draftWithShare("keep ", "")).toBe("keep ");
  const skill = { text: "/review", skills: [{ start: 0, name: "review" }] };
  expect(draftWithShare(skill, "link")).toEqual({ text: "/review\n\nlink", skills: skill.skills });
  const replies = [{ id: "r", quote: "q", answer: "a" }] as never;
  expect(draftWithShare({ text: "", skills: [], replies }, "link")).toEqual({ text: "link", skills: [], replies });
});
