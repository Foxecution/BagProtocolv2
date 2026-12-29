import { defineConfig } from "vite";
export default defineConfig({
  base: "./",
  build: { chunkSizeWarningLimit: 2000, rollupOptions: { input: ["index.html", "quantum.html"] } },
  // packages/stellar-bridge is outside this workspace and has to use the same copy.
  resolve: { dedupe: ["@stellar/stellar-sdk"] },
});
