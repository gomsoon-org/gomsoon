import { createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PushPayload } from "@gomsoon/protocol";
import { Phones } from "./phones.js";
import type { Notification } from "./types.js";

const roots: string[] = [];
const open: Phones[] = [];
beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  while (open.length) await open.pop()!.close();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

const phoneA = { token: "token-of-phone-a:0001", key: randomBytes(32).toString("base64") };
const phoneB = { token: "token-of-phone-b:0002", key: randomBytes(32).toString("base64") };

const failed: Notification = {
  id: "n-1",
  kind: "failed",
  title: "Fix the parser",
  body: "Failed",
  target: { type: "chat", chatId: "chat-1" },
};

function decrypt(data: string, key: string): PushPayload {
  const raw = Buffer.from(data, "base64");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "base64"), raw.subarray(0, 12));
  decipher.setAAD(Buffer.from("gomsoon-push-v1"));
  decipher.setAuthTag(raw.subarray(-16));
  return JSON.parse(
    Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]).toString("utf8"),
  ) as PushPayload;
}

async function setup(options: { homeDir?: string; paired?: Set<string>; closeWaitMs?: number; delays?: number[] } = {}) {
  const homeDir = options.homeDir ?? (await mkdtemp(join(tmpdir(), "gomsoon-phones-")));
  if (!options.homeDir) roots.push(homeDir);
  const paired = options.paired ?? new Set(["dev-a", "dev-b"]);
  const requests: Array<{ url: string; token: string; data: string; quiet?: true }> = [];
  const inits: RequestInit[] = [];
  const answers: Array<number | Error | (() => Promise<number>)> = [];
  const phones = await Phones.create({
    homeDir,
    url: "https://push.example/push",
    isPaired: (deviceId) => paired.has(deviceId),
    now: () => 1_700_000_000_000,
    retryDelaysMs: options.delays ?? [1, 1, 1, 1],
    closeWaitMs: options.closeWaitMs,
    fetch: async (url, init) => {
      inits.push(init!);
      requests.push({ url: String(url), ...JSON.parse(String(init!.body)) });
      const next = answers.shift() ?? 200;
      if (next instanceof Error) throw next;
      const status = typeof next === "number" ? next : await next();
      init!.signal!.throwIfAborted();
      return Response.json({}, { status });
    },
  });
  open.push(phones);
  return { homeDir, paired, requests, inits, answers, phones };
}

describe("phones that get notifications", () => {
  it("sends nothing before a phone has registered", async () => {
    const { phones, requests } = await setup();
    expect(phones.registered()).toBe(false);
    expect(phones.wants("failed")).toBe(false);
    expect(phones.preferences("dev-a")).toEqual({
      enabled: false,
      finished: false,
      failed: true,
      permission: true,
      agentMessages: true,
      pluginMessages: true,
      onlyWhenAway: true,
    });
    expect(await phones.send(failed)).toMatchObject({ sent: false });
    expect(requests).toEqual([]);
  });

  it("respects onlyWhenAway per phone while at the Mac, and still sends tests", async () => {
    const { phones, requests } = await setup();
    await phones.register("dev-a", phoneA);
    await phones.register("dev-b", phoneB);
    await phones.setPreferences("dev-b", { onlyWhenAway: false });

    expect(phones.wants("failed", { atMac: true })).toBe(true);
    expect(await phones.send(failed, { atMac: true })).toEqual({ sent: true });
    expect(requests.map((r) => r.token)).toEqual([phoneB.token]);

    await phones.setPreferences("dev-b", { onlyWhenAway: true });
    expect(phones.wants("failed", { atMac: true })).toBe(false);
    expect(await phones.send(failed, { atMac: true })).toMatchObject({ sent: false });
    expect(requests).toHaveLength(1);

    // Send test always reaches the requested phone even when onlyWhenAway is on.
    expect(await phones.sendTest("dev-a")).toEqual({ sent: true });
    expect(requests.map((r) => r.token)).toEqual([phoneB.token, phoneA.token]);
  });

  it("sends a notification only the phone can read", async () => {
    const { phones, requests } = await setup();
    expect(await phones.register("dev-a", phoneA)).toMatchObject({ enabled: true, failed: true });
    expect(await phones.send(failed)).toEqual({ sent: true });
    expect(requests).toHaveLength(1);
    const { url, token, data } = requests[0]!;
    expect({ url, token }).toEqual({ url: "https://push.example/push", token: phoneA.token });
    expect(decrypt(data, phoneA.key)).toEqual({
      type: "show",
      id: "n-1",
      kind: "failed",
      title: "Fix the parser",
      body: "Failed",
      at: 1_700_000_000_000,
      target: { type: "chat", chatId: "chat-1" },
    });
    const readable = Buffer.from(data, "base64").toString("latin1");
    for (const word of ["parser", "Failed", "chat-1"]) expect(readable).not.toContain(word);
  });

  it("does not tell the length of a message by the length of what it sends", async () => {
    const { phones, requests } = await setup();
    await phones.register("dev-a", phoneA);
    await phones.send(failed);
    await phones.send({ ...failed, id: "n-2", body: "Failed: a little longer" });
    expect(requests[0]!.data.length).toBe(requests[1]!.data.length);
    expect(requests[0]!.data).not.toBe(requests[1]!.data);
  });

  it("shortens a text the push service would refuse", async () => {
    const { phones, requests } = await setup();
    await phones.register("dev-a", phoneA);
    await phones.send({ ...failed, title: "\u0001".repeat(160), body: "\u{1f600}".repeat(1500) });
    expect(requests[0]!.data.length).toBeLessThanOrEqual(3800);
    const payload = decrypt(requests[0]!.data, phoneA.key);
    if (payload.type !== "show") throw new Error("not shown");
    expect(payload.body).toMatch(/^(\u{1f600})+…$/u);
    expect(payload.body.length).toBeGreaterThan(200);
  });

  it("lets each phone choose what it gets", async () => {
    const { phones, requests } = await setup();
    await phones.register("dev-a", phoneA);
    await phones.register("dev-b", phoneB);
    await phones.setPreferences("dev-a", { failed: false });
    expect(phones.wants("failed")).toBe(true);
    await phones.send(failed);
    expect(requests.map((r) => r.token)).toEqual([phoneB.token]);
    await phones.setPreferences("dev-b", { failed: false });
    expect(phones.wants("failed")).toBe(false);
    expect(phones.wants("permission")).toBe(true);
  });

  it("keeps the choices of a phone that turns notifications off, and sends it nothing", async () => {
    const { phones, requests } = await setup();
    await phones.register("dev-a", phoneA);
    await phones.setPreferences("dev-a", { finished: true });
    expect(await phones.unregister("dev-a")).toMatchObject({ enabled: false, finished: true });
    await phones.send(failed);
    expect(requests).toEqual([]);
    expect(await phones.register("dev-a", phoneA)).toMatchObject({ enabled: true, finished: true });
  });

  it("keeps registrations over a restart, readable by this user only", async () => {
    const first = await setup();
    await first.phones.register("dev-a", phoneA);
    await first.phones.send(failed);
    await first.phones.close();
    const file = join(first.homeDir, "push-devices.json");
    expect((await stat(file)).mode & 0o777).toBe(0o600);

    const second = await setup({ homeDir: first.homeDir });
    expect(second.phones.wants("failed")).toBe(true);
    // Shown before the restart, seen after it.
    await second.phones.settle({ chatId: "chat-1" });
    expect(decrypt(second.requests[0]!.data, phoneA.key)).toEqual({ type: "dismiss", ids: ["n-1"] });

    await second.phones.close();
    const third = await setup({ homeDir: first.homeDir, paired: new Set(["dev-b"]) });
    expect(third.phones.registered()).toBe(false);
    expect(await readFile(file, "utf8")).not.toContain(phoneA.token);
  });

  it("starts without registrations when the file is damaged, and keeps the damaged file", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-phones-"));
    roots.push(homeDir);
    await writeFile(join(homeDir, "push-devices.json"), "{broken");
    const { phones } = await setup({ homeDir });
    expect(phones.registered()).toBe(false);
    await phones.register("dev-a", phoneA);
    expect(await readFile(join(homeDir, "push-devices.json.damaged"), "utf8")).toBe("{broken");
  });

  it("starts afresh when what was shown cannot be read", async () => {
    const { homeDir, phones: before } = await setup();
    await before.register("dev-a", phoneA);
    const file = join(homeDir, "push-devices.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    saved.phones[0].shown = [null];
    await writeFile(file, JSON.stringify(saved));
    const { phones } = await setup({ homeDir });
    expect(phones.registered()).toBe(false);
  });

  it("finishes what is being sent when it closes, but does not wait long for it", async () => {
    const quick = await setup();
    await quick.phones.register("dev-a", phoneA);
    quick.answers.push(() => new Promise((resolve) => setTimeout(() => resolve(200), 20)));
    const sending = quick.phones.send(failed);
    await quick.phones.close();
    expect(await sending).toEqual({ sent: true });

    const stuck = await setup({ closeWaitMs: 20, delays: [60_000] });
    await stuck.phones.register("dev-a", phoneA);
    stuck.answers.push(() => new Promise((resolve) => setTimeout(() => resolve(200), 100)));
    const lost = stuck.phones.send(failed);
    await stuck.phones.close();
    expect(await lost).toMatchObject({ sent: false });
  });

  it("moves a phone that was paired again instead of telling it twice", async () => {
    const { phones, requests } = await setup();
    await phones.register("dev-a", phoneA);
    await phones.register("dev-b", { token: phoneA.token, key: phoneB.key });
    await phones.send(failed);
    expect(requests).toHaveLength(1);
    expect(decrypt(requests[0]!.data, phoneB.key)).toMatchObject({ type: "show" });
  });

  it("sends a test to the phone that asked, whatever it chose", async () => {
    const { phones, requests } = await setup();
    await phones.register("dev-a", phoneA);
    await phones.register("dev-b", phoneB);
    expect(await phones.sendTest("dev-b")).toEqual({ sent: true });
    expect(requests.map((r) => r.token)).toEqual([phoneB.token]);
    expect(await phones.sendTest("dev-unknown")).toMatchObject({ sent: false });
  });
});

describe("a notification the user has seen elsewhere", () => {
  it("is taken off the phones that were told, once", async () => {
    const { phones, requests } = await setup();
    await phones.register("dev-a", phoneA);
    await phones.send(failed);
    await phones.send({ ...failed, id: "n-2" });
    await phones.send({ ...failed, id: "n-3", target: { type: "chat", chatId: "chat-2" } });
    await phones.register("dev-b", phoneB);
    requests.length = 0;
    await phones.settle({ chatId: "chat-1" });
    await phones.settle({ chatId: "chat-1" });
    expect(requests.map((r) => r.token)).toEqual([phoneA.token]);
    expect(decrypt(requests[0]!.data, phoneA.key)).toEqual({ type: "dismiss", ids: ["n-1", "n-2"] });
  });

  it("is taken off together with more others than one message holds", async () => {
    const { phones, requests } = await setup();
    await phones.register("dev-a", phoneA);
    const ids = Array.from({ length: 100 }, () => randomUUID());
    for (const id of ids) await phones.send({ ...failed, id });
    requests.length = 0;
    await phones.settle({ chatId: "chat-1" });
    for (const { data } of requests) expect(data.length).toBeLessThanOrEqual(3800);
    const taken = requests.map((r) => decrypt(r.data, phoneA.key));
    expect(taken.flatMap((payload) => (payload.type === "dismiss" ? payload.ids : []))).toEqual(ids);
  });

  it("can be named by itself or by its permission request", async () => {
    const { phones, requests } = await setup();
    await phones.register("dev-a", phoneA);
    await phones.send({ ...failed, id: "n-1", kind: "permission", requestId: "perm-1" });
    await phones.send({ ...failed, id: "n-2" });
    requests.length = 0;
    await phones.settle({ requestId: "perm-1" });
    await phones.settle({ id: "n-2" });
    expect(requests.map((r) => decrypt(r.data, phoneA.key))).toEqual([
      { type: "dismiss", ids: ["n-1"] },
      { type: "dismiss", ids: ["n-2"] },
    ]);
  });

  it("is not sent to the phone on which the user saw it, which clears it itself", async () => {
    const { phones, requests } = await setup();
    await phones.register("dev-a", phoneA);
    await phones.register("dev-b", phoneB);
    await phones.send(failed);
    requests.length = 0;
    await phones.settle({ chatId: "chat-1" }, "dev-a");
    expect(requests.map((r) => r.token)).toEqual([phoneB.token]);
  });

  it("is taken back after it was sent, even when it is seen while being sent", async () => {
    const { phones, requests, answers } = await setup();
    await phones.register("dev-a", phoneA);
    let finish!: (status: number) => void;
    answers.push(() => new Promise((resolve) => (finish = resolve)));
    const sending = phones.send(failed);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const settling = phones.settle({ chatId: "chat-1" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(requests).toHaveLength(1);
    finish(200);
    await Promise.all([sending, settling]);
    expect(requests.map((r) => decrypt(r.data, phoneA.key).type)).toEqual(["show", "dismiss"]);
  });
});

describe("a phone that cannot be reached", () => {
  it("is tried for longer when nobody waits to hear whether it was sent", async () => {
    const { phones, requests, answers } = await setup();
    await phones.register("dev-a", phoneA);
    answers.push(502, 502, 502, 502);
    expect(await phones.send(failed)).toEqual({ sent: true });
    expect(requests).toHaveLength(5);
    for (const send of [
      () => phones.send({ ...failed, id: "n-2", kind: "agent_message" }, { awaited: true }),
      () => phones.sendTest("dev-a"),
    ]) {
      requests.length = 0;
      answers.push(502, 502, 502);
      expect(await send()).toMatchObject({ sent: false });
      expect(requests).toHaveLength(3);
    }
  });

  it("is tried again as soon as there is something new, without using up the later tries", async () => {
    const { phones, requests, answers } = await setup({ delays: [60_000] });
    await phones.register("dev-a", phoneA);
    answers.push(502, 502);
    const sends = [phones.send(failed)];
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    // The chats the user looks at meanwhile are not about this phone.
    await phones.settle({ chatId: "chat-9" });
    expect(requests).toHaveLength(1);
    sends.push(phones.send({ ...failed, id: "n-2" }));
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    sends.push(phones.send({ ...failed, id: "n-3" }));
    expect(await Promise.all(sends)).toEqual([{ sent: true }, { sent: true }, { sent: true }]);
  });

  it("is told that it was unpaired at once, also while another message waits", async () => {
    const { phones, paired, requests, answers } = await setup({ delays: [60_000] });
    await phones.register("dev-a", phoneA);
    answers.push(502);
    const sending = phones.send(failed);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    paired.delete("dev-a");
    await phones.forget("dev-a");
    expect(await sending).toMatchObject({ sent: false });
    expect(requests.map((r) => decrypt(r.data, phoneA.key).type)).toEqual(["show", "unpair"]);
  });

  it("does not wait for another try of what is no longer wanted when a try fails", async () => {
    const { phones, paired, requests, answers } = await setup({ delays: [60_000] });
    await phones.register("dev-a", phoneA);
    let fail!: (status: number) => void;
    answers.push(() => new Promise((resolve) => (fail = resolve)));
    const sending = phones.send(failed);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    paired.delete("dev-a");
    const forgotten = phones.forget("dev-a");
    fail(502);
    await forgotten;
    expect(await sending).toMatchObject({ sent: false });
    expect(requests.map((r) => decrypt(r.data, phoneA.key).type)).toEqual(["show", "unpair"]);
  });

  it("is given up on in time, however much comes after it", async () => {
    const { phones, answers } = await setup({ delays: [100] });
    await phones.register("dev-a", phoneA);
    answers.push(...Array<number>(500).fill(502));
    let given = false;
    void phones.send(failed).then(() => (given = true));
    let count = 1;
    const more = setInterval(() => void phones.send({ ...failed, id: `n-${(count += 1)}` }), 10);
    await vi.waitFor(() => expect(given).toBe(true), { timeout: 1_000 }).finally(() => clearInterval(more));
  });

  it("is not tried again because of a chat that nothing waits for", async () => {
    const { phones, requests, answers } = await setup({ delays: [60_000] });
    await phones.register("dev-a", phoneA);
    answers.push(502, 502);
    void phones.send(failed);
    void phones.send({ ...failed, id: "n-2", target: { type: "chat", chatId: "chat-2" } });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    void phones.settle({ chatId: "chat-2" });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    await phones.settle({ chatId: "chat-9" });
    expect(requests).toHaveLength(2);
  });

  it("gets one more try of everything that waits when the app quits", async () => {
    const { phones, requests, answers } = await setup({ delays: [60_000, 60_000] });
    await phones.register("dev-a", phoneA);
    answers.push(502);
    const first = phones.send(failed);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    answers.push(502, 502);
    const second = phones.send({ ...failed, id: "n-2" });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    await phones.close();
    expect(await first).toMatchObject({ sent: false });
    expect(await second).toEqual({ sent: true });
  });

  it("is not told any more of what the user has seen since the first try", async () => {
    const { phones, requests, answers } = await setup();
    await phones.register("dev-a", phoneA);
    let fail!: (status: number) => void;
    answers.push(() => new Promise((resolve) => (fail = resolve)));
    const first = phones.send(failed);
    const second = phones.send({ ...failed, id: "n-2" });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const settling = phones.settle({ chatId: "chat-1" });
    fail(502);
    await Promise.all([first, second, settling]);
    // The first may have arrived although its answer did not, so that one is taken back.
    expect(requests.map((r) => decrypt(r.data, phoneA.key))).toMatchObject([
      { type: "show", id: "n-1" },
      { type: "dismiss", ids: ["n-1"] },
    ]);
  });

  it("is only woken for what it shows, and its messages go nowhere else", async () => {
    const { phones, requests, inits } = await setup();
    await phones.register("dev-a", phoneA);
    await phones.send(failed);
    await phones.settle({ chatId: "chat-1" });
    expect(requests.map((r) => r.quiet)).toEqual([undefined, true]);
    for (const init of inits) expect(init.redirect).toBe("error");
  });

  it("is tried again with the same notification", async () => {
    const { phones, requests, answers } = await setup();
    await phones.register("dev-a", phoneA);
    answers.push(new Error("offline"), 502);
    expect(await phones.send(failed)).toEqual({ sent: true });
    expect(requests).toHaveLength(3);
    // The phone knows a repeat by its id.
    expect(new Set(requests.map((r) => r.data)).size).toBe(1);
  });

  it("is given up after a few tries, without naming the content", async () => {
    const { phones, requests, answers } = await setup();
    await phones.register("dev-a", phoneA);
    answers.push(502, 503, 429, 502, 502);
    expect(await phones.send(failed)).toEqual({
      sent: false,
      reason: "The push service could not be reached",
    });
    expect(requests).toHaveLength(5);
    // An answer that got lost may still have reached the phone, so it is taken back all the same.
    await phones.settle({ chatId: "chat-1" });
    expect(requests).toHaveLength(6);
  });

  it("is not tried again with what the push service refuses", async () => {
    const { phones, requests, answers } = await setup();
    await phones.register("dev-a", phoneA);
    answers.push(400);
    expect(await phones.send(failed)).toMatchObject({ sent: false });
    expect(phones.wants("failed")).toBe(true);
    await phones.settle({ chatId: "chat-1" });
    expect(requests).toHaveLength(1);
  });

  it("is forgotten when its app is gone, but keeps its choices for when it comes back", async () => {
    const { phones, requests, answers } = await setup();
    await phones.register("dev-a", phoneA);
    await phones.setPreferences("dev-a", { finished: true });
    answers.push(410);
    expect(await phones.send(failed)).toMatchObject({ sent: false });
    expect(phones.wants("failed")).toBe(false);
    await phones.send(failed);
    expect(requests).toHaveLength(1);
    // Still on: the phone registers again when it next connects.
    expect(phones.preferences("dev-a")).toMatchObject({ enabled: true, finished: true });
  });

  it("does not lose a newer registration to an answer about the old one", async () => {
    const { phones, requests, answers } = await setup();
    await phones.register("dev-a", phoneA);
    let finish!: (status: number) => void;
    answers.push(() => new Promise((resolve) => (finish = resolve)));
    const sending = phones.send(failed);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await phones.register("dev-a", { ...phoneA, token: "token-of-phone-a:0009" });
    finish(410);
    await sending;
    expect(phones.wants("failed")).toBe(true);
  });
});

describe("a phone whose pairing is revoked", () => {
  it("is told to forget this Mac and gets nothing after that", async () => {
    const { phones, paired, requests, homeDir } = await setup();
    await phones.register("dev-a", phoneA);
    await phones.send(failed);
    requests.length = 0;
    paired.delete("dev-a");
    await phones.forget("dev-a");
    expect(requests.map((r) => decrypt(r.data, phoneA.key))).toEqual([{ type: "unpair" }]);
    await phones.send(failed);
    await phones.settle({ chatId: "chat-1" });
    expect(requests).toHaveLength(1);
    expect(await readFile(join(homeDir, "push-devices.json"), "utf8")).not.toContain("token-of");
  });

  it("gets nothing from the moment it is revoked, also not what was being retried", async () => {
    const { phones, paired, requests, answers } = await setup();
    await phones.register("dev-a", phoneA);
    answers.push(async () => {
      paired.delete("dev-a");
      return 502;
    });
    expect(await phones.send(failed)).toMatchObject({ sent: false });
    expect(requests).toHaveLength(1);
    expect(phones.wants("failed")).toBe(false);
  });

  it("cannot register", async () => {
    const { phones, paired } = await setup();
    paired.delete("dev-a");
    await expect(phones.register("dev-a", phoneA)).rejects.toThrow();
    expect(phones.registered()).toBe(false);
  });
});

describe("changes while a phone delivery is pending", () => {
  it.each([503, 410])("uses a refreshed address after the old one returns %i", async (status) => {
    const { phones, answers, requests } = await setup();
    await phones.register("dev-a", phoneA);
    answers.push(async () => {
      await phones.register("dev-a", { ...phoneA, token: phoneB.token });
      return status;
    });
    expect(await phones.send(failed)).toEqual({ sent: true });
    expect(requests.map((r) => r.token)).toEqual([phoneA.token, phoneB.token]);
    expect(requests[1]!.data).toEqual(requests[0]!.data);
  });

  it("never retries across a new device key", async () => {
    const { phones, answers, requests } = await setup();
    await phones.register("dev-a", phoneA);
    answers.push(async () => {
      await phones.register("dev-a", phoneB);
      return 503;
    });
    expect(await phones.send(failed)).toMatchObject({ sent: false });
    expect(requests).toHaveLength(1);
  });

  it("stops retries and queued alerts when their category is disabled", async () => {
    const { phones, answers, requests } = await setup();
    await phones.register("dev-a", phoneA);
    answers.push(async () => {
      await phones.setPreferences("dev-a", { failed: false });
      return 503;
    });
    await Promise.all([phones.send(failed), phones.send({ ...failed, id: "n-2" })]);
    expect(requests).toHaveLength(1);
  });

  it("can take back a seen alert again after the relay was unavailable", async () => {
    const { phones, answers, requests } = await setup({ delays: [] });
    await phones.register("dev-a", phoneA);
    await phones.send(failed);
    answers.push(503);
    for (let i = 0; i < 3; i++) await phones.settle({ chatId: "chat-1" });
    expect(requests.filter((r) => r.quiet)).toHaveLength(2);
  });
});

it("tries the replacement even when the last attempt lost its address", async () => {
  const { phones, answers, requests } = await setup({ delays: [] });
  await phones.register("dev-a", phoneA);
  answers.push(async () => {
    await phones.register("dev-a", { ...phoneA, token: phoneB.token });
    return 410;
  });
  expect(await phones.send(failed)).toEqual({ sent: true });
  expect(requests.map((r) => r.token)).toEqual([phoneA.token, phoneB.token]);
});

it("can dismiss an uncertain first attempt after the category is disabled", async () => {
  const { phones, answers, requests } = await setup();
  await phones.register("dev-a", phoneA);
  answers.push(async () => {
    await phones.setPreferences("dev-a", { failed: false });
    throw new Error("lost response");
  });
  await phones.send(failed);
  await phones.settle({ id: failed.id });
  expect(requests[1]?.quiet).toBe(true);
});

it("only opens a live alert for its recipient, once across phones, even if dismissal fails", async () => {
  const { phones, answers } = await setup({ delays: [] });
  await phones.register("dev-a", phoneA);
  await phones.register("dev-b", phoneB);
  await phones.setPreferences("dev-a", { finished: true });
  await phones.send({ ...failed, kind: "finished", target: { type: "schedule", scheduleId: "job" } });
  expect(phones.activeIds("dev-a")).toEqual(["n-1"]);
  expect(phones.open("dev-b", "n-1", "0-tap-id")).toBe(false);
  expect(phones.open("dev-a", "n-1", "1-tap-id")).toBe(true);
  expect(phones.open("dev-a", "n-1", "2-tap-id")).toBe(false);
  await phones.send({ ...failed, id: "approval", kind: "permission", requestId: "req" });
  answers.push(503, 503);
  const dismissal = phones.settle({ requestId: "req" });
  expect(phones.activeIds("dev-a")).toEqual([]);
  await dismissal;
  expect(phones.open("dev-b", "approval", "3-tap-id")).toBe(false);
});

it("invalidates an alert even when the answer overtakes the push response", async () => {
  const { phones, answers } = await setup();
  await phones.register("dev-a", phoneA);
  let before: string[] = [];
  answers.push(async () => {
    before = phones.activeIds("dev-a");
    void phones.settle({ chatId: "chat-1" });
    return 200;
  });
  await phones.send(failed);
  expect(before).toEqual(["n-1"]);
  expect(phones.activeIds("dev-a")).toEqual([]);
});

it("keeps delivered alerts across token expiry, and forgets them on turn-off", async () => {
  const { phones, answers } = await setup();
  await phones.register("dev-a", phoneA);
  await phones.send(failed);
  answers.push(410);
  await phones.send({ ...failed, id: "expired" });
  expect(phones.activeIds("dev-a")).toEqual(["n-1"]);
  await phones.register("dev-a", { ...phoneA, token: phoneB.token });
  expect(phones.activeIds("dev-a")).toEqual(["n-1"]);
  await phones.unregister("dev-a");
  expect(phones.activeIds("dev-a")).toEqual([]);
});

it("replies to a repeated claim only until the request is answered", async () => {
  const { phones } = await setup();
  await phones.register("dev-a", phoneA);
  await phones.send({ ...failed, kind: "permission", requestId: "req" });
  expect(phones.open("dev-a", "n-1", "tap")).toBe(true);
  expect(phones.open("dev-a", "n-1", "tap")).toBe(true);
  expect(phones.open("dev-a", "n-1", "other")).toBe(false);
  await phones.settle({ requestId: "req" });
  expect(phones.open("dev-a", "n-1", "tap")).toBe(false);
});
