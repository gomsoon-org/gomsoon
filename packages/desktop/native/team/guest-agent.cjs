// The only guest program that talks to the host. It runs as root and owns the
// control port. Project commands run as an unprivileged user that cannot open
// it, and reach other machines only through the loopback port relayed here.
"use strict";
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const tty = require("node:tty");

const user = 65534;
// The provider CLI's own user, in a VM that the host never gives project work.
const provider = 65533;
const work = "/work";
const utf8 = new TextDecoder("utf-8", { fatal: true });

// Commands create ordinary files, so that collected modes are the real ones.
process.umask(0o022);
const input = new tty.ReadStream(0);
const output = fs.createWriteStream(null, { fd: 1 });
output.setMaxListeners(0);
const line = (message) => JSON.stringify(message) + "\n";
const send = (message) => new Promise((resolve) => output.write(line(message), resolve));

// Stops have a port of their own: a connection that nobody reads holds back the
// control port, and a stop has to get through then too.
const stops = new tty.ReadStream(3);
let running; // the step's number and its end of the lifetime pipe
let stopped; // a stop can arrive before the control port delivers its step
let asked = "";
stops.setEncoding("utf8").on("data", (chunk) => {
  asked += chunk;
  for (let end; (end = asked.indexOf("\n")) >= 0; asked = asked.slice(end + 1)) {
    stopped = JSON.parse(asked.slice(0, end)).step;
    if (running?.number === stopped) running.lifetime.destroy();
  }
});

// Each loopback connection becomes one numbered stream. The host decides what
// it may reach; nothing here inspects or grants anything.
const sockets = new Map();
const blocked = new Set();
let streams = 0;
function unblock(id) {
  if (blocked.delete(id) && !blocked.size) input.resume();
}
const proxy = net.createServer({ allowHalfOpen: true }, (socket) => {
  const id = ++streams;
  sockets.set(id, socket);
  send({ t: "open", id });
  socket.on("data", (chunk) => {
    if (output.write(line({ t: "data", id, data: chunk.toString("base64") }))) return;
    socket.pause();
    output.once("drain", () => socket.resume());
  });
  socket.on("end", () => send({ t: "eof", id }));
  socket.on("error", () => {});
  socket.on("close", () => {
    sockets.delete(id);
    unblock(id);
    send({ t: "close", id });
  });
});

/** Whether anything of the command user is left, ignoring what only awaits its parent. */
function survivors() {
  return fs.readdirSync("/proc").some((pid) => {
    if (!/^[0-9]+$/.test(pid)) return false;
    try {
      const status = fs.readFileSync("/proc/" + pid + "/status", "utf8");
      return new RegExp("^Uid:\\s+" + user + "\\s", "m").test(status) && !/^State:\s+Z/m.test(status);
    } catch {
      return false;
    }
  });
}

/** Relays one stream to the host, pausing it while the control port is full. */
function relay(stream, message) {
  stream.on("data", (chunk) => {
    if (output.write(line(message(chunk)))) return;
    stream.pause();
    output.once("drain", () => stream.resume());
  });
}

function proxied(token) {
  const url = "http://run:" + token + "@127.0.0.1:3128";
  const local = "localhost,127.0.0.1,::1";
  return { HTTP_PROXY: url, HTTPS_PROXY: url, NO_PROXY: local, http_proxy: url, https_proxy: url, no_proxy: local };
}

// The host and guest both know the staging order. Never send a guest-supplied
// file name or metadata. Only check original files after the namespace has ended.
const staged = [];
let fileCount = 0;
function accessed() {
  const directories = new Set([""]);
  const reads = [];
  for (const item of staged) {
    if (item.seen || !directories.has(item.parent)) continue;
    let info;
    try {
      info = fs.lstatSync(target(item.path), { bigint: true });
    } catch {
      continue;
    }
    if (info.ino !== item.ino) continue;
    if (item.index === undefined) {
      if (info.isDirectory()) directories.add(item.path);
    } else if (info.isFile() && info.atimeNs !== item.atime) {
      reads.push(item.index);
      item.seen = true;
    }
  }
  return reads;
}

async function exec({ argv, token, input: given, capture, step: number, observe }) {
  // Stopped before it began: nothing of it runs.
  if (number === stopped) return send({ t: "exit", code: 130 });
  const home = fs.mkdtempSync("/tmp/home-");
  fs.chownSync(home, user, user);
  const proxy = proxied(token);
  const url = proxy.HTTP_PROXY;
  const env = {
    PATH: "/usr/local/bin:/usr/bin:/usr/sbin", HOME: home,
    ...proxy,
    npm_config_proxy: url, npm_config_https_proxy: url, npm_config_update_notifier: "false",
    NODE_USE_ENV_PROXY: "1",
  };
  // Each step gets its own process and mount namespace, with its own /proc.
  // What it starts ends when the step's first process does.
  const code = await new Promise((resolve) => {
    const step = spawn("/usr/bin/unshare", [
      "--fork", "--pid", "--mount-proc", "--", process.execPath, "/guest-step.cjs", ...argv,
    ], {
      cwd: "/", env, detached: true,
      stdio: [
        given === undefined ? "ignore" : "pipe", capture ? "pipe" : "ignore", capture ? "pipe" : "ignore", "pipe",
      ],
    });
    step.on("error", () => resolve(127));
    const lifetime = step.stdio[3];
    lifetime.on("error", () => {});
    running = { number, lifetime };
    step.on("exit", () => lifetime.destroy());
    if (given !== undefined) {
      step.stdin.on("error", () => {});
      step.stdin.end(Buffer.from(given, "base64"));
    }
    if (capture) {
      for (const stream of [step.stdout, step.stderr]) {
        relay(stream, (chunk) => ({ t: "out", data: chunk.toString("base64") }));
      }
    }
    // Waits for all that was printed: the namespace ends every writer with its first process.
    step.on("close", (status) => resolve(status ?? 1));
  });
  running = undefined;
  // The isolation above should leave nothing. If it does, the host ends the VM.
  if (survivors()) return send({ t: "survivors" });
  for (const socket of sockets.values()) socket.destroy();
  fs.rmSync(home, { recursive: true, force: true });
  await send({ t: "exit", code, ...(observe ? { reads: accessed() } : {}) });
}

// The provider's official CLI, unmodified. No argument comes from the host or a
// project. It ends when its input does, or with the VM.
let cli;
function startCli({ token }) {
  if (cli) throw new Error("Already started");
  // Sign-in state lives in this RAM folder and goes when the VM does.
  const home = "/provider";
  for (const folder of [home, home + "/codex", home + "/empty"]) {
    fs.mkdirSync(folder);
    fs.chownSync(folder, provider, provider);
    fs.chmodSync(folder, 0o700);
  }
  // The toolchain layer has no certificate bundle of its own; Node carries one.
  fs.writeFileSync("/roots.pem", require("node:tls").rootCertificates.join("\n") + "\n", { mode: 0o444 });
  const settings = [
    'cli_auth_credentials_store="file"', 'forced_login_method="chatgpt"', 'history.persistence="none"',
    'web_search="disabled"', "analytics.enabled=false", "check_for_update_on_startup=false",
    "features.shell_tool=false", "features.unified_exec=false", "features.apps=false", "features.plugins=false",
  ];
  cli = spawn("/opt/codex/codex-app-server", settings.flatMap((setting) => ["-c", setting]), {
    cwd: home + "/empty", uid: provider, gid: provider, stdio: ["pipe", "pipe", "ignore"],
    env: {
      PATH: "/usr/bin", HOME: home, CODEX_HOME: home + "/codex", SSL_CERT_FILE: "/roots.pem", ...proxied(token),
    },
  });
  cli.on("spawn", () => send({ t: "cli-started" }));
  cli.on("error", () => send({ t: "error", message: "Provider CLI unavailable" }));
  cli.stdin.on("error", () => {});
  cli.stdout.setEncoding("utf8");
  relay(cli.stdout, (data) => ({ t: "cli-out", data }));
  cli.stdout.on("close", () => send({ t: "cli-exit" }));
}

let staging;
let failure;
function target(path) {
  if (path.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("Invalid path");
  return work + "/" + path;
}

function stage(message) {
  if (message.t === "stage-start") {
    failure = fs.readdirSync(work).length ? "The work folder is not empty" : undefined;
    if (!failure) {
      staged.length = 0;
      fileCount = 0;
    }
    return;
  }
  if (message.t === "stage-end") {
    if (staging !== undefined) fs.closeSync(staging);
    staging = undefined;
    send(failure ? { t: "error", message: failure } : { t: "staged" });
    return;
  }
  if (failure) return;
  try {
    if (message.t === "chunk") {
      fs.writeFileSync(staging, Buffer.from(message.data, "base64"));
      return;
    }
    if (staging !== undefined) fs.closeSync(staging);
    staging = undefined;
    const path = target(message.path);
    if (message.t === "link") {
      fs.symlinkSync(message.target, path);
      fs.lchownSync(path, user, user);
      return;
    }
    if (message.t === "dir") fs.mkdirSync(path);
    else staging = fs.openSync(path, "wx");
    fs.chownSync(path, user, user);
    fs.chmodSync(path, message.mode);
    // On relatime mounts the old access time makes the first ordinary read observable.
    if (staging !== undefined) fs.futimesSync(staging, 1, fs.fstatSync(staging).mtime);
    const info = fs.lstatSync(path, { bigint: true });
    staged.push({
      path: message.path, parent: message.path.substring(0, message.path.lastIndexOf("/")),
      ino: info.ino, atime: info.atimeNs, index: staging === undefined ? undefined : fileCount++,
    });
  } catch {
    failure = "Could not stage the work files";
  }
}

/** The host's own rule: any `..` comes first, and no more of them than the link is deep. */
function staysInside(path, to) {
  const parts = to.split("/");
  let up = 0;
  while (parts[up] === "..") up++;
  return to.length <= 1024 && up < path.split("/").length &&
    parts.slice(up).every((part) => part && part !== "." && part !== "..");
}

/**
 * Sends every file but dependencies. A link that does not stay inside is only
 * named; anything else unsupported leaves nothing usable.
 */
async function collect() {
  const refuse = (path) => new Error("Unsupported file system entry: " + JSON.stringify(path.slice(0, 200)));
  async function walk(parent) {
    for (const raw of fs.readdirSync(parent ? target(parent) : work, { encoding: "buffer" })) {
      let name;
      try {
        name = utf8.decode(raw);
      } catch {
        throw refuse(parent + "/" + raw.toString("latin1"));
      }
      const path = parent ? parent + "/" + name : name;
      const info = fs.lstatSync(target(path));
      if (info.isDirectory() && name === "node_modules") continue;
      if (info.isSymbolicLink()) {
        let to;
        try {
          to = utf8.decode(fs.readlinkSync(target(path), { encoding: "buffer" }));
        } catch {
          to = "";
        }
        // Where it leads is not sent. The host checks what is sent again.
        await send(staysInside(path, to) ? { t: "link", path, target: to } : { t: "unsupported", path });
        continue;
      }
      const folder = info.isDirectory();
      if ((!folder && !(info.isFile() && info.nlink === 1)) || info.mode & 0o7000) throw refuse(path);
      await send({ t: folder ? "dir" : "file", path, mode: info.mode & 0o777 });
      if (folder) {
        await walk(path);
        continue;
      }
      const file = fs.openSync(target(path), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const buffer = Buffer.alloc(48 * 1024);
        for (let read; (read = fs.readSync(file, buffer, 0, buffer.length, null));) {
          await send({ t: "chunk", data: buffer.toString("base64", 0, read) });
        }
      } finally {
        fs.closeSync(file);
      }
    }
  }
  try {
    await walk("");
    await send({ t: "collected" });
  } catch (error) {
    await send({ t: "error", message: error.message });
  }
}

// A failure leaves the VM in an unknown state, so the agent ends and PID 1
// powers it off.
const fatal = () => process.exit(1);
process.on("uncaughtException", fatal);
process.on("unhandledRejection", fatal);

function receive(message) {
  const socket = sockets.get(message.id);
  switch (message.t) {
    case "data":
      if (socket && !socket.write(Buffer.from(message.data, "base64"))) {
        blocked.add(message.id);
        input.pause();
        socket.once("drain", () => unblock(message.id));
      }
      return;
    case "eof": socket?.end(); return;
    case "close":
      // After an end, what is still buffered has to reach its reader first.
      if (socket?.writableEnded && !socket.writableFinished) socket.once("finish", () => socket.destroy());
      else socket?.destroy();
      return;
    case "exec": exec(message).catch(fatal); return;
    case "collect": collect().catch(fatal); return;
    case "cli": startCli(message); return;
    case "cli-in": cli.stdin.write(message.data); return;
    default: stage(message);
  }
}

let pending = "";
input.setEncoding("utf8");
proxy.listen(3128, "127.0.0.1", () => {
  input.on("data", (chunk) => {
    pending += chunk;
    let end;
    let start = 0;
    while ((end = pending.indexOf("\n", start)) >= 0) {
      receive(JSON.parse(pending.slice(start, end)));
      start = end + 1;
    }
    pending = pending.slice(start);
  });
  output.write("READY\n");
});
