import { defineConfig } from "vite";
export default defineConfig({
  base: "./",
  build: { chunkSizeWarningLimit: 2000, rollupOptions: { input: ["index.html", "quantum.html"] } },
});
