import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// Shared guests never clean up by signalling processes, in the guest, on the
// host or in tests. A step's processes end with the namespace that holds them,
// and anything else ends by powering off the VM that this run owns.
// This reads sources only. It runs none of them.
const signalling = /\b(kill|killall5?|pkill|skill|fuser)\b|\.kill\s*\(|cgroup\.kill|killSignal|\bSIG[A-Z]{2,}\b|AbortSignal|AbortController|\btimeout\s*:\s*[0-9]/;
// A launch option can carry a cancellation received under this name, with no
// type in sight, and ending a signal then ends the process.
const carried = /\bsignal\b/;

// A request may be cancelled cooperatively. Only these exact forms, in these
// files, are taken out of a line before the rules above are applied to the rest.
// Where a file lists its imports, it may import nothing else.
const cooperative: Record<string, { forms: RegExp[]; imports?: string[] }> = {
  "provider.ts": {
    forms: [
      /\bsignal: AbortSignal\b/, /\bsignal\.aborted\b/,
      /\bsignal\.(?:add|remove)EventListener\("abort", cancel\b/,
    ],
    // "fs" and "path" belong to the file scripts it runs in the project VM.
    imports: ["./codex-rpc.js", "./guest.js", "./identity.js", "./login.js", "fs", "path"],
  },
  // Each run has its own controller, handed only to the provider run.
  "turns.ts": {
    forms: [/\bnew AbortController\(\)/, /\babort: AbortController\b/, /\babort\.signal\b/],
    imports: [
      "node:crypto", "node:fs", "node:fs/promises", "node:path", "@gomsoon/protocol", "../attachments/store.js",
      "./conflicts.js", "./context.js", "./guest.js", "./history.js", "./ignore.js", "./journal.js", "./provider.js",
      "./publish.js", "./roster.js", "./snapshot.js", "./tools.js",
    ],
  },
  "identity.integration.test.ts": {
    forms: [
      /\bnew AbortController\(\)(?:\.signal\b)?/, /\bsignal = never\(\)/, /\bcontroller\.signal\b/,
      /\brunProvider\(guest, who, "hello", signal\)/,
    ],
    imports: ["vitest", "./egress.js", "./guest.js", "./login.js", "./identity.js", "./provider.js"],
  },
  "step-cancel.integration.test.ts": {
    forms: [/\bnew AbortController\(\)/, /\bcontroller\.signal\b/],
    imports: [
      "vitest", "node:fs/promises", "node:os", "node:path", "node:stream", "node:url",
      "./codex-rpc.js", "./egress.js", "./guest-policy.js", "./guest.js", "./login.js", "./provider.js",
      // Required by the script a test runs inside the VM.
      "fs", "net", "stream", "tls",
    ],
  },
  // This one starts a container, so its one signal is made inside the call that takes it.
  "codex.integration.test.ts": {
    forms: [
      /\brunProvider\(project, who, "write a file and check it", new Request\("http:\/\/localhost"\)\.signal\)/,
      /\brunProvider\(project, who, "wait for me", new Request\("http:\/\/localhost"\)\.signal\)/,
    ],
  },
};
const imported = /(?:\bfrom|^\s*import|\bimport\s*\(|\brequire\s*\()\s*["']([^"']+)["']/;

function signalLines(name: string, source: string): string[] {
  const listed = cooperative[name];
  return source.split("\n").flatMap((line, index) => {
    const rest = listed?.forms.reduce((left, form) => left.replace(form, ""), line) ?? line;
    const module = imported.exec(line)?.[1];
    const foreign = !!module && !!listed?.imports && !listed.imports.includes(module);
    return foreign || signalling.test(rest) || carried.test(rest) ? [name + ":" + (index + 1) + " " + line.trim()] : [];
  });
}

// This file is left out of the scan, so it can spell the refused forms.
it("refuses a received cancellation passed on as a launch option, without its type name", () => {
  for (const line of [
    'spawn("x", [], { signal });', 'execFile("x", { signal: options.signal }, done);', "  signal,",
    "const options = { cwd, signal };", "spawn(command, args, { ...rest, signal });",
  ]) {
    for (const name of ["other.ts", "provider.ts", "identity.integration.test.ts", "codex.integration.test.ts"]) {
      expect(signalLines(name, line), name + " " + line).toEqual([name + ":1 " + line.trim()]);
    }
  }
});

it("allows only cooperative cancellation, and only where it is listed", () => {
  const cooperative = [
    "prompt: string, signal: AbortSignal,", "if (signal.aborted) return;",
    'signal.addEventListener("abort", cancel, { once: true });', '() => signal.removeEventListener("abort", cancel),',
  ];
  for (const line of cooperative) {
    expect(signalLines("provider.ts", line), line).toEqual([]);
    expect(signalLines("login.ts", line), line).toHaveLength(1);
  }
  expect(signalLines("provider.ts", 'import { spawn } from "node:child_process";')).toHaveLength(1);
  expect(signalLines("turns.ts", 'import { spawn } from "node:child_process";')).toHaveLength(1);
  expect(signalLines("turns.ts", "const run = spawn(command, { signal: live.abort.signal });")).toHaveLength(1);
  expect(signalLines("provider.ts", 'const run = await import("node:child_process");')).toHaveLength(1);
});

it("keeps every process rule in the files that may cancel", () => {
  for (const line of ["child." + "kill();", "killSignal: 9,", "timeout: 5000,"]) {
    for (const name of ["provider.ts", "identity.integration.test.ts", "codex.integration.test.ts"]) {
      expect(signalLines(name, line), name + " " + line).toHaveLength(1);
    }
  }
});

it("contains no way of signalling processes", async () => {
  const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
  const files = [at("../../../desktop/native/TeamGuest.swift")];
  for (const folder of [at("../../../desktop/native/team/"), at("./")]) {
    for (const name of await readdir(folder)) {
      if (name !== basename(at(import.meta.url))) files.push(join(folder, name));
    }
  }
  const found: string[] = [];
  for (const file of files) found.push(...signalLines(basename(file), await readFile(file, "utf8")));
  expect(files.length).toBeGreaterThan(10);
  expect(found).toEqual([]);
});
