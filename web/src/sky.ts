/**
 * Day/night cycle: physical sky shader, sun + moon directional lights,
 * stars, scene environment (IBL) regenerated from the sky, exponential
 * fog, and tone-mapping exposure — all driven by one time-of-day value.
 */

import * as THREE from "three";
import { Sky } from "three/addons/objects/Sky.js";
import { makeRng } from "./geometry";

/**
 * Sunlight color by elevation: deep red at the horizon (long atmospheric
 * path strips the blues), gold through the golden hour, near-white high up.
 * Keyframes in degrees, lerped between.
 */
const SUN_RAMP: [number, THREE.Color][] = [
  [-2, new THREE.Color(0.9, 0.18, 0.05)],
  [2, new THREE.Color(1.0, 0.3, 0.1)],
  [8, new THREE.Color(1.0, 0.52, 0.26)],
  [16, new THREE.Color(1.0, 0.74, 0.5)],
  [30, new THREE.Color(1.0, 0.9, 0.78)],
  [60, new THREE.Color(1.0, 0.97, 0.92)],
];

function sunColorAt(elevDeg: number, out: THREE.Color): void {
  if (elevDeg <= SUN_RAMP[0][0]) {
    out.copy(SUN_RAMP[0][1]);
    return;
  }
  for (let i = 1; i < SUN_RAMP.length; i++) {
    if (elevDeg <= SUN_RAMP[i][0]) {
      const [e0, c0] = SUN_RAMP[i - 1];
      const [e1, c1] = SUN_RAMP[i];
      out.lerpColors(c0, c1, (elevDeg - e0) / (e1 - e0));
      return;
    }
  }
  out.copy(SUN_RAMP[SUN_RAMP.length - 1][1]);
}

export class DayNight {
  readonly sun: THREE.DirectionalLight;
  readonly moon: THREE.DirectionalLight;
  readonly hemi: THREE.HemisphereLight;
  /** 0 = sun below horizon, 1 = full daylight. Smoothed for material ramps. */
  dayFactor = 1;
  /** 0 by day, 1 at full night — inverse of dayFactor with a dusk ramp. */
  nightFactor = 0;
  /** Day of year (1-365) — drives solar declination, i.e. the season. */
  dayOfYear = 172; // June 21, summer solstice

  private readonly sky: Sky;
  private readonly skyScene: THREE.Scene;
  private readonly pmrem: THREE.PMREMGenerator;
  private readonly stars: THREE.Points;
  private readonly starsMat: THREE.PointsMaterial;
  private envTarget: THREE.WebGLRenderTarget | null = null;
  private lastEnvElevation = Infinity;
  private lastEnvOvercast = Infinity;
  private readonly nightEmissives: { mat: THREE.MeshStandardMaterial; intensity: number }[] = [];

  constructor(
    private readonly scene: THREE.Scene,
    private readonly renderer: THREE.WebGLRenderer,
    /** Site latitude in degrees — solar geometry depends on it. */
    private readonly latitude: number,
  ) {
    this.sky = new Sky();
    this.sky.scale.setScalar(10000);
    const u = this.sky.material.uniforms;
    u.turbidity.value = 6;
    u.rayleigh.value = 1.8;
    u.mieCoefficient.value = 0.004;
    u.mieDirectionalG.value = 0.85;
    scene.add(this.sky);

    // Separate single-mesh scene for PMREM so env capture skips the world.
    this.skyScene = new THREE.Scene();
    this.pmrem = new THREE.PMREMGenerator(renderer);

    this.sun = new THREE.DirectionalLight(0xfff3e0, 3);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.5;
    const cam = this.sun.shadow.camera;
    // 70 m half-extent box follows the player — crisp local shadows beat
    // one blurry map stretched over the whole 600 m tile.
    cam.left = -70;
    cam.right = 70;
    cam.top = 70;
    cam.bottom = -70;
    cam.near = 1;
    cam.far = 400;
    scene.add(this.sun, this.sun.target);

    this.moon = new THREE.DirectionalLight(0x8fa8cc, 0);
    scene.add(this.moon, this.moon.target);

    this.hemi = new THREE.HemisphereLight(0xbcd8f0, 0x5a6a4a, 0.5);
    scene.add(this.hemi);

    // Stars: random points on the upper hemisphere of a big dome.
    const rng = makeRng(2024);
    const starCount = 1600;
    const pos = new Float32Array(starCount * 3);
    for (let i = 0; i < starCount; i++) {
      const theta = rng() * Math.PI * 2;
      const phi = Math.acos(rng() * 0.95); // bias away from the horizon
      const r = 4000;
      pos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      pos[i * 3 + 1] = r * Math.cos(phi);
      pos[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    this.starsMat = new THREE.PointsMaterial({
      color: 0xeef2ff,
      size: 2.2,
      sizeAttenuation: false,
      transparent: true,
      opacity: 0,
      depthWrite: false,
    });
    this.stars = new THREE.Points(starGeo, this.starsMat);
    this.stars.frustumCulled = false;
    scene.add(this.stars);

    scene.fog = new THREE.FogExp2(0xc8d8e8, 0.0015);
  }

  /** Materials whose emissive should glow at night (windows, lamp heads). */
  addNightEmissive(mat: THREE.MeshStandardMaterial, intensity: number): void {
    this.nightEmissives.push({ mat, intensity });
  }

  /**
   * @param hours      time of day, 0..24
   * @param playerPos  shadow box + sky follow the player
   * @param overcast   0 = clear, 1 = heavy clouds (rain/snow weather)
   */
  update(hours: number, playerPos: THREE.Vector3, overcast: number): void {
    // --- Real solar position from time of day + day of year ---------------
    // Declination: Earth's axial tilt projected onto the season (Cooper's
    // approximation, ±0.5 deg — plenty for lighting). Solstices at the
    // extremes: +23.44 deg in June, -23.44 deg in December.
    const decl = THREE.MathUtils.degToRad(-23.44) * Math.cos((2 * Math.PI * (this.dayOfYear + 10)) / 365);
    // Hour angle: 15 deg per hour from solar noon (equation of time and
    // timezone offset ignored — in-game clock IS local solar time).
    const H = THREE.MathUtils.degToRad((hours - 12) * 15);
    const phi = THREE.MathUtils.degToRad(this.latitude);

    // Standard horizontal-coordinate formulas (e.g. NOAA solar calculator).
    const sinEl = Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(H);
    const elevation = Math.asin(THREE.MathUtils.clamp(sinEl, -1, 1));
    // Azimuth from SOUTH, westward-positive; +PI converts to from-north CW.
    const azS = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(decl) * Math.cos(phi));
    const azimuth = azS + Math.PI; // 0 = north, PI/2 = east... clockwise

    // ENU -> world: +X = east, -Z = north.
    const cosEl = Math.cos(elevation);
    const east = Math.sin(azimuth) * cosEl;
    const north = Math.cos(azimuth) * cosEl;
    const sunDir = new THREE.Vector3(east, Math.sin(elevation), -north);

    // Smooth ramps: daylight fades through dusk (elevation -5deg..+5deg).
    const elevDeg = THREE.MathUtils.radToDeg(elevation);
    this.dayFactor = THREE.MathUtils.smoothstep(elevDeg, -4, 8);
    this.nightFactor = 1 - THREE.MathUtils.smoothstep(elevDeg, -8, 2);

    this.sky.material.uniforms.sunPosition.value.copy(sunDir);
    this.sky.material.uniforms.turbidity.value = 6 + overcast * 14;
    this.sky.material.uniforms.rayleigh.value = 1.8 - overcast * 1.2;
    this.sky.position.copy(playerPos);

    // Sun light: elevation-driven color ramp (red horizon -> white noon).
    // Low sun is dimmer (long air path) but still strong enough to throw
    // the long shadows that make golden hour read.
    sunColorAt(elevDeg, this.sun.color);
    const airDim = 0.3 + 0.7 * THREE.MathUtils.smoothstep(elevDeg, 0, 30);
    this.sun.intensity = 3.4 * airDim * this.dayFactor * (1 - overcast * 0.75);
    this.sun.position.copy(playerPos).addScaledVector(sunDir, 250);
    this.sun.target.position.copy(playerPos);
    this.sun.castShadow = this.dayFactor > 0.05 && overcast < 0.7;

    // Moon: opposite the sun, cool and dim.
    const moonDir = sunDir.clone().negate();
    this.moon.intensity = 0.35 * this.nightFactor * (1 - overcast * 0.7);
    this.moon.position.copy(playerPos).addScaledVector(moonDir, 250);
    this.moon.target.position.copy(playerPos);

    // Ambient: bright blue-ish day, deep blue night.
    this.hemi.intensity = 0.18 + 0.5 * this.dayFactor * (1 - overcast * 0.4);
    this.hemi.color.setHSL(0.6, 0.35, 0.55 + 0.2 * this.dayFactor);
    this.hemi.groundColor.setHSL(0.25, 0.25, 0.12 + 0.18 * this.dayFactor);

    this.starsMat.opacity = this.nightFactor * (1 - overcast) * 0.9;
    this.stars.position.copy(playerPos);

    // Fog: bluish day haze, darker at night, thick when overcast.
    const fog = this.scene.fog as THREE.FogExp2;
    fog.density = 0.0012 + overcast * 0.0045 + this.nightFactor * 0.0008;
    fog.color.setHSL(0.58, 0.25 * (1 - overcast), 0.12 + 0.55 * this.dayFactor * (1 - overcast * 0.45) + 0.18 * overcast * this.dayFactor);

    this.renderer.toneMappingExposure = 0.45 + 0.6 * this.dayFactor;

    for (const e of this.nightEmissives) {
      e.mat.emissiveIntensity = e.intensity * this.nightFactor;
    }

    // Environment (IBL) from the sky — expensive, so only when the sun
    // moved noticeably or the cloud cover changed (weather toggle).
    if (Math.abs(elevDeg - this.lastEnvElevation) > 1.5 || Math.abs(overcast - this.lastEnvOvercast) > 0.2) {
      this.lastEnvElevation = elevDeg;
      this.lastEnvOvercast = overcast;
      const skyClone = this.sky.clone();
      this.skyScene.clear();
      this.skyScene.add(skyClone);
      this.envTarget?.dispose();
      this.envTarget = this.pmrem.fromScene(this.skyScene, 0.04);
      this.scene.environment = this.envTarget.texture;
      this.scene.environmentIntensity = 0.25 + 0.55 * this.dayFactor;
    }
  }
}
