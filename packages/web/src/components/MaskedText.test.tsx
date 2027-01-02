// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownContent } from "./MarkdownContent";
import { ToolActivity } from "./ToolActivity";
import { TimelineMessage } from "./TimelineMessage";
import { SecretRevealProvider } from "./MaskedText";
import type { ChatMessage } from "@gomsoon/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(ui: ReactNode): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(ui);
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

const fakeOpenAiKey = () => ["sk", "proj", "AbCdEf1234567890GhIjKlMnOpQr"].join("-");
const fakeGithubPat = () => ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
const fakePem = () =>
  [
    ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" "),
    "SyntheticKeyBody" + "0".repeat(48),
    ["-----END", "OPENSSH PRIVATE KEY-----"].join(" "),
  ].join("\n");

describe("Client-side secret masking and reveal UI", () => {
  it("masks secrets in assistant markdown prose, inline code, and code blocks with per-item reveal", () => {
    const key = fakeOpenAiKey();
    const pem = fakePem();
    const md = `Loaded \`${key}\` for staging.\n\n\`\`\`ssh\n${pem}\n\`\`\``;
    const host = mount(
      <SecretRevealProvider>
        <MarkdownContent text={md} />
      </SecretRevealProvider>,
    );

    expect(host.textContent).not.toContain(key);
    expect(host.textContent).not.toContain("SyntheticKeyBody");
    expect(host.textContent).toContain("••••••••••••");
    expect(host.textContent).toContain("Private key hidden (3 lines)");

    // Click Reveal on the first secret only; second stays masked.
    const revealButtons = [...host.querySelectorAll<HTMLButtonElement>('button[aria-label^="Reveal"]')];
    expect(revealButtons).toHaveLength(2);
    act(() => revealButtons[0]!.click());
    expect(host.textContent).toContain(key);
    expect(host.textContent).not.toContain("SyntheticKeyBody");

    // Click Hide to mask it again.
    const hideBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Hide secret"]')!;
    act(() => hideBtn.click());
    expect(host.textContent).not.toContain(key);
  });

  it("masks secrets in tool output and supports local reveal", () => {
    const token = fakeGithubPat();
    const host = mount(
      <SecretRevealProvider>
        <ToolActivity
          calls={[
            {
              id: "tc-1",
              name: "Bash",
              kind: "command",
              status: "done",
              summary: "env",
              output: `GITHUB_TOKEN=${token}\nNODE_ENV=production`,
            },
          ]}
          streaming={false}
          hasText={false}
          work={{ text: "1 command", failed: 0 }}
          notes={[]}
          cwd="/Users/dev/project"
          displayMode="detailed"
        />
      </SecretRevealProvider>,
    );

    expect(host.textContent).toContain("GITHUB_TOKEN=");
    expect(host.textContent).toContain("NODE_ENV=production");
    expect(host.textContent).not.toContain(token);

    const revealBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Reveal secret"]')!;
    act(() => revealBtn.click());
    expect(host.textContent).toContain(token);
  });

  it("copies masked text by default and copies raw value only when revealed", async () => {
    const key = fakeOpenAiKey();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const msg: ChatMessage = {
      id: "m-1",
      role: "assistant",
      text: `Key is ${key}`,
      timestamp: "2027-01-02T06:00:00.000Z",
      streaming: false,
      toolCalls: [],
    };

    const host = mount(
      <TimelineMessage
        msg={msg}
        sessionId="s-1"
        cwd="/Users/dev/project"
        provider="claude"
        reply={undefined}
        unanswered=""
        isStreaming={false}
        today="2027-01-02"
      />,
    );

    const copyBtn = () => host.querySelector<HTMLButtonElement>('button[aria-label="Copy response"]')!;

    // Copy while masked -> must copy redacted placeholder, not raw secret.
    await act(async () => {
      copyBtn().click();
    });
    expect(writeText).toHaveBeenLastCalledWith("Key is [REDACTED]");

    // Reveal -> Copy copies raw secret.
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Reveal secret"]')!.click());
    await act(async () => {
      copyBtn().click();
    });
    expect(writeText).toHaveBeenLastCalledWith(`Key is ${key}`);

    // Hide again -> Copy goes back to redacted placeholder.
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Hide secret"]')!.click());
    await act(async () => {
      copyBtn().click();
    });
    expect(writeText).toHaveBeenLastCalledWith("Key is [REDACTED]");
  });

  it("masks secrets on code block Copy until revealed", async () => {
    const key = fakeOpenAiKey();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const host = mount(
      <SecretRevealProvider>
        <MarkdownContent text={`\`\`\`bash\nexport OPENAI_API_KEY=${key}\n\`\`\``} />
      </SecretRevealProvider>,
    );

    const copyBtn = () => host.querySelector<HTMLButtonElement>("button.ws-copy-btn")!;
    act(() => copyBtn().click());
    expect(writeText).toHaveBeenLastCalledWith("export OPENAI_API_KEY=[REDACTED]");

    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Reveal secret"]')!.click());
    act(() => copyBtn().click());
    expect(writeText).toHaveBeenLastCalledWith(`export OPENAI_API_KEY=${key}`);
  });
});
