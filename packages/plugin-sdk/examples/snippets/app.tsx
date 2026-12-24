import type { App, AppEntry, AttachmentChoice } from "@gomsoon/plugin-sdk/app";

export default ((app: App) => {
  const { Select } = app.ui;

  /** Which of the two sets the attach button offers. */
  function SnippetSet() {
    const set = app.useRequest<string>("set", null, { refreshOn: ["chosen"] });
    return (
      <Select
        label="Snippet set"
        hideLabel
        value={set.data ?? "code"}
        onChange={(value) => void app.request("choose", { set: value })}
        options={[
          { value: "code", label: "Snippets: code" },
          { value: "writing", label: "Snippets: writing" },
        ]}
      />
    );
  }

  app.composer.addControl(SnippetSet);
  app.composer.addAttachmentSource({
    id: "saved",
    title: "Saved snippet",
    search: (query) => app.request<AttachmentChoice[]>("search", { query }),
    read: (id) => app.request<{ name: string; text: string }>("read", { id }),
  });
}) satisfies AppEntry;
