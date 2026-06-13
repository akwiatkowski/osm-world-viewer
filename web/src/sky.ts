/**
 * Day/night cycle: physical sky shader, sun + moon directional lights,
 * stars, scene environment (IBL) regenerated from the sky, exponential
 * fog, and tone-mapping exposure — all driven by one time-of-day value.
 */

import * as THREE from "three";
import { Sky } from "three/addons/objects/Sky.js";
import { makeRng } from "./geometry";
import { cloudTexture, mistTexture } from "./textures";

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
  /** Unit world-space direction toward the sun — read by foliage backlight. */
  readonly sunDirection = new THREE.Vector3(0, 1, 0);
  /** Bright disc at the sun's position — the god-rays light source. */
  readonly sunMesh: THREE.Mesh;
  /** 0 = cool grade (night), 0.5 = neutral, 1 = warm (golden hour). */
  gradeWarmth = 0.5;

  private readonly sky: Sky;
  private readonly skyScene: THREE.Scene;
  private readonly pmrem: THREE.PMREMGenerator;
  private readonly stars: THREE.Points;
  private readonly starsMat: THREE.PointsMaterial;
  private readonly clouds: THREE.Mesh;
  private readonly cloudMat: THREE.MeshBasicMaterial;
  private readonly cloudTex: THREE.Texture;
  private readonly mist: THREE.Mesh;
  private readonly mistMat: THREE.MeshBasicMaterial;
  private readonly mistTex: THREE.Texture;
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
    // 4096² over a 90 m half-extent box ≈ 2.2 cm/texel — crisp local shadows.
    // A player-following box beats one blurry map stretched over the 1 km tile;
    // true multi-cascade was assessed as too invasive for this scene's custom
    // shaders + day/night sun (distant shadows are fog-hidden anyway).
    this.sun.shadow.mapSize.set(4096, 4096);
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.5;
    const cam = this.sun.shadow.camera;
    cam.left = -90;
    cam.right = 90;
    cam.top = 90;
    cam.bottom = -90;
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

    // High overhead cloud sheet: a big flat plane following the player; the
    // alpha texture scrolls for slow drift. depthWrite off so it never
    // occludes the world, fog off so it isn't tinted at altitude.
    this.cloudTex = cloudTexture();
    this.cloudTex.repeat.set(5, 5);
    this.cloudMat = new THREE.MeshBasicMaterial({
      map: this.cloudTex,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      fog: false,
      side: THREE.DoubleSide,
    });
    this.clouds = new THREE.Mesh(new THREE.PlaneGeometry(6000, 6000), this.cloudMat);
    this.clouds.rotation.x = Math.PI / 2; // lie flat, texture facing down
    this.clouds.position.y = 280;
    this.clouds.frustumCulled = false;
    this.clouds.renderOrder = -1; // after the sky dome, before opaque world
    scene.add(this.clouds);

    // Low ground-mist sheet: thin, near the ground, pooling over low areas;
    // seen at grazing angle across fields it reads as a band of fog.
    this.mistTex = mistTexture();
    this.mistTex.wrapS = THREE.RepeatWrapping;
    this.mistTex.wrapT = THREE.RepeatWrapping;
    this.mistTex.repeat.set(6, 6);
    this.mistMat = new THREE.MeshBasicMaterial({
      map: this.mistTex,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.mist = new THREE.Mesh(new THREE.PlaneGeometry(1600, 1600), this.mistMat);
    this.mist.rotation.x = -Math.PI / 2;
    // Below eye level so the player looks across/onto it (a ground-hugging
    // band at distance) rather than being enveloped from inside the sheet.
    this.mist.position.y = 0.9;
    this.mist.frustumCulled = false;
    scene.add(this.mist);

    // Bright sun disc far out along the sun direction — both a visible disc
    // and the occludable light source the god-rays effect samples.
    this.sunMesh = new THREE.Mesh(
      new THREE.SphereGeometry(60, 16, 16),
      new THREE.MeshBasicMaterial({ color: 0xfff4e0, fog: false }),
    );
    this.sunMesh.frustumCulled = false;
    scene.add(this.sunMesh);
  }

  /** Materials whose emissive should glow at night (windows, lamp heads). */
  addNightEmissive(mat: THREE.MeshStandardMaterial, intensity: number): void {
    this.nightEmissives.push({ mat, intensity });
  }

  /**
   * @param hours      time of day, 0..24
   * @param playerPos  shadow box + sky follow the player
   * @param overcast   0 = clear, 1 = heavy clouds (rain/snow weather)
   * @param time       elapsed seconds — drives cloud/mist drift
   */
  update(hours: number, playerPos: THREE.Vector3, overcast: number, time: number): void {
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
    this.sunDirection.copy(sunDir);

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

    // --- Clouds: drift overhead, brighten by day, thicken with overcast ----
    this.clouds.position.set(playerPos.x, 280, playerPos.z);
    this.cloudTex.offset.set(time * 0.0008, time * 0.0006);
    // Push fair-weather clouds into HDR (>1) so ACES tonemaps them BRIGHTER
    // than the sky — white puffs that actually read. Overcast pulls the
    // luminance down to storm-grey instead.
    const cloudLum = (0.6 + 1.2 * this.dayFactor) * (1 - overcast * 0.75);
    this.cloudMat.color.setRGB(cloudLum, cloudLum, cloudLum * 0.98);
    // Warm the clouds toward the sun color when it's low (sunrise/sunset).
    this.cloudMat.color.lerp(this.sun.color, (1 - THREE.MathUtils.smoothstep(elevDeg, 0, 25)) * 0.35 * this.dayFactor);
    this.cloudMat.opacity = 0.5 + overcast * 0.45;

    // --- Ground mist: peaks at dawn/dusk (low but present sun) -------------
    this.mist.position.set(playerPos.x, 0.9, playerPos.z);
    this.mistTex.offset.set(time * 0.0015, time * 0.001);
    const dawnDusk = THREE.MathUtils.smoothstep(elevDeg, -3, 5) * (1 - THREE.MathUtils.smoothstep(elevDeg, 7, 18));
    const mistLum = 0.55 + 0.4 * this.dayFactor;
    this.mistMat.color.setRGB(mistLum, mistLum * 1.01, mistLum * 1.03);
    this.mistMat.opacity = dawnDusk * 0.32;
    this.mist.visible = this.mistMat.opacity > 0.01;

    // --- Sun disc (god-rays source) + time-of-day color grade -------------
    this.sunMesh.position.copy(playerPos).addScaledVector(sunDir, 4000);
    this.sunMesh.visible = elevDeg > -1 && overcast < 0.6;
    (this.sunMesh.material as THREE.MeshBasicMaterial).color.copy(this.sun.color);
    // Warm at golden hour (low but lit sun), cool at night, neutral midday.
    const golden = (1 - THREE.MathUtils.smoothstep(elevDeg, 2, 22)) * this.dayFactor;
    this.gradeWarmth = THREE.MathUtils.clamp(0.5 + golden * 0.4 - (1 - this.dayFactor) * 0.35, 0, 1);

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
