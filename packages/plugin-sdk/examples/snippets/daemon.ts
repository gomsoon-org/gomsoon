import type { PluginEntry } from "@gomsoon/plugin-sdk";

const SNIPPETS = [
  { id: "review", set: "code", title: "Review checklist", text: "- Does a test fail without the change?\n- Are errors shown to the user?\n- Is anything left that nothing uses?" },
  { id: "commit", set: "code", title: "Commit message rules", text: "Use `type(scope): summary`, in the imperative, under 72 characters." },
  { id: "reply", set: "writing", title: "Short reply style", text: "Answer first, in two sentences. Then the details, if asked." },
];

export default ((gomsoon) => {
  const chosen = async () => (await gomsoon.storage.get<string>("set")) ?? "code";

  gomsoon.requests.handle("set", chosen);
  gomsoon.requests.handle("choose", async (input) => {
    await gomsoon.storage.set("set", (input as { set: string }).set);
    gomsoon.publish("chosen");
  });
  gomsoon.requests.handle("search", async (input) => {
    const set = await chosen();
    const query = String((input as { query: string }).query).toLowerCase();
    return SNIPPETS.filter((entry) => entry.set === set && entry.title.toLowerCase().includes(query)).map(
      ({ id, title, text }) => ({ id, title, detail: text.split("\n")[0] }),
    );
  });
  gomsoon.requests.handle("read", (input) => {
    const snippet = SNIPPETS.find((entry) => entry.id === (input as { id: string }).id);
    if (!snippet) throw new Error("That snippet is gone");
    return { name: `${snippet.id}.md`, text: `# ${snippet.title}\n\n${snippet.text}\n` };
  });
}) satisfies PluginEntry;
