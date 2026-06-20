/**
 * Shared TSL node helpers reused across the WebGPU node materials (terrain,
 * buildings, …). Keeps the few genuinely-identical node fragments in one place.
 */

import { float, floor, Fn, fract, mix, sin, texture, uv, vec2 } from "three/tsl";
import type { Node, ShaderNodeObject } from "three/tsl";
import type * as THREE from "three";

/**
 * Sample `map` with UVs scaled by the texture's own repeat, returning .rgb.
 * Node `texture()` does NOT apply the material's texture matrix, so the repeat
 * has to be folded into the UVs by hand — this is that, in one place.
 */
export function sampleScaled(map: THREE.Texture) {
  const rep = map.repeat;
  return texture(map, uv().mul(vec2(rep.x, rep.y))).rgb;
}

/** Cheap value-noise hash. */
const csHash = Fn(([p]: [ShaderNodeObject<Node>]) => fract(sin(p.dot(vec2(127.1, 311.7))).mul(43758.5453)));

/**
 * Cheap 2-octave value noise (ported verbatim from the old GLSL ground patch so
 * the anti-tiling / forest-floor / cloud-shadow look is unchanged). Hash +
 * bilinear interpolation with a smoothstep fade.
 */
export const csNoise = Fn(([p]: [ShaderNodeObject<Node>]) => {
  const i = floor(p);
  const f = fract(p);
  const u = f.mul(f).mul(float(3.0).sub(f.mul(2.0))); // f*f*(3-2f)
  const a = csHash(i);
  const b = csHash(i.add(vec2(1, 0)));
  const c = csHash(i.add(vec2(0, 1)));
  const d = csHash(i.add(vec2(1, 1)));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
});
