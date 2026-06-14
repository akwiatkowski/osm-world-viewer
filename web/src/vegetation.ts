/**
 * Vegetation: procedural forest inside OSM forest polygons, individual OSM
 * trees, and grass tufts everywhere sensible. All GPU-instanced; canopies
 * and grass sway in the wind via a vertex-shader patch.
 */

import * as THREE from "three";
import { MeshStandardNodeMaterial } from "three/webgpu";
import { attribute, cos, float, Fn, instanceIndex, materialColor, mix, normalWorld, positionLocal, positionViewDirection, sin, smoothstep, step, texture, uniform, uv, vec3 } from "three/tsl";
import type { Vec2, WorldData } from "./types";
import { distSqToSegment, makeRng, pointInPolygon, polygonBounds, scatterInPolygon } from "./geometry";
import { densifyPath } from "./roads";
import type { SeasonAppearance } from "./season";
import { barkTexture, blossomTexture, flowerTexture, foliageTexture, grassBladeTexture, needleTexture, particleTexture, weedTexture } from "./textures";

// Sized for the 1 km default tile (1 km² of mostly-open ground). Grass at
// 2.4 m spacing yields ~150k candidates over a full tile, so MAX_GRASS must
// clear that or the fill loop stops partway and leaves the north half bald.
// These are the main GPU-load knobs — back them off (or widen grass spacing)
// if a denser tile stutters on lower-end hardware.
// MAX_TREES bumped 9000→14000 with the denser FOREST_SPACING below now that
// the M4 Pro FPS headroom is confirmed; the canopy distance LOD (aDetail tiers)
// keeps the extra trees cheap at range. Back both off in tandem if a heavier
// tile stutters.
const MAX_TREES = 14000;
const MAX_GRASS = 160000;
const MAX_FLOWERS = 24000;
const MAX_LEAVES = 24000;
/** Forest scatter spacing (m) — tighter than the old 4.5 for fuller stands. */
const FOREST_SPACING = 3.6;

/** Wildflower palette (Polish meadow): white daisy, yellow, poppy red, cornflower blue. */
const FLOWER_COLORS = [0xffffff, 0xf6d743, 0xd94b3a, 0x6f8fd8];

/** Shared per-frame / per-season uniform NODES bound into every veg material
 *  (ADR-12 Phase 2). A factory + derived type so they carry the full TSL node
 *  types (used inside the shaders) AND `.value` (written by the per-frame
 *  setters — uniform() nodes expose both). */
function makeVegUniforms() {
  return {
    uTime: uniform(0),
    uSnow: uniform(0),
    /** Sun travel direction (sun→scene) in VIEW space — for leaf backlight. */
    uSunDirView: uniform(new THREE.Vector3(0, -1, 0)),
    /** Current sunlight color (warm at golden hour). */
    uSunColor: uniform(new THREE.Color(1, 1, 1)),
    /** Backlight strength, folded with daylight so it fades out at night. */
    uBacklit: uniform(0),
    /** Camera world position — drives the canopy distance LOD. */
    uCamPos: uniform(new THREE.Vector3()),
    /** Unit wind direction in world XZ — the way foliage leans. */
    uWindDir: uniform(new THREE.Vector2(1, 0)),
    /** Gust-modulated wind strength (~0 … 1.4). */
    uWindStrength: uniform(0.4),
    /** 0 outside autumn, 1 in autumn — gates the per-tree autumn hue. */
    uAutumn: uniform(0),
  };
}
type VegUniforms = ReturnType<typeof makeVegUniforms>;

/**
 * Canopy distance-LOD has three tiers, encoded per-card in the aDetail attr:
 *   0 = silhouette shell — always drawn (defines the crown outline).
 *   1 = inner core fill  — drawn within CANOPY_LOD_DIST (collapsed beyond).
 *   2 = near-dense fill  — drawn only within NEAR_DETAIL_DIST; this is the
 *       extra close-up density that makes a crown read full and opaque (not
 *       see-through) when you walk up to it, with no cost at range.
 * Collapsed cards become a degenerate point (not rasterized), so the saving is
 * in fragments, not vertices. Past the fog the transitions are subtle.
 */
const CANOPY_LOD_DIST = 110;
const NEAR_DETAIL_DIST = 48;
/** Distinct trunk/branch skeletons generated per leafy species (instanced). */
const TRUNK_VARIANTS = 4;

export interface VegetationResult {
  group: THREE.Group;
  /** [x, y, z, radius, height] per tree — cylinder colliders for Rapier. */
  treeColliders: number[];
  /** Call once per frame with elapsed seconds (wind) + camera pos (canopy LOD). */
  update(time: number, camPos: THREE.Vector3): void;
  /**
   * Feed the current sun for leaf backlighting.
   * @param dirView sun travel direction (sun→scene) in view space
   * @param color   current sunlight color
   * @param strength 0..1 (typically dayFactor) — fades the glow out at night
   */
  setSun(dirView: THREE.Vector3, color: THREE.Color, strength: number): void;
  /** Feed the shared wind state — foliage leans + gusts with it. */
  setWind(dir: THREE.Vector2, strength: number): void;
  /** Repaint foliage/grass for the season (instant — colors + a uniform). */
  setSeason(s: SeasonAppearance): void;
}

/**
 * Inject wind sway (vertex) and, optionally, a snow dusting on up-facing
 * faces (fragment) into an instanced material. Snow uses the object-space
 * normal: trees only rotate about Y, so local up ≈ world up — top faces
 * whiten, undersides stay clear, scaled by the shared snow uniform.
 */
function addVegShader(
  mat: MeshStandardNodeMaterial,
  uniforms: VegUniforms,
  amplitude: number,
  heightRef: number,
  snowOnTop: boolean, // colorNode: dust up-facing faces white in winter
  backlit: boolean,
  lod: boolean, // canopy distance LOD (Stage C) — needs baked aInstPos
  autumn = false, // colorNode: per-tree autumn hue (leaf canopies)
): void {
  // ADR-12 Phase 2, Stage A: wind sway (positionNode) + leaf backlight
  // (emissiveNode). Both leave the color/alpha path NATIVE so alpha-tested leaf
  // cards keep their cutout. Snow/autumn (colorNode) + LOD are later stages.

  // Wind sway: displace the local vertex BEFORE the instance transform, so the
  // lean is in the plant's own frame (same as the old begin_vertex patch).
  // strength ramps with local y over heightRef; phase from instanceIndex de-syncs
  // the instances (spatial gust coherence dropped — imperceptible per-plant).
  mat.positionNode = Fn(() => {
    const p = positionLocal;
    const phase = float(instanceIndex).mul(0.37);
    const strength = smoothstep(0.0, heightRef, p.y);
    const osc = sin(uniforms.uTime.mul(1.6).add(phase)).add(sin(uniforms.uTime.mul(3.7).add(phase.mul(1.3))).mul(0.5));
    const amt = strength.mul(uniforms.uWindStrength).mul(amplitude);
    const along = osc.mul(0.5).add(0.7).mul(amt); // lean downwind, gusty
    const side = cos(uniforms.uTime.mul(1.3).add(phase)).mul(amt).mul(0.3); // flutter
    const wx = uniforms.uWindDir.x;
    const wy = uniforms.uWindDir.y;
    // perp = (-wy, wx)
    const dx = wx.mul(along).add(wy.negate().mul(side));
    const dz = wy.mul(along).add(wx.mul(side));
    const swayed = vec3(p.x.add(dx), p.y, p.z.add(dz));
    if (!lod) return swayed;
    // Distance LOD: collapse fill cards to the instance origin (degenerate, not
    // rasterized) by tier as the tree recedes. aDetail (per-vertex): 0 = always-on
    // silhouette, 1 = inner core (drop past CANOPY_LOD_DIST), 2 = near-dense (drop
    // past NEAR_DETAIL_DIST). aInstPos (per-instance, baked) gives the camera
    // distance without needing the instance matrix in-shader. keep = 0 collapses.
    const aInstPos = attribute("aInstPos", "vec3");
    const aDetail = attribute("aDetail", "float");
    const dist = aInstPos.sub(uniforms.uCamPos).length();
    const keep = step(1.5, aDetail).mul(step(NEAR_DETAIL_DIST, dist))
      .max(step(0.5, aDetail).mul(step(CANOPY_LOD_DIST, dist)))
      .oneMinus();
    return swayed.mul(keep);
  })();

  // Leaf backlight (additive emissive — does NOT replace color/alpha): glow when
  // the sun sits behind the canopy relative to the camera. positionViewDirection
  // points surface→camera and aligns with the sun's travel dir in that case.
  if (backlit) {
    mat.emissiveNode = Fn(() => {
      const bl = positionViewDirection.dot(uniforms.uSunDirView).clamp(0.0, 1.0).pow(4.0);
      return uniforms.uSunColor.mul(uniforms.uBacklit.mul(bl));
    })();
  }

  // Snow dusting (up-facing faces, winter) + per-tree autumn hue (leaf canopies).
  // Both REPLACE the diffuse, so reconstruct the base albedo (material.color x map)
  // and feed the map alpha to opacityNode so alpha-tested leaf cutouts survive. The
  // node material still layers instanceColor/vertexColor on top. normalWorld.y is
  // the up-facing mask (trees rotate only about Y, so it reads as "snow on top").
  if (snowOnTop || autumn) {
    const map = mat.map;
    mat.colorNode = Fn(() => {
      const albedo = map ? materialColor.mul(texture(map, uv()).rgb) : materialColor;
      const afterAutumn = autumn
        ? mix(albedo, attribute("aAutumnColor", "vec3"), uniforms.uAutumn.mul(0.85))
        : albedo;
      return snowOnTop
        ? mix(afterAutumn, vec3(0.95, 0.96, 0.98), uniforms.uSnow.mul(smoothstep(0.15, 0.7, normalWorld.y)).clamp(0.0, 1.0))
        : afterAutumn;
    })();
    if (map) mat.opacityNode = texture(map, uv()).a;
  }
}

/**
 * A canopy built from many small leaf cards scattered through an ellipsoid.
 * Each card is a quad facing radially outward (so it lights like a rounded
 * crown) carrying the alpha-tested foliage texture — overlapping cards give
 * a full but ragged, leafy silhouette instead of a solid blob. The cluster
 * sits with its bottom near `baseY` (the trunk top).
 */
function leafyCanopyGeometry(
  rng: () => number,
  rx: number,
  ry: number,
  cards: number,
  cardSize: number,
  baseY: number,
  nearCards = 0,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const detail: number[] = []; // 2 = near-only, 1 = inner core, 0 = silhouette
  const indices: number[] = [];
  const n = new THREE.Vector3();
  const tan = new THREE.Vector3();
  const bit = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  const cornerY = baseY + ry; // raise the cluster so it rests atop the trunk
  let vbase = 0;
  // First `cards` are the base crown (shell + inner core); the next
  // `nearCards` are extra near-only fill scattered through the whole ellipsoid
  // to close up the silhouette when the camera is close.
  const total = cards + nearCards;
  for (let k = 0; k < total; k++) {
    const isNear = k >= cards;
    // Uniform-ish point inside the unit ball, scaled to the ellipsoid.
    let px = 0;
    let py = 0;
    let pz = 0;
    do {
      px = rng() * 2 - 1;
      py = rng() * 2 - 1;
      pz = rng() * 2 - 1;
    } while (px * px + py * py + pz * pz > 1);
    // Normalized radius within the ellipsoid (0 center … 1 surface). Cards in
    // the inner core are interior fill the silhouette doesn't need at range.
    const radiusFrac = Math.sqrt(px * px + py * py + pz * pz);
    const tier = isNear ? 2 : radiusFrac < 0.75 ? 1 : 0;
    px *= rx;
    py *= ry;
    pz *= rx;
    // Outward ellipsoid normal at the point (gradient of x²/rx²+y²/ry²+z²/rz²).
    n.set(px / (rx * rx), py / (ry * ry), pz / (rx * rx));
    if (n.lengthSq() < 1e-6) n.set(0, 1, 0);
    n.normalize();
    // Tangent frame perpendicular to the card normal.
    if (Math.abs(n.y) > 0.99) tan.set(1, 0, 0);
    else tan.copy(up).cross(n).normalize();
    bit.copy(n).cross(tan).normalize();
    const s = cardSize * (0.7 + rng() * 0.6);
    for (const [cu, cv] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ]) {
      positions.push(
        px + tan.x * cu * s + bit.x * cv * s,
        cornerY + py + tan.y * cu * s + bit.y * cv * s,
        pz + tan.z * cu * s + bit.z * cv * s,
      );
      normals.push(n.x, n.y, n.z);
    }
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    detail.push(tier, tier, tier, tier);
    indices.push(vbase, vbase + 1, vbase + 2, vbase, vbase + 2, vbase + 3);
    vbase += 4;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setAttribute("aDetail", new THREE.Float32BufferAttribute(detail, 1));
  geo.setIndex(indices);
  return geo;
}

/** Deciduous: gnarled branching trunk variants + a broad leafy crown. */
function deciduousGeometry(rng: () => number): { trunks: THREE.BufferGeometry[]; canopy: THREE.BufferGeometry } {
  const trunkH = 2.2;
  const trunks = makeSkeletonVariants(rng, {
    levels: 2,
    trunkLength: 2.4,
    trunkRadius: 0.2,
    childCount: [3, 2],
    lengthFalloff: 0.6,
    radiusFalloff: 0.52,
    childAngle: 0.85,
    childStart: 0.45,
    gnarliness: 0.12,
    growth: 0.12,
    segments: 5,
    sectionLen: 0.5,
    taper: 0.55,
  }, TRUNK_VARIANTS);
  // 16 base crown cards + 16 near-only fill (drops beyond NEAR_DETAIL_DIST).
  const canopy = leafyCanopyGeometry(rng, 1.9, 1.5, 16, 1.2, trunkH, 16);
  return { trunks, canopy };
}

/** Birch: tall slender upright trunk variants + a small, sparse crown. */
function birchGeometry(rng: () => number): { trunks: THREE.BufferGeometry[]; canopy: THREE.BufferGeometry } {
  const trunkH = 3.2;
  const trunks = makeSkeletonVariants(rng, {
    levels: 2,
    trunkLength: 3.2,
    trunkRadius: 0.11,
    childCount: [2, 2],
    lengthFalloff: 0.55,
    radiusFalloff: 0.5,
    childAngle: 0.7,
    childStart: 0.55,
    gnarliness: 0.16, // whippier birch twigs
    growth: 0.2, // strongly upright
    segments: 5,
    sectionLen: 0.55,
    taper: 0.62,
  }, TRUNK_VARIANTS);
  const canopy = leafyCanopyGeometry(rng, 1.25, 1.7, 11, 0.95, trunkH, 9);
  return { trunks, canopy };
}

/** Conifer: a single straight tapered trunk (hidden under the cones/needles). */
function coniferGeometry(): { trunks: THREE.BufferGeometry[]; canopy: THREE.BufferGeometry } {
  const trunkH = 1.6;
  const trunk = new THREE.CylinderGeometry(0.12, 0.18, trunkH, 6);
  trunk.translate(0, trunkH / 2, 0);

  const lower = new THREE.ConeGeometry(1.6, 3.2, 7);
  lower.translate(0, trunkH + 1.6, 0);
  const upper = new THREE.ConeGeometry(1.1, 2.6, 7);
  upper.translate(0, trunkH + 3.4, 0);

  // Manual merge (avoids importing BufferGeometryUtils for one call).
  const merged = mergeGeoms([lower, upper]);
  return { trunks: [trunk], canopy: merged };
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

/** Tunable shape of a recursive branch skeleton (see branchSkeleton). */
interface SkeletonOpts {
  /** How many child generations to spawn beyond the trunk (level 0). */
  levels: number;
  trunkLength: number;
  trunkRadius: number;
  /** Children spawned per level (index = parent level). */
  childCount: number[];
  /** Child length / radius as a fraction of the parent's. */
  lengthFalloff: number;
  radiusFalloff: number;
  /** Tilt (rad) of a child away from its parent's axis. */
  childAngle: number;
  /** Fraction up the parent where children may start. */
  childStart: number;
  /** Random per-section twist; divided by radius so thin twigs curl more. */
  gnarliness: number;
  /** 0..1 nudge of each section back toward vertical (phototropism). */
  growth: number;
  /** Sides per tube ring. */
  segments: number;
  /** Distance (m) between rings along a branch. */
  sectionLen: number;
  /** Total radius reduction (0..1) from base to tip of a branch. */
  taper: number;
}

/**
 * Recursive gnarled branch skeleton (EZ-Tree-inspired). A queue of branches,
 * each swept as a tapered tube of `segments`-sided rings: every section steps
 * forward along the branch's local +Y, with the orientation perturbed by
 * gnarliness (random twist, stronger on thin branches) and nudged back toward
 * vertical by a small growth force. Child branches spawn from the upper part of
 * their parent and recurse one level shorter + thinner. Output is one indexed
 * geometry with position/normal/uv so the shared bark map/normal tiles over it.
 */
function branchSkeleton(rng: () => number, o: SkeletonOpts): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const UP = new THREE.Vector3(0, 1, 0);
  interface Branch {
    origin: THREE.Vector3;
    orient: THREE.Quaternion;
    radius: number;
    length: number;
    level: number;
  }
  const queue: Branch[] = [
    { origin: new THREE.Vector3(0, 0, 0), orient: new THREE.Quaternion(), radius: o.trunkRadius, length: o.trunkLength, level: 0 },
  ];
  const dir = new THREE.Vector3();
  const tan = new THREE.Vector3();
  const bit = new THREE.Vector3();
  const step = new THREE.Vector3();
  const qPerturb = new THREE.Quaternion();
  const ePerturb = new THREE.Euler();
  const qGrow = new THREE.Quaternion();
  const qIdent = new THREE.Quaternion();
  const qRoll = new THREE.Quaternion();
  const qTilt = new THREE.Quaternion();

  while (queue.length > 0) {
    const b = queue.shift()!;
    const sections = Math.max(2, Math.round(b.length / o.sectionLen));
    const pos = b.origin.clone();
    const orient = b.orient.clone();
    let cumLen = 0;
    const secPos: THREE.Vector3[] = [];
    const secOrient: THREE.Quaternion[] = [];
    const secRadius: number[] = [];
    let prevRing = -1;
    for (let s = 0; s <= sections; s++) {
      const r = Math.max(0.01, b.radius * (1 - o.taper * (s / sections)));
      // Ring basis from the current orientation (local X/Z around local +Y).
      tan.set(1, 0, 0).applyQuaternion(orient);
      bit.set(0, 0, 1).applyQuaternion(orient);
      const ring = positions.length / 3;
      for (let j = 0; j < o.segments; j++) {
        const a = (j / o.segments) * Math.PI * 2;
        const cx = Math.cos(a);
        const cz = Math.sin(a);
        const nx = tan.x * cx + bit.x * cz;
        const ny = tan.y * cx + bit.y * cz;
        const nz = tan.z * cx + bit.z * cz;
        positions.push(pos.x + nx * r, pos.y + ny * r, pos.z + nz * r);
        normals.push(nx, ny, nz);
        uvs.push(j / o.segments, cumLen * 0.7);
      }
      if (prevRing >= 0) {
        for (let j = 0; j < o.segments; j++) {
          const j1 = (j + 1) % o.segments;
          indices.push(prevRing + j, ring + j, prevRing + j1);
          indices.push(prevRing + j1, ring + j, ring + j1);
        }
      }
      prevRing = ring;
      secPos.push(pos.clone());
      secOrient.push(orient.clone());
      secRadius.push(r);
      if (s < sections) {
        // Gnarliness: random twist, amplified on thin branches.
        const g = o.gnarliness / Math.max(0.05, r);
        ePerturb.set((rng() - 0.5) * g, (rng() - 0.5) * g * 0.5, (rng() - 0.5) * g);
        orient.multiply(qPerturb.setFromEuler(ePerturb));
        // Growth force: nudge the section's heading back toward vertical.
        if (o.growth > 0) {
          dir.set(0, 1, 0).applyQuaternion(orient);
          qGrow.setFromUnitVectors(dir, UP).slerp(qIdent, 1 - o.growth);
          orient.premultiply(qGrow);
        }
        const segLen = b.length / sections;
        dir.set(0, 1, 0).applyQuaternion(orient);
        pos.add(step.copy(dir).multiplyScalar(segLen));
        cumLen += segLen;
      }
    }
    if (b.level < o.levels) {
      const cc = o.childCount[b.level] ?? 0;
      const first = Math.floor(o.childStart * sections);
      for (let c = 0; c < cc; c++) {
        const si = Math.min(sections, first + Math.floor(rng() * Math.max(1, sections - first)));
        // Roll around the branch axis (radial spread) then tilt away from it.
        qRoll.setFromAxisAngle(UP, rng() * Math.PI * 2);
        qTilt.setFromEuler(ePerturb.set(o.childAngle * (0.7 + rng() * 0.6), 0, 0));
        const childOrient = secOrient[si].clone().multiply(qRoll).multiply(qTilt);
        queue.push({
          origin: secPos[si].clone(),
          orient: childOrient,
          radius: secRadius[si] * o.radiusFalloff,
          length: b.length * o.lengthFalloff * (0.8 + rng() * 0.4),
          level: b.level + 1,
        });
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  return geo;
}

/** A small library of distinct skeletons from one shape — instanced for variety. */
function makeSkeletonVariants(rng: () => number, o: SkeletonOpts, count: number): THREE.BufferGeometry[] {
  const out: THREE.BufferGeometry[] = [];
  for (let i = 0; i < count; i++) out.push(branchSkeleton(rng, o));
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

/**
 * Walk a regular grid over a polygon, aligned to its LONGEST edge (so orchard
 * rows / vineyard rows run along the plot the way they're actually planted),
 * calling `fn` for every grid point that falls inside the polygon. `rowIndex`
 * counts the across-rows so callers can place per-row structure (trellis posts).
 */
function orientedGrid(
  poly: Vec2[],
  alongStep: number,
  acrossStep: number,
  fn: (x: number, z: number, rowIndex: number, u: number) => void,
): void {
  if (poly.length < 3) return;
  // Longest edge → the "along" axis; its perpendicular is the "across" axis.
  let bestLen = -1;
  let ax = 1;
  let az = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x1, z1] = poly[i];
    const [x2, z2] = poly[(i + 1) % poly.length];
    const dx = x2 - x1;
    const dz = z2 - z1;
    const l2 = dx * dx + dz * dz;
    if (l2 > bestLen) {
      bestLen = l2;
      const len = Math.sqrt(l2) || 1;
      ax = dx / len;
      az = dz / len;
    }
  }
  const px = -az; // across axis (unit, perpendicular)
  const pz = ax;
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const [x, z] of poly) {
    const u = x * ax + z * az;
    const v = x * px + z * pz;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  let rowIndex = 0;
  for (let v = minV; v <= maxV; v += acrossStep) {
    for (let u = minU; u <= maxU; u += alongStep) {
      const x = ax * u + px * v;
      const z = az * u + pz * v;
      if (pointInPolygon(x, z, poly)) fn(x, z, rowIndex, u);
    }
    rowIndex++;
  }
}

export function buildVegetation(world: WorldData, heightAt: (x: number, z: number) => number): VegetationResult {
  const rng = makeRng(7331);
  const group = new THREE.Group();
  group.name = "vegetation";
  const uniforms = makeVegUniforms();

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

  type TreeKind = "decid" | "conifer" | "birch";
  // Polish lowland mix: pine-heavy forests (Lasy Państwowe ~58% pine), with
  // birch as the common pioneer/edge species and broadleaf elsewhere.
  const forestKind = (): TreeKind => (rng() < 0.55 ? "conifer" : rng() < 0.78 ? "decid" : "birch");
  const treeRowKind = (): TreeKind => (rng() < 0.3 ? "conifer" : rng() < 0.78 ? "decid" : "birch");
  const fieldKind = (): TreeKind => (rng() < 0.65 ? "decid" : "birch");

  let treeSpots: { x: number; z: number; kind: TreeKind; orchard?: boolean }[] = [];
  world.forests.forEach((forest, fi) => {
    // Bias species by OSM leaf_type: needleleaf → conifers, broadleaf → decid/birch,
    // mixed/unknown → the default mix. So a tagged pine wood reads as conifers.
    const leaf = world.forestLeaf?.[fi] ?? null;
    const kindFn: () => TreeKind =
      leaf === "needleleaf" ? () => "conifer"
      : leaf === "broadleaf" ? () => (rng() < 0.72 ? "decid" : "birch")
      : forestKind;
    for (const [x, z] of scatterInPolygon(forest, FOREST_SPACING, rng, plantable)) {
      treeSpots.push({ x, z, kind: kindFn() });
    }
  });
  for (const [x, z] of world.trees) {
    if (plantable(x, z)) treeSpots.push({ x, z, kind: treeRowKind() });
  }
  // Trees planted along natural=tree_row lines (rows beside roads/fields) —
  // densified to ~6 m spacing so the row reads as a regular planting.
  for (const row of world.treeRows ?? []) {
    if (row.length < 2) continue;
    for (const [x, z] of densifyPath(row, 6)) {
      if (plantable(x, z)) treeSpots.push({ x, z, kind: treeRowKind() });
    }
  }
  // A few scattered field trees outside forests keep open areas alive.
  for (const grassPoly of world.grass) {
    for (const [x, z] of scatterInPolygon(grassPoly, 28, rng, plantable)) {
      if (rng() < 0.5) treeSpots.push({ x, z, kind: fieldKind() });
    }
  }
  // Lone trees dotted across farmland margins (field/hedgerow trees).
  for (const farm of world.farmland) {
    for (const [x, z] of scatterInPolygon(farm, 32, rng, plantable)) {
      if (rng() < 0.4) treeSpots.push({ x, z, kind: fieldKind() });
    }
  }
  // Small copses (kępy drzew): a handful of clustered trees in random open
  // ground — breaks up the empty fields the way real Polish countryside does.
  // Count scales with tile area (~11 on a 1 km tile); tune COPSE_DENSITY.
  const insideForest = (x: number, z: number): boolean => world.forests.some((poly) => pointInPolygon(x, z, poly));
  const COPSE_DENSITY = 1 / 90000; // copses per m² of tile
  const copses = Math.round(world.sizeMeters * world.sizeMeters * COPSE_DENSITY);
  for (let c = 0; c < copses; c++) {
    const sx = (rng() - 0.5) * 2 * half;
    const sz = (rng() - 0.5) * 2 * half;
    if (!plantable(sx, sz) || insideForest(sx, sz)) continue;
    const groupKind = fieldKind();
    const n = 3 + Math.floor(rng() * 5); // 3–7 trees
    for (let i = 0; i < n; i++) {
      const a = rng() * Math.PI * 2;
      const r = rng() * 6; // within ~6 m
      const x = sx + Math.cos(a) * r;
      const z = sz + Math.sin(a) * r;
      // Mostly one species per copse, with the odd intruder.
      if (plantable(x, z)) treeSpots.push({ x, z, kind: rng() < 0.75 ? groupKind : fieldKind() });
    }
  }
  // Orchards (sady): fruit trees on a regular grid aligned to the plot's long
  // edge — uniform broadleaf, flagged so they all blossom (spring) + fruit
  // (autumn). The grid is what reads as an orchard vs a random scatter.
  for (const orchard of world.orchards ?? []) {
    orientedGrid(orchard, 4.5, 4.5, (x, z) => {
      if (plantable(x, z)) treeSpots.push({ x, z, kind: "decid", orchard: true });
    });
  }
  if (treeSpots.length > MAX_TREES) treeSpots = treeSpots.slice(0, MAX_TREES);

  // Furrowed bark with a matching normal map (albedo carries the brown, so the
  // material color stays white). Birch keeps its smooth pale bark (no normal) —
  // real birch is papery, not furrowed.
  const barkMaps = barkTexture();
  const barkMat = new THREE.MeshStandardMaterial({
    map: barkMaps.map,
    normalMap: barkMaps.normalMap,
    color: 0xffffff,
    roughness: 1.0,
  });
  const birchBarkMat = new THREE.MeshStandardMaterial({ color: 0xd8dad2, roughness: 0.85 });
  // leafMat (deciduous + birch crowns): alpha-tested foliage cards. Its color
  // carries the season hue; per-instance colors are near-white brightness/warmth
  // jitter that multiplies over it, so a season change is just a color swap.
  // Conifers keep their evergreen needle color.
  const foliageMap = foliageTexture();
  const leafMat = new MeshStandardNodeMaterial({
    map: foliageMap,
    alphaTest: 0.45,
    side: THREE.DoubleSide,
    color: 0x4e7a3a,
    roughness: 0.9,
  });
  // No flatShading: on a node material with our sway positionNode, flatShading's
  // derivative (dpdx/dpdy) flat-normal gets hoisted into the vertex stage, which
  // WGSL rejects (derivatives are fragment-only). Smooth-shaded cones are fine —
  // the needle-card overlay carries the close-up detail.
  const needleMat = new MeshStandardNodeMaterial({ color: 0x2e5230, roughness: 0.9 });
  // Conifer needle-card foliage layered over the solid cones — alpha-tested
  // sprigs that give evergreens close-up needle detail instead of plastic cones.
  const needleMap = needleTexture();
  const needleCardMat = new MeshStandardNodeMaterial({
    map: needleMap,
    alphaTest: 0.4,
    side: THREE.DoubleSide,
    color: 0x33602f,
    roughness: 0.9,
  });
  addVegShader(leafMat, uniforms, 0.07, 3.5, true, true, true, true); // leaf-card canopies LOD + per-tree autumn
  addVegShader(needleMat, uniforms, 0.045, 3.0, true, true, false); // solid cones, no card LOD
  addVegShader(needleCardMat, uniforms, 0.045, 3.0, true, true, true); // needle cards: sway + snow + LOD

  // Shadows must honor the leaf alpha or canopies cast solid square blocks —
  // a depth material carrying the same cutout gives dappled shade instead.
  const leafDepthMat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map: foliageMap, alphaTest: 0.45 });
  const needleCardDepthMat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map: needleMap, alphaTest: 0.4 });

  const decid = deciduousGeometry(rng);
  const conif = coniferGeometry();
  const birch = birchGeometry(rng);
  // Needle-card cluster hugging the conifer cones (reuses the leaf-card builder,
  // sized narrower/taller to follow the conical body; cones stay as the
  // structural silhouette underneath). nearCards add close-up density.
  const coniferNeedleGeo = leafyCanopyGeometry(rng, 1.2, 2.4, 22, 0.85, 2.0, 11);

  const treeColliders: number[] = [];

  // Per-tree autumn hue spread: late-green → yellow → orange → red. Each crown
  // picks a point along this so an autumn forest turns unevenly.
  const AUTUMN_RAMP = [
    new THREE.Color(0x6f8a3a),
    new THREE.Color(0xc9a82e),
    new THREE.Color(0xc4701c),
    new THREE.Color(0x9e2f12),
  ];
  const autumnColorAt = (t: number, out: THREE.Color): void => {
    const f = t * (AUTUMN_RAMP.length - 1);
    const i = Math.min(AUTUMN_RAMP.length - 2, Math.floor(f));
    out.copy(AUTUMN_RAMP[i]).lerp(AUTUMN_RAMP[i + 1], f - i);
  };

  // Deciduous/birch leaf crowns — collected so setSeason can hide them in
  // winter (the bare trunk + branches then read as a leafless tree). Conifer
  // needle foliage is NOT collected: evergreens keep their needles all winter.
  const leafCanopyMeshes: THREE.InstancedMesh[] = [];

  const placeTrees = (
    kind: TreeKind,
    geo: { trunks: THREE.BufferGeometry[]; canopy: THREE.BufferGeometry },
    canopyMat: MeshStandardNodeMaterial,
    trunkMat: THREE.MeshStandardMaterial,
    treeH: number,
    leafCanopy: boolean,
    overlay?: { geo: THREE.BufferGeometry; mat: THREE.Material; depthMat: THREE.Material },
  ): void => {
    const spots = treeSpots.filter((t) => t.kind === kind);
    if (spots.length === 0) return;
    const n = spots.length;
    const variants = geo.trunks;
    const vCount = variants.length;
    const canopyMesh = new THREE.InstancedMesh(geo.canopy, canopyMat, n);
    // Optional second canopy layer sharing the trunk's transforms — used for
    // the conifer needle-card foliage layered over the solid cone.
    const overlayMesh = overlay ? new THREE.InstancedMesh(overlay.geo, overlay.mat, n) : null;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);
    const v = new THREE.Vector3();
    const s = new THREE.Vector3();
    const c = new THREE.Color();
    const ac = new THREE.Color();
    // Per-instance matrices kept so the per-variant trunk meshes can index them;
    // each tree is randomly assigned one of the trunk skeleton variants.
    const mats: THREE.Matrix4[] = [];
    const variantOf = new Uint8Array(n);
    // Per-instance autumn target colour (leaf canopies only — conifers stay green).
    const autumnCol = leafCanopy ? new Float32Array(n * 3) : null;
    // Per-instance world position (x, baseY, z) — read in-shader for the canopy
    // distance LOD (avoids needing the instance matrix in TSL).
    const instPos = new Float32Array(n * 3);
    spots.forEach((t, i) => {
      // ~12% saplings, the rest a broad mature size spread.
      const scale = rng() < 0.12 ? 0.45 + rng() * 0.2 : 0.8 + rng() * 0.6;
      const y = heightAt(t.x, t.z) - 0.1;
      q.setFromAxisAngle(yAxis, rng() * Math.PI * 2);
      m.compose(v.set(t.x, y, t.z), q, s.set(scale, scale * (0.9 + rng() * 0.25), scale));
      mats.push(m.clone());
      variantOf[i] = (rng() * vCount) | 0;
      canopyMesh.setMatrixAt(i, m);
      if (overlayMesh) overlayMesh.setMatrixAt(i, m);
      instPos[i * 3] = t.x;
      instPos[i * 3 + 1] = y;
      instPos[i * 3 + 2] = t.z;
      // Near-white jitter: brightness varies tree to tree, with a faint
      // warm/cool R↔B skew for subtle hue diversity over the season base.
      const bright = 0.82 + rng() * 0.18;
      c.setRGB(bright * (1 + 0.06 * (rng() - 0.5)), bright, bright * (1 - 0.06 * (rng() - 0.5)));
      canopyMesh.setColorAt(i, c);
      if (autumnCol) {
        autumnColorAt(rng(), ac);
        autumnCol[i * 3] = ac.r;
        autumnCol[i * 3 + 1] = ac.g;
        autumnCol[i * 3 + 2] = ac.b;
      }
      treeColliders.push(t.x, y, t.z, 0.25 * scale, treeH * scale);
    });
    if (autumnCol) {
      canopyMesh.geometry.setAttribute("aAutumnColor", new THREE.InstancedBufferAttribute(autumnCol, 3));
    }
    // aInstPos drives the canopy LOD (read per-instance in the sway positionNode).
    canopyMesh.geometry.setAttribute("aInstPos", new THREE.InstancedBufferAttribute(instPos, 3));
    if (overlayMesh) {
      overlayMesh.geometry.setAttribute("aInstPos", new THREE.InstancedBufferAttribute(instPos, 3));
    }
    canopyMesh.castShadow = true;
    canopyMesh.receiveShadow = true;
    if (leafCanopy) {
      canopyMesh.customDepthMaterial = leafDepthMat;
      leafCanopyMeshes.push(canopyMesh);
    }
    group.add(canopyMesh);
    if (overlayMesh) {
      overlayMesh.castShadow = true;
      overlayMesh.receiveShadow = true;
      overlayMesh.customDepthMaterial = overlay!.depthMat;
      group.add(overlayMesh);
    }
    // One InstancedMesh per trunk skeleton variant (each over its subset).
    for (let vi = 0; vi < vCount; vi++) {
      const idxs: number[] = [];
      for (let i = 0; i < n; i++) if (variantOf[i] === vi) idxs.push(i);
      if (idxs.length === 0) continue;
      const trunkMesh = new THREE.InstancedMesh(variants[vi], trunkMat, idxs.length);
      idxs.forEach((idx, j) => trunkMesh.setMatrixAt(j, mats[idx]));
      trunkMesh.castShadow = true;
      group.add(trunkMesh);
    }
  };

  placeTrees("decid", decid, leafMat, barkMat, 5.5, true);
  placeTrees("conifer", conif, needleMat, barkMat, 6.2, false, {
    geo: coniferNeedleGeo,
    mat: needleCardMat,
    depthMat: needleCardDepthMat,
  });
  placeTrees("birch", birch, leafMat, birchBarkMat, 6.5, true);

  // --- Scrub (natural=scrub): low bushes among sparse grass -------------------
  // A shrub primitive (a small leafy ellipsoid sitting on the ground) scattered
  // through scrub polygons. Reuses the leaf-card foliage; its own flat seasonal
  // colour (no per-tree autumn attr), snow-dusted on top in winter — evergreen-
  // ish bushes stay put, they don't go fully bare like the deciduous trees.
  const MAX_SHRUBS = 9000;
  const shrubSpots: Vec2[] = [];
  for (const poly of world.scrub ?? []) {
    for (const [x, z] of scatterInPolygon(poly, 2.8, rng, plantable)) {
      if (shrubSpots.length >= MAX_SHRUBS) break;
      shrubSpots.push([x, z]);
    }
  }
  const shrubMat = new MeshStandardNodeMaterial({
    map: foliageMap,
    alphaTest: 0.45,
    side: THREE.DoubleSide,
    color: 0x5c7a38,
    roughness: 0.95,
  });
  addVegShader(shrubMat, uniforms, 0.06, 1.0, true, true, false); // sway + snow on top
  let shrubMesh: THREE.InstancedMesh | null = null;
  if (shrubSpots.length > 0) {
    const shrubGeo = leafyCanopyGeometry(rng, 0.9, 0.55, 10, 0.7, 0.0);
    shrubMesh = new THREE.InstancedMesh(shrubGeo, shrubMat, shrubSpots.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);
    const v = new THREE.Vector3();
    const s = new THREE.Vector3();
    const c = new THREE.Color();
    shrubSpots.forEach(([x, z], i) => {
      const scale = 0.7 + rng() * 0.7;
      q.setFromAxisAngle(yAxis, rng() * Math.PI * 2);
      m.compose(v.set(x, heightAt(x, z) - 0.05, z), q, s.set(scale, scale * (0.8 + rng() * 0.4), scale));
      shrubMesh!.setMatrixAt(i, m);
      const b = 0.82 + rng() * 0.18;
      c.setRGB(b * (1 + 0.06 * (rng() - 0.5)), b, b * (1 - 0.06 * (rng() - 0.5)));
      shrubMesh!.setColorAt(i, c);
    });
    shrubMesh.castShadow = true;
    shrubMesh.receiveShadow = true;
    shrubMesh.customDepthMaterial = leafDepthMat;
    group.add(shrubMesh);
  }

  // --- Vineyards (landuse=vineyard): low vine rows on trellis posts -----------
  // Rare in PL (south), so usually empty — built per spec. Rows run along the
  // plot's long edge: a low leafy vine strip every ~1 m, a wooden trellis post
  // every ~5 m. Vine foliage goes bare in winter (canes), posts stay.
  const vineSpots: Vec2[] = [];
  const postSpots: Vec2[] = [];
  for (const poly of world.vineyards ?? []) {
    orientedGrid(poly, 1.0, 2.0, (x, z) => {
      if (plantable(x, z)) vineSpots.push([x, z]);
    });
    orientedGrid(poly, 5.0, 2.0, (x, z) => {
      if (plantable(x, z)) postSpots.push([x, z]);
    });
  }
  const vineMat = new MeshStandardNodeMaterial({
    map: foliageMap,
    alphaTest: 0.45,
    side: THREE.DoubleSide,
    color: 0x4f6f2c,
    roughness: 0.95,
  });
  addVegShader(vineMat, uniforms, 0.05, 1.2, false, true, false);
  let vineMesh: THREE.InstancedMesh | null = null;
  if (vineSpots.length > 0) {
    const vineGeo = leafyCanopyGeometry(rng, 0.32, 0.55, 5, 0.5, 0.35); // thin, ~1.4 m tall row segment
    vineMesh = new THREE.InstancedMesh(vineGeo, vineMat, vineSpots.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);
    const v = new THREE.Vector3();
    const s = new THREE.Vector3();
    vineSpots.forEach(([x, z], i) => {
      q.setFromAxisAngle(yAxis, rng() * Math.PI * 2);
      m.compose(v.set(x, heightAt(x, z) - 0.05, z), q, s.set(1, 0.9 + rng() * 0.3, 1));
      vineMesh!.setMatrixAt(i, m);
    });
    vineMesh.castShadow = true;
    vineMesh.customDepthMaterial = leafDepthMat;
    group.add(vineMesh);
  }
  if (postSpots.length > 0) {
    const postGeo = new THREE.CylinderGeometry(0.04, 0.05, 1.5, 5);
    postGeo.translate(0, 0.75, 0);
    const postMesh = new THREE.InstancedMesh(postGeo, barkMat, postSpots.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const v = new THREE.Vector3();
    const s = new THREE.Vector3(1, 1, 1);
    postSpots.forEach(([x, z], i) => {
      m.compose(v.set(x, heightAt(x, z) - 0.05, z), q, s);
      postMesh.setMatrixAt(i, m);
    });
    postMesh.castShadow = true;
    group.add(postMesh);
  }

  // --- Spring blossom: pink/white crowns on a fraction of broadleaf trees -----
  // A sparse blossom card cluster overlaid on the canopy of ~35% of
  // deciduous/birch trees; visible only in spring (toggled in setSeason like
  // the wildflowers). Sways on the shared wind.
  const blossomSpots = treeSpots.filter((t) => t.kind !== "conifer" && (t.orchard || rng() < 0.35));
  let blossomMesh: THREE.InstancedMesh | null = null;
  if (blossomSpots.length > 0) {
    const blossomGeo = leafyCanopyGeometry(rng, 1.7, 1.3, 7, 1.1, 2.2);
    const blossomMat = new MeshStandardNodeMaterial({
      map: blossomTexture(),
      alphaTest: 0.4,
      side: THREE.DoubleSide,
      roughness: 0.85,
    });
    addVegShader(blossomMat, uniforms, 0.07, 3.0, false, false, false); // sway only
    blossomMesh = new THREE.InstancedMesh(blossomGeo, blossomMat, blossomSpots.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);
    const v = new THREE.Vector3();
    const s = new THREE.Vector3();
    const c = new THREE.Color();
    blossomSpots.forEach((t, i) => {
      const scale = 0.8 + rng() * 0.6;
      const y = heightAt(t.x, t.z) - 0.1;
      q.setFromAxisAngle(yAxis, rng() * Math.PI * 2);
      m.compose(v.set(t.x, y, t.z), q, s.set(scale, scale, scale));
      blossomMesh!.setMatrixAt(i, m);
      // Per-instance pink, near-white to a deeper blossom pink.
      const p = 0.55 + rng() * 0.45;
      c.setRGB(1.0, 0.72 + 0.2 * p, 0.78 + 0.15 * p);
      blossomMesh!.setColorAt(i, c);
    });
    blossomMesh.castShadow = false;
    blossomMesh.visible = false; // spring only
    group.add(blossomMesh);
  }

  // --- Seasonal fruit: small 3-D fruit in the crowns of some broadleaf trees --
  // ~30% of deciduous/birch trees bear fruit (apples/plums) — a handful of
  // instanced icosahedron spheres scattered through the outer crown, one fruit
  // colour per tree. Visible summer + autumn only (the ripening window); hidden
  // in spring (blossom time) and winter (bare). No sway — fruit barely move and
  // the canopy sway is driven by per-vertex height we don't have here.
  const FRUIT_COLORS = [0xb52f1c, 0xd28a1e, 0x7c2333]; // apple red, yellow, plum
  const MAX_FRUIT = 16000;
  const fruitInstances: { x: number; y: number; z: number; color: number; r: number }[] = [];
  for (const t of treeSpots) {
    if (t.kind === "conifer" || (!t.orchard && rng() >= 0.3)) continue;
    const treeY = heightAt(t.x, t.z) - 0.1;
    const scale = 0.8 + rng() * 0.6; // own scale draw, like blossom
    const crownCY = treeY + 3.0 * scale; // roughly mid-crown
    const rx = 1.7 * scale;
    const ryc = 1.2 * scale;
    const color = FRUIT_COLORS[(rng() * FRUIT_COLORS.length) | 0]; // one type per tree
    const n = 6 + ((rng() * 8) | 0); // 6–13 fruit
    for (let k = 0; k < n && fruitInstances.length < MAX_FRUIT; k++) {
      // Point on the outer shell of the crown ellipsoid (fruit hang outward).
      const u = rng() * Math.PI * 2;
      const vv = Math.acos(2 * rng() - 1);
      const shell = 0.6 + 0.4 * rng();
      fruitInstances.push({
        x: t.x + Math.sin(vv) * Math.cos(u) * rx * shell,
        y: crownCY + Math.cos(vv) * ryc * shell,
        z: t.z + Math.sin(vv) * Math.sin(u) * rx * shell,
        color,
        r: 0.09 + rng() * 0.05,
      });
    }
  }
  let fruitMesh: THREE.InstancedMesh | null = null;
  if (fruitInstances.length > 0) {
    const fruitGeo = new THREE.IcosahedronGeometry(1, 0);
    const fruitMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5, flatShading: true });
    fruitMesh = new THREE.InstancedMesh(fruitGeo, fruitMat, fruitInstances.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);
    const v = new THREE.Vector3();
    const s = new THREE.Vector3();
    const c = new THREE.Color();
    fruitInstances.forEach((f, i) => {
      q.setFromAxisAngle(yAxis, rng() * Math.PI * 2);
      m.compose(v.set(f.x, f.y, f.z), q, s.set(f.r, f.r, f.r));
      fruitMesh!.setMatrixAt(i, m);
      c.set(f.color);
      fruitMesh!.setColorAt(i, c);
    });
    fruitMesh.castShadow = true;
    fruitMesh.visible = false; // setSeason reveals it in summer/autumn
    group.add(fruitMesh);
  }

  // --- Fallen leaves: ground litter under broadleaf trees, autumn only -------
  // Flat foliage cards laid on the terrain around each deciduous/birch trunk
  // (conifers don't shed broadleaf). Shown only in autumn via setSeason — the
  // litter on the ground, complementing any falling-leaf particles in the air.
  const LITTER_COLORS = [0x9c5a22, 0xb0791f, 0x86421a, 0xc28a2a, 0x6e4b1c];
  const litterSpots: { x: number; z: number; color: number; size: number }[] = [];
  for (const t of treeSpots) {
    if (t.kind === "conifer") continue;
    const patches = 2 + ((rng() * 3) | 0); // 2–4 patches per tree
    for (let k = 0; k < patches && litterSpots.length < MAX_LEAVES; k++) {
      const ang = rng() * Math.PI * 2;
      const rad = 0.6 + rng() * 2.2; // scattered under the canopy spread
      litterSpots.push({
        x: t.x + Math.cos(ang) * rad,
        z: t.z + Math.sin(ang) * rad,
        color: LITTER_COLORS[(rng() * LITTER_COLORS.length) | 0],
        size: 0.5 + rng() * 0.5,
      });
    }
  }
  let litterMesh: THREE.InstancedMesh | null = null;
  if (litterSpots.length > 0) {
    const litterGeo = new THREE.PlaneGeometry(1, 1);
    litterGeo.rotateX(-Math.PI / 2); // lie flat, normal up
    const litterMat = new THREE.MeshStandardMaterial({ map: foliageMap, alphaTest: 0.4, side: THREE.DoubleSide, roughness: 1.0 });
    litterMesh = new THREE.InstancedMesh(litterGeo, litterMat, litterSpots.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);
    const v = new THREE.Vector3();
    const s = new THREE.Vector3();
    const c = new THREE.Color();
    litterSpots.forEach((p, i) => {
      q.setFromAxisAngle(yAxis, rng() * Math.PI * 2);
      m.compose(v.set(p.x, heightAt(p.x, p.z) + 0.03, p.z), q, s.set(p.size, 1, p.size));
      litterMesh!.setMatrixAt(i, m);
      c.set(p.color);
      litterMesh!.setColorAt(i, c);
    });
    litterMesh.receiveShadow = true;
    litterMesh.visible = false; // setSeason reveals it in autumn
    group.add(litterMesh);
  }

  // --- Grass tufts -------------------------------------------------------------
  const grassMat = new MeshStandardNodeMaterial({
    map: grassBladeTexture(),
    alphaTest: 0.5,
    side: THREE.DoubleSide,
    roughness: 1.0, // fully matte — the restored IBL gave grass a wet specular sheen
  });
  addVegShader(grassMat, uniforms, 0.12, 0.6, false, false, false);

  const forestBounds = world.forests.map(polygonBounds);
  const inForest = (x: number, z: number): boolean => {
    for (let i = 0; i < world.forests.length; i++) {
      const fb = forestBounds[i];
      if (x < fb.minX || x > fb.maxX || z < fb.minZ || z > fb.maxZ) continue;
      if (pointInPolygon(x, z, world.forests[i])) return true;
    }
    return false;
  };
  // Mown lawns (park/village_green) → short tufts, no wildflowers. Meadow and
  // generic open ground keep the taller flowery grass.
  const grassKinds = world.grassKinds ?? [];
  const lawnPolys = world.grass.filter((_, i) => grassKinds[i] === "lawn");
  const lawnBounds = lawnPolys.map(polygonBounds);
  const inLawn = (x: number, z: number): boolean => {
    for (let i = 0; i < lawnPolys.length; i++) {
      const lb = lawnBounds[i];
      if (x < lb.minX || x > lb.maxX || z < lb.minZ || z > lb.maxZ) continue;
      if (pointInPolygon(x, z, lawnPolys[i])) return true;
    }
    return false;
  };

  const tufts: Vec2[] = [];
  const tuftLawn: boolean[] = []; // index-aligned: short mown turf vs tall grass
  // Wildflowers share the grass sweep: scattered in open meadow only.
  const flowerSpots: { x: number; z: number; color: number }[] = [];
  const spacing = 2.4;
  for (let gz = -half; gz <= half && tufts.length < MAX_GRASS; gz += spacing) {
    for (let gx = -half; gx <= half && tufts.length < MAX_GRASS; gx += spacing) {
      const x = gx + (rng() - 0.5) * spacing;
      const z = gz + (rng() - 0.5) * spacing;
      // None on roads/buildings/water.
      if (onRoad(x, z) || inBuilding(x, z) || inWater(x, z)) continue;
      const inF = inForest(x, z);
      if (inF && rng() < 0.7) continue; // sparse in forest shade
      const lawn = !inF && inLawn(x, z);
      tufts.push([x, z]);
      tuftLawn.push(lawn);
      // A few percent of open-meadow spots also get a wildflower — never on a
      // mown lawn.
      if (!inF && !lawn && rng() < 0.06 && flowerSpots.length < MAX_FLOWERS) {
        flowerSpots.push({ x, z, color: FLOWER_COLORS[(rng() * FLOWER_COLORS.length) | 0] });
      }
    }
  }

  let grassMesh: THREE.InstancedMesh | null = null;
  if (tufts.length > 0) {
    grassMesh = new THREE.InstancedMesh(grassGeometry(), grassMat, tufts.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);
    const v = new THREE.Vector3();
    const s = new THREE.Vector3();
    const c = new THREE.Color();
    tufts.forEach(([x, z], i) => {
      q.setFromAxisAngle(yAxis, rng() * Math.PI);
      // Mown lawn: shorter, slightly narrower blades; meadow/other: tall.
      const lawn = tuftLawn[i];
      const w = (lawn ? 0.26 : 0.3) + rng() * 0.22;
      const h = lawn ? 0.1 + rng() * 0.1 : 0.28 + rng() * 0.3;
      m.compose(v.set(x, heightAt(x, z) - 0.02, z), q, s.set(w, h, w));
      grassMesh!.setMatrixAt(i, m);
      // Near-white jitter multiplied over grassMat.color (the season hue).
      const b = 0.85 + rng() * 0.18;
      c.setRGB(b * (1 + 0.05 * (rng() - 0.5)), b, b * (1 - 0.05 * (rng() - 0.5)));
      grassMesh!.setColorAt(i, c);
    });
    // Grass neither casts nor receives crisp shadows — too noisy, costs fill.
    group.add(grassMesh);
  }

  // --- Wildflowers (spring/summer only) ----------------------------------------
  const flowerMat = new MeshStandardNodeMaterial({
    map: flowerTexture(),
    alphaTest: 0.5,
    side: THREE.DoubleSide,
    roughness: 0.85,
  });
  addVegShader(flowerMat, uniforms, 0.1, 0.5, false, false, false); // sway like grass, no snow
  let flowerMesh: THREE.InstancedMesh | null = null;
  if (flowerSpots.length > 0) {
    flowerMesh = new THREE.InstancedMesh(grassGeometry(), flowerMat, flowerSpots.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);
    const v = new THREE.Vector3();
    const s = new THREE.Vector3();
    const c = new THREE.Color();
    flowerSpots.forEach((f, i) => {
      q.setFromAxisAngle(yAxis, rng() * Math.PI);
      const sz = 0.22 + rng() * 0.16;
      m.compose(v.set(f.x, heightAt(f.x, f.z) - 0.02, f.z), q, s.set(sz, sz + 0.12, sz));
      flowerMesh!.setMatrixAt(i, m);
      c.set(f.color);
      flowerMesh!.setColorAt(i, c);
    });
    group.add(flowerMesh);
  }

  // --- Ruderal weeds (pokrzywy): scrappy growth in the unmowable corners ------
  // Clumps along wall/fence barrier lines and just outside building footprint
  // edges — the strips a mower never reaches. Crossed-card clumps (taller than
  // grass), wind sway; green spring/summer → brown autumn → hidden under winter
  // snow. Hedges are skipped (already leafy in fences.ts).
  const MAX_WEEDS = 12000;
  const weedSpots: Vec2[] = [];
  const addWeedAt = (x: number, z: number): void => {
    if (weedSpots.length >= MAX_WEEDS) return;
    if (Math.abs(x) > half || Math.abs(z) > half) return;
    if (onRoad(x, z) || inWater(x, z)) return;
    weedSpots.push([x, z]);
  };
  for (const b of world.barriers ?? []) {
    if (b.kind === "hedge") continue;
    for (let i = 1; i < b.path.length; i++) {
      const [ax, az] = b.path[i - 1];
      const [bx, bz] = b.path[i];
      const dx = bx - ax;
      const dz = bz - az;
      const len = Math.hypot(dx, dz);
      if (len < 1e-3) continue;
      const nx = dz / len; // unit perpendicular to the segment
      const nz = -dx / len;
      for (let d = 0; d < len; d += 1.4) {
        if (rng() < 0.45) continue; // patchy, not a continuous strip
        const t = d / len;
        const side = rng() < 0.5 ? 1 : -1;
        const off = 0.4 + rng() * 0.4;
        addWeedAt(ax + dx * t + nx * off * side, az + dz * t + nz * off * side);
      }
    }
  }
  for (let bi = 0; bi < world.buildings.length; bi++) {
    const fp = world.buildings[bi].footprint;
    for (let i = 0; i < fp.length; i++) {
      const [ax, az] = fp[i];
      const [bx, bz] = fp[(i + 1) % fp.length];
      const dx = bx - ax;
      const dz = bz - az;
      const len = Math.hypot(dx, dz);
      if (len < 1e-3) continue;
      let nx = dz / len;
      let nz = -dx / len;
      // Point the normal OUTWARD (away from the footprint interior).
      const mx = (ax + bx) / 2;
      const mz = (az + bz) / 2;
      if (pointInPolygon(mx + nx * 0.5, mz + nz * 0.5, fp)) {
        nx = -nx;
        nz = -nz;
      }
      for (let d = 0.5; d < len; d += 2.2) {
        if (rng() < 0.55) continue;
        const t = d / len;
        const off = 0.3 + rng() * 0.35;
        addWeedAt(ax + dx * t + nx * off, az + dz * t + nz * off);
      }
    }
  }
  const weedMat = new MeshStandardNodeMaterial({
    map: weedTexture(),
    alphaTest: 0.4,
    side: THREE.DoubleSide,
    color: 0x5d7a36,
    roughness: 0.9,
  });
  addVegShader(weedMat, uniforms, 0.14, 0.9, false, false, false); // tall sway, no snow
  let weedMesh: THREE.InstancedMesh | null = null;
  if (weedSpots.length > 0) {
    weedMesh = new THREE.InstancedMesh(grassGeometry(), weedMat, weedSpots.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);
    const v = new THREE.Vector3();
    const s = new THREE.Vector3();
    const c = new THREE.Color();
    weedSpots.forEach(([x, z], i) => {
      q.setFromAxisAngle(yAxis, rng() * Math.PI);
      const w = 0.4 + rng() * 0.3;
      const h = 0.6 + rng() * 0.5;
      m.compose(v.set(x, heightAt(x, z) - 0.02, z), q, s.set(w, h, w));
      weedMesh!.setMatrixAt(i, m);
      // Near-white jitter multiplied over weedMat.color (the season hue).
      const bb = 0.85 + rng() * 0.2;
      c.setRGB(bb, bb, bb);
      weedMesh!.setColorAt(i, c);
    });
    group.add(weedMesh);
  }

  // --- Seasonal drift: falling leaves (autumn) / drifting petals (spring) ----
  // Leaves don't fall out of an empty sky — each particle is shed from an actual
  // broadleaf canopy near the camera, falls in WORLD space, then rests on the
  // ground for a random spell before another leaf lets go (intermittent, not a
  // steady snow). Over treeless fields nothing falls. Conifers don't shed.
  const broadleaf: { x: number; z: number; top: number }[] = [];
  for (const t of treeSpots) {
    if (t.kind === "conifer") continue;
    broadleaf.push({ x: t.x, z: t.z, top: heightAt(t.x, t.z) + 5 }); // ~canopy height
  }
  const DRIFT_COUNT = 220;
  const DRIFT_BOX = 26; // only trees within this radius of the camera shed visibly
  const PARKED_Y = -1e4; // a particle waiting to be shed lives far below ground
  const driftPos = new Float32Array(DRIFT_COUNT * 3);
  const driftPhase = new Float32Array(DRIFT_COUNT);
  const driftTimer = new Float32Array(DRIFT_COUNT); // seconds until this leaf next drops
  for (let i = 0; i < DRIFT_COUNT; i++) {
    driftPos[i * 3 + 1] = PARKED_Y;
    driftPhase[i] = rng() * Math.PI * 2;
    driftTimer[i] = rng() * 5; // staggered first drop so they don't release in unison
  }
  const driftGeo = new THREE.BufferGeometry();
  driftGeo.setAttribute("position", new THREE.BufferAttribute(driftPos, 3));
  const driftMat = new THREE.PointsMaterial({
    map: particleTexture(),
    size: 0.5,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
    color: 0xb0791f,
  });
  const driftMesh = new THREE.Points(driftGeo, driftMat);
  driftMesh.frustumCulled = false;
  driftMesh.visible = false;
  group.add(driftMesh);
  let driftMode: "off" | "autumn" | "spring" = "off";
  let driftFall = 0;
  let driftLastTime = 0;
  // Broadleaf trees within DRIFT_BOX of the camera — recomputed only when the
  // camera moves a few metres (cheap linear scan, same throttle idea as lamps).
  let nearbyTrees: { x: number; z: number; top: number }[] = [];
  const driftScanPos = new THREE.Vector3(NaN, NaN, NaN);
  // Drop a parked leaf from a random nearby canopy; if none, retry shortly.
  const respawnLeaf = (i: number): void => {
    if (nearbyTrees.length === 0) {
      driftTimer[i] = 1.0;
      return;
    }
    const tree = nearbyTrees[(rng() * nearbyTrees.length) | 0];
    const ang = rng() * Math.PI * 2;
    const rad = rng() * 2.2; // within the crown spread
    driftPos[i * 3] = tree.x + Math.cos(ang) * rad;
    driftPos[i * 3 + 1] = tree.top + (rng() - 0.5) * 1.6;
    driftPos[i * 3 + 2] = tree.z + Math.sin(ang) * rad;
    driftTimer[i] = 0; // 0 = currently falling
  };

  return {
    group,
    treeColliders,
    update(time: number, camPos: THREE.Vector3) {
      uniforms.uTime.value = time;
      uniforms.uCamPos.value.copy(camPos);

      if (driftMode !== "off") {
        const dt = Math.min(0.1, time - driftLastTime);
        // Refresh the nearby-canopy list when the camera has wandered a few m.
        if (driftScanPos.distanceToSquared(camPos) > 9) {
          driftScanPos.copy(camPos);
          nearbyTrees = broadleaf.filter((t) => (t.x - camPos.x) ** 2 + (t.z - camPos.z) ** 2 < DRIFT_BOX * DRIFT_BOX);
        }
        const wd = uniforms.uWindDir.value;
        const ws = uniforms.uWindStrength.value;
        for (let i = 0; i < DRIFT_COUNT; i++) {
          if (driftTimer[i] > 0) {
            // Resting on the ground — count down, then shed a fresh leaf.
            driftTimer[i] -= dt;
            if (driftTimer[i] <= 0) respawnLeaf(i);
            continue;
          }
          // Falling: gravity + a little flutter + the shared wind, in world space.
          const x = driftPos[i * 3] + (Math.sin(time * 0.7 + driftPhase[i]) * 0.5 + wd.x * ws * 1.6) * dt;
          const z = driftPos[i * 3 + 2] + (Math.cos(time * 0.6 + driftPhase[i] * 1.3) * 0.5 + wd.y * ws * 1.6) * dt;
          const y = driftPos[i * 3 + 1] - (driftFall + Math.sin(driftPhase[i]) * 0.15) * dt;
          driftPos[i * 3] = x;
          driftPos[i * 3 + 2] = z;
          driftPos[i * 3 + 1] = y;
          // Landed: park it below ground and wait a random spell before reshedding.
          if (y < heightAt(x, z)) {
            driftPos[i * 3 + 1] = PARKED_Y;
            driftTimer[i] = 1.5 + rng() * 4.5;
          }
        }
        driftMesh.position.set(0, 0, 0); // positions are world-space now
        driftGeo.getAttribute("position").needsUpdate = true;
      }
      driftLastTime = time;
    },
    setSun(dirView: THREE.Vector3, color: THREE.Color, strength: number) {
      uniforms.uSunDirView.value.copy(dirView);
      uniforms.uSunColor.value.copy(color);
      // 0.22 (was 0.7): the WebGPU node pipeline + node bloom made the old value
      // wash the whole sunward canopy to sun-colour. This keeps it a subtle rim and
      // below the bloom threshold (no longer blooms the leaves to tan).
      uniforms.uBacklit.value = strength * 0.22;
    },
    setWind(dir: THREE.Vector2, strength: number) {
      uniforms.uWindDir.value.copy(dir);
      uniforms.uWindStrength.value = strength;
    },
    setSeason(s: SeasonAppearance) {
      uniforms.uSnow.value = s.snow;
      const isAutumn = s.name === "autumn";
      // Autumn colour is driven per-tree in the shader (uAutumn), so keep the
      // leaf base near-neutral then; other seasons use the flat season colour.
      uniforms.uAutumn.value = isAutumn ? 1 : 0;
      if (isAutumn) leafMat.color.setRGB(0.9, 0.9, 0.86);
      else leafMat.color.copy(s.deciduousColor); // conifers stay evergreen
      // Deciduous/birch shed entirely in winter: hide the leaf crowns so the
      // bare trunk + branches stand leafless over the snow. Conifer needle
      // foliage is untouched here, so evergreens keep their needles.
      const bare = s.name === "winter";
      for (const m of leafCanopyMeshes) m.visible = !bare;
      grassMat.color.copy(s.grassColor);
      if (grassMesh) grassMesh.visible = !s.grassHidden;
      // Ruderal weeds: green spring/summer, brown autumn, gone under winter snow.
      if (weedMesh) {
        weedMesh.visible = s.name !== "winter";
        weedMat.color.setHex(s.name === "autumn" ? 0x8a6f33 : 0x5d7a36);
      }
      // Scrub bushes: green → brown autumn → dull olive winter (snow on top).
      if (shrubMesh) {
        shrubMat.color.setHex(s.name === "autumn" ? 0x9c6a2a : s.name === "winter" ? 0x6f7a55 : 0x5c7a38);
      }
      // Vine foliage: green → russet autumn → bare canes in winter (posts stay).
      if (vineMesh) {
        vineMesh.visible = s.name !== "winter";
        vineMat.color.setHex(s.name === "autumn" ? 0xb06a25 : 0x4f6f2c);
      }
      // Wildflowers only bloom in spring and summer.
      if (flowerMesh) flowerMesh.visible = s.name === "spring" || s.name === "summer";
      // Tree blossom only in spring.
      if (blossomMesh) blossomMesh.visible = s.name === "spring";
      // Fruit ripens through summer and autumn; none in spring (blossom) or
      // winter (bare). Bare-winter hiding of the crown leaves the fruit hidden too.
      if (fruitMesh) fruitMesh.visible = s.name === "summer" || s.name === "autumn";
      // Drifting particles: autumn leaves (warm, larger, faster) / spring
      // petals (pink, smaller, slower); nothing in summer or winter.
      if (s.name === "autumn") {
        driftMode = "autumn";
        driftFall = 1.1;
        driftMat.color.setHex(0xb0791f);
        driftMat.size = 0.55;
        driftMesh.visible = true;
      } else if (s.name === "spring") {
        driftMode = "spring";
        driftFall = 0.55;
        driftMat.color.setHex(0xf2c4d4);
        driftMat.size = 0.38;
        driftMesh.visible = true;
      } else {
        driftMode = "off";
        driftMesh.visible = false;
      }
      // Fallen leaves only litter the ground in autumn.
      if (litterMesh) litterMesh.visible = s.name === "autumn";
    },
  };
}
