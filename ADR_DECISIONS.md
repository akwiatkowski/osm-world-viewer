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
