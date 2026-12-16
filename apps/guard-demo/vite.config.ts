import { defineConfig } from "vite";

export default defineConfig({
  // Relative asset paths so dist/ works from /ringstack/guard/ or any static host.
  base: "./",
  server: { port: 5182, strictPort: true },
  build: { target: "es2022", chunkSizeWarningLimit: 6000 },
});
