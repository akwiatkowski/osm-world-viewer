/**
 * Module seam: optional subsystems plug into the world viewer via a shared
 * context. This lets the survival-defence host omit the FPS player + traffic,
 * while the miasteczko.jl preview host can add microsim-transit modules.
 */

import type * as THREE from "three";
import type { WebGPURenderer } from "three/webgpu";
import type { WorldData } from "@world-viewer/types";
import type { AreaSource } from "@world-viewer/data/source";
import type { Colliders } from "@world-viewer/core/colliders";
import type { DayNight } from "@world-viewer/core/atmosphere/sky";
import type { Weather } from "@world-viewer/core/atmosphere/weather";
import type { Wind } from "@world-viewer/core/atmosphere/wind";
import type { LookMode } from "@world-viewer/core/post";
import type { Hud } from "@world-viewer/core/hud";
import type { Player } from "@world-viewer/modules/fpsPlayerModule";

/** Mutable world-viewer state that modules may read; the host and UI modules mutate. */
export interface WorldViewerState {
  hours: number;
  dayOfYear: number;
  timeSpeed: number;
  paused: boolean;
  look: LookMode;
  weather: "clear" | "rain" | "snow";
  labelsVisible: boolean;
  powerLinesVisible: boolean;
  bordersVisible: boolean;
  trafficEnabled: boolean;
  windDirection: number;
  windBase: number;
  fogScale: number;
  cloudShadows: boolean;
  adaptive: boolean;
  /** Human-readable season, updated by the core when dayOfYear changes. */
  seasonName: string;
}

/** Context passed to every module. Modules may read freely; mutation should be via exposed methods. */
export interface ViewerContext {
  world: WorldData;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: WebGPURenderer;
  heightAt: (x: number, z: number) => number;
  dayNight: DayNight;
  weather: Weather;
  wind: Wind;
  colliders: Colliders;
  /** Set by the FPS-player module when present. Other modules can use it for teleport, input, etc. */
  player?: Player;
  /** Mutable core state. Modules may read; UI modules mutate via user input. */
  state: WorldViewerState;
  /** Quality/read-only GPU knobs. */
  quality: QualityState;
  /** FPS readout — modules may read for panels. */
  hud: Hud;
  /** Register a per-frame callback (called after all module.update hooks). */
  onTick: (cb: TickCallback) => void;
  /** Request a supersampled still capture. */
  captureStill: () => Promise<void>;
  /**
   * Queue a GPU-resource mutation to run at a frame-safe point.
   * Required on WebGPU: resizing the renderer / reallocating shadow maps while
   * a frame submit is in flight destroys the device.
   */
  queueGpuOp: (op: () => void) => void;
}

export type TickCallback = (dt: number, elapsed: number) => void;

export interface ViewerModule {
  /** Unique id for debugging / ordering. */
  readonly name: string;
  /** One-time setup. Use this to add objects to the scene and register callbacks. */
  init?(ctx: ViewerContext): void | Promise<void>;
  /** Called every frame before render. */
  update?(ctx: ViewerContext, dt: number, elapsed: number): void;
  /** Called when the viewer is torn down. */
  dispose?(): void;
}

/** Quality/runtime knobs exposed to the host and adaptive ladder. */
export interface QualitySettings {
  dpr: number;
  ao: boolean;
  bloom: number;
  mist: boolean;
  cloudShadows: boolean;
  shadow: number;
  fogScale: number;
  adaptive: boolean;
}

/** Quality state tracked by the core (mirrors panel knobs). */
export interface QualityState {
  dpr: number;
  ao: boolean;
  bloom: number;
  mist: boolean;
  shadow: number;
}

export interface WorldViewerOptions {
  canvas: HTMLCanvasElement;
  source: AreaSource;
  modules?: ViewerModule[];
  initial?: {
    hours?: number;
    dayOfYear?: number;
    /** Season name used to pick a representative dayOfYear when dayOfYear is omitted. */
    season?: string;
    timeSpeed?: number;
    look?: LookMode;
    weather?: "clear" | "rain" | "snow";
    windDirection?: number;
  };
  quality?: Partial<QualitySettings>;
}
