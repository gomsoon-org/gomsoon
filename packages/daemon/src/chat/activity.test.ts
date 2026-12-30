import { expect, it } from "vitest";
import { TurnActivity, unknownProcesses } from "./activity.js";
const shell = (command: string, id = "one") => ({
  id,
  name: "commandExecution",
  status: "running" as const,
  summary: "",
  input: JSON.stringify({ command }),
});

it("separates recent reads from active controls without exposing arguments", () => {
  const turn = new TurnActivity();
  const t = shell("/bin/zsh -lc 'adb -s secret shell input text private'");
  turn.observe(t, 0);
  turn.observe({ ...t, status: "done" }, 1500);
  turn.observe(shell("xcrun simctl io booted screenshot secret", "two"), 1700);
  expect(turn.rows(3500)).toEqual([
    { target: "iOS Simulator 2", action: "Screen", mode: "read", recent: false, seconds: 1 },
    { target: "Android device 1", action: "Input", mode: "control", recent: true, seconds: 2 },
  ]);
  turn.observe(shell("adb -s secret wait-for-device", "three"));
  expect(turn.rows().map((r) => r.mode)).toEqual(["read", "wait"]);
});
it("keeps tab identity and strips page data", () => {
  const a = new TurnActivity();
  for (const tabId of ["hidden", "other"])
    a.observe({
      ...shell("", tabId),
      name: "mcpToolCall",
      input: JSON.stringify({
        server: "playwright",
        tool: "browser_navigate",
        arguments: { tabId, url: "https://github.com/private?q=secret" },
      }),
    });
  expect(a.rows().map((r) => r.target)).toEqual(["github.com · Tab 1", "github.com · Tab 2"]);
  expect(JSON.stringify(a.rows())).not.toMatch(/private|secret|hidden|other/);
});
it("distinguishes Mac control from capture and ignores unrelated text", () => {
  const a = new TurnActivity();
  a.observe(shell("echo adb shell input tap 1 1"));
  a.observe(shell("screencapture -x out.png", "capture"));
  a.observe({
    ...shell("", "mac"),
    name: "mcpToolCall",
    input: JSON.stringify({
      server: "cua_repl",
      tool: "js",
      arguments: { code: "await app.pressKey('secret')" },
    }),
  });
  expect(a.rows().map((r) => r.mode)).toEqual(["read", "control"]);
  expect(
    unknownProcesses("/opt/sdk/adb -s private shell input tap 4 5\n/bin/cat secret\nadb start-server", []),
  ).toEqual([{ target: "Android device", action: "Input", mode: "control", recent: false }]);
});
it("refreshes device presence without leaking its serial", () => {
  const turn = new TurnActivity();
  turn.observe(shell("adb -s secret shell getprop"));
  expect(turn.rows(1, { android: new Map() })).toEqual([]);
  expect(turn.rows(2, { android: new Map([["secret", "Pixel"]]) })[0].target).toBe(
    "Android device 1 · Pixel",
  );
});
it("recognizes a browser navigation and subsequent read in the same space", () => {
  const turn = new TurnActivity();
  const start = 'ego-browser nodejs -e \'const t=await useTaskSpace("demo");const p=t.page("p1");';
  turn.observe({
    ...shell(start + 'await p.goto("https://example.com/private");await p.snapshot()\''),
    status: "done",
  });
  turn.observe(shell(start + "await p.snapshot()'", "read"));
  expect(turn.rows()).toMatchObject([{ target: "example.com · Tab 1", mode: "read" }]);
});
