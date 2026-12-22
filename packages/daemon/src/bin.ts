import { startDaemon } from "./index.js";

const portEnv = process.env["GOMSOON_PORT"];
const port = portEnv ? Number(portEnv) : undefined;

const daemon = await startDaemon({
  config: port !== undefined ? { port } : undefined,
});

console.log(`Gomsoon daemon listening on http://${daemon.host}:${daemon.port}`);

const shutdown = async () => {
  await daemon.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
