/**
 * Vegetation: procedural forest inside OSM forest polygons, individual OSM
 * trees, and grass tufts everywhere sensible. All GPU-instanced; canopies
 * and grass sway in the wind via a vertex-shader patch.
 */

import * as THREE from "three";
import type { Vec2, WorldData } from "./types";
import { distSqToSegment, makeRng, pointInPolygon, polygonBounds, scatterInPolygon } from "./geometry";
import { grassBladeTexture } from "./textures";

const MAX_TREES = 4000;
const MAX_GRASS = 70000;

export interface VegetationResult {
  group: THREE.Group;
  /** [x, y, z, radius, height] per tree — cylinder colliders for Rapier. */
  treeColliders: number[];
  /** Call once per frame with elapsed seconds to drive the wind. */
  update(time: number): void;
}

/** Inject world-position-phased sway into an instanced material. */
function addWind(mat: THREE.Material, uniforms: { uTime: { value: number } }, amplitude: number, heightRef: number): void {
  // r170 caches programs by onBeforeCompile.toString() — identical closure
  // source would silently share one program across different sway constants.
  mat.customProgramCacheKey = () => `wind:${amplitude}:${heightRef}`;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uniforms.uTime;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nuniform float uTime;")
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        {
          // Phase from instance world position so trees don't sway in sync.
          vec4 ipos = instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
          float phase = ipos.x * 0.35 + ipos.z * 0.45;
          float strength = smoothstep(0.0, ${heightRef.toFixed(2)}, transformed.y);
          float sway = sin(uTime * 1.6 + phase) + 0.5 * sin(uTime * 3.7 + phase * 1.3);
          transformed.x += sway * ${amplitude.toFixed(3)} * strength;
          transformed.z += cos(uTime * 1.3 + phase) * ${(amplitude * 0.7).toFixed(3)} * strength;
        }`,
      );
  };
}

/** Deciduous: stubby trunk + irregular blob canopy (jittered icosphere). */
function deciduousGeometry(rng: () => number): { trunk: THREE.BufferGeometry; canopy: THREE.BufferGeometry } {
  const trunkH = 2.2;
  const trunk = new THREE.CylinderGeometry(0.14, 0.22, trunkH, 6);
  trunk.translate(0, trunkH / 2, 0);

  const canopy = new THREE.IcosahedronGeometry(1.9, 1);
  const pos = canopy.getAttribute("position");
  for (let i = 0; i < pos.count; i++) {
    const k = 0.8 + rng() * 0.45;
    pos.setXYZ(i, pos.getX(i) * k, pos.getY(i) * k * 0.85, pos.getZ(i) * k);
  }
  canopy.translate(0, trunkH + 1.4, 0);
  canopy.computeVertexNormals();
  return { trunk, canopy };
}

/** Conifer: taller trunk + two stacked cones. */
function coniferGeometry(): { trunk: THREE.BufferGeometry; canopy: THREE.BufferGeometry } {
  const trunkH = 1.6;
  const trunk = new THREE.CylinderGeometry(0.12, 0.18, trunkH, 6);
  trunk.translate(0, trunkH / 2, 0);

  const lower = new THREE.ConeGeometry(1.6, 3.2, 7);
  lower.translate(0, trunkH + 1.6, 0);
  const upper = new THREE.ConeGeometry(1.1, 2.6, 7);
  upper.translate(0, trunkH + 3.4, 0);

  // Manual merge (avoids importing BufferGeometryUtils for one call).
  const merged = mergeGeoms([lower, upper]);
  return { trunk, canopy: merged };
}

function mergeGeoms(geoms: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  for (const g of geoms) {
    const ng = g.index ? g.toNonIndexed() : g;
    const p = ng.getAttribute("position");
    const n = ng.getAttribute("normal");
    const offset = positions.length / 3;
    for (let i = 0; i < p.count; i++) {
      positions.push(p.getX(i), p.getY(i), p.getZ(i));
      normals.push(n.getX(i), n.getY(i), n.getZ(i));
      indices.push(offset + i);
    }
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  out.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  out.setIndex(indices);
  return out;
}

/** Two crossed quads, base at y=0, top at y=1 (scaled per instance). */
function grassGeometry(): THREE.BufferGeometry {
  const a = new THREE.PlaneGeometry(1, 1);
  a.translate(0, 0.5, 0);
  const b = a.clone();
  b.rotateY(Math.PI / 2);
  const merged = mergeGeoms([a, b]);
  // mergeGeoms drops UVs; rebuild them (two quads, 12 verts non-indexed).
  const p = merged.getAttribute("position");
  const uvs = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) {
    // x or z spans [-0.5, 0.5] depending on the quad; y spans [0, 1].
    const u = (Math.abs(p.getX(i)) > Math.abs(p.getZ(i)) ? p.getX(i) : p.getZ(i)) + 0.5;
    uvs[i * 2] = u;
    uvs[i * 2 + 1] = p.getY(i);
  }
  merged.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  return merged;
}

export function buildVegetation(world: WorldData, heightAt: (x: number, z: number) => number): VegetationResult {
  const rng = makeRng(7331);
  const group = new THREE.Group();
  group.name = "vegetation";
  const uniforms = { uTime: { value: 0 } };

  // Precompute road segments for "don't plant on the road" rejection.
  const roadSegs: { ax: number; az: number; bx: number; bz: number; halfSq: number }[] = [];
  for (const r of world.roads) {
    const half = r.width / 2 + 1.0;
    for (let i = 1; i < r.path.length; i++) {
      roadSegs.push({ ax: r.path[i - 1][0], az: r.path[i - 1][1], bx: r.path[i][0], bz: r.path[i][1], halfSq: half * half });
    }
  }
  const onRoad = (x: number, z: number): boolean => {
    for (const s of roadSegs) {
      if (distSqToSegment(x, z, s.ax, s.az, s.bx, s.bz) < s.halfSq) return true;
    }
    return false;
  };

  const buildingBounds = world.buildings.map((b) => polygonBounds(b.footprint));
  const inBuilding = (x: number, z: number): boolean => {
    for (let i = 0; i < world.buildings.length; i++) {
      const bb = buildingBounds[i];
      if (x < bb.minX - 1 || x > bb.maxX + 1 || z < bb.minZ - 1 || z > bb.maxZ + 1) continue;
      if (pointInPolygon(x, z, world.buildings[i].footprint)) return true;
    }
    return false;
  };
  const waterBounds = world.water.map(polygonBounds);
  const inWater = (x: number, z: number): boolean => {
    for (let i = 0; i < world.water.length; i++) {
      const wb = waterBounds[i];
      if (x < wb.minX || x > wb.maxX || z < wb.minZ || z > wb.maxZ) continue;
      if (pointInPolygon(x, z, world.water[i])) return true;
    }
    return false;
  };

  // --- Tree placement --------------------------------------------------------
  // osmium's complete_ways strategy keeps polygons that extend far past the
  // tile — clamp planting to the tile or off-screen trees eat the budget.
  const half = world.sizeMeters / 2;
  const plantable = (x: number, z: number): boolean =>
    Math.abs(x) <= half && Math.abs(z) <= half && !onRoad(x, z) && !inBuilding(x, z) && !inWater(x, z);

  let treeSpots: { x: number; z: number; conifer: boolean }[] = [];
  for (const forest of world.forests) {
    for (const [x, z] of scatterInPolygon(forest, 4.5, rng, plantable)) {
      // Polish forests skew coniferous (pine ~58% of stands, Lasy Państwowe).
      treeSpots.push({ x, z, conifer: rng() < 0.6 });
    }
  }
  for (const [x, z] of world.trees) {
    if (plantable(x, z)) treeSpots.push({ x, z, conifer: rng() < 0.3 });
  }
  // A few scattered field trees outside forests keep open areas alive.
  for (const grassPoly of world.grass) {
    for (const [x, z] of scatterInPolygon(grassPoly, 28, rng, plantable)) {
      if (rng() < 0.5) treeSpots.push({ x, z, conifer: false });
    }
  }
  if (treeSpots.length > MAX_TREES) treeSpots = treeSpots.slice(0, MAX_TREES);

  const barkMat = new THREE.MeshStandardMaterial({ color: 0x5e4630, roughness: 1.0 });
  const leafMat = new THREE.MeshStandardMaterial({ color: 0x4e7a3a, roughness: 0.9, flatShading: true });
  const needleMat = new THREE.MeshStandardMaterial({ color: 0x2e5230, roughness: 0.9, flatShading: true });
  addWind(leafMat, uniforms, 0.07, 3.5);
  addWind(needleMat, uniforms, 0.045, 3.0);

  const decid = deciduousGeometry(rng);
  const conif = coniferGeometry();

  const decidSpots = treeSpots.filter((t) => !t.conifer);
  const conifSpots = treeSpots.filter((t) => t.conifer);
  const treeColliders: number[] = [];

  const placeTrees = (
    spots: { x: number; z: number }[],
    geo: { trunk: THREE.BufferGeometry; canopy: THREE.BufferGeometry },
    canopyMat: THREE.MeshStandardMaterial,
    colorBase: THREE.Color,
    treeH: number,
  ): void => {
    if (spots.length === 0) return;
    const trunkMesh = new THREE.InstancedMesh(geo.trunk, barkMat, spots.length);
    const canopyMesh = new THREE.InstancedMesh(geo.canopy, canopyMat, spots.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);
    const v = new THREE.Vector3();
    const s = new THREE.Vector3();
    const c = new THREE.Color();
    spots.forEach((t, i) => {
      const scale = 0.75 + rng() * 0.7;
      const y = heightAt(t.x, t.z) - 0.1;
      q.setFromAxisAngle(yAxis, rng() * Math.PI * 2);
      m.compose(v.set(t.x, y, t.z), q, s.set(scale, scale * (0.9 + rng() * 0.25), scale));
      trunkMesh.setMatrixAt(i, m);
      canopyMesh.setMatrixAt(i, m);
      c.copy(colorBase).offsetHSL((rng() - 0.5) * 0.04, (rng() - 0.5) * 0.15, (rng() - 0.5) * 0.08);
      canopyMesh.setColorAt(i, c);
      treeColliders.push(t.x, y, t.z, 0.25 * scale, treeH * scale);
    });
    trunkMesh.castShadow = true;
    canopyMesh.castShadow = true;
    canopyMesh.receiveShadow = true;
    group.add(trunkMesh, canopyMesh);
  };

  placeTrees(decidSpots, decid, leafMat, new THREE.Color(0x4e7a3a), 5.5);
  placeTrees(conifSpots, conif, needleMat, new THREE.Color(0x2e5230), 6.2);

  // --- Grass tufts -------------------------------------------------------------
  const grassMat = new THREE.MeshStandardMaterial({
    map: grassBladeTexture(),
    alphaTest: 0.5,
    side: THREE.DoubleSide,
    roughness: 0.9,
  });
  addWind(grassMat, uniforms, 0.12, 0.6);

  const forestBounds = world.forests.map(polygonBounds);
  const inForest = (x: number, z: number): boolean => {
    for (let i = 0; i < world.forests.length; i++) {
      const fb = forestBounds[i];
      if (x < fb.minX || x > fb.maxX || z < fb.minZ || z > fb.maxZ) continue;
      if (pointInPolygon(x, z, world.forests[i])) return true;
    }
    return false;
  };

  const tufts: Vec2[] = [];
  const spacing = 2.4;
  for (let gz = -half; gz <= half && tufts.length < MAX_GRASS; gz += spacing) {
    for (let gx = -half; gx <= half && tufts.length < MAX_GRASS; gx += spacing) {
      const x = gx + (rng() - 0.5) * spacing;
      const z = gz + (rng() - 0.5) * spacing;
      // Sparse in forests (shade), none on roads/buildings/water.
      if (onRoad(x, z) || inBuilding(x, z) || inWater(x, z)) continue;
      if (inForest(x, z) && rng() < 0.7) continue;
      tufts.push([x, z]);
    }
  }

  if (tufts.length > 0) {
    const grassMesh = new THREE.InstancedMesh(grassGeometry(), grassMat, tufts.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);
    const v = new THREE.Vector3();
    const s = new THREE.Vector3();
    const c = new THREE.Color();
    const base = new THREE.Color(0x93b35e);
    tufts.forEach(([x, z], i) => {
      q.setFromAxisAngle(yAxis, rng() * Math.PI);
      const w = 0.3 + rng() * 0.25;
      const h = 0.28 + rng() * 0.3;
      m.compose(v.set(x, heightAt(x, z) - 0.02, z), q, s.set(w, h, w));
      grassMesh.setMatrixAt(i, m);
      c.copy(base).offsetHSL((rng() - 0.5) * 0.03, (rng() - 0.5) * 0.2, (rng() - 0.5) * 0.1);
      grassMesh.setColorAt(i, c);
    });
    // Grass neither casts nor receives crisp shadows — too noisy, costs fill.
    group.add(grassMesh);
  }

  return {
    group,
    treeColliders,
    update(time: number) {
      uniforms.uTime.value = time;
    },
  };
}
