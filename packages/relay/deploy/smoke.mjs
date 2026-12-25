// Checks a running relay stack: TLS, forwarding through the proxy, private logs, and restart after a
// hang. CI runs it against `docker compose up` with GOMSOON_RELAY_DOMAIN=localhost.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import {
  deriveRelayRouteId,
  formatRelayPreimageAuthHeader,
  generateRelayRouteSecret,
} from "../dist/route-auth.js";

// Caddy signs "localhost" with its own certificate authority.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const directory = fileURLToPath(new URL(".", import.meta.url));
const compose = (...args) =>
  execFileSync("docker", ["compose", ...args], { cwd: directory, encoding: "utf8" });

async function health() {
  try {
    const res = await fetch("https://localhost/healthz", { signal: AbortSignal.timeout(3000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function waitForHealth(seconds) {
  for (let elapsed = 0; elapsed < seconds; elapsed += 2) {
    const body = await health();
    if (body) return body;
    await sleep(2000);
  }
  throw new Error(`No health answer within ${seconds} s`);
}

const body = await waitForHealth(60);
assert.equal(body.version, process.env.GOMSOON_RELAY_VERSION);

// This stack has no push credentials, and says so instead of taking a message it cannot deliver.
assert.equal(body.push, false);
const push = await fetch("https://localhost/push", {
  method: "POST",
  body: JSON.stringify({ token: "smoke-test-phone-token", data: "c21va2U=" }),
});
assert.equal(push.status, 503);

const secret = generateRelayRouteSecret();
const routeId = deriveRelayRouteId(secret);
const base = `wss://localhost/relay?route=${routeId}`;
const auth = { headers: { Authorization: formatRelayPreimageAuthHeader(secret) } };
const next = async (ws) => (await once(ws, "message"))[0].toString("utf8");

const control = new WebSocket(`${base}&role=daemon&channel=control`, auth);
assert.equal(JSON.parse(await next(control)).type, "sync");
const connected = next(control);
const client = new WebSocket(`${base}&role=client`);
const { connectionId } = JSON.parse(await connected);
const data = new WebSocket(`${base}&role=daemon&connectionId=${connectionId}`, auth);
await once(data, "open");
await sleep(200);
const toDaemon = next(data);
client.send("from client");
assert.equal(await toDaemon, "from client");
const toClient = next(client);
data.send("from daemon");
assert.equal(await toClient, "from daemon");
for (const ws of [client, data, control]) ws.terminate();

// A stopped process answers nothing. The health check must kill it so that it starts again.
compose("exec", "-T", "relay", "sh", "-c", 'kill -STOP "$(cat /tmp/gomsoon-relay.pid)"');
assert.equal(await health(), null);
await waitForHealth(120);

const logs = compose("logs", "--no-color");
for (const value of [routeId, secret, "from client", "from daemon"]) {
  assert.ok(!logs.includes(value), "logs must not contain routes, secrets, or content");
}
console.log("Relay stack check passed");
