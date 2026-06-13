/**
 * Shape of world.json produced by tools/extract_world.py.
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
  surface: "asphalt" | "gravel";
  name: string | null;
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
  grass: Vec2[][];
  farmland: Vec2[][];
  water: Vec2[][];
  /** natural=wetland (reedbed/marsh/swamp) polygons — dense reed placement. */
  wetlands: Vec2[][];
  waterways: WaterwayData[];
  trees: Vec2[];
  lamps: Vec2[];
  /** barrier=fence/wall/hedge lines (older worlds omit it). */
  barriers?: BarrierData[];
  /** power=line/minor_line overhead lines (older worlds omit it). */
  powerLines?: PowerLineData[];
  /** Optional coarse distant terrain (older worlds omit it). */
  backdrop?: BackdropData;
}
