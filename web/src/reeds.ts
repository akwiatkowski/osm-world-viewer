/**
 * Reeds & cattails at water edges. Instanced alpha-card tufts placed in a
 * shallow band around pond rings, along stream banks, and densely inside
 * natural=wetland polygons. They sway in the wind (same vertex trick as the
 * grass) and tint brown for autumn/winter — dead reeds stand upright through
 * the cold, so unlike grass they are never hidden.
 */

import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { MeshStandardNodeMaterial } from "three/webgpu";
import { cos, float, Fn, instanceIndex, positionLocal, sin, smoothstep, uniform, vec3 } from "three/tsl";
import type { Vec2, WorldData } from "./types";
import { buildRibbon, distSqToPolyline, makeRng, scatterInPolygon } from "./geometry";
import { densifyPath } from "./roads";
import type { SeasonAppearance } from "./season";
import { reedBladeTexture } from "./textures";

const MAX_REEDS = 30000;
/** Reeds sit within this many metres of a water edge (the shallow margin). */
const EDGE_BAND = 1.6;
/** Scatter spacing in the edge band and inside wetlands. */
const REED_SPACING = 1.1;

/** Reed base color per season (material tint over the near-white card). */
function reedColor(name: string): THREE.Color {
  switch (name) {
    case "autumn":
      return new THREE.Color(0x9c7b38); // tan, going over
    case "winter":
      return new THREE.Color(0xab9c7a); // pale dead straw, still standing
    case "spring":
      return new THREE.Color(0x74a850); // fresh
    default:
      return new THREE.Color(0x5e8a44); // summer green
  }
}

export interface ReedsResult {
  group: THREE.Group;
  update(time: number): void;
  setSeason(s: SeasonAppearance): void;
}

/** Crossed-quad card, base at y=0, top at y=1 (scaled per instance). */
function reedGeometry(): THREE.BufferGeometry {
  const a = new THREE.PlaneGeometry(1, 1);
  a.translate(0, 0.5, 0);
  const b = a.clone();
  b.rotateY(Math.PI / 2);
  // mergeGeometries keeps the PlaneGeometry UVs (unlike the manual merge in
  // vegetation.ts), so the reed texture maps correctly with v=0 at the base.
  return mergeGeometries([a, b]);
}

export function buildReeds(world: WorldData, heightAt: (x: number, z: number) => number): ReedsResult {
  const rng = makeRng(2027);
  const group = new THREE.Group();
  group.name = "reeds";

  const spots: Vec2[] = [];

  // --- Pond edges: the shallow band just inside each water ring -------------
  for (const poly of world.water) {
    if (poly.length < 3) continue;
    const closed = [...poly, poly[0]]; // close the ring for distance tests
    const bandSq = EDGE_BAND * EDGE_BAND;
    for (const [x, z] of scatterInPolygon(poly, REED_SPACING, rng)) {
      if (distSqToPolyline(x, z, closed) < bandSq) spots.push([x, z]);
      if (spots.length >= MAX_REEDS) break;
    }
  }

  // --- Wetlands: dense throughout (this is where reeds actually grow) -------
  for (const poly of world.wetlands) {
    if (poly.length < 3) continue;
    for (const xz of scatterInPolygon(poly, REED_SPACING * 1.2, rng)) {
      spots.push(xz);
      if (spots.length >= MAX_REEDS) break;
    }
  }

  // --- Stream banks: reeds at the outer edge of each waterway ribbon --------
  for (const ww of world.waterways) {
    const path = densifyPath(ww.path, REED_SPACING);
    const { pairs } = buildRibbon(path, ww.width + EDGE_BAND); // edge ≈ bank
    for (const p of pairs) {
      // Jitter slightly outward so they don't form two ruler-straight lines.
      const jx = (rng() - 0.5) * 0.6;
      const jz = (rng() - 0.5) * 0.6;
      spots.push([p.lx + jx, p.lz + jz]);
      spots.push([p.rx + jx, p.rz + jz]);
      if (spots.length >= MAX_REEDS) break;
    }
  }

  // Debug (WebGPU migration): confirm whether any reeds spawned in this tile —
  // distinguishes "no water here" from a rendering/sway regression.
  console.log(`[reeds] ${spots.length} tufts`);

  if (spots.length === 0) {
    return { group, update() {}, setSeason() {} };
  }

  const uTime = uniform(0);
  const mat = new MeshStandardNodeMaterial({
    map: reedBladeTexture(),
    color: reedColor("summer"),
    alphaTest: 0.5,
    side: THREE.DoubleSide,
    roughness: 0.85,
  });
  // Wind sway (TSL positionNode, ADR-12 Phase 2): displace the local vertex before
  // the instance transform, so the bend is in the reed's own frame (same as the
  // old begin_vertex patch). strength ramps with local y (0 at base, 1 at tip);
  // per-instance phase from instanceIndex de-syncs the tufts (spatial coherence is
  // imperceptible on scattered reeds, so we skip baking the world-XZ phase).
  mat.positionNode = Fn(() => {
    const p = positionLocal;
    const phase = float(instanceIndex).mul(0.6);
    const strength = smoothstep(0.0, 1.0, p.y);
    const sway = sin(uTime.mul(1.9).add(phase)).add(sin(uTime.mul(4.1).add(phase.mul(1.7))).mul(0.4));
    const dx = sway.mul(0.16).mul(strength);
    const dz = cos(uTime.mul(1.5).add(phase)).mul(0.11).mul(strength);
    return vec3(p.x.add(dx), p.y, p.z.add(dz));
  })();

  const mesh = new THREE.InstancedMesh(reedGeometry(), mat, spots.length);
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const yAxis = new THREE.Vector3(0, 1, 0);
  const v = new THREE.Vector3();
  const s = new THREE.Vector3();
  const c = new THREE.Color();
  spots.forEach(([x, z], i) => {
    q.setFromAxisAngle(yAxis, rng() * Math.PI);
    const w = 0.45 + rng() * 0.3;
    const h = 1.1 + rng() * 0.7; // 1.1–1.8 m tall rushes
    m.compose(v.set(x, heightAt(x, z) - 0.05, z), q, s.set(w, h, w));
    mesh.setMatrixAt(i, m);
    // Near-white brightness jitter multiplied over the season color.
    const b = 0.85 + rng() * 0.2;
    c.setRGB(b, b, b);
    mesh.setColorAt(i, c);
  });
  mesh.castShadow = false; // thin and noisy — not worth the shadow fill
  mesh.receiveShadow = true;
  group.add(mesh);

  return {
    group,
    update(time: number) {
      uTime.value = time;
    },
    setSeason(season: SeasonAppearance) {
      mat.color.copy(reedColor(season.name));
    },
  };
}
