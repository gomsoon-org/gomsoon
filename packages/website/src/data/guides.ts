import type { MarkdownInstance } from "astro";

interface Metadata {
  title: string;
  intro: string;
  order: number;
}

const groups = [
  "Getting started", "Projects", "Accounts", "Chats", "Agents", "Shared projects",
  "Devices", "Automation", "Plugins", "Reference", "Recipes", "Privacy", "Help",
];
const pages = import.meta.glob<MarkdownInstance<Metadata>>("../guides/*.md", { eager: true });

export const guides = Object.entries(pages).map(([path, page]) => {
  const name = path.split("/").pop()!.replace(/\.md$/, "");
  const group = groups[Math.floor(page.frontmatter.order / 10) - 1];
  if (!group) throw new Error("Unknown documentation group for " + path);
  return {
    ...page.frontmatter,
    group,
    slug: name === "index" ? "" : name,
    Content: page.Content,
    headings: page.getHeadings().filter(({depth}) => depth === 2),
  };
}).sort((a, b) => a.order - b.order);

export const guidePath = (slug: string) => slug ? `/docs/${slug}/` : "/docs/";
