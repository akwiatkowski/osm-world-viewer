/**
 * Fences, garden walls and hedges from OSM barrier=* lines.
 *
 * Each barrier is draped as a vertical strip following the terrain:
 *   - wall  → a solid, slightly-thick concrete/brick box (cast + receive shadow)
 *   - fence → a flat, double-sided strip with an alpha-tested picket texture
 *   - hedge → a thick green box, seasonally tinted (browns in autumn, snows over)
 *
 * One merged mesh per kind keeps the whole property-boundary network to three
 * draw calls. Walls and fences also emit a thin trimesh collider so you can't
 * walk through them; hedges are passable (you can push into a bush).
 */

import * as THREE from "three";
import { buildRibbon, densifyPath, polygonCentroid } from "@world-viewer/geometry";
import type { SeasonAppearance } from "@world-viewer/core/atmosphere/season";
import type { BarrierData, WorldData } from "@world-viewer/types";

/** Densify spacing (m): long OSM segments are split so the strip hugs terrain
 *  bumps instead of floating over dips, same trick as the road ribbons. */
const TERRAIN_STEP = 3;

interface StripTarget {
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
}

function newTarget(): StripTarget {
  return { positions: [], normals: [], uvs: [], indices: [] };
}

/** Push one quad (a→b→c→d, CCW seen from the +normal side) with UVs. */
function pushQuad(
  t: StripTarget,
  a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3,
  n: THREE.Vector3,
  uA: THREE.Vector2, uB: THREE.Vector2, uC: THREE.Vector2, uD: THREE.Vector2,
): void {
  const o = t.positions.length / 3;
  for (const v of [a, b, c, d]) t.positions.push(v.x, v.y, v.z);
  for (let i = 0; i < 4; i++) t.normals.push(n.x, n.y, n.z);
  t.uvs.push(uA.x, uA.y, uB.x, uB.y, uC.x, uC.y, uD.x, uD.y);
  t.indices.push(o, o + 1, o + 2, o, o + 2, o + 3);
}

/** A square-section vertical box (fence post) centred at (cx,cz), y0→y1. */
function pushBox(t: StripTarget, cx: number, cz: number, y0: number, y1: number, hw: number): void {
  const corners: [number, number][] = [[cx - hw, cz - hw], [cx + hw, cz - hw], [cx + hw, cz + hw], [cx - hw, cz + hw]];
  const n = new THREE.Vector3();
  const u0 = new THREE.Vector2(0, 0), u1 = new THREE.Vector2(1, 0), u2 = new THREE.Vector2(1, 1), u3 = new THREE.Vector2(0, 1);
  for (let i = 0; i < 4; i++) {
    const [x1, z1] = corners[i];
    const [x2, z2] = corners[(i + 1) % 4];
    const dx = x2 - x1, dz = z2 - z1;
    const len = Math.hypot(dx, dz) || 1;
    n.set(dz / len, 0, -dx / len); // outward for the CCW corner ring
    pushQuad(t,
      new THREE.Vector3(x1, y0, z1), new THREE.Vector3(x2, y0, z2),
      new THREE.Vector3(x2, y1, z2), new THREE.Vector3(x1, y1, z1), n, u0, u1, u2, u3);
  }
  pushQuad(t,
    new THREE.Vector3(cx - hw, y1, cz - hw), new THREE.Vector3(cx + hw, y1, cz - hw),
    new THREE.Vector3(cx + hw, y1, cz + hw), new THREE.Vector3(cx - hw, y1, cz + hw),
    new THREE.Vector3(0, 1, 0), u0, u1, u2, u3);
}

// Picket fence geometry. Every part is a real extruded box (it has depth), so
// the fence reads as a 3-D object from any angle, with see-through gaps between
// the pickets. Spacing is generous to keep the merged mesh affordable even when
// every garden plot gets ringed.
const PICKET_SPACING = 0.18; // centre-to-centre (m) → ~10 cm see-through gaps
const PICKET_HALF_W = 0.04; // half board width along the line → 8 cm pickets
const PICKET_HALF_D = 0.015; // half board depth through the line → 3 cm thick
const RAIL_HALF_D = 0.025; // half depth of the horizontal stringers
const RAIL_H = 0.06; // vertical thickness of each stringer

/**
 * A box with arbitrary footprint: half-width `hw` along the fence tangent
 * (tx,tz) and half-depth `hd` across it, extruded y0→y1. Gives pickets and
 * rails real thickness (unlike a flat quad) so they cast and catch light on
 * every face. Per-face normals, no shared verts — stays crisp without
 * computeVertexNormals.
 */
function pushOrientedBox(
  t: StripTarget, cx: number, cz: number, y0: number, y1: number,
  tx: number, tz: number, hw: number, hd: number,
): void {
  const px = tz, pz = -tx; // unit normal across the line
  const corners: [number, number][] = [
    [cx - tx * hw - px * hd, cz - tz * hw - pz * hd],
    [cx + tx * hw - px * hd, cz + tz * hw - pz * hd],
    [cx + tx * hw + px * hd, cz + tz * hw + pz * hd],
    [cx - tx * hw + px * hd, cz - tz * hw + pz * hd],
  ];
  const n = new THREE.Vector3();
  const u0 = new THREE.Vector2(0, 0), u1 = new THREE.Vector2(1, 0), u2 = new THREE.Vector2(1, 1), u3 = new THREE.Vector2(0, 1);
  for (let i = 0; i < 4; i++) {
    const [x1, z1] = corners[i];
    const [x2, z2] = corners[(i + 1) % 4];
    const dx = x2 - x1, dz = z2 - z1;
    const len = Math.hypot(dx, dz) || 1;
    n.set(dz / len, 0, -dx / len);
    pushQuad(t,
      new THREE.Vector3(x1, y0, z1), new THREE.Vector3(x2, y0, z2),
      new THREE.Vector3(x2, y1, z2), new THREE.Vector3(x1, y1, z1), n, u0, u1, u2, u3);
  }
  // Top cap.
  pushQuad(t,
    new THREE.Vector3(corners[0][0], y1, corners[0][1]), new THREE.Vector3(corners[1][0], y1, corners[1][1]),
    new THREE.Vector3(corners[2][0], y1, corners[2][1]), new THREE.Vector3(corners[3][0], y1, corners[3][1]),
    new THREE.Vector3(0, 1, 0), u0, u1, u2, u3);
}

/**
 * A see-through picket fence: spaced 3-D pickets, two horizontal rails and
 * square posts at ~2.5 m — all extruded boxes with real depth. Used for OSM
 * fences and procedural plot borders.
 */
function appendFenceStrip(
  t: StripTarget, path: [number, number][], height: number,
  heightAt: (x: number, z: number) => number,
): void {
  const pts = densifyPath(path, TERRAIN_STEP);
  const railYs = [height * 0.3, height * 0.72];
  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, z0] = pts[i];
    const [x1, z1] = pts[i + 1];
    const seg = Math.hypot(x1 - x0, z1 - z0);
    if (seg < 1e-4) continue;
    const tx = (x1 - x0) / seg;
    const tz = (z1 - z0) / seg;

    // Two horizontal rails spanning the segment (terrain followed at midpoint).
    const mx = (x0 + x1) / 2;
    const mz = (z0 + z1) / 2;
    const baseM = (heightAt(x0, z0) + heightAt(x1, z1)) / 2;
    for (const ry of railYs) {
      pushOrientedBox(t, mx, mz, baseM + ry, baseM + ry + RAIL_H, tx, tz, seg / 2, RAIL_HALF_D);
    }

    // Pickets at fixed arc-length spacing along this segment.
    let along = PICKET_SPACING * 0.5;
    while (along < seg) {
      const px = x0 + tx * along;
      const pz = z0 + tz * along;
      const by = heightAt(px, pz);
      pushOrientedBox(t, px, pz, by + 0.04, by + height * 0.96, tx, tz, PICKET_HALF_W, PICKET_HALF_D);
      along += PICKET_SPACING;
    }
  }
  // Square posts at ~2.5 m, a touch taller than the pickets.
  for (const [x, z] of densifyPath(path, 2.5)) {
    const y0 = heightAt(x, z);
    pushBox(t, x, z, y0, y0 + height, 0.06);
  }
}

/**
 * Flat double-sided vertical strip down the centreline — used as the collider
 * centreline for walls.
 */
function appendFlatStrip(
  t: StripTarget, path: [number, number][], height: number,
  heightAt: (x: number, z: number) => number, uPerMeter: number,
): void {
  const pts = densifyPath(path, TERRAIN_STEP);
  let dist = 0;
  const n = new THREE.Vector3(); // recomputed below; flat strip uses face normal
  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, z0] = pts[i];
    const [x1, z1] = pts[i + 1];
    const seg = Math.hypot(x1 - x0, z1 - z0);
    if (seg < 1e-4) continue;
    const y0 = heightAt(x0, z0);
    const y1 = heightAt(x1, z1);
    // Face normal = horizontal perpendicular (double-sided handles the back).
    n.set(-(z1 - z0) / seg, 0, (x1 - x0) / seg);
    const b0 = new THREE.Vector3(x0, y0, z0);
    const b1 = new THREE.Vector3(x1, y1, z1);
    const tp0 = new THREE.Vector3(x0, y0 + height, z0);
    const tp1 = new THREE.Vector3(x1, y1 + height, z1);
    const u0 = dist * uPerMeter;
    const u1 = (dist + seg) * uPerMeter;
    pushQuad(t, b0, b1, tp1, tp0, n,
      new THREE.Vector2(u0, 0), new THREE.Vector2(u1, 0),
      new THREE.Vector2(u1, 1), new THREE.Vector2(u0, 1));
    dist += seg;
  }
}

/**
 * Thick box strip: offset left/right rails plus a top cap, with crisp per-face
 * normals (faces don't share vertices, so computeVertexNormals isn't needed and
 * walls stay sharp). Used for walls and hedges.
 */
function appendBoxStrip(
  t: StripTarget, path: [number, number][], height: number, thickness: number,
  heightAt: (x: number, z: number) => number, uPerMeter: number,
): void {
  const pts = densifyPath(path, TERRAIN_STEP);
  const { pairs } = buildRibbon(pts, thickness);
  if (pairs.length < 2) return;
  let dist = 0;
  const nL = new THREE.Vector3();
  const nR = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  for (let i = 0; i < pairs.length - 1; i++) {
    const a = pairs[i];
    const b = pairs[i + 1];
    const seg = Math.hypot(b.lx - a.lx, b.lz - a.lz);
    if (seg < 1e-4) continue;
    const yL0 = heightAt(a.lx, a.lz);
    const yL1 = heightAt(b.lx, b.lz);
    const yR0 = heightAt(a.rx, a.rz);
    const yR1 = heightAt(b.rx, b.rz);
    const top = Math.max(yL0, yL1, yR0, yR1) + height;
    const u0 = dist * uPerMeter;
    const u1 = (dist + seg) * uPerMeter;
    const uv = (u: number, v: number) => new THREE.Vector2(u, v);

    // Outward perpendiculars (left rail faces +perp, right rail faces -perp).
    nL.set(-(b.lz - a.lz) / seg, 0, b.lx - a.lx).normalize();
    nR.copy(nL).negate();

    const Lb0 = new THREE.Vector3(a.lx, yL0, a.lz);
    const Lb1 = new THREE.Vector3(b.lx, yL1, b.lz);
    const Lt0 = new THREE.Vector3(a.lx, top, a.lz);
    const Lt1 = new THREE.Vector3(b.lx, top, b.lz);
    const Rb0 = new THREE.Vector3(a.rx, yR0, a.rz);
    const Rb1 = new THREE.Vector3(b.rx, yR1, b.rz);
    const Rt0 = new THREE.Vector3(a.rx, top, a.rz);
    const Rt1 = new THREE.Vector3(b.rx, top, b.rz);

    pushQuad(t, Lb0, Lb1, Lt1, Lt0, nL, uv(u0, 0), uv(u1, 0), uv(u1, 1), uv(u0, 1));
    pushQuad(t, Rb1, Rb0, Rt0, Rt1, nR, uv(u1, 0), uv(u0, 0), uv(u0, 1), uv(u1, 1));
    pushQuad(t, Lt0, Lt1, Rt1, Rt0, up, uv(u0, 0), uv(u1, 0), uv(u1, 1), uv(u0, 1));
    dist += seg;
  }
}

function toMesh(t: StripTarget, mat: THREE.Material): THREE.Mesh | null {
  if (t.indices.length === 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(t.positions, 3));
  geo.setAttribute("normal", new THREE.Float32BufferAttribute(t.normals, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(t.uvs, 2));
  geo.setIndex(t.indices);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

const HEDGE_SUMMER = new THREE.Color(0x3f6e34);
const HEDGE_WINTER = new THREE.Color(0xb9c4bd); // snow-dusted sage

/** Residential kinds that get a procedural garden fence when OSM maps none. */
const FENCED_KINDS = new Set(["house", "block", "commercial"]);

/**
 * Fallback plot fences when OSM has no barriers: ring each residential plot with
 * a low timber fence, approximated by scaling the building footprint about its
 * centroid (a garden boundary). Mirrors the procedural lamp/power fallbacks.
 * Real OSM barriers (or, later, GUGiK cadastral parcels) win when present.
 */
function proceduralFences(world: WorldData): BarrierData[] {
  const out: BarrierData[] = [];
  const SCALE = 1.8; // footprint → garden-plot boundary
  for (const b of world.buildings) {
    if (!FENCED_KINDS.has(b.kind) || b.footprint.length < 3) continue;
    const [cx, cz] = polygonCentroid(b.footprint);
    const ring = b.footprint.map(([x, z]) => [cx + (x - cx) * SCALE, cz + (z - cz) * SCALE] as [number, number]);
    ring.push(ring[0]); // close the loop so the fence rings the whole plot
    out.push({ path: ring, kind: "fence", height: 1.3 });
  }
  return out;
}

export interface FencesResult {
  group: THREE.Group;
  colliderVertices: Float32Array;
  colliderIndices: Uint32Array;
  setSeason(s: SeasonAppearance): void;
  /** Toggle plot-border / fence rendering (walls + hedges stay). */
  setBordersVisible(v: boolean): void;
}

export function buildFences(world: WorldData, heightAt: (x: number, z: number) => number): FencesResult {
  const group = new THREE.Group();
  group.name = "fences";
  // Real OSM barriers win; otherwise fall back to procedural garden fences.
  const barriers: BarrierData[] =
    world.barriers && world.barriers.length > 0 ? world.barriers : proceduralFences(world);
  const half = world.sizeMeters / 2;

  const wall = newTarget();
  const fence = newTarget();
  const hedge = newTarget();
  // Collider centreline strip for solid barriers (walls + fences), one trimesh.
  const collider = newTarget();

  const clamp = (path: [number, number][]): [number, number][] =>
    path.map(([x, z]) => [Math.max(-half, Math.min(half, x)), Math.max(-half, Math.min(half, z))] as [number, number]);

  for (const bar of barriers) {
    if (bar.path.length < 2) continue;
    const path = clamp(bar.path);
    if (bar.kind === "wall") {
      appendBoxStrip(wall, path, bar.height, 0.18, heightAt, 0.4);
      appendFlatStrip(collider, path, bar.height, heightAt, 1); // walls block
    } else if (bar.kind === "fence") {
      // Modelled panel + posts (depth), and no collider — low garden fences /
      // plot borders are passable, so the panel toggle fully removes them.
      appendFenceStrip(fence, path, bar.height, heightAt);
    } else {
      appendBoxStrip(hedge, path, bar.height, 0.45, heightAt, 0.3); // passable
    }
  }

  const wallMesh = toMesh(wall, new THREE.MeshStandardMaterial({ color: 0xb7b1a4, roughness: 0.95 }));
  if (wallMesh) group.add(wallMesh);

  // Picket fence: solid 3-D pickets, rails and posts. Warm weathered-timber
  // brown (not painted white).
  const fenceMesh = toMesh(fence, new THREE.MeshStandardMaterial({ color: 0x6e4a2b, roughness: 0.9 }));
  if (fenceMesh) group.add(fenceMesh);

  const hedgeMat = new THREE.MeshStandardMaterial({ color: HEDGE_SUMMER, roughness: 1.0 });
  const hedgeMesh = toMesh(hedge, hedgeMat);
  if (hedgeMesh) group.add(hedgeMesh);

  return {
    group,
    colliderVertices: new Float32Array(collider.positions),
    colliderIndices: new Uint32Array(collider.indices),
    setSeason(s: SeasonAppearance) {
      // Green in summer/spring, warm-dulled in autumn (via groundTint), and
      // snowed-over in winter (lerp toward the sage-white winter color).
      hedgeMat.color.copy(HEDGE_SUMMER).lerp(HEDGE_WINTER, s.snow).multiply(s.groundTint);
    },
    setBordersVisible(v: boolean) {
      if (fenceMesh) fenceMesh.visible = v;
    },
  };
}
