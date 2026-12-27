import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

// Every build gets an id. It is baked into the app and written to dist/build.json, which the Worker reads
// to answer /api/version, so open tabs and shells reload themselves after a deploy.
declare const process: { env: Record<string, string | undefined> };
const BUILD = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14) + "-" + Math.random().toString(36).slice(2, 6);
const buildJson = (): Plugin => ({
  name: "build-json",
  generateBundle() { this.emitFile({ type: "asset", fileName: "build.json", source: JSON.stringify({ build: BUILD }) }); },
});

export default defineConfig({
  plugins: [react(), buildJson()],
  define: { __BUILD_ID__: JSON.stringify(BUILD) },
  // The encryption code is shared with the CLI (../cli/e2ee*.mjs); its libraries come from this folder's packages.
  resolve: { dedupe: ["@noble/ciphers", "@noble/hashes", "@noble/post-quantum", "@noble/curves"] },
  server: { proxy: { "/api": process.env.API || "http://localhost:8787", "/d": { target: process.env.API || "http://localhost:8787", ws: true } } },
});
