/**
 * Roads: textured ribbons draped over the terrain, with painted center
 * lines on through-roads. One merged mesh per surface type (asphalt/gravel)
 * plus one for markings — three draw calls for the whole network.
 */

import * as THREE from "three";
import type { WorldData } from "./types";
import { buildRibbon } from "./geometry";
import { asphaltTexture, gravelTexture } from "./textures";

/** Road surface sits this far above terrain — also the curb depth (the road is a
 *  thin raised slab: surface at +ROAD_LIFT, curb walls down to the terrain). */
const ROAD_LIFT = 0.05;
const MARKING_LIFT = 0.04;

/** Highway classes that get a painted center line. */
const MARKED = new Set(["motorway", "trunk", "primary", "secondary", "tertiary"]);

interface RibbonTarget {
  positions: number[];
  uvs: number[];
  indices: number[];
}

function appendRibbon(target: RibbonTarget, path: [number, number][], width: number, heightAt: (x: number, z: number) => number, lift: number, vScale: number, curb = false): void {
  const { pairs } = buildRibbon(path, width);
  if (pairs.length < 2) return;
  const offset = target.positions.length / 3;
  for (const pr of pairs) {
    target.positions.push(pr.lx, heightAt(pr.lx, pr.lz) + lift, pr.lz, pr.rx, heightAt(pr.rx, pr.rz) + lift, pr.rz);
    target.uvs.push(0, pr.dist * vScale, 1, pr.dist * vScale);
  }
  for (let i = 0; i < pairs.length - 1; i++) {
    const a = offset + i * 2; // left_i, right_i, left_i+1, right_i+1
    // Two CCW-from-above triangles per quad (left = +perp side).
    target.indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }
  if (!curb) return;
  // Curb side walls: a vertical strip down each edge from the road surface to the
  // terrain, so the road reads as a thin raised slab (not a flat decal). Material
  // is DoubleSide, so the wall winding doesn't matter.
  for (const left of [true, false]) {
    const base = target.positions.length / 3;
    for (const pr of pairs) {
      const ex = left ? pr.lx : pr.rx;
      const ez = left ? pr.lz : pr.rz;
      const g = heightAt(ex, ez);
      target.positions.push(ex, g + lift, ez, ex, g, ez); // top (surface), bottom (terrain)
      target.uvs.push(0, pr.dist * vScale, 0.06, pr.dist * vScale);
    }
    for (let i = 0; i < pairs.length - 1; i++) {
      const a = base + i * 2;
      target.indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
}

/**
 * Subdivide a path so long straight OSM segments still follow terrain bumps.
 * Without this a 100 m segment would be a single quad floating over dips.
 */
export function densifyPath(path: [number, number][], maxStep: number): [number, number][] {
  const out: [number, number][] = [path[0]];
  for (let i = 1; i < path.length; i++) {
    const [x1, z1] = path[i - 1];
    const [x2, z2] = path[i];
    const len = Math.hypot(x2 - x1, z2 - z1);
    const steps = Math.max(1, Math.ceil(len / maxStep));
    for (let s = 1; s <= steps; s++) {
      out.push([x1 + ((x2 - x1) * s) / steps, z1 + ((z2 - z1) * s) / steps]);
    }
  }
  return out;
}

export function buildRoads(world: WorldData, heightAt: (x: number, z: number) => number): THREE.Group {
  const group = new THREE.Group();
  group.name = "roads";

  const asphalt: RibbonTarget = { positions: [], uvs: [], indices: [] };
  const gravel: RibbonTarget = { positions: [], uvs: [], indices: [] };
  const dirt: RibbonTarget = { positions: [], uvs: [], indices: [] };
  const markings: RibbonTarget = { positions: [], uvs: [], indices: [] };

  const half = world.sizeMeters / 2;

  for (const road of world.roads) {
    // Clamp points to the tile so roads don't shoot past the terrain edge.
    const path = densifyPath(road.path, 6).map(
      ([x, z]) => [Math.max(-half, Math.min(half, x)), Math.max(-half, Math.min(half, z))] as [number, number],
    );
    const target = road.surface === "gravel" ? gravel : road.surface === "dirt" ? dirt : asphalt;
    appendRibbon(target, path, road.width, heightAt, ROAD_LIFT, 0.25, true); // with curb

    if (MARKED.has(road.highway) && road.surface === "asphalt") {
      appendRibbon(markings, path, 0.15, heightAt, ROAD_LIFT + MARKING_LIFT, 0.25);
    }
  }

  const make = (t: RibbonTarget, mat: THREE.Material): void => {
    if (t.indices.length === 0) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(t.positions, 3));
    geo.setAttribute("uv", new THREE.Float32BufferAttribute(t.uvs, 2));
    geo.setIndex(t.indices);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    group.add(mesh);
  };

  // DoubleSide so the curb side-walls show regardless of winding.
  make(asphalt, new THREE.MeshStandardMaterial({ map: asphaltTexture(), roughness: 0.95, side: THREE.DoubleSide }));
  make(gravel, new THREE.MeshStandardMaterial({ map: gravelTexture(), roughness: 1.0, side: THREE.DoubleSide }));
  // Dirt paths/footways: the gravel texture tinted earthy brown — distinct from
  // the grey gravel roads without authoring a separate texture.
  make(dirt, new THREE.MeshStandardMaterial({ map: gravelTexture(), color: 0x8a6f50, roughness: 1.0, side: THREE.DoubleSide }));

  // Dashed center line: alphaMap-free trick — small repeating texture would
  // be overkill; a simple emission-free off-white with polygonOffset works,
  // and the dash pattern comes from an alpha-tested canvas stripe.
  const dashCanvas = document.createElement("canvas");
  dashCanvas.width = 8;
  dashCanvas.height = 64;
  const ctx = dashCanvas.getContext("2d")!;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, 8, 64);
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, 8, 36); // 36/64 duty cycle -> dashes
  const dashTex = new THREE.CanvasTexture(dashCanvas);
  dashTex.wrapS = THREE.RepeatWrapping;
  dashTex.wrapT = THREE.RepeatWrapping;
  make(
    markings,
    new THREE.MeshStandardMaterial({
      color: 0xe8e4d8,
      roughness: 0.9,
      alphaMap: dashTex,
      alphaTest: 0.5,
    }),
  );

  return group;
}
