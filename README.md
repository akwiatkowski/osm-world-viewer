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
| M | minimap zoom (close → mid → far → hidden) |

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

web/ (Vite + TS + Three.js + Rapier)
  terrain.ts     heightfield mesh, landuse vertex tints, pond carving
  buildings.ts   walls from footprints, OBB-fitted gable/hip/pyramid roofs,
                 instanced windows (lit/unlit) + doors, collision soup
  roads.ts       draped ribbons w/ miter joints, asphalt/gravel, markings
  vegetation.ts  instanced trees (conifer/deciduous/birch + saplings) with
                 leaf-card crowns, wind + snow + sun-backlight shaders;
                 grass tufts; spring/summer wildflowers
  water.ts       carved ponds + stream ribbons, scrolling normal map, winter ice
  sky.ts         sun/moon/stars, PMREM env, fog, exposure, drifting clouds,
                 dawn ground mist, sun disc (god-rays source)
  season.ts      per-season appearance (snow, foliage, grass, ice) — N cycles it
  lamps.ts       street lamps (OSM or procedural), PointLight pool
  weather.ts     rain/snow particles, overcast factor
  player.ts      Rapier kinematic character controller (capsule)
  effects.ts     N8AO + SMAA + god rays + bloom + time-of-day color grade +
                 vignette + ACES (pmndrs postprocessing)
  minimap.ts     north-up UMP tile minimap with position + view cone
```

The minimap expects UMP-pcPL slippy tiles (ump.waw.pl) under the cell's
`render3d/tiles/`. The geo-extractor's basemap engine is deferred, so that dir
is currently absent — failed tile loads are marked "missing" and the minimap
degrades to a flat land-color fill (no hard-fail).

Data is fully local — the geo-extractor reads the Poland PBF + SRTM locally and
writes the bundle to `geo-extracts/`. No network calls at runtime.

Conventions: local meters around the configured center, +X = east,
+Z = south (Three.js camera-forward = -Z = north). Footprint rings are
normalized to positive shoelace sign; wall outward normals are `(dz, -dx)`.

## Performance notes

Tuned for a MacBook (Apple Silicon): everything merged or instanced
(~25 draw calls for the whole world), device pixel ratio capped at 2,
shadow map follows the player instead of covering the tile, PMREM sky
environment re-baked only when the sun moves >1.5°, max 6 real point
lights at night. `postprocessing` is pinned to exactly 6.37.0 — 6.39.x has
a depth-blit regression with three r170 (GL_INVALID_OPERATION spam).

## Tests

```sh
make test   # vitest: geometry/winding/ribbons, route graph, solar, seasons
```

The vitest suite pins down the winding conventions (shoelace sign, outward
normals) that all wall/roof generation depends on — change those only with
the tests in hand.
