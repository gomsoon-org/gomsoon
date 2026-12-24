import type { PluginList } from "@gomsoon/protocol";
import { describe, expect, it } from "vitest";
import { createCatalogReader } from "./catalog.js";

const list: PluginList = { enabled: true, version: "0.1.0", agentTools: true, plugins: [] };

/** A catalog that can be read only after `failures` tries, with waits that take no time. */
function setup(failures: number) {
  const applied: PluginList[] = [];
  const waits: number[] = [];
  let tries = 0;
  const reader = createCatalogReader({
    fetch: async () => {
      tries += 1;
      if (tries <= failures) throw new Error("out of touch");
      return list;
    },
    apply: async (next) => void applied.push(next),
    wait: async (ms) => void waits.push(ms),
  });
  return { reader, applied, waits, tries: () => tries };
}

describe("reading the catalog", () => {
  it("tries again, waiting longer each time, until it can be read", async () => {
    const { reader, applied, waits } = setup(2);
    await reader.read();
    expect(applied).toEqual([list]);
    expect(waits).toEqual([1000, 2000]);
  });

  it("gives up after a few tries and leaves it to the next reconnect", async () => {
    const { reader, applied, tries } = setup(100);
    await reader.read();
    expect(applied).toEqual([]);
    expect(tries()).toBe(6);
  });

  it("drops a read that a newer one or another computer has made useless", async () => {
    const applied: PluginList[] = [];
    let release!: (value: PluginList) => void;
    const reader = createCatalogReader({
      fetch: () => new Promise<PluginList>((resolve) => (release = resolve)),
      apply: async (next) => void applied.push(next),
    });
    const reading = reader.read();
    reader.forget();
    release(list);
    await reading;
    expect(applied).toEqual([]);
  });
});
