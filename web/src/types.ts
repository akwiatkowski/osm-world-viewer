/**
 * Shape of the 3D scene (WorldData) — historically world.json from
 * tools/extract_world.py, now scene.json.gz from the Miasteczko geo-extractor's
 * render3d engine. The schema is identical (golden-gated for parity).
 *
 * All coordinates are local meters relative to the configured center:
 * +X = east, +Z = south (so -Z = north, matching Three.js camera-forward).
 * Heights are meters relative to the center elevation.
 */

/** [x, z] local meters. */
export type Vec2 = [number, number];

export interface TerrainData {
  cols: number;
  rows: number;
  /** Grid cell size in meters. */
  resolution: number;
  /** Absolute elevation (m a.s.l.) subtracted from all heights. */
  centerElevation: number;
  /** Row-major, north (row 0) to south, west (col 0) to east. */
  heights: number[];
}

export interface BuildingData {
  footprint: Vec2[];
  /** Meters, from OSM height/levels tags; null -> heuristic at runtime. */
  height: number | null;
  levels: number | null;
  kind: "house" | "church" | "industrial" | "barn" | "garage" | "block" | "commercial";
  /** OSM roof:shape (gabled/hipped/flat/pyramidal/...) or null. */
  roofShape: string | null;
  name: string | null;
  housenumber: string | null;
}

export interface RoadData {
  path: Vec2[];
  highway: string;
  width: number;
  surface: "asphalt" | "gravel" | "dirt";
  name: string | null;
}

/** man_made vertical landmark / historic wayside POI point — simple geometry. */
export interface LandmarkData {
  x: number;
  z: number;
  /** water_tower | silo | chimney | mast | tower | communications_tower |
   *  storage_tank | wayside_shrine | wayside_cross */
  kind: string;
}

export interface WaterwayData {
  path: Vec2[];
  width: number;
}

/** barrier=fence/wall/hedge line — drives the vertical strips in fences.ts. */
export interface BarrierData {
  path: Vec2[];
  kind: "wall" | "fence" | "hedge";
  /** Meters, from OSM `height` or a per-kind default. */
  height: number;
}

/** power=line/minor_line — poles + catenary wires in power.ts. */
export interface PowerLineData {
  path: Vec2[];
  /** true = minor_line (local distribution, wood poles); false = line. */
  minor: boolean;
}

/** railway=rail/... track — ballast + rails + sleepers in rails.ts. */
export interface RailData {
  path: Vec2[];
  state: "active" | "disused" | "abandoned";
  /** Overhead contact wire present (drives future catenary). */
  electrified: boolean;
  /** siding/yard/spur/crossover → thinner service track; null = mainline. */
  service: string | null;
}

/** railway=station/halt node — a name label + (for stations) a small building. */
export interface StationData {
  x: number;
  z: number;
  name: string | null;
  /** true = halt (minor stop, no building); false = full station. */
  halt: boolean;
}

/** railway=platform — raised slab. `area` rings are closed; else a line. */
export interface PlatformData {
  path: Vec2[];
  area: boolean;
}

/** Coarse wide-area heightfield ringing the tile — the distant backdrop. */
export interface BackdropData {
  cols: number;
  rows: number;
  /** Meters per cell. */
  resolution: number;
  /** Meters from center to each edge (half the span). */
  halfExtent: number;
  /** Row-major north→south, relative to the terrain's centerElevation. */
  heights: number[];
}

export interface WorldData {
  name: string;
  lat: number;
  lon: number;
  sizeMeters: number;
  terrain: TerrainData;
  buildings: BuildingData[];
  roads: RoadData[];
  forests: Vec2[][];
  /** Per-forest OSM leaf_type, index-aligned with `forests` (older worlds omit it). */
  forestLeaf?: ("broadleaf" | "needleleaf" | "mixed" | null)[];
  grass: Vec2[][];
  /** Per-grass-polygon subkind, index-aligned with `grass` (older worlds omit it). */
  grassKinds?: ("meadow" | "lawn")[];
  /** natural=scrub polygons — low bushes (older worlds omit it). */
  scrub?: Vec2[][];
  /** landuse=orchard polygons — grid fruit trees (older worlds omit it). */
  orchards?: Vec2[][];
  /** landuse=vineyard polygons — trellis vine rows (older worlds omit it). */
  vineyards?: Vec2[][];
  /** landuse=cemetery polygons — headstones + low wall (older worlds omit it). */
  cemeteries?: Vec2[][];
  farmland: Vec2[][];
  water: Vec2[][];
  /** natural=wetland (reedbed/marsh/swamp) polygons — dense reed placement. */
  wetlands: Vec2[][];
  waterways: WaterwayData[];
  trees: Vec2[];
  /** natural=tree_row lines — trees planted along them (older worlds omit it). */
  treeRows?: Vec2[][];
  /** man_made landmarks + historic wayside POIs (older worlds omit it). */
  landmarks?: LandmarkData[];
  lamps: Vec2[];
  /** barrier=fence/wall/hedge lines (older worlds omit it). */
  barriers?: BarrierData[];
  /** power=line/minor_line overhead lines (older worlds omit it). */
  powerLines?: PowerLineData[];
  /** railway track ways (older worlds omit it). */
  rails?: RailData[];
  /** railway=station/halt named points (older worlds omit it). */
  stations?: StationData[];
  /** railway=platform slabs (older worlds omit it). */
  platforms?: PlatformData[];
  /** Optional coarse distant terrain (older worlds omit it). */
  backdrop?: BackdropData;
}

/**
 * One prepared place. Drives the voivodeship → gmina → place browse tree in the
 * control panel. `population` is null for villages the catalog doesn't track;
 * `province`/`communeName` are null when no catalog match.
 *
 * Sourced from the Miasteczko geo-extractor's manifest.json (`cells[]`), which is
 * keyed by quantized coordinate `cell` rather than slug — so we derive a stable
 * `slug` from the label client-side and carry the raw `cell` for building URLs.
 * Catalog fields the new manifest doesn't carry (province/commune/population)
 * are null until the extractor surfaces them.
 */
export interface PlaceMeta {
  /** Stable id used in ?place= — slugified from `name` (Polish diacritics folded). */
  slug: string;
  /** Quantized coordinate cell key, e.g. "52.809_16.176" — the on-disk bundle dir. */
  cell: string;
  name: string;
  lat: number;
  lon: number;
  sizeMeters: number;
  /** Square tile coverage (sizeMeters²). */
  areaM2: number;
  /** Buildings extracted in this tile — the runtime "size" sort key. */
  buildingCount: number;
  /** Voivodeship, e.g. "wielkopolskie", or null when unmatched. */
  province: string | null;
  /** Raw catalog commune string (grouping key), e.g. "Pobiedziska-gmina ...". */
  commune: string | null;
  /** Cleaned gmina display name, e.g. "Pobiedziska". */
  communeName: string | null;
  /** Gmina type, e.g. "miejsko-wiejska", or null. */
  communeType: string | null;
  /** Inhabitants when known (cities + some villages), else null. */
  population: number | null;
  kind: string;
}

/**
 * One entry in the geo-extractor's manifest.json `cells[]`. Keyed by quantized
 * coordinate `cell`; `engines_present` lists which extractor engines ran — only
 * cells that include "render3d" carry a scene this viewer can load.
 */
export interface ManifestCell {
  cell: string;
  label: string;
  /** Stable URL slug written by the extractor; falls back to slugify(label) when absent. */
  slug?: string;
  center: { lat: number; lon: number };
  bbox: {
    min_lon: number;
    max_lon: number;
    min_lat: number;
    max_lat: number;
  };
  extent_m: number;
  engines_present: string[];
}

/** manifest.json written by the Miasteczko geo-extractor. */
export interface Manifest {
  cells: ManifestCell[];
}
