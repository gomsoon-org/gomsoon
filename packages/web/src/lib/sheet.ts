import { MAX_ATTACHMENT_BYTES } from "@gomsoon/protocol";
import { z } from "zod";

export type Option = { key: string; label: string; description: string };
export type Screen = { name: string; images: Record<string, string>; pick: boolean; current?: string };
export type Question = {
  id: string;
  title: string;
  body: string;
  options: Option[];
  screens: Screen[];
  recommendation: string;
};
export type Sheet = { title: string; questions: Question[] };
export type Values = Record<string, { choices: string[]; note: string; sent?: boolean }>;

const metadata = z.array(z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  hasOptions: z.boolean(),
  screens: z.array(z.string().max(256)).max(32),
})).min(1).max(100);

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Invalid answer sheet");
}

function text(node: Element | null | undefined, limit = 4096): string {
  const value = node?.textContent?.trim() ?? "";
  check(value.length <= limit);
  return value;
}

function image(node: Element): string {
  const src = node.getAttribute("src") ?? "";
  const header = /^data:image\/(png|jpeg|gif|webp);base64,/.exec(src);
  check(header);
  const data = src.slice(header[0].length);
  check(data.length >= 16 && data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(data));
  const prefix = atob(data.slice(0, 16));
  check(
    (header[1] === "png" && prefix.startsWith("\x89PNG\r\n\x1a\n")) ||
    (header[1] === "jpeg" && prefix.startsWith("\xff\xd8\xff")) ||
    (header[1] === "gif" && /^GIF8[79]a/.test(prefix)) ||
    (header[1] === "webp" && prefix.startsWith("RIFF") && prefix.slice(8) === "WEBP")
  );
  return src;
}

function question(section: Element, meta: z.infer<typeof metadata>[number]): Question {
  const { id, hasOptions, screens: names } = meta;
  check(!Object.hasOwn(Object.prototype, id) && section.id === "q-" + id);
  const heading = section.querySelector(":scope > h2");
  const marker = heading?.querySelector(".id");
  check(marker && text(marker) === id);
  marker.remove();
  check(section.querySelector("textarea.memo")?.getAttribute("data-q") === id);
  const body = section.querySelector(":scope > .body");
  check(body);
  for (const br of body.querySelectorAll("br")) br.replaceWith("\n");
  for (const item of body.querySelectorAll("li")) item.prepend("- ");
  for (const block of body.querySelectorAll("p, li, ul")) block.append("\n");

  const rows = section.querySelectorAll(":scope > .legend > li, :scope > .options > button.option");
  check(rows.length <= 32 && (rows.length > 0) === hasOptions);
  const keys = new Set<string>();
  const options = Array.from(rows, (row) => {
    const key = text(row.querySelector(".key"), 64);
    check(key && !keys.has(key) && !Object.hasOwn(Object.prototype, key));
    keys.add(key);
    if (row.matches(".option")) {
      check(!names.length && row.getAttribute("data-q") === id && row.getAttribute("data-key") === key);
    } else check(names.length);
    const badge = row.querySelector(".badge");
    badge?.remove();
    return {
      key,
      label: [text(row.querySelector(".label, div > strong")), text(badge)].filter(Boolean).join(" "),
      description: text(row.querySelector(".desc")),
    };
  });

  const screens: Screen[] = [];
  const notes = [text(section.querySelector(".noshot")), text(body, 65536)];
  for (const figure of section.querySelectorAll(":scope > figure")) {
    const name = text(figure.querySelector("figcaption"));
    const img = figure.querySelector("img");
    if (img) screens.push({ name, pick: false, current: image(img), images: {} });
    else notes.push(name);
  }
  const groups = section.querySelectorAll(":scope > .screen");
  check(groups.length + screens.length <= 32 && Boolean(groups.length) === Boolean(names.length));
  const seen = new Set<string>();
  let slot = 0;
  for (const group of groups) {
    const name = group.getAttribute("data-name") ?? "";
    check(name.length <= 256 && !seen.has(name) && (groups.length === 1 || name.trim()));
    seen.add(name);
    const pick = Boolean(group.querySelector("button.pick"));
    if (pick) check(names[slot] === name);
    const cells = group.querySelectorAll(".row > .cell");
    check(options.length && cells.length === options.length);
    const images: Record<string, string> = {};
    cells.forEach((cell, index) => {
      const key = options[index]!.key;
      check(text(cell.querySelector(".key")) === key);
      const button = cell.querySelector("button.pick");
      if (pick) {
        check(button?.getAttribute("data-q") === id && button.getAttribute("data-key") === key &&
          button.getAttribute("data-screen") === String(slot));
      }
      const img = cell.querySelector("img");
      if (img) images[key] = image(img);
      else check(cell.querySelector(".none"));
    });
    const current = group.querySelector(".now img");
    screens.push({ name, images, pick, ...(current && { current: image(current) }) });
    if (pick) slot++;
  }
  check(slot === names.length);
  return {
    id, title: text(heading), body: notes.filter(Boolean).join("\n\n"),
    options, screens, recommendation: text(section.querySelector(":scope > .rec")),
  };
}

/** Read a generated page as data. Never mount the fragment or execute the page's scripts. */
function parse(html: string, marker: string, read: (root: DocumentFragment) => Sheet): Sheet | null {
  if (html.length > MAX_ATTACHMENT_BYTES || !html.includes(marker)) return null;
  // Bound DOM work separately from the image payload. A small tag can allocate a large node.
  let tags = 0;
  for (let i = html.indexOf("<"); i !== -1; i = html.indexOf("<", i + 1)) {
    if (++tags > 100_000) return null;
  }
  try {
    // Template contents live in an inert document, including img, iframe and custom elements.
    const template = document.createElement("template");
    template.innerHTML = html;
    return read(template.content);
  } catch {
    return null;
  }
}

export function parseSheet(html: string): Sheet | null {
  return parse(html, "sheet-data", (root) => {
    const data = root.querySelector('script#sheet-data[type="application/json"]');
    check(data && root.querySelectorAll("#sheet-data").length === 1);
    const meta = metadata.parse(JSON.parse(text(data, 1024 * 1024)));
    const sections = root.querySelectorAll("main > section.q");
    check(sections.length === meta.length && new Set(meta.map((q) => q.id)).size === meta.length);
    const title = text(root.querySelector("main > h1"));
    check(title);
    return { title, questions: meta.map((q, i) => question(sections[i]!, q)) };
  });
}

/** The choices in a report page, which stays on screen as it is and only shares its answers. */
export function parseReport(html: string): Sheet | null {
  return parse(html, "data-session", (root) => {
    const main = root.querySelector("main[data-session]");
    const buttons = root.querySelectorAll("button[data-d][data-o]");
    check(main && buttons.length && buttons.length <= 3200);
    const questions = new Map<string, Option[]>();
    for (const button of buttons) {
      const id = button.getAttribute("data-d")!;
      const key = button.getAttribute("data-o")!;
      check(/^[A-Za-z0-9_-]{1,64}$/.test(id) && !Object.hasOwn(Object.prototype, id));
      // The draft holds one line per answer, so that is all an option may be.
      check(key && key.length <= 256 && key === key.trim() && !/[\r\n]/.test(key) && !key.startsWith("Note: "));
      const options = questions.get(id) ?? [];
      if (!options.some((option) => option.key === key)) options.push({ key, label: key, description: "" });
      questions.set(id, options);
    }
    return {
      title: main.getAttribute("data-session")!,
      questions: Array.from(questions, ([id, options]) =>
        ({ id, title: "", body: "", options, screens: [], recommendation: "" })),
    };
  });
}
