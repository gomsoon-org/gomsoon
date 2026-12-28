/** Only a validated catalog can select a GitHub source, a subfolder and a reviewed commit. */
import { lstat, rename } from "node:fs/promises";
import path from "node:path";
import { MARKET_URL, MarketCatalogSchema, type MarketCatalog, type MarketEntry } from "@gomsoon/protocol";
import { PluginError } from "./errors.js";
import type { InstalledPlugin, InstallStore } from "./install-store.js";
import type { PluginManifest } from "./manifest.js";

type Block = MarketCatalog["blocked"][number];
const key = (id: string, commit: string) => id + ":" + commit;

export class Marketplace {
  private readonly blocks = new Map<string, Block>();
  private readonly building = new Map<AbortController, MarketEntry>();
  private current: MarketEntry[] = [];
  private pending?: Promise<MarketCatalog>;

  constructor(
    private readonly store: InstallStore,
    private readonly closing: AbortSignal,
    private readonly stopBlocked: () => Promise<void>,
    private readonly request: typeof fetch = fetch,
  ) {}

  restore(): void {
    for (const block of this.store.blocked) this.blocks.set(key(block.id, block.commit), block);
  }

  /** Each install request gets its own approval response. Only concurrent GETs can be shared. */
  read(install?: { id: string; commit: string }): Promise<MarketCatalog> {
    if (install) return this.refresh(install);
    return this.pending ??= this.refresh().finally(() => { this.pending = undefined; });
  }

  private async refresh(install?: { id: string; commit: string }): Promise<MarketCatalog> {
    let catalog: MarketCatalog;
    let rejected: boolean;
    try {
      const response = await this.request(MARKET_URL, {
        ...(install && {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(install),
        }),
        signal: AbortSignal.any([this.closing, AbortSignal.timeout(5_000)]),
        redirect: "error",
      });
      rejected = !response.ok;
      // A rejected install can also carry new blocks for plugins already running.
      if (rejected && !(install && response.status === 409)) throw new Error();
      catalog = MarketCatalogSchema.parse(await response.json());
    } catch {
      throw new PluginError("Could not load the plugin marketplace. Check your connection and try again.", 409);
    }

    // Remember confirmed blocks even if a later response is older or the Mac goes offline.
    for (const block of catalog.blocked) this.blocks.set(key(block.id, block.commit), block);
    this.current = catalog.entries.filter(entry => !this.blocked(entry.id, entry.commit));
    for (const [controller, entry] of this.building) {
      if (!this.matches(entry)) controller.abort();
    }
    const blocked = [...this.blocks.values()];
    if (blocked.length) {
      // Failure to save must never leave blocked code running.
      const stop = this.stopBlocked();
      const save = JSON.stringify(blocked) === JSON.stringify(this.store.blocked)
        ? undefined : this.store.saveBlocks(blocked);
      await Promise.all([stop, save]);
    }
    if (rejected || (install && !catalog.entries.some(entry =>
      entry.id === install.id && entry.commit === install.commit))) {
      throw new PluginError("This release is no longer available from the plugin marketplace.", 409);
    }
    return { entries: this.current, blocked };
  }

  blocked(id: string, commit: string): string | undefined {
    const block = this.blocks.get(key(id, commit));
    if (block) return `The marketplace blocked this release: ${block.reason}`;
  }

  /** An update cannot transfer trust to another repository or folder with the same id. */
  approved(id: string, commit?: string, installed?: InstalledPlugin): MarketEntry {
    const entry = this.current.find(candidate => candidate.id === id);
    if (!entry || (commit && entry.commit !== commit) || (installed && (
      installed.source.kind !== "github" || entry.repository !== installed.source.repository ||
      entry.path !== installed.marketplace?.path
    ))) {
      throw new PluginError("This release is no longer available from the plugin marketplace.", 409);
    }
    return entry;
  }

  private matches(entry: MarketEntry): boolean {
    const current = this.current.find(item => item.id === entry.id);
    return current?.commit === entry.commit && current.repository === entry.repository &&
      current.path === entry.path && current.version === entry.version &&
      JSON.stringify(current.build) === JSON.stringify(entry.build);
  }

  assertApproved(entry: MarketEntry, manifest: PluginManifest): void {
    if (!this.matches(entry) || entry.id !== manifest.id || entry.version !== manifest.version ||
        JSON.stringify(entry.build) !== JSON.stringify(manifest.build)) {
      throw new PluginError("The plugin does not match the approved marketplace release.", 409);
    }
  }

  /** Stop setup if a new catalog withdraws this release while a command is running. */
  async build(entry: MarketEntry, run: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const controller = new AbortController();
    this.building.set(controller, entry);
    try {
      await run(AbortSignal.any([this.closing, controller.signal]));
    } finally {
      this.building.delete(controller);
    }
  }
}

/** Each component must be a real directory in the checkout, never a link to a different tree. */
export async function takeSubfolder(checkout: string, relative: string, destination: string): Promise<void> {
  let folder = checkout;
  for (const part of relative.split("/")) {
    folder = path.join(folder, part);
    if (!(await lstat(folder).catch(() => null))?.isDirectory()) {
      throw new PluginError("The approved marketplace folder is missing or is a symbolic link.");
    }
  }
  await rename(folder, destination);
}
