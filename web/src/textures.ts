/**
 * Procedural textures drawn on canvas at startup — zero asset downloads,
 * and each texture is tinted per-instance via vertex colors so a handful
 * of canvases covers the whole world.
 */

import * as THREE from "three";
import { makeRng } from "./geometry";

function makeCanvas(size: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d")!;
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
export function plasterTexture(): THREE.Texture {
  const size = 256;
  const rng = makeRng(101);
  const [canvas, ctx] = makeCanvas(size);
  ctx.fillStyle = "#e8e4dc";
  ctx.fillRect(0, 0, size, size);
  // Faint vertical weathering streaks.
  for (let i = 0; i < 30; i++) {
    const x = rng() * size;
    ctx.fillStyle = `rgba(120, 115, 105, ${0.03 + rng() * 0.05})`;
    ctx.fillRect(x, 0, 1 + rng() * 3, size);
  }
  addNoise(ctx, size, 0.04, rng);
  return toTexture(canvas, 3);
}

/** Weathered vertical wood planks for barns and sheds. */
export function plankTexture(): THREE.Texture {
  const size = 256;
  const rng = makeRng(202);
  const [canvas, ctx] = makeCanvas(size);
  const plankW = size / 8;
  for (let p = 0; p < 8; p++) {
    const shade = 0.75 + rng() * 0.25;
    ctx.fillStyle = `rgb(${Math.round(125 * shade)}, ${Math.round(95 * shade)}, ${Math.round(68 * shade)})`;
    ctx.fillRect(p * plankW, 0, plankW, size);
    // Gap between planks.
    ctx.fillStyle = "rgba(40, 30, 22, 0.8)";
    ctx.fillRect(p * plankW, 0, 2, size);
    // Wood grain lines.
    for (let g = 0; g < 4; g++) {
      ctx.strokeStyle = `rgba(70, 50, 35, ${0.1 + rng() * 0.15})`;
      ctx.beginPath();
      const gx = p * plankW + 4 + rng() * (plankW - 8);
      ctx.moveTo(gx, 0);
      ctx.bezierCurveTo(gx + rng() * 6 - 3, size * 0.33, gx + rng() * 6 - 3, size * 0.66, gx, size);
      ctx.stroke();
    }
  }
  addNoise(ctx, size, 0.05, rng);
  return toTexture(canvas, 3);
}

/** Red brick — for industrial and commercial walls. */
export function brickTexture(): THREE.Texture {
  const size = 256;
  const rng = makeRng(303);
  const [canvas, ctx] = makeCanvas(size);
  ctx.fillStyle = "#b0a8a0"; // mortar
  ctx.fillRect(0, 0, size, size);
  const rows = 12;
  const brickH = size / rows;
  const brickW = brickH * 2.2;
  for (let r = 0; r < rows; r++) {
    const offset = r % 2 === 0 ? 0 : brickW / 2;
    for (let x = -brickW; x < size + brickW; x += brickW) {
      const shade = 0.8 + rng() * 0.35;
      ctx.fillStyle = `rgb(${Math.round(146 * shade)}, ${Math.round(74 * shade)}, ${Math.round(58 * shade)})`;
      ctx.fillRect(x + offset + 1.5, r * brickH + 1.5, brickW - 3, brickH - 3);
    }
  }
  addNoise(ctx, size, 0.04, rng);
  return toTexture(canvas, 2.5);
}

/** Scalloped ceramic roof tiles — near-white base, tinted terracotta per roof. */
export function roofTileTexture(): THREE.Texture {
  const size = 256;
  const rng = makeRng(404);
  const [canvas, ctx] = makeCanvas(size);
  ctx.fillStyle = "#d8d0c8";
  ctx.fillRect(0, 0, size, size);
  const rows = 10;
  const tileH = size / rows;
  const tileW = tileH * 1.4;
  for (let r = 0; r < rows; r++) {
    const offset = r % 2 === 0 ? 0 : tileW / 2;
    for (let x = -tileW; x < size + tileW; x += tileW) {
      const shade = 0.82 + rng() * 0.3;
      ctx.fillStyle = `rgb(${Math.round(216 * shade)}, ${Math.round(208 * shade)}, ${Math.round(200 * shade)})`;
      // Rounded tile bottom edge: arc shadow then highlight.
      ctx.beginPath();
      ctx.moveTo(x + offset, r * tileH);
      ctx.lineTo(x + offset + tileW, r * tileH);
      ctx.lineTo(x + offset + tileW, (r + 1) * tileH - 3);
      ctx.arc(x + offset + tileW / 2, (r + 1) * tileH - 3, tileW / 2, 0, Math.PI);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "rgba(60, 45, 40, 0.35)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(x + offset + tileW / 2, (r + 1) * tileH - 3, tileW / 2, 0, Math.PI);
      ctx.stroke();
    }
  }
  addNoise(ctx, size, 0.03, rng);
  return toTexture(canvas, 2.5);
}

/** Standing-seam metal roof for industrial/garage flat roofs. */
export function metalRoofTexture(): THREE.Texture {
  const size = 256;
  const rng = makeRng(505);
  const [canvas, ctx] = makeCanvas(size);
  ctx.fillStyle = "#9aa0a4";
  ctx.fillRect(0, 0, size, size);
  for (let x = 0; x < size; x += 32) {
    ctx.fillStyle = "rgba(255,255,255,0.25)";
    ctx.fillRect(x, 0, 2, size);
    ctx.fillStyle = "rgba(30,35,40,0.35)";
    ctx.fillRect(x + 3, 0, 2, size);
  }
  addNoise(ctx, size, 0.05, rng);
  return toTexture(canvas, 3);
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

/** Ground grass — green noise blobs; terrain tints it via vertex colors. */
export function groundTexture(): THREE.Texture {
  const size = 512;
  const rng = makeRng(808);
  const [canvas, ctx] = makeCanvas(size);
  ctx.fillStyle = "#7d9159";
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 4000; i++) {
    const g = 0.75 + rng() * 0.5;
    ctx.fillStyle = `rgba(${Math.round(95 * g)}, ${Math.round(135 * g)}, ${Math.round(70 * g)}, 0.5)`;
    ctx.beginPath();
    ctx.arc(rng() * size, rng() * size, 1 + rng() * 3.5, 0, Math.PI * 2);
    ctx.fill();
  }
  addNoise(ctx, size, 0.04, rng);
  return toTexture(canvas, 8);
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
