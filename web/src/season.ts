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
