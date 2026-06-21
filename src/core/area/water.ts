/**
 * Water: ponds from OSM water polygons (terrain is pre-carved into a basin by
 * Terrain) and streams as ribbons. A WebGPU node material gives each surface
 * depth-tinted colour, an animated shoreline foam band and a fresnel sky sheen;
 * the bed depth is baked PER VERTEX (surface y minus the carved bed at x,z) so
 * no scene-depth texture is needed — the cap is subdivided to carry the gradient.
 * Two scrolling normal layers fake ripples; the PBR env reflection (low
 * roughness) mirrors the sky cheaply (a real planar Reflector would double cost).
 */

import * as THREE from "three";
import { MeshStandardNodeMaterial } from "three/webgpu";
import { attribute, float, Fn, mix, positionViewDirection, positionWorld, smoothstep, transformedNormalView, uniform, vec2, vec3 } from "three/tsl";
import type { Vec2, WorldData } from "@world-viewer/types";
import { buildRibbon, densifyPath, smoothPath, smoothRing } from "@world-viewer/geometry";
import type { SeasonAppearance } from "@world-viewer/core/atmosphere/season";
import { csNoise } from "@world-viewer/tsl-helpers";
import { waterNormalTexture } from "@world-viewer/textures";

export interface WaterResult {
  group: THREE.Group;
  update(time: number): void;
  setSeason(s: SeasonAppearance): void;
}

/** How far the draped surface of a sloped/riverside body sits above its bed. */
const DRAPED_SURFACE_ABOVE_BED = 0.2;
/** Surface tint by depth + shoreline foam + ice — tuned by eye. */
const SHALLOW = vec3(0.34, 0.55, 0.56); // teal where the bed is close
const DEEP = vec3(0.03, 0.12, 0.17); // deep blue-green
const FOAM = vec3(0.82, 0.9, 0.94);
const ICE = vec3(0.69, 0.77, 0.8);

/**
 * Midpoint-subdivide an indexed triangle mesh `levels` times (each triangle →
 * 4), sharing edge midpoints. The exact ring boundary is preserved while
 * interior vertices appear to carry the baked depth gradient. Flat caps keep
 * their level (midpoint y = average); draped surfaces approximate it.
 */
function subdivideTris(positions: number[], indices: number[], levels: number): { positions: number[]; indices: number[] } {
  const pos = positions.slice();
  let idx = indices.slice();
  for (let l = 0; l < levels; l++) {
    const midCache = new Map<string, number>();
    const next: number[] = [];
    const midpoint = (a: number, b: number): number => {
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      const cached = midCache.get(key);
      if (cached !== undefined) return cached;
      const m = pos.length / 3;
      pos.push(
        (pos[a * 3] + pos[b * 3]) / 2,
        (pos[a * 3 + 1] + pos[b * 3 + 1]) / 2,
        (pos[a * 3 + 2] + pos[b * 3 + 2]) / 2,
      );
      midCache.set(key, m);
      return m;
    };
    for (let i = 0; i < idx.length; i += 3) {
      const a = idx[i];
      const b = idx[i + 1];
      const c = idx[i + 2];
      const ab = midpoint(a, b);
      const bc = midpoint(b, c);
      const ca = midpoint(c, a);
      next.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca);
    }
    idx = next;
  }
  return { positions: pos, indices: idx };
}

export function buildWater(
  world: WorldData,
  terrain: { heightAt(x: number, z: number): number; waterLevels: (number | null)[] },
): WaterResult {
  const group = new THREE.Group();
  group.name = "water";

  const normalMap = waterNormalTexture();
  const uIce = uniform(0); // 0 = open water, 1 = frozen (drives colour + opacity)
  const uTime = uniform(0); // drifts the foam noise

  const material = new MeshStandardNodeMaterial({
    roughness: 0.08,
    metalness: 0.1,
    transparent: true,
    normalMap,
    normalScale: new THREE.Vector2(0.35, 0.35),
    envMapIntensity: 1.6,
  });

  // Depth-tinted water + animated shoreline foam + fresnel sheen. aDepth is the
  // baked water depth (m) at this vertex; csNoise wobbles the foam edge over time.
  material.colorNode = Fn(() => {
    const depth = attribute("aDepth", "float");
    const tint = mix(SHALLOW, DEEP, smoothstep(0.0, 1.1, depth));
    const noise = csNoise(positionWorld.xz.mul(0.6).add(vec2(uTime.mul(0.05), uTime.mul(0.03))));
    // Foam: a band where the bed is near the surface, edge broken up by noise.
    const foamMask = smoothstep(0.32, 0.0, depth).mul(noise.mul(0.5).add(0.5)).clamp(0.0, 1.0);
    const withFoam = mix(tint, FOAM, foamMask);
    // Fresnel: grazing angles catch a pale sky sheen on top of the PBR reflection.
    const fres = float(1.0).sub(transformedNormalView.dot(positionViewDirection).clamp(0.0, 1.0)).pow(5.0);
    const sheen = mix(withFoam, vec3(0.7, 0.8, 0.85), fres.mul(0.5));
    return mix(sheen, ICE, uIce);
  })();

  // Shallow water is more see-through, deep water opaquer; ice nearly solid.
  material.opacityNode = Fn(() => {
    const depth = attribute("aDepth", "float");
    const clear = mix(float(0.6), float(0.92), smoothstep(0.0, 0.9, depth));
    return mix(clear, float(0.98), uIce);
  })();

  /** Triangulate a water polygon, subdivide, bake per-vertex depth + uv. */
  const addSurface = (poly: Vec2[], surfaceY: (x: number, z: number) => number): void => {
    const contour = poly.map(([x, z]) => new THREE.Vector2(x, z));
    const tris = THREE.ShapeUtils.triangulateShape(contour, []);
    const ringPos: number[] = [];
    for (const [x, z] of poly) ringPos.push(x, surfaceY(x, z), z);
    const ringIdx: number[] = [];
    for (const [a, b, c] of tris) {
      // Force upward-facing winding (cross-product Y sign test).
      const cy = (poly[b][0] - poly[a][0]) * (poly[c][1] - poly[a][1]) - (poly[b][1] - poly[a][1]) * (poly[c][0] - poly[a][0]);
      if (cy > 0) ringIdx.push(a, c, b);
      else ringIdx.push(a, b, c);
    }
    const { positions, indices } = subdivideTris(ringPos, ringIdx, 2);
    const uvs: number[] = [];
    const depth: number[] = [];
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i];
      const y = positions[i + 1];
      const z = positions[i + 2];
      uvs.push(x / 12, z / 12);
      depth.push(Math.max(0, y - terrain.heightAt(x, z)));
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geo.setAttribute("aDepth", new THREE.Float32BufferAttribute(depth, 1));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    group.add(new THREE.Mesh(geo, material));
  };

  // Ponds: flat caps at the carved level. Sloped/riverside bodies (level ===
  // null) drape: each vertex rides a fixed offset above the carved bed so the
  // surface follows the bank downhill instead of flooding to one level.
  // Rings are smoothed so shoreline corners are rounded, matching the carved bed.
  world.water.forEach((poly, i) => {
    const level = terrain.waterLevels[i];
    const smoothPoly = smoothRing(poly, 1);
    addSurface(smoothPoly, level == null ? (x, z) => terrain.heightAt(x, z) + DRAPED_SURFACE_ABOVE_BED : () => level);
  });

  // Streams: ribbons floating inside the channel that Terrain carved along the
  // waterway. heightAt at the centerline is the carved bed, so a fixed offset
  // above it leaves visible banks; flat across the ribbon (left = right).
  const STREAM_SURFACE_ABOVE_BED = 0.25;
  for (const ww of world.waterways) {
    const path = densifyPath(smoothPath(ww.path, 2), 5);
    const { pairs } = buildRibbon(path, ww.width);
    if (pairs.length < 2) continue;
    const positions: number[] = [];
    const uvs: number[] = [];
    const depth: number[] = [];
    for (const p of pairs) {
      const y = terrain.heightAt((p.lx + p.rx) / 2, (p.lz + p.rz) / 2) + STREAM_SURFACE_ABOVE_BED;
      positions.push(p.lx, y, p.lz, p.rx, y, p.rz);
      uvs.push(0, p.dist / 12, 1, p.dist / 12);
      depth.push(Math.max(0, y - terrain.heightAt(p.lx, p.lz)), Math.max(0, y - terrain.heightAt(p.rx, p.rz)));
    }
    const indices: number[] = [];
    for (let i = 0; i < pairs.length - 1; i++) {
      const a = i * 2;
      indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    geo.setAttribute("aDepth", new THREE.Float32BufferAttribute(depth, 1));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    group.add(new THREE.Mesh(geo, material));
  }

  return {
    group,
    update(time: number) {
      // Two opposing scroll directions would need two maps; offsetting one map
      // diagonally with a slight rotation wobble reads almost the same.
      normalMap.offset.set(time * 0.015, time * 0.011);
      uTime.value = time;
    },
    /**
     * Winter freezes the surface: it pales toward ice (uIce → colour + opacity),
     * goes rough and the ripple normals flatten. `s.snow` is the freeze fraction.
     */
    setSeason(s: SeasonAppearance) {
      const f = s.snow;
      uIce.value = f;
      material.roughness = 0.08 + 0.5 * f;
      material.envMapIntensity = 1.6 * (1 - 0.7 * f);
      material.normalScale.set(0.35 * (1 - f), 0.35 * (1 - f));
    },
  };
}
