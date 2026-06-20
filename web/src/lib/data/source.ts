/**
 * Data seams for the world-viewer library.
 *
 * The library itself is renderer/geometry-only; these interfaces let a host
 * supply area data, agent positions, and weather without hard-wiring any
 * particular source (local manifest, geo-extractor, miasteczko.jl API, etc.).
 */

import type { WorldData } from "@world-viewer/types";
import type { WeatherKind } from "@world-viewer/core/atmosphere/weather";

/** Supplies one fully-prepared area (the old `WorldData` / `scene.json.gz`). */
export interface AreaSource {
  load(): Promise<WorldData>;
}

/** Source of moving agents (transit, pedestrians, etc.) for the live-API future. */
export interface AgentSource {
  /** Called once per frame. Returns routes/traces that modules consume. */
  update(dt: number, elapsed: number): AgentFrame;
}

/** One frame of agent data — initially empty, expanded when miasteczko.jl integration lands. */
export interface AgentFrame {
  routes: unknown[];
}

/** Pluggable weather controller. The bundled manual driver is user-selected; later drivers can feed real data. */
export interface WeatherDriver {
  readonly kind: WeatherKind;
  /** Switch to a specific weather state. */
  set(kind: WeatherKind): void;
  /** Cycle to the next state. */
  cycle(): void;
  /** Per-frame update (e.g. for interpolation from a data feed). */
  update(dt: number, elapsed: number): void;
}

/** Manual weather driver: mirrors the existing C-key / panel behavior. */
export class ManualWeatherDriver implements WeatherDriver {
  private _kind: WeatherKind = "clear";
  private readonly order: WeatherKind[] = ["clear", "rain", "snow"];

  get kind(): WeatherKind {
    return this._kind;
  }

  set(kind: WeatherKind): void {
    this._kind = kind;
  }

  cycle(): void {
    const idx = this.order.indexOf(this._kind);
    this._kind = this.order[(idx + 1) % this.order.length];
  }

  update(): void {
    // manual driver changes state only via set/cycle
  }
}
