import { sanitizeHostStartupEnv } from "./accounts/env-hygiene.js";
import { killAllTrackedChatChildGroups } from "./chat/chat-runtime.js";
import { startDaemon } from "./index.js";

sanitizeHostStartupEnv(process.env);

const portEnv = process.env["GOMSOON_PORT"];
const port = portEnv ? Number(portEnv) : undefined;

const daemon = await startDaemon({
  checkCliUpdates: true,
  config: port !== undefined ? { port } : undefined,
});

console.log(`Gomsoon daemon listening on http://${daemon.host}:${daemon.port}`);

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) {
    killAllTrackedChatChildGroups();
    process.exit(1);
  }
  shuttingDown = true;
  const forceTimer = setTimeout(() => {
    killAllTrackedChatChildGroups();
    process.exit(1);
  }, 3500);
  forceTimer.unref();
  void daemon
    .close()
    .catch(() => undefined)
    .finally(() => process.exit(0));
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGHUP", shutdown);
