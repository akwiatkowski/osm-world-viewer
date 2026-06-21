/**
 * Shared bridge geometry helpers for roads and rails.
 */

import { buildRibbon, distSqToPolyline, pointInPolygon } from "@world-viewer/geometry";
import type { Terrain } from "@world-viewer/core/area/terrain";
import type { Vec2, WorldData } from "@world-viewer/types";

const BRIDGE_DECK_EXTRA_W = 0.6;
const BRIDGE_DECK_THICK = 0.25;
const PIER_SPACING = 14;
const PIER_W = 0.7;
const MAX_PIER_HEIGHT = 12;

/**
 * Mark path indices that cross water. A bridge span runs from the last dry
 * point before a water crossing to the first dry point after it, so the deck
 * has solid land anchors on both banks.
 */
export function computeBridgeSpans(path: Vec2[], world: WorldData): Array<{ start: number; end: number }> {
  const inWater = path.map(([x, z]) => {
    for (const poly of world.water) {
      if (pointInPolygon(x, z, poly)) return true;
    }
    for (const ww of world.waterways) {
      const dSq = distSqToPolyline(x, z, ww.path);
      if (dSq < (ww.width / 2 + 1.0) ** 2) return true;
    }
    return false;
  });

  const spans: Array<{ start: number; end: number }> = [];
  let i = 0;
  while (i < inWater.length) {
    if (inWater[i]) {
      let start = i;
      while (i < inWater.length && inWater[i]) i++;
      let end = i - 1;
      if (start > 0) start--;
      if (end < inWater.length - 1) end++;
      spans.push({ start, end });
    } else {
      i++;
    }
  }
  return spans;
}

export function findSpan(seg: number, spans: Array<{ start: number; end: number }>): { start: number; end: number } | null {
  for (const s of spans) {
    if (seg >= s.start && seg < s.end) return s;
  }
  return null;
}

export function buildBridgeGeometry(
  path: [number, number][],
  y: number[],
  spans: Array<{ start: number; end: number }>,
  width: number,
  terrain: Terrain,
): { positions: number[]; uvs: number[]; indices: number[] } {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (const span of spans) {
    const deckW = width + BRIDGE_DECK_EXTRA_W;
    const deckY = y.map((v) => v - BRIDGE_DECK_THICK);
    const offset = positions.length / 3;
    const { pairs } = buildRibbon(path.slice(span.start, span.end + 1), deckW);
    for (const pr of pairs) {
      const yi = deckY[span.start + pr.i];
      positions.push(pr.lx, yi, pr.lz, pr.rx, yi, pr.rz);
      uvs.push(0, pr.dist * 0.1, 1, pr.dist * 0.1);
    }
    for (let i = 0; i < pairs.length - 1; i++) {
      const a = offset + i * 2;
      indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }

    const startPt = path[span.start];
    const endPt = path[span.end];
    const spanLen = Math.hypot(endPt[0] - startPt[0], endPt[1] - startPt[1]);
    const nPiers = Math.max(2, Math.floor(spanLen / PIER_SPACING) + 1);
    for (let p = 0; p < nPiers; p++) {
      const t = p / (nPiers - 1);
      const x = startPt[0] * (1 - t) + endPt[0] * t;
      const z = startPt[1] * (1 - t) + endPt[1] * t;
      const surfaceY = y[Math.round(span.start + t * (span.end - span.start))];
      const groundY = terrain.heightAt(x, z);
      const h = surfaceY - groundY;
      if (h < 1.0 || h > MAX_PIER_HEIGHT) continue; // skip short piers and absurdly tall ones
      const off = positions.length / 3;
      const half = PIER_W / 2;
      positions.push(
        x - half, surfaceY, z - half,
        x + half, surfaceY, z - half,
        x - half, surfaceY, z + half,
        x + half, surfaceY, z + half,
        x - half, groundY, z - half,
        x + half, groundY, z - half,
        x - half, groundY, z + half,
        x + half, groundY, z + half,
      );
      for (let k = 0; k < 8; k++) uvs.push(0, 0);
      const faces = [
        [0, 2, 1, 1, 2, 3],
        [4, 5, 6, 5, 7, 6],
        [0, 1, 4, 1, 5, 4],
        [2, 6, 3, 3, 6, 7],
        [0, 4, 2, 2, 4, 6],
        [1, 3, 5, 3, 7, 5],
      ];
      for (const f of faces) {
        indices.push(off + f[0], off + f[1], off + f[2], off + f[3], off + f[4], off + f[5]);
      }
    }
  }

  return { positions, uvs, indices };
}
