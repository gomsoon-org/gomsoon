import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSignaling } from "@gomsoon/relay/signaling";
import { expect, it, vi } from "vitest";
import { ensureDesktopDaemon, stopDaemonGracefully } from "../daemon-manager.js";

it("serves a shared workspace over real WebRTC while the host desktop is disconnected", async () => {
  const server = await startSignaling(0, { connections: 50, perMinute: 500 });
  const root = await realpath(await mkdtemp(join(tmpdir(), "gs-")));
  vi.stubEnv("GOMSOON_TEAM_SIGNALING_URL", `ws://127.0.0.1:${server.port}/signal`);
  vi.stubEnv("HOME", root);
  const start = (id: string) => ensureDesktopDaemon({
    homeDir: join(root, id), appVersion: "test", isPackaged: false, port: 0, handlers: {},
    teamFolder: join(root, id, "keys"),
    teamStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (text) => Buffer.from(text),
      decryptString: (bytes) => bytes.toString(),
    },
  });
  type Client = Awaited<ReturnType<typeof start>>;
  let host: Client | undefined;
  let member: Client | undefined;
  async function call(client: Client, message: unknown): Promise<any> {
    const answer = await client.shared.handle(message);
    if (!answer.ok) throw new Error(answer.code);
    return answer.value;
  }
  try {
    host = await start("h");
    member = await start("m");
    const cwd = join(root, "project");
    await mkdir(cwd);
    await writeFile(join(cwd, "app.ts"), "export const a = 1;");
    const response = await fetch(`http://127.0.0.1:${host.port}/api/workspaces`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd }),
    });
    const tree = (await response.json() as { workspace: { id: string } }).workspace.id;
    let n = 0;
    async function owner(share: string, action: string, body: unknown) {
      const [answer] = await call(host!, { op: "owner.request",
        message: { version: 1, share, request: "background-" + ++n, action, body } });
      expect(answer.type).not.toBe("error");
      return answer;
    }
    const preview = await owner("unshared", "share", { op: "preview", project: tree });
    const { share } = await owner("unshared", "share", { op: "start", project: tree, preview: preview.body.preview });
    const invite = await owner(share, "invite", { op: "create" });
    member.shared.openLink(invite.body.link);
    const { invitation } = await call(member, { op: "status" });
    const joined = member.shared.handle({ op: "join", link: invitation, name: "Sam" });
    const claim = await vi.waitFor(async () => {
      const [pending] = await call(host!, { op: "owner.claims", share });
      if (!pending) throw new Error("Waiting for claim");
      return pending.body;
    }, { timeout: 25000 });
    await owner(share, "approve", { op: "approve", invite: invite.body.invite, device: claim.device });
    expect(await joined).toMatchObject({ ok: true, value: { share } });
    const pid = host.info.pid;
    host.disconnect();
    try {
      expect(await call(member, { op: "request", share, action: "files", body: { tree, cursor: null } }))
        .toMatchObject({ type: "files", body: { files: ["app.ts"] } });
    } finally {
      host = await start("h");
    }
    expect(host.info.pid).toBe(pid);
  } finally {
    vi.unstubAllEnvs();
    if (member) await stopDaemonGracefully(member);
    if (host) await stopDaemonGracefully(host);
    await server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}, 60000);
