/**
 * Overhead power lines from OSM power=line / power=minor_line ways.
 *
 * Village distribution is poles, not lattice pylons, so both classes render as
 * simple poles (wood for minor_line, concrete-grey for line) with a crossarm at
 * the top and catenary-sagged wires strung between them. Poles and crossarms
 * are instanced (two draw calls each by material); every wire in the tile is
 * merged into a single LineSegments — so the whole grid is a handful of calls.
 *
 * The OSM way vertices ARE the pole positions (mappers place a node per pole),
 * so we don't densify: one pole per vertex, one sagging span per segment.
 */

import * as THREE from "three";
import type { PowerLineData, Vec2, WorldData } from "@world-viewer/types";

const MINOR_POLE_H = 9.0;   // local distribution, wood
const LINE_POLE_H = 11.5;   // bigger distribution, concrete
const ARM_DROP = 0.5;       // wires attach this far below the pole top
const WIRE_SAMPLES = 8;     // sub-segments per span for a smooth sag
const SAG_FRACTION = 0.035; // mid-span droop as a fraction of span length

/** Roads that get a procedural distribution line when OSM maps no power. */
const POWERED_ROADS = new Set(["residential", "tertiary", "secondary", "primary", "living_street", "unclassified"]);
const PROC_POLE_SPACING = 40; // m between procedural poles

/**
 * Fallback distribution grid when OSM has no power data: a wood-pole line runs
 * along one verge of every through-village road, poles every ~40 m. Mirrors the
 * procedural street-lamp fallback — Polish villages have overhead lines on every
 * street, but they're rarely mapped. Real OSM power=line/minor_line wins when present.
 */
function proceduralPowerLines(world: WorldData): PowerLineData[] {
  const out: PowerLineData[] = [];
  for (const road of world.roads) {
    if (!POWERED_ROADS.has(road.highway)) continue;
    const poles: Vec2[] = [];
    let acc = PROC_POLE_SPACING * 0.5;
    for (let i = 1; i < road.path.length; i++) {
      const [x1, z1] = road.path[i - 1];
      const [x2, z2] = road.path[i];
      const segLen = Math.hypot(x2 - x1, z2 - z1);
      if (segLen < 0.01) continue;
      // Left-side perpendicular — keep poles on one consistent verge.
      const nx = (z2 - z1) / segLen;
      const nz = -(x2 - x1) / segLen;
      const off = road.width / 2 + 1.2;
      let along = acc;
      while (along < segLen) {
        const t = along / segLen;
        poles.push([x1 + (x2 - x1) * t + nx * off, z1 + (z2 - z1) * t + nz * off]);
        along += PROC_POLE_SPACING;
      }
      acc = along - segLen;
    }
    if (poles.length >= 2) out.push({ path: poles, minor: true });
  }
  return out;
}

/** Per-vertex horizontal unit perpendicular to the line (crossarm axis). */
function perpAt(path: Vec2[], i: number): THREE.Vector2 {
  let dx = 0;
  let dz = 0;
  if (i > 0) { dx += path[i][0] - path[i - 1][0]; dz += path[i][1] - path[i - 1][1]; }
  if (i < path.length - 1) { dx += path[i + 1][0] - path[i][0]; dz += path[i + 1][1] - path[i][1]; }
  const len = Math.hypot(dx, dz) || 1;
  // Perpendicular to direction (dx,dz), horizontal.
  return new THREE.Vector2(-dz / len, dx / len);
}

export interface PowerResult {
  group: THREE.Group;
  /** true when the lines were procedurally generated (no OSM power data). */
  procedural: boolean;
}

export function buildPowerLines(world: WorldData, heightAt: (x: number, z: number) => number): PowerResult {
  const group = new THREE.Group();
  group.name = "power";
  // Real OSM power wins; otherwise fall back to a procedural village grid.
  const hasReal = !!(world.powerLines && world.powerLines.length > 0);
  const procedural = !hasReal;
  const lines: PowerLineData[] = hasReal ? world.powerLines! : proceduralPowerLines(world);
  if (lines.length === 0) return { group, procedural };

  const half = world.sizeMeters / 2;
  const inTile = (x: number, z: number) => x >= -half && x <= half && z >= -half && z <= half;

  // Pole + crossarm instances per material class, deduped by rounded position
  // so shared junction nodes don't stack two poles.
  const poles: Record<"minor" | "line", { x: number; z: number; perp: THREE.Vector2 }[]> = { minor: [], line: [] };
  const seen = new Set<string>();
  const wireVerts: number[] = [];

  for (const ln of lines) {
    const cls = ln.minor ? "minor" : "line";
    const poleH = ln.minor ? MINOR_POLE_H : LINE_POLE_H;
    // Only keep vertices inside the tile (terrain height is only valid here).
    const path = ln.path.filter(([x, z]) => inTile(x, z));
    if (path.length < 2) continue;

    // Wire offsets across the crossarm (3 conductors).
    const spread = ln.minor ? 0.5 : 0.85;
    const offsets = [-spread, 0, spread];

    for (let i = 0; i < path.length; i++) {
      const [x, z] = path[i];
      const key = `${Math.round(x)},${Math.round(z)}`;
      if (!seen.has(key)) {
        seen.add(key);
        poles[cls].push({ x, z, perp: perpAt(path, i) });
      }
    }

    // Sagging wires per span.
    for (let i = 0; i < path.length - 1; i++) {
      const [x0, z0] = path[i];
      const [x1, z1] = path[i + 1];
      const span = Math.hypot(x1 - x0, z1 - z0);
      if (span < 0.1) continue;
      const sag = THREE.MathUtils.clamp(span * SAG_FRACTION, 0.2, 3.5);
      const p0 = perpAt(path, i);
      const p1 = perpAt(path, i + 1);
      const yTop0 = heightAt(x0, z0) + poleH - ARM_DROP;
      const yTop1 = heightAt(x1, z1) + poleH - ARM_DROP;
      for (const off of offsets) {
        let prev: THREE.Vector3 | null = null;
        for (let s = 0; s <= WIRE_SAMPLES; s++) {
          const t = s / WIRE_SAMPLES;
          const x = (x0 + p0.x * off) * (1 - t) + (x1 + p1.x * off) * t;
          const z = (z0 + p0.y * off) * (1 - t) + (z1 + p1.y * off) * t;
          // Parabolic catenary approximation: 4·t·(1−t) peaks at mid-span.
          const y = yTop0 * (1 - t) + yTop1 * t - sag * 4 * t * (1 - t);
          const cur = new THREE.Vector3(x, y, z);
          if (prev) wireVerts.push(prev.x, prev.y, prev.z, cur.x, cur.y, cur.z);
          prev = cur;
        }
      }
    }
  }

  // --- Poles + crossarms (instanced per class) ------------------------------
  const buildPoles = (cls: "minor" | "line", poleH: number, poleColor: number): void => {
    const list = poles[cls];
    if (list.length === 0) return;

    const poleGeo = new THREE.CylinderGeometry(0.11, 0.16, poleH, 6);
    poleGeo.translate(0, poleH / 2, 0);
    const poleMat = new THREE.MeshStandardMaterial({ color: poleColor, roughness: 0.9, metalness: cls === "line" ? 0.1 : 0 });
    const poleMesh = new THREE.InstancedMesh(poleGeo, poleMat, list.length);
    poleMesh.castShadow = true;

    // Crossarm: a flat bar whose local X spans the conductors.
    const armW = cls === "line" ? 2.0 : 1.3;
    const armGeo = new THREE.BoxGeometry(armW, 0.1, 0.12);
    armGeo.translate(0, poleH - ARM_DROP, 0);
    const armMat = new THREE.MeshStandardMaterial({ color: poleColor, roughness: 0.9 });
    const armMesh = new THREE.InstancedMesh(armGeo, armMat, list.length);
    armMesh.castShadow = true;

    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const pos = new THREE.Vector3();
    const one = new THREE.Vector3(1, 1, 1);
    list.forEach((p, i) => {
      const y = heightAt(p.x, p.z);
      pos.set(p.x, y, p.z);
      m.makeTranslation(p.x, y, p.z);
      poleMesh.setMatrixAt(i, m);
      // Rotate the crossarm so its X axis lies along the conductor spread (perp).
      const angle = Math.atan2(p.perp.y, p.perp.x);
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), angle);
      m.compose(pos, q, one);
      armMesh.setMatrixAt(i, m);
    });
    group.add(poleMesh, armMesh);
  };

  buildPoles("minor", MINOR_POLE_H, 0x6b4f2f); // creosoted timber
  buildPoles("line", LINE_POLE_H, 0x9c9c97);   // concrete

  // --- Wires (one merged LineSegments) --------------------------------------
  if (wireVerts.length > 0) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(wireVerts, 3));
    const mat = new THREE.LineBasicMaterial({ color: 0x1c1c1e });
    group.add(new THREE.LineSegments(geo, mat));
  }

  return { group, procedural };
}
