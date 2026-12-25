import sitemap from "@astrojs/sitemap";
import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://gomsoon.com",
  trailingSlash: "always",
  integrations: [sitemap()],
  build: { inlineStylesheets: "always" },
  image: { layout: "constrained" },
});
