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
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { MeshStandardNodeMaterial } from "three/webgpu";
import { attribute, Fn, mix, normalWorld, smoothstep, uniform, vec3 } from "three/tsl";
import type { BuildingData, Vec2, WorldData } from "@world-viewer/types";
import { ensureWinding, makeRng, orientedBoundingBox, polygonArea, polygonCentroid } from "@world-viewer/geometry";
import type { SeasonAppearance } from "@world-viewer/core/atmosphere/season";
import { brickTexture, metalRoofTexture, plankTexture, plasterTexture, roofTileTexture, windowGlowTexture } from "@world-viewer/textures";
import { sampleScaled } from "@world-viewer/tsl-helpers";

const METERS_PER_LEVEL = 2.8;
const ROOF_OVERHANG = 0.35;

// Facade tint palettes (multiply near-white textures). Polish village mix:
// whites, creams, pale yellows, the occasional pastel blue or green.
const HOUSE_PALETTE = [0xf2ead8, 0xeadbb8, 0xf5f0e6, 0xd8c8a8, 0xc8d4dc, 0xd9e0c8, 0xe6d2b8, 0xf0e0c0];
// Weighted toward terracotta — the signature of a Polish village roofline;
// the occasional grey-brown (old eternit/sheet) breaks the monotony.
const ROOF_PALETTE = [0xb5503c, 0xa84632, 0xb04838, 0x96503e, 0xa84632, 0x8a4a40, 0x6e5648, 0x595048];
/** Painted-wood soffit/fascia (multiplies the plaster texture). */
const SOFFIT_TINT = new THREE.Color(0xd8cdb4);
/** Concrete plinth band around the building base. */
const PLINTH_TINT = new THREE.Color(0x76726b);
/** Sooty chimney cap. */
const CHIMNEY_CAP_TINT = new THREE.Color(0x4a4644);
/** Galvanized steel for gutters + downpipes (ocynk — the rural default). */
const GALV = new THREE.Color(0x9aa0a8);

/**
 * Rectangular beam (box) from a to b with cross-section half-extents hw1 along
 * e1 and hw2 along e2 (both unit vectors). Six flat-shaded quads. Used for
 * gutters (horizontal along an eave) and downpipes (vertical at a corner);
 * the galvanized material is DoubleSide so quad winding is forgiving.
 */
function addBeam(
  builder: GeoBuilder,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  e1: THREE.Vector3, e2: THREE.Vector3,
  hw1: number, hw2: number,
  color: THREE.Color,
): void {
  const corner = (px: number, py: number, pz: number, s1: number, s2: number): number[] => [
    px + e1.x * s1 * hw1 + e2.x * s2 * hw2,
    py + e1.y * s1 * hw1 + e2.y * s2 * hw2,
    pz + e1.z * s1 * hw1 + e2.z * s2 * hw2,
    0, 0,
  ];
  const aPP = corner(ax, ay, az, 1, 1), aPM = corner(ax, ay, az, 1, -1);
  const aMM = corner(ax, ay, az, -1, -1), aMP = corner(ax, ay, az, -1, 1);
  const bPP = corner(bx, by, bz, 1, 1), bPM = corner(bx, by, bz, 1, -1);
  const bMM = corner(bx, by, bz, -1, -1), bMP = corner(bx, by, bz, -1, 1);
  const n = new THREE.Vector3();
  builder.quad(aPM, aPP, bPP, bPM, n.copy(e1), color);
  builder.quad(aMP, aMM, bMM, bMP, n.copy(e1).negate(), color);
  builder.quad(aPP, aMP, bMP, bPP, n.copy(e2), color);
  builder.quad(aMM, aPM, bPM, bMM, n.copy(e2).negate(), color);
  const d = new THREE.Vector3(bx - ax, by - ay, bz - az).normalize();
  builder.quad(aPP, aPM, aMM, aMP, n.copy(d).negate(), color);
  builder.quad(bPP, bMP, bMM, bPM, n.copy(d), color);
}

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

  /**
   * Extruded prism: vertical walls around a ring + optional top cap.
   * Reuses the proven wall winding (positive-shoelace ring, outward
   * normal (dz,-dx), vertex order bottom1-top1-top2-bottom2).
   * Used for chimneys, ridge caps, towers.
   */
  prism(ring: Vec2[], y0: number, y1: number, color: THREE.Color, cap = true): void {
    const r = ensureWinding(ring);
    const n = new THREE.Vector3();
    let u = 0;
    for (let i = 0; i < r.length; i++) {
      const [x1, z1] = r[i];
      const [x2, z2] = r[(i + 1) % r.length];
      const len = Math.hypot(x2 - x1, z2 - z1);
      if (len < 1e-4) continue;
      n.set((z2 - z1) / len, 0, -(x2 - x1) / len);
      this.quad(
        [x1, y0, z1, u, 0],
        [x1, y1, z1, u, y1 - y0],
        [x2, y1, z2, u + len, y1 - y0],
        [x2, y0, z2, u + len, 0],
        n,
        color,
      );
      u += len;
    }
    if (cap) {
      const contour = r.map(([x, z]) => new THREE.Vector2(x, z));
      const tris = THREE.ShapeUtils.triangulateShape(contour, []);
      const nUp = new THREE.Vector3(0, 1, 0);
      for (const [i0, i1, i2] of tris) {
        let a = r[i0];
        let b = r[i1];
        let c = r[i2];
        const cy = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        if (cy > 0) [b, c] = [c, b];
        this.tri([a[0], y1, a[1], a[0], a[1]], [b[0], y1, b[1], b[0], b[1]], [c[0], y1, c[1], c[0], c[1]], nUp, color);
      }
    }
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

interface PlaqueSlot {
  x: number;
  y: number;
  z: number;
  /** Outward facade normal (XZ). */
  nx: number;
  nz: number;
  /** House number string (e.g. "12", "12A"). */
  nbr: string;
}

/**
 * Pack every distinct house number into one canvas atlas (a grid of blue
 * enamel plaques) and return the texture + each number's cell. All plaques
 * then share one material → a single draw call for the whole town. Numbers
 * beyond the 16×16 cell ceiling get no cell (their plaque is skipped).
 */
function buildPlaqueAtlas(numbers: string[]): { texture: THREE.Texture; cell: Map<string, [number, number]>; grid: number } {
  const unique = [...new Set(numbers)];
  const grid = Math.min(16, Math.max(1, Math.ceil(Math.sqrt(unique.length))));
  const cellPx = 128;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = grid * cellPx;
  const ctx = canvas.getContext("2d")!;
  const cell = new Map<string, [number, number]>();
  unique.forEach((nbr, i) => {
    if (i >= grid * grid) return; // overflow ceiling — skip extras
    const col = i % grid;
    const row = Math.floor(i / grid);
    const x0 = col * cellPx;
    const y0 = row * cellPx;
    const m = 12; // margin inside the cell
    // Cobalt enamel plaque with a thin white border.
    ctx.fillStyle = "#16387f";
    ctx.fillRect(x0 + m, y0 + m, cellPx - 2 * m, cellPx - 2 * m);
    ctx.strokeStyle = "#f0f4ff";
    ctx.lineWidth = 4;
    ctx.strokeRect(x0 + m + 3, y0 + m + 3, cellPx - 2 * m - 6, cellPx - 2 * m - 6);
    // White number, shrunk to fit long strings like "12A".
    ctx.fillStyle = "#f6f9ff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    let font = 62;
    do {
      ctx.font = `bold ${font}px sans-serif`;
      font -= 4;
    } while (ctx.measureText(nbr).width > cellPx - 2 * m - 18 && font > 16);
    ctx.fillText(nbr, x0 + cellPx / 2, y0 + cellPx / 2 + 2);
    cell.set(nbr, [col, row]);
  });
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return { texture: tex, cell, grid };
}

interface WindowSlot {
  x: number;
  y: number;
  z: number;
  /** Outward facade normal (XZ). */
  nx: number;
  nz: number;
  lit: boolean;
  /** Vertical scale: churches get tall windows, barns squat ones. */
  sy: number;
  /** Houses get a protruding windowsill; farm buildings don't. */
  sill: boolean;
  /** Storey index (0 = ground floor) — only ground windows pool light below. */
  floor: number;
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
  /** Ground light-pool quads + their material — opacity ramped at night. */
  windowGlow: { mat: THREE.MeshBasicMaterial; mesh: THREE.InstancedMesh };
  /** Repaint for the season — currently drives snow on the roofs. */
  setSeason(s: SeasonAppearance): void;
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
  // Gables need a near-perfect rectangle or the OBB roof corners float
  // past the walls. Irregular footprints become hips: no vertical gable
  // wall to float, and the overhang hides modest OBB mismatch — village
  // houses are never flat-roofed, so keep the hip range generous.
  if (fill > 0.88) return "gabled"; // caller sprinkles hips deterministically
  if (fill > 0.55) return "hipped";
  return area < 300 ? "pyramidal" : "flat";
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
  const trim = new GeoBuilder(); // galvanized gutters + downpipes

  const windows: WindowSlot[] = [];
  const doors: DoorSlot[] = [];
  const plaques: PlaqueSlot[] = [];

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

    // Living floor at the HIGHEST terrain under the footprint, so no wall (and
    // none of its windows/doors) is ever buried on a slope. A concrete foundation
    // fills the gap down to the lowest ground — exposed as a plinth on the
    // downhill sides, mostly buried on flat ground.
    let minT = Infinity;
    let maxT = -Infinity;
    for (const [x, z] of fp) {
      const h = heightAt(x, z);
      if (h < minT) minT = h;
      if (h > maxT) maxT = h;
    }
    const chH = heightAt(cx, cz);
    minT = Math.min(minT, chH);
    maxT = Math.max(maxT, chH);
    const floorY = maxT; // ground-floor / living level
    const foundBottom = minT - 0.5; // foundation embedded 0.5 m below the lowest ground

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

    const yTop = floorY + wallH; // wall top (walls start at the living floor)
    const ridgeBase = Math.min(obb.shortLen * (b.kind === "church" ? 0.7 : 0.38), 4.5);
    const ridgeH = roof === "flat" ? 0 : Math.max(1.0, ridgeBase);

    // Door edge chosen BEFORE windows so the ground-floor row avoids it.
    let longest = 0;
    let doorEdge = -1;
    for (let i = 0; i < fp.length; i++) {
      const [x1, z1] = fp[i];
      const [x2, z2] = fp[(i + 1) % fp.length];
      const len = Math.hypot(x2 - x1, z2 - z1);
      if (len > longest) {
        longest = len;
        doorEdge = i;
      }
    }
    const doorT = 0.3; // fraction along the door edge

    // --- Walls ------------------------------------------------------------
    const n = new THREE.Vector3();
    const winSy = b.kind === "church" ? 1.5 : b.kind === "barn" || b.kind === "industrial" ? 0.75 : 1;
    const winSill = !(b.kind === "barn" || b.kind === "industrial" || b.kind === "garage");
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

      // Concrete foundation + plinth: from the embedded foundation bottom up to
      // just above the living floor, slightly proud of the wall. On a slope the
      // lower part is exposed as the house's foundation; on flat ground it reads
      // as the usual plinth band. Dark concrete tint regardless of wall material.
      const plinthTop = floorY + 0.6;
      walls.quad(
        [x1 + nx * 0.05, foundBottom, z1 + nz * 0.05, uCursor, 0],
        [x1 + nx * 0.05, plinthTop, z1 + nz * 0.05, uCursor, plinthTop - foundBottom],
        [x2 + nx * 0.05, plinthTop, z2 + nz * 0.05, uCursor + len, plinthTop - foundBottom],
        [x2 + nx * 0.05, foundBottom, z2 + nz * 0.05, uCursor + len, 0],
        n,
        PLINTH_TINT,
      );

      // Vertex order matters: (bottom1, top1, top2, bottom2) winds the two
      // triangles CCW as seen from outside, matching the outward normal —
      // the reverse order gets back-face culled and walls turn see-through.
      walls.quad(
        [x1, floorY, z1, uCursor, 0],
        [x1, yTop, z1, uCursor, wallH],
        [x2, yTop, z2, uCursor + len, wallH],
        [x2, floorY, z2, uCursor + len, 0],
        n,
        tint,
      );

      // Window slots on this facade, one row per storey.
      if (b.kind !== "garage" && len >= 2.6) {
        const floors = b.kind === "barn" || b.kind === "industrial" ? 1 : Math.max(1, Math.floor(wallH / METERS_PER_LEVEL));
        const slots = Math.min(6, Math.max(1, Math.floor(len / 3.4)));
        for (let f = 0; f < floors; f++) {
          // Barns get one small high window; houses get sill at 1.0 m. Referenced
          // to the living floor (= highest ground), so the row is above grade.
          const sillY = b.kind === "barn" || b.kind === "industrial" ? floorY + wallH - 1.8 : floorY + f * METERS_PER_LEVEL + 1.0;
          if (sillY + 1.3 * winSy > yTop - 0.1) continue; // row would poke past the wall top
          for (let s = 0; s < slots; s++) {
            const t = (s + 1) / (slots + 1);
            // Ground-floor windows step aside for the door.
            if (f === 0 && i === doorEdge && Math.abs(t - doorT) * len < 1.5) continue;
            const wx = x1 + dx * t + nx * 0.02;
            const wz = z1 + dz * t + nz * 0.02;
            // Safety cull: skip a window whose sill is still below the local ground
            // (an extreme bump poking above the living floor mid-facade).
            if (sillY < heightAt(wx, wz)) continue;
            windows.push({
              x: wx,
              y: sillY + 0.65 * winSy, // instance center: sill + half window height
              z: wz,
              nx,
              nz,
              lit: rng() < 0.55,
              sy: winSy,
              sill: winSill,
              floor: f,
            });
          }
        }
      }
      uCursor += len;
    }

    // --- Door on the longest edge ------------------------------------------
    if (longest > 2.5 && doorEdge >= 0) {
      const [x1, z1] = fp[doorEdge];
      const [x2, z2] = fp[(doorEdge + 1) % fp.length];
      const dx = x2 - x1;
      const dz = z2 - z1;
      const len = Math.hypot(dx, dz);
      const nx = dz / len;
      const nz = -dx / len;
      const doorH = b.kind === "barn" ? 3.0 : b.kind === "garage" ? 2.2 : 2.1;
      const px = x1 + dx * doorT;
      const pz = z1 + dz * doorT;
      doors.push({
        x: px + nx * 0.04,
        y: floorY + 0.12 + doorH / 2, // at the living floor (foundation/steps below on a slope)
        z: pz + nz * 0.04,
        nx,
        nz,
        scaleX: b.kind === "barn" ? 2.4 : b.kind === "garage" ? 2.3 : 1.0,
        scaleY: doorH / 2.1,
        color: new THREE.Color(doorColors[Math.floor(rng() * doorColors.length)]),
      });

      // House-number plaque beside the door (only when OSM gives us a number).
      if (b.housenumber) {
        const tx = dx / len;
        const tz = dz / len;
        plaques.push({
          x: px + tx * 0.6 + nx * 0.04,
          y: floorY + 1.55,
          z: pz + tz * 0.6 + nz * 0.04,
          nx,
          nz,
          nbr: b.housenumber,
        });
      }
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
    let roofPeakY = yTop; // set by pitched branches; drives the chimney
    let chimneySpan = 0; // how far along L a chimney may sit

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
        const dY = ridgeY - eaveY;
        // orientedBoundingBox returns (long, short) with DIFFERENT handedness
        // between its du>=dv and du<dv branches, so any FIXED winding is
        // back-facing for ~half the houses (a see-through gable). Derive the
        // winding from the geometry instead: order the two eave corners so the
        // triangle's geometric normal points along the outward dir.
        const gableEnd = (lSign: number, outX: number, outZ: number): void => {
          const c1 = p(wl * lSign, ws);
          const c2 = p(wl * lSign, -ws);
          const rg = p(wl * lSign, 0);
          // Sign of (c1→c2 ⨯ c1→ridge)·outward (horizontal part); flip if inward.
          const facing = dY * ((c2[0] - c1[0]) * outZ - (c2[1] - c1[1]) * outX);
          const a = facing >= 0 ? c1 : c2;
          const b = facing >= 0 ? c2 : c1;
          const nrm = new THREE.Vector3(outX, 0, outZ);
          walls.tri([a[0], eaveY, a[1], 0, 0], [b[0], eaveY, b[1], 2 * ws, 0], [rg[0], ridgeY, rg[1], ws, ridgeH], nrm, tint);
        };
        gableEnd(1, L[0], L[1]);
        gableEnd(-1, -L[0], -L[1]);
      } else {
        // Hip end triangles in the roof material.
        const hipLen = hl - hl2;
        const nH1 = new THREE.Vector3(L[0] * ridgeH, hipLen, L[1] * ridgeH).normalize();
        tileRoofs.tri([B[0], eaveY, B[1], 0, 0], [A2[0], eaveY, A2[1], 2 * hs, 0], [Rb[0], ridgeY, Rb[1], hs, Math.hypot(hipLen, ridgeH)], nH1, roofTint);
        const nH2 = new THREE.Vector3(-L[0] * ridgeH, hipLen, -L[1] * ridgeH).normalize();
        tileRoofs.tri([B2[0], eaveY, B2[1], 0, 0], [A[0], eaveY, A[1], 2 * hs, 0], [Ra[0], ridgeY, Ra[1], hs, Math.hypot(hipLen, ridgeH)], nH2, roofTint);
      }

      // --- Roof slab: soffits, fascia, verge boards ------------------------
      // Single-sided slopes read as paper from below the 0.35 m overhang.
      // A vertical thickness ts turns them into slabs: underside (soffit)
      // quads with reversed winding, plus board strips closing the edges.
      // All in the wall builder (plaster texture + cream tint = painted wood).
      const ts = 0.09;
      const yEu = eaveY - ts;
      const yRu = ridgeY - ts;
      // Soffits = reversed slope quads, lowered, negated normals.
      walls.quad([Ra[0], yRu, Ra[1], -hl2, 0], [Rb[0], yRu, Rb[1], hl2, 0], [B[0], yEu, B[1], hl, slopeLen], [A[0], yEu, A[1], -hl, slopeLen], nS.clone().negate(), SOFFIT_TINT);
      walls.quad([Rb[0], yRu, Rb[1], hl2, 0], [Ra[0], yRu, Ra[1], -hl2, 0], [B2[0], yEu, B2[1], -hl, slopeLen], [A2[0], yEu, A2[1], hl, slopeLen], nS2.clone().negate(), SOFFIT_TINT);
      // Long-side eave fascia (edge order from the positive eave ring).
      const nFs = new THREE.Vector3(S[0], 0, S[1]);
      walls.quad([B[0], yEu, B[1], 0, 0], [B[0], eaveY, B[1], 0, ts], [A[0], eaveY, A[1], 2 * hl, ts], [A[0], yEu, A[1], 2 * hl, 0], nFs, SOFFIT_TINT);
      const nFs2 = new THREE.Vector3(-S[0], 0, -S[1]);
      walls.quad([B2[0], yEu, B2[1], 0, 0], [B2[0], eaveY, B2[1], 0, ts], [A2[0], eaveY, A2[1], 2 * hl, ts], [A2[0], yEu, A2[1], 2 * hl, 0], nFs2, SOFFIT_TINT);

      const nFl = new THREE.Vector3(L[0], 0, L[1]);
      const nFl2 = new THREE.Vector3(-L[0], 0, -L[1]);
      if (roof === "gabled") {
        // Verge boards along the sloped gable edges (+L end: A2->Rb->B).
        walls.quad([A2[0], yEu, A2[1], 0, 0], [A2[0], eaveY, A2[1], 0, ts], [Rb[0], ridgeY, Rb[1], hs, ts], [Rb[0], yRu, Rb[1], hs, 0], nFl, SOFFIT_TINT);
        walls.quad([Rb[0], yRu, Rb[1], 0, 0], [Rb[0], ridgeY, Rb[1], 0, ts], [B[0], eaveY, B[1], hs, ts], [B[0], yEu, B[1], hs, 0], nFl, SOFFIT_TINT);
        walls.quad([A[0], yEu, A[1], 0, 0], [A[0], eaveY, A[1], 0, ts], [Ra[0], ridgeY, Ra[1], hs, ts], [Ra[0], yRu, Ra[1], hs, 0], nFl2, SOFFIT_TINT);
        walls.quad([Ra[0], yRu, Ra[1], 0, 0], [Ra[0], ridgeY, Ra[1], 0, ts], [B2[0], eaveY, B2[1], hs, ts], [B2[0], yEu, B2[1], hs, 0], nFl2, SOFFIT_TINT);
      } else {
        // Hip: eave fascia + soffit triangles on the short ends too.
        walls.quad([A2[0], yEu, A2[1], 0, 0], [A2[0], eaveY, A2[1], 0, ts], [B[0], eaveY, B[1], 2 * hs, ts], [B[0], yEu, B[1], 2 * hs, 0], nFl, SOFFIT_TINT);
        walls.quad([A[0], yEu, A[1], 0, 0], [A[0], eaveY, A[1], 0, ts], [B2[0], eaveY, B2[1], 2 * hs, ts], [B2[0], yEu, B2[1], 2 * hs, 0], nFl2, SOFFIT_TINT);
        walls.tri([B[0], yEu, B[1], 0, 0], [Rb[0], yRu, Rb[1], hs, 1], [A2[0], yEu, A2[1], 2 * hs, 0], nFl.clone().negate(), SOFFIT_TINT);
        walls.tri([B2[0], yEu, B2[1], 0, 0], [Ra[0], yRu, Ra[1], hs, 1], [A[0], yEu, A[1], 2 * hs, 0], nFl2.clone().negate(), SOFFIT_TINT);
      }

      // Ridge cap: a darker tile strip along the ridge line.
      const rcw = 0.14;
      tileRoofs.prism(
        [
          [Ra[0] - S[0] * rcw, Ra[1] - S[1] * rcw],
          [Rb[0] - S[0] * rcw, Rb[1] - S[1] * rcw],
          [Rb[0] + S[0] * rcw, Rb[1] + S[1] * rcw],
          [Ra[0] + S[0] * rcw, Ra[1] + S[1] * rcw],
        ],
        ridgeY - 0.06,
        ridgeY + 0.07,
        roofTint.clone().multiplyScalar(0.72),
      );
      roofPeakY = ridgeY;
      chimneySpan = hl2 * 0.7;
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
      roofPeakY = apexY;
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

    // --- Chimney: the strongest "real house" silhouette cue -----------------
    if (roofPeakY > yTop && (b.kind === "house" || b.kind === "block" || b.kind === "commercial" || b.kind === "church") && rng() < 0.75) {
      const along = (rng() - 0.5) * chimneySpan;
      const ccx = ocx + L[0] * along;
      const ccz = ocz + L[1] * along;
      const chw = 0.28;
      const ring: Vec2[] = [
        [ccx - L[0] * chw - S[0] * chw, ccz - L[1] * chw - S[1] * chw],
        [ccx + L[0] * chw - S[0] * chw, ccz + L[1] * chw - S[1] * chw],
        [ccx + L[0] * chw + S[0] * chw, ccz + L[1] * chw + S[1] * chw],
        [ccx - L[0] * chw + S[0] * chw, ccz - L[1] * chw + S[1] * chw],
      ];
      const chTop = roofPeakY + 0.55;
      brickWalls.prism(ring, yTop - 1.2, chTop, white, false);
      const capRing: Vec2[] = ring.map(([x, z]) => [ccx + (x - ccx) * 1.3, ccz + (z - ccz) * 1.3]);
      brickWalls.prism(capRing, chTop, chTop + 0.09, CHIMNEY_CAP_TINT);
    }

    // --- Church tower with a spire — reads as "church" from any distance ----
    if (b.kind === "church" && obb.longLen > 6) {
      const side = Math.min(4.5, Math.max(2.2, obb.shortLen * 0.7));
      const off = obb.longLen / 2 - side / 2;
      const tcx = ocx - L[0] * off;
      const tcz = ocz - L[1] * off;
      const hw2 = side / 2;
      const ring: Vec2[] = [
        [tcx - L[0] * hw2 - S[0] * hw2, tcz - L[1] * hw2 - S[1] * hw2],
        [tcx + L[0] * hw2 - S[0] * hw2, tcz + L[1] * hw2 - S[1] * hw2],
        [tcx + L[0] * hw2 + S[0] * hw2, tcz + L[1] * hw2 + S[1] * hw2],
        [tcx - L[0] * hw2 + S[0] * hw2, tcz - L[1] * hw2 + S[1] * hw2],
      ];
      const towerTop = yTop + ridgeH + 2.8;
      walls.prism(ring, foundBottom, towerTop, tint, false);
      // Spire: pyramid over the tower ring, same winding rule as roofs.
      const apexY = towerTop + side * 1.0;
      const ringW = ensureWinding(ring);
      const up = new THREE.Vector3();
      for (let i = 0; i < ringW.length; i++) {
        const [x1, z1] = ringW[i];
        const [x2, z2] = ringW[(i + 1) % ringW.length];
        const elen = Math.hypot(x2 - x1, z2 - z1);
        up.set(((z2 - z1) / elen) * (apexY - towerTop), 1, (-(x2 - x1) / elen) * (apexY - towerTop)).normalize();
        tileRoofs.tri([x2, towerTop, z2, 0, 0], [x1, towerTop, z1, elen, 0], [tcx, apexY, tcz, elen / 2, side], up, roofTint);
      }
    }

    // --- Gutters & downpipes (rynny) on pitched house/church roofs ----------
    // A gutter beam hangs at each of the two long eaves (±short axis); a
    // downpipe drops from every eave corner to the ground. Skipped on flat
    // roofs and on barns/garages/industrial (rural sheds rarely have them).
    if ((b.kind === "house" || b.kind === "church") && roof !== "flat") {
      const Lv = new THREE.Vector3(L[0], 0, L[1]);
      const Sv = new THREE.Vector3(S[0], 0, S[1]);
      const up = new THREE.Vector3(0, 1, 0);
      const gutterY = eaveY - 0.06;
      const so = hs + 0.04; // hang just outboard of the eave edge
      for (const sSign of [1, -1]) {
        const mx = ocx + S[0] * sSign * so;
        const mz = ocz + S[1] * sSign * so;
        addBeam(trim, mx - L[0] * hl, gutterY, mz - L[1] * hl, mx + L[0] * hl, gutterY, mz + L[1] * hl, Sv, up, 0.07, 0.05, GALV);
        for (const lSign of [1, -1]) {
          const cxp = ocx + L[0] * hl * lSign + S[0] * so * sSign;
          const czp = ocz + L[1] * hl * lSign + S[1] * so * sSign;
          addBeam(trim, cxp, gutterY, czp, cxp, heightAt(cxp, czp) + 0.3, czp, Lv, Sv, 0.035, 0.035, GALV);
        }
      }
    }
  }

  // --- Assemble meshes ------------------------------------------------------
  const group = new THREE.Group();
  group.name = "buildings";

  const plaster = plasterTexture();
  const plank = plankTexture();
  const brick = brickTexture();
  const tile = roofTileTexture();
  const metal = metalRoofTexture();

  // Snow on roofs in winter: a colorNode mixes the roof albedo (map × roofTint
  // vertex colour) toward snow-white on up-facing surfaces, driven by uSnow (set
  // by setSeason). Map sampled with the scaled UV (node texture() doesn't apply
  // the texture matrix); normalMap stays native.
  const uSnow = uniform(0);
  const roofSnowColor = (map: THREE.Texture) => {
    return Fn(() => {
      const albedo = sampleScaled(map).mul(attribute("color", "vec3"));
      const upMask = smoothstep(0.2, 0.6, normalWorld.y); // snow sits on the pitch, not eave undersides
      return mix(albedo, vec3(0.92, 0.94, 0.98), uSnow.mul(upMask).clamp(0.0, 1.0));
    })();
  };
  const tileRoofMat = new MeshStandardNodeMaterial({ normalMap: tile.normalMap, roughness: 0.8 });
  tileRoofMat.colorNode = roofSnowColor(tile.map);
  const metalRoofMat = new MeshStandardNodeMaterial({ normalMap: metal.normalMap, roughness: 0.6, metalness: 0.3 });
  metalRoofMat.colorNode = roofSnowColor(metal.map);

  const wallMats: [GeoBuilder, THREE.Material][] = [
    [plasterWalls, new THREE.MeshStandardMaterial({ ...plaster, vertexColors: true, roughness: 0.9 })],
    [plankWalls, new THREE.MeshStandardMaterial({ ...plank, vertexColors: true, roughness: 0.85 })],
    [brickWalls, new THREE.MeshStandardMaterial({ ...brick, vertexColors: true, roughness: 0.9 })],
    [tileRoofs, tileRoofMat],
    [flatRoofs, metalRoofMat],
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
    // Mirror into the collider soup. Element-wise, not `push(...positions)`:
    // a big town tile holds hundreds of thousands of floats per material, and
    // spreading that many args overflows V8's call-argument stack (RangeError:
    // Maximum call stack size exceeded). Same reason the index copy loops.
    const offset = colliderPos.length / 3;
    for (const p of builder.positions) colliderPos.push(p);
    for (const idx of builder.indices) colliderIdx.push(idx + offset);
  }

  // Gutters + downpipes: one merged galvanized mesh for the whole town (+1
  // draw call). Kept out of the collider soup — thin trim, not worth colliding.
  const trimGeo = trim.toGeometry();
  if (trimGeo) {
    const trimMesh = new THREE.Mesh(
      trimGeo,
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.6, side: THREE.DoubleSide }),
    );
    trimMesh.castShadow = true;
    trimMesh.receiveShadow = true;
    group.add(trimMesh);
  }

  // House-number plaques: one atlas + one merged mesh (1 draw call total).
  if (plaques.length > 0) {
    const atlas = buildPlaqueAtlas(plaques.map((p) => p.nbr));
    const g = atlas.grid;
    const plaqueBuilder = new GeoBuilder();
    const hw = 0.12; // plaque half-width / half-height (meters)
    const hh = 0.09;
    const nrm = new THREE.Vector3();
    for (const p of plaques) {
      const c = atlas.cell.get(p.nbr);
      if (!c) continue; // overflowed the atlas
      const [col, row] = c;
      const u0 = col / g;
      const u1 = (col + 1) / g;
      // CanvasTexture flips Y: canvas top row maps to the high v.
      const vTop = 1 - row / g;
      const vBot = 1 - (row + 1) / g;
      // Facade tangent pointing to an outside viewer's right (text reads L→R).
      const tx = -p.nz;
      const tz = p.nx;
      nrm.set(p.nx, 0, p.nz);
      plaqueBuilder.quad(
        [p.x - tx * hw, p.y - hh, p.z - tz * hw, u0, vBot],
        [p.x + tx * hw, p.y - hh, p.z + tz * hw, u1, vBot],
        [p.x + tx * hw, p.y + hh, p.z + tz * hw, u1, vTop],
        [p.x - tx * hw, p.y + hh, p.z - tz * hw, u0, vTop],
        nrm,
        white,
      );
    }
    const plaqueGeo = plaqueBuilder.toGeometry();
    if (plaqueGeo) {
      const plaqueMesh = new THREE.Mesh(
        plaqueGeo,
        new THREE.MeshStandardMaterial({ map: atlas.texture, roughness: 0.35, metalness: 0, side: THREE.DoubleSide }),
      );
      plaqueMesh.castShadow = false;
      group.add(plaqueMesh);
    }
  }

  // --- Window + door instances ----------------------------------------------
  const yAxis = new THREE.Vector3(0, 1, 0);
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const v = new THREE.Vector3();
  const s = new THREE.Vector3(1, 1, 1);

  // Frame is real bars + a cross mullion, not a solid slab — with the glass
  // recessed behind it the window reads as divided panes with actual depth.
  const bar = (w: number, h: number, d: number, x: number, y: number): THREE.BufferGeometry => {
    const g = new THREE.BoxGeometry(w, h, d);
    g.translate(x, y, 0);
    return g;
  };
  const frameGeo = mergeGeometries([
    bar(1.15, 0.08, 0.1, 0, 0.67),
    bar(1.15, 0.08, 0.1, 0, -0.67),
    bar(0.08, 1.42, 0.1, -0.535, 0),
    bar(0.08, 1.42, 0.1, 0.535, 0),
    bar(0.05, 1.3, 0.07, 0, 0), // vertical mullion
    bar(1.03, 0.05, 0.07, 0, 0.18), // transom, slightly above center
  ]);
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
    m.compose(v.set(w.x + w.nx * 0.06, w.y, w.z + w.nz * 0.06), q, s.set(1, w.sy, 1));
    frames.setMatrixAt(i, m);
  });
  const placeGlass = (mesh: THREE.InstancedMesh, slots: WindowSlot[]) => {
    slots.forEach((w, i) => {
      q.setFromAxisAngle(yAxis, Math.atan2(w.nx, w.nz));
      // Glass sits BEHIND the frame bars — recess sells the depth.
      m.compose(v.set(w.x + w.nx * 0.02, w.y, w.z + w.nz * 0.02), q, s.set(1, w.sy, 1));
      mesh.setMatrixAt(i, m);
    });
  };
  placeGlass(litGlassMesh, litSlots);
  placeGlass(unlitGlassMesh, unlitSlots);

  // --- Night light pools ("inverted shadows") --------------------------------
  // A lit ground-floor window spills warm light onto the ground in front of it.
  // Real lights per window would be far too many, so each is faked with a soft
  // additive quad laid flat on the terrain — invisible by day, ramped up at
  // night by DayNight.addNightGlow (opacity follows nightFactor). Only ground
  // windows qualify: upper-floor spill wouldn't read as a ground pool and would
  // just stack a second patch on the same spot.
  const glowSlots = litSlots.filter((w) => w.floor === 0);
  const glowMat = new THREE.MeshBasicMaterial({
    map: windowGlowTexture(),
    color: 0xffb060, // warm tungsten — matches the window emissive (0xffb866)
    transparent: true,
    opacity: 0, // DayNight ramps this with nightFactor
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    // fog OFF: fogging an ADDITIVE quad adds the grey night-fog colour across the
    // whole quad rectangle (the rectangular artifacts on the ground when moving).
    // Additive pools fade naturally via opacity/distance instead.
    fog: false,
  });
  // Plane laid flat (normal +Y) and elongated along the facade normal so the
  // pool stretches away from the wall; the texture's bright spot sits at the
  // near (sill) end and tails off into the yard.
  // Larger pool so the spill reads as soft atmospheric light over a big patch of
  // ground (the texture fades to 0 well inside, so the bigger quad stays soft).
  const glowGeo = new THREE.PlaneGeometry(6.5, 11.0);
  glowGeo.rotateX(-Math.PI / 2);
  const glowMesh = new THREE.InstancedMesh(glowGeo, glowMat, glowSlots.length);
  glowMesh.frustumCulled = false; // tile-spanning instances; geometry bounds would mis-cull
  glowMesh.renderOrder = 2; // after opaque ground + cloud-shadow shader
  glowSlots.forEach((w, i) => {
    const gy = heightAt(w.x, w.z);
    // Centre pushed ~3.5 m out (the larger 11 m quad's bright spot must still land
    // at the wall) + a touch of size jitter so rows of identical windows don't
    // stamp identical pools.
    const scale = 0.85 + rng() * 0.4;
    q.setFromAxisAngle(yAxis, Math.atan2(w.nx, w.nz));
    m.compose(v.set(w.x + w.nx * 3.5, gy + 0.08, w.z + w.nz * 3.5), q, s.set(scale, 1, scale));
    glowMesh.setMatrixAt(i, m);
  });
  s.set(1, 1, 1);
  if (glowSlots.length > 0) group.add(glowMesh);

  // Windowsills: small protruding ledges under house windows.
  const sillSlots = windows.filter((w) => w.sill);
  const sillGeo = new THREE.BoxGeometry(1.3, 0.07, 0.2);
  const sillMat = new THREE.MeshStandardMaterial({ color: 0xe8e2d4, roughness: 0.7 });
  const sills = new THREE.InstancedMesh(sillGeo, sillMat, sillSlots.length);
  sills.castShadow = true;
  sillSlots.forEach((w, i) => {
    q.setFromAxisAngle(yAxis, Math.atan2(w.nx, w.nz));
    m.compose(v.set(w.x + w.nx * 0.1, w.y - 0.71 * w.sy - 0.03, w.z + w.nz * 0.1), q, s.set(1, 1, 1));
    sills.setMatrixAt(i, m);
  });

  // Concrete door steps.
  const stepGeo = new THREE.BoxGeometry(1.5, 0.16, 0.5);
  const stepMat = new THREE.MeshStandardMaterial({ color: 0x9a958c, roughness: 0.9 });
  const steps = new THREE.InstancedMesh(stepGeo, stepMat, doors.length);
  doors.forEach((d, i) => {
    q.setFromAxisAngle(yAxis, Math.atan2(d.nx, d.nz));
    m.compose(v.set(d.x + d.nx * 0.22, d.y - (2.1 * d.scaleY) / 2 - 0.04, d.z + d.nz * 0.22), q, s.set(d.scaleX, 1, 1));
    steps.setMatrixAt(i, m);
  });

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
    if (sillSlots.length > 0) group.add(sills);
  }
  if (doors.length > 0) group.add(doorMesh, steps);

  return {
    group,
    colliderVertices: Float32Array.from(colliderPos),
    colliderIndices: Uint32Array.from(colliderIdx),
    litGlass: litMat,
    windowGlow: { mat: glowMat, mesh: glowMesh },
    setSeason: (s: SeasonAppearance) => {
      uSnow.value = s.snow;
    },
  };
}
