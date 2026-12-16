import { defineConfig } from "vite";

// The escrow desk API (pnpm --filter @ringstack/milestone-escrow-client desk) holds every party's key and
// listens on localhost; the UI talks only to its own origin and Vite forwards /api to it.
const api = process.env["DESK_API"] ?? "http://127.0.0.1:4300";

export default defineConfig({
  server: { port: 5183, strictPort: true, proxy: { "/api": api } },
  preview: { port: 5183, strictPort: true, proxy: { "/api": api } },
  build: { target: "es2022" },
});
