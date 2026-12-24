/** Reads the plugin catalog, and keeps trying for a while when it cannot be read. */
import type { PluginList } from "@gomsoon/protocol";

/** How long to wait before each further try. After the last, the next reconnect reads again. */
const WAITS = [1000, 2000, 4000, 8000, 16000];

export function createCatalogReader(deps: {
  fetch: () => Promise<PluginList>;
  apply: (list: PluginList) => Promise<void>;
  wait?: (ms: number) => Promise<void>;
}) {
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let reads = 0;
  return {
    /** A slower, earlier read is dropped. */
    async read(): Promise<void> {
      const read = ++reads;
      for (let tries = 0; read === reads; tries += 1) {
        try {
          const list = await deps.fetch();
          if (read === reads) await deps.apply(list);
          return;
        } catch (error) {
          const delay = WAITS[tries];
          if (delay === undefined) {
            console.warn("[gomsoon] could not read the plugins:", error);
            return;
          }
          await wait(delay);
        }
      }
    },
    /** Drops the reads under way, such as when the app moves to another computer. */
    forget(): void {
      reads += 1;
    },
  };
}
