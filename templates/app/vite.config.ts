import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

// The built SPA is served by the same Worker that hosts the API: asset
// requests hit Cloudflare's asset layer, and API paths are routed worker-first
// (see `workerFirstPaths` in src/server/worker.ts).
// In dev, `alchemy dev` runs the Worker on :1337 (workerd + D1) and Vite
// proxies API paths to it.
const apiProxyTarget = process.env.APP_API_ORIGIN ?? "http://localhost:1337";

const apiPaths = [
  "/mcp",
  "/whoami",
  "/_vibevarium",
  "/health",
  "/d1-health",
  "/hooks",
];

export default defineConfig({
  plugins: [tailwindcss()],
  resolve: {
    alias: [
      {
        find: "@vibevarium/ui/styles.css",
        replacement: fileURLToPath(new URL("./src/web/ui/styles/globals.css", import.meta.url)),
      },
      {
        find: /^@vibevarium\/ui\/(.*)$/,
        replacement: `${fileURLToPath(new URL("./src/web/ui", import.meta.url))}/$1`,
      },
    ],
  },
  server: {
    port: 5173,
    proxy: Object.fromEntries(apiPaths.map((path) => [path, apiProxyTarget])),
  },
  build: {
    outDir: "dist/web",
    emptyOutDir: true,
    sourcemap: true,
  },
});
