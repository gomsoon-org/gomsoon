/** The issues are made up; a real plugin would read them from where the team keeps them. */
import type { PluginEntry } from "@gomsoon/plugin-sdk";

const ISSUES = [
  { id: "41", title: "Export fails for empty lists", label: "bug", body: "Exporting a list with no rows shows an error instead of an empty file.\n\n- Open a new list\n- Choose Export" },
  { id: "38", title: "Add a dark mode toggle", label: "feature", body: "The settings page should let the reader pick light or dark." },
  { id: "35", title: "Document the config file", label: "docs", body: "List every key of the config file, with its default." },
];

interface Settings {
  workspaceId?: string;
  model?: string;
}

export default ((gomsoon) => {
  const settings = async () => (await gomsoon.storage.get<Settings>("settings")) ?? {};

  gomsoon.requests.handle("issues", () => ISSUES);
  gomsoon.requests.handle("settings", async () => ({
    ...(await settings()),
    workspaces: await gomsoon.workspaces.list(),
    models: (await gomsoon.providers.list()).find((provider) => provider.id === "claude")?.models ?? [],
  }));
  gomsoon.requests.handle("save", async (input) => {
    const { workspaceId, model } = input as Settings;
    await gomsoon.storage.set("settings", { workspaceId, model });
    gomsoon.publish("saved");
  });
  gomsoon.requests.handle("start", async (input) => {
    const issue = ISSUES.find((entry) => entry.id === (input as { id: string }).id);
    if (!issue) throw new Error("That issue is gone");
    const saved = await settings();
    const workspaceId = saved.workspaceId || (await gomsoon.workspaces.list())[0]?.id;
    if (!workspaceId) throw new Error("Add a project to Gomsoon first");
    const agent = await gomsoon.agents.start({
      workspaceId,
      title: `#${issue.id} ${issue.title}`,
      prompt: `Look into issue #${issue.id}: ${issue.title}\n\n${issue.body}`,
      ...(saved.model ? { model: saved.model } : {}),
      mode: "ask",
    });
    return { agentId: agent.id };
  });
}) satisfies PluginEntry;
