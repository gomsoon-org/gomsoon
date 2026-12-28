import { describe, expect, it } from "vitest";
import {
  agentInput,
  changesCommand,
  draftOf,
  validateAgentDraft,
  type CustomAgent,
} from "./custom-agents";

const saved: CustomAgent = {
  id: "acp-1",
  revision: 4,
  name: "Local agent",
  executable: "/opt/bin/agent",
  args: ["--acp", "two words"],
  env: { API_TOKEN: null, LOG_LEVEL: "debug" },
  enabled: true,
};

describe("custom agent drafts", () => {
  it("creates an agent without an id or revision", () => {
    const input = agentInput({
      name: "  New agent ",
      executable: " /opt/bin/new ",
      args: "--acp\n\n--name=two words\n",
      env: [
        { key: " API_TOKEN ", value: "typed" },
        { key: "", value: "" },
      ],
    });
    expect(input).toStrictEqual({
      name: "New agent",
      executable: "/opt/bin/new",
      args: ["--acp", "--name=two words"],
      env: { API_TOKEN: "typed" },
      enabled: true,
    });
  });

  it("never fills a saved secret into the form, and sends null to keep it", () => {
    const draft = draftOf(saved);
    expect(draft.env).toEqual([
      { key: "API_TOKEN", value: "", saved: null },
      { key: "LOG_LEVEL", value: "debug", saved: "debug" },
    ]);
    expect(agentInput(draft, saved)).toStrictEqual({
      id: "acp-1",
      revision: 4,
      name: "Local agent",
      executable: "/opt/bin/agent",
      args: ["--acp", "two words"],
      env: { API_TOKEN: null, LOG_LEVEL: "debug" },
      enabled: true,
    });
  });

  it("sends a replaced secret, leaves out a removed variable and keeps a disabled agent disabled", () => {
    const draft = draftOf(saved);
    draft.env = [{ ...draft.env[0]!, value: "next" }];
    expect(agentInput(draft, { ...saved, enabled: false })).toMatchObject({
      env: { API_TOKEN: "next" },
      enabled: false,
    });
  });

  it("keeps untouched arguments exactly, including blank ones", () => {
    const odd = { ...saved, args: ["", "line one\nline two"] };
    const input = agentInput(draftOf(odd), odd);
    expect(input.args).toEqual(odd.args);
    expect(changesCommand(input, odd)).toBe(false);
  });

  it("counts only the executable and arguments as a command change", () => {
    const change = (patch: Partial<ReturnType<typeof draftOf>>) =>
      changesCommand(agentInput({ ...draftOf(saved), ...patch }, saved), saved);
    expect(change({ name: "Renamed", env: [] })).toBe(false);
    expect(change({ executable: "/opt/bin/other" })).toBe(true);
    expect(change({ args: "--acp" })).toBe(true);
    expect(change({ args: "two words\n--acp" })).toBe(true);
  });

  it("requires a name, an executable and distinct, well-formed variable names", () => {
    const draft = draftOf();
    expect(validateAgentDraft(draft)).toMatchObject({
      name: expect.any(String),
      executable: expect.any(String),
    });
    const named = { ...draft, name: "A", executable: "a" };
    expect(validateAgentDraft(named)).toEqual({});
    expect(validateAgentDraft({ ...named, env: [{ key: "1BAD", value: "x" }] }).env).toBeTruthy();
    expect(validateAgentDraft({ ...named, env: [{ key: "", value: "x" }] }).env).toBeTruthy();
    expect(
      validateAgentDraft({ ...named, env: [{ key: "A", value: "1" }, { key: "A ", value: "2" }] }).env,
    ).toBeTruthy();
  });
});
