/** Each plugin's saved JSON documents, one private file each in `<dir>/<plugin id>/`. */
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { isEnoentError, writePrivateJsonAtomic } from "../relay/private-files.js";
import { assertPluginId } from "./ids.js";

export interface PluginDataStore {
  read(pluginId: string, name: string): Promise<unknown>;
  write(pluginId: string, name: string, value: unknown): Promise<void>;
  remove(pluginId: string, name: string): Promise<void>;
  removeAll(pluginId: string): Promise<void>;
}

const DOCUMENT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

export function createPluginDataStore(dir: string): PluginDataStore {
  const folder = (pluginId: string) => {
    assertPluginId(pluginId);
    return path.join(dir, pluginId);
  };
  const file = (pluginId: string, name: string) => {
    if (!DOCUMENT_NAME.test(name)) throw new Error(
        `"${name}" is not a valid document name: use letters, digits, _ . and -, not starting with . or -, at most 128`,
      );
    return path.join(folder(pluginId), `${name}.json`);
  };
  return {
    async read(pluginId, name) {
      const target = file(pluginId, name);
      let raw: string;
      try {
        raw = await readFile(target, "utf8");
      } catch (error) {
        if (isEnoentError(error)) return undefined;
        throw error;
      }
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        // The parser's message quotes the file, which may hold a secret.
        throw new Error(`${target} is not valid JSON`);
      }
    },
    async write(pluginId, name, value) {
      const target = file(pluginId, name);
      if (!isJson(value)) throw new Error("A saved value must be JSON");
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writePrivateJsonAtomic(target, value);
    },
    async remove(pluginId, name) {
      await rm(file(pluginId, name), { force: true });
    },
    async removeAll(pluginId) {
      await rm(folder(pluginId), { recursive: true, force: true });
    },
  };
}

function isJson(value: unknown): boolean {
  try {
    return JSON.stringify(value) !== undefined;
  } catch {
    return false;
  }
}
