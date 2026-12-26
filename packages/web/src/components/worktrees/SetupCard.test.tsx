import { setupClipped, workspaceTerminal } from "./setup-view";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SetupCardView } from "./SetupCard";

const card = (
  commands: string[],
  { busy = false, clipped = false, error = null as string | null } = {},
) =>
  renderToStaticMarkup(
    <SetupCardView
      commands={commands}
      busy={busy}
      clipped={clipped}
      error={error}
      onDecide={() => undefined}
    />,
  );

describe("setup commands card", () => {
  it("shows every command and both answers", () => {
    const html = card(["pnpm install", "cp .env.example .env"]);
    expect(html).toContain("pnpm install\ncp .env.example .env");
    expect(html).toContain("Run commands");
    expect(html).toContain("Skip");
    expect(html).not.toContain("disabled");
  });

  it("makes characters that would hide or reorder a command visible", () => {
    const html = card(["echo safe\u202e; rm -rf ~\u200b\r\u001b[2K"]);
    expect(html).toContain("echo safe[U+202E]; rm -rf ~[U+200B][U+000D][U+001B][2K");
  });

  it("marks blank characters that are not ordinary spaces", () => {
    expect(card(["a\u00a0b\u3164c\u2800d"])).toContain("a[U+00A0]b[U+3164]c[U+2800]d");
  });

  it("counts a long run of blanks instead of letting it push text out of sight", () => {
    expect(card([`pnpm install${" ".repeat(1800)}; touch x`])).toContain(
      "pnpm install[1800 spaces]; touch x",
    );
    expect(card([`a${"\t ".repeat(6)}b`])).toContain("a[12 spaces or tabs]b");
    expect(card(["if true; then\n    echo yes\nfi"])).toContain("then\n    echo yes");
  });

  it("says so before the commands when not all of them are in view", () => {
    expect(card(["true"])).not.toContain("Scroll to read");
    const html = card(["true"], { clipped: true });
    expect(html.indexOf("Scroll to read all of it")).toBeGreaterThan(-1);
    expect(html.indexOf("Scroll to read all of it")).toBeLessThan(html.indexOf("<pre"));
  });

  it("cannot be answered twice, and says why it failed", () => {
    expect(card(["true"], { busy: true }).match(/disabled=""/g)).toHaveLength(2);
    expect(card(["true"], { error: "Setup commands could not be started: no shell" })).toContain(
      "could not be started",
    );
  });
});

it("warns about horizontal and vertical clipping, allowing a pixel of rounding", () => {
  const box = { scrollWidth: 101, clientWidth: 100, scrollHeight: 60, clientHeight: 60 };
  expect(setupClipped(box)).toBe(false);
  expect(setupClipped({ ...box, scrollWidth: 102 })).toBe(true);
  expect(setupClipped({ ...box, scrollHeight: 62 })).toBe(true);
});

it("finds setup output again beside a running shell in each workspace", () => {
  const shell = { id: "s", workspaceId: "a", status: "running" } as const;
  const setup = { id: "t", workspaceId: "a", status: "exited", purpose: "setup" } as const;
  const other = { ...setup, id: "other", workspaceId: "b" };
  const list = [shell, other, setup];
  expect(workspaceTerminal(list, "b", "t")).toBe(other);
  expect(workspaceTerminal(list, "a", null)).toBe(setup);
  expect(workspaceTerminal([shell, other], "a", null)).toBe(shell);
  expect(workspaceTerminal(list, "c", null)).toBeNull();
});
