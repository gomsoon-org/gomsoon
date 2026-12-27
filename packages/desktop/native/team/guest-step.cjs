// PID 1 of one step's private process namespace. When it exits, the kernel
// removes whatever the step left behind, so nothing is ever signalled here.
"use strict";
const { spawn } = require("node:child_process");
const net = require("node:net");
const { constants } = require("node:os");

const user = 65534;
const argv = process.argv.slice(2);
// The agent decides what these streams are: nothing, or pipes back to the host.
const command = spawn(argv[0], argv.slice(1), { cwd: "/work", uid: user, gid: user, stdio: "inherit" });
// Fd 3 is this step's own lifetime pipe, which the command does not get. The
// agent closes it to end the step: leaving as PID 1 takes the whole namespace
// along, and the work folder stays.
new net.Socket({ fd: 3, readable: true, writable: false })
  .on("error", () => {})
  .on("close", () => process.exit(130))
  .resume();
command.on("error", () => process.exit(127));
command.on("exit", (status, name) => process.exit(name ? 128 + constants.signals[name] : status));
