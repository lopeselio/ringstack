import { defineConfig } from "vite";

// The desk API (pnpm --filter @ringstack/payroll desk) holds the treasury key and listens on localhost;
// the UI talks only to its own origin and Vite forwards /api to it.
const api = process.env["DESK_API"] ?? "http://127.0.0.1:4100";

export default defineConfig({
  server: { port: 5180, strictPort: true, proxy: { "/api": api } },
  preview: { port: 5180, strictPort: true, proxy: { "/api": api } },
  build: { target: "es2022" },
});
