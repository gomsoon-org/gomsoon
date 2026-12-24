import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PluginSummary } from "@gomsoon/protocol";
import { findButton } from "../test-support/find-button";
import { sourceText, statusBadge } from "./format";
import { InstallDialog } from "./InstallDialog";
import { PluginFacts, UpdateProposal } from "./PluginDetail";
import { PluginRows } from "./PluginsSettings";

const commit = (letter: string, subject: string) => ({
  commit: letter.repeat(40),
  subject,
  committedAt: "2026-01-02T03:04:05Z",
});
const plugin = (extra: Partial<PluginSummary> = {}): PluginSummary => ({
  id: "word-count",
  name: "Word count",
  description: "Counts words.",
  version: "1.2.0",
  source: { kind: "github", repository: "someone/word-count" },
  revision: commit("a", "feat: first"),
  requirement: ">=0.1.0",
  enabled: true,
  status: "running",
  error: null,
  tools: ["count_words"],
  app: null,
  ...extra,
});
const rows = (plugins: PluginSummary[]) =>
  renderToStaticMarkup(
    <PluginRows plugins={plugins} pending={null} onOpen={() => {}} onToggle={() => {}} />,
  );

describe("plugin list", () => {
  it("says where each plugin came from and at which commit", () => {
    expect(sourceText(plugin())).toBe("someone/word-count · aaaaaaa · 1.2.0");
    expect(
      sourceText(plugin({ source: { kind: "folder", path: "/work/wc" }, revision: null })),
    ).toBe("/work/wc · 1.2.0");
  });

  it("shows why a plugin failed on its row", () => {
    const markup = rows([plugin({ status: "failed", error: "Needs Gomsoon 9.0.0 or newer." })]);
    // The reason takes the place of where it came from.
    expect(markup).not.toContain("plg-meta");
    expect(markup).toContain("Failed");
    expect(markup).toContain("Needs Gomsoon 9.0.0 or newer.");
  });

  it("marks only the plugins that are not running", () => {
    expect(statusBadge("running")).toBeNull();
    expect(statusBadge("off")?.text).toBe("Not running");
    expect(statusBadge("disabled")?.text).toBe("Off");
  });
});

describe("adding and updating", () => {
  const dialog = (pluginsOn: boolean, waiting = 0) =>
    renderToStaticMarkup(
      <InstallDialog
        pluginsOn={pluginsOn}
        waiting={waiting}
        onClose={() => {}}
        onInstalled={() => {}}
        onFailedUnseen={() => {}}
      />,
    );

  it("warns what installing means, and says when it also turns plugins on", () => {
    expect(dialog(true)).toContain("Install only code you trust.");
    expect(dialog(true)).not.toContain("turns plugins on");
    expect(dialog(false)).toContain("This also turns plugins on.");
    expect(dialog(false, 2)).toContain("including 2 already installed");
  });

  it("installs exactly the commit it showed", () => {
    const onApply = vi.fn();
    const view = UpdateProposal({
      check: { current: commit("a", "feat: first"), latest: commit("b", "feat: second") },
      disabled: false,
      onApply,
    });
    findButton(view, "Update to bbbbbbb").props.onClick();
    expect(onApply).toHaveBeenCalledWith("b".repeat(40));
  });

  it("says when there is nothing newer", () => {
    const markup = renderToStaticMarkup(
      <UpdateProposal
        check={{ current: commit("a", "feat: first"), latest: null }}
        disabled={false}
        onApply={() => {}}
      />,
    );
    expect(markup).toContain("This is the latest commit.");
  });

  it("lists the tools a plugin gives agents", () => {
    expect(renderToStaticMarkup(<PluginFacts plugin={plugin()} />)).toContain("count_words");
    expect(renderToStaticMarkup(<PluginFacts plugin={plugin({ tools: [] })} />)).toContain("None");
  });
});
