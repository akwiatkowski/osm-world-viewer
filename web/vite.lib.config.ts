import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import dts from "vite-plugin-dts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Library build configuration.
 *
 * Builds only `src/lib/index.ts` as an ESM bundle with type declarations.
 * `three` and `@dimforge/rapier3d-compat` are external peer dependencies —
 * hosts must provide them. The app-specific three -> three/webgpu alias is
 * intentionally NOT applied here; the library source imports `three` for
 * scene/materials and `three/webgpu` for the renderer. Hosts that want the
 * WebGPU renderer must alias `three` to `three/webgpu` in their own bundler
 * (see ADR-12 / the app vite.config.ts).
 */
export default defineConfig({
  plugins: [
    dts({
      insertTypesEntry: true,
      include: ["src/lib/**/*.ts"],
      exclude: ["src/lib/**/*.test.ts", "src/app/**/*"],
    }),
  ],
  resolve: {
    alias: [
      { find: "@world-viewer", replacement: path.resolve(__dirname, "src/lib") },
      { find: "@world-viewer-app", replacement: path.resolve(__dirname, "src/app") },
    ],
  },
  build: {
    target: "es2022",
    lib: {
      entry: path.resolve(__dirname, "src/lib/index.ts"),
      name: "WorldViewer",
      formats: ["es"],
      fileName: "world-viewer",
    },
    rollupOptions: {
      external: ["three", "three/webgpu", "three/tsl", "@dimforge/rapier3d-compat"],
      output: {
        globals: {
          three: "THREE",
        },
      },
    },
  },
});
