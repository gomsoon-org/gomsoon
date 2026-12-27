import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { DeleteChatDialog } from "./DeleteChatDialog";

const props = { title: "Update README", onClose() {}, onConfirm: async () => {} };

it("defaults to keeping the verified original folder on each open", () => {
  for (const folder of ["/Documents/Gomsoon/2026-12-26/First", "/second"]) {
    const html = renderToStaticMarkup(<DeleteChatDialog {...props} folder={folder} />);
    expect(html).toContain(folder);
    expect(html.match(/type="radio"/g)).toHaveLength(2);
    expect(html).toMatch(/checked=""[^>]*\/>Keep this folder/);
    expect(html).toContain("Move this folder to Trash");
    expect(html).toContain("All files will stay");
    expect(html).toContain("Cancel");
  }
});

it("offers no file action for protected folders or imported chats", () => {
  const html = renderToStaticMarkup(<DeleteChatDialog {...props} folder={null} />);
  expect(html).not.toContain("radio");
  expect(html).not.toContain("Original folder");
  expect(html).not.toContain("Trash");
});
