/**
 * Season model: one place that maps each season to (a) the representative
 * day-of-year that drives the solar declination in sky.ts and (b) the
 * appearance parameters that terrain, vegetation and water read to repaint
 * nature. Switching seasons at runtime only nudges material colors and a
 * snow uniform — no geometry is rebuilt, so the N key is instant.
 */

import * as THREE from "three";

export interface SeasonAppearance {
  /** Display name (also the ?season= URL value). */
  name: string;
  /**
   * Representative day of year (1–365) for the solar declination. Solstices
   * (172 / 355) and the rough mid-points of spring/autumn give a sun path
   * that visibly differs between seasons at Polish latitudes.
   */
  dayOfYear: number;
  /** Ground + canopy snow coverage, 0 (none) … 1 (full winter cover). */
  snow: number;
  /** Multiplicative tint laid over the ground texture (1,1,1 = neutral). */
  groundTint: THREE.Color;
  /** Deciduous canopy base color. Conifers stay evergreen year-round. */
  deciduousColor: THREE.Color;
  /** Grass tuft base color. */
  grassColor: THREE.Color;
  /** Hide grass tufts entirely — buried under snow in winter. */
  grassHidden: boolean;
}

/** A subsystem that repaints itself for the season (terrain, vegetation, …). */
export interface Seasonal {
  setSeason(s: SeasonAppearance): void;
}

/**
 * Colors chosen for central-European (Polish lowland) seasons:
 * - autumn skews to the yellow-orange of birch and maple, with a warm,
 *   leaf-litter ground tint;
 * - winter buries everything under snow, drops grass, and leaves only the
 *   evergreen conifers green (deciduous canopies go bare-brown under snow);
 * - spring is the fresh, light, high-chroma green of new growth;
 * - summer is the established deep green (the original look).
 */
export const SEASONS: SeasonAppearance[] = [
  {
    name: "summer",
    dayOfYear: 172, // June 21, summer solstice
    snow: 0,
    groundTint: new THREE.Color(1, 1, 1),
    deciduousColor: new THREE.Color(0x4e7a3a),
    grassColor: new THREE.Color(0x93b35e),
    grassHidden: false,
  },
  {
    name: "autumn",
    dayOfYear: 288, // mid-October — peak leaf color in Poland
    snow: 0,
    groundTint: new THREE.Color(1.06, 0.96, 0.82),
    deciduousColor: new THREE.Color(0xc2691f),
    grassColor: new THREE.Color(0xa79341),
    grassHidden: false,
  },
  {
    name: "winter",
    dayOfYear: 355, // Dec 21, winter solstice
    snow: 1,
    groundTint: new THREE.Color(0.92, 0.94, 0.98),
    deciduousColor: new THREE.Color(0x7d6b50),
    grassColor: new THREE.Color(0x9a9a86),
    grassHidden: true,
  },
  {
    name: "spring",
    dayOfYear: 105, // mid-April — fresh foliage
    snow: 0,
    groundTint: new THREE.Color(0.97, 1.03, 0.94),
    deciduousColor: new THREE.Color(0x6fae4a),
    grassColor: new THREE.Color(0x88c75a),
    grassHidden: false,
  },
];

/**
 * Blend the continuous nature parameters between the two seasons that bracket
 * a given day of the year, so dragging the control-panel date scrubs foliage
 * smoothly instead of snapping at the four keyframes. The year is circular —
 * winter (day 355) wraps forward to spring (day 105) across New Year.
 *
 * The discrete fields can't lerp: `name` snaps to the nearer season (drives
 * name-keyed effects like blossom/reeds), and `grassHidden` follows the
 * blended snow cover. `dayOfYear` is the exact requested day so the sun path
 * matches the date precisely.
 */
export function seasonForDay(dayOfYear: number): SeasonAppearance {
  const sorted = [...SEASONS].sort((a, b) => a.dayOfYear - b.dayOfYear);
  const n = sorted.length;
  const d = (((Math.round(dayOfYear) - 1) % 365) + 365) % 365 + 1; // 1..365

  // Walk to the last keyframe at or before d; its successor (wrapping past
  // New Year, +365) is the upper bracket. Days before the first keyframe fall
  // through to the wrapped winter->spring segment.
  let lo = sorted[n - 1];
  let loDay = lo.dayOfYear - 365;
  let hi = sorted[0];
  let hiDay = hi.dayOfYear;
  for (let i = 0; i < n; i++) {
    if (sorted[i].dayOfYear <= d) {
      lo = sorted[i];
      loDay = sorted[i].dayOfYear;
      hi = i + 1 < n ? sorted[i + 1] : sorted[0];
      hiDay = i + 1 < n ? sorted[i + 1].dayOfYear : sorted[0].dayOfYear + 365;
    }
  }

  const t = (d - loDay) / (hiDay - loDay);
  const snow = THREE.MathUtils.lerp(lo.snow, hi.snow, t);
  return {
    name: (t < 0.5 ? lo : hi).name,
    dayOfYear: d,
    snow,
    groundTint: lo.groundTint.clone().lerp(hi.groundTint, t),
    deciduousColor: lo.deciduousColor.clone().lerp(hi.deciduousColor, t),
    grassColor: lo.grassColor.clone().lerp(hi.grassColor, t),
    grassHidden: snow > 0.5,
  };
}
