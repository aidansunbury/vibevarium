import { plugin as htmlServer } from "effect/ui/html/HtmlServerVite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [htmlServer({ entry: "/src/server.ts" })],
  build: {
    outDir: "dist",
  },
  environments: {
    ssr: {
      build: {
        // Vite 7.3 reads rollupOptions; HtmlServerVite supplies rolldownOptions.
        ssr: true,
        rollupOptions: {
          input: { index: "virtual:effect/ui/server" },
        },
      },
    },
  },
});
