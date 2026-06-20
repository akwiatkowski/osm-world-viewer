/**
 * Street lamps. Uses OSM highway=street_lamp nodes when mapped; most Polish
 * villages have none mapped, so we fall back to procedural placement along
 * residential-and-up roads (~45 m spacing, offset to the verge).
 *
 * Pole + head are instanced. Real PointLights are expensive, so a small
 * pool of 6 lights attaches to the lamps nearest the player at night —
 * everything further away just glows via emissive + bloom.
 */

import * as THREE from "three";
import type { Vec2, WorldData } from "@world-viewer/types";
import { makeRng } from "@world-viewer/geometry";
import type { DayNight } from "@world-viewer/core/atmosphere/sky";

const LAMP_SPACING = 45;
const LIGHT_POOL = 6;
const POLE_H = 4.2;

export interface LampsResult {
  group: THREE.Group;
  update(playerPos: THREE.Vector3, nightFactor: number): void;
}

function proceduralLampSpots(world: WorldData): Vec2[] {
  const rng = makeRng(555);
  const spots: Vec2[] = [];
  const lit = new Set(["residential", "tertiary", "secondary", "primary", "living_street", "unclassified"]);
  for (const road of world.roads) {
    if (!lit.has(road.highway)) continue;
    let acc = LAMP_SPACING * 0.5;
    for (let i = 1; i < road.path.length; i++) {
      const [x1, z1] = road.path[i - 1];
      const [x2, z2] = road.path[i];
      const segLen = Math.hypot(x2 - x1, z2 - z1);
      if (segLen < 0.01) continue;
      const nx = (z2 - z1) / segLen;
      const nz = -(x2 - x1) / segLen;
      let along = acc;
      while (along < segLen) {
        const t = along / segLen;
        // Alternate verge sides; small jitter so rows don't look stamped.
        const side = spots.length % 2 === 0 ? 1 : -1;
        const off = road.width / 2 + 0.7 + rng() * 0.3;
        spots.push([x1 + (x2 - x1) * t + nx * off * side, z1 + (z2 - z1) * t + nz * off * side]);
        along += LAMP_SPACING;
      }
      acc = along - segLen;
    }
  }
  return spots;
}

export function buildLamps(world: WorldData, heightAt: (x: number, z: number) => number, dayNight: DayNight): LampsResult {
  // Mapped lamps are usually incomplete in villages — top up with procedural
  // placement unless OSM actually has decent coverage.
  const spots: Vec2[] = world.lamps.length >= 10 ? world.lamps : [...world.lamps, ...proceduralLampSpots(world)];
  const group = new THREE.Group();
  group.name = "lamps";

  const poleGeo = new THREE.CylinderGeometry(0.05, 0.08, POLE_H, 6);
  poleGeo.translate(0, POLE_H / 2, 0);
  const poleMat = new THREE.MeshStandardMaterial({ color: 0x3a3f42, roughness: 0.6, metalness: 0.7 });

  const headGeo = new THREE.SphereGeometry(0.16, 8, 6);
  headGeo.translate(0, POLE_H + 0.05, 0);
  const headMat = new THREE.MeshStandardMaterial({
    color: 0xfff4d8,
    emissive: new THREE.Color(0xffd9a0),
    emissiveIntensity: 0,
  });
  dayNight.addNightEmissive(headMat, 7);

  const lampWorldPos: THREE.Vector3[] = [];
  if (spots.length > 0) {
    const poles = new THREE.InstancedMesh(poleGeo, poleMat, spots.length);
    const heads = new THREE.InstancedMesh(headGeo, headMat, spots.length);
    poles.castShadow = true;
    const m = new THREE.Matrix4();
    spots.forEach(([x, z], i) => {
      const y = heightAt(x, z);
      m.makeTranslation(x, y, z);
      poles.setMatrixAt(i, m);
      heads.setMatrixAt(i, m);
      lampWorldPos.push(new THREE.Vector3(x, y + POLE_H, z));
    });
    group.add(poles, heads);
  }

  // PointLight pool — repositioned to the nearest lamps each update.
  const lights: THREE.PointLight[] = [];
  for (let i = 0; i < LIGHT_POOL; i++) {
    const light = new THREE.PointLight(0xffd9a0, 0, 22, 1.8);
    group.add(light);
    lights.push(light);
  }

  const lastSortPos = new THREE.Vector3(Infinity, 0, 0);
  let nearest: { p: THREE.Vector3; d: number }[] = [];

  return {
    group,
    update(playerPos: THREE.Vector3, nightFactor: number) {
      if (lampWorldPos.length === 0) return;
      if (nightFactor < 0.05) {
        for (const l of lights) l.intensity = 0;
        return;
      }
      // Re-sort only after the player moved a couple of meters — the
      // nearest-K set is stable in between (no per-frame alloc + sort).
      if (lastSortPos.distanceToSquared(playerPos) > 4) {
        lastSortPos.copy(playerPos);
        nearest = lampWorldPos
          .map((p) => ({ p, d: p.distanceToSquared(playerPos) }))
          .sort((a, b) => a.d - b.d)
          .slice(0, LIGHT_POOL);
      }
      lights.forEach((light, i) => {
        if (i < nearest.length && nearest[i].d < 80 * 80) {
          light.position.copy(nearest[i].p);
          light.intensity = 14 * nightFactor;
        } else {
          light.intensity = 0;
        }
      });
    },
  };
}
