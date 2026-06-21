/**
 * Weather: clear / rain / snow. Particles live in a box that follows the
 * camera and wrap around its edges — a few thousand points read as a
 * full-world downpour. The overcast factor feeds DayNight (cloud dimming,
 * fog) so the whole scene reacts, not just the particles.
 */

import * as THREE from "three";
import { makeRng } from "@world-viewer/geometry";
import { particleTexture } from "@world-viewer/textures";

export type WeatherKind = "clear" | "rain" | "snow";

const BOX = 36; // half-extent of the particle volume around the camera
const RAIN_COUNT = 5000;
const SNOW_COUNT = 2600;

export class Weather {
  kind: WeatherKind = "clear";
  /** 0..1, ramps smoothly so the sky doesn't snap when toggling. */
  overcast = 0;

  private readonly rain: THREE.Points;
  private readonly snow: THREE.Points;
  private readonly rainVel: Float32Array;
  private readonly snowPhase: Float32Array;
  private readonly lastCam = new THREE.Vector3(NaN, NaN, NaN);

  constructor(scene: THREE.Scene) {
    const rng = makeRng(99);
    const tex = particleTexture();

    const makePoints = (count: number, size: number, color: number, opacity: number): THREE.Points => {
      const pos = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        pos[i * 3] = (rng() * 2 - 1) * BOX;
        pos[i * 3 + 1] = rng() * BOX;
        pos[i * 3 + 2] = (rng() * 2 - 1) * BOX;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      const mat = new THREE.PointsMaterial({
        color,
        size,
        map: tex,
        transparent: true,
        opacity,
        depthWrite: false,
      });
      const points = new THREE.Points(geo, mat);
      points.frustumCulled = false;
      points.visible = false;
      return points;
    };

    // Rain: small fast drops; size must stay visible at a few meters.
    this.rain = makePoints(RAIN_COUNT, 0.16, 0xa8c0d8, 0.7);
    this.snow = makePoints(SNOW_COUNT, 0.26, 0xffffff, 0.9);
    this.rainVel = new Float32Array(RAIN_COUNT);
    for (let i = 0; i < RAIN_COUNT; i++) this.rainVel[i] = 14 + rng() * 8;
    this.snowPhase = new Float32Array(SNOW_COUNT);
    for (let i = 0; i < SNOW_COUNT; i++) this.snowPhase[i] = rng() * Math.PI * 2;

    scene.add(this.rain, this.snow);
  }

  cycle(): WeatherKind {
    this.set(this.kind === "clear" ? "rain" : this.kind === "rain" ? "snow" : "clear");
    return this.kind;
  }

  /** @param immediate skip the overcast ramp (debug/URL-param starts). */
  set(kind: WeatherKind, immediate = false): void {
    this.kind = kind;
    this.rain.visible = kind === "rain";
    this.snow.visible = kind === "snow";
    if (immediate) this.overcast = kind === "clear" ? 0 : kind === "rain" ? 1 : 0.8;
  }

  update(dt: number, time: number, cameraPos: THREE.Vector3, windDir: THREE.Vector2, windStrength: number): void {
    const target = this.kind === "clear" ? 0 : this.kind === "rain" ? 1 : 0.8;
    // Lateral fall speed (m/s) from the shared wind: heavy slant on rain,
    // a gentle nudge on tumbling snow.
    const rainSlantX = windDir.x * windStrength * 9;
    const rainSlantZ = windDir.y * windStrength * 9;
    const snowDriftX = windDir.x * windStrength * 2.2;
    const snowDriftZ = windDir.y * windStrength * 2.2;
    // ~2 s ramp toward the target overcast level.
    this.overcast += (target - this.overcast) * Math.min(1, dt * 0.5);

    // The volume follows the camera, so to keep drops in WORLD-fixed columns
    // we shift their local x/z by the camera delta and wrap into the box.
    const dxCam = Number.isNaN(this.lastCam.x) ? 0 : cameraPos.x - this.lastCam.x;
    const dzCam = Number.isNaN(this.lastCam.z) ? 0 : cameraPos.z - this.lastCam.z;
    this.lastCam.copy(cameraPos);
    const wrap = (v: number): number => {
      const span = 2 * BOX;
      return ((((v + BOX) % span) + span) % span) - BOX;
    };

    if (this.rain.visible) {
      this.rain.position.copy(cameraPos);
      const pos = this.rain.geometry.getAttribute("position") as THREE.BufferAttribute;
      const arr = pos.array as Float32Array;
      for (let i = 0; i < RAIN_COUNT; i++) {
        arr[i * 3] = wrap(arr[i * 3] - dxCam + rainSlantX * dt);
        arr[i * 3 + 2] = wrap(arr[i * 3 + 2] - dzCam + rainSlantZ * dt);
        arr[i * 3 + 1] -= this.rainVel[i] * dt;
        if (arr[i * 3 + 1] < -4) arr[i * 3 + 1] += BOX + 4;
      }
      pos.needsUpdate = true;
    }

    if (this.snow.visible) {
      this.snow.position.copy(cameraPos);
      const pos = this.snow.geometry.getAttribute("position") as THREE.BufferAttribute;
      const arr = pos.array as Float32Array;
      for (let i = 0; i < SNOW_COUNT; i++) {
        arr[i * 3 + 1] -= (1.2 + Math.sin(this.snowPhase[i]) * 0.3) * dt;
        // Tumble (per-flake) + a gentle shared wind drift.
        arr[i * 3] = wrap(arr[i * 3] - dxCam + (Math.sin(time * 0.8 + this.snowPhase[i]) * 0.8 + snowDriftX) * dt);
        arr[i * 3 + 2] = wrap(arr[i * 3 + 2] - dzCam + (Math.cos(time * 0.6 + this.snowPhase[i] * 1.7) * 0.6 + snowDriftZ) * dt);
        if (arr[i * 3 + 1] < -2) arr[i * 3 + 1] += BOX + 2;
      }
      pos.needsUpdate = true;
    }
  }
}
