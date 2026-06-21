/**
 * Sanitise loaded world data before building the scene.
 *
 * Real-world OSM-derived datasets sometimes contain long, paper-thin polygons
 * caused by extraction/Clipping bugs. They render as ugly rods or slivers.
 * We drop these heuristically while preserving legitimate elongated features
 * (wide rivers, long forest strips) that have a healthy fill ratio.
 */

import { isSliverPolygon } from "@world-viewer/geometry";
import type { Vec2, WorldData } from "@world-viewer/types";

const SILVER_MAX_ASPECT = 20;
const SLIVER_MIN_FILL = 0.08;

function keepPolygon(poly: Vec2[]): boolean {
  return !isSliverPolygon(poly, SILVER_MAX_ASPECT, SLIVER_MIN_FILL);
}

/** Return a shallow clone of `world` with sliver polygons removed. */
export function sanitiseWorld(world: WorldData): WorldData {
  return {
    ...world,
    forests: world.forests.filter(keepPolygon),
    grass: world.grass.filter(keepPolygon),
    scrub: world.scrub?.filter(keepPolygon),
    orchards: world.orchards?.filter(keepPolygon),
    vineyards: world.vineyards?.filter(keepPolygon),
    cemeteries: world.cemeteries?.filter(keepPolygon),
    farmland: world.farmland.filter(keepPolygon),
    water: world.water.filter(keepPolygon),
    wetlands: world.wetlands.filter(keepPolygon),
  };
}
