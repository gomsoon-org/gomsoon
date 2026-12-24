/**
 * A program connects to a local socket and writes one line, its question. The plugin shows it to
 * its own screen and writes back the line the screen answers with.
 *
 * Requests from the screen: `socket` (the path to connect to), `questions` (the ones waiting) and
 * `answer` ({ id, answer }). Events to the screen: `changed`.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PluginEntry } from "@gomsoon/plugin-sdk";
import { z } from "zod";

const Answer = z.object({ id: z.string(), answer: z.string().max(2000) });
const MAX_QUESTION_CHARS = 2000;

export default (async (gomsoon) => {
  const waiting = new Map<string, { question: string; socket: net.Socket }>();
  const changed = () => gomsoon.publish("changed");

  const server = net.createServer((socket) => {
    const id = randomUUID();
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      if (waiting.has(id)) return;
      text += chunk;
      const end = text.indexOf("\n");
      if (end < 0 && text.length <= MAX_QUESTION_CHARS) return;
      const question = text.slice(0, end < 0 ? MAX_QUESTION_CHARS : end);
      waiting.set(id, { question, socket });
      changed();
      void gomsoon.notify({ title: "A question is waiting", body: question, key: id });
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      if (waiting.delete(id)) changed();
    });
  });

  // A new folder only this user can open, so that nobody else can connect.
  const folder = await mkdtemp(path.join(tmpdir(), "gomsoon-ask-"));
  const socketPath = path.join(folder, "ask.sock");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  console.log(`Listening on ${socketPath}`);

  gomsoon.requests.handle("socket", () => socketPath);
  gomsoon.requests.handle("questions", () =>
    [...waiting].map(([id, { question }]) => ({ id, question })),
  );
  gomsoon.requests.handle("answer", (input) => {
    const { id, answer } = Answer.parse(input);
    const asked = waiting.get(id);
    if (!asked) throw new Error("That question is not waiting any more");
    waiting.delete(id);
    asked.socket.end(`${answer}\n`);
    changed();
    return { answered: true };
  });

  return async () => {
    for (const { socket } of waiting.values()) socket.destroy();
    server.close();
    await rm(folder, { recursive: true, force: true });
  };
}) satisfies PluginEntry;
