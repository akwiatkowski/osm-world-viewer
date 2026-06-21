import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const isTest = process.env.VITEST === "true";

export default defineConfig({
  optimizeDeps: {
    include: ["@dimforge/rapier3d-compat"],
  },
  resolve: {
    alias: [
      { find: "@world-viewer", replacement: path.resolve(__dirname, "../../src") },
      { find: "@world-viewer-app", replacement: path.resolve(__dirname, "src") },
      ...(isTest ? [] : [{ find: /^three$/, replacement: "three/webgpu" }]),
    ],
    dedupe: ["three"],
  },
  build: {
    target: "es2022",
    outDir: "dist",
  },
  publicDir: "public",
});
