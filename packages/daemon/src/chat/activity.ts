import type { DeviceState } from "./device-state.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ActivityRow, ChatToolCall } from "@gomsoon/protocol";

type Observation = Pick<ActivityRow, "target" | "action" | "mode"> & { key: string; device?: string };
type Entry = Observation & { at: number; recent: boolean };
const read =
  /^(read|screenshot|snapshot|list|inspect|capture|get|observe|describe|evaluate_read|screen_capture)/;
const control =
  /^(click|tap|type|press|key|scroll|drag|move|navigate|goto|fill|select|open|launch|install|swipe|input|left_click|right_click|double_click|mouse_move|new_tab)/;

function site(url: unknown) {
  if (typeof url !== "string") return;
  try {
    const u = new URL(url);
    if (/^https?:$/.test(u.protocol) && /^[a-z0-9.-]{1,100}$/.test(u.hostname)) return u.hostname;
  } catch {
    /* Missing or partial URL. */
  }
}

function deviceCommand(command: string): Observation | undefined {
  const line = command
    .trim()
    .replace(/^(?:\S*\/)?(?:ba|z|da)?sh -[lc]+ (['"])([\s\S]*)\1$/, "$2")
    .trim();
  // Only a direct invocation, never a string embedded in a script, echo, or shell branch.
  if (/[;&|\n`$<>]/.test(line)) return;
  const parts = line.match(/"[^"]*"|'[^']*'|[^\s]+/g)?.map((p) => p.replace(/^['"]|['"]$/g, "")) ?? [];
  let bin = parts.shift()?.split("/").pop();
  if (bin === "xcrun") bin = parts.shift();
  let device: string | undefined;
  let target: string;
  if (bin === "adb") {
    if (parts[0] === "-s") {
      parts.shift();
      device = parts.shift();
    }
    target = device?.startsWith("emulator-") ? "Android emulator" : "Android device";
    if (parts[0] === "shell" || parts[0] === "exec-out") parts.shift();
  } else if (bin === "simctl") {
    device = parts.splice(1, 1)[0];
    target = "iOS Simulator";
    if (parts[0] === "io") parts.shift();
  } else if (bin === "devicectl" && parts.shift() === "device") {
    target = "Apple device";
    if (parts.includes("--device")) device = parts[parts.indexOf("--device") + 1];
  } else if (bin === "screencapture" || bin === "cliclick") {
    return {
      key: "mac",
      target: "Mac",
      mode: bin === "screencapture" ? "read" : "control",
      action: bin === "screencapture" ? "Screen capture" : "Input",
    };
  } else return;
  const op = parts[0] ?? "";
  const key = target + ":" + (device ?? "");
  if (op === "wait-for-device" || op === "bootstatus")
    return { key, device, target, action: "Waiting for device", mode: "wait" };
  if (
    /^(screencap|screenshot|recordVideo|screenrecord|uiautomator|dumpsys|getprop|logcat|pull|listapps|get-state|info|log)$/.test(
      op,
    )
  )
    return {
      key,
      target,
      device,
      action: /log/.test(op) ? "Logs" : /screen|record|uiautomator/.test(op) ? "Screen" : "Device data",
      mode: "read",
    };
  if (
    /^(install|uninstall|launch|terminate|boot|shutdown|input|am|push|openurl|keychain|process|app|sendkeys|addmedia|location|status_bar)$/.test(
      op,
    )
  )
    return { key, target, device, action: op === "input" ? "Input" : op, mode: "control" };
}

function payload(value = "") {
  try {
    return JSON.parse(value) ?? {};
  } catch {
    return { command: value };
  }
}

export class TurnActivity {
  private calls = new Map<string, Entry>();
  private tabs = new Map<string, number>();
  private domains = new Map<string, string>();
  constructor(private devices = new Map<string, number>()) {}

  private identify(tool: ChatToolCall): Observation | undefined {
    if (!tool.input && !/computer|browser|playwright|puppeteer/i.test(tool.name)) return;
    const input = payload(tool.input);
    const args = input.arguments ?? input;
    const name = (typeof input.tool === "string" ? input.tool : tool.name).toLowerCase();
    const server = (typeof input.server === "string" ? input.server : "").toLowerCase();
    let op = (
      typeof args.action === "string" ? args.action : name.replace(/^.*__/, "").replace(/^browser_/, "")
    ).toLowerCase();
    let tab = args.tabId ?? args.tab_id ?? args.targetId ?? args.pageId;
    let url = args.url;
    if (/^(commandexecution|bash|shell|exec_command|run_shell_command|command|terminal)$/.test(name)) {
      const cmd = input.command ?? input.cmd ?? input.CommandLine;
      if (typeof cmd !== "string") return;
      const device = deviceCommand(cmd);
      if (device) return device;
      if (!/^(?:(?:\S*\/)?(?:ba|z)?sh -[lc]+ ['"])?ego-browser nodejs\b/.test(cmd)) return;
      // A script can touch many tabs. Only label an unambiguous direct page operation.
      const pages = [...cmd.matchAll(/\.page\(["'](p\d+)["']\)/g)];
      const actions = [
        ...cmd.matchAll(
          /await \w+\.(goto|click|snapshot|screenshot|fill|press|scroll)\(\s*(?:["']([^"']*)["'])?/g,
        ),
      ];
      if (!actions.length) return;
      if (pages.length !== 1)
        return {
          key: "browser",
          target: "Browser",
          action: "Page",
          mode: actions.some((a) => control.test(a[1])) ? "control" : "read",
        };
      const space = cmd.match(/(?:useTaskSpace|createTaskSpace)\(["']([^"']+)["']\)/)?.[1];
      tab = (space ?? "") + ":" + pages[0][1];
      op = actions.find((a) => control.test(a[1]))?.[1] ?? actions[0][1];
      url = actions.findLast((a) => a[1] === "goto")?.[2];
    } else if (server === "cua_repl" && typeof args.code === "string") {
      const code = args.code;
      const browser = /\.(?:playwright|cua|dom_cua)\.|cua\.(?:getTab|createBrowserTab)\(/.test(code);
      const action = code.match(
        /\.(click|pressKey|paste|setValue|type|scroll|drag|fill|goto|createBrowserTab|getAXState|getState|screenshot|snapshot|domSnapshot)\(/,
      );
      if (!action) return;
      const reading = /^(get|screenshot|snapshot|domSnapshot)/.test(action[1]);
      if (!browser) {
        if (!/\.(pressKey|paste|setValue|getAXState)\(|cua\.getApp\(/.test(code)) return;
        return {
          key: "mac",
          target: "Mac",
          action: reading ? "Screen" : "Input",
          mode: reading ? "read" : "control",
        };
      }
      op = reading ? "read" : "click";
      tab = code.match(/cua\.getTab\(["']?([0-9]+)\b/)?.[1];
      url = code.match(/(?:goto\(|createBrowserTab\([^,]+,\s*)["'](https?:\/\/[^'"]+)/)?.[1];
    } else if (/^(computer|computer_use|mcp__computer_use__\w+)$/.test(name) || server === "computer-use") {
      if (!read.test(op) && !control.test(op)) return;
      return {
        key: "mac",
        target: "Mac",
        action: read.test(op) ? "Screen" : /type|key/.test(op) ? "Keyboard" : "Pointer",
        mode: read.test(op) ? "read" : "control",
      };
    } else if (
      !/^(playwright|puppeteer|ego[_-]browser|browser|chrome-devtools)$/.test(server) &&
      !/^(mcp__(playwright|puppeteer|ego_browser|chrome-devtools)__|browser_)/.test(name)
    )
      return;
    if (!read.test(op) && !control.test(op)) return;
    const domain = site(url);
    const id = typeof tab === "string" || typeof tab === "number" ? String(tab) : undefined;
    const key = "browser:" + server + ":" + (id ?? domain ?? "current");
    if (id && !this.tabs.has(id)) this.tabs.set(id, this.tabs.size + 1);
    if (id && domain) this.domains.set(id, domain);
    const target =
      (domain ?? (id && this.domains.get(id)) ?? "Browser") + (id ? " · Tab " + this.tabs.get(id) : "");
    return {
      key,
      target,
      mode: read.test(op) ? "read" : "control",
      action: read.test(op) ? "Page" : "Page interaction",
    };
  }

  observe(tool: ChatToolCall, now = Date.now()) {
    const prev = this.calls.get(tool.id);
    if (tool.status === "error" || tool.status === "pending") {
      this.calls.delete(tool.id);
      return;
    }
    const item = prev ?? this.identify(tool);
    if (!item) return;
    const recent = tool.status === "done";
    if (recent)
      for (const [id, old] of this.calls) {
        if (old.key === item.key && old.recent) this.calls.delete(id);
      }
    if (item.device && !this.devices.has(item.key)) {
      if (this.devices.size >= 1024) return;
      this.devices.set(item.key, this.devices.size + 1);
    }
    this.calls.set(tool.id, { ...item, recent, at: prev?.recent === recent ? prev.at : now });
    if (this.calls.size > 128) this.calls.delete(this.calls.keys().next().value!);
  }

  rows(now = Date.now(), connected: DeviceState = {}): ActivityRow[] {
    const active = new Set([...this.calls.values()].filter((c) => !c.recent).map((c) => c.key));
    return [...this.calls.values()]
      .filter((c) => {
        if (c.recent && active.has(c.key)) return false;
        if (!c.device || c.mode === "wait") return true;
        if (c.target.startsWith("Android ") && connected.android) return connected.android.has(c.device);
        if (c.target === "iOS Simulator" && connected.simulators && /^[0-9a-f-]{36}$/i.test(c.device))
          return connected.simulators.has(c.device.toUpperCase());
        return true;
      })
      .map((c) => ({
        target:
          c.target +
          (c.device ? " " + this.devices.get(c.key) : "") +
          (c.device && c.target.startsWith("Android ") && connected.android?.get(c.device)
            ? " · " + connected.android.get(c.device)
            : ""),
        mode: c.mode,
        action: c.action,
        recent: c.recent,
        seconds: Math.max(0, Math.floor((now - c.at) / 1000)),
      }))
      .sort((a, b) => Number(a.recent) - Number(b.recent));
  }
}

// Never infer a chat from a matching device, directory, or process name.
export async function externalActivity(known: ActivityRow[]): Promise<ActivityRow[]> {
  if (process.platform === "win32") return [];
  const { stdout } = await promisify(execFile)("/bin/ps", ["-xww", "-o", "command="], {
    timeout: 1200,
    maxBuffer: 4 * 1024 * 1024,
  });
  return unknownProcesses(stdout, known);
}

export function unknownProcesses(stdout: string, known: ActivityRow[]) {
  const remaining = known.filter((r) => !r.recent);
  const rows: ActivityRow[] = [];
  for (const line of stdout.split("\n")) {
    if (!/^(?:\S*\/)?(?:adb|simctl|devicectl|screencapture|cliclick)\s/.test(line.trim())) continue;
    const item = deviceCommand(line);
    if (!item) continue;
    const match = remaining.findIndex((r) => r.target.startsWith(item.target) && r.action === item.action);
    if (match >= 0) remaining.splice(match, 1);
    else rows.push({ target: item.target, action: item.action, mode: item.mode, recent: false });
  }
  return rows.slice(0, 64);
}
