/**
 * Runs the signaling server on loopback, apart from the relay. No default limits
 * are decided yet, so it starts only from an explicit test configuration.
 */
import { readLimits } from "./budget.js";
import { startSignaling } from "./service.js";

const limits = readLimits(process.env);
const port = Number(process.env["GOMSOON_SIGNALING_PORT"] || "8788");
/** Route IDs, not secrets. */
const operators = (process.env["GOMSOON_SIGNALING_OPERATORS"] || "").split(",").filter(Boolean);

const signaling = await startSignaling(port, limits, { operators });
console.log(`Gomsoon signaling (test limits) listening on ws://127.0.0.1:${signaling.port}/signal`);

const shutdown = async () => {
  await signaling.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
