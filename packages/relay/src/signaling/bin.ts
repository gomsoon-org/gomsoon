/**
 * Runs the signaling server on loopback, apart from the relay. Connection limits
 * and the optional UDP discovery listener are set by the operator.
 */
import { startDiscovery } from "./stun.js";
import { readLimits } from "./budget.js";
import { startSignaling } from "./service.js";

const limits = readLimits(process.env);
const port = Number(process.env["GOMSOON_SIGNALING_PORT"] || "8788");
/** Route IDs, not secrets. */
const operators = (process.env["GOMSOON_SIGNALING_OPERATORS"] || "").split(",").filter(Boolean);

const signaling = await startSignaling(port, limits, { operators });
const discoveryPort = process.env["GOMSOON_STUN_PORT"];
const discovery = discoveryPort ? startDiscovery(Number(discoveryPort)) : undefined;
console.log(`Gomsoon signaling listening on ws://127.0.0.1:${signaling.port}/signal`);

const shutdown = async () => {
  discovery?.close();
  await signaling.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
