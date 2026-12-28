/** Which plugins are installed, and the switch over all of them, in one private file. */
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  MarketCatalogSchema, PluginCommitSchema, PluginMarketplaceSchema,
  type MarketCatalog, type PluginCommit, type PluginSummary,
} from "@gomsoon/protocol";
import { isEnoentError, writePrivateJsonAtomic } from "../relay/private-files.js";
import { PluginError } from "./errors.js";

export interface InstalledPlugin {
  id: string;
  source: { kind: "folder"; path: string } | { kind: "github"; repository: string; url: string };
  /** Where its files are: the folder itself, or the downloaded copy. */
  directory: string;
  revision: PluginCommit | null;
  marketplace?: PluginSummary["marketplace"];
  /** The reviewed version saved atomically with the commit, independent of the runtime. */
  marketplaceVersion?: string;
  enabled: boolean;
  /** Made at install. An update keeps it; removing and installing again does not. */
  installId: string;
}

interface State {
  enabled: boolean;
  plugins: InstalledPlugin[];
  /** Confirmed blocks survive offline restarts and stale catalog responses. */
  blocked?: MarketCatalog["blocked"];
}

export class InstallStore {
  private state: State = { enabled: false, plugins: [] };
  private damaged: Error | null = null;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string) {}

  /** Why the file could not be read, if it could not. */
  get problem(): Error | null {
    return this.damaged;
  }

  get enabled(): boolean {
    return this.state.enabled;
  }

  get blocked(): MarketCatalog["blocked"] {
    return this.state.blocked ?? [];
  }

  saveBlocks(blocked: MarketCatalog["blocked"]): Promise<void> {
    return this.change((state) => ({ ...state, blocked }));
  }

  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if (isEnoentError(error)) return;
      // Saving an empty list over a file that could not be read would lose it.
      this.damaged = new Error(`${this.file} could not be read: ${(error as Error).message}`);
      throw this.damaged;
    }
    try {
      this.state = parse(JSON.parse(raw));
    } catch {
      this.damaged = new Error(`${this.file} is damaged; fix or move it, then restart Gomsoon`);
      throw this.damaged;
    }
  }

  list(): InstalledPlugin[] {
    return this.state.plugins.map((plugin) => ({ ...plugin }));
  }

  get(id: string): InstalledPlugin | undefined {
    return this.list().find((plugin) => plugin.id === id);
  }

  setEnabled(enabled: boolean): Promise<void> {
    return this.change((state) => ({ ...state, enabled }));
  }

  put(plugin: InstalledPlugin): Promise<void> {
    return this.change((state) => {
      const known = state.plugins.some((entry) => entry.id === plugin.id);
      const plugins = known
        ? state.plugins.map((entry) => (entry.id === plugin.id ? { ...plugin } : entry))
        : [...state.plugins, { ...plugin }];
      return { ...state, plugins };
    });
  }

  remove(id: string): Promise<void> {
    return this.change((state) => ({
      ...state,
      plugins: state.plugins.filter((entry) => entry.id !== id),
    }));
  }

  /** One change at a time, kept in memory only once it is on disk. */
  private change(next: (state: State) => State): Promise<void> {
    const write = this.writing.then(async () => {
      // Saving over a file that could not be read would lose what is in it.
      if (this.damaged) throw new PluginError(this.damaged.message, 409);
      const state = next(this.state);
      try {
        await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        await writePrivateJsonAtomic(this.file, state);
      } catch (error) {
        throw new PluginError((error as Error).message, 409);
      }
      this.state = state;
    });
    this.writing = write.catch(() => {});
    return write;
  }
}

function parse(data: unknown): State {
  const { enabled, plugins, blocked = [] } = data as State;
  MarketCatalogSchema.parse({ entries: [], blocked });
  if (typeof enabled !== "boolean" || !Array.isArray(plugins)) throw new Error("shape");
  for (const plugin of plugins) {
    const source = plugin.source;
    const sourceOk =
      (source.kind === "folder" && typeof source.path === "string") ||
      (source.kind === "github" &&
        typeof source.repository === "string" &&
        typeof source.url === "string");
    if (
      !sourceOk ||
      typeof plugin.id !== "string" ||
      typeof plugin.directory !== "string" ||
      typeof plugin.enabled !== "boolean"
    ) {
      throw new Error("shape");
    }
    if (plugin.revision !== null) PluginCommitSchema.parse(plugin.revision);
    if (plugin.marketplace !== undefined) {
      if (source.kind !== "github" || !plugin.revision) throw new Error("marketplace source");
      PluginMarketplaceSchema.parse(plugin.marketplace);
      if (plugin.marketplaceVersion !== undefined && typeof plugin.marketplaceVersion !== "string") {
        throw new Error("marketplace version");
      }
    }
    // Written before installations had names.
    if (typeof plugin.installId !== "string") plugin.installId = "";
  }
  return { enabled, plugins, blocked };
}
