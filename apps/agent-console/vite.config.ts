import { defineConfig } from "vite";

// The console API (pnpm --filter @ringstack/agent-mcp console) holds the agent's wallet key and listens on
// localhost; the UI talks only to its own origin and Vite forwards /api to it.
const api = process.env["CONSOLE_API"] ?? "http://127.0.0.1:4200";

export default defineConfig({
  server: { port: 5181, strictPort: true, proxy: { "/api": api } },
  preview: { port: 5181, strictPort: true, proxy: { "/api": api } },
  build: { target: "es2022" },
});
