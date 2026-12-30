import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { ChatRuntimeManager } from "./chat-runtime.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "follow-ups-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const command = join(dir, "fake.mjs");
  await writeFile(
    command,
    `#!/usr/bin/env node
import readline from "node:readline";
const emit = value => console.log(JSON.stringify(value));
readline.createInterface({input:process.stdin}).on("line", line => {
 const msg = JSON.parse(line);
 if (msg.type !== "user") return;
 const text = msg.message.content;
 if(text==="before init") return;
 emit({type:"system",subtype:"init",session_id:"fixture"});
 if(text==="hold") return;
 if(text==="permission") {
   emit({type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text:"Working"}}});
   emit({type:"control_request",request_id:"perm",request:{subtype:"can_use_tool",tool_name:"Bash",input:{command:"echo hi"}}});
   return;
 }
 emit({type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text:String(text)}}});
 setTimeout(()=>{emit({type:"result",subtype:"success",is_error:false,result:text});process.exit(0)},150);
});`,
  );
  await chmod(command, 0o755);
  const open = async () => {
    const chat = await ChatRuntimeManager.create({
      homeDir: dir,
      getConfig: () => DaemonConfigSchema.parse({ providers: { claude: { command } } }),
      resolveWorkspace: (id) => ({
        id,
        name: "demo",
        cwd: dir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    });
    cleanup.push(() => chat.dispose());
    return chat;
  };
  const chat = await open();
  const { sessionId: id } = await chat.createSession({
    workspaceId: "demo",
    provider: "claude",
    mode: "ask",
  });
  const queue = (prompt: string) =>
    chat.sendTurn(id, { prompt, behavior: "queue", clientRequestId: prompt.padEnd(16, "_") });
  return { chat, id, open, queue };
}

it("combines queued edits in admission order and deduplicates a retry after delivery", async () => {
  const { chat, id, queue } = await fixture();
  await chat.sendTurn(id, { prompt: "start" });
  await Promise.all([queue("first"), queue("second"), queue("second"), queue("drop")]);
  const [a, , c] = chat.peekSession(id)!.queue!;
  await chat.followUp(id, { action: "edit", id: a!.id, prompt: "edited" });
  await chat.followUp(id, { action: "delete", id: c!.id });
  await vi.waitFor(() => expect(chat.peekSession(id)?.queue).toEqual([]), { timeout: 5000 });
  await chat.waitForIdle(id);
  await queue("second");
  expect(
    chat
      .peekSession(id)
      ?.messages.filter((m) => m.role === "user")
      .map((m) => m.text),
  ).toEqual(["start", "edited\n\nsecond"]);
});

it("persists paused work and shared preferences across restart, then joins a new request", async () => {
  const { chat, id, queue, open } = await fixture();
  await chat.sendTurn(id, { prompt: "hold" });
  await queue("later");
  await chat.followUp(id, { action: "settings", behavior: "queue", sendKey: "modEnter" });
  await chat.cancelTurn(id);
  await chat.waitForIdle(id);
  await chat.dispose();
  const next = await open();
  expect(next.peekSession(id)).toMatchObject({
    queuePaused: true,
    queue: [{ prompt: "later" }],
    followUpSettings: { behavior: "queue", sendKey: "modEnter" },
  });
  await next.sendTurn(id, { prompt: "continue" }, { noWiderAccess: true });
  await next.waitForIdle(id);
  expect(next.peekSession(id)?.messages.at(-2)?.text).toBe("later\n\ncontinue");
});

it("leaves a permission pending for Queue, denies it for Steer and delivers the entire batch", async () => {
  const { chat, id, queue } = await fixture();
  await chat.sendTurn(id, { prompt: "permission" });
  await vi.waitFor(() => expect(chat.peekSession(id)?.pendingPermissions).toHaveLength(1), { timeout: 4000 });
  await queue("one");
  expect(chat.peekSession(id)?.pendingPermissions).toHaveLength(1);
  await chat.sendTurn(id, { prompt: "two", behavior: "steer" });
  expect(chat.peekSession(id)?.pendingPermissions).toHaveLength(0);
  const messages = chat.peekSession(id)!.messages;
  expect(messages.at(-2)?.steerAt).toMatchObject({
    replyId: messages.at(-1)!.id, text: 7, tools: 0,
  });
  expect(
    chat
      .peekSession(id)
      ?.messages.filter((m) => m.role === "user")
      .map((m) => m.text),
  ).toEqual(["permission", "one\n\ntwo"]);
});

it("keeps the original instructions when steering before the CLI opens a session", async () => {
  const { chat, id } = await fixture();
  await chat.sendTurn(id, { prompt: "before init" });
  await chat.sendTurn(id, { prompt: "also this", behavior: "steer" });
  await chat.waitForIdle(id);
  const reply = chat.peekSession(id)?.messages.at(-1)?.text;
  expect(reply).toContain("before init");
  expect(reply).toContain("also this");
}, 10000);
