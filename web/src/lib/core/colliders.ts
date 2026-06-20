/**
 * Collider-data generation: pure geometry buffers derived from the area.
 *
 * The library itself does NOT depend on Rapier; it only produces the data a
 * physics consumer (e.g. the FPS-player module) needs to create colliders.
 */

import type { WorldData } from "@world-viewer/types";
import type { Terrain } from "@world-viewer/core/area/terrain";
import type { BuildingsResult } from "@world-viewer/core/area/buildings";
import type { VegetationResult } from "@world-viewer/core/area/vegetation";
import type { FencesResult } from "@world-viewer/core/area/fences";

/** Everything a physics backend needs to build static colliders for an area. */
export interface Colliders {
  terrain: { vertices: Float32Array; indices: Uint32Array };
  buildings: { vertices: Float32Array; indices: Uint32Array };
  trees: number[]; // [x, y, z, radius, height] stride 5
  fences: { vertices: Float32Array; indices: Uint32Array };
}

export interface ColliderInputs {
  world: WorldData;
  terrain: Terrain;
  buildings: BuildingsResult;
  vegetation: VegetationResult;
  fences: FencesResult;
}

export function buildColliderData({ terrain, buildings, vegetation, fences }: ColliderInputs): Colliders {
  return {
    terrain: terrain.colliderData(),
    buildings: { vertices: buildings.colliderVertices, indices: buildings.colliderIndices },
    trees: vegetation.treeColliders,
    fences: { vertices: fences.colliderVertices, indices: fences.colliderIndices },
  };
}
