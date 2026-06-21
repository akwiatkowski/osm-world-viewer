# Architecture Decision Records

## ADR-1: Three.js over Babylon.js / Godot web export (2026-06-13)
- **Context**: v2 targets the browser; v1 used Godot 4 desktop.
- **Decision**: Three.js + Vite + TypeScript.
- **Alternatives**: Babylon.js (more engine-like, built-in collision camera) —
  smaller ecosystem; Godot web export — heavy WASM payload, slow iteration.
- **Consequences**: we own the character controller and effects pipeline
  (added Rapier + pmndrs postprocessing), in exchange for full control over
  procedural geometry and the largest web-3D ecosystem.

## ADR-2: Python extracts semantics, TypeScript builds geometry (2026-06-13)
- **Context**: v1 built meshes in Python (trimesh → .glb), flat vertex colors only.
- **Decision**: extractor outputs `world.json` (footprints, polylines, tags,
  heightmap); all meshes/materials are built at runtime in TS.
- **Alternatives**: reuse v1's .glb pipeline (no PBR/instancing control);
  Overpass API (online, rate-limited, ignores local data).
- **Consequences**: realistic materials, instancing, deterministic seeded
  variation; world.json stays small (~0.5 MB for 600 m); extraction step
  required per location change (CLI, seconds).

## ADR-3: Rapier kinematic character controller (2026-06-13)
- **Context**: walkable FPS needs slopes, stairs/curbs, wall collision.
- **Decision**: @dimforge/rapier3d-compat, capsule + KinematicCharacterController,
  static trimesh colliders for terrain + buildings, cylinders for trees.
- **Alternatives**: hand-rolled raycast controller (subtle failure modes),
  full dynamic rigid body (jittery on steps).
- **Consequences**: +1.5 MB WASM; robust autostep/snap-to-ground for free.

## ADR-4: postprocessing pinned to exactly 6.37.0 (2026-06-13)
- **Context**: 6.39.1 introduced a "stable depth" blit; with three r170 the
  cloned DepthTexture shares its GL source, so the blit reads and writes the
  same image → GL_INVALID_OPERATION every frame.
- **Decision**: pin `"postprocessing": "6.37.0"` (pre-regression).
- **Consequences**: revisit when upstream fixes the clone; don't bump
  carelessly — the error only shows in the JS console, rendering still works.

## ADR-5: normal maps from parallel height canvases, not albedo luminance (2026-06-13)
- **Context**: building textures needed surface relief (plaster grain, tile
  rows); deriving height from albedo brightness is the usual cheap trick.
- **Decision**: each texture function draws a second grayscale height canvas
  in the same pass (same RNG, same Path2D shapes), converted to a tangent-space
  normal map via wrapped central differences.
- **Alternatives**: luminance-as-height — fails on brick, where bright mortar
  must be *recessed*; real normal-map assets — breaks the zero-download rule.
- **Consequences**: ~2x canvas drawing code per material, pixel-perfect
  alignment, physically sensible relief per material.

## ADR-6: stream beds carve relative depth, ponds carve to a level (2026-06-13)
- **Context**: ponds carve to a single water level (lowest ring vertex);
  streams flow downhill so one level cannot work.
- **Decision**: lower terrain by a width-scaled depth along the waterway
  polyline (full depth inside the mapped width, smoothstep falloff over 3 m);
  the water ribbon rides a fixed 0.25 m above the carved bed.
- **Alternatives**: per-segment water levels (stair-stepped surface);
  no carving with a sunken ribbon (water half-buried in flat ground — v1 look).
- **Consequences**: walkable channels (collider follows the carve); riverside
  `natural=water` polygons spanning sloped banks still flood to their lowest
  vertex — pre-existing pond behavior, noted for later.

## ADR-7: seasonal nature via runtime uniforms + material.color, not rebuild (2026-06-13)
- **Context**: the N key cycled the season for the sun (declination) only;
  nature stayed summer-green. Vegetation/terrain geometry is built once at
  load, but seasons must switch live on a key press.
- **Decision**: a single `season.ts` maps each season to appearance params
  (snow 0..1, ground tint, deciduous color, grass color, grass-hidden).
  terrain/vegetation/water expose `setSeason()` that only touches a shared
  `uSnow` uniform and `material.color` — instant, allocation-free. Per-instance
  canopy/grass colors became near-white brightness jitter that *multiplies*
  over the season `material.color`, so one color swap recolors every instance.
  Snow is a fragment mix toward cool-white: uniform on the flat lowland ground,
  masked by object-space `normal.y` on canopies (trees only spin about Y, so
  local up ≈ world up). Conifers stay evergreen; ponds freeze (ADR-shared with
  water material tweaks). Deciduous winter canopies go bare-brown under snow.
- **Alternatives**: rebuild meshes on season change (multi-ms hitch, more code);
  absolute per-instance colors recomputed each switch (loses the one-swap win).
- **Consequences**: season switch is one uniform + a few `Color.copy` calls.
  Per-instance hue diversity is reduced to brightness + a faint warm/cool skew
  (acceptable — brightness variation dominates the look).

## ADR-8: sloped water bodies carve relative + drape, flat ponds stay leveled (2026-06-13)
- **Context**: `carveWaterBed` flooded every `natural=water` polygon to its
  lowest ring vertex. On a riverside polygon spanning a sloped bank that drowns
  the high side and gouges a flat trench (the ADR-6 follow-up note).
- **Decision**: measure the ring-vertex height spread. ≤ 2.5 m → flat pond
  (unchanged: carve toward one bed level, return that level). > 2.5 m → sloped:
  subtract a falloff-scaled depth from *local* grade (channel follows the slope)
  and return `null`; water.ts then drapes the surface per-vertex on the terrain
  (heightAt + 0.2 m) instead of a single flat cap.
- **Alternatives**: always relative-carve (breaks the flat-pond reflection look);
  triangulate an interior height field (overkill for SRTM-coarse data).
- **Consequences**: `waterLevels` is now `(number|null)[]`; null = drape.
  Verified on the Margoninka tile (7.7 m spread → sloped) and the flat Gorzkie
  Pole ponds (regression).

## ADR-9: leafy canopies from alpha cards + 3 species, recolored by material (2026-06-13)
- **Context**: canopies were solid flat-shaded icosphere/cone blobs in a single
  color — uniform and obviously fake. "More natural trees" was the goal.
- **Decision**: deciduous/birch crowns are now clusters of small quads scattered
  through an ellipsoid (leafyCanopyGeometry), each facing radially outward and
  carrying one alpha-tested foliage card; overlapping cards give a ragged leafy
  silhouette. Three species (conifer cones kept, deciduous, slender pale birch)
  plus ~12% saplings. Foliage hue lives on leafMat.color (season swap recolors
  all instances); per-instance color is near-white brightness/warmth jitter.
  A MeshDepthMaterial carrying the same alpha cutout gives dappled shadows.
- **Alternatives**: camera-facing billboards (popping when turning; the static
  crossed-card cluster reads fine for a walker); keeping solids (rejected — flat).
- **Consequences**: more canopy triangles (one shared geometry per species, still
  instanced), alpha-test overdraw. Birch crowns are deliberately sparse/airy.

## ADR-10: atmosphere as flat sheets + a postprocessing grade, not volumetrics (2026-06-13)
- **Context**: wanted clouds, ground mist, sun shafts and a time-of-day mood
  without a volumetric renderer or big perf cost on a MacBook.
- **Decision**: clouds = one high fbm-textured plane following the player, HDR
  luminance so fair-weather puffs tonemap brighter than the sky and overcast
  pulls them to storm-grey; mist = a low fbm sheet (y≈0.9) whose opacity peaks
  in the dawn/dusk sun-elevation band; god rays = pmndrs GodRaysEffect off a
  bright sun-disc mesh added to DayNight; color grade = a custom postprocessing
  Effect (warm↔cool by DayNight.gradeWarmth) before ACES. Leaf backlight is a
  cheap view-space transmission term, not subsurface scattering.
- **Alternatives**: volumetric clouds/fog (too heavy); raymarched god rays
  (GodRaysEffect is screen-space and cheap); per-vertex fog (the grade pass is
  global and one line to drive).
- **Consequences**: clouds read best at horizon/golden/overcast and are subtle
  at clear-noon zenith (white-on-bright-sky) — accepted. Looking straight into a
  low sun is intentionally dazzling (bloom + god rays). Sky.update() now takes
  an elapsed-time arg for drift.

## ADR-11: default tile 1 km², vegetation caps scaled to area (2026-06-13)
- **Context**: default tile was 600 m; Olek chose 1 km × 1 km for a meatier
  world. Area grows ~2.8×, but the grass scatter fills a fixed-cap loop
  south-to-north and stops at MAX_GRASS — at 600 m the ~62k candidates fit
  under the 70k cap, but 1 km needs ~150k, so the cap clipped the north half
  of the tile to bare ground.
- **Decision**: size_meters → 1000 (config + example + extractor default);
  raise the runtime caps (MAX_GRASS 70k→160k, MAX_TREES 4k→9k, MAX_FLOWERS
  9k→24k) so the fill loops cover the whole tile at the same densities.
- **Alternatives**: derive caps from tile area (more robust but the densities
  are hand-tuned constants — KISS); keep caps and widen grass spacing (sparser
  look); density falloff with distance (real feature, deferred).
- **Consequences**: full coverage at unchanged density, ~2.8× more grass/tree
  instances → the main GPU-load knobs. Headless Chrome can't measure real FPS;
  M4 Pro perf is Olek's to confirm. Back-off knob documented in vegetation.ts
  (lower MAX_GRASS or widen spacing). Camera far (5000) and FogExp2 (0.0015)
  already handle the larger view — fog hides the far tile edge.

## ADR-12: all-in migration to WebGPURenderer + TSL node pipeline (2026-06-14)
- **Context**: explored WebGPU via a `?webgpu=1` spike + a standalone probe
  (`probe-webgpu.html`). The probe (single `three/webgpu` instance, lit +
  shadowed + a TSL terrain-style material) rendered correctly at 60fps (vsync-
  capped) on the M4 Pro with no errors — proving WebGPU and the TSL porting
  pattern are viable here. The `?webgpu=1` in-app path is NOT viable: mixing
  `three` (WebGL build) with `three/webgpu` creates two three instances, so the
  WebGPU node light system rejects the WebGL-build light classes (no lighting)
  and GLSL `ShaderMaterial` (Sky) is incompatible. Verified `three/webgpu` has
  no `WebGLRenderer`, and `postprocessing`+`n8ao` are WebGL/EffectComposer-only.
- **Decision**: migrate the whole app to a SINGLE `three/webgpu` instance with
  `WebGPURenderer` and a TSL node pipeline. Mechanic: a Vite `resolve.alias`
  (`^three$` → `three/webgpu`) gives one runtime instance WITHOUT rewriting the
  22 `import * as THREE from "three"` files — `@types/three`'s WebGPU build
  re-exports the same core `../src/*` type declarations, so core types are
  identical to tsc; new symbols (WebGPURenderer, *NodeMaterial) come from
  explicit `three/webgpu` imports and TSL from `three/tsl`. Rebuild the post
  chain on nodes; port the 3 `onBeforeCompile` shaders (terrain/vegetation/
  reeds) + replace the `Sky` addon with TSL; drop `postprocessing`+`n8ao`.
- **Alternatives**: (a) Abandon, keep WebGL + pmndrs post chain, do the path
  tracer on WebGL — lowest risk, recommended on pure cost/benefit, but rejected
  because Olek wants the node pipeline + WebGPU-native PT + the learning value.
  (b) Dual renderer — rejected: with no shared `WebGLRenderer` it means two
  codebases; WebGPURenderer's own WebGL2-fallback backend covers the
  "old hardware" case with one codebase anyway. (c) Per-file import rewrite —
  rejected in favour of the lower-churn Vite alias.
- **Consequences**: ACCEPTED LOSSES/RISKS — the pmndrs post chain is rebuilt on
  nodes (bloom/AO have node equivalents; ACES built-in; SMAA→MSAA/TAA); GOD RAYS
  have NO node equivalent → port-by-hand as a TSL post node or drop (decide in
  the post phase). Sky + IBL need a node/TSL rewrite (PMREMGenerator is WebGL-
  build-only). Visual-fidelity regressions are possible during the rewrite and
  must be eyeballed (headless capture is broken; Olek verifies). UPSIDE: modern
  node pipeline, WebGPU perf headroom, unlocks the WebGPU-native path tracer
  (ADR/plan "near-raytraced" item), built-in WebGL2 fallback. Phased plan in
  ~/projects/claude/plans/osm-explorer-2.md; executed on branch spike/webgpu,
  merged to master when Phase 4 is green.
- **Outcome (2026-06-14)**: migration complete on `spike/webgpu`. Phase 0 (single
  three instance via Vite alias + WebGPURenderer), Phase 1 (TSL node sky + WebGPU
  PMREM IBL), Phase 2 (terrain/vegetation/reeds shaders ported to TSL), Phase 3
  (node post chain: GTAO + bloom + split-tone grade + vignette + ACES). GOD RAYS
  DROPPED (Olek's call — no node equivalent; low-sun keeps bloom + the warm/blue
  lighting split). Sky/IBL rebuilt as nodes. Key WebGPU gotchas hit + documented:
  no mid-frame texture disposal (don't toggle Light.castShadow, defer resource
  realloc, serialize renderAsync); no flatShading on a node material with a custom
  positionNode; fog off on additive quads; node texture() doesn't auto-apply the
  texture matrix. IBL captured once (PMREM stalls the frame). postprocessing + n8ao
  deps removed. tsc + vite build + 42 vitest green throughout.

## ADR-13: Extract a standalone world-viewer library (2026-06-20, repo renamed 2026-06-21)
- **Context**: Two future hosts need the renderer — Miasteczko.jl preview (agent
  rendering + FPS walk-around + panel) and a survival tower-defence game (area +
  atmosphere only, custom camera/controls).
- **Decision**: Turn the osm-explorer-2 repository into the library package
  `osm-world-viewer`. Source lives in `src/`; the original OSM Explorer app was
  moved to `examples/osm-explorer/` and remains consumer #0. Public API:
  `createWorldViewer({ canvas, source, modules })`; optional modules plug in via
  `ViewerContext`. Collider data lives in core, Rapier stays in the FPS-player
  module only (optional peer). Library build configured with root `vite.config.ts`
  + `vite-plugin-dts`, ESM output, `three`/`@dimforge/rapier3d-compat` as peer
  deps.
- **Alternatives**: keep monolith (blocks reuse); split to own repo immediately
  (harder to iterate API against a real consumer); duplicate renderers per host
  (unmaintainable).
- **Consequences**: `examples/osm-explorer/` becomes the API validation harness.
  The demo must still alias `three` -> `three/webgpu` so `WebGPURenderer` shares
  one runtime instance with scene/material `three` imports; library consumers must
  do the same. Minimap is currently embedded in the control-panel module rather
  than fully standalone — revisit when a host needs it alone. WeatherDriver seam
  is defined but not yet integrated; currently `ctx.state.weather` is mutated
  directly.
