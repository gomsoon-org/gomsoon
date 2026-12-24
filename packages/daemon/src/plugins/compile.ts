/**
 * Turns a plugin's entry into one ES module the plugin host can import. esbuild only reads the
 * plugin's files; none of its code runs here. `zod` comes from the host, so that the schemas a
 * plugin builds are the ones the host can read.
 */
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { Plugin as EsbuildPlugin } from "esbuild";
import { PluginError } from "./errors.js";

const HOST_MODULES = /^(?:zod|zod\/v4|@gomsoon\/plugin-sdk)$/;

let esbuildModule: typeof import("esbuild") | null = null;

/** The esbuild binary outside the app's archive, when this runs from inside one. */
function unpackedBinary(require: NodeJS.Require): string | null {
  try {
    const esbuildDir = path.dirname(require.resolve("esbuild/package.json"));
    const binary = createRequire(path.join(esbuildDir, "package.json")).resolve(
      `@esbuild/${process.platform}-${process.arch}/bin/esbuild`,
    );
    const inside = `${path.sep}app.asar${path.sep}`;
    if (!binary.includes(inside)) return null;
    return binary.replace(inside, `${path.sep}app.asar.unpacked${path.sep}`);
  } catch {
    // esbuild finds its binary itself.
    return null;
  }
}

/** esbuild runs a binary, which cannot be run from inside the app's archive. */
function loadEsbuild(): typeof import("esbuild") {
  if (esbuildModule) return esbuildModule;
  const require = createRequire(import.meta.url);
  const unpacked = unpackedBinary(require);
  const before = process.env["ESBUILD_BINARY_PATH"];
  // esbuild reads this once, as it loads. Left set, agents and terminals would inherit it.
  if (unpacked) process.env["ESBUILD_BINARY_PATH"] = unpacked;
  try {
    esbuildModule = require("esbuild") as typeof import("esbuild");
  } finally {
    if (before === undefined) delete process.env["ESBUILD_BINARY_PATH"];
    else process.env["ESBUILD_BINARY_PATH"] = before;
  }
  return esbuildModule;
}

let zodExports: Promise<string[]> | null = null;

function zodNames(): Promise<string[]> {
  zodExports ??= import("zod").then((zod) =>
    Object.keys(zod).filter((name) => name !== "default" && /^[A-Za-z_$][\w$]*$/.test(name)),
  );
  return zodExports;
}

function hostModules(): EsbuildPlugin {
  return {
    name: "gomsoon-host",
    setup(build) {
      build.onResolve({ filter: HOST_MODULES }, (args) => ({ path: args.path, namespace: "gomsoon-host" }));
      build.onLoad({ filter: /.*/, namespace: "gomsoon-host" }, async (args) => {
        // The SDK holds only types.
        if (args.path === "@gomsoon/plugin-sdk") return { contents: "export {};", loader: "js" };
        const names = await zodNames();
        return {
          loader: "js",
          contents: [
            'const zod = globalThis[Symbol.for("gomsoon.host.zod")];',
            "export default zod.default ?? zod.z;",
            `export const { ${names.join(", ")} } = zod;`,
          ].join("\n"),
        };
      });
    },
  };
}

/** esbuild's own process ended, which a file can cause. */
function helperDied(error: unknown): boolean {
  return /service (?:was stopped|is no longer running)/i.test((error as Error).message);
}

/** Writes the module to `outFile`. A syntax or import error is a PluginError naming the file. */
export async function compilePlugin(entry: string, directory: string, outFile: string): Promise<void> {
  const esbuild = loadEsbuild();
  await mkdir(path.dirname(outFile), { recursive: true, mode: 0o700 });
  const build = () =>
    esbuild.build({
      absWorkingDir: directory,
      entryPoints: [entry],
      outfile: outFile,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      sourcemap: "inline",
      sourcesContent: false,
      logLevel: "silent",
      // Packages written for CommonJS call `require`, which an ES module does not have.
      banner: {
        js: 'import { createRequire as __gomsoonRequire } from "node:module"; const require = __gomsoonRequire(import.meta.url);',
      },
      plugins: [hostModules()],
    });
  try {
    await build().catch(async (error: unknown) => {
      if (!helperDied(error)) throw error;
      // Otherwise every plugin would fail to load until Gomsoon is restarted.
      await esbuild.stop();
      await build().catch(async (again: unknown) => {
        if (helperDied(again)) await esbuild.stop();
        throw again;
      });
    });
  } catch (error) {
    const first = (error as { errors?: Array<{ text: string; location?: { file: string; line: number; column: number } | null }> })
      .errors?.[0];
    if (!first) {
      if (!helperDied(error)) throw error;
      throw new PluginError("Could not compile the plugin: the compiler stopped working on this file");
    }
    const where = first.location ? `${first.location.file}:${first.location.line}:${first.location.column}: ` : "";
    throw new PluginError(`Could not compile the plugin: ${where}${first.text}`);
  }
}
