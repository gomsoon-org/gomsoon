// PID 1 of one step's private process namespace. When it exits, the kernel
// removes whatever the step left behind, so nothing is ever signalled here.
"use strict";
const { spawn } = require("node:child_process");
const { constants } = require("node:os");

const user = 65534;
const argv = process.argv.slice(2);
const command = spawn(argv[0], argv.slice(1), { cwd: "/work", uid: user, gid: user, stdio: "ignore" });
command.on("error", () => process.exit(127));
command.on("exit", (status, name) => process.exit(name ? 128 + constants.signals[name] : status));
