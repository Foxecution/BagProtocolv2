import { defineConfig } from "vite";
export default defineConfig({
  base: "./",
  build: { chunkSizeWarningLimit: 2000 },
  // packages/stellar-bridge is outside this workspace and has to use the same copy.
  resolve: { dedupe: ["@stellar/stellar-sdk"] },
});
