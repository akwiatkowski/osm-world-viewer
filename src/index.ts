/**
 * World Viewer library — public API.
 *
 * Hosts create a viewer with `createWorldViewer({ canvas, source, modules })`
 * and optionally bind their own input / UI.
 */

export { createWorldViewer, type WorldViewer } from "./WorldViewer";

// Data seams
export {
  ManualWeatherDriver,
  type AgentFrame,
  type AgentSource,
  type AreaSource,
  type WeatherDriver,
} from "./data/source";

// Core area builders
export { buildBackdrop } from "./core/area/backdrop";
export { buildBuildings, type BuildingsResult } from "./core/area/buildings";
export { buildCemeteries } from "./core/area/cemeteries";
export { buildFences, type FencesResult } from "./core/area/fences";
export { buildLabels } from "./core/area/labels";
export { buildLandmarks } from "./core/area/landmarks";
export { buildLamps } from "./core/area/lamps";
export { buildPowerLines } from "./core/area/power";
export { buildRails } from "./core/area/rails";
export { buildReeds } from "./core/area/reeds";
export { buildRoads } from "./core/area/roads";
export { Terrain } from "./core/area/terrain";
export { buildVegetation, type VegetationResult } from "./core/area/vegetation";
export { buildWater } from "./core/area/water";

// Core atmosphere
export { DayNight } from "./core/atmosphere/sky";
export { SEASONS, seasonForDay, type Seasonal } from "./core/atmosphere/season";
export { Weather, type WeatherKind } from "./core/atmosphere/weather";
export { Wind } from "./core/atmosphere/wind";

// Core engine bits
export { buildColliderData, type Colliders } from "./core/colliders";
export { createPost, type LookMode } from "./core/post";
export { Hud, showError } from "./core/hud";

// Modules
export {
  createControlPanelModule,
  ControlPanel,
  type ControlPanelModuleOptions,
  type PanelBindings,
} from "./modules/controlPanelModule";
export { createFpsPlayerModule, Player, type FpsPlayerModuleOptions } from "./modules/fpsPlayerModule";
export { createProceduralTrafficModule } from "./modules/proceduralTrafficModule";
export { createTransitModule, type TransitModuleOptions } from "./modules/transitModule";
export { SchematicMap } from "./modules/minimapModule";

export type {
  QualitySettings,
  QualityState,
  TickCallback,
  ViewerContext,
  ViewerModule,
  WorldViewerOptions,
  WorldViewerState,
} from "./modules/module";

// Shared utilities
export * from "./geometry";
export * from "./routegraph";
export * from "./solar";
export * from "./textures";
export * from "./cards";
export * from "./tsl-helpers";

// WorldData types
export * from "./types";
