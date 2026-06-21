/**
 * Pure geometry helpers — no Three.js scene objects, so they are unit-testable.
 */

import type { Vec2 } from "@world-viewer/types";

/**
 * Mulberry32 — tiny seeded PRNG. We want deterministic worlds: the same
 * world.json must always produce the same building colors, tree placement
 * and grass scatter, so reloads don't reshuffle the scenery.
 */
export function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Even-odd rule point-in-polygon. Polygon is an open ring (no closing dup). */
export function pointInPolygon(x: number, z: number, poly: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i];
    const [xj, zj] = poly[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Signed area via the standard shoelace formula: 2A = sum(x_i*z_next - x_next*z_i).
 * The unit square (0,0)->(1,0)->(1,1)->(0,1) yields +1 under this convention.
 */
export function signedArea(poly: Vec2[]): number {
  let area = 0;
  for (let i = 0; i < poly.length; i++) {
    const j = (i + 1) % poly.length;
    area += poly[i][0] * poly[j][1] - poly[j][0] * poly[i][1];
  }
  return area / 2;
}

/**
 * Normalize ring winding to positive shoelace sign (in x,z order).
 * Wall generation derives outward normals as (dz, -dx) per edge, which is
 * only correct for this winding — see the unit test with a known square.
 */
export function ensureWinding(poly: Vec2[]): Vec2[] {
  return signedArea(poly) < 0 ? [...poly].reverse() : poly;
}

export function polygonCentroid(poly: Vec2[]): Vec2 {
  let cx = 0;
  let cz = 0;
  for (const [x, z] of poly) {
    cx += x;
    cz += z;
  }
  return [cx / poly.length, cz / poly.length];
}

export function polygonBounds(poly: Vec2[]): { minX: number; minZ: number; maxX: number; maxZ: number } {
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (const [x, z] of poly) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, minZ, maxX, maxZ };
}

/** Approximate polygon area (absolute value of shoelace). */
export function polygonArea(poly: Vec2[]): number {
  return Math.abs(signedArea(poly));
}

/** Squared distance from point to segment ab — used for road-proximity tests. */
export function distSqToSegment(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const abx = bx - ax;
  const abz = bz - az;
  const lenSq = abx * abx + abz * abz;
  let t = lenSq > 0 ? ((px - ax) * abx + (pz - az) * abz) / lenSq : 0;
  t = Math.max(0, Math.min(1, t));
  const dx = px - (ax + abx * t);
  const dz = pz - (az + abz * t);
  return dx * dx + dz * dz;
}

/**
 * Squared distance from a point to a polyline = minimum over its segments.
 * Used by stream-bed carving to find terrain vertices near a waterway.
 */
export function distSqToPolyline(px: number, pz: number, path: Vec2[]): number {
  if (path.length === 1) {
    const dx = px - path[0][0];
    const dz = pz - path[0][1];
    return dx * dx + dz * dz;
  }
  let best = Infinity;
  for (let i = 0; i < path.length - 1; i++) {
    const d = distSqToSegment(px, pz, path[i][0], path[i][1], path[i + 1][0], path[i + 1][1]);
    if (d < best) best = d;
  }
  return best;
}

/**
 * Detect "sliver" polygons: extremely elongated shapes with very little area
 * relative to their bounding box. These are almost always geometry artifacts
 * (long thin rods caused by extraction glitches) rather than real features.
 *
 * A polygon is a sliver when its bounding-box aspect ratio exceeds
 * `maxAspect` *and* its fill ratio (polyArea / bboxArea) is below `minFill`.
 * Long but wide features like rivers pass because their fill ratio is high.
 */
export function isSliverPolygon(poly: Vec2[], maxAspect = 20, minFill = 0.08, minNarrowDim = 2.5): boolean {
  if (poly.length < 3) return true;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, z] of poly) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  const w = maxX - minX;
  const h = maxZ - minZ;
  if (w === 0 || h === 0) return true;
  const aspect = Math.max(w, h) / Math.min(w, h);
  if (aspect <= maxAspect) return false;
  const minDim = Math.min(w, h);
  const bboxArea = w * h;
  const polyArea = Math.abs(polygonArea(poly));
  const fill = polyArea / bboxArea;
  // Very elongated *and* extremely narrow -> almost certainly a rendering rod.
  if (minDim < minNarrowDim) return true;
  // Very elongated *and* sparse fill -> diagonal sliver / degenerate polygon.
  return fill < minFill;
}

/**
 * Smooth a closed ring (e.g. a water polygon) using Chaikin's corner-cutting
 * algorithm. Runs `iterations` passes; each pass replaces every vertex with
 * two points at 1/4 and 3/4 along the edge. Keeps the ring closed.
 */
export function smoothRing(poly: Vec2[], iterations = 1): Vec2[] {
  if (poly.length < 3) return poly;
  let out = poly;
  for (let it = 0; it < iterations; it++) {
    const next: Vec2[] = [];
    const n = out.length;
    for (let i = 0; i < n; i++) {
      const [x0, z0] = out[i];
      const [x1, z1] = out[(i + 1) % n];
      next.push([x0 * 0.75 + x1 * 0.25, z0 * 0.75 + z1 * 0.25]);
      next.push([x0 * 0.25 + x1 * 0.75, z0 * 0.25 + z1 * 0.75]);
    }
    out = next;
  }
  return out;
}

/**
 * Project a point onto a polyline. Returns the closest point on the line,
 * the parametric t along the closest segment, and the segment index.
 * Used by terrain flattening to snap grid vertices to a road/rail corridor.
 */
export function projectToPolyline(px: number, pz: number, path: Vec2[]): { x: number; z: number; t: number; seg: number } | null {
  if (path.length === 0) return null;
  if (path.length === 1) return { x: path[0][0], z: path[0][1], t: 0, seg: 0 };
  let best = Infinity;
  let bestX = path[0][0];
  let bestZ = path[0][1];
  let bestT = 0;
  let bestSeg = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const [ax, az] = path[i];
    const [bx, bz] = path[i + 1];
    const abx = bx - ax;
    const abz = bz - az;
    const lenSq = abx * abx + abz * abz;
    let t = lenSq > 0 ? ((px - ax) * abx + (pz - az) * abz) / lenSq : 0;
    t = Math.max(0, Math.min(1, t));
    const x = ax + abx * t;
    const z = az + abz * t;
    const dx = px - x;
    const dz = pz - z;
    const dSq = dx * dx + dz * dz;
    if (dSq < best) {
      best = dSq;
      bestX = x;
      bestZ = z;
      bestT = t;
      bestSeg = i;
    }
  }
  return { x: bestX, z: bestZ, t: bestT, seg: bestSeg };
}

/**
 * Build a ribbon (triangle strip as indexed quads) along a polyline.
 * Used for roads and waterways. Joints use the angle-bisector (miter) so
 * consecutive segments meet without gaps; miter length is clamped to avoid
 * spikes at hairpin turns.
 *
 * Returns flat arrays: positions are 2D [x, z] per vertex (left/right pairs
 * per path point), plus triangle indices and a per-vertex distance-along-path
 * (for UV mapping: u across [0..1], v = meters traveled).
 */
export function buildRibbon(path: Vec2[], width: number): {
  pairs: { lx: number; lz: number; rx: number; rz: number; dist: number; i: number }[];
} {
  const half = width / 2;
  const pairs: { lx: number; lz: number; rx: number; rz: number; dist: number; i: number }[] = [];
  let dist = 0;

  for (let i = 0; i < path.length; i++) {
    const [x, z] = path[i];
    // Direction at this point: average of incoming and outgoing segments.
    let dx = 0;
    let dz = 0;
    if (i > 0) {
      dx += x - path[i - 1][0];
      dz += z - path[i - 1][1];
    }
    if (i < path.length - 1) {
      dx += path[i + 1][0] - x;
      dz += path[i + 1][1] - z;
    }
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) continue;
    dx /= len;
    dz /= len;

    // Perpendicular (left side): rotate direction 90 deg.
    let px = -dz;
    let pz = dx;

    // Miter scale: widen at sharp joints so edges stay parallel to segments.
    let miter = 1;
    if (i > 0 && i < path.length - 1) {
      const inx = x - path[i - 1][0];
      const inz = z - path[i - 1][1];
      const inLen = Math.hypot(inx, inz);
      if (inLen > 1e-6) {
        // cos of half-angle between segments via dot of avg dir and in-dir
        const cosHalf = (dx * inx + dz * inz) / inLen;
        miter = Math.min(2.5, 1 / Math.max(0.4, Math.abs(cosHalf)));
      }
    }
    px *= half * miter;
    pz *= half * miter;

    if (i > 0 && pairs.length > 0) {
      dist += Math.hypot(x - path[i - 1][0], z - path[i - 1][1]);
    }
    pairs.push({ lx: x + px, lz: z + pz, rx: x - px, rz: z - pz, dist, i });
  }
  return { pairs };
}

/**
 * Jittered-grid sampling inside a polygon. Cheaper than Poisson-disk but
 * visually close: regular spacing with +-45% jitter avoids both clumping
 * and visible grid alignment. Returns [x, z] points.
 */
export function scatterInPolygon(poly: Vec2[], spacing: number, rng: () => number, keep?: (x: number, z: number) => boolean): Vec2[] {
  const { minX, minZ, maxX, maxZ } = polygonBounds(poly);
  const out: Vec2[] = [];
  for (let gz = minZ; gz <= maxZ; gz += spacing) {
    for (let gx = minX; gx <= maxX; gx += spacing) {
      const x = gx + (rng() - 0.5) * spacing * 0.9;
      const z = gz + (rng() - 0.5) * spacing * 0.9;
      if (!pointInPolygon(x, z, poly)) continue;
      if (keep && !keep(x, z)) continue;
      out.push([x, z]);
    }
  }
  return out;
}

/**
 * Subdivide a path so long straight OSM segments still follow terrain bumps.
 * Without this a 100 m segment would be a single quad floating over dips.
 * (Generic polyline helper — lived in roads.ts but used by ~8 modules.)
 */
export function densifyPath(path: Vec2[], maxStep: number): Vec2[] {
  const out: Vec2[] = [path[0]];
  for (let i = 1; i < path.length; i++) {
    const [x1, z1] = path[i - 1];
    const [x2, z2] = path[i];
    const len = Math.hypot(x2 - x1, z2 - z1);
    const steps = Math.max(1, Math.ceil(len / maxStep));
    for (let s = 1; s <= steps; s++) {
      out.push([x1 + ((x2 - x1) * s) / steps, z1 + ((z2 - z1) * s) / steps]);
    }
  }
  return out;
}

/** Uniform Catmull-Rom: smooth point on the spline segment p1→p2 at t∈[0,1]. */
function catmullRom(p0: Vec2, p1: Vec2, p2: Vec2, p3: Vec2, t: number): Vec2 {
  const t2 = t * t;
  const t3 = t2 * t;
  // Standard uniform CR basis; passes through p1 (t=0) and p2 (t=1).
  const f = (a: number, b: number, c: number, d: number): number =>
    0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
  return [f(p0[0], p1[0], p2[0], p3[0]), f(p0[1], p1[1], p2[1], p3[1])];
}

/**
 * Resample a polyline as a smooth Catmull-Rom curve at ~`step`-meter spacing,
 * rounding the angular OSM corners into gentle curves. The curve passes through
 * every original vertex (endpoints clamped). Falls back to a straight densify
 * for <3 points. Drop-in replacement for densifyPath where curves are wanted.
 */
export function smoothPath(path: Vec2[], step: number): Vec2[] {
  if (path.length < 3) return densifyPath(path, step);
  const out: Vec2[] = [path[0]];
  for (let i = 0; i < path.length - 1; i++) {
    const p0 = path[i - 1] ?? path[i];
    const p1 = path[i];
    const p2 = path[i + 1];
    const p3 = path[i + 2] ?? path[i + 1];
    const seg = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const n = Math.max(1, Math.ceil(seg / step));
    for (let s = 1; s <= n; s++) out.push(catmullRom(p0, p1, p2, p3, s / n));
  }
  return out;
}

/**
 * Frame-rate-independent angle damping toward `target` (shortest way round),
 * for smooth vehicle turning instead of snapping heading per segment. `lambda`
 * is the responsiveness (higher = quicker); ~5 reads as a gentle lean.
 */
export function dampAngle(current: number, target: number, lambda: number, dt: number): number {
  let diff = target - current;
  diff = Math.atan2(Math.sin(diff), Math.cos(diff)); // wrap to [-π, π]
  return current + diff * (1 - Math.exp(-lambda * dt));
}

/**
 * Fit an oriented rectangle to a footprint by testing each edge direction
 * and keeping the smallest-area box (rotating-calipers-lite). Returns the
 * box corners (CCW), its axes and how well the footprint fills it.
 * Used to decide gable-roof orientation: ridge runs along the long axis.
 */
export function orientedBoundingBox(poly: Vec2[]): {
  corners: Vec2[];
  longAxis: Vec2;
  shortAxis: Vec2;
  longLen: number;
  shortLen: number;
  /** footprint area / box area in [0..1] — 1 means perfectly rectangular. */
  fill: number;
} {
  let best: { angle: number; area: number; minU: number; maxU: number; minV: number; maxV: number } | null = null;

  for (let i = 0; i < poly.length; i++) {
    const j = (i + 1) % poly.length;
    const ex = poly[j][0] - poly[i][0];
    const ez = poly[j][1] - poly[i][1];
    const elen = Math.hypot(ex, ez);
    if (elen < 1e-6) continue;
    const ux = ex / elen;
    const uz = ez / elen;
    // Project all points onto (u, v) where v is u rotated 90deg.
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const [x, z] of poly) {
      const u = x * ux + z * uz;
      const v = -x * uz + z * ux;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    const area = (maxU - minU) * (maxV - minV);
    if (!best || area < best.area) {
      best = { angle: Math.atan2(uz, ux), area, minU, maxU, minV, maxV };
    }
  }

  // Degenerate fallback: axis-aligned box.
  if (!best) {
    const { minX, minZ, maxX, maxZ } = polygonBounds(poly);
    best = { angle: 0, area: (maxX - minX) * (maxZ - minZ), minU: minX, maxU: maxX, minV: minZ, maxV: maxZ };
  }

  const cos = Math.cos(best.angle);
  const sin = Math.sin(best.angle);
  const toXZ = (u: number, v: number): Vec2 => [u * cos - v * sin, u * sin + v * cos];

  const du = best.maxU - best.minU;
  const dv = best.maxV - best.minV;
  const corners: Vec2[] = [
    toXZ(best.minU, best.minV),
    toXZ(best.maxU, best.minV),
    toXZ(best.maxU, best.maxV),
    toXZ(best.minU, best.maxV),
  ];

  const uAxis: Vec2 = [cos, sin];
  const vAxis: Vec2 = [-sin, cos];
  const fill = best.area > 1e-6 ? polygonArea(poly) / best.area : 0;

  return du >= dv
    ? { corners, longAxis: uAxis, shortAxis: vAxis, longLen: du, shortLen: dv, fill }
    : { corners, longAxis: vAxis, shortAxis: uAxis, longLen: dv, shortLen: du, fill };
}

/**
 * A set of polygons with a uniform-grid spatial index for fast point-in-set
 * tests. Building the world plants ~160k grass tufts and shades ~250k terrain
 * vertices, each asking "which landuse polygon am I in?" — a linear scan over
 * all polygons per query is the dominant build-time cost. This buckets each
 * polygon (by its bounding box) into grid cells, so a query only tests the few
 * polygons whose bbox overlaps the query cell.
 *
 * The bbox-overlap insert is conservative (a cell may list a polygon the point
 * isn't actually inside) — correctness is preserved by the exact pointInPolygon
 * test on each candidate; the grid only prunes far-away polygons.
 */
export class PolygonSet {
  private readonly polys: Vec2[][];
  private readonly bounds: { minX: number; minZ: number; maxX: number; maxZ: number }[];
  private readonly cell: number;
  private readonly originX: number;
  private readonly originZ: number;
  private readonly nx: number;
  private readonly nz: number;
  private readonly grid: number[][];

  constructor(polys: Vec2[][], cell = 32) {
    this.polys = polys;
    this.cell = cell;
    this.bounds = polys.map(polygonBounds);
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const b of this.bounds) {
      if (b.minX < minX) minX = b.minX;
      if (b.minZ < minZ) minZ = b.minZ;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxZ > maxZ) maxZ = b.maxZ;
    }
    this.originX = isFinite(minX) ? minX : 0;
    this.originZ = isFinite(minZ) ? minZ : 0;
    this.nx = polys.length ? Math.max(1, Math.ceil((maxX - this.originX) / cell) + 1) : 0;
    this.nz = polys.length ? Math.max(1, Math.ceil((maxZ - this.originZ) / cell) + 1) : 0;
    this.grid = Array.from({ length: this.nx * this.nz }, () => []);
    for (let i = 0; i < polys.length; i++) {
      const b = this.bounds[i];
      const c0 = this.col(b.minX);
      const c1 = this.col(b.maxX);
      const r0 = this.row(b.minZ);
      const r1 = this.row(b.maxZ);
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) this.grid[r * this.nx + c].push(i);
      }
    }
  }

  private col(x: number): number {
    return Math.max(0, Math.min(this.nx - 1, Math.floor((x - this.originX) / this.cell)));
  }

  private row(z: number): number {
    return Math.max(0, Math.min(this.nz - 1, Math.floor((z - this.originZ) / this.cell)));
  }

  /** True if (x, z) lies inside any polygon in the set. */
  contains(x: number, z: number): boolean {
    if (this.nx === 0) return false;
    // Outside the overall extent → no polygon can contain it.
    const cx = (x - this.originX) / this.cell;
    const cz = (z - this.originZ) / this.cell;
    if (cx < 0 || cz < 0 || cx >= this.nx || cz >= this.nz) return false;
    const cellPolys = this.grid[(cz | 0) * this.nx + (cx | 0)];
    for (const i of cellPolys) {
      const b = this.bounds[i];
      if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) continue;
      if (pointInPolygon(x, z, this.polys[i])) return true;
    }
    return false;
  }
}

/**
 * Line segments each with a squared "near" radius, grid-indexed for fast
 * proximity tests (the "don't plant on the road" check runs per candidate over
 * thousands of road segments otherwise). Each segment is bucketed into every
 * cell its bounding box — expanded by its radius — overlaps.
 */
export class SegmentSet {
  private readonly segs: { ax: number; az: number; bx: number; bz: number; rSq: number }[];
  private readonly cell: number;
  private readonly originX: number;
  private readonly originZ: number;
  private readonly nx: number;
  private readonly nz: number;
  private readonly grid: number[][];

  constructor(segs: { ax: number; az: number; bx: number; bz: number; rSq: number }[], cell = 32) {
    this.segs = segs;
    this.cell = cell;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const s of segs) {
      const r = Math.sqrt(s.rSq);
      minX = Math.min(minX, s.ax - r, s.bx - r);
      minZ = Math.min(minZ, s.az - r, s.bz - r);
      maxX = Math.max(maxX, s.ax + r, s.bx + r);
      maxZ = Math.max(maxZ, s.az + r, s.bz + r);
    }
    this.originX = isFinite(minX) ? minX : 0;
    this.originZ = isFinite(minZ) ? minZ : 0;
    this.nx = segs.length ? Math.max(1, Math.ceil((maxX - this.originX) / cell) + 1) : 0;
    this.nz = segs.length ? Math.max(1, Math.ceil((maxZ - this.originZ) / cell) + 1) : 0;
    this.grid = Array.from({ length: this.nx * this.nz }, () => []);
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const r = Math.sqrt(s.rSq);
      const c0 = this.col(Math.min(s.ax, s.bx) - r);
      const c1 = this.col(Math.max(s.ax, s.bx) + r);
      const r0 = this.row(Math.min(s.az, s.bz) - r);
      const r1 = this.row(Math.max(s.az, s.bz) + r);
      for (let rr = r0; rr <= r1; rr++) {
        for (let cc = c0; cc <= c1; cc++) this.grid[rr * this.nx + cc].push(i);
      }
    }
  }

  private col(x: number): number {
    return Math.max(0, Math.min(this.nx - 1, Math.floor((x - this.originX) / this.cell)));
  }

  private row(z: number): number {
    return Math.max(0, Math.min(this.nz - 1, Math.floor((z - this.originZ) / this.cell)));
  }

  /** True if (x, z) is within the near-radius of any segment. */
  near(x: number, z: number): boolean {
    if (this.nx === 0) return false;
    const cx = (x - this.originX) / this.cell;
    const cz = (z - this.originZ) / this.cell;
    if (cx < 0 || cz < 0 || cx >= this.nx || cz >= this.nz) return false;
    for (const i of this.grid[(cz | 0) * this.nx + (cx | 0)]) {
      const s = this.segs[i];
      if (distSqToSegment(x, z, s.ax, s.az, s.bx, s.bz) < s.rSq) return true;
    }
    return false;
  }
}
