/**
 * Cemeteries (landuse=cemetery): a low stone perimeter wall + rows of headstones
 * scattered through the polygon. Instanced headstones + one merged wall mesh; all
 * draped on the terrain. Unmistakable in the Polish countryside.
 */

import * as THREE from "three";
import type { Vec2, WorldData } from "./types";
import { makeRng, scatterInPolygon } from "./geometry";
import { densifyPath } from "./roads";

const HEADSTONE_SPACING = 2.6; // metres between graves
const MAX_HEADSTONES = 8000;
const WALL_HEIGHT = 0.9;

export function buildCemeteries(world: WorldData, heightAt: (x: number, z: number) => number): THREE.Group {
  const group = new THREE.Group();
  group.name = "cemeteries";
  const polys = world.cemeteries ?? [];
  if (polys.length === 0) return group;

  const rng = makeRng(2031);

  // --- Headstones: instanced upright slabs, gently aligned in loose rows -------
  const spots: Vec2[] = [];
  for (const poly of polys) {
    if (poly.length < 3) continue;
    for (const xz of scatterInPolygon(poly, HEADSTONE_SPACING, rng)) {
      spots.push(xz);
      if (spots.length >= MAX_HEADSTONES) break;
    }
  }
  if (spots.length > 0) {
    const geo = new THREE.BoxGeometry(0.5, 1, 0.12);
    geo.translate(0, 0.5, 0); // base at y=0, scaled per instance
    const mat = new THREE.MeshStandardMaterial({ color: 0x9b988f, roughness: 0.85 });
    const mesh = new THREE.InstancedMesh(geo, mat, spots.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);
    const v = new THREE.Vector3();
    const s = new THREE.Vector3();
    const c = new THREE.Color();
    spots.forEach(([x, z], i) => {
      // Mostly facing the same way (graves run in rows) with a little jitter.
      q.setFromAxisAngle(yAxis, (rng() - 0.5) * 0.35);
      const h = 0.7 + rng() * 0.6; // 0.7–1.3 m tall stones
      m.compose(v.set(x, heightAt(x, z) - 0.05, z), q, s.set(0.8 + rng() * 0.5, h, 1));
      mesh.setMatrixAt(i, m);
      const b = 0.82 + rng() * 0.18; // weathered-stone brightness jitter
      c.setRGB(b, b, b * 0.97);
      mesh.setColorAt(i, c);
    });
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  // --- Low perimeter wall: vertical strips along each ring, draped on terrain --
  const positions: number[] = [];
  const indices: number[] = [];
  for (const poly of polys) {
    if (poly.length < 3) continue;
    const ring = densifyPath([...poly, poly[0]], 3); // close + follow bumps
    const start = positions.length / 3;
    for (const [x, z] of ring) {
      const g = heightAt(x, z);
      positions.push(x, g, z, x, g + WALL_HEIGHT, z); // bottom, top
    }
    for (let i = 0; i < ring.length - 1; i++) {
      const a = start + i * 2;
      indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }
  }
  if (indices.length > 0) {
    const wallGeo = new THREE.BufferGeometry();
    wallGeo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    wallGeo.setIndex(indices);
    wallGeo.computeVertexNormals();
    const wallMat = new THREE.MeshStandardMaterial({ color: 0x8d8a82, roughness: 0.95, side: THREE.DoubleSide });
    const wall = new THREE.Mesh(wallGeo, wallMat);
    wall.castShadow = true;
    wall.receiveShadow = true;
    group.add(wall);
  }

  return group;
}
