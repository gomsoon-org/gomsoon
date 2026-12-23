import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

// Container health check. A relay that stops answering is killed, so the restart policy starts a
// new one; Docker does not restart a container merely because it is unhealthy.
const port = Number(process.env["GOMSOON_RELAY_PORT"] || "8787");

for (let attempt = 0; attempt < 3; attempt += 1) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) process.exit(0);
  } catch {
    // Try again before giving up.
  }
  await sleep(1000);
}

const pidFile = process.env["GOMSOON_RELAY_PID_FILE"];
if (pidFile) {
  const pid = Number(readFileSync(pidFile, "utf8"));
  if (Number.isInteger(pid) && pid > 1) process.kill(pid, "SIGKILL");
}
process.exit(1);
