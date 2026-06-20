/**
 * Procedural textures drawn on canvas at startup — zero asset downloads,
 * and each texture is tinted per-instance via vertex colors so a handful
 * of canvases covers the whole world.
 */

import * as THREE from "three";
import { makeRng } from "@world-viewer/geometry";

function makeCanvas(size: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  // willReadFrequently: these canvases are drawn once then read back via
  // getImageData (height->normal conversion) — the hint silences the browser
  // perf warning and picks a CPU-readable backing.
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  return [canvas, ctx];
}

function toTexture(canvas: HTMLCanvasElement, repeatMeters: number): THREE.Texture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  // Callers set UVs in meters; repeat scales them so one tile = repeatMeters.
  tex.repeat.set(1 / repeatMeters, 1 / repeatMeters);
  return tex;
}

/** Albedo + matching normal map drawn from the same layout pass. */
export interface SurfaceMaps {
  map: THREE.Texture;
  normalMap: THREE.Texture;
}

/**
 * Convert a grayscale height canvas (white = high) into a tangent-space
 * normal map. Central differences with wrap-around indexing keep the result
 * tileable. Height spans only 0..1, so `strength` scales the gradients into
 * visible slopes — typical values 2..6.
 */
function heightToNormalTexture(heightCanvas: HTMLCanvasElement, strength: number, repeatMeters: number): THREE.Texture {
  const size = heightCanvas.width;
  const src = heightCanvas.getContext("2d")!.getImageData(0, 0, size, size).data;
  // Red channel as height; wrap indices so edge gradients match the tiling.
  const h = (x: number, y: number) => src[((((y % size) + size) % size) * size + (((x % size) + size) % size)) * 4] / 255;

  const [canvas, ctx] = makeCanvas(size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const gx = (h(x + 1, y) - h(x - 1, y)) / 2;
      const gy = (h(x, y + 1) - h(x, y - 1)) / 2;
      // Normal tilts away from high ground: n = (-dh/du, -dh/dv, 1).
      // CanvasTexture flips Y, so canvas +y is UV -v and green gets +gy.
      const nx = -gx * strength;
      const ny = gy * strength;
      const inv = 1 / Math.hypot(nx, ny, 1);
      const i = (y * size + x) * 4;
      d[i] = Math.round(127.5 + 127.5 * nx * inv);
      d[i + 1] = Math.round(127.5 + 127.5 * ny * inv);
      d[i + 2] = Math.round(127.5 + 127.5 * inv);
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  // Normal maps are linear vectors, not sRGB colors.
  tex.colorSpace = THREE.NoColorSpace;
  tex.anisotropy = 8;
  // Must match the albedo repeat — three.js shares one UV transform per material.
  tex.repeat.set(1 / repeatMeters, 1 / repeatMeters);
  return tex;
}

/** Sprinkle per-pixel brightness noise over the current canvas content. */
function addNoise(ctx: CanvasRenderingContext2D, size: number, amount: number, rng: () => number): void {
  const img = ctx.getImageData(0, 0, size, size);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = (rng() - 0.5) * 2 * amount * 255;
    d[i] = Math.max(0, Math.min(255, d[i] + n));
    d[i + 1] = Math.max(0, Math.min(255, d[i + 1] + n));
    d[i + 2] = Math.max(0, Math.min(255, d[i + 2] + n));
  }
  ctx.putImageData(img, 0, 0);
}

/** Light plaster wall — near-white so vertex colors tint it per building. */
export function plasterTexture(): SurfaceMaps {
  const size = 256;
  const rng = makeRng(101);
  const [canvas, ctx] = makeCanvas(size);
  const [hCanvas, hctx] = makeCanvas(size);
  ctx.fillStyle = "#e8e4dc";
  ctx.fillRect(0, 0, size, size);
  hctx.fillStyle = "#808080";
  hctx.fillRect(0, 0, size, size);
  // Faint vertical weathering streaks — shallow grooves in the height map.
  for (let i = 0; i < 30; i++) {
    const x = rng() * size;
    const alpha = 0.03 + rng() * 0.05;
    const w = 1 + rng() * 3;
    ctx.fillStyle = `rgba(120, 115, 105, ${alpha})`;
    ctx.fillRect(x, 0, w, size);
    hctx.fillStyle = `rgba(0, 0, 0, ${alpha * 2})`;
    hctx.fillRect(x, 0, w, size);
  }
  addNoise(ctx, size, 0.04, rng);
  // Stucco grain: pure per-pixel height noise, no color counterpart needed.
  addNoise(hctx, size, 0.06, rng);
  return { map: toTexture(canvas, 3), normalMap: heightToNormalTexture(hCanvas, 2.5, 3) };
}

/** Weathered vertical wood planks for barns and sheds. */
export function plankTexture(): SurfaceMaps {
  const size = 256;
  const rng = makeRng(202);
  const [canvas, ctx] = makeCanvas(size);
  const [hCanvas, hctx] = makeCanvas(size);
  const plankW = size / 8;
  for (let p = 0; p < 8; p++) {
    const shade = 0.75 + rng() * 0.25;
    ctx.fillStyle = `rgb(${Math.round(125 * shade)}, ${Math.round(95 * shade)}, ${Math.round(68 * shade)})`;
    ctx.fillRect(p * plankW, 0, plankW, size);
    // Each plank sits at a slightly different height (warped old boards).
    const ph = Math.round(190 * shade);
    hctx.fillStyle = `rgb(${ph}, ${ph}, ${ph})`;
    hctx.fillRect(p * plankW, 0, plankW, size);
    // Gap between planks — deep groove.
    ctx.fillStyle = "rgba(40, 30, 22, 0.8)";
    ctx.fillRect(p * plankW, 0, 2, size);
    hctx.fillStyle = "#000000";
    hctx.fillRect(p * plankW, 0, 2, size);
    // Wood grain lines: same path scratched into both canvases.
    for (let g = 0; g < 4; g++) {
      const alpha = 0.1 + rng() * 0.15;
      const gx = p * plankW + 4 + rng() * (plankW - 8);
      const grain = new Path2D();
      grain.moveTo(gx, 0);
      grain.bezierCurveTo(gx + rng() * 6 - 3, size * 0.33, gx + rng() * 6 - 3, size * 0.66, gx, size);
      ctx.strokeStyle = `rgba(70, 50, 35, ${alpha})`;
      ctx.stroke(grain);
      hctx.strokeStyle = `rgba(0, 0, 0, ${alpha * 1.5})`;
      hctx.stroke(grain);
    }
  }
  addNoise(ctx, size, 0.05, rng);
  addNoise(hctx, size, 0.03, rng);
  return { map: toTexture(canvas, 3), normalMap: heightToNormalTexture(hCanvas, 4, 3) };
}

/** Red brick — for industrial and commercial walls. */
export function brickTexture(): SurfaceMaps {
  const size = 256;
  const rng = makeRng(303);
  const [canvas, ctx] = makeCanvas(size);
  const [hCanvas, hctx] = makeCanvas(size);
  ctx.fillStyle = "#b0a8a0"; // mortar
  ctx.fillRect(0, 0, size, size);
  hctx.fillStyle = "#555555"; // mortar joints are recessed
  hctx.fillRect(0, 0, size, size);
  const rows = 12;
  const brickH = size / rows;
  const brickW = brickH * 2.2;
  for (let r = 0; r < rows; r++) {
    const offset = r % 2 === 0 ? 0 : brickW / 2;
    for (let x = -brickW; x < size + brickW; x += brickW) {
      const shade = 0.8 + rng() * 0.35;
      ctx.fillStyle = `rgb(${Math.round(146 * shade)}, ${Math.round(74 * shade)}, ${Math.round(58 * shade)})`;
      ctx.fillRect(x + offset + 1.5, r * brickH + 1.5, brickW - 3, brickH - 3);
      // Brick faces sit proud of the mortar, each at a slightly uneven depth.
      const bh = Math.round(175 + 55 * (shade - 0.8));
      hctx.fillStyle = `rgb(${bh}, ${bh}, ${bh})`;
      hctx.fillRect(x + offset + 1.5, r * brickH + 1.5, brickW - 3, brickH - 3);
    }
  }
  addNoise(ctx, size, 0.04, rng);
  addNoise(hctx, size, 0.03, rng);
  return { map: toTexture(canvas, 2.5), normalMap: heightToNormalTexture(hCanvas, 3.5, 2.5) };
}

/** Scalloped ceramic roof tiles — near-white base, tinted terracotta per roof. */
export function roofTileTexture(): SurfaceMaps {
  const size = 256;
  const rng = makeRng(404);
  const [canvas, ctx] = makeCanvas(size);
  const [hCanvas, hctx] = makeCanvas(size);
  ctx.fillStyle = "#d8d0c8";
  ctx.fillRect(0, 0, size, size);
  hctx.fillStyle = "#666666";
  hctx.fillRect(0, 0, size, size);
  const rows = 10;
  const tileH = size / rows;
  const tileW = tileH * 1.4;
  for (let r = 0; r < rows; r++) {
    const offset = r % 2 === 0 ? 0 : tileW / 2;
    for (let x = -tileW; x < size + tileW; x += tileW) {
      const shade = 0.82 + rng() * 0.3;
      ctx.fillStyle = `rgb(${Math.round(216 * shade)}, ${Math.round(208 * shade)}, ${Math.round(200 * shade)})`;
      // Rounded tile bottom edge: arc shadow then highlight.
      const tile = new Path2D();
      tile.moveTo(x + offset, r * tileH);
      tile.lineTo(x + offset + tileW, r * tileH);
      tile.lineTo(x + offset + tileW, (r + 1) * tileH - 3);
      tile.arc(x + offset + tileW / 2, (r + 1) * tileH - 3, tileW / 2, 0, Math.PI);
      tile.closePath();
      ctx.fill(tile);
      const lip = new Path2D();
      lip.arc(x + offset + tileW / 2, (r + 1) * tileH - 3, tileW / 2, 0, Math.PI);
      ctx.strokeStyle = "rgba(60, 45, 40, 0.35)";
      ctx.lineWidth = 1.5;
      ctx.stroke(lip);
      // Height: each tile rises from where it slips under the row above
      // down to its exposed bottom edge, with a sharp drop at the lip —
      // this is what makes the rows read as overlapping ridges.
      const grad = hctx.createLinearGradient(0, r * tileH, 0, (r + 1) * tileH);
      grad.addColorStop(0, "#525252");
      grad.addColorStop(1, "#e6e6e6");
      hctx.fillStyle = grad;
      hctx.fill(tile);
      hctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
      hctx.lineWidth = 1.5;
      hctx.stroke(lip);
    }
  }
  addNoise(ctx, size, 0.03, rng);
  addNoise(hctx, size, 0.02, rng);
  return { map: toTexture(canvas, 2.5), normalMap: heightToNormalTexture(hCanvas, 4, 2.5) };
}

/** Standing-seam metal roof for industrial/garage flat roofs. */
export function metalRoofTexture(): SurfaceMaps {
  const size = 256;
  const rng = makeRng(505);
  const [canvas, ctx] = makeCanvas(size);
  const [hCanvas, hctx] = makeCanvas(size);
  ctx.fillStyle = "#9aa0a4";
  ctx.fillRect(0, 0, size, size);
  hctx.fillStyle = "#808080";
  hctx.fillRect(0, 0, size, size);
  for (let x = 0; x < size; x += 32) {
    ctx.fillStyle = "rgba(255,255,255,0.25)";
    ctx.fillRect(x, 0, 2, size);
    ctx.fillStyle = "rgba(30,35,40,0.35)";
    ctx.fillRect(x + 3, 0, 2, size);
    // Standing seam = raised ridge with the panel dipping just beside it.
    hctx.fillStyle = "#e8e8e8";
    hctx.fillRect(x, 0, 3, size);
    hctx.fillStyle = "#606060";
    hctx.fillRect(x + 3, 0, 2, size);
  }
  addNoise(ctx, size, 0.05, rng);
  addNoise(hctx, size, 0.015, rng);
  return { map: toTexture(canvas, 3), normalMap: heightToNormalTexture(hCanvas, 4, 3) };
}

/** Asphalt — dark with fine aggregate speckle and subtle patches. */
export function asphaltTexture(): THREE.Texture {
  const size = 256;
  const rng = makeRng(606);
  const [canvas, ctx] = makeCanvas(size);
  ctx.fillStyle = "#3a3a3c";
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 12; i++) {
    ctx.fillStyle = `rgba(${20 + rng() * 30}, ${20 + rng() * 30}, ${22 + rng() * 30}, 0.25)`;
    ctx.beginPath();
    ctx.ellipse(rng() * size, rng() * size, 20 + rng() * 60, 20 + rng() * 60, rng() * Math.PI, 0, Math.PI * 2);
    ctx.fill();
  }
  addNoise(ctx, size, 0.07, rng);
  return toTexture(canvas, 4);
}

/** Gravel/dirt track. */
export function gravelTexture(): THREE.Texture {
  const size = 256;
  const rng = makeRng(707);
  const [canvas, ctx] = makeCanvas(size);
  ctx.fillStyle = "#8d7f6a";
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 1400; i++) {
    const shade = 0.6 + rng() * 0.6;
    ctx.fillStyle = `rgb(${Math.round(140 * shade)}, ${Math.round(126 * shade)}, ${Math.round(105 * shade)})`;
    ctx.beginPath();
    ctx.arc(rng() * size, rng() * size, 0.7 + rng() * 2.2, 0, Math.PI * 2);
    ctx.fill();
  }
  addNoise(ctx, size, 0.05, rng);
  return toTexture(canvas, 3);
}

/**
 * Railway track bed: grey ballast with dark creosote sleepers (ties) banded
 * across the width, repeating along the length. Drawn so one 256px tile spans
 * RAIL_BED_REPEAT_M metres of track (set via toTexture) → ~0.6 m tie spacing.
 * U runs across the bed width, V along its length, matching the ribbon UVs.
 */
export const RAIL_BED_REPEAT_M = 2.4;
export function railBedTexture(): THREE.Texture {
  const size = 256;
  const rng = makeRng(4711);
  const [canvas, ctx] = makeCanvas(size);
  // Ballast base + crushed-stone speckle.
  ctx.fillStyle = "#7c756b";
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 1800; i++) {
    const shade = 0.55 + rng() * 0.7;
    ctx.fillStyle = `rgb(${Math.round(128 * shade)}, ${Math.round(120 * shade)}, ${Math.round(108 * shade)})`;
    ctx.beginPath();
    ctx.arc(rng() * size, rng() * size, 0.6 + rng() * 2.0, 0, Math.PI * 2);
    ctx.fill();
  }
  // Four sleepers per tile (0.6 m apart), each ~0.26 m wide, banded across U.
  const period = size / 4;
  const tie = period * 0.42;
  for (let s = 0; s < 4; s++) {
    const y = s * period + (period - tie) / 2;
    ctx.fillStyle = "#3b2e22";
    ctx.fillRect(0, y, size, tie);
    // Faint grain streaks so ties don't read as flat bars.
    for (let k = 0; k < 40; k++) {
      ctx.fillStyle = `rgba(20,14,9,${0.15 + rng() * 0.2})`;
      ctx.fillRect(rng() * size, y + rng() * tie, 6 + rng() * 18, 1);
    }
  }
  addNoise(ctx, size, 0.06, rng);
  return toTexture(canvas, RAIL_BED_REPEAT_M);
}

/** Ground grass — green noise blobs; terrain tints it via vertex colors. */
export function groundMaps(): SurfaceMaps {
  const size = 512;
  const rng = makeRng(808);
  const [canvas, ctx] = makeCanvas(size);
  const [hCanvas, hctx] = makeCanvas(size);
  ctx.fillStyle = "#7d9159";
  ctx.fillRect(0, 0, size, size);
  hctx.fillStyle = "#808080"; // mid-grey = flat in the height field
  hctx.fillRect(0, 0, size, size);
  // Each speckle is both a color clod and a small height bump (drawn at the
  // same spot from one rng draw) so the detail normal map matches the albedo.
  for (let i = 0; i < 4000; i++) {
    const g = 0.75 + rng() * 0.5;
    const x = rng() * size;
    const y = rng() * size;
    const r = 1 + rng() * 3.5;
    ctx.fillStyle = `rgba(${Math.round(95 * g)}, ${Math.round(135 * g)}, ${Math.round(70 * g)}, 0.5)`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    const hv = Math.round(128 + (g - 1) * 95); // lighter clods sit slightly proud
    hctx.fillStyle = `rgba(${hv}, ${hv}, ${hv}, 0.5)`;
    hctx.beginPath();
    hctx.arc(x, y, r, 0, Math.PI * 2);
    hctx.fill();
  }
  addNoise(ctx, size, 0.04, rng);
  addNoise(hctx, size, 0.06, rng);
  return { map: toTexture(canvas, 8), normalMap: heightToNormalTexture(hCanvas, 1.8, 8) };
}

/**
 * Grass blade card — alpha-tested texture for instanced tufts.
 * A few tapering blades fanning out from the bottom center.
 */
export function grassBladeTexture(): THREE.Texture {
  const size = 128;
  const rng = makeRng(909);
  const [canvas, ctx] = makeCanvas(size);
  ctx.clearRect(0, 0, size, size);
  const baseX = size / 2;
  for (let b = 0; b < 9; b++) {
    const topX = baseX + (rng() - 0.5) * size * 0.9;
    const w = 2.5 + rng() * 3;
    const g = 100 + rng() * 70;
    ctx.fillStyle = `rgb(${Math.round(g * 0.55)}, ${Math.round(g)}, ${Math.round(g * 0.38)})`;
    ctx.beginPath();
    ctx.moveTo(baseX - w, size);
    ctx.quadraticCurveTo(baseX - w * 0.5, size * 0.5, topX, size * (0.05 + rng() * 0.2));
    ctx.quadraticCurveTo(baseX + w * 0.5, size * 0.5, baseX + w, size);
    ctx.closePath();
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Ruderal weeds (nettles / tall ragged roadside growth) — a clump of upright
 * serrated stems with angled leaves on a transparent background, alpha-tested,
 * near-white green so a per-season material colour tints it green→brown. Taller
 * and coarser than the grass blade.
 */
export function weedTexture(): THREE.Texture {
  const size = 128;
  const rng = makeRng(2718);
  const [canvas, ctx] = makeCanvas(size);
  ctx.clearRect(0, 0, size, size);
  const baseX = size / 2;
  for (let b = 0; b < 7; b++) {
    const sx = baseX + (rng() - 0.5) * size * 0.7;
    const topY = size * (0.05 + rng() * 0.2);
    const g = 120 + rng() * 80;
    ctx.strokeStyle = `rgb(${Math.round(g * 0.45)}, ${Math.round(g)}, ${Math.round(g * 0.42)})`;
    ctx.lineWidth = 2 + rng() * 2;
    // Upright wandering stem.
    ctx.beginPath();
    ctx.moveTo(sx, size);
    ctx.quadraticCurveTo(sx + (rng() - 0.5) * 10, size * 0.5, sx + (rng() - 0.5) * 14, topY);
    ctx.stroke();
    // A few angled leaves along it.
    const leaves = 3 + ((rng() * 3) | 0);
    for (let l = 0; l < leaves; l++) {
      const ly = topY + (size - topY) * (l / leaves) + rng() * 8;
      const lx = sx + (rng() - 0.5) * 12;
      const dir = rng() < 0.5 ? -1 : 1;
      const ll = 6 + rng() * 10;
      ctx.fillStyle = `rgba(${Math.round(g * 0.4)}, ${Math.round(g)}, ${Math.round(g * 0.4)}, 0.95)`;
      ctx.beginPath();
      ctx.ellipse(lx + dir * ll * 0.5, ly, ll, 2.5, dir * 0.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/**
 * Tree bark — vertical wandering furrows. The albedo carries the brown; the
 * matching normal map (built from the same height field via the ADR-5
 * central-difference pipeline) gives the trunk tactile relief up close. Tuned
 * for cylinder UVs (0..1), so the repeat is overridden to wrap a few times
 * around and up rather than the meter-based scaling toTexture assumes.
 */
export function barkTexture(): SurfaceMaps {
  const size = 128;
  const rng = makeRng(4242);
  const [canvas, ctx] = makeCanvas(size);
  const [hCanvas, hctx] = makeCanvas(size);
  // Base brown albedo; mid-grey height (furrows carve below it).
  ctx.fillStyle = "#6b4f34";
  ctx.fillRect(0, 0, size, size);
  hctx.fillStyle = "#888888";
  hctx.fillRect(0, 0, size, size);
  // Vertical furrows: dark grooves between the lighter ridges. Each wanders
  // slightly down the trunk so the bark doesn't read as straight pinstripes.
  const furrows = 13;
  ctx.lineCap = "round";
  hctx.lineCap = "round";
  for (let f = 0; f < furrows; f++) {
    const w = 2 + rng() * 4;
    let px = (f / furrows) * size + (rng() - 0.5) * 6;
    ctx.strokeStyle = `rgba(38, 26, 16, ${0.35 + rng() * 0.35})`;
    hctx.strokeStyle = "rgba(35, 35, 35, 1)"; // dark = recessed groove
    ctx.lineWidth = w;
    hctx.lineWidth = w;
    ctx.beginPath();
    hctx.beginPath();
    ctx.moveTo(px, 0);
    hctx.moveTo(px, 0);
    for (let y = 8; y <= size; y += 8) {
      px += (rng() - 0.5) * 4;
      ctx.lineTo(px, y);
      hctx.lineTo(px, y);
    }
    ctx.stroke();
    hctx.stroke();
  }
  addNoise(ctx, size, 0.07, rng);
  addNoise(hctx, size, 0.05, rng);
  const map = toTexture(canvas, 1);
  const normalMap = heightToNormalTexture(hCanvas, 3, 1);
  // Wrap ~3× around the trunk, ~2× up its height (cylinder UVs are 0..1).
  map.repeat.set(3, 2);
  normalMap.repeat.set(3, 2);
  return { map, normalMap };
}

/**
 * Conifer needle frond — a spray of fine dark-green needles on a transparent
 * background, alpha-tested. Many of these cards layered over the cone make an
 * evergreen read as needled foliage instead of a smooth plastic cone.
 */
export function needleTexture(): THREE.Texture {
  const size = 128;
  const rng = makeRng(515);
  const [canvas, ctx] = makeCanvas(size);
  ctx.clearRect(0, 0, size, size);
  ctx.lineCap = "round";
  // A handful of drooping sprigs; each sprig is a central twig with short
  // paired needles fanning off it (herringbone), splaying downward + outward.
  const sprigs = 7;
  for (let s = 0; s < sprigs; s++) {
    const baseX = size * (0.15 + rng() * 0.7);
    const baseY = size * (0.02 + rng() * 0.15);
    const lean = (rng() - 0.5) * 0.9; // sideways splay
    const len = size * (0.55 + rng() * 0.4);
    const steps = 10;
    let tx = baseX;
    let ty = baseY;
    for (let i = 0; i < steps; i++) {
      const t = i / steps;
      const nx = baseX + lean * len * t;
      const ny = baseY + len * t;
      const g = 90 + rng() * 70;
      ctx.strokeStyle = `rgb(${Math.round(g * 0.45)}, ${Math.round(g)}, ${Math.round(g * 0.5)})`;
      // Twig segment.
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(nx, ny);
      ctx.stroke();
      // Paired needles off this node.
      const nl = (size * 0.12) * (1 - t * 0.5);
      ctx.lineWidth = 1.1;
      for (const dir of [-1, 1]) {
        ctx.beginPath();
        ctx.moveTo(nx, ny);
        ctx.lineTo(nx + dir * nl, ny + nl * 0.7);
        ctx.stroke();
      }
      tx = nx;
      ty = ny;
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/**
 * Foliage card — an alpha-tested cluster of small leaves on a transparent
 * background, drawn near-white so per-instance/material color tints it to any
 * season. Many of these crossed cards stacked in an ellipsoid read as a leafy
 * canopy with a broken, natural silhouette (vs. a solid painted blob).
 */
export function foliageTexture(): THREE.Texture {
  const size = 128;
  const rng = makeRng(1212);
  const [canvas, ctx] = makeCanvas(size);
  ctx.clearRect(0, 0, size, size);
  const cx = size / 2;
  const cy = size / 2;
  // One leaf: a small rotated ellipse. Denser toward the center (r biased
  // low) so edges stay ragged and the card alpha-clips into leaf shapes.
  const leaf = (lx: number, ly: number, r: number, g: number, b: number, a: number, scale: number, rot: number): void => {
    ctx.save();
    ctx.translate(lx, ly);
    ctx.rotate(rot);
    ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${a})`;
    ctx.beginPath();
    ctx.ellipse(0, 0, 7 * scale, 3.2 * scale, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };
  for (let i = 0; i < 90; i++) {
    const ang = rng() * Math.PI * 2;
    const rad = Math.pow(rng(), 0.55) * size * 0.5; // center-biased
    const lx = cx + Math.cos(ang) * rad;
    const ly = cy + Math.sin(ang) * rad;
    // Near-white green with brightness jitter; a few darker leaves add depth.
    const dark = rng() < 0.3;
    const v = dark ? 0.55 + rng() * 0.2 : 0.85 + rng() * 0.15;
    leaf(lx, ly, Math.round(210 * v), Math.round(235 * v), Math.round(180 * v), 0.92, 0.7 + rng() * 0.8, rng() * Math.PI);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/**
 * Wildflower card — a small five-petal bloom on transparent background, drawn
 * near-white so a per-instance color tints it to any wildflower hue.
 */
export function flowerTexture(): THREE.Texture {
  const size = 64;
  const [canvas, ctx] = makeCanvas(size);
  ctx.clearRect(0, 0, size, size);
  const cx = size / 2;
  const cy = size * 0.42;
  // Five petals radiating from the center.
  ctx.fillStyle = "rgba(255, 255, 255, 0.96)";
  for (let p = 0; p < 5; p++) {
    const a = (p / 5) * Math.PI * 2 - Math.PI / 2;
    ctx.save();
    ctx.translate(cx + Math.cos(a) * 11, cy + Math.sin(a) * 11);
    ctx.rotate(a);
    ctx.beginPath();
    ctx.ellipse(0, 0, 10, 6, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  // Warm center.
  ctx.fillStyle = "rgba(255, 226, 130, 1)";
  ctx.beginPath();
  ctx.arc(cx, cy, 6, 0, Math.PI * 2);
  ctx.fill();
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Blossom card — a cluster of small soft pink/white blooms on a transparent
 * card, alpha-tested. Scattered onto a fraction of deciduous crowns in spring
 * to read as flowering trees. Near-white so a per-instance tint can vary the
 * pink. The clustered, ragged layout matches the leaf-card crown look.
 */
export function blossomTexture(): THREE.Texture {
  const size = 64;
  const rng = makeRng(427);
  const [canvas, ctx] = makeCanvas(size);
  ctx.clearRect(0, 0, size, size);
  // ~14 little blossoms scattered over the card.
  for (let i = 0; i < 14; i++) {
    const bx = 6 + rng() * (size - 12);
    const by = 6 + rng() * (size - 12);
    const r = 3 + rng() * 3;
    // Soft pink-white petals around a paler core.
    const pink = 0.7 + rng() * 0.3;
    ctx.fillStyle = `rgba(255, ${Math.round(205 + pink * 40)}, ${Math.round(220 + pink * 25)}, 0.95)`;
    for (let p = 0; p < 5; p++) {
      const a = (p / 5) * Math.PI * 2 + rng() * 0.4;
      ctx.beginPath();
      ctx.ellipse(bx + Math.cos(a) * r, by + Math.sin(a) * r, r * 0.7, r * 0.45, a, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = "rgba(255, 248, 230, 0.95)";
    ctx.beginPath();
    ctx.arc(bx, by, r * 0.6, 0, Math.PI * 2);
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/**
 * Reed/cattail card — alpha-tested texture for instanced water-edge reeds.
 * Tall near-vertical blades (so they read as rushes, not fanning grass) with
 * one brown cattail spike (the classic Typha "sausage"). Near-white green so
 * the material color can tint it brown for autumn/winter.
 */
export function reedBladeTexture(): THREE.Texture {
  const size = 128;
  const rng = makeRng(1210);
  const [canvas, ctx] = makeCanvas(size);
  ctx.clearRect(0, 0, size, size);
  const baseX = size / 2;
  // Several tall, only slightly-splayed blades.
  for (let b = 0; b < 7; b++) {
    const lean = (rng() - 0.5) * size * 0.28;
    const topX = baseX + lean;
    const w = 1.6 + rng() * 2.2;
    const topY = size * (0.02 + rng() * 0.12);
    const g = 150 + rng() * 70;
    ctx.fillStyle = `rgb(${Math.round(g * 0.62)}, ${Math.round(g)}, ${Math.round(g * 0.5)})`;
    ctx.beginPath();
    ctx.moveTo(baseX - w, size);
    ctx.quadraticCurveTo(baseX - w * 0.4 + lean * 0.5, size * 0.5, topX, topY);
    ctx.quadraticCurveTo(baseX + w * 0.4 + lean * 0.5, size * 0.5, baseX + w, size);
    ctx.closePath();
    ctx.fill();
  }
  // One cattail: a slim stem with a brown spike near the top.
  const stemX = baseX + (rng() - 0.5) * size * 0.18;
  ctx.strokeStyle = "rgb(120, 150, 70)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(stemX, size);
  ctx.lineTo(stemX, size * 0.12);
  ctx.stroke();
  ctx.fillStyle = "rgb(110, 70, 40)"; // brown spike
  ctx.beginPath();
  ctx.ellipse(stemX, size * 0.26, 4.5, size * 0.13, 0, 0, Math.PI * 2);
  ctx.fill();
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Tileable water normal map: sum of a few sine waves baked into RGB.
 * Two copies scroll against each other at runtime for moving ripples.
 */
export function waterNormalTexture(): THREE.Texture {
  const size = 256;
  const [canvas, ctx] = makeCanvas(size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const f = (2 * Math.PI) / size;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Height field from layered sines (all integer frequencies -> tileable).
      const dhx =
        Math.cos(3 * f * x + 2 * f * y) * 3 + Math.cos(7 * f * x - 4 * f * y) * 7 * 0.4 + Math.cos(13 * f * x + 9 * f * y) * 13 * 0.15;
      const dhy =
        Math.cos(3 * f * x + 2 * f * y) * 2 + Math.cos(-4 * f * y + 7 * f * x) * -4 * 0.4 + Math.cos(13 * f * x + 9 * f * y) * 9 * 0.15;
      const i = (y * size + x) * 4;
      d[i] = 128 + dhx * 4;
      d[i + 1] = 128 + dhy * 4;
      d[i + 2] = 255;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  // Normal maps are linear data, not sRGB.
  tex.colorSpace = THREE.NoColorSpace;
  return tex;
}

/**
 * Tileable fractal (value-noise fbm) field in [0,1]. Each octave samples a
 * random lattice whose period equals its frequency, so wrap-around sampling
 * keeps every octave — and the sum — seamlessly tileable.
 */
function tileableFbm(size: number, seed: number, octaves: number, baseFreq: number): Float32Array {
  const out = new Float32Array(size * size);
  const rng = makeRng(seed);
  let amp = 1;
  let ampSum = 0;
  for (let o = 0; o < octaves; o++) {
    const freq = baseFreq * (1 << o);
    // Random lattice value grid for this octave (freq×freq, wrapped).
    const grid = new Float32Array(freq * freq);
    for (let i = 0; i < grid.length; i++) grid[i] = rng();
    const at = (gx: number, gy: number) => grid[((gy % freq) + freq) % freq * freq + (((gx % freq) + freq) % freq)];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const fx = (x / size) * freq;
        const fy = (y / size) * freq;
        const x0 = Math.floor(fx);
        const y0 = Math.floor(fy);
        const tx = fx - x0;
        const ty = fy - y0;
        // Smoothstep weights for value-noise interpolation.
        const sx = tx * tx * (3 - 2 * tx);
        const sy = ty * ty * (3 - 2 * ty);
        const v00 = at(x0, y0);
        const v10 = at(x0 + 1, y0);
        const v01 = at(x0, y0 + 1);
        const v11 = at(x0 + 1, y0 + 1);
        const top = v00 + (v10 - v00) * sx;
        const bot = v01 + (v11 - v01) * sx;
        out[y * size + x] += (top + (bot - top) * sy) * amp;
      }
    }
    ampSum += amp;
    amp *= 0.5;
  }
  for (let i = 0; i < out.length; i++) out[i] /= ampSum;
  return out;
}

/**
 * Cloud sheet: white with an fbm-driven alpha so gaps of clear sky show
 * through. Mapped onto a high overhead plane that scrolls slowly.
 */
export function cloudTexture(): THREE.Texture {
  const size = 256;
  const f = tileableFbm(size, 4242, 5, 5);
  const [canvas, ctx] = makeCanvas(size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let i = 0; i < f.length; i++) {
    // Cloudy where noise is high; a tighter shoulder gives defined puffs that
    // read against a bright sky, while still feathering at the edges.
    const a = Math.max(0, Math.min(1, (f[i] - 0.46) / 0.26));
    const j = i * 4;
    d[j] = 255;
    d[j + 1] = 255;
    d[j + 2] = 255;
    d[j + 3] = Math.round(a * a * 255);
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Ground mist sheet: wispier, lower-frequency, fainter than clouds. */
export function mistTexture(): THREE.Texture {
  const size = 256;
  const f = tileableFbm(size, 909090, 4, 3);
  const [canvas, ctx] = makeCanvas(size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let i = 0; i < f.length; i++) {
    const a = Math.max(0, Math.min(1, (f[i] - 0.42) / 0.45));
    const j = i * 4;
    d[j] = 244;
    d[j + 1] = 248;
    d[j + 2] = 252;
    d[j + 3] = Math.round(a * 200);
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Soft round particle for rain/snow points. */
export function particleTexture(): THREE.Texture {
  const size = 64;
  const [canvas, ctx] = makeCanvas(size);
  const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.4, "rgba(255,255,255,0.6)");
  grad.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Soft light pool laid flat on the ground beneath a lit window at night —
 * the "inverted shadow". The gradient centre is pushed toward the near edge
 * (v ≈ 0.32, the wall side) so the brightest patch sits just outside the sill
 * and the glow tails off into the yard, the way real spill-light falls. White
 * here; the material tints it warm tungsten. Squared-off alpha keeps a soft
 * edge with no hard ring under additive blending.
 */
export function windowGlowTexture(): THREE.Texture {
  const size = 128;
  const [canvas, ctx] = makeCanvas(size);
  const cx = size / 2;
  const cy = size * 0.2; // bright spot near the wall (top); the pool tails downward
  // r = 0.5*size so the gradient reaches 0 AT the side edges (cx is 0.5*size from
  // them) and well before the far edge — no hard rectangular cut-off. A long, soft
  // multi-stop falloff so the pool spreads subtly far across the ground.
  const r = size * 0.5;
  const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
  grad.addColorStop(0.0, "rgba(255,255,255,1)");
  grad.addColorStop(0.22, "rgba(255,255,255,0.62)");
  grad.addColorStop(0.45, "rgba(255,255,255,0.3)");
  grad.addColorStop(0.7, "rgba(255,255,255,0.1)");
  grad.addColorStop(1.0, "rgba(255,255,255,0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
