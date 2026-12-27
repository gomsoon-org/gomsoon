/**
 * Detached daemon entry point spawned by the desktop app with ELECTRON_RUN_AS_NODE=1.
 * Must clear ELECTRON_RUN_AS_NODE before evaluating any daemon modules (static ESM
 * imports are hoisted), then dynamically import the main runner.
 */
delete process.env["ELECTRON_RUN_AS_NODE"];

await import("./desktop-runner-main.js");
