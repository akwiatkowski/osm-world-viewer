/**
 * Places catalog (client side).
 *
 * The extractor writes one world per place under ~/projects/llm/output/osm-explorer-2
 * (surfaced to the dev server through the web/public/data symlink) plus a
 * manifest.json listing every prepared place. This module loads that manifest,
 * resolves which place to show, and groups prepared places into the
 * voivodeship → gmina → place tree the control panel browses.
 *
 * Only *prepared* (extracted) places exist here — there is no full 44k catalog
 * in the browser; un-extracted localities simply don't appear.
 */

import type { Manifest, PlaceMeta } from "./types";

/** Base path the dev server serves generated data from (gitignored symlink). */
export const DATA_BASE = "./data";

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

/** Fetch manifest.json. Returns an empty list when it's missing (not extracted yet). */
export async function loadManifest(): Promise<PlaceMeta[]> {
  try {
    const r = await fetch(`${DATA_BASE}/manifest.json`);
    if (!r.ok) return [];
    const m = (await r.json()) as Manifest;
    return m.places ?? [];
  } catch {
    return [];
  }
}

/** The slug to load: ?place= when valid, otherwise the first prepared place. */
export function resolveSlug(places: PlaceMeta[], requested: string | null): string | null {
  if (places.length === 0) return null;
  if (requested && places.some((p) => p.slug === requested)) return requested;
  return places[0].slug;
}

/** URLs for a place's world + minimap tiles. */
export function worldUrl(slug: string): string {
  return `${DATA_BASE}/places/${slug}/world.json`;
}
export function tileBase(slug: string): string {
  return `${DATA_BASE}/places/${slug}/tiles`;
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
