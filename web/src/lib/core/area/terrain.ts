/**
 * Terrain: heightfield mesh from the SRTM grid with landuse-tinted vertex
 * colors, plus the bilinear height sampler everything else drapes onto.
 */

import * as THREE from "three";
import { MeshStandardNodeMaterial } from "three/webgpu";
import { attribute, float, Fn, mix, positionWorld, sin, smoothstep, uniform, vec2, vec3 } from "three/tsl";
import type { Node, ShaderNodeObject } from "three/tsl";
import type { Vec2, WaterwayData, WorldData } from "@world-viewer/types";
import { densifyPath, distSqToPolyline, makeRng, pointInPolygon, PolygonSet, polygonBounds, projectToPolyline } from "@world-viewer/geometry";
import { computeBridgeSpans } from "@world-viewer/core/area/bridge";
import type { SeasonAppearance } from "@world-viewer/core/atmosphere/season";
import { groundMaps } from "@world-viewer/textures";
import { csNoise, sampleScaled } from "@world-viewer/tsl-helpers";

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

/** Terrain under a road/rail is flattened this far beyond its physical width. */
const PATH_FLATTEN_MARGIN = 1.2;
/** How wide the terrain shelf is for a mainline rail bed. */
const RAIL_BED_WIDTH = 3.6;
/** How wide the terrain shelf is for a service/siding rail bed. */
const RAIL_SERVICE_BED_WIDTH = 2.8;
/** Vertical clearance of a bridge deck above the water surface (m). */
const BRIDGE_CLEARANCE = 2.2;

export class Terrain {
  readonly mesh: THREE.Mesh;
  readonly cols: number;
  readonly rows: number;
  readonly resolution: number;
  readonly width: number;
  readonly depth: number;
  /** Mutable copy of heights — water carving and road flattening happen before mesh build. */
  private readonly heights: Float32Array;
  /**
   * Per-water-polygon surface level computed during carving. A `null` entry
   * marks a sloped/riverside body whose surface drapes the terrain rather
   * than sitting at one flat level (see {@link carveWaterBed}).
   */
  readonly waterLevels: (number | null)[];
  /** Keep the world for bridge-span queries passed to road/rail builders. */
  private readonly world: WorldData;

  /** Season + cloud-shadow uniform nodes driving the ground colorNode (ADR-12
   *  Phase 2). setSeason / setCloudShadow write their `.value`. */
  private readonly uSnow = uniform(0);
  private readonly uGroundTint = uniform(new THREE.Color(1, 1, 1));
  /** Cloud-shadow darkening strength (0 = off; day-/weather-/panel-gated). */
  private readonly uCloudShadow = uniform(0);
  /** Scroll offset for the cloud-shadow noise — shares the cloud drift. */
  private readonly uCloudShadowOffset = uniform(new THREE.Vector2());

  constructor(world: WorldData) {
    const t = world.terrain;
    this.world = world;
    this.cols = t.cols;
    this.rows = t.rows;
    this.resolution = t.resolution;
    this.width = (t.cols - 1) * t.resolution;
    this.depth = (t.rows - 1) * t.resolution;
    this.heights = Float32Array.from(t.heights);

    this.waterLevels = world.water.map((poly) => this.carveWaterBed(poly));
    for (const ww of world.waterways) this.carveStreamBed(ww);

    this.flattenPaths();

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

  /**
   * Flatten the terrain under roads and rails so the terrain grid never pokes
   * above the travelled surface. Bridge spans are left untouched — the deck is
   * raised above the water by the road/rail builder.
   */
  private flattenPaths(): void {
    const base = new Float32Array(this.heights);
    const sampleBase = (x: number, z: number): number => {
      const fc = ((x + this.width / 2) / this.width) * (this.cols - 1);
      const fr = ((z + this.depth / 2) / this.depth) * (this.rows - 1);
      const c0 = Math.max(0, Math.min(this.cols - 2, Math.floor(fc)));
      const r0 = Math.max(0, Math.min(this.rows - 2, Math.floor(fr)));
      const dc = Math.max(0, Math.min(1, fc - c0));
      const dr = Math.max(0, Math.min(1, fr - r0));
      const i = r0 * this.cols + c0;
      return (
        base[i] * (1 - dc) * (1 - dr) +
        base[i + 1] * dc * (1 - dr) +
        base[i + this.cols] * (1 - dc) * dr +
        base[i + this.cols + 1] * dc * dr
      );
    };

    const requests: Array<{ path: Vec2[]; width: number; lift: number; spans: Array<{ start: number; end: number }> }> = [];
    for (const road of this.world.roads) {
      requests.push({ path: road.path, width: road.width, lift: 0, spans: computeBridgeSpans(road.path, this.world) });
    }
    for (const rail of this.world.rails ?? []) {
      const width = rail.service ? RAIL_SERVICE_BED_WIDTH : RAIL_BED_WIDTH;
      requests.push({ path: rail.path, width, lift: 0, spans: computeBridgeSpans(rail.path, this.world) });
    }

    for (const req of requests) {
      if (req.path.length < 2) continue;
      const step = this.resolution / 2;
      const dense = densifyPath(req.path, step);
      const spanSegs = new Set<number>();
      for (const s of req.spans) {
        for (let k = s.start; k < s.end; k++) spanSegs.add(k);
      }
      const half = req.width / 2 + PATH_FLATTEN_MARGIN;
      const halfInner = req.width / 2;

      const { minX, minZ, maxX, maxZ } = polygonBounds(dense);
      const c0 = Math.max(0, Math.floor(((minX - half + this.width / 2) / this.width) * (this.cols - 1)));
      const c1 = Math.min(this.cols - 1, Math.ceil(((maxX + half + this.width / 2) / this.width) * (this.cols - 1)));
      const r0 = Math.max(0, Math.floor(((minZ - half + this.depth / 2) / this.depth) * (this.rows - 1)));
      const r1 = Math.min(this.rows - 1, Math.ceil(((maxZ + half + this.depth / 2) / this.depth) * (this.rows - 1)));

      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          const x = this.colX(c);
          const z = this.rowZ(r);
          const proj = projectToPolyline(x, z, dense);
          if (!proj) continue;
          const dx = x - proj.x;
          const dz = z - proj.z;
          const dist = Math.hypot(dx, dz);
          if (dist > half) continue;
          if (spanSegs.has(proj.seg)) continue;

          const target = sampleBase(proj.x, proj.z) + req.lift;
          const i = r * this.cols + c;
          // smoothstep blend: full flatten at the inner width, taper to 0 at margin.
          const t = dist <= halfInner ? 1 : 1 - (dist - halfInner) / PATH_FLATTEN_MARGIN;
          const blend = t * t * (3 - 2 * t);
          this.heights[i] = this.heights[i] * (1 - blend) + target * blend;
        }
      }
    }
  }

  /**
   * Compute the bridge-deck Y for a road/rail bridge span. The deck sits above
   * the higher of the two land anchors plus a clearance; it follows a straight
   * chord between anchors so the bridge reads as level even over a sloped river.
   */
  bridgeDeckHeight(path: Vec2[], span: { start: number; end: number }): { y0: number; y1: number } {
    const landY = (idx: number): number => {
      const [x, z] = path[idx];
      let y = this.heightAt(x, z);
      // If the anchor is itself in/near water, lift it to the local water surface.
      for (let wi = 0; wi < this.world.water.length; wi++) {
        if (pointInPolygon(x, z, this.world.water[wi]) && this.waterLevels[wi] !== null) {
          y = Math.max(y, this.waterLevels[wi] as number);
        }
      }
      for (const ww of this.world.waterways) {
        const dSq = distSqToPolyline(x, z, ww.path);
        if (dSq < (ww.width / 2 + 1.0) ** 2) {
          y = Math.max(y, this.heightAt(x, z) + streamBedDepth(ww.width));
        }
      }
      return y + BRIDGE_CLEARANCE;
    };
    return { y0: landY(span.start), y1: landY(span.end) };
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
    // Grid-indexed so the per-vertex "which zone?" test (cols×rows ≈ 250k
    // queries) doesn't linear-scan every polygon. Order = id priority (first
    // containing zone wins): forest, farmland, meadow, lawn, scrub, orchard, vineyard.
    const tintZones: { set: PolygonSet; color: THREE.Color }[] = [
      { set: new PolygonSet(world.forests), color: new THREE.Color(0.55, 0.62, 0.5) },
      { set: new PolygonSet(world.farmland), color: new THREE.Color(1.12, 0.98, 0.72) },
      { set: new PolygonSet(meadowPolys), color: new THREE.Color(1.05, 1.12, 0.92) },
      { set: new PolygonSet(lawnPolys), color: new THREE.Color(0.92, 1.12, 0.82) },
      { set: new PolygonSet(world.scrub ?? []), color: new THREE.Color(1.04, 1.0, 0.78) },
      { set: new PolygonSet(world.orchards ?? []), color: new THREE.Color(1.0, 1.1, 0.84) },
      { set: new PolygonSet(world.vineyards ?? []), color: new THREE.Color(1.1, 1.0, 0.76) },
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
          if (tintZones[zi].set.contains(x, z)) {
            tmp.copy(tintZones[zi].color);
            lu = zi + 1; // 1 forest, 2 farmland, 3 meadow, 4 lawn, 5 scrub, 6 orchard, 7 vineyard
            break;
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
    // colorNode handles albedo (map sampled with the scaled UV) + vertex color +
    // all the season/landuse/cloud-shadow modulation, so `map` and vertexColors
    // are NOT set on the material (colorNode replaces them). normalMap stays
    // native (subtle surface detail).
    const mat = new MeshStandardNodeMaterial({
      normalMap: ground.normalMap,
      roughness: 0.95,
      metalness: 0,
    });
    mat.colorNode = this.groundColorNode(ground.map);

    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mesh.name = "terrain";
    return mesh;
  }

  /**
   * Ground albedo as a TSL colorNode (ADR-12 Phase 2 — replaces the old
   * onBeforeCompile patch). Samples the albedo map with the scaled UV (the map's
   * repeat = 1/8, applied manually since node `texture()` doesn't auto-apply the
   * texture matrix), multiplies the landuse vertex color, then layers the season
   * tint, anti-tiling wave, per-landuse character (furrows/forest-floor/lawn),
   * snow, and drifting cloud shadow. World XZ (positionWorld.xz) anchors the
   * noise so cloud shadows drift over the ground, not with the camera.
   */
  private groundColorNode(map: THREE.Texture) {
    return Fn(() => {
      const albedo = sampleScaled(map);
      const vcol = attribute("color", "vec3");
      const lu = attribute("aLanduse", "float");
      const xz = positionWorld.xz;

      let c: ShaderNodeObject<Node> = albedo.mul(vcol).mul(this.uGroundTint);
      // Anti-tiling: a broad ~80 m brightness wave breaks up the 8 m albedo tile.
      c = c.mul(float(0.88).add(csNoise(xz.mul(0.013).add(17.0)).mul(0.24)));

      // Per-landuse character. aLanduse interpolates across edges -> soft seams.
      const farmMask = smoothstep(0.4, 1.2, lu.sub(2.0).abs()).oneMinus();
      const forestMask = smoothstep(0.4, 1.2, lu.sub(1.0).abs()).oneMinus();
      const lawnMask = smoothstep(0.4, 1.2, lu.sub(4.0).abs()).oneMinus();
      const furrow = sin(xz.dot(vec2(0.95, 0.31)).mul(2.3)); // ploughed farmland
      c = c.mul(float(1.0).add(furrow.mul(0.12).mul(farmMask)));
      const floorTint = vec3(0.78, 0.72, 0.6).mul(float(0.85).add(csNoise(xz.mul(0.6)).mul(0.3)));
      c = c.mul(mix(vec3(1.0), floorTint, forestMask)); // forest floor
      const stripe = sin(xz.dot(vec2(0.28, 0.96)).mul(4.5)); // mown-lawn stripes
      c = c.mul(float(1.0).add(stripe.mul(0.06).mul(lawnMask)));

      // Snow: mix (not add) toward a cool near-white so it never blows out.
      c = mix(c, vec3(0.9, 0.93, 0.97), this.uSnow);

      // Drifting cloud shadow: ~250 m noise features; only the darker lobes read.
      const cp = xz.mul(0.004).add(this.uCloudShadowOffset.mul(6.0));
      const cl = csNoise(cp).mul(0.6).add(csNoise(cp.mul(2.1).add(5.3)).mul(0.4));
      const shadow = smoothstep(0.45, 0.75, cl);
      c = c.mul(shadow.mul(this.uCloudShadow).oneMinus());
      return c;
    })();
  }

  /**
   * Drive the drifting cloud shadows. @param strength peak darkening (0 = off),
   * @param offset shared cloud-drift offset so shadows track the cloud sheet.
   */
  setCloudShadow(strength: number, offset: THREE.Vector2): void {
    this.uCloudShadow.value = strength;
    this.uCloudShadowOffset.value.copy(offset);
  }

  /** Repaint the ground for the given season (instant — just uniforms). */
  setSeason(s: SeasonAppearance): void {
    this.uSnow.value = s.snow;
    this.uGroundTint.value.copy(s.groundTint);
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
