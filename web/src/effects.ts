/**
 * Postprocessing chain (pmndrs/postprocessing + n8ao):
 *   render -> N8AO (screen-space ambient occlusion)
 *          -> SMAA + bloom + vignette + ACES tone mapping in one EffectPass.
 *
 * HalfFloat buffers keep HDR alive so bloom can pick out emissive windows
 * and lamps above the 1.0 luminance threshold.
 */

import * as THREE from "three";
import { BloomEffect, EffectComposer, EffectPass, RenderPass, SMAAEffect, ToneMappingEffect, ToneMappingMode, VignetteEffect } from "postprocessing";
import { N8AOPostPass } from "n8ao";

export function createComposer(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera): EffectComposer {
  const composer = new EffectComposer(renderer, { frameBufferType: THREE.HalfFloatType });
  composer.addPass(new RenderPass(scene, camera));

  const w = renderer.domElement.width;
  const h = renderer.domElement.height;
  const n8ao = new N8AOPostPass(scene, camera, w, h);
  // Full-res AO: half-res mode blits depth in a way WebGL rejects when the
  // composer's input/output share a depth attachment (GL_INVALID_OPERATION
  // spam). M4-class GPUs handle full-res fine; revisit if perf needs it.
  n8ao.configuration.halfRes = false;
  n8ao.configuration.aoRadius = 2.5;
  n8ao.configuration.distanceFalloff = 4.0;
  n8ao.configuration.intensity = 3.0;
  composer.addPass(n8ao);

  const bloom = new BloomEffect({
    mipmapBlur: true,
    intensity: 0.55,
    luminanceThreshold: 1.0,
    luminanceSmoothing: 0.2,
  });
  const vignette = new VignetteEffect({ darkness: 0.45, offset: 0.28 });
  const toneMapping = new ToneMappingEffect({ mode: ToneMappingMode.ACES_FILMIC });
  composer.addPass(new EffectPass(camera, new SMAAEffect(), bloom, vignette, toneMapping));

  return composer;
}
