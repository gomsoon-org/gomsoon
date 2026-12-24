import type { App, AppEntry } from "@gomsoon/plugin-sdk/app";
import { useState, useSyncExternalStore } from "react";

interface Issue {
  id: string;
  title: string;
  label: string;
  body: string;
}

/** What is picked, kept outside the screen so that the command can act on it. */
function createChoice() {
  let id: string | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => id,
    set(next: string | null) {
      id = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export default ((app: App) => {
  const { Button, Chips, Heading, List, ListDetail, Markdown, Notice, Select, Stack, Text, TextField } = app.ui;
  const picked = createChoice();

  async function start(id: string) {
    const { agentId } = await app.request<{ agentId: string }>("start", { id });
    app.openChat(agentId);
  }

  function Issues() {
    const issues = app.useRequest<Issue[]>("issues");
    const [query, setQuery] = useState("");
    const [label, setLabel] = useState("all");
    const id = useSyncExternalStore(picked.subscribe, picked.get);
    if (issues.error) {
      return (
        <Notice error title="Could not read the issues">
          <Text>{issues.error}</Text>
          <Button onPress={issues.reload}>Try again</Button>
        </Notice>
      );
    }
    const all = issues.data ?? [];
    const shown = all.filter(
      (issue) =>
        (label === "all" || issue.label === label) && issue.title.toLowerCase().includes(query.trim().toLowerCase()),
    );
    const issue = all.find((entry) => entry.id === id);
    return (
      <ListDetail
        onBack={() => picked.set(null)}
        list={
          <>
            <TextField label="Search issues" hideLabel placeholder="Search issues" value={query} onChange={setQuery} />
            <Chips
              label="Label"
              value={label}
              onChange={setLabel}
              options={[
                { value: "all", label: `Open ${all.length}` },
                ...[...new Set(all.map((entry) => entry.label))].map((value) => ({ value, label: value })),
              ]}
            />
            {issues.loading && !issues.data ? <Text muted>Loading…</Text> : null}
            <List
              label="Issues"
              selected={id}
              onSelect={picked.set}
              items={shown.map((entry) => ({ id: entry.id, title: `#${entry.id} ${entry.title}`, detail: entry.label }))}
            />
          </>
        }
        detail={
          issue ? (
            <Stack gap={12}>
              <Heading>
                #{issue.id} {issue.title}
              </Heading>
              <Markdown text={issue.body} />
              <Button variant="primary" onPress={() => start(issue.id)}>
                Start an agent on this issue
              </Button>
            </Stack>
          ) : null
        }
      />
    );
  }

  function Settings() {
    const saved = app.useRequest<{
      workspaceId?: string;
      model?: string;
      workspaces: Array<{ id: string; name: string }>;
      models: Array<{ id: string; name: string }>;
    }>("settings", null, { refreshOn: ["saved"] });
    if (!saved.data) return <Text muted>{saved.error ?? "Loading…"}</Text>;
    const { workspaceId = "", model = "", workspaces, models } = saved.data;
    const save = (change: { workspaceId?: string; model?: string }) =>
      app.request("save", { workspaceId, model, ...change });
    return (
      <Stack gap={12}>
        <Select
          label="Project to start agents in"
          value={workspaceId}
          onChange={(value) => void save({ workspaceId: value })}
          options={[
            { value: "", label: "The first project" },
            ...workspaces.map((entry) => ({ value: entry.id, label: entry.name })),
          ]}
        />
        <Select
          label="Claude model"
          value={model}
          onChange={(value) => void save({ model: value })}
          options={[{ value: "", label: "Default" }, ...models.map((entry) => ({ value: entry.id, label: entry.name }))]}
        />
      </Stack>
    );
  }

  app.screens.add({ id: "issues", title: "Issues", component: Issues });
  app.settings.add(Settings);
  app.commands.add({
    id: "open",
    title: "Open issues",
    shortcut: "Mod+Shift+I",
    run: () => app.openScreen("issues"),
  });
  app.commands.add({
    id: "start",
    title: "Start an agent on the selected issue",
    shortcut: "Mod+Enter",
    screen: "issues",
    run: async () => {
      const id = picked.get();
      if (!id) return app.toast("Pick an issue first");
      await start(id);
    },
  });
}) satisfies AppEntry;
