/**
 * Generic place-catalog helpers.
 *
 * Host-specific fetching (manifest.json, gzipped scene.json) lives in the
 * consumer; this module only holds pure grouping / sorting / resolution logic
 * that the library's control-panel module needs.
 */

import type { ManifestCell, PlaceMeta } from "@world-viewer/types";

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
export function cellToPlace(c: ManifestCell): PlaceMeta {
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
