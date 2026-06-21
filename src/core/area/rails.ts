/**
 * Railways: track beds draped over the terrain (ballast + creosote-sleeper
 * texture) with two steel rails on top, plus raised platform slabs. One merged
 * mesh per material class (active ballast, weathered ballast, steel rails,
 * rusty rails, platforms) — a handful of draw calls for the whole network.
 *
 * Station *names* are floating labels (see labels.ts); this module is the
 * physical track. Disused/abandoned lines render weathered (mossy bed, rusty
 * rail). Track crossing water is lifted onto a bridge deck with piers, matching
 * the road bridge treatment.
 */

import * as THREE from "three";
import { buildRibbon, densifyPath } from "@world-viewer/geometry";
import { railBedTexture } from "@world-viewer/textures";
import type { Vec2, WorldData } from "@world-viewer/types";
import type { Terrain } from "@world-viewer/core/area/terrain";
import { buildBridgeGeometry, computeBridgeSpans, findSpan } from "@world-viewer/core/area/bridge";

// Standard gauge (m) — the rail-to-rail spacing. Polish network is 1435 mm.
export const GAUGE = 1.435;
// Visual rail-head width (m) — wider than the real ~70 mm so a single rail is
// legible from a distance without a dedicated texture.
const RAIL_W = 0.14;
// Rail head height above terrain (ballast crown ~0.18 m + rail ~0.14 m).
const RAIL_TOP_Y = 0.3;
export const BALLAST_W = 3.2;          // mainline ballast bed width (m)
export const SERVICE_BALLAST_W = 2.4;  // sidings/yards/spurs sit on a narrower bed
const BALLAST_LIFT = 0.22;      // bed surface above terrain (reads as a built embankment)
const PLATFORM_H = 0.75;        // platform slab top above terrain
const PLATFORM_W = 3.4;         // width for linear (non-area) platforms
const DENSIFY_M = 2.5;          // finer resample so long tracks curve smoothly

// --- Overhead line equipment (catenary) on electrified track ---------------
const MAST_SPACING = 55;     // m between masts (real spans are 40–65 m)
const MAST_OFFSET = 2.5;
const CONTACT_H = 5.4;
const MESSENGER_H = 6.3;
const CAT_SAG = 0.55;
const CONTACT_SAG = 0.08;
const WIRE_SAMPLES = 6;
const DROPPERS = 4;

interface Buf {
  positions: number[];
  uvs: number[];
  indices: number[];
}
const buf = (): Buf => ({ positions: [], uvs: [], indices: [] });

type HeightFn = (x: number, z: number) => number;

/** A terrain-draped quad strip (ballast bed / linear platform). UVs in metres. */
function appendRibbon(t: Buf, path: Vec2[], y: number[], width: number): void {
  const { pairs } = buildRibbon(path, width);
  if (pairs.length < 2) return;
  const off = t.positions.length / 3;
  for (const p of pairs) {
    t.positions.push(p.lx, y[p.i], p.lz, p.rx, y[p.i], p.rz);
    t.uvs.push(0, p.dist, 1, p.dist);
  }
  for (let i = 0; i < pairs.length - 1; i++) {
    const a = off + i * 2;
    t.indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }
}

/** The two steel rails: thin strips at ±GAUGE/2, riding RAIL_TOP_Y above the ballast y. */
function appendRails(t: Buf, path: Vec2[], y: number[]): void {
  const { pairs } = buildRibbon(path, GAUGE);
  if (pairs.length < 2) return;
  const half = RAIL_W / 2;
  for (const which of ["l", "r"] as const) {
    const off = t.positions.length / 3;
    for (const p of pairs) {
      let dx = p.rx - p.lx;
      let dz = p.rz - p.lz;
      const len = Math.hypot(dx, dz) || 1;
      dx /= len; dz /= len;
      const cx = which === "l" ? p.lx : p.rx;
      const cz = which === "l" ? p.lz : p.rz;
      const ax = cx + dx * half, az = cz + dz * half;
      const bx = cx - dx * half, bz = cz - dz * half;
      const ry = y[p.i] + RAIL_TOP_Y;
      t.positions.push(ax, ry, az, bx, ry, bz);
      t.uvs.push(0, 0, 1, 0);
    }
    for (let i = 0; i < pairs.length - 1; i++) {
      const a = off + i * 2;
      t.indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }
  }
}

/** A flat platform slab from a closed ring, fan-triangulated, level at +PLATFORM_H. */
function appendPlatformArea(t: Buf, ring: Vec2[], heightAt: HeightFn): void {
  if (ring.length < 3) return;
  const off = t.positions.length / 3;
  for (const [x, z] of ring) {
    t.positions.push(x, heightAt(x, z) + PLATFORM_H, z);
    t.uvs.push(0, 0);
  }
  for (let i = 1; i < ring.length - 1; i++) {
    t.indices.push(off, off + i, off + i + 1);
  }
}

/** Per-vertex horizontal unit perpendicular to the track (the cross direction). */
function perpAt(path: Vec2[], i: number): THREE.Vector2 {
  let dx = 0;
  let dz = 0;
  if (i > 0) { dx += path[i][0] - path[i - 1][0]; dz += path[i][1] - path[i - 1][1]; }
  if (i < path.length - 1) { dx += path[i + 1][0] - path[i][0]; dz += path[i + 1][1] - path[i][1]; }
  const len = Math.hypot(dx, dz) || 1;
  return new THREE.Vector2(-dz / len, dx / len);
}

interface Mast { x: number; z: number; y: number; perp: THREE.Vector2; }

function appendCatenary(path: Vec2[], y: number[], masts: Mast[], wire: number[]): void {
  if (path.length < 2) return;

  const anchors: number[] = [0];
  let dist = 0;
  for (let i = 1; i < path.length; i++) {
    dist += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
    if (dist >= MAST_SPACING || i === path.length - 1) {
      anchors.push(i);
      dist = 0;
    }
  }
  if (anchors[anchors.length - 1] !== path.length - 1) {
    anchors.push(path.length - 1);
  }

  for (const i of anchors) {
    masts.push({ x: path[i][0], z: path[i][1], y: y[i], perp: perpAt(path, i) });
  }

  for (let k = 0; k < anchors.length - 1; k++) {
    const i0 = anchors[k];
    const i1 = anchors[k + 1];
    const [x0, z0] = path[i0];
    const [x1, z1] = path[i1];
    const y0 = y[i0];
    const y1 = y[i1];
    if (Math.hypot(x1 - x0, z1 - z0) < 0.1) continue;

    const my0 = y0 + RAIL_TOP_Y + MESSENGER_H;
    const my1 = y1 + RAIL_TOP_Y + MESSENGER_H;
    const cy0 = y0 + RAIL_TOP_Y + CONTACT_H;
    const cy1 = y1 + RAIL_TOP_Y + CONTACT_H;

    const at = (t: number, base0: number, base1: number, sag: number): THREE.Vector3 => {
      const x = x0 * (1 - t) + x1 * t;
      const z = z0 * (1 - t) + z1 * t;
      const yv = base0 * (1 - t) + base1 * t - sag * 4 * t * (1 - t);
      return new THREE.Vector3(x, yv, z);
    };

    let pm: THREE.Vector3 | null = null;
    let pc: THREE.Vector3 | null = null;
    for (let s = 0; s <= WIRE_SAMPLES; s++) {
      const t = s / WIRE_SAMPLES;
      const m = at(t, my0, my1, CAT_SAG);
      const c = at(t, cy0, cy1, CONTACT_SAG);
      if (pm) wire.push(pm.x, pm.y, pm.z, m.x, m.y, m.z);
      if (pc) wire.push(pc.x, pc.y, pc.z, c.x, c.y, c.z);
      pm = m; pc = c;
    }
    for (let d = 1; d <= DROPPERS; d++) {
      const t = d / (DROPPERS + 1);
      const m = at(t, my0, my1, CAT_SAG);
      const c = at(t, cy0, cy1, CONTACT_SAG);
      wire.push(m.x, m.y, m.z, c.x, c.y, c.z);
    }
  }
}

function finalize(t: Buf, mat: THREE.Material, group: THREE.Group, textured: boolean): void {
  if (t.indices.length === 0) return;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(t.positions, 3));
  if (textured) geo.setAttribute("uv", new THREE.Float32BufferAttribute(t.uvs, 2));
  geo.setIndex(t.indices);
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  group.add(mesh);
}

export function buildRails(world: WorldData, terrain: Terrain): THREE.Group {
  const group = new THREE.Group();
  group.name = "rails";

  const activeBallast = buf();
  const weatheredBallast = buf();
  const activeRails = buf();
  const weatheredRails = buf();
  const platforms = buf();
  const bridge = buf();

  const masts: Mast[] = [];
  const wire: number[] = [];

  const rails = world.rails ?? [];
  const half = world.sizeMeters / 2;
  const clamp = ([x, z]: Vec2): Vec2 => [Math.max(-half, Math.min(half, x)), Math.max(-half, Math.min(half, z))];

  for (const rail of rails) {
    const path = densifyPath(rail.path.map(clamp), DENSIFY_M);
    const spans = computeBridgeSpans(path, world);
    const width = rail.service ? SERVICE_BALLAST_W : BALLAST_W;
    const weathered = rail.state !== "active";

    const y: number[] = path.map((_, i) => {
      const span = findSpan(i, spans);
      if (span) {
        const { y0, y1 } = terrain.bridgeDeckHeight(path, span);
        const t = path.length === 1 ? 0 : (i - span.start) / (span.end - span.start);
        return y0 * (1 - t) + y1 * t - BALLAST_LIFT; // deck sits on top of ballast
      }
      return terrain.heightAt(path[i][0], path[i][1]) + BALLAST_LIFT;
    });

    const ballast = weathered ? weatheredBallast : activeBallast;
    appendRibbon(ballast, path, y, width);
    appendRails(weathered ? weatheredRails : activeRails, path, y);

    if (rail.electrified) {
      appendCatenary(path, y, masts, wire);
    }

    if (spans.length > 0) {
      const deck = buildBridgeGeometry(path, y.map((v) => v + BALLAST_LIFT), spans, width, terrain);
      bridge.positions.push(...deck.positions);
      bridge.uvs.push(...deck.uvs);
      bridge.indices.push(...deck.indices);
    }
  }

  for (const platform of world.platforms ?? []) {
    if (platform.area) {
      appendPlatformArea(platforms, platform.path.map(clamp), (x, z) => terrain.heightAt(x, z));
    } else {
      appendRibbon(platforms, platform.path.map(clamp), platform.path.map(([x, z]) => terrain.heightAt(x, z) + PLATFORM_H), PLATFORM_W);
    }
  }

  finalize(activeBallast, new THREE.MeshStandardMaterial({ map: railBedTexture(), roughness: 1.0, color: 0xffffff }), group, true);
  finalize(weatheredBallast, new THREE.MeshStandardMaterial({ map: railBedTexture(), roughness: 1.0, color: 0x8a9a7a }), group, true);
  finalize(activeRails, new THREE.MeshStandardMaterial({ color: 0xaaaaaa, roughness: 0.35, metalness: 0.7 }), group, false);
  finalize(weatheredRails, new THREE.MeshStandardMaterial({ color: 0x7a6a5a, roughness: 0.7, metalness: 0.4 }), group, false);
  finalize(platforms, new THREE.MeshStandardMaterial({ color: 0x9a9894, roughness: 0.9 }), group, false);
  finalize(bridge, new THREE.MeshStandardMaterial({ color: 0x9a9a9a, roughness: 0.9, side: THREE.DoubleSide }), group, true);

  if (masts.length > 0) {
    // Vertical pole from track-side base up to the wire-attachment height.
    const poleGeo = new THREE.BoxGeometry(0.3, 1, 0.3);
    poleGeo.translate(0, 0.5, 0);
    const mastMat = new THREE.MeshStandardMaterial({ color: 0x6a6a6a, roughness: 0.8 });
    const inst = new THREE.InstancedMesh(poleGeo, mastMat, masts.length);
    const dummy = new THREE.Object3D();
    const armLines: number[] = [];
    for (let i = 0; i < masts.length; i++) {
      const m = masts[i];
      const mx = m.x + m.perp.x * MAST_OFFSET;
      const mz = m.z + m.perp.y * MAST_OFFSET;
      const baseY = terrain.heightAt(mx, mz);
      const attachY = m.y + RAIL_TOP_Y + MESSENGER_H;
      const h = Math.max(0.1, attachY - baseY);
      dummy.position.set(mx, baseY, mz);
      dummy.scale.set(1, h, 1);
      dummy.rotation.set(0, 0, 0);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
      // Horizontal arm from pole top to the track-centre attachment point.
      armLines.push(mx, attachY, mz, m.x, attachY, m.z);
    }
    inst.castShadow = true;
    inst.receiveShadow = true;
    group.add(inst);

    if (armLines.length > 0) {
      const armGeo = new THREE.BufferGeometry();
      armGeo.setAttribute("position", new THREE.Float32BufferAttribute(armLines, 3));
      const armMat = new THREE.LineBasicMaterial({ color: 0x555555 });
      group.add(new THREE.LineSegments(armGeo, armMat));
    }
  }

  if (wire.length > 0) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(wire, 3));
    const mat = new THREE.LineBasicMaterial({ color: 0x555555 });
    group.add(new THREE.LineSegments(geo, mat));
  }

  return group;
}
