import { startRelay } from "./index.js";

const host = process.env["GOMSOON_RELAY_HOST"] ?? "0.0.0.0";
const port = Number(process.env["GOMSOON_RELAY_PORT"] ?? "8787");

const relay = await startRelay({ host, port });
console.log(`Gomsoon relay listening on ws://${relay.host}:${relay.port}/relay`);

const shutdown = async () => {
  await relay.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
