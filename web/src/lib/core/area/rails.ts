/**
 * Railways: track beds draped over the terrain (ballast + creosote-sleeper
 * texture) with two steel rails on top, plus raised platform slabs. One merged
 * mesh per material class (active ballast, weathered ballast, steel rails,
 * rusty rails, platforms) — a handful of draw calls for the whole network.
 *
 * Station *names* are floating labels (see labels.ts); this module is the
 * physical track. Geometry reuses the same terrain-following ribbon machinery
 * as roads/fences. Disused/abandoned lines render weathered (mossy bed, rusty
 * rail) so a closed branch reads differently from a live main line.
 */

import * as THREE from "three";
import { buildRibbon, densifyPath } from "@world-viewer/geometry";
import { railBedTexture } from "@world-viewer/textures";
import type { PlatformData, RailData, Vec2, WorldData } from "@world-viewer/types";

// Standard gauge (m) — the rail-to-rail spacing. Polish network is 1435 mm.
const GAUGE = 1.435;
// Visual rail-head width (m) — wider than the real ~70 mm so a single rail is
// legible from a distance without a dedicated texture.
const RAIL_W = 0.14;
// Rail head height above terrain (ballast crown ~0.18 m + rail ~0.14 m).
const RAIL_TOP_Y = 0.3;
const BALLAST_W = 3.2;          // mainline ballast bed width (m)
const SERVICE_BALLAST_W = 2.4;  // sidings/yards/spurs sit on a narrower bed
const BALLAST_LIFT = 0.12;      // bed surface above terrain (avoids z-fighting)
const PLATFORM_H = 0.55;        // platform slab top above terrain
const PLATFORM_W = 3.4;         // width for linear (non-area) platforms
const DENSIFY_M = 5;            // resample step so long tracks follow terrain

// --- Overhead line equipment (catenary) on electrified track ---------------
// Polish 3 kV DC traction: a contact wire the pantograph slides along, hung
// from a sagging messenger (catenary) wire by vertical droppers, carried on
// side masts with a cantilever arm reaching over the track.
const MAST_SPACING = 55;     // m between masts (real spans are 40–65 m)
const MAST_OFFSET = 2.5;     // mast stands this far to the side of track centre
const MAST_H = 6.6;          // mast height above terrain (m)
const CONTACT_H = 5.4;       // contact wire height above the rail
const MESSENGER_H = 6.3;     // messenger wire height at the masts
const CAT_SAG = 0.55;        // messenger mid-span droop (m)
const CONTACT_SAG = 0.08;    // contact wire stays nearly level
const WIRE_SAMPLES = 6;      // sub-segments per messenger span (smooth sag)
const DROPPERS = 3;          // vertical droppers per span (messenger→contact)

interface Buf {
  positions: number[];
  uvs: number[];
  indices: number[];
}
const buf = (): Buf => ({ positions: [], uvs: [], indices: [] });

type HeightFn = (x: number, z: number) => number;

/** A terrain-draped quad strip (ballast bed / linear platform). UVs in metres. */
function appendRibbon(t: Buf, path: Vec2[], width: number, heightAt: HeightFn, lift: number): void {
  const { pairs } = buildRibbon(path, width);
  if (pairs.length < 2) return;
  const off = t.positions.length / 3;
  for (const p of pairs) {
    t.positions.push(p.lx, heightAt(p.lx, p.lz) + lift, p.lz, p.rx, heightAt(p.rx, p.rz) + lift, p.rz);
    t.uvs.push(0, p.dist, 1, p.dist);
  }
  for (let i = 0; i < pairs.length - 1; i++) {
    const a = off + i * 2;
    t.indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }
}

/** The two steel rails: thin strips at ±GAUGE/2, riding RAIL_TOP_Y above terrain. */
function appendRails(t: Buf, path: Vec2[], heightAt: HeightFn): void {
  const { pairs } = buildRibbon(path, GAUGE);
  if (pairs.length < 2) return;
  // pairs.l* / pairs.r* are already the two rail centrelines; the unit vector
  // between them is the cross-track perpendicular we widen each rail along.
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
      t.positions.push(ax, heightAt(ax, az) + RAIL_TOP_Y, az, bx, heightAt(bx, bz) + RAIL_TOP_Y, bz);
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

/** Mast anchor (track-side base) accumulated for the instanced catenary masts. */
interface Mast { x: number; z: number; perp: THREE.Vector2; }

/**
 * Build the overhead contact line along an electrified track: mast anchors
 * (one side, every ~MAST_SPACING) plus messenger + contact wires and droppers
 * appended to `wire` (a flat vertex list for one merged LineSegments).
 */
function appendCatenary(path: Vec2[], heightAt: HeightFn, masts: Mast[], seen: Set<string>, wire: number[]): void {
  if (path.length < 2) return;
  for (let i = 0; i < path.length; i++) {
    const [x, z] = path[i];
    const key = `${Math.round(x)},${Math.round(z)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    masts.push({ x, z, perp: perpAt(path, i) });
  }
  for (let i = 0; i < path.length - 1; i++) {
    const [x0, z0] = path[i];
    const [x1, z1] = path[i + 1];
    if (Math.hypot(x1 - x0, z1 - z0) < 0.1) continue;
    const my0 = heightAt(x0, z0) + MESSENGER_H, my1 = heightAt(x1, z1) + MESSENGER_H;
    const cy0 = heightAt(x0, z0) + CONTACT_H, cy1 = heightAt(x1, z1) + CONTACT_H;
    // Messenger (sagging) and contact (near-level) wires, both over the centreline.
    const at = (t: number, base0: number, base1: number, sag: number): THREE.Vector3 => {
      const x = x0 * (1 - t) + x1 * t;
      const z = z0 * (1 - t) + z1 * t;
      const y = base0 * (1 - t) + base1 * t - sag * 4 * t * (1 - t);
      return new THREE.Vector3(x, y, z);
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
    // Vertical droppers tying contact wire up to the messenger.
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

export function buildRails(world: WorldData, heightAt: HeightFn): THREE.Group {
  const group = new THREE.Group();
  group.name = "rails";
  const half = world.sizeMeters / 2;
  const clamp = (p: Vec2[]): Vec2[] =>
    densifyPath(p, DENSIFY_M).map(([x, z]) =>
      [Math.max(-half, Math.min(half, x)), Math.max(-half, Math.min(half, z))] as Vec2);

  // Active vs weathered (disused/abandoned) get separate beds + rails.
  const ballastActive = buf();
  const ballastOld = buf();
  const railsActive = buf();
  const railsOld = buf();
  const platforms = buf();

  // Catenary accumulators (masts deduped across shared track nodes).
  const masts: Mast[] = [];
  const mastSeen = new Set<string>();
  const wireVerts: number[] = [];

  for (const r of (world.rails ?? []) as RailData[]) {
    if (r.path.length < 2) continue;
    const path = clamp(r.path);
    const old = r.state !== "active";
    const width = r.service ? SERVICE_BALLAST_W : BALLAST_W;
    appendRibbon(old ? ballastOld : ballastActive, path, width, heightAt, BALLAST_LIFT);
    appendRails(old ? railsOld : railsActive, path, heightAt);
    // Overhead line only on live electrified track; masts at MAST_SPACING.
    // Filter to in-tile points (terrain is only valid here) rather than clamp,
    // so masts/wires don't pile up on the tile boundary like a clamped ribbon would.
    if (r.electrified && !old) {
      const cat = densifyPath(r.path, MAST_SPACING).filter(([x, z]) =>
        x >= -half && x <= half && z >= -half && z <= half);
      appendCatenary(cat, heightAt, masts, mastSeen, wireVerts);
    }
  }

  for (const p of (world.platforms ?? []) as PlatformData[]) {
    if (p.path.length < 2) continue;
    if (p.area) appendPlatformArea(platforms, p.path, heightAt);
    else appendRibbon(platforms, clamp(p.path), PLATFORM_W, heightAt, PLATFORM_H);
  }

  const bedTex = railBedTexture();
  finalize(ballastActive, new THREE.MeshStandardMaterial({ map: bedTex, roughness: 1 }), group, true);
  // Weathered bed: same ties, tinted mossy/overgrown via the material colour.
  finalize(ballastOld, new THREE.MeshStandardMaterial({ map: bedTex, color: 0x6f7355, roughness: 1 }), group, true);
  finalize(railsActive, new THREE.MeshStandardMaterial({ color: 0xacb2b8, metalness: 0.8, roughness: 0.35 }), group, false);
  finalize(railsOld, new THREE.MeshStandardMaterial({ color: 0x7a5236, metalness: 0.15, roughness: 0.9 }), group, false);
  finalize(platforms, new THREE.MeshStandardMaterial({ color: 0xc2bdb4, roughness: 0.9, side: THREE.DoubleSide }), group, false);

  // --- Catenary masts (instanced pole + cantilever arm) + wires -------------
  if (masts.length > 0) {
    const mastMat = new THREE.MeshStandardMaterial({ color: 0x8a8f94, roughness: 0.55, metalness: 0.4 });
    // Pole stands at the track-side offset; tapers slightly toward the top.
    const poleGeo = new THREE.CylinderGeometry(0.09, 0.13, MAST_H, 6);
    poleGeo.translate(0, MAST_H / 2, 0);
    const poleMesh = new THREE.InstancedMesh(poleGeo, mastMat, masts.length);
    poleMesh.castShadow = true;
    // Cantilever arm reaches from the pole back over the track centreline,
    // sitting just above the contact wire (registration height).
    const armLen = MAST_OFFSET + 0.3;
    const armGeo = new THREE.BoxGeometry(armLen, 0.09, 0.1);
    armGeo.translate(-armLen / 2, CONTACT_H + 0.85, 0); // extends in -X toward the track
    const armMesh = new THREE.InstancedMesh(armGeo, mastMat, masts.length);
    armMesh.castShadow = true;

    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const pos = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    const one = new THREE.Vector3(1, 1, 1);
    masts.forEach((mast, i) => {
      // Pole base sits MAST_OFFSET to the side; +X of the arm points outward
      // (+perp), so its -X span reaches in over the centreline.
      const bx = mast.x + mast.perp.x * MAST_OFFSET;
      const bz = mast.z + mast.perp.y * MAST_OFFSET;
      const y = heightAt(bx, bz);
      m.makeTranslation(bx, y, bz);
      poleMesh.setMatrixAt(i, m);
      pos.set(bx, y, bz);
      q.setFromAxisAngle(up, Math.atan2(mast.perp.y, mast.perp.x));
      m.compose(pos, q, one);
      armMesh.setMatrixAt(i, m);
    });
    group.add(poleMesh, armMesh);
  }

  if (wireVerts.length > 0) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(wireVerts, 3));
    group.add(new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: 0x26262a })));
  }

  return group;
}
