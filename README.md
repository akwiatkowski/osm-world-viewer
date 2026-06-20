# OSM Explorer 2

Walk through real Polish places in the browser. The Miasteczko geo-extractor
(Julia, `~/projects/llm/urban/miasteczko-jl`) extracts a tile of OpenStreetMap +
SRTM elevation data around any coordinates; a Three.js app renders it as an
explorable first-person world — real buildings and roads,
procedurally generated forests, day/night cycle, weather, and a physics-based
walking controller.

Successor to *osm-explorer* (Godot 4): v2 moves rendering to the web and all
geometry generation to TypeScript, where PBR materials, procedural textures
and GPU instancing live.

## Quick start

```sh
make install                     # npm deps
make dev                         # → http://localhost:5173/?place=mialy
```

Scenes are produced by the Miasteczko geo-extractor into
`~/projects/llm/output/geo-extracts/`; `web/public/data` symlinks to it. Add a
scene by running the extractor's `render3d` engine for a coordinate, e.g.:

```sh
cd ~/projects/llm/urban/miasteczko-jl
mise exec -- julia --project=. -e 'using Miasteczko.Extractor; using Miasteczko.Geo: Coord; \
  Extractor.extract(Coord(52.80927, 16.1757); extent_m=1000, engines=[:render3d], label="Miały")'
# → ~/projects/llm/output/geo-extracts/52.809_16.176/render3d/scene.json.gz
```

The app lists every cell whose bundle includes the `render3d` engine; pick one
with `?place=<slug>` (or the raw `?place=<cell>`).

## Controls

| Input | Action |
|---|---|
| Click | lock mouse pointer |
| WASD / arrows, mouse | walk, look |
| Shift / Space | run / jump |
| C | cycle weather (clear → rain → snow) |
| P, `[` `]` | pause time, halve/double time speed |
| 1–4 | jump to morning / noon / dusk / night |
| N | cycle season — sun path, foliage, snow & pond ice (summer → autumn → winter → spring) |
| M | show/hide the panel map |

Debug URL params: `?x=…&z=…&yaw=…&hours=…&weather=rain`.

## How it works

```
Miasteczko geo-extractor (Julia, separate repo)
  osmium clip + parse: buildings, roads, landuse, water, trees, lamps
  SRTM1 30 m elevation → local grid
  render3d engine ──→ geo-extracts/<cell>/render3d/scene.json.gz
                      (semantic WorldData, local meters, gzipped)

web/public/data ─symlink→ ~/projects/llm/output/geo-extracts/
  manifest.json   { cells: [{ cell, label, slug, center, extent_m, … }] }
  places.ts       lists render3d-capable cells; loadWorld() gunzips scene.json.gz
                  in-browser (DecompressionStream when bytes are still gzipped)

web/src/lib/   standalone world-viewer library
  index.ts                public API exports
  WorldViewer.ts          core: load area, build scene, run WebGPU loop
  data/source.ts          AreaSource / AgentSource / WeatherDriver seams
  core/area/*             terrain, buildings, roads, rails, vegetation, water,
                          reeds, cemeteries, landmarks, fences, power, labels, lamps
  core/atmosphere/*       DayNight sky/IBL, weather, wind, season
  core/colliders.ts       collider-data generation (pure geometry; no physics backend)
  core/post.ts            WebGPU node post chain (GTAO + bloom + grade + vignette + ACES)
  core/hud.ts             FPS counter + error display
  modules/                optional ViewerModule factories
    fpsPlayerModule.ts    Rapier kinematic character controller
    proceduralTrafficModule.ts  trains/buses/bikes on route graph
    transitModule.ts      temporary Miasteczko bus PoC overlay
    controlPanelModule.ts Tab panel + schematic-map minimap
    minimapModule.ts      whole-tile schematic map component

web/src/app/   osm-explorer-2 host (consumer #0 of the library)
  main.ts      place resolution, module wiring, key bindings
  places.ts    manifest + scene loader (gunzip in-browser)
  bare.example.ts  type-checked survival-defence shape (no modules)
```

The in-panel minimap is a whole-tile schematic map drawn from the scene data
(water/landuse/roads/rails/buildings); the old slippy UMP tile map is kept as
`minimap.ts` for the future raster-tile path.

Library consumers must alias `three` → `three/webgpu` in their bundler so that
`WebGPURenderer` shares one runtime instance with scene/material imports
(ADR-12 / ADR-13).

Data is fully local — the geo-extractor reads the Poland PBF + SRTM locally and
writes the bundle to `geo-extracts/`. No network calls at runtime.

Conventions: local meters around the configured center, +X = east,
+Z = south (Three.js camera-forward = -Z = north). Footprint rings are
normalized to positive shoelace sign; wall outward normals are `(dz, -dx)`.

## Performance notes

Tuned for a MacBook (Apple Silicon): everything merged or instanced
(~25 draw calls for the whole world), device pixel ratio capped at 2,
shadow map follows the player instead of covering the tile, PMREM sky
environment captured once at load (runtime re-capture stalls WebGPU),
max 6 real point lights at night. The post chain is built on Three.js
WebGPU nodes (GTAO, bloom, color grade, vignette, ACES); the old
pmndrs `postprocessing` dependency was removed during the WebGPU migration.

## Tests

```sh
make test   # vitest: geometry/winding/ribbons, route graph, solar, seasons
```

The vitest suite pins down the winding conventions (shoelace sign, outward
normals) that all wall/roof generation depends on — change those only with
the tests in hand.
