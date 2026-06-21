/**
 * Roads: textured ribbons draped over the terrain, with painted center
 * lines on through-roads. One merged mesh per surface type (asphalt/gravel)
 * plus one for markings — three draw calls for the whole network.
 *
 * Roads are raised slabs with curb walls down to the terrain so grass/weeds
 * don't poke through. Where a road crosses water, the terrain is NOT flattened
 * under the span; instead the road is lifted to a bridge deck and supported by
 * piers.
 */

import * as THREE from "three";
import type { WorldData } from "@world-viewer/types";
import { buildRibbon, smoothPath } from "@world-viewer/geometry";
import { asphaltTexture, gravelTexture } from "@world-viewer/textures";
import type { Terrain } from "@world-viewer/core/area/terrain";
import { buildBridgeGeometry, computeBridgeSpans, findSpan } from "@world-viewer/core/area/bridge";

/** Road surface sits this far above terrain — also the curb depth (the road is a
 *  raised slab: surface at +ROAD_LIFT, curb walls down to the terrain).
 *  Raised high enough that ground cover and uneven terrain don't poke through,
 *  and the carriageway reads as a deliberately built surface. */
const ROAD_LIFT = 0.32;
const MARKING_LIFT = 0.04;

/** Extra width and thickness for the visible bridge deck slab. */
/** Highway classes that get a painted center line. */
const MARKED = new Set(["motorway", "trunk", "primary", "secondary", "tertiary"]);

interface RibbonTarget {
  positions: number[];
  uvs: number[];
  indices: number[];
}

function appendRibbon(
  target: RibbonTarget,
  path: [number, number][],
  y: number[],
  width: number,
  vScale: number,
  curb: boolean,
  curbForSeg?: (i: number) => boolean,
  curbHeightAt?: (x: number, z: number) => number,
): void {
  const { pairs } = buildRibbon(path, width);
  if (pairs.length < 2) return;
  const offset = target.positions.length / 3;
  for (const pr of pairs) {
    target.positions.push(pr.lx, y[pr.i], pr.lz, pr.rx, y[pr.i], pr.rz);
    target.uvs.push(0, pr.dist * vScale, 1, pr.dist * vScale);
  }
  for (let i = 0; i < pairs.length - 1; i++) {
    const a = offset + i * 2;
    target.indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }
  if (!curb || !curbHeightAt) return;
  for (const left of [true, false]) {
    const base = target.positions.length / 3;
    for (let i = 0; i < pairs.length; i++) {
      if (curbForSeg && !curbForSeg(i)) continue;
      const pr = pairs[i];
      const ex = left ? pr.lx : pr.rx;
      const ez = left ? pr.lz : pr.rz;
      const g = curbHeightAt(ex, ez);
      target.positions.push(ex, y[pr.i], ez, ex, g, ez);
      target.uvs.push(0, pr.dist * vScale, 0.06, pr.dist * vScale);
    }
    for (let i = 0; i < pairs.length - 1; i++) {
      if (curbForSeg && !curbForSeg(i)) continue;
      const a = base + i * 2;
      target.indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
}

export function buildRoads(world: WorldData, terrain: Terrain): THREE.Group {
  const group = new THREE.Group();
  group.name = "roads";

  const asphalt: RibbonTarget = { positions: [], uvs: [], indices: [] };
  const gravel: RibbonTarget = { positions: [], uvs: [], indices: [] };
  const dirt: RibbonTarget = { positions: [], uvs: [], indices: [] };
  const markings: RibbonTarget = { positions: [], uvs: [], indices: [] };
  const bridge: RibbonTarget = { positions: [], uvs: [], indices: [] };

  const half = world.sizeMeters / 2;

  for (const road of world.roads) {
    const path = smoothPath(road.path, 2).map(
      ([x, z]) => [Math.max(-half, Math.min(half, x)), Math.max(-half, Math.min(half, z))] as [number, number],
    );
    const spans = computeBridgeSpans(path, world);
    const heightAt = (x: number, z: number): number => terrain.heightAt(x, z);

    const y: number[] = path.map((_, i) => {
      const span = findSpan(i, spans);
      if (span) {
        const { y0, y1 } = terrain.bridgeDeckHeight(path, span);
        const t = path.length === 1 ? 0 : (i - span.start) / (span.end - span.start);
        return y0 * (1 - t) + y1 * t;
      }
      return heightAt(path[i][0], path[i][1]) + ROAD_LIFT;
    });

    const target = road.surface === "gravel" ? gravel : road.surface === "dirt" ? dirt : asphalt;
    const curbForSeg = (i: number): boolean => !findSpan(i, spans);
    appendRibbon(target, path, y, road.width, 0.25, true, curbForSeg, heightAt);

    if (MARKED.has(road.highway) && road.surface === "asphalt") {
      appendRibbon(markings, path, y.map((v) => v + MARKING_LIFT), 0.15, 0.25, false);
    }

    if (spans.length > 0) {
      const deck = buildBridgeGeometry(path, y, spans, road.width, terrain);
      bridge.positions.push(...deck.positions);
      bridge.uvs.push(...deck.uvs);
      bridge.indices.push(...deck.indices);
    }
  }

  const make = (t: RibbonTarget, mat: THREE.Material, textured: boolean): void => {
    if (t.indices.length === 0) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(t.positions, 3));
    if (textured) geo.setAttribute("uv", new THREE.Float32BufferAttribute(t.uvs, 2));
    geo.setIndex(t.indices);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    group.add(mesh);
  };

  make(asphalt, new THREE.MeshStandardMaterial({ map: asphaltTexture(), roughness: 0.95, side: THREE.DoubleSide }), true);
  make(gravel, new THREE.MeshStandardMaterial({ map: gravelTexture(), roughness: 1.0, side: THREE.DoubleSide }), true);
  make(dirt, new THREE.MeshStandardMaterial({ map: gravelTexture(), color: 0x8a6f50, roughness: 1.0, side: THREE.DoubleSide }), true);
  make(bridge, new THREE.MeshStandardMaterial({ color: 0x9a9a9a, roughness: 0.9, side: THREE.DoubleSide }), true);

  const dashCanvas = document.createElement("canvas");
  dashCanvas.width = 8;
  dashCanvas.height = 64;
  const ctx = dashCanvas.getContext("2d")!;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, 8, 64);
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, 8, 36);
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
    true,
  );

  return group;
}
