/**
 * OSM Explorer demo — place loading.
 *
 * The Miasteczko geo-extractor writes per-region bundles under
 * ~/projects/llm/output/geo-extracts (surfaced to the dev server through the
 * public/data symlink): a top-level manifest.json listing every prepared
 * `cell`, and `<cell>/render3d/scene.json.gz` holding that cell's 3D scene
 * (the same WorldData schema this viewer has always consumed, just gzipped).
 *
 * This module loads the manifest and the gzipped scene for the demo.
 * Pure catalog helpers (grouping, sorting, resolution) live in the library at
 * `@world-viewer/places`.
 */

import { cellToPlace } from "@world-viewer/places";
import type { Manifest, PlaceMeta, WorldData } from "@world-viewer/types";

/** Base path the dev server serves generated data from (gitignored symlink). */
export const DATA_BASE = "./data";

export type { PlaceMeta } from "@world-viewer/types";
export { findPlace, resolvePlace } from "@world-viewer/places";

/**
 * Fetch manifest.json and map every render3d-capable cell to a place. Cells
 * whose `engines_present` lacks "render3d" have no scene this viewer can load,
 * so they're filtered out. Returns an empty list when the manifest is missing
 * (nothing extracted yet).
 */
export async function loadManifest(): Promise<PlaceMeta[]> {
  try {
    const r = await fetch(`${DATA_BASE}/manifest.json`);
    if (!r.ok) return [];
    const m = (await r.json()) as Manifest;
    return (m.cells ?? [])
      .filter((c) => c.engines_present?.includes("render3d"))
      .map(cellToPlace);
  } catch {
    return [];
  }
}

/** URLs for a cell's gzipped scene + minimap tiles within the geo-extract bundle. */
export function worldUrl(cell: string): string {
  return `${DATA_BASE}/${cell}/render3d/scene.json.gz`;
}
export function tileBase(cell: string): string {
  return `${DATA_BASE}/${cell}/render3d/tiles`;
}

/**
 * Fetch and parse a cell's 3D scene. The bundle stores it gzipped
 * (scene.json.gz). How it reaches us depends on the static host:
 *
 *  - Vite's dev server (and any host that recognises the .gz extension) sends
 *    `Content-Encoding: gzip`, so the browser transparently decompresses it and
 *    we receive plain JSON bytes.
 *  - A naive static host (e.g. `python -m http.server`) sends the raw .gz with
 *    no Content-Encoding, so the bytes are still gzip and we must inflate them.
 *
 * Rather than guess from headers (browsers strip Content-Encoding from the
 * view JS sees once they've decoded the body), we sniff the gzip magic number
 * (0x1f 0x8b) on the received bytes and inflate only when it's still present.
 * Either way the result is the same WorldData the scene builder consumes.
 */
export async function loadWorld(cell: string): Promise<WorldData> {
  const r = await fetch(worldUrl(cell));
  if (!r.ok) {
    throw new Error(`scene for "${cell}" missing (${r.status}) — run the Miasteczko extractor for this cell first`);
  }
  const buf = new Uint8Array(await r.arrayBuffer());
  const stillGzipped = buf[0] === 0x1f && buf[1] === 0x8b;
  const text = stillGzipped
    ? await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).text()
    : new TextDecoder().decode(buf);
  return JSON.parse(text) as WorldData;
}
