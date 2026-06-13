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
 * Look presets — the panel-selectable grade. The warm-light / blue-shadow
 * SPLIT is produced by the lighting (sky.ts: warm sun + saturated blue
 * sky-fill), NOT here; this pass only seasons it: split-toning that nudges
 * shadows cooler and highlights warmer by luminance, a saturation lift, and a
 * gentle contrast S-curve. Three presets from honest to postcard.
 */
export type LookMode = "physical" | "cinematic" | "saturated";

interface LookPreset {
  /** 1 = no change; >1 boosts chroma. */
  saturation: number;
  /** 1 = no change; >1 steepens the mid contrast. */
  contrast: number;
  /** 0 = off; how hard shadows pull blue / highlights pull gold. */
  split: number;
}

const LOOKS: Record<LookMode, LookPreset> = {
  // Honest: trust the lighting, barely touch it.
  physical: { saturation: 1.06, contrast: 1.0, split: 0.05 },
  // Film: teal-and-orange split + a touch of contrast.
  cinematic: { saturation: 1.12, contrast: 1.06, split: 0.2 },
  // Velvia postcard: punchy chroma + contrast, strong but balanced split.
  saturated: { saturation: 1.32, contrast: 1.11, split: 0.16 },
};

/**
 * Runs in HDR-linear, before ACES tone mapping. Split-tone targets are fixed;
 * `uSplit` scales how far we travel toward them. Contrast pivots around middle
 * grey (~0.18 linear) and clamps so it never produces negative radiance.
 */
const COLOR_GRADE_FRAG = `
uniform float uSaturation;
uniform float uContrast;
uniform float uSplit;
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
const vec3 SHADOW_TINT = vec3(0.84, 0.95, 1.18); // cool blue
const vec3 HIGH_TINT   = vec3(1.14, 1.02, 0.82); // warm gold
void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec3 c = inputColor.rgb;

  // Split-tone: lerp shadow->highlight tint by luminance, apply scaled.
  float l = dot(c, LUMA);
  vec3 tint = mix(SHADOW_TINT, HIGH_TINT, smoothstep(0.0, 0.6, l));
  c *= mix(vec3(1.0), tint, uSplit);

  // Saturation around luminance.
  float g = dot(c, LUMA);
  c = mix(vec3(g), c, uSaturation);

  // Gentle contrast S-curve about middle grey.
  c = max(vec3(0.0), (c - 0.18) * uContrast + 0.18);

  outputColor = vec4(c, inputColor.a);
}`;

class ColorGradeEffect extends Effect {
  constructor() {
    super("ColorGrade", COLOR_GRADE_FRAG, {
      uniforms: new Map<string, THREE.Uniform>([
        ["uSaturation", new THREE.Uniform(LOOKS.physical.saturation)],
        ["uContrast", new THREE.Uniform(LOOKS.physical.contrast)],
        ["uSplit", new THREE.Uniform(LOOKS.physical.split)],
      ]),
    });
  }
  setLook(mode: LookMode): void {
    const p = LOOKS[mode];
    (this.uniforms.get("uSaturation") as THREE.Uniform).value = p.saturation;
    (this.uniforms.get("uContrast") as THREE.Uniform).value = p.contrast;
    (this.uniforms.get("uSplit") as THREE.Uniform).value = p.split;
  }
}

export interface Composer {
  composer: EffectComposer;
  /** Select the color-grade look preset. */
  setLook(mode: LookMode): void;
  /** Toggle screen-space ambient occlusion (the heaviest pass). */
  setAO(enabled: boolean): void;
  /** Bloom strength, 0 = off. */
  setBloom(intensity: number): void;
  /** Toggle the volumetric god-ray shafts. */
  setGodRays(enabled: boolean): void;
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
    setLook(mode: LookMode) {
      colorGrade.setLook(mode);
    },
    setAO(enabled: boolean) {
      n8ao.enabled = enabled;
    },
    setBloom(intensity: number) {
      bloom.intensity = intensity;
    },
    setGodRays(enabled: boolean) {
      // Effects can't be removed from a live EffectPass; fading the blend
      // opacity to 0 disables the shafts without a shader recompile.
      godRays.blendMode.opacity.value = enabled ? 1 : 0;
    },
  };
}
