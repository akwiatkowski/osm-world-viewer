/**
 * Shared instanced-card geometry for blade-like vegetation (grass, flowers,
 * weeds, reeds). One primitive, reused so the grass/reed builders don't each
 * re-derive it.
 */

import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

/**
 * Two crossed unit quads, base at y=0, top at y=1 (scaled per instance).
 * mergeGeometries keeps the PlaneGeometry UVs (v=0 at the base) so blade
 * textures map upright — no manual UV rebuild needed.
 */
export function crossedCardGeometry(): THREE.BufferGeometry {
  const a = new THREE.PlaneGeometry(1, 1);
  a.translate(0, 0.5, 0);
  const b = a.clone();
  b.rotateY(Math.PI / 2);
  return mergeGeometries([a, b]);
}
