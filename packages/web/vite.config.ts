import { cp, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build as viteBuild, defineConfig, type Plugin } from "vite";

const webRoot = path.dirname(fileURLToPath(import.meta.url));
const GUEST_VIRTUAL_ID = "virtual:gomsoon-plugin-sandbox-guest";
const GUEST_RESOLVED_ID = `\0${GUEST_VIRTUAL_ID}`;
const GUEST_ENTRY = path.resolve(webRoot, "src/plugins/app/sandbox-guest-entry.tsx");
const GUEST_BASE_CSS = path.resolve(webRoot, "src/plugins/app/sandbox-guest.css");
const APP_CSS = path.resolve(webRoot, "src/plugins/app/app.css");

function pluginSandboxGuest(): Plugin {
  let cached: Promise<{ script: string; styles: string }> | null = null;
  const compileGuest = async (): Promise<{ script: string; styles: string }> => {
    const [result, rawAppCss, rawBaseCss] = await Promise.all([
      viteBuild({
        configFile: false,
        mode: "production",
        root: webRoot,
        plugins: [],
        esbuild: { jsx: "automatic", jsxDev: false },
        define: { "process.env.NODE_ENV": '"production"' },
        logLevel: "silent",
        build: {
          write: false,
          minify: true,
          sourcemap: false,
          lib: {
            entry: GUEST_ENTRY,
            formats: ["iife"],
            name: "__GomsoonPluginSandboxGuest",
            fileName: () => "guest.js",
          },
          rollupOptions: {
            output: {
              inlineDynamicImports: true,
            },
          },
        },
      }),
      readFile(APP_CSS, "utf8"),
      readFile(GUEST_BASE_CSS, "utf8"),
    ]);
    const output = Array.isArray(result) ? result[0] : result;
    if (!output || !("output" in output)) throw new Error("Failed to bundle plugin sandbox guest");
    const chunk = output.output.find((item) => item.type === "chunk");
    if (!chunk || chunk.type !== "chunk") throw new Error("Missing plugin sandbox guest chunk");
    const strippedAppCss = rawAppCss.replace(/@media\s*\((?:min|max)-width:[^)]+\)\s*\{[\s\S]*?\n\}\s*/g, "");
    return { script: chunk.code, styles: `${strippedAppCss}\n${rawBaseCss}` };
  };

  return {
    name: "gomsoon-plugin-sandbox-guest",
    resolveId(id) {
      if (id === GUEST_VIRTUAL_ID) return GUEST_RESOLVED_ID;
      return null;
    },
    async load(id) {
      if (id !== GUEST_RESOLVED_ID) return null;
      cached ??= compileGuest().catch((error) => {
        cached = null;
        throw error;
      });
      const { script, styles } = await cached;
      return `export const guestScript = ${JSON.stringify(script)};\nexport const guestStyles = ${JSON.stringify(styles)};\nexport default guestScript;`;
    },
    handleHotUpdate({ file, server }) {
      if (file.includes("plugins/app/")) {
        cached = null;
        const mod = server.moduleGraph.getModuleById(GUEST_RESOLVED_ID);
        if (mod) server.moduleGraph.invalidateModule(mod);
      }
    },
  };
}

const daemonTarget =
  process.env["VITE_DAEMON_URL"] ??
  process.env["GOMSOON_DAEMON_URL"] ??
  "http://127.0.0.1:7420";

export default defineConfig({
  base: "./",
  plugins: [react(), pluginSandboxGuest(), {
    name: "offline-pdf-assets",
    async writeBundle({ dir }) {
      if (!dir) return;
      for (const folder of ["cmaps", "standard_fonts", "wasm"]) {
        await cp(`node_modules/pdfjs-dist/${folder}`, `${dir}/pdf-assets/${folder}`, { recursive: true });
      }
    },
  }],
  server: {
    proxy: {
      "/api": {
        target: daemonTarget,
      },
      "/healthz": {
        target: daemonTarget,
      },
      "/ws": {
        target: daemonTarget,
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
