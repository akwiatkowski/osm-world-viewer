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
import { buildRibbon } from "./geometry";
import { densifyPath } from "./roads";
import type { SeasonAppearance } from "./season";
import type { BarrierData, WorldData } from "./types";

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

/**
 * Flat double-sided vertical strip down the centreline. Used for fences (the
 * picket texture carries the gaps) and as the collider centreline for walls.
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

/** Small alpha-tested picket texture: vertical staves + two rails, gaps between. */
function picketTexture(): THREE.Texture {
  const c = document.createElement("canvas");
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext("2d")!;
  ctx.clearRect(0, 0, 64, 64);
  ctx.fillStyle = "#9b7d52"; // weathered timber
  // Four staves, 8 px wide, 8 px gaps.
  for (let i = 0; i < 4; i++) ctx.fillRect(i * 16 + 2, 4, 8, 60);
  // Two horizontal rails.
  ctx.fillRect(0, 16, 64, 6);
  ctx.fillRect(0, 44, 64, 6);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const HEDGE_SUMMER = new THREE.Color(0x3f6e34);
const HEDGE_WINTER = new THREE.Color(0xb9c4bd); // snow-dusted sage

export interface FencesResult {
  group: THREE.Group;
  colliderVertices: Float32Array;
  colliderIndices: Uint32Array;
  setSeason(s: SeasonAppearance): void;
}

export function buildFences(world: WorldData, heightAt: (x: number, z: number) => number): FencesResult {
  const group = new THREE.Group();
  group.name = "fences";
  const barriers: BarrierData[] = world.barriers ?? [];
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
      appendFlatStrip(collider, path, bar.height, heightAt, 1);
    } else if (bar.kind === "fence") {
      appendFlatStrip(fence, path, bar.height, heightAt, 1 / 1.2); // one picket tile per 1.2 m
      appendFlatStrip(collider, path, bar.height, heightAt, 1);
    } else {
      appendBoxStrip(hedge, path, bar.height, 0.45, heightAt, 0.3); // passable
    }
  }

  const wallMesh = toMesh(wall, new THREE.MeshStandardMaterial({ color: 0xb7b1a4, roughness: 0.95 }));
  if (wallMesh) group.add(wallMesh);

  const fenceMesh = toMesh(fence, new THREE.MeshStandardMaterial({
    map: picketTexture(), roughness: 0.85, side: THREE.DoubleSide, alphaTest: 0.5,
  }));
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
  };
}
