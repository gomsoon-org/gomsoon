import { cp } from "node:fs/promises";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const daemonTarget =
  process.env["VITE_DAEMON_URL"] ??
  process.env["GOMSOON_DAEMON_URL"] ??
  "http://127.0.0.1:7420";

export default defineConfig({
  base: "./",
  plugins: [react(), {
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
