/**
 * Postprocessing chain (pmndrs/postprocessing + n8ao):
 *   render -> N8AO (screen-space ambient occlusion)
 *          -> SMAA + god rays + bloom + color grade + vignette + ACES tone
 *             mapping in one EffectPass.
 *
 * HalfFloat buffers keep HDR alive so bloom can pick out emissive windows
 * and lamps above the 1.0 luminance threshold.
 */

import * as THREE from "three";
import {
  BloomEffect,
  Effect,
  EffectComposer,
  EffectPass,
  GodRaysEffect,
  RenderPass,
  SMAAEffect,
  ToneMappingEffect,
  ToneMappingMode,
  VignetteEffect,
} from "postprocessing";
import { N8AOPostPass } from "n8ao";

/**
 * Time-of-day color grade: a warm/cool channel tint plus a gentle saturation
 * lift, applied before tone mapping. `warmth` 0 = cool (night), 0.5 = neutral,
 * 1 = warm (golden hour).
 */
const COLOR_GRADE_FRAG = `
uniform float uWarmth;
void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec3 c = inputColor.rgb;
  vec3 warm = vec3(1.06, 1.00, 0.92);
  vec3 cool = vec3(0.94, 0.99, 1.08);
  c *= mix(cool, warm, uWarmth);
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  c = mix(vec3(l), c, 1.08); // mild saturation boost
  outputColor = vec4(c, inputColor.a);
}`;

class ColorGradeEffect extends Effect {
  constructor() {
    super("ColorGrade", COLOR_GRADE_FRAG, { uniforms: new Map([["uWarmth", new THREE.Uniform(0.5)]]) });
  }
  set warmth(v: number) {
    (this.uniforms.get("uWarmth") as THREE.Uniform).value = v;
  }
}

export interface Composer {
  composer: EffectComposer;
  /** Per-frame color-grade warmth (0 cool … 1 warm). */
  setGrade(warmth: number): void;
}

export function createComposer(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.PerspectiveCamera,
  sunMesh: THREE.Mesh,
): Composer {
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

  // Volumetric sun shafts radiating from the sun disc, occluded by the world.
  const godRays = new GodRaysEffect(camera, sunMesh, {
    density: 0.88,
    decay: 0.9,
    weight: 0.3,
    exposure: 0.32,
    samples: 60,
    clampMax: 0.9,
    blur: true,
  });

  const bloom = new BloomEffect({
    mipmapBlur: true,
    intensity: 0.55,
    luminanceThreshold: 1.0,
    luminanceSmoothing: 0.2,
  });
  const colorGrade = new ColorGradeEffect();
  const vignette = new VignetteEffect({ darkness: 0.45, offset: 0.28 });
  const toneMapping = new ToneMappingEffect({ mode: ToneMappingMode.ACES_FILMIC });
  composer.addPass(new EffectPass(camera, new SMAAEffect(), godRays, bloom, colorGrade, vignette, toneMapping));

  return {
    composer,
    setGrade(warmth: number) {
      colorGrade.warmth = warmth;
    },
  };
}
