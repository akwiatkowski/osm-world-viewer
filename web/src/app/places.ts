/**
 * Places catalog (client side).
 *
 * The Miasteczko geo-extractor writes per-region bundles under
 * ~/projects/llm/output/geo-extracts (surfaced to the dev server through the
 * web/public/data symlink): a top-level manifest.json listing every prepared
 * `cell`, and `<cell>/render3d/scene.json.gz` holding that cell's 3D scene
 * (the same WorldData schema this viewer has always consumed, just gzipped).
 *
 * This module loads the manifest, maps each render3d-capable cell to a
 * selectable place, resolves which one to show, and groups them into the
 * voivodeship → gmina → place tree the control panel browses.
 *
 * Only *prepared* (extracted) cells exist here — there is no full 44k catalog
 * in the browser; un-extracted localities simply don't appear.
 */

import type { Manifest, ManifestCell, PlaceMeta, WorldData } from "@world-viewer/types";

/** Base path the dev server serves generated data from (gitignored symlink). */
export const DATA_BASE = "./data";

/** Polish diacritics → ASCII, so "Miały" → "mialy" matches the old slugs. */
const PL_FOLD: Record<string, string> = {
  ą: "a", ć: "c", ę: "e", ł: "l", ń: "n", ó: "o", ś: "s", ź: "z", ż: "z",
};

/**
 * Derive a stable, URL-safe slug from a place label. Folds Polish diacritics
 * first so the new manifest's labels reproduce the old extractor's slugs
 * (e.g. "Miały" → "mialy"), keeping existing ?place= links working.
 */
export function slugify(label: string): string {
  return label
    .toLowerCase()
    .replace(/[ąćęłńóśźż]/g, (c) => PL_FOLD[c] ?? c)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Map a manifest cell to a selectable place. Prefer the extractor's own `slug`
 * and fall back to slugify(label) when it's absent. The geo-extractor's manifest
 * is keyed by quantized coordinate and (for now) carries no catalog metadata, so
 * province/commune/population are null and buildingCount is 0 until the scene
 * loads — these only affect the browse-tree grouping and sort, which degrade to
 * a flat "—" bucket.
 */
function cellToPlace(c: ManifestCell): PlaceMeta {
  return {
    slug: c.slug ?? slugify(c.label),
    cell: c.cell,
    name: c.label,
    lat: c.center.lat,
    lon: c.center.lon,
    sizeMeters: c.extent_m,
    areaM2: c.extent_m * c.extent_m,
    buildingCount: 0,
    province: null,
    commune: null,
    communeName: null,
    communeType: null,
    population: null,
    kind: "place",
  };
}

export type SortKey = "name" | "population" | "buildings";

/** A gmina (commune) bucket within a voivodeship. */
export interface GminaGroup {
  /** Raw commune key used for grouping. */
  key: string;
  /** Cleaned display name, e.g. "Pobiedziska". */
  name: string;
  type: string | null;
  places: PlaceMeta[];
}

/** A voivodeship bucket holding its gminas. */
export interface VoivodeshipGroup {
  name: string;
  gminas: GminaGroup[];
}

const UNKNOWN = "—";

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

/** Find a prepared place by its slug or raw cell key. */
export function findPlace(places: PlaceMeta[], id: string | null): PlaceMeta | null {
  if (!id) return null;
  return places.find((p) => p.slug === id || p.cell === id) ?? null;
}

/**
 * Resolve which place to show: the ?place= value (matched against slug *or*
 * cell) when valid, otherwise the first prepared place. Null when none exist.
 */
export function resolvePlace(places: PlaceMeta[], requested: string | null): PlaceMeta | null {
  if (places.length === 0) return null;
  return findPlace(places, requested) ?? places[0];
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

/** Compare places by the chosen key; name is the tiebreak (and sole key for villages). */
export function comparePlaces(a: PlaceMeta, b: PlaceMeta, key: SortKey): number {
  if (key === "population") {
    const d = (b.population ?? -1) - (a.population ?? -1);
    if (d !== 0) return d;
  } else if (key === "buildings") {
    const d = b.buildingCount - a.buildingCount;
    if (d !== 0) return d;
  }
  return a.name.localeCompare(b.name, "pl");
}

/**
 * Group prepared places into voivodeship → gmina → place, with each level
 * sorted. Voivodeships and gminas sort by name; places by `sortKey`.
 * Unmatched places (no province/commune) bucket under "—".
 */
export function buildTree(places: PlaceMeta[], sortKey: SortKey): VoivodeshipGroup[] {
  const provinces = new Map<string, Map<string, GminaGroup>>();
  for (const p of places) {
    const prov = p.province ?? UNKNOWN;
    const gminaKey = p.commune ?? UNKNOWN;
    let gminas = provinces.get(prov);
    if (!gminas) provinces.set(prov, (gminas = new Map()));
    let g = gminas.get(gminaKey);
    if (!g) {
      gminas.set(gminaKey, (g = {
        key: gminaKey,
        name: p.communeName ?? UNKNOWN,
        type: p.communeType ?? null,
        places: [],
      }));
    }
    g.places.push(p);
  }

  const out: VoivodeshipGroup[] = [];
  for (const [name, gminaMap] of provinces) {
    const gminas: GminaGroup[] = [];
    for (const g of gminaMap.values()) {
      g.places.sort((a, b) => comparePlaces(a, b, sortKey));
      gminas.push(g);
    }
    gminas.sort((a, b) => a.name.localeCompare(b.name, "pl"));
    out.push({ name, gminas });
  }
  out.sort((a, b) => a.name.localeCompare(b.name, "pl"));
  return out;
}
