/**
 * Terrain: heightfield mesh from the SRTM grid with landuse-tinted vertex
 * colors, plus the bilinear height sampler everything else drapes onto.
 */

import * as THREE from "three";
import type { Vec2, WaterwayData, WorldData } from "./types";
import { distSqToPolyline, makeRng, pointInPolygon, polygonBounds } from "./geometry";
import type { SeasonAppearance } from "./season";
import { groundMaps } from "./textures";

/** How far below the surrounding bank a pond bed sits (meters). */
const WATER_BED_DEPTH = 1.2;

/**
 * A `natural=water` polygon whose ring vertices span more than this height
 * (meters) is treated as flowing/riverside water on a slope rather than a
 * flat pond: its bed is carved *relative* to local grade and its surface
 * drapes the terrain, instead of flooding the whole polygon to one level.
 */
const FLAT_WATER_MAX_SPREAD = 2.5;

/**
 * Stream channel depth scales with mapped width: a 2 m ditch cuts ~0.6 m,
 * an 8 m river ~1.4 m, capped so nothing gouges a canyon. Typical depths
 * for Polish lowland drainage ditches and small rivers.
 */
function streamBedDepth(width: number): number {
  return Math.min(1.5, 0.35 + width * 0.13);
}

/** How far beyond the water's edge the bank slopes back to grade (meters). */
const STREAM_BANK_FALLOFF = 3.0;

export class Terrain {
  readonly mesh: THREE.Mesh;
  readonly cols: number;
  readonly rows: number;
  readonly resolution: number;
  readonly width: number;
  readonly depth: number;
  /** Mutable copy of heights — water carving happens before mesh build. */
  private readonly heights: Float32Array;
  /**
   * Per-water-polygon surface level computed during carving. A `null` entry
   * marks a sloped/riverside body whose surface drapes the terrain rather
   * than sitting at one flat level (see {@link carveWaterBed}).
   */
  readonly waterLevels: (number | null)[];

  /** Season + cloud-shadow uniforms shared with the ground shader patch. */
  private readonly seasonUniforms = {
    uSnow: { value: 0 },
    uGroundTint: { value: new THREE.Color(1, 1, 1) },
    /** Cloud-shadow darkening strength (0 = off; day-/weather-/panel-gated). */
    uCloudShadow: { value: 0 },
    /** Scroll offset for the cloud-shadow noise — shares the cloud drift. */
    uCloudShadowOffset: { value: new THREE.Vector2() },
  };

  constructor(world: WorldData) {
    const t = world.terrain;
    this.cols = t.cols;
    this.rows = t.rows;
    this.resolution = t.resolution;
    this.width = (t.cols - 1) * t.resolution;
    this.depth = (t.rows - 1) * t.resolution;
    this.heights = Float32Array.from(t.heights);

    this.waterLevels = world.water.map((poly) => this.carveWaterBed(poly));
    for (const ww of world.waterways) this.carveStreamBed(ww);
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
   * an actual basin to sit in (SRTM is far too coarse to capture water).
   *
   * Two regimes, chosen by how much the ring vertices vary in height:
   * - **Flat pond** (spread ≤ {@link FLAT_WATER_MAX_SPREAD}): bed dips below
   *   the *lowest* ring vertex; the surface is one flat level. Returns it.
   * - **Sloped / riverside** (larger spread): a flat level would flood the
   *   whole polygon to its lowest vertex, drowning the high bank. Instead the
   *   bed is carved *relative* to local grade so the basin follows the slope,
   *   and `null` is returned to tell water.ts to drape the surface on terrain.
   */
  private carveWaterBed(poly: Vec2[]): number | null {
    let minLevel = Infinity;
    let maxLevel = -Infinity;
    for (const [x, z] of poly) {
      const h = this.heightAt(x, z);
      minLevel = Math.min(minLevel, h);
      maxLevel = Math.max(maxLevel, h);
    }
    if (!isFinite(minLevel)) return 0;
    const sloped = maxLevel - minLevel > FLAT_WATER_MAX_SPREAD;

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
        // good enough for a soft bank.
        let edgeDist = Infinity;
        for (const [px, pz] of poly) {
          edgeDist = Math.min(edgeDist, Math.hypot(x - px, z - pz));
        }
        const falloff = Math.min(1, edgeDist / 6);
        const dip = WATER_BED_DEPTH * (0.3 + 0.7 * falloff);
        const i = r * this.cols + c;
        // Sloped: subtract from local grade so the channel descends with the
        // bank. Flat: clamp down toward one bed level under the lowest vertex.
        this.heights[i] = sloped ? this.heights[i] - dip : Math.min(this.heights[i], minLevel - dip);
      }
    }
    // Flat ponds sit at a single level just below the bank; sloped bodies
    // drape (null) — water.ts samples terrain per vertex instead.
    return sloped ? null : minLevel - 0.15;
  }

  /**
   * Carve a channel along a waterway polyline. Unlike pond carving (which
   * flattens to one water level), streams flow downhill, so the cut is
   * *relative*: each vertex is lowered by the full bed depth within the
   * mapped width and eases back to grade over STREAM_BANK_FALLOFF —
   * smoothstep keeps the banks rounded instead of terraced.
   */
  private carveStreamBed(ww: WaterwayData): void {
    const half = ww.width / 2;
    const depth = streamBedDepth(ww.width);
    const reach = half + STREAM_BANK_FALLOFF;
    const reachSq = reach * reach;

    const { minX, minZ, maxX, maxZ } = polygonBounds(ww.path);
    const c0 = Math.max(0, Math.floor(((minX - reach + this.width / 2) / this.width) * (this.cols - 1)));
    const c1 = Math.min(this.cols - 1, Math.ceil(((maxX + reach + this.width / 2) / this.width) * (this.cols - 1)));
    const r0 = Math.max(0, Math.floor(((minZ - reach + this.depth / 2) / this.depth) * (this.rows - 1)));
    const r1 = Math.min(this.rows - 1, Math.ceil(((maxZ + reach + this.depth / 2) / this.depth) * (this.rows - 1)));

    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const dSq = distSqToPolyline(this.colX(c), this.rowZ(r), ww.path);
        if (dSq >= reachSq) continue;
        const d = Math.sqrt(dSq);
        // 1 inside the channel, smoothstep down to 0 at the falloff edge.
        const t = d <= half ? 1 : 1 - (d - half) / STREAM_BANK_FALLOFF;
        const s = t * t * (3 - 2 * t);
        this.heights[r * this.cols + c] -= depth * s;
      }
    }
  }

  private buildMesh(world: WorldData): THREE.Mesh {
    const { cols, rows } = this;
    const positions = new Float32Array(cols * rows * 3);
    const colors = new Float32Array(cols * rows * 3);
    const uvs = new Float32Array(cols * rows * 2);
    // Per-vertex landuse id for the ground shader: 0 default, 1 forest,
    // 2 farmland, 3 grass(meadow), 4 lawn, 5 scrub, 6 orchard, 7 vineyard —
    // derived from the same point-in-polygon test that already tints the vertex
    // (so no extractor splat channel is needed). Only ids 1/2/4 get a special
    // shader effect (forest floor / furrows / mown stripes); the rest tint only.
    const landuse = new Float32Array(cols * rows);

    // Split grass into wild meadow vs mown lawn (park/village_green) so lawns
    // can get short striped turf and meadows stay tall + flowery.
    const grassKinds = world.grassKinds ?? [];
    const meadowPolys = world.grass.filter((_, i) => grassKinds[i] !== "lawn");
    const lawnPolys = world.grass.filter((_, i) => grassKinds[i] === "lawn");

    // Landuse tint zones (order fixes the id = index+1). Forest floor darker,
    // farmland brown-ish, meadow fresh, lawn greener, scrub dry-olive, orchard
    // grassy, vineyard tilled.
    const tintZones: { polys: Vec2[][]; color: THREE.Color; bounds: ReturnType<typeof polygonBounds>[] }[] = [
      { polys: world.forests, color: new THREE.Color(0.55, 0.62, 0.5), bounds: world.forests.map(polygonBounds) },
      { polys: world.farmland, color: new THREE.Color(1.12, 0.98, 0.72), bounds: world.farmland.map(polygonBounds) },
      { polys: meadowPolys, color: new THREE.Color(1.05, 1.12, 0.92), bounds: meadowPolys.map(polygonBounds) },
      { polys: lawnPolys, color: new THREE.Color(0.92, 1.12, 0.82), bounds: lawnPolys.map(polygonBounds) },
      { polys: world.scrub ?? [], color: new THREE.Color(1.04, 1.0, 0.78), bounds: (world.scrub ?? []).map(polygonBounds) },
      { polys: world.orchards ?? [], color: new THREE.Color(1.0, 1.1, 0.84), bounds: (world.orchards ?? []).map(polygonBounds) },
      { polys: world.vineyards ?? [], color: new THREE.Color(1.1, 1.0, 0.76), bounds: (world.vineyards ?? []).map(polygonBounds) },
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
        let lu = 0;
        for (let zi = 0; zi < tintZones.length; zi++) {
          const zone = tintZones[zi];
          for (let p = 0; p < zone.polys.length; p++) {
            const b = zone.bounds[p];
            if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) continue;
            if (pointInPolygon(x, z, zone.polys[p])) {
              tmp.copy(zone.color);
              lu = zi + 1; // 1 forest, 2 farmland, 3 meadow, 4 lawn, 5 scrub, 6 orchard, 7 vineyard
              break;
            }
          }
        }
        landuse[i] = lu;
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
    geo.setAttribute("aLanduse", new THREE.BufferAttribute(landuse, 1));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.computeVertexNormals();

    const ground = groundMaps();
    const mat = new THREE.MeshStandardMaterial({
      map: ground.map,
      normalMap: ground.normalMap,
      vertexColors: true,
      roughness: 0.95,
      metalness: 0,
    });
    this.patchSeasonShader(mat);

    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mesh.name = "terrain";
    return mesh;
  }

  /**
   * Inject a season tint into the ground material: a multiplicative color
   * (warm in autumn, fresh in spring) and a blend toward snow-white driven
   * by {@link seasonUniforms}. The tile is a near-flat lowland heightfield,
   * so snow is applied uniformly rather than slope-masked.
   */
  private patchSeasonShader(mat: THREE.MeshStandardMaterial): void {
    mat.customProgramCacheKey = () => "terrain-season-cloudshadow";
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uSnow = this.seasonUniforms.uSnow;
      shader.uniforms.uGroundTint = this.seasonUniforms.uGroundTint;
      shader.uniforms.uCloudShadow = this.seasonUniforms.uCloudShadow;
      shader.uniforms.uCloudShadowOffset = this.seasonUniforms.uCloudShadowOffset;

      // Carry world XZ to the fragment shader so cloud shadows are anchored in
      // the world (they drift over the ground, not with the camera).
      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          "#include <common>\nvarying vec2 vCloudXZ;\nattribute float aLanduse;\nvarying float vLanduse;",
        )
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
          vCloudXZ = (modelMatrix * vec4(transformed, 1.0)).xz;
          vLanduse = aLanduse;`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          `#include <common>
          uniform float uSnow;
          uniform vec3 uGroundTint;
          uniform float uCloudShadow;
          uniform vec2 uCloudShadowOffset;
          varying vec2 vCloudXZ;
          varying float vLanduse;
          // Cheap 2-octave value noise for soft, broad cloud-shadow patches.
          float csHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
          float csNoise(vec2 p){
            vec2 i = floor(p); vec2 f = fract(p);
            vec2 u = f * f * (3.0 - 2.0 * f);
            float a = csHash(i), b = csHash(i + vec2(1.0, 0.0));
            float c = csHash(i + vec2(0.0, 1.0)), d = csHash(i + vec2(1.0, 1.0));
            return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
          }`,
        )
        .replace(
          "#include <color_fragment>",
          `#include <color_fragment>
          diffuseColor.rgb *= uGroundTint;
          // Anti-tiling: a broad ~80 m brightness wave breaks up the 8 m albedo
          // tile so open fields stop reading as a hard grid.
          diffuseColor.rgb *= 0.88 + 0.24 * csNoise(vCloudXZ * 0.013 + 17.0);
          {
            // Per-landuse character (procedural, no extra texture samples).
            // vLanduse interpolates across field edges -> soft natural seams.
            float farmMask = 1.0 - smoothstep(0.4, 1.2, abs(vLanduse - 2.0));
            float forestMask = 1.0 - smoothstep(0.4, 1.2, abs(vLanduse - 1.0));
            // Ploughed farmland: parallel ~2.7 m furrow banding along one axis.
            float furrow = sin(dot(vCloudXZ, vec2(0.95, 0.31)) * 2.3);
            diffuseColor.rgb *= 1.0 + furrow * 0.12 * farmMask;
            // Forest floor: darker, browner, littered (noise breakup).
            vec3 floorTint = vec3(0.78, 0.72, 0.6) * (0.85 + 0.3 * csNoise(vCloudXZ * 0.6));
            diffuseColor.rgb *= mix(vec3(1.0), floorTint, forestMask);
            // Mown lawn (id 4): faint alternating ~1.4 m stripes, like a cut
            // sports/park turf. Direction crosses the furrow axis so the two
            // never alias into one pattern at a meadow/farm seam.
            float lawnMask = 1.0 - smoothstep(0.4, 1.2, abs(vLanduse - 4.0));
            float stripe = sin(dot(vCloudXZ, vec2(0.28, 0.96)) * 4.5);
            diffuseColor.rgb *= 1.0 + stripe * 0.06 * lawnMask;
          }
          // Snow is a cool near-white; mixing (not adding) keeps it from blowing out.
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.90, 0.93, 0.97), uSnow);
          {
            // ~250 m features drifting on the wind; only the darker lobes read
            // as shadow (smoothstep gap), kept subtle by uCloudShadow.
            vec2 cp = vCloudXZ * 0.004 + uCloudShadowOffset * 6.0;
            float cl = 0.6 * csNoise(cp) + 0.4 * csNoise(cp * 2.1 + 5.3);
            float shadow = smoothstep(0.45, 0.75, cl);
            diffuseColor.rgb *= 1.0 - shadow * uCloudShadow;
          }`,
        );
    };
  }

  /**
   * Drive the drifting cloud shadows. @param strength peak darkening (0 = off),
   * @param offset shared cloud-drift offset so shadows track the cloud sheet.
   */
  setCloudShadow(strength: number, offset: THREE.Vector2): void {
    this.seasonUniforms.uCloudShadow.value = strength;
    this.seasonUniforms.uCloudShadowOffset.value.copy(offset);
  }

  /** Repaint the ground for the given season (instant — just uniforms). */
  setSeason(s: SeasonAppearance): void {
    this.seasonUniforms.uSnow.value = s.snow;
    this.seasonUniforms.uGroundTint.value.copy(s.groundTint);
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
