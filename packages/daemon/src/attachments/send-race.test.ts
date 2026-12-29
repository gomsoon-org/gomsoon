import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { ChatRuntimeManager } from "../chat/chat-runtime.js";

const dirs: string[] = [];
const managers: ChatRuntimeManager[] = [];

afterEach(async () => {
  while (managers.length) await managers.pop()!.dispose();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

const FAKE_CLI = `#!/usr/bin/env node
import readline from "node:readline";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).type !== "user") return;
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s" }));
  console.log(JSON.stringify({ type: "result", is_error: false }));
  process.exit(0);
});
`;

let next = 0;
const newId = () => `request-${String((next += 1)).padStart(16, "0")}`;

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-race-"));
  dirs.push(dir);
  await mkdir(join(dir, "repo"));
  const cli = join(dir, "fake-cli.mjs");
  await writeFile(cli, FAKE_CLI);
  await chmod(cli, 0o755);
  const config = DaemonConfigSchema.parse({ providers: { claude: { command: cli } } });
  const manager = await ChatRuntimeManager.create({
    homeDir: dir,
    getConfig: () => config,
    baseEnv: process.env,
    resolveWorkspace: () => ({
      id: "w",
      name: "repo",
      cwd: join(dir, "repo"),
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
  });
  managers.push(manager);
  const { sessionId } = await manager.createSession({ workspaceId: "w", provider: "claude" });
  const upload = async (count: number) => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = newId();
      await manager.attachments.create(sessionId, {
        uploadId: id,
        name: "a.txt",
        mimeType: "text/plain",
        size: 0,
      });
      ids.push(id);
    }
    return ids;
  };
  return { manager, sessionId, upload };
}

describe("sending attachments while other requests run", () => {
  it("stops a message that is stopped while its files are being read", async () => {
    const { manager, sessionId, upload } = await setup();
    const attachmentIds = await upload(20);

    const sending = manager.sendTurn(sessionId, { prompt: "go", attachmentIds });
    const refused = expect(sending).rejects.toThrow(/stopped before it was sent/);
    await manager.cancelTurn(sessionId);

    await refused;
    expect((await manager.getSession(sessionId))!.messages).toEqual([]);
    // Nothing was sent, so the composer can still remove the files.
    expect(await manager.attachments.remove(sessionId, attachmentIds[0]!)).toBe(true);
  });

  it("keeps a sent file when another request for it fails", async () => {
    const { manager, sessionId, upload } = await setup();
    const [id] = await upload(1);

    const results = await Promise.allSettled([
      manager.sendTurn(sessionId, {
        prompt: "x",
        attachmentIds: [id!, "missing".repeat(4)],
        clientRequestId: newId(),
      }),
      manager.sendTurn(sessionId, { prompt: "y", attachmentIds: [id!], clientRequestId: newId() }),
    ]);
    await manager.waitForIdle(sessionId);

    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
    expect(await manager.attachments.remove(sessionId, id!)).toBe(false);
  });

  it("delivers an attachment once when a reconnect repeats an acknowledged turn", async () => {
    const { manager, sessionId, upload } = await setup();
    const attachmentIds = await upload(1);
    const request = { prompt: "Check this file", attachmentIds, clientRequestId: newId() };
    await manager.sendTurn(sessionId, request);
    await manager.waitForIdle(sessionId);
    await manager.sendTurn(sessionId, request);
    await manager.waitForIdle(sessionId);

    const messages = (await manager.getSession(sessionId))!.messages.filter(m => m.role === "user");
    expect(messages).toMatchObject([{ text: request.prompt, attachments: [{ id: attachmentIds[0] }] }]);
  });

  it("keeps the files of a message that was sent several times at once", async () => {
    const { manager, sessionId, upload } = await setup();
    const attachmentIds = await upload(20);
    const clientRequestId = newId();

    await Promise.allSettled(
      [0, 1, 2].map(() =>
        manager.sendTurn(sessionId, { prompt: "x", attachmentIds, clientRequestId }),
      ),
    );
    await manager.waitForIdle(sessionId);

    for (const id of attachmentIds) {
      expect(await manager.attachments.remove(sessionId, id)).toBe(false);
    }
  });
});
