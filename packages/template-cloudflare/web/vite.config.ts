import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { defineConfig } from "vite";

// The built SPA is served by the same Worker that hosts the API: asset
// requests hit Cloudflare's asset layer, and API/auth paths are routed
// worker-first (see `assets.runWorkerFirst` in src/AppWorker.ts).
// In dev, `alchemy dev` runs the Worker on :1337 (workerd + D1)
// and vite proxies the API paths to it.
const apiProxyTarget = process.env.APP_API_ORIGIN ?? "http://localhost:1337";

const apiPaths = [
  "/mcp",
  "/whoami",
  "/auth",
  "/health",
  "/d1-health",
  "/hooks",
];

export default defineConfig({
  plugins: [tanstackRouter({ target: "react", autoCodeSplitting: true }), react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: Object.fromEntries(apiPaths.map((path) => [path, apiProxyTarget])),
  },
  build: {
    outDir: "dist",
    sourcemap: true,
  },
});
