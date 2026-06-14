/**
 * WebGPU node post-processing (ADR-12 Phase 3 — replaces the WebGL pmndrs
 * EffectComposer). A scene pass feeds: additive bloom (emissive windows/lamps
 * glow at night) -> split-tone/saturation/contrast color grade (in linear HDR,
 * before tone mapping — same order as the old chain) -> radial vignette. ACES
 * tone mapping + output color space are applied by PostProcessing itself
 * (outputColorTransform, driven by renderer.toneMapping = ACES).
 *
 * AO is a GTAO node reading the MRT normal+depth output. God rays were DROPPED
 * in the migration (no WebGPU node equivalent; ADR-12).
 */

import { PostProcessing, WebGPURenderer } from "three/webgpu";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { ao } from "three/addons/tsl/display/GTAONode.js";
import { float, mix, mrt, output, pass, smoothstep, transformedNormalView, uniform, uv, vec2, vec3 } from "three/tsl";
import type * as THREE from "three";

/** Look presets — the panel-selectable grade (G key cycles). The warm-light /
 *  blue-shadow split is produced by the LIGHTING; this only seasons it. */
export type LookMode = "physical" | "cinematic" | "saturated";

interface LookPreset {
  saturation: number;
  contrast: number;
  split: number;
}

const LOOKS: Record<LookMode, LookPreset> = {
  physical: { saturation: 1.06, contrast: 1.0, split: 0.05 },
  cinematic: { saturation: 1.12, contrast: 1.06, split: 0.2 },
  saturated: { saturation: 1.32, contrast: 1.11, split: 0.16 },
};

export interface Post {
  post: PostProcessing;
  /** Select the color-grade look preset. */
  setLook(mode: LookMode): void;
  /** Toggle ambient occlusion (GTAO). */
  setAO(enabled: boolean): void;
  /** Bloom strength, 0 = off. */
  setBloom(intensity: number): void;
  /** Resize internal post buffers (bloom). */
  setSize(width: number, height: number): void;
}

export function createPost(renderer: WebGPURenderer, scene: THREE.Scene, camera: THREE.Camera): Post {
  // Scene pass with an MRT normal output so GTAO can read view normals + depth.
  const scenePass = pass(scene, camera);
  scenePass.setMRT(mrt({ output, normal: transformedNormalView }));
  const sceneColor = scenePass.getTextureNode("output");
  const sceneNormal = scenePass.getTextureNode("normal");
  const sceneDepth = scenePass.getTextureNode("depth");

  // GTAO ambient occlusion (replaces the WebGL n8ao). The AO factor multiplies
  // the scene before bloom — contact-shadow darkening in crevices/under eaves.
  const aoNode = ao(sceneDepth, sceneNormal, camera);
  const uAo = uniform(1); // setAO toggles this (1 = on, 0 = off)
  const aoFactor = mix(float(1.0), aoNode.getTextureNode().r, uAo);
  const occluded = sceneColor.mul(aoFactor);

  // Bloom: threshold 1.0 means only HDR>1 (emissive windows/lamps) blooms.
  // strength/radius match the old pmndrs bloom (intensity 0.55).
  const bloomPass = bloom(occluded, 0.55, 0.4, 1.0);

  // Color-grade uniforms (mutated by setLook).
  const uSat = uniform(LOOKS.physical.saturation);
  const uContrast = uniform(LOOKS.physical.contrast);
  const uSplit = uniform(LOOKS.physical.split);

  const LUMA = vec3(0.2126, 0.7152, 0.0722);
  const SHADOW_TINT = vec3(0.84, 0.95, 1.18); // cool blue
  const HIGH_TINT = vec3(1.14, 1.02, 0.82); // warm gold

  // Scene + additive bloom, then the grade — all in linear HDR before ACES.
  const lit = occluded.add(bloomPass).rgb;
  // Split-tone: lerp shadow->highlight tint by luminance, scaled by uSplit.
  const tint = mix(SHADOW_TINT, HIGH_TINT, smoothstep(0.0, 0.6, lit.dot(LUMA)));
  const split = lit.mul(mix(vec3(1.0), tint, uSplit));
  // Saturation around luminance.
  const sat = mix(vec3(split.dot(LUMA)), split, uSat);
  // Gentle contrast S-curve about middle grey; clamp so radiance stays >= 0.
  const graded = sat.sub(0.18).mul(uContrast).add(0.18).max(0.0);

  // Vignette: radial edge darkening (matches old darkness 0.45 / offset 0.28).
  const dist = uv().sub(vec2(0.5, 0.5)).length();
  const vignette = float(1.0).sub(smoothstep(0.28, 0.75, dist).mul(0.45));

  const post = new PostProcessing(renderer, graded.mul(vignette));

  return {
    post,
    setLook(mode: LookMode) {
      uSat.value = LOOKS[mode].saturation;
      uContrast.value = LOOKS[mode].contrast;
      uSplit.value = LOOKS[mode].split;
    },
    setAO(enabled: boolean) {
      uAo.value = enabled ? 1 : 0;
    },
    setBloom(intensity: number) {
      bloomPass.strength.value = intensity;
    },
    setSize(width: number, height: number) {
      // The post nodes' setSize touches per-pass buffers (bloom's per-mip blur
      // materials, the AO targets) that only exist AFTER the chain's first render
      // builds them via setup(). A resize that lands before then throws — guard
      // it as a safe no-op; the chain sizes itself to the renderer on first render.
      try {
        bloomPass.setSize(width, height);
        aoNode.setSize(width, height);
      } catch {
        /* post chain not built yet (pre-first-render) — size applied on first render */
      }
    },
  };
}
