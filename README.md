# OSM Explorer 2

Walk through real Polish places in the browser. A Python CLI extracts a tile
of OpenStreetMap + SRTM elevation data around any coordinates; a Three.js app
renders it as an explorable first-person world — real buildings and roads,
procedurally generated forests, day/night cycle, weather, and a physics-based
walking controller.

Successor to *osm-explorer* (Godot 4): v2 moves rendering to the web and all
geometry generation to TypeScript, where PBR materials, procedural textures
and GPU instancing live.

## Quick start

```sh
make install                     # Python venv + npm deps
cp config.example.json config.json   # set your lat/lon (gitignored)
make extract                     # → web/public/world.json
make dev                         # → http://localhost:5173
```

Or extract any place ad hoc:

```sh
cd tools && .venv/bin/python extract_world.py --lat 52.48 --lon 17.21 --size 1000 --name "Somewhere"
```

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
config.json ──→ tools/extract_world.py
                  osmium extract (clips 1.9 GB Poland PBF in seconds)
                  pyosmium parse: buildings, roads, landuse, water, trees, lamps
                  rasterio: SRTM 90 m → 2 m grid (bilinear)
                ──→ web/public/world.json   (semantic data, local meters)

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

The minimap uses UMP-pcPL tiles (ump.waw.pl) from the local cache at
`~/projects/self/odkrywajacpolske/.../tiles/ump`; the extractor copies the
tiles covering the world (zooms 14–16) into `web/public/tiles/`. Without
the cache the minimap silently falls back to a plain background.

Data is fully local — `~/projects/llm/input/osm/poland-latest.osm.pbf` and
the SRTM GeoTIFF. No network calls at runtime.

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
make test   # pytest: extractor helpers · vitest: geometry/winding/ribbons
```

The vitest suite pins down the winding conventions (shoelace sign, outward
normals) that all wall/roof generation depends on — change those only with
the tests in hand.
