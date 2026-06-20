import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The three -> three/webgpu alias must NOT apply under Vitest: three.webgpu's
// module-load code touches GPU globals (GPUShaderStage) that don't exist in
// Node, crashing pure-logic tests. Tests are backend-agnostic, so they keep the
// Node-friendly WebGL build.
const isTest = process.env.VITEST === "true";

export default defineConfig({
  // Rapier ships a WASM module; vite handles it, but pre-bundling the compat
  // package (which inlines WASM as base64) avoids dev-server hiccups.
  optimizeDeps: {
    include: ["@dimforge/rapier3d-compat"],
  },
  resolve: {
    // WebGPU migration (ADR-12): collapse to ONE three instance. Bare `three`
    // imports — app modules AND addons (BufferGeometryUtils, Sky) which import
    // "three" internally — resolve to the WebGPU build, so node lights/materials
    // share class identity with WebGPURenderer (the dual-instance breakage that
    // killed ?webgpu=1). `three/webgpu` and `three/tsl` are different specifiers,
    // unaffected. tsc is NOT affected by this alias — core types are identical
    // across the two @types/three entrypoints (same ../src/* declarations).
    alias: [
      { find: "@world-viewer", replacement: path.resolve(__dirname, "src/lib") },
      { find: "@world-viewer-app", replacement: path.resolve(__dirname, "src/app") },
      ...(isTest ? [] : [{ find: /^three$/, replacement: "three/webgpu" }]),
    ],
    dedupe: ["three"],
  },
  build: {
    target: "es2022",
  },
});
