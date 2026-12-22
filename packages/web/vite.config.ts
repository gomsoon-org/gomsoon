import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const daemonTarget =
  process.env["VITE_DAEMON_URL"] ??
  process.env["GOMSOON_DAEMON_URL"] ??
  "http://127.0.0.1:7420";

export default defineConfig({
  base: "./",
  plugins: [react()],
  server: {
    proxy: {
      "/api": {
        target: daemonTarget,
        changeOrigin: true,
      },
      "/healthz": {
        target: daemonTarget,
        changeOrigin: true,
      },
      "/ws": {
        target: daemonTarget,
        ws: true,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
