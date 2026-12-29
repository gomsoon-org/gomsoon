import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  fcmSender,
  readFcmCredentials,
  startRelay,
  type PushMessage,
  type PushResult,
  type RelayOptions,
  type RunningRelay,
} from "./index.js";

const relays: RunningRelay[] = [];
const roots: string[] = [];

afterEach(async () => {
  while (relays.length) await relays.pop()!.close();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

const message: PushMessage = { token: "phone-token:0123456789_abcdef", data: "c2VjcmV0IGNpcGhlcnRleHQ=" };

async function relayWith(options: RelayOptions & { answer?: () => Promise<PushResult> } = {}) {
  const sent: PushMessage[] = [];
  const logs: Record<string, unknown>[] = [];
  const { answer, ...rest } = options;
  const relay = await startRelay({
    port: 0,
    log: (entry) => logs.push(entry),
    pushSender: {
      send: async (push) => {
        sent.push(push);
        return answer ? answer() : "sent";
      },
    },
    ...rest,
  });
  relays.push(relay);
  const url = `http://${relay.host}:${relay.port}`;
  const post = async (body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${url}/push`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { relay, url, post, sent, logs };
}

describe("POST /push", () => {
  it("hands the message to the push service", async () => {
    const { post, sent } = await relayWith();
    expect(await post(message)).toEqual({ status: 200, body: { ok: true } });
    expect(sent).toEqual([message]);
  });

  it("says why a message was not taken", async () => {
    const statusFor = async (result: PushResult) =>
      (await relayWith({ answer: async () => result })).post(message);
    expect(await statusFor("unregistered")).toEqual({
      status: 410,
      body: { error: "push_unregistered" },
    });
    expect(await statusFor("rejected")).toEqual({ status: 400, body: { error: "push_rejected" } });
    expect(await statusFor("unavailable")).toEqual({
      status: 502,
      body: { error: "push_unavailable" },
    });
    const thrown = await relayWith({
      answer: async () => {
        throw new Error("boom");
      },
    });
    expect((await thrown.post(message)).status).toBe(502);
  });

  it("answers 503 on a relay without push credentials, and says so on the health check", async () => {
    const without = await relayWith({ pushSender: undefined });
    expect(await without.post(message)).toEqual({
      status: 503,
      body: { error: "push_not_configured" },
    });
    const health = async (url: string) => (await (await fetch(`${url}/healthz`)).json()) as object;
    expect(await health(without.url)).toMatchObject({ push: false });
    expect(await health((await relayWith()).url)).toMatchObject({ push: true });
  });

  it("refuses malformed and oversized messages without sending them", async () => {
    const { post, sent } = await relayWith();
    for (const body of [
      "not json",
      "null",
      { token: message.token },
      { ...message, token: "short" },
      { ...message, token: "has spaces in the token value" },
      { ...message, data: "not base64!" },
      { ...message, data: "" },
      { ...message, data: 5 },
      { ...message, data: "A".repeat(3804) },
    ]) {
      expect(await post(body)).toEqual({ status: 400, body: { error: "invalid_push" } });
    }
    expect((await post(`{"data":"${"A".repeat(20_000)}"}`)).status).toBe(413);
    expect(sent).toEqual([]);
  });

  it("takes nothing from a web page, which could make its visitors send", async () => {
    const { post, sent } = await relayWith();
    const refused = { status: 415, body: { error: "invalid_push" } };
    expect(await post(message, { "content-type": "text/plain" })).toEqual(refused);
    expect(sent).toEqual([]);
    expect((await post(message, { "content-type": "application/json; charset=utf-8" })).status).toBe(200);
  });

  it("accepts only POST", async () => {
    const { url } = await relayWith();
    expect((await fetch(`${url}/push`)).status).toBe(404);
  });

  it("limits how often one address may send", async () => {
    const { post, sent } = await relayWith({
      trustProxy: true,
      limits: { pushBurst: 2, pushesPerSecond: 0.001 },
    });
    const from = (address: string) => post(message, { "x-forwarded-for": address });
    expect((await from("198.51.100.7")).status).toBe(200);
    expect((await from("198.51.100.7")).status).toBe(200);
    expect(await from("198.51.100.7")).toEqual({ status: 429, body: { error: "rate_limited" } });
    expect((await from("198.51.100.8")).status).toBe(200);
    expect(sent).toHaveLength(3);
  });

  it("limits a network that sends from many addresses", async () => {
    const { post, sent } = await relayWith({
      trustProxy: true,
      limits: { pushBurst: 2, pushesPerSecond: 0.001, networkPushBurst: 3, networkPushesPerSecond: 0.001 },
    });
    const from = (address: string) => post(message, { "x-forwarded-for": address });
    for (const part of [1, 2, 3]) expect((await from(`2001:db8:1:${part}::7`)).status).toBe(200);
    expect(await from("2001:db8:1:4::7")).toEqual({ status: 429, body: { error: "rate_limited" } });
    expect((await from("2001:db8:2:1::7")).status).toBe(200);
    expect(sent).toHaveLength(4);
  });

  it("does not let one network take the place of all others with slow requests", async () => {
    const { url, post } = await relayWith({ trustProxy: true, limits: { pushesPerNetwork: 2 } });
    const slow = [1, 2].map((part) => {
      const req = request(`${url}/push`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "50",
          "x-forwarded-for": `2001:db8:1:${part}::7`,
        },
      });
      req.on("error", () => undefined);
      req.write("{");
      return req;
    });
    const from = (address: string) => post(message, { "x-forwarded-for": address });
    await expect.poll(async () => (await from("2001:db8:1:3::7")).status).toBe(429);
    expect((await from("2001:db8:2:1::7")).status).toBe(200);
    for (const req of slow) req.destroy();
    await expect.poll(async () => (await from("2001:db8:1:3::7")).status).toBe(200);
  });

  it("stops sending once the transfer limit is reached", async () => {
    const { post, sent } = await relayWith({ monthlyTransferBytes: 10 });
    expect(await post(message)).toEqual({
      status: 503,
      body: { error: "relay_transfer_limit" },
    });
    expect(sent).toEqual([]);
  });

  it("does not wait forever for a body or for the push service", async () => {
    const slow = await relayWith({ pushTimeoutMs: 100, answer: () => new Promise(() => {}) });
    expect((await slow.post(message)).status).toBe(502);

    const status = await new Promise<number | string>((resolve) => {
      const req = request(`${slow.url}/push`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "50" },
      });
      req.on("response", (res) => resolve(res.statusCode ?? 0));
      req.on("error", (error) => resolve((error as NodeJS.ErrnoException).code ?? "error"));
      req.write("{");
    });
    expect([408, "ECONNRESET"]).toContain(status);
  });

  it("logs counts only", async () => {
    const { relay, post, logs } = await relayWith();
    await post(message);
    await post({ ...message, data: "" });
    relays.pop();
    await relay.close();
    const summary = logs.find((entry) => entry["event"] === "summary");
    expect(summary).toMatchObject({ pushes: 1, rejected: { invalid_push: 1 } });
    const text = JSON.stringify(logs);
    for (const secret of [message.token, message.data, "127.0.0.1"]) expect(text).not.toContain(secret);
  });

  it("passes on that a message shows nothing", async () => {
    const { post, sent } = await relayWith();
    expect((await post({ ...message, quiet: true })).status).toBe(200);
    expect(sent).toEqual([{ ...message, quiet: true }]);
    expect((await post({ ...message, quiet: "yes" })).status).toBe(400);
  });
});

describe("the push service client", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const credentials = {
    projectId: "demo-project",
    clientEmail: "push@demo-project.example",
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    tokenUri: "https://oauth.example/token",
  };

  function service(answers: Array<{ status: number; body?: unknown }> = []) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let now = 1_800_000_000_000;
    let issued = 0;
    const sender = fcmSender(credentials, {
      now: () => now,
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init! });
        if (String(url) === credentials.tokenUri) {
          issued += 1;
          return Response.json({ access_token: `access-${issued}`, expires_in: 3600 });
        }
        const answer = answers.shift() ?? { status: 200, body: { name: "x" } };
        return Response.json(answer.body ?? {}, { status: answer.status });
      },
    });
    const sends = () => calls.filter((call) => call.url !== credentials.tokenUri);
    const tokens = () => calls.filter((call) => call.url === credentials.tokenUri);
    return { sender, sends, tokens, pass: (ms: number) => (now += ms) };
  }

  it("signs in with the service account and sends a data message that wakes the phone", async () => {
    const { sender, sends, tokens } = service();
    expect(await sender.send(message)).toBe("sent");

    const form = new URLSearchParams(String(tokens()[0]!.init.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [head, claims, signature] = form.get("assertion")!.split(".") as [string, string, string];
    expect(
      verify("sha256", Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(signature, "base64url")),
    ).toBe(true);
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({
      iss: credentials.clientEmail,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: credentials.tokenUri,
      iat: 1_800_000_000,
      exp: 1_800_003_600,
    });

    const call = sends()[0]!;
    expect(call.url).toBe("https://fcm.googleapis.com/v1/projects/demo-project/messages:send");
    expect(new Headers(call.init.headers).get("authorization")).toBe("Bearer access-1");
    // No notification part: the phone's system would show it, and Google could read it.
    expect(JSON.parse(String(call.init.body))).toEqual({
      message: {
        token: message.token,
        data: { m: message.data },
        android: { priority: "HIGH" },
      },
    });
  });

  it("does not wake the phone for a message that shows nothing", async () => {
    const { sender, sends } = service();
    await sender.send({ ...message, quiet: true });
    expect(JSON.parse(String(sends()[0]!.init.body)).message.android).toEqual({ priority: "NORMAL" });
  });

  it("signs in once for many messages, and again before the sign-in runs out", async () => {
    const { sender, tokens, pass } = service();
    await Promise.all([sender.send(message), sender.send(message)]);
    pass(50 * 60_000);
    await sender.send(message);
    expect(tokens()).toHaveLength(1);
    pass(9 * 60_000);
    await sender.send(message);
    expect(tokens()).toHaveLength(2);
  });

  it("signs in again when the push service no longer takes the sign-in", async () => {
    const { sender, sends, tokens } = service([{ status: 401 }]);
    expect(await sender.send(message)).toBe("sent");
    expect(sends()).toHaveLength(2);
    expect(tokens()).toHaveLength(2);
  });

  it("tells a phone that is gone from a message that can be tried again", async () => {
    const error = (status: number, errorCode: string) => ({
      status,
      body: { error: { status: "X", details: [{ "@type": "fcm", errorCode }] } },
    });
    const { sender } = service([
      error(404, "UNREGISTERED"),
      error(403, "SENDER_ID_MISMATCH"),
      error(400, "INVALID_ARGUMENT"),
      error(429, "QUOTA_EXCEEDED"),
      error(503, "UNAVAILABLE"),
      { status: 404, body: { error: { status: "NOT_FOUND" } } },
      { status: 403, body: { error: { status: "PERMISSION_DENIED" } } },
    ]);
    const results: PushResult[] = [];
    for (let i = 0; i < 7; i += 1) results.push(await sender.send(message));
    expect(results).toEqual([
      "unregistered",
      "unregistered",
      "rejected",
      "unavailable",
      "unavailable",
      // The project is set up wrongly. No phone may be forgotten for that.
      "unavailable",
      "unavailable",
    ]);
  });

  it("tries to sign in again after a failed sign-in", async () => {
    let failing = true;
    const sender = fcmSender(credentials, {
      fetch: async (url) => {
        if (String(url) !== credentials.tokenUri) return Response.json({});
        return failing
          ? Response.json({ error: "x" }, { status: 500 })
          : Response.json({ access_token: "a", expires_in: 3600 });
      },
    });
    expect(await sender.send(message)).toBe("unavailable");
    failing = false;
    expect(await sender.send(message)).toBe("sent");
  });

  it("reads a service account file, and never repeats its content in an error", async () => {
    const root = await mkdtemp(join(tmpdir(), "gomsoon-push-"));
    roots.push(root);
    const file = join(root, "key.json");
    await writeFile(
      file,
      JSON.stringify({
        project_id: credentials.projectId,
        client_email: credentials.clientEmail,
        private_key: credentials.privateKey,
        token_uri: credentials.tokenUri,
      }),
    );
    expect(readFcmCredentials(file)).toEqual(credentials);
    await writeFile(file, '{"private_key":"top-secret"');
    expect(() => readFcmCredentials(file)).toThrow(/^The push credentials file is not valid$/);
    await writeFile(file, '{"private_key":"top-secret"}');
    expect(() => readFcmCredentials(file)).toThrow(/^The push credentials file is not valid$/);
    expect(readFcmCredentials(join(root, "missing.json"))).toBeUndefined();
  });
});

it("routes only Apple tokens to APNs and sends a fixed preview with ciphertext", async () => {
  const { appleSender, phoneSender } = await import("./apple.js");
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const requests: { origin: string; body: string; headers: Record<string,string> }[] = [];
  const apple = appleSender({ key: privateKey, keyId: "K", teamId: "T" }, async (origin, headers, body) => {
    requests.push({ origin, headers, body });
    return 200;
  });
  const sender = phoneSender({ send: async () => "rejected" }, apple)!;
  const { post } = await relayWith({ pushSender: sender });
  const token = "ab".repeat(32);
  expect((await post({ ...message, token: "apns:" + token })).status).toBe(200);
  expect(requests[0].headers[":path"]).toBe("/3/device/" + token);
  expect(requests[0].origin).toBe("https://api.push.apple.com");
  expect(JSON.parse(requests[0].body)).toEqual({
    aps: { alert: { title: "Review needed", body: "Tap to open Gomsoon." }, sound: "default" },
    m: message.data,
  });
  expect((await post({ ...message, token: "apns-dev:" + token, quiet: true })).status).toBe(200);
  expect(requests[1].origin).toBe("https://api.sandbox.push.apple.com");
  expect(JSON.parse(requests[1].body).aps).toEqual({ "content-available": 1 });
  expect(await sender.send(message)).toBe("rejected");
  expect(requests).toHaveLength(2);
});
