/**
 * Terrain: heightfield mesh from the SRTM grid with landuse-tinted vertex
 * colors, plus the bilinear height sampler everything else drapes onto.
 */

import * as THREE from "three";
import type { Vec2, WorldData } from "./types";
import { makeRng, pointInPolygon, polygonBounds } from "./geometry";
import { groundTexture } from "./textures";

/** How far below the surrounding bank a pond bed sits (meters). */
const WATER_BED_DEPTH = 1.2;

export class Terrain {
  readonly mesh: THREE.Mesh;
  readonly cols: number;
  readonly rows: number;
  readonly resolution: number;
  readonly width: number;
  readonly depth: number;
  /** Mutable copy of heights — water carving happens before mesh build. */
  private readonly heights: Float32Array;
  /** Per-water-polygon surface level, computed during carving. */
  readonly waterLevels: number[];

  constructor(world: WorldData) {
    const t = world.terrain;
    this.cols = t.cols;
    this.rows = t.rows;
    this.resolution = t.resolution;
    this.width = (t.cols - 1) * t.resolution;
    this.depth = (t.rows - 1) * t.resolution;
    this.heights = Float32Array.from(t.heights);

    this.waterLevels = world.water.map((poly) => this.carveWaterBed(poly));
    this.mesh = this.buildMesh(world);
  }

  /** Grid X coordinate of column c. */
  private colX(c: number): number {
    return -this.width / 2 + c * this.resolution;
  }

  /** Grid Z coordinate of row r (row 0 = north = -Z). */
  private rowZ(r: number): number {
    return -this.depth / 2 + r * this.resolution;
  }

  /** Bilinear height sample at world (x, z). Clamps outside the grid. */
  heightAt(x: number, z: number): number {
    const fc = ((x + this.width / 2) / this.width) * (this.cols - 1);
    const fr = ((z + this.depth / 2) / this.depth) * (this.rows - 1);
    const c0 = Math.max(0, Math.min(this.cols - 2, Math.floor(fc)));
    const r0 = Math.max(0, Math.min(this.rows - 2, Math.floor(fr)));
    const dc = Math.max(0, Math.min(1, fc - c0));
    const dr = Math.max(0, Math.min(1, fr - r0));
    const h = this.heights;
    const i = r0 * this.cols + c0;
    return (
      h[i] * (1 - dc) * (1 - dr) +
      h[i + 1] * dc * (1 - dr) +
      h[i + this.cols] * (1 - dc) * dr +
      h[i + this.cols + 1] * dc * dr
    );
  }

  /**
   * Lower the terrain inside a water polygon so the animated water plane has
   * an actual basin to sit in (SRTM is far too coarse to capture ponds).
   * Water level = lowest ring vertex height; bed dips below it with a smooth
   * edge falloff. Returns the water surface level.
   */
  private carveWaterBed(poly: Vec2[]): number {
    let level = Infinity;
    for (const [x, z] of poly) level = Math.min(level, this.heightAt(x, z));
    if (!isFinite(level)) return 0;

    const { minX, minZ, maxX, maxZ } = polygonBounds(poly);
    const c0 = Math.max(0, Math.floor(((minX + this.width / 2) / this.width) * (this.cols - 1)));
    const c1 = Math.min(this.cols - 1, Math.ceil(((maxX + this.width / 2) / this.width) * (this.cols - 1)));
    const r0 = Math.max(0, Math.floor(((minZ + this.depth / 2) / this.depth) * (this.rows - 1)));
    const r1 = Math.min(this.rows - 1, Math.ceil(((maxZ + this.depth / 2) / this.depth) * (this.rows - 1)));

    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const x = this.colX(c);
        const z = this.rowZ(r);
        if (!pointInPolygon(x, z, poly)) continue;
        // Distance to polygon edge approximated by nearest-vertex distance —
        // good enough for a soft bank on small ponds.
        let edgeDist = Infinity;
        for (const [px, pz] of poly) {
          edgeDist = Math.min(edgeDist, Math.hypot(x - px, z - pz));
        }
        const falloff = Math.min(1, edgeDist / 6);
        const bed = level - WATER_BED_DEPTH * (0.3 + 0.7 * falloff);
        const i = r * this.cols + c;
        this.heights[i] = Math.min(this.heights[i], bed);
      }
    }
    return level - 0.15; // water surface slightly below the bank
  }

  private buildMesh(world: WorldData): THREE.Mesh {
    const { cols, rows } = this;
    const positions = new Float32Array(cols * rows * 3);
    const colors = new Float32Array(cols * rows * 3);
    const uvs = new Float32Array(cols * rows * 2);

    // Landuse tint zones: forest floor darker, farmland brown-ish, grass fresh.
    const tintZones: { polys: Vec2[][]; color: THREE.Color; bounds: ReturnType<typeof polygonBounds>[] }[] = [
      { polys: world.forests, color: new THREE.Color(0.55, 0.62, 0.5), bounds: world.forests.map(polygonBounds) },
      { polys: world.farmland, color: new THREE.Color(1.12, 0.98, 0.72), bounds: world.farmland.map(polygonBounds) },
      { polys: world.grass, color: new THREE.Color(1.05, 1.12, 0.92), bounds: world.grass.map(polygonBounds) },
    ];

    const rng = makeRng(42);
    const base = new THREE.Color(1, 1, 1);
    const tmp = new THREE.Color();

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const x = this.colX(c);
        const z = this.rowZ(r);
        positions[i * 3] = x;
        positions[i * 3 + 1] = this.heights[i];
        positions[i * 3 + 2] = z;
        uvs[i * 2] = x;
        uvs[i * 2 + 1] = z;

        // Multiplicative tint over the ground texture, with gentle noise so
        // large lawns don't look flat-shaded.
        tmp.copy(base);
        for (const zone of tintZones) {
          for (let p = 0; p < zone.polys.length; p++) {
            const b = zone.bounds[p];
            if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) continue;
            if (pointInPolygon(x, z, zone.polys[p])) {
              tmp.copy(zone.color);
              break;
            }
          }
        }
        const n = 0.92 + rng() * 0.16;
        colors[i * 3] = tmp.r * n;
        colors[i * 3 + 1] = tmp.g * n;
        colors[i * 3 + 2] = tmp.b * n;
      }
    }

    const indices = new Uint32Array((cols - 1) * (rows - 1) * 6);
    let k = 0;
    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const i = r * cols + c;
        // CCW winding viewed from +Y (up): row 0 is -Z (north).
        indices[k++] = i;
        indices[k++] = i + cols;
        indices[k++] = i + 1;
        indices[k++] = i + 1;
        indices[k++] = i + cols;
        indices[k++] = i + cols + 1;
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.computeVertexNormals();

    const mat = new THREE.MeshStandardMaterial({
      map: groundTexture(),
      vertexColors: true,
      roughness: 0.95,
      metalness: 0,
    });

    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mesh.name = "terrain";
    return mesh;
  }

  /** Raw buffers for the Rapier static trimesh collider. */
  colliderData(): { vertices: Float32Array; indices: Uint32Array } {
    const geo = this.mesh.geometry;
    return {
      vertices: geo.getAttribute("position").array as Float32Array,
      indices: geo.getIndex()!.array as Uint32Array,
    };
  }
}
