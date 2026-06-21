/**
 * One shared wind state for the whole scene. The control panel sets a
 * direction and a base strength; a slow multi-sine gust modulates the
 * effective strength each frame. Vegetation sway, cloud + mist drift and
 * rain/snow slant all read this single state so the world moves coherently
 * (the trees lean the same way the clouds drift and the rain slants).
 */

import * as THREE from "three";

export class Wind {
  /**
   * Unit direction the wind blows TOWARD, in the world XZ plane
   * (x = east, y-component = south, matching +X/+Z world axes).
   */
  readonly dir = new THREE.Vector2(1, 0);
  /** Panel-set base strength, 0 (calm) … 1 (strong). */
  base = 0.4;
  /** Gust-modulated effective strength, refreshed each frame (~0 … 1.4). */
  strength = 0.4;

  private angle = 0; // radians, direction in the XZ plane

  /** Direction the wind blows toward, radians in the XZ plane. */
  setDirection(angleRad: number): void {
    this.angle = angleRad;
    this.dir.set(Math.cos(angleRad), Math.sin(angleRad));
  }
  get direction(): number {
    return this.angle;
  }

  setBase(v: number): void {
    this.base = THREE.MathUtils.clamp(v, 0, 1);
  }

  /** Refresh the gust-modulated strength. @param time elapsed seconds. */
  update(time: number): void {
    // Two detuned slow sines mapped to [0,1] — a lazy, irregular gusting.
    const g = 0.5 + 0.5 * (0.6 * Math.sin(time * 0.13) + 0.4 * Math.sin(time * 0.37 + 1.3));
    this.strength = this.base * (0.55 + 0.9 * g);
  }
}
