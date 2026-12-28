import type { PluginStatus, PluginSummary } from "@gomsoon/protocol";

export const shortCommit = (commit: string) => commit.slice(0, 7);

/** Where a plugin came from, and which commit or version of it is installed. */
export function sourceText(plugin: Pick<PluginSummary, "source" | "revision" | "version" | "marketplace">): string {
  const source = plugin.source.kind === "folder" ? plugin.source.path
    : [plugin.source.repository, plugin.marketplace?.path].filter(Boolean).join("/");
  return [source, plugin.revision && shortCommit(plugin.revision.commit), plugin.version]
    .filter(Boolean)
    .join(" · ");
}

/** A running plugin needs no badge. */
export function statusBadge(status: PluginStatus): { kind: string; text: string } | null {
  switch (status) {
    case "failed":
      return { kind: "err", text: "Failed" };
    case "starting":
      return { kind: "accent", text: "Starting" };
    case "disabled":
      return { kind: "", text: "Off" };
    case "off":
      return { kind: "", text: "Not running" };
    case "running":
      return null;
  }
}
