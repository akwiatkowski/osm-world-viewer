/**
 * Distant terrain backdrop: a coarse, wide heightfield ringing the detailed
 * tile so the horizon reads as continuous receding land instead of a hard
 * edge into the void. The central region (under the detailed tile) is left
 * out — the fine terrain fills it — with a small overlap so the seam tucks
 * under the tile. The scene fog (aerial perspective) fades the far edge into
 * the sky, which is why the backdrop only ships alongside that haze.
 */

import * as THREE from "three";
import type { BackdropData } from "@world-viewer/types";

// Lowland green → upland tan, muted and slightly dark so it sits behind the
// crisp foreground and reads as hazed distance.
const LOW = new THREE.Color(0.30, 0.37, 0.24);
const HIGH = new THREE.Color(0.46, 0.42, 0.32);

/**
 * @param data      coarse heightfield from the extractor
 * @param innerHalf half-size (m) of the detailed tile to leave a hole for
 */
export function buildBackdrop(data: BackdropData, innerHalf: number): THREE.Mesh {
  const { cols, rows, resolution, halfExtent, heights } = data;
  const h = (i: number, j: number): number => heights[i * cols + j];
  const px = (j: number): number => -halfExtent + j * resolution;
  const pz = (i: number): number => -halfExtent + i * resolution;

  // Skip cells whose center sits inside the detailed tile (minus one cell of
  // overlap so the fine tile always overdraws the seam).
  const keepFrom = innerHalf - resolution;
  const inside = (cx: number, cz: number): boolean => Math.abs(cx) < keepFrom && Math.abs(cz) < keepFrom;

  const positions: number[] = [];
  const colors: number[] = [];
  const c = new THREE.Color();
  const pushVert = (j: number, i: number): void => {
    const y = h(i, j);
    positions.push(px(j), y, pz(i));
    c.copy(LOW).lerp(HIGH, THREE.MathUtils.smoothstep(y, -5, 35));
    colors.push(c.r, c.g, c.b);
  };

  for (let i = 0; i < rows - 1; i++) {
    for (let j = 0; j < cols - 1; j++) {
      const cx = px(j) + resolution * 0.5;
      const cz = pz(i) + resolution * 0.5;
      if (inside(cx, cz)) continue;
      // CCW-from-above winding -> +Y normals (see terrain triangulation).
      pushVert(j, i); pushVert(j, i + 1); pushVert(j + 1, i);
      pushVert(j, i + 1); pushVert(j + 1, i + 1); pushVert(j + 1, i);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geo.computeVertexNormals();

  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "backdrop";
  // No shadow work — it's distant filler; keep it cheap.
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  // Render after the opaque world so it never fights the detailed tile at the seam.
  mesh.renderOrder = 1;
  return mesh;
}
