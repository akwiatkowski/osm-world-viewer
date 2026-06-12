/**
 * n8ao ships no TypeScript types — minimal declaration for the pieces we use.
 * https://github.com/N8python/n8ao
 */
declare module "n8ao" {
  import type { Camera, Scene } from "three";
  import { Pass } from "postprocessing";

  export class N8AOPostPass extends Pass {
    constructor(scene: Scene, camera: Camera, width?: number, height?: number);
    configuration: {
      aoRadius: number;
      distanceFalloff: number;
      intensity: number;
      halfRes: boolean;
      color: unknown;
      aoSamples: number;
      denoiseSamples: number;
      denoiseRadius: number;
    };
  }
}
