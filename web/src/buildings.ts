/**
 * Buildings: realistic-ish procedural construction from OSM footprints.
 *
 * - Walls extruded from the real footprint, textured (plaster/planks/brick)
 *   and tinted per building via vertex colors.
 * - Roof from OSM roof:shape when tagged, else heuristics: rectangular
 *   footprints get gabled/hipped roofs with overhangs (the Polish village
 *   default), irregular ones get pyramid or flat roofs.
 * - Windows and doors are GPU instances placed on facade edges; window
 *   glass splits into "lit" and "unlit" sets so houses glow at night.
 * - Everything merges into ONE mesh per material (≤6 draw calls total)
 *   plus 4 instanced meshes, and a triangle soup for the Rapier collider.
 */

import * as THREE from "three";
import type { BuildingData, Vec2, WorldData } from "./types";
import { ensureWinding, makeRng, orientedBoundingBox, polygonArea, polygonCentroid } from "./geometry";
import { brickTexture, metalRoofTexture, plankTexture, plasterTexture, roofTileTexture } from "./textures";

const METERS_PER_LEVEL = 2.8;
const ROOF_OVERHANG = 0.35;

// Facade tint palettes (multiply near-white textures). Polish village mix:
// whites, creams, pale yellows, the occasional pastel blue or green.
const HOUSE_PALETTE = [0xf2ead8, 0xeadbb8, 0xf5f0e6, 0xd8c8a8, 0xc8d4dc, 0xd9e0c8, 0xe6d2b8, 0xf0e0c0];
const ROOF_PALETTE = [0xb5503c, 0xa84632, 0x96503e, 0x8a4a40, 0x6e5648, 0x595048];

/** Append-only triangle soup builder shared by walls/roofs/collider. */
class GeoBuilder {
  positions: number[] = [];
  normals: number[] = [];
  uvs: number[] = [];
  colors: number[] = [];
  indices: number[] = [];

  private vert(x: number, y: number, z: number, n: THREE.Vector3, u: number, v: number, c: THREE.Color): number {
    this.positions.push(x, y, z);
    this.normals.push(n.x, n.y, n.z);
    this.uvs.push(u, v);
    this.colors.push(c.r, c.g, c.b);
    return this.positions.length / 3 - 1;
  }

  /** Triangle from three [x,y,z,u,v] points with a shared normal. */
  tri(a: number[], b: number[], c: number[], n: THREE.Vector3, color: THREE.Color): void {
    const ia = this.vert(a[0], a[1], a[2], n, a[3], a[4], color);
    const ib = this.vert(b[0], b[1], b[2], n, b[3], b[4], color);
    const ic = this.vert(c[0], c[1], c[2], n, c[3], c[4], color);
    this.indices.push(ia, ib, ic);
  }

  /** Quad a-b-c-d (two triangles a,b,c + a,c,d). */
  quad(a: number[], b: number[], c: number[], d: number[], n: THREE.Vector3, color: THREE.Color): void {
    const ia = this.vert(a[0], a[1], a[2], n, a[3], a[4], color);
    const ib = this.vert(b[0], b[1], b[2], n, b[3], b[4], color);
    const ic = this.vert(c[0], c[1], c[2], n, c[3], c[4], color);
    const id = this.vert(d[0], d[1], d[2], n, d[3], d[4], color);
    this.indices.push(ia, ib, ic, ia, ic, id);
  }

  toGeometry(): THREE.BufferGeometry | null {
    if (this.indices.length === 0) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(this.positions, 3));
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(this.normals, 3));
    geo.setAttribute("uv", new THREE.Float32BufferAttribute(this.uvs, 2));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(this.colors, 3));
    geo.setIndex(this.indices);
    return geo;
  }
}

interface WindowSlot {
  x: number;
  y: number;
  z: number;
  /** Outward facade normal (XZ). */
  nx: number;
  nz: number;
  lit: boolean;
}

interface DoorSlot {
  x: number;
  y: number;
  z: number;
  nx: number;
  nz: number;
  /** Door width scale (barn gates are wider). */
  scaleX: number;
  scaleY: number;
  color: THREE.Color;
}

export interface BuildingsResult {
  group: THREE.Group;
  colliderVertices: Float32Array;
  colliderIndices: Uint32Array;
  /** Ramp emissiveIntensity on this material for the night window glow. */
  litGlass: THREE.MeshStandardMaterial;
}

type RoofKind = "gabled" | "hipped" | "pyramidal" | "flat";

function pickRoof(b: BuildingData, fill: number, area: number): RoofKind {
  // OSM tag wins when present and buildable.
  switch (b.roofShape) {
    case "gabled":
      return fill > 0.72 ? "gabled" : "pyramidal";
    case "hipped":
    case "half-hipped":
      return fill > 0.72 ? "hipped" : "pyramidal";
    case "pyramidal":
      return "pyramidal";
    case "flat":
      return "flat";
  }
  // Heuristics by building kind — village Poland: pitched almost everywhere.
  if (b.kind === "garage") return "flat";
  if (b.kind === "industrial") return area > 300 ? "flat" : "gabled";
  if (b.kind === "block") return "flat";
  if (fill > 0.8) return "gabled"; // caller sprinkles hips deterministically
  return area < 220 ? "pyramidal" : "flat";
}

function wallHeightFor(b: BuildingData, rng: () => number): number {
  if (b.height !== null) {
    // OSM height is total (incl. roof); reserve ~30% for pitched roofs later.
    return Math.max(2.4, b.height * 0.72);
  }
  if (b.levels !== null) return b.levels * METERS_PER_LEVEL;
  switch (b.kind) {
    case "church":
      return 7 + rng() * 2;
    case "industrial":
      return 5 + rng() * 1.5;
    case "block":
      return (3 + Math.floor(rng() * 2)) * METERS_PER_LEVEL;
    case "barn":
      return 3.8 + rng() * 0.8;
    case "garage":
      return 2.5 + rng() * 0.3;
    case "commercial":
      return 2 * METERS_PER_LEVEL;
    default:
      // 70% single-storey houses, 30% two-storey — rural Poland mix.
      return (rng() < 0.7 ? 1 : 2) * METERS_PER_LEVEL + 0.4;
  }
}

export function buildBuildings(world: WorldData, heightAt: (x: number, z: number) => number): BuildingsResult {
  const rng = makeRng(1337);

  const plasterWalls = new GeoBuilder();
  const plankWalls = new GeoBuilder();
  const brickWalls = new GeoBuilder();
  const tileRoofs = new GeoBuilder();
  const flatRoofs = new GeoBuilder();

  const windows: WindowSlot[] = [];
  const doors: DoorSlot[] = [];

  const white = new THREE.Color(1, 1, 1);
  const tint = new THREE.Color();
  const roofTint = new THREE.Color();
  const doorColors = [0x5a3a26, 0x3a4a55, 0x4a5a40, 0x6a4a30, 0x303438];

  for (const b of world.buildings) {
    const fp = ensureWinding(b.footprint);
    const area = polygonArea(fp);
    if (area < 4 || fp.length < 3) continue;

    const obb = orientedBoundingBox(fp);
    const [cx, cz] = polygonCentroid(fp);

    // Base: lowest terrain under the footprint, walls embedded 0.5 m so
    // sloped ground never opens a gap under a wall.
    let base = Infinity;
    for (const [x, z] of fp) base = Math.min(base, heightAt(x, z));
    base = Math.min(base, heightAt(cx, cz)) - 0.5;

    const wallH = wallHeightFor(b, rng);
    let roof = pickRoof(b, obb.fill, area);
    if (roof === "gabled" && b.roofShape === null && b.kind === "house" && rng() < 0.25) {
      roof = "hipped"; // sprinkle hips among the default gables
    }

    // Facade tint + material group.
    let walls = plasterWalls;
    if (b.kind === "barn") {
      walls = plankWalls;
      tint.setHex(0xffffff);
    } else if (b.kind === "industrial") {
      walls = brickWalls;
      tint.setHex(0xffffff);
    } else if (b.kind === "church") {
      tint.setHex(0xf5efdf);
    } else {
      tint.setHex(HOUSE_PALETTE[Math.floor(rng() * HOUSE_PALETTE.length)]);
    }
    roofTint.setHex(ROOF_PALETTE[Math.floor(rng() * ROOF_PALETTE.length)]);

    const yTop = base + 0.5 + wallH; // wall top (0.5 = embedded foundation)
    const ridgeBase = Math.min(obb.shortLen * (b.kind === "church" ? 0.7 : 0.38), 4.5);
    const ridgeH = roof === "flat" ? 0 : Math.max(1.0, ridgeBase);

    // --- Walls ------------------------------------------------------------
    const n = new THREE.Vector3();
    let uCursor = 0;
    for (let i = 0; i < fp.length; i++) {
      const [x1, z1] = fp[i];
      const [x2, z2] = fp[(i + 1) % fp.length];
      const dx = x2 - x1;
      const dz = z2 - z1;
      const len = Math.hypot(dx, dz);
      if (len < 0.05) continue;
      // Outward normal of a positive-shoelace (x,z) ring edge.
      const nx = dz / len;
      const nz = -dx / len;
      n.set(nx, 0, nz);

      // Vertex order matters: (bottom1, top1, top2, bottom2) winds the two
      // triangles CCW as seen from outside, matching the outward normal —
      // the reverse order gets back-face culled and walls turn see-through.
      walls.quad(
        [x1, base, z1, uCursor, 0],
        [x1, yTop, z1, uCursor, wallH + 0.5],
        [x2, yTop, z2, uCursor + len, wallH + 0.5],
        [x2, base, z2, uCursor + len, 0],
        n,
        tint,
      );

      // Window slots on this facade, one row per storey.
      if (b.kind !== "garage" && len >= 2.6) {
        const floors = b.kind === "barn" || b.kind === "industrial" ? 1 : Math.max(1, Math.floor(wallH / METERS_PER_LEVEL));
        const slots = Math.min(6, Math.max(1, Math.floor(len / 3.4)));
        for (let f = 0; f < floors; f++) {
          // Barns get one small high window; houses get sill at 1.0 m.
          const sillY = b.kind === "barn" || b.kind === "industrial" ? base + 0.5 + wallH - 1.8 : base + 0.5 + f * METERS_PER_LEVEL + 1.0;
          if (sillY + 1.3 > yTop - 0.1) continue; // row would poke past the wall top
          for (let s = 0; s < slots; s++) {
            const t = (s + 1) / (slots + 1);
            windows.push({
              x: x1 + dx * t + nx * 0.02,
              y: sillY + 0.65, // instance center: sill + half window height
              z: z1 + dz * t + nz * 0.02,
              nx,
              nz,
              lit: rng() < 0.55,
            });
          }
        }
      }
      uCursor += len;
    }

    // --- Door on the longest edge ------------------------------------------
    let longest = 0;
    let dei = 0;
    for (let i = 0; i < fp.length; i++) {
      const [x1, z1] = fp[i];
      const [x2, z2] = fp[(i + 1) % fp.length];
      const len = Math.hypot(x2 - x1, z2 - z1);
      if (len > longest) {
        longest = len;
        dei = i;
      }
    }
    if (longest > 2.5) {
      const [x1, z1] = fp[dei];
      const [x2, z2] = fp[(dei + 1) % fp.length];
      const dx = x2 - x1;
      const dz = z2 - z1;
      const len = Math.hypot(dx, dz);
      const nx = dz / len;
      const nz = -dx / len;
      // Door 30% along the edge so it doesn't fight the center window.
      const t = 0.3;
      const doorH = b.kind === "barn" ? 3.0 : b.kind === "garage" ? 2.2 : 2.1;
      const px = x1 + dx * t;
      const pz = z1 + dz * t;
      const ground = heightAt(px, pz);
      doors.push({
        x: px + nx * 0.04,
        y: ground + doorH / 2,
        z: pz + nz * 0.04,
        nx,
        nz,
        scaleX: b.kind === "barn" ? 2.4 : b.kind === "garage" ? 2.3 : 1.0,
        scaleY: doorH / 2.1,
        color: new THREE.Color(doorColors[Math.floor(rng() * doorColors.length)]),
      });
    }

    // --- Roof ---------------------------------------------------------------
    const L = obb.longAxis;
    const S = obb.shortAxis;
    let ocx = 0;
    let ocz = 0;
    for (const [x, z] of obb.corners) {
      ocx += x / 4;
      ocz += z / 4;
    }
    const hl = obb.longLen / 2 + ROOF_OVERHANG;
    const hs = obb.shortLen / 2 + ROOF_OVERHANG;
    const eaveY = yTop - 0.02;
    const ridgeY = yTop + ridgeH;

    const p = (lAmt: number, sAmt: number): Vec2 => [ocx + L[0] * lAmt + S[0] * sAmt, ocz + L[1] * lAmt + S[1] * sAmt];

    if (roof === "gabled" || roof === "hipped") {
      const hl2 = roof === "gabled" ? hl : Math.max(0.4, hl - obb.shortLen * 0.5);
      const A = p(-hl, hs);
      const B = p(hl, hs);
      const A2 = p(hl, -hs);
      const B2 = p(-hl, -hs);
      const Ra = p(-hl2, 0);
      const Rb = p(hl2, 0);

      const slopeLen = Math.hypot(hs, ridgeH);
      const nS = new THREE.Vector3(S[0] * ridgeH, hs, S[1] * ridgeH).normalize();
      // +S slope: eave A->B up to ridge Rb->Ra.
      tileRoofs.quad(
        [A[0], eaveY, A[1], -hl, 0],
        [B[0], eaveY, B[1], hl, 0],
        [Rb[0], ridgeY, Rb[1], hl2, slopeLen],
        [Ra[0], ridgeY, Ra[1], -hl2, slopeLen],
        nS,
        roofTint,
      );
      const nS2 = new THREE.Vector3(-S[0] * ridgeH, hs, -S[1] * ridgeH).normalize();
      tileRoofs.quad(
        [A2[0], eaveY, A2[1], hl, 0],
        [B2[0], eaveY, B2[1], -hl, 0],
        [Ra[0], ridgeY, Ra[1], -hl2, slopeLen],
        [Rb[0], ridgeY, Rb[1], hl2, slopeLen],
        nS2,
        roofTint,
      );

      if (roof === "gabled") {
        // Vertical gable-end triangles in the wall material — built at the
        // true wall plane (no overhang), unlike the roof quads above.
        const wl = obb.longLen / 2;
        const ws = obb.shortLen / 2;
        const Bw = p(wl, ws);
        const A2w = p(wl, -ws);
        const Aw = p(-wl, ws);
        const B2w = p(-wl, -ws);
        const Rbw = p(wl, 0);
        const Raw = p(-wl, 0);
        const nL = new THREE.Vector3(L[0], 0, L[1]);
        walls.tri([Bw[0], eaveY, Bw[1], 0, 0], [A2w[0], eaveY, A2w[1], 2 * ws, 0], [Rbw[0], ridgeY, Rbw[1], ws, ridgeH], nL, tint);
        const nL2 = new THREE.Vector3(-L[0], 0, -L[1]);
        walls.tri([B2w[0], eaveY, B2w[1], 0, 0], [Aw[0], eaveY, Aw[1], 2 * ws, 0], [Raw[0], ridgeY, Raw[1], ws, ridgeH], nL2, tint);
      } else {
        // Hip end triangles in the roof material.
        const hipLen = hl - hl2;
        const nH1 = new THREE.Vector3(L[0] * ridgeH, hipLen, L[1] * ridgeH).normalize();
        tileRoofs.tri([B[0], eaveY, B[1], 0, 0], [A2[0], eaveY, A2[1], 2 * hs, 0], [Rb[0], ridgeY, Rb[1], hs, Math.hypot(hipLen, ridgeH)], nH1, roofTint);
        const nH2 = new THREE.Vector3(-L[0] * ridgeH, hipLen, -L[1] * ridgeH).normalize();
        tileRoofs.tri([B2[0], eaveY, B2[1], 0, 0], [A[0], eaveY, A[1], 2 * hs, 0], [Ra[0], ridgeY, Ra[1], hs, Math.hypot(hipLen, ridgeH)], nH2, roofTint);
      }
    } else if (roof === "pyramidal") {
      const apexY = yTop + Math.max(1.0, Math.min(obb.shortLen * 0.3, 3.0));
      const up = new THREE.Vector3();
      for (let i = 0; i < fp.length; i++) {
        const [x1, z1] = fp[i];
        const [x2, z2] = fp[(i + 1) % fp.length];
        const ex = x2 - x1;
        const ez = z2 - z1;
        const elen = Math.hypot(ex, ez);
        if (elen < 0.05) continue;
        up.set((ez / elen) * (apexY - yTop), 1, (-ex / elen) * (apexY - yTop)).normalize();
        // Winding (p2, p1, apex) faces up-and-out for positive-shoelace rings.
        tileRoofs.tri([x2, eaveY, z2, 0, 0], [x1, eaveY, z1, elen, 0], [cx, apexY, cz, elen / 2, Math.hypot(elen / 2, apexY - yTop)], up, roofTint);
      }
    } else {
      // Flat: triangulated cap. Industrial/garage read as metal, rest as felt.
      const contour = fp.map(([x, z]) => new THREE.Vector2(x, z));
      const tris = THREE.ShapeUtils.triangulateShape(contour, []);
      const builder = flatRoofs;
      const grey = b.kind === "industrial" || b.kind === "garage" ? white : new THREE.Color(0.45, 0.44, 0.43);
      const nUp = new THREE.Vector3(0, 1, 0);
      for (const [i0, i1, i2] of tris) {
        let a = fp[i0];
        let bb = fp[i1];
        let c = fp[i2];
        // Force upward-facing winding regardless of triangulator output.
        const cy = (bb[0] - a[0]) * (c[1] - a[1]) - (bb[1] - a[1]) * (c[0] - a[0]);
        if (cy > 0) [bb, c] = [c, bb];
        builder.tri([a[0], yTop, a[1], a[0], a[1]], [bb[0], yTop, bb[1], bb[0], bb[1]], [c[0], yTop, c[1], c[0], c[1]], nUp, grey);
      }
    }
  }

  // --- Assemble meshes ------------------------------------------------------
  const group = new THREE.Group();
  group.name = "buildings";

  const wallMats: [GeoBuilder, THREE.MeshStandardMaterial][] = [
    [plasterWalls, new THREE.MeshStandardMaterial({ map: plasterTexture(), vertexColors: true, roughness: 0.9 })],
    [plankWalls, new THREE.MeshStandardMaterial({ map: plankTexture(), vertexColors: true, roughness: 0.85 })],
    [brickWalls, new THREE.MeshStandardMaterial({ map: brickTexture(), vertexColors: true, roughness: 0.9 })],
    [tileRoofs, new THREE.MeshStandardMaterial({ map: roofTileTexture(), vertexColors: true, roughness: 0.8 })],
    [flatRoofs, new THREE.MeshStandardMaterial({ map: metalRoofTexture(), vertexColors: true, roughness: 0.6, metalness: 0.3 })],
  ];

  const colliderPos: number[] = [];
  const colliderIdx: number[] = [];
  for (const [builder, mat] of wallMats) {
    const geo = builder.toGeometry();
    if (!geo) continue;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
    // Mirror into the collider soup.
    const offset = colliderPos.length / 3;
    colliderPos.push(...builder.positions);
    for (const idx of builder.indices) colliderIdx.push(idx + offset);
  }

  // --- Window + door instances ----------------------------------------------
  const yAxis = new THREE.Vector3(0, 1, 0);
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const v = new THREE.Vector3();
  const s = new THREE.Vector3(1, 1, 1);

  const frameGeo = new THREE.BoxGeometry(1.15, 1.42, 0.1);
  const frameMat = new THREE.MeshStandardMaterial({ color: 0xf4f2ec, roughness: 0.6 });
  const frames = new THREE.InstancedMesh(frameGeo, frameMat, windows.length);
  frames.castShadow = true;

  const glassGeo = new THREE.PlaneGeometry(0.95, 1.22);
  const unlitMat = new THREE.MeshStandardMaterial({
    color: 0x202c34,
    roughness: 0.05,
    metalness: 0.6,
    envMapIntensity: 1.4,
  });
  const litMat = unlitMat.clone();
  litMat.emissive = new THREE.Color(0xffb866);
  litMat.emissiveIntensity = 0; // sky module ramps this up at night

  const litSlots = windows.filter((w) => w.lit);
  const unlitSlots = windows.filter((w) => !w.lit);
  // Exact counts: an over-allocated InstancedMesh renders identity-matrix
  // ghosts at the world origin.
  const litGlassMesh = new THREE.InstancedMesh(glassGeo, litMat, litSlots.length);
  const unlitGlassMesh = new THREE.InstancedMesh(glassGeo, unlitMat, unlitSlots.length);

  windows.forEach((w, i) => {
    q.setFromAxisAngle(yAxis, Math.atan2(w.nx, w.nz));
    m.compose(v.set(w.x, w.y, w.z), q, s);
    frames.setMatrixAt(i, m);
  });
  const placeGlass = (mesh: THREE.InstancedMesh, slots: WindowSlot[]) => {
    slots.forEach((w, i) => {
      q.setFromAxisAngle(yAxis, Math.atan2(w.nx, w.nz));
      m.compose(v.set(w.x + w.nx * 0.06, w.y, w.z + w.nz * 0.06), q, s);
      mesh.setMatrixAt(i, m);
    });
  };
  placeGlass(litGlassMesh, litSlots);
  placeGlass(unlitGlassMesh, unlitSlots);

  const doorGeo = new THREE.BoxGeometry(1.05, 2.1, 0.12);
  const doorMat = new THREE.MeshStandardMaterial({ roughness: 0.7 });
  const doorMesh = new THREE.InstancedMesh(doorGeo, doorMat, doors.length);
  doors.forEach((d, i) => {
    q.setFromAxisAngle(yAxis, Math.atan2(d.nx, d.nz));
    m.compose(v.set(d.x, d.y, d.z), q, s.set(d.scaleX, d.scaleY, 1));
    doorMesh.setMatrixAt(i, m);
    doorMesh.setColorAt(i, d.color);
  });
  s.set(1, 1, 1);

  if (windows.length > 0) {
    group.add(frames, litGlassMesh, unlitGlassMesh);
  }
  if (doors.length > 0) group.add(doorMesh);

  return {
    group,
    colliderVertices: Float32Array.from(colliderPos),
    colliderIndices: Uint32Array.from(colliderIdx),
    litGlass: litMat,
  };
}
