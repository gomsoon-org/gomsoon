/** A plugin id names folders and tool prefixes, so it stays small and plain. */
const PLUGIN_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function assertPluginId(id: string): void {
  if (!PLUGIN_ID.test(id)) throw new Error(`"${id}" is not a valid plugin id`);
}
