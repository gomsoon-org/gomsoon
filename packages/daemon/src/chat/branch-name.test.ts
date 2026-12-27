import { expect, it } from "vitest";
import { generateNames } from "./branch-name.js";

// The CLI sees the same account, a separate working folder and one message on stdin.
const cli = `
  const args = process.argv.slice(1);
  let input = "";
  process.stdin.setEncoding("utf8").on("data", (chunk) => input += chunk).on("end", () => {
    if (process.env.GOMSOON_MCP_TOKEN || process.cwd() === process.env.REPO) process.exit(1);
    if (args.join(" ").includes("example task") || !args.includes("selected-model")) process.exit(2);
    if (args.includes("app-server") || args.includes("--acp") || args.includes("--json")) process.exit(3);
    if (process.env.PROVIDER === "antigravity") {
      if (args.includes("--print") || !args.includes("--input-format") || !args.includes("--output-format")) process.exit(4);
      const event = JSON.parse(input);
      if (event.event !== "user" || !event.message.content.includes("example task")) process.exit(5);
      console.log(JSON.stringify({event: "init"}));
      console.log(JSON.stringify({event: "result", result: {status: "SUCCESS", response: process.env.ACCOUNT}}));
    } else {
      if (!input.includes("example task")) process.exit(6);
      console.log(process.env.ACCOUNT);
    }
  });
`;

it.each([
  ["claude", []],
  ["codex", ["app-server"]],
  ["codex", ["exec", "--json"]],
  ["gemini", ["--acp"]],
  ["antigravity", []],
] as const)("uses %s in a separate one-shot call (%j)", async (provider, prefix) => {
  const result = await generateNames(provider, {
    binaryPath: process.execPath,
    prefixArgs: ["-e", cli, "--", ...prefix],
    model: "selected-model",
    env: { ACCOUNT: JSON.stringify({ title: "Example task", branch: "example-task" }), PROVIDER: provider, REPO: process.cwd(), GOMSOON_MCP_TOKEN: "test" },
  }, "example task\nsecond line", new AbortController().signal, true);
  expect(result).toEqual({ title: "Example task", branch: "example-task" });
});
