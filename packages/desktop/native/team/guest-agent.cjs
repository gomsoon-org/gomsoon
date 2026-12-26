// The only guest program that talks to the host. It runs as root and owns the
// control port. Project commands run as an unprivileged user that cannot open
// it, and reach other machines only through the loopback port relayed here.
"use strict";
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const tty = require("node:tty");

const user = 65534;
const work = "/work";
const utf8 = new TextDecoder("utf-8", { fatal: true });

// Commands create ordinary files, so that collected modes are the real ones.
process.umask(0o022);
const input = new tty.ReadStream(0);
const output = fs.createWriteStream(null, { fd: 1 });
output.setMaxListeners(0);
const line = (message) => JSON.stringify(message) + "\n";
const send = (message) => new Promise((resolve) => output.write(line(message), resolve));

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

/** Processes of the command user, ignoring ones that only await their parent. */
function running() {
  return fs.readdirSync("/proc").filter((pid) => {
    if (!/^[0-9]+$/.test(pid)) return false;
    try {
      const status = fs.readFileSync("/proc/" + pid + "/status", "utf8");
      return new RegExp("^Uid:\\s+" + user + "\\s", "m").test(status) && !/^State:\s+Z/m.test(status);
    } catch {
      return false;
    }
  }).length;
}

// Nothing a step started outlives it, so it cannot use a later step's rights.
async function reap() {
  for (let attempt = 0; running(); attempt++) {
    if (attempt === 200) throw new Error("Processes survived their step");
    spawnSync("/usr/bin/kill", ["-9", "-1"], { uid: user, gid: user, stdio: "ignore" });
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function exec({ argv, token }) {
  const home = fs.mkdtempSync("/tmp/home-");
  fs.chownSync(home, user, user);
  const url = "http://run:" + token + "@127.0.0.1:3128";
  const local = "localhost,127.0.0.1,::1";
  const env = {
    PATH: "/usr/local/bin:/usr/bin:/usr/sbin", HOME: home,
    HTTP_PROXY: url, HTTPS_PROXY: url, NO_PROXY: local, http_proxy: url, https_proxy: url, no_proxy: local,
    npm_config_proxy: url, npm_config_https_proxy: url, npm_config_update_notifier: "false",
    NODE_USE_ENV_PROXY: "1",
  };
  const code = await new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd: work, env, uid: user, gid: user, detached: true, stdio: "ignore",
    });
    child.on("error", () => resolve(127));
    child.on("exit", (status, signal) => resolve(signal ? 128 + os.constants.signals[signal] : status));
  });
  await reap();
  for (const socket of sockets.values()) socket.destroy();
  fs.rmSync(home, { recursive: true, force: true });
  await send({ t: "exit", code });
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
    if (message.t === "dir") fs.mkdirSync(path);
    else staging = fs.openSync(path, "wx");
    fs.chownSync(path, user, user);
    fs.chmodSync(path, message.mode);
  } catch {
    failure = "Could not stage the work files";
  }
}

/** Sends every file but dependencies, or nothing usable if one is unsupported. */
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
