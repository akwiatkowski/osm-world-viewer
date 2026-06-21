/**
 * man_made vertical landmarks (water towers, silos, chimneys, masts, tanks) and
 * historic wayside POIs (shrines, crosses), built as simple shared-material
 * geometry. Landmarks are few, so each is its own mesh (no instancing); materials
 * are shared per look to keep draw calls down.
 */

import * as THREE from "three";
import type { WorldData } from "@world-viewer/types";

export function buildLandmarks(world: WorldData, heightAt: (x: number, z: number) => number): THREE.Group {
  const group = new THREE.Group();
  group.name = "landmarks";
  const marks = world.landmarks ?? [];
  if (marks.length === 0) return group;

  // Shared materials.
  const metal = new THREE.MeshStandardMaterial({ color: 0xb8bcc0, roughness: 0.55, metalness: 0.6 });
  const brick = new THREE.MeshStandardMaterial({ color: 0x9c5b46, roughness: 0.9 });
  const lattice = new THREE.MeshStandardMaterial({ color: 0x6b6f73, roughness: 0.7, metalness: 0.5 });
  const stone = new THREE.MeshStandardMaterial({ color: 0xcfc9bd, roughness: 0.9 });
  const wood = new THREE.MeshStandardMaterial({ color: 0x5a4632, roughness: 0.9 });
  const tile = new THREE.MeshStandardMaterial({ color: 0x8a4030, roughness: 0.85 });

  const add = (mesh: THREE.Mesh, x: number, y: number, z: number): void => {
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  };

  for (const { x, z, kind } of marks) {
    const g = heightAt(x, z);
    switch (kind) {
      case "water_tower": {
        // Slender shaft + a wider tank near the top.
        add(new THREE.Mesh(new THREE.CylinderGeometry(0.9, 1.1, 11, 12), metal), x, g + 5.5, z);
        add(new THREE.Mesh(new THREE.CylinderGeometry(2.4, 2.4, 3.2, 14), metal), x, g + 12.5, z);
        break;
      }
      case "silo":
      case "storage_tank": {
        const h = kind === "silo" ? 9 : 5;
        const r = kind === "silo" ? 1.8 : 3;
        add(new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, 16), metal), x, g + h / 2, z);
        break;
      }
      case "chimney": {
        // Tall tapering brick stack.
        add(new THREE.Mesh(new THREE.CylinderGeometry(0.7, 1.3, 24, 12), brick), x, g + 12, z);
        break;
      }
      case "mast":
      case "tower":
      case "communications_tower": {
        // A thin tapering lattice-ish pylon (box, cheap).
        add(new THREE.Mesh(new THREE.CylinderGeometry(0.5, 1.4, 34, 6), lattice), x, g + 17, z);
        break;
      }
      case "wayside_shrine": {
        // A little chapel: a box body with a pitched (cone) roof.
        add(new THREE.Mesh(new THREE.BoxGeometry(1.1, 2.2, 0.9), stone), x, g + 1.1, z);
        add(new THREE.Mesh(new THREE.ConeGeometry(0.95, 0.7, 4), tile), x, g + 2.55, z);
        break;
      }
      case "wayside_cross": {
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.16, 3, 0.16), wood);
        add(post, x, g + 1.5, z);
        const arm = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.16, 0.16), wood);
        add(arm, x, g + 2.4, z);
        break;
      }
      default:
        break;
    }
  }

  return group;
}
