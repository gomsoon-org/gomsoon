import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { DOWNLOADS, LATEST } from "../src/data/site";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const files = readdirSync(DIST, { recursive: true, encoding: "utf8" });
const read = (file: string) => readFileSync(DIST + file, "utf8");
const pages = files.filter((file) => file.endsWith(".html"));
const texts = files.filter((file) => /\.(html|txt|xml|svg|css|js)$/.test(file));
const one = (html: string, pattern: RegExp) => pattern.exec(html)?.[1] ?? "";

/** Names the site must not mention, as hashes so that this file does not mention them either. */
const NAMES = new Set(["68a32dd6b2c35412", "e0c924608fdcda85"]);
const hash = (word: string) => createHash("sha256").update(word).digest("hex").slice(0, 16);

describe("the built site", () => {
  test.each(texts)("%s has no unwanted names, languages or paths", (file) => {
    const text = read(file);
    const words = new Set(text.toLowerCase().match(/[a-z]+/g));
    expect([...words].filter((word) => NAMES.has(hash(word)))).toEqual([]);
    expect(text).not.toMatch(/\p{Script=Hangul}/u);
    expect(text).not.toMatch(/\/Users\/|\/private\/tmp/);
  });

  test.each(pages)("%s has what search engines read", (file) => {
    const html = read(file);
    const title = one(html, /<title>([^<]*)<\/title>/);
    const description = one(html, /<meta name="description" content="([^"]*)"/);
    expect(title.length).toBeGreaterThan(10);
    expect(title.length).toBeLessThanOrEqual(60);
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html.match(/<img(?![^>]*\salt="[^"]+")[^>]*>/g)).toBeNull();
    const data = JSON.parse(one(html, /<script type="application\/ld\+json">([^<]*)<\/script>/));
    expect(data["@graph"].length).toBeGreaterThan(1);
    if (file === "404.html") return;
    expect(description.length).toBeGreaterThan(70);
    expect(description.length).toBeLessThanOrEqual(170);
    const path = file.replace(/index\.html$/, "");
    expect(html).toContain(`<link rel="canonical" href="https://gomsoon.com/${path}"`);
    expect(read("sitemap-0.xml")).toContain(`<loc>https://gomsoon.com/${path}</loc>`);
  });

  test.each([
    ["og.png", 1200, 630],
    ["icon-512.png", 512, 512],
    ["apple-touch-icon.png", 180, 180],
  ])("%s is a PNG of %i by %i", (file, width, height) => {
    const image = readFileSync(DIST + file);
    expect(image.toString("latin1", 1, 4)).toBe("PNG");
    expect([image.readUInt32BE(16), image.readUInt32BE(20)]).toEqual([width, height]);
  });

  test("titles and descriptions are different on every page", () => {
    for (const pattern of [/<title>([^<]*)</, /name="description" content="([^"]*)"/]) {
      expect(new Set(pages.map((page) => one(read(page), pattern))).size).toBe(pages.length);
    }
  });

  test.each(pages)("%s links only to things that exist", (file) => {
    const html = read(file);
    const missing = [...html.matchAll(/(?:href|src)="([^"]+)"/g)]
      .map((match) => match[1]!)
      .filter((url) => /^[/#]/.test(url))
      .filter((url) => {
        const [path, id] = url.split("#") as [string, string?];
        const target = path === "" ? file : path.endsWith("/") ? `${path.slice(1)}index.html` : path.slice(1);
        return !existsSync(DIST + target) || (id !== undefined && !read(target).includes(`id="${id}"`));
      });
    expect(missing).toEqual([]);
  });

  test("the download page links to the files of the newest release", () => {
    const html = read("download/index.html");
    const installers = [...html.matchAll(/href="([^"]+\.dmg)"/g)].map((match) => match[1]);
    expect(installers).toEqual([DOWNLOADS.appleSilicon]);
    expect(DOWNLOADS.appleSilicon).toMatch(/-arm64\.dmg$/);
    for (const url of Object.values(DOWNLOADS)) {
      expect(url).toContain(`/v${LATEST.version}/Gomsoon-${LATEST.version}-`);
      expect(html).toContain(`href="${url}"`);
    }
  });
});

describe("homepage and documentation", () => {
  test("links to the plugin marketplace from the main menu, footer and installation guide", () => {
    expect(read("index.html").match(/href="\/plugins\/"/g)?.length).toBeGreaterThanOrEqual(3);
    expect(read("docs/plugins/index.html")).toContain('href="/plugins/"');
    expect(read("llms.txt")).toContain("https://gomsoon.com/plugins/");
    const market = read("plugins/index.html");
    expect(market).toContain("Plugin marketplace");
    expect(market).toContain("plugin-submit.yml");
    expect(market).toContain("plugin-report.yml");
    expect(market).not.toContain("gomsoon://");
  });

  test("identifies the experimental feature and links setup and private account guides", () => {
    const home = read("index.html");
    expect(home).toContain("Experimental");
    expect(home).toContain("signaling server");
    expect(home).toContain('href="/docs/shared-projects/"');
    expect(home).toContain('href="/docs/accounts/"');
    expect(home).not.toContain("Go to bed");
    const guide = read("docs/shared-projects/index.html");
    expect(guide).toContain("Usage counts against the host’s plan");
    expect(guide).toContain("Existing and new members start without this permission");
    expect(guide).not.toContain("I trust this host");
  });

  test("every guide is reachable from the documentation menu", () => {
    const menu = read("docs/index.html");
    for (const file of pages.filter(path => path.startsWith("docs/"))) {
      expect(menu).toContain(`href="/${file.replace(/index\.html$/, "")}"`);
    }
    expect(read("llms.txt")).toContain("https://gomsoon.com/docs/");
  });
});

describe("user guides", () => {
  const guides = pages.filter(path => path.startsWith("docs/"));
  test.each(guides)("%s exposes the same topic in both menus and the text index", file => {
    const path = "/" + file.replace(/index\.html$/, "");
    const html = read(file);
    const topics = [...html.matchAll(/<div class="topics"[^>]*>(.*?)<\/div>/gs)];
    expect(topics).toHaveLength(2);
    for (const menu of topics) {
      expect(menu[1]).toContain(`href="${path}" aria-current="page"`);
      expect(menu[1]?.match(/aria-current="page"/g)).toHaveLength(1);
    }
    expect(read("llms.txt")).toContain(`](https://gomsoon.com${path})`);
    expect(html).toContain('<div class="body"');
  });

  test("keeps the original guide URLs and runnable examples", () => {
    for (const slug of ["accounts", "usage", "shared-projects", "agents", "chats", "android", "schedules", "plugins", "help"]) {
      expect(guides).toContain(`docs/${slug}/index.html`);
    }
    for (const slug of ["cli", "cli-chats", "plugin-quickstart", "worktree-config", "mcp"]) {
      expect(read(`docs/${slug}/index.html`)).toContain("<pre");
    }
  });
});
