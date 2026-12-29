import { appleSender, phoneSender, readAppleCredentials } from "./apple.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fcmSender, readFcmCredentials, startRelay } from "./index.js";

function positiveNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return value;
}

const host = process.env["GOMSOON_RELAY_HOST"] || "0.0.0.0";
const port = Number(process.env["GOMSOON_RELAY_PORT"] || "8787");
const stateDir = process.env["GOMSOON_RELAY_STATE_DIR"];
const monthlyGb = positiveNumber("GOMSOON_RELAY_MONTHLY_GB");
const dailyGb = positiveNumber("GOMSOON_RELAY_DAILY_GB_PER_ADDRESS");
const credentialsFile = process.env["GOMSOON_RELAY_FCM_CREDENTIALS_FILE"];
const credentials = credentialsFile ? readFcmCredentials(credentialsFile) : undefined;

const appleFile = process.env["GOMSOON_RELAY_APNS_CREDENTIALS_FILE"];
const apple = appleFile ? readAppleCredentials(appleFile) : undefined;
const relay = await startRelay({
  host,
  port,
  trustProxy: process.env["GOMSOON_RELAY_TRUST_PROXY"] === "1",
  monthlyTransferBytes: monthlyGb === undefined ? undefined : monthlyGb * 1_000_000_000,
  usageFile: stateDir ? join(stateDir, "usage.json") : undefined,
  limits: dailyGb === undefined ? {} : { dailyBytesPerAddress: dailyGb * 1_000_000_000 },
  pushSender: phoneSender(credentials && fcmSender(credentials), apple && appleSender(apple)),
  version: process.env["GOMSOON_RELAY_VERSION"],
});
console.log(`Gomsoon relay listening on ws://${relay.host}:${relay.port}/relay`);

const pidFile = process.env["GOMSOON_RELAY_PID_FILE"];
if (pidFile) writeFileSync(pidFile, String(process.pid));

const shutdown = async () => {
  await relay.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
