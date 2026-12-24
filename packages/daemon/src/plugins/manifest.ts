/** Reads what a plugin says about itself. Nothing here runs plugin code. */
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isEnoentError } from "../relay/private-files.js";
import { PluginError } from "./errors.js";
import { assertPluginId } from "./ids.js";

export const MANIFEST_FILE = "gomsoon-plugin.json";
const ENTRY_FILES = ["daemon.ts", "daemon.js"];
const APP_FILES = ["app.tsx", "app.ts", "app.jsx", "app.js"];

export interface PluginManifest {
  id: string;
  name: string;
  description: string | null;
  version: string | null;
  /** The Gomsoon versions the plugin works with, as a version range. */
  requirement: string;
  /** Commands that prepare a downloaded plugin, each a program and its arguments. */
  build: string[][];
}

export async function readManifest(directory: string): Promise<PluginManifest> {
  const file = await inside(directory, MANIFEST_FILE);
  if (!file) throw new PluginError(`${MANIFEST_FILE} was not found in the plugin folder`);
  let data: unknown;
  try {
    data = JSON.parse(await readFile(file, "utf8"));
  } catch {
    // The parser's message quotes the file.
    throw new PluginError(`${MANIFEST_FILE} is not valid JSON`);
  }
  const record = asObject(data, MANIFEST_FILE);
  const id = text(record, "id");
  if (!id) throw invalid("id is required");
  try {
    assertPluginId(id);
  } catch {
    throw invalid("id may hold lower case letters, digits and hyphens");
  }
  const requirements = asObject(record["requirements"] ?? {}, "requirements");
  const unknown = Object.keys(requirements).find((key) => key !== "gomsoon");
  if (unknown) throw invalid(`requirements.${unknown} is not known`);
  const requirement = requirements["gomsoon"];
  if (typeof requirement !== "string") throw invalid("requirements.gomsoon is required");
  return {
    id,
    name: text(record, "name") ?? id,
    description: text(record, "description"),
    version: text(record, "version"),
    requirement,
    build: commands(record["build"]),
  };
}

/** The file the daemon runs. */
export async function findEntry(directory: string): Promise<string> {
  for (const name of ENTRY_FILES) {
    const file = await inside(directory, name);
    if (file) return file;
  }
  throw new PluginError(`${ENTRY_FILES[0]} was not found in the plugin folder`);
}

/** The file the app runs, or null for a plugin with nothing on screen. */
export async function findAppEntry(directory: string): Promise<string | null> {
  for (const name of APP_FILES) {
    const file = await inside(directory, name);
    if (file) return file;
  }
  return null;
}

/** The path of a file in the plugin folder, or null. A link that leads out of it is refused. */
async function inside(directory: string, name: string): Promise<string | null> {
  const file = path.join(directory, name);
  try {
    const [real, root] = await Promise.all([realpath(file), realpath(directory)]);
    if (!real.startsWith(root + path.sep)) {
      throw new PluginError(`${name} points outside the plugin folder`);
    }
    return (await stat(real)).isFile() ? file : null;
  } catch (error) {
    if (isEnoentError(error)) return null;
    throw error;
  }
}

const invalid = (problem: string) => new PluginError(`${MANIFEST_FILE}: ${problem}`);

function asObject(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function text(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === undefined) return null;
  if (typeof value !== "string" || !value.trim()) throw invalid(`${key} must be text`);
  return value.trim();
}

function commands(value: unknown): string[][] {
  if (value === undefined) return [];
  const valid =
    Array.isArray(value) &&
    value.every(
      (command) =>
        Array.isArray(command) &&
        command.length > 0 &&
        command.every((part) => typeof part === "string") &&
        command[0] !== "",
    );
  if (!valid) throw invalid("build must be a list of commands, each a list of words");
  return value as string[][];
}
