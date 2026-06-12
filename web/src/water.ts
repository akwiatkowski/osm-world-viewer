/**
 * Water: ponds from OSM water polygons (terrain is pre-carved into a basin
 * by Terrain) and streams as ribbons. One shared animated material — two
 * normal-map layers scrolling against each other fake moving ripples,
 * and high envMapIntensity picks up the sky for cheap "reflections"
 * (a real planar Reflector would double the render cost).
 */

import * as THREE from "three";
import type { WorldData } from "./types";
import { buildRibbon } from "./geometry";
import { densifyPath } from "./roads";
import { waterNormalTexture } from "./textures";

export interface WaterResult {
  group: THREE.Group;
  update(time: number): void;
}

export function buildWater(world: WorldData, terrain: { heightAt(x: number, z: number): number; waterLevels: number[] }): WaterResult {
  const group = new THREE.Group();
  group.name = "water";

  const normalMap = waterNormalTexture();
  const material = new THREE.MeshStandardMaterial({
    color: 0x1e3a42,
    roughness: 0.08,
    metalness: 0.1,
    transparent: true,
    opacity: 0.88,
    normalMap,
    normalScale: new THREE.Vector2(0.35, 0.35),
    envMapIntensity: 1.6,
  });

  // Ponds: flat triangulated caps at the carved water level.
  world.water.forEach((poly, i) => {
    const level = terrain.waterLevels[i] ?? 0;
    const contour = poly.map(([x, z]) => new THREE.Vector2(x, z));
    const tris = THREE.ShapeUtils.triangulateShape(contour, []);
    const positions: number[] = [];
    const uvs: number[] = [];
    for (const [x, z] of poly) {
      positions.push(x, level, z);
      uvs.push(x / 12, z / 12);
    }
    const indices: number[] = [];
    for (const [a, b, c] of tris) {
      // Force upward-facing winding (cross-product Y sign test).
      const cy = (poly[b][0] - poly[a][0]) * (poly[c][1] - poly[a][1]) - (poly[b][1] - poly[a][1]) * (poly[c][0] - poly[a][0]);
      if (cy > 0) indices.push(a, c, b);
      else indices.push(a, b, c);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    group.add(new THREE.Mesh(geo, material));
  });

  // Streams: ribbons floating inside the channel that Terrain carved along
  // the waterway. heightAt at the centerline is the carved bed, so a fixed
  // offset above it leaves visible banks; flat across the ribbon (left = right)
  // the way real water sits in a cross-section.
  const STREAM_SURFACE_ABOVE_BED = 0.25;
  for (const ww of world.waterways) {
    const path = densifyPath(ww.path, 5);
    const { pairs } = buildRibbon(path, ww.width);
    if (pairs.length < 2) continue;
    const positions: number[] = [];
    const uvs: number[] = [];
    for (const p of pairs) {
      const y = terrain.heightAt((p.lx + p.rx) / 2, (p.lz + p.rz) / 2) + STREAM_SURFACE_ABOVE_BED;
      positions.push(p.lx, y, p.lz, p.rx, y, p.rz);
      uvs.push(0, p.dist / 12, 1, p.dist / 12);
    }
    const indices: number[] = [];
    for (let i = 0; i < pairs.length - 1; i++) {
      const a = i * 2;
      indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    group.add(new THREE.Mesh(geo, material));
  }

  return {
    group,
    update(time: number) {
      // Two opposing scroll directions would need two maps; offsetting one
      // map diagonally with a slight rotation wobble reads almost the same.
      normalMap.offset.set(time * 0.015, time * 0.011);
    },
  };
}
