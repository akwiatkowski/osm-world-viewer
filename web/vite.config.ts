import { defineConfig } from "vite";

export default defineConfig({
  // Rapier ships a WASM module; vite handles it, but pre-bundling the compat
  // package (which inlines WASM as base64) avoids dev-server hiccups.
  optimizeDeps: {
    include: ["@dimforge/rapier3d-compat"],
  },
  build: {
    target: "es2022",
  },
});
