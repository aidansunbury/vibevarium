import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const port = Number(process.env.PORT || 4101);
const host = process.env.HOST || "127.0.0.1";
const target = process.env.CONTROL_PLANE_TARGET || "http://127.0.0.1:4100";

/**
 * Browser document navigations to SPA routes that share a URL prefix with
 * control-plane JSON API endpoints must serve index.html instead of proxying
 * raw JSON back to the browser tab.
 */
const SPA_DOCUMENT_ROUTES = [
  /^\/apps\/[^/]+\/?$/,
  /^\/scaffold\/?$/,
  /^\/connections\/?$/,
];

export default defineConfig({
  plugins: [tailwindcss()],
  server: {
    host,
    port,
    strictPort: true,
    allowedHosts: [".localhost", "127.0.0.1"],
    proxy: {
      // Dev mode: the SPA calls the control plane's API through the Vite proxy.
      "^/(apps|directory|discover|scaffold|integrations|connections|grants|proxy|whoami|mcp|health|auth|events|platform|provisioning|previews|secrets|me|telemetry|otel|config-check|\\.well-known|deploys)(/|$)": {
        target,
        changeOrigin: false,
        bypass(req) {
          if (req.method !== "GET") return undefined;
          const accept = req.headers.accept ?? "";
          if (!accept.includes("text/html")) return undefined;
          const pathname = (req.url ?? "/").split("?")[0] ?? "/";
          if (SPA_DOCUMENT_ROUTES.some((pattern) => pattern.test(pathname))) {
            return "/index.html";
          }
          return undefined;
        },
      },
    },
  },
  build: {
    outDir: "dist",
  },
});
