import { createConnection } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export interface DeviceState {
  android?: Map<string, string>;
  simulators?: Set<string>;
}

// Read the existing local adb server. Never start, reconnect or reconfigure it.
export function androidDevices(): Promise<Map<string, string> | undefined> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port: 5037 });
    let data = "";
    socket.setTimeout(700, () => socket.destroy());
    socket.once("connect", () => socket.write("000ehost:devices-l"));
    socket.on("error", () => socket.destroy());
    socket.on("close", () => resolve(undefined));
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (data.length < 8) return;
      const size = Number.parseInt(data.slice(4, 8), 16);
      if (!data.startsWith("OKAY") || !Number.isFinite(size)) return void socket.destroy();
      if (Buffer.byteLength(data) < 8 + size) return;
      const devices = new Map<string, string>();
      for (const line of data.slice(8).split("\n")) {
        const [id, state] = line.split(/\s+/);
        if (state === "device") devices.set(id, line.match(/\bmodel:([\w-]{1,48})\b/)?.[1] ?? "");
      }
      resolve(devices);
      socket.destroy();
    });
  });
}

async function simulators() {
  const { stdout } = await promisify(execFile)(
    "/usr/bin/xcrun",
    ["simctl", "list", "devices", "booted", "-j"],
    { timeout: 1500 },
  );
  const devices: Record<string, { udid: string }[]> = JSON.parse(stdout).devices;
  return new Set(
    Object.values(devices)
      .flat()
      .map((device) => device.udid),
  );
}

export async function deviceState(targets: string[]): Promise<DeviceState> {
  const [android, booted] = await Promise.all([
    targets.some((t) => t.startsWith("Android ")) ? androidDevices() : undefined,
    process.platform === "darwin" && targets.some((t) => t.startsWith("iOS Simulator"))
      ? simulators().catch(() => undefined)
      : undefined,
  ]);
  return { android, simulators: booted };
}
