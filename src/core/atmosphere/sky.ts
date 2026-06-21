/**
 * Day/night cycle: sun + moon directional lights, hemisphere sky-fill, stars,
 * drifting cloud/mist sheets, exponential fog, and tone-mapping exposure — all
 * driven by one time-of-day value.
 *
 * ADR-12 Phase 1: the GLSL physical-sky dome (`Sky` addon) was replaced with a
 * TSL node sky — a BackSide dome whose MeshBasicNodeMaterial computes a gradient
 * (ground→horizon→zenith) plus a sun disc/halo, driven by uniform nodes the
 * day/night cycle updates each frame. IBL (env reflections) is restored in a
 * follow-up (Phase 1b); for now hemisphere fill + the node sky light the scene.
 */

import * as THREE from "three";
import { MeshBasicNodeMaterial, PMREMGenerator, WebGPURenderer } from "three/webgpu";
import { Fn, uniform, positionLocal, mix, smoothstep } from "three/tsl";
import { makeRng } from "@world-viewer/geometry";
import { sunPosition, sunWorldDirection } from "@world-viewer/solar";
import { cloudTexture, mistTexture } from "@world-viewer/textures";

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
  /** Multiplier on fog density — the panel lowers it (0 ≈ crystal clear) for
   *  drone-style flythroughs of towns. */
  fogScale = 1;
  /** Dawn/dusk ground mist on/off (panel toggle; off keeps aerial shots clean). */
  mistEnabled = true;

  // --- Node sky (ADR-12 Phase 1) -------------------------------------------
  // A BackSide dome following the player; its color is a TSL gradient + sun.
  // update() drives these uniform nodes from the sun's position/elevation.
  private readonly skyDome: THREE.Mesh;
  private readonly uSunDir = uniform(new THREE.Vector3(0, 1, 0));
  private readonly uZenith = uniform(new THREE.Color(0x2a4f8f));
  private readonly uHorizon = uniform(new THREE.Color(0xaac4e0));
  private readonly uGround = uniform(new THREE.Color(0x4a4a50));
  private readonly uSunCol = uniform(new THREE.Color(0xfff4e0));
  private readonly uSunInt = uniform(1);
  // Analytic scattering strengths (set per-frame from the sun elevation):
  // uMie = broad warm forward-scatter aureole around the sun; uHazeWarm = the
  // Rayleigh-style azimuthal horizon warming toward the sun at low elevation.
  private readonly uMie = uniform(0);
  private readonly uHazeWarm = uniform(0);
  /** Scratch grey the fog lerps toward under overcast (avoids per-frame alloc). */
  private readonly fogGrey = new THREE.Color(0.62, 0.64, 0.66);

  // --- IBL (ADR-12 Phase 1b) ----------------------------------------------
  // Environment reflections from the node sky, captured with the WebGPU
  // PMREMGenerator. A tiny sky sphere (same material — color is direction-only)
  // lives in its own scene so PMREM captures ONLY the sky, not the world. The
  // capture + the dispose of the previous target are GPU-resource mutations, so
  // they run via onEnvDirty -> the main loop's frame-safe queue, throttled to
  // noticeable sun moves (PMREM is expensive).
  private readonly pmrem: PMREMGenerator;
  private readonly envScene: THREE.Scene;
  private envTarget: { texture: THREE.Texture; dispose(): void } | null = null;
  private lastEnvElevation = Infinity;
  private lastEnvOvercast = Infinity;

  private readonly stars: THREE.Points;
  private readonly starsMat: THREE.PointsMaterial;
  private readonly clouds: THREE.Mesh;
  private readonly cloudMat: THREE.MeshBasicMaterial;
  private readonly cloudTex: THREE.Texture;
  private readonly mist: THREE.Mesh;
  private readonly mistMat: THREE.MeshBasicMaterial;
  private readonly mistTex: THREE.Texture;
  // Wind-driven cloud/mist drift accumulates here so changing wind direction
  // pans the sheets smoothly instead of snapping the texture offset.
  private readonly cloudOffset = new THREE.Vector2();
  private readonly mistOffset = new THREE.Vector2();
  private lastDriftTime = 0;
  private readonly nightEmissives: { mat: THREE.MeshStandardMaterial; intensity: number }[] = [];
  // Transparent overlays (window light pools) faded in at night by opacity.
  private readonly nightGlows: { mat: THREE.Material; max: number; mesh: THREE.Object3D }[] = [];

  constructor(
    private readonly scene: THREE.Scene,
    private readonly renderer: WebGPURenderer,
    /** Site latitude in degrees — solar geometry depends on it. */
    private readonly latitude: number,
    /** Called when the sky changed enough to warrant re-capturing the IBL env.
     *  The caller routes this through the loop's frame-safe queue, then invokes
     *  captureEnvironment() at a point where no GPU submit is in flight. */
    private readonly onEnvDirty: () => void,
  ) {
    // --- Node sky dome (ADR-12 Phase 1) ----------------------------------
    // A large BackSide sphere centred on the player. The dome only translates
    // (no rotation/scale change), so the normalized local vertex position IS the
    // world view direction — feed it straight into the gradient + sun maths.
    const sky = Fn(() => {
      const dir = positionLocal.normalize();
      const h = dir.y; // -1 down .. +1 up
      // Vertical gradient: ground haze below, horizon band, zenith above. The
      // horizon->zenith blend runs almost to straight-up (edge 0.85) so the
      // upper sky eases gradually instead of slamming to a dark zenith cap.
      const above = mix(this.uHorizon, this.uZenith, smoothstep(0.0, 0.85, h));
      const base = mix(this.uGround, above, smoothstep(-0.12, 0.04, h));
      const cosA = dir.dot(this.uSunDir).max(0.0); // 1 toward the sun, 0 at 90°
      // Azimuthal scattering (the directional richness a flat vertical gradient
      // can't give): the long horizon air path warms TOWARD the sun (Rayleigh
      // out-scatter) while staying deep blue away from it; uHazeWarm gates it to
      // sunrise/sunset. A broad Mie aureole (uMie) glows warm around the sun.
      const horizonBand = smoothstep(0.0, 0.45, h).oneMinus(); // 1 at horizon → 0 by ~27°
      const azimuth = this.uSunCol.mul(cosA.pow(2.0).mul(horizonBand).mul(this.uHazeWarm));
      const mie = this.uSunCol.mul(cosA.pow(4.0).mul(this.uMie));
      // Tight sun disc + inner halo, fading at night via uSunInt.
      const glow = cosA.pow(350.0).add(cosA.pow(9.0).mul(0.5));
      return base.add(azimuth).add(mie).add(this.uSunCol.mul(this.uSunInt).mul(glow));
    });
    const skyMat = new MeshBasicNodeMaterial();
    skyMat.colorNode = sky();
    skyMat.side = THREE.BackSide;
    skyMat.fog = false;
    skyMat.depthWrite = false; // never occlude the world; world draws over it
    // Radius MUST stay inside the camera far plane (5000) or the whole dome is
    // frustum-clipped and the sky reads as the black cleared background. It still
    // looks infinitely far because it draws first with no depth write, so all real
    // geometry (terrain, backdrop, buildings) paints over it regardless of distance.
    this.skyDome = new THREE.Mesh(new THREE.SphereGeometry(4500, 32, 16), skyMat);
    this.skyDome.frustumCulled = false;
    this.skyDome.renderOrder = -2; // behind the cloud sheet (-1) and the world
    scene.add(this.skyDome);

    // IBL source: a small sky sphere (same material — its color depends only on
    // direction, so radius is irrelevant) in a private scene PMREM captures. Kept
    // out of the main scene so the env map is the sky alone, not the world.
    this.envScene = new THREE.Scene();
    this.envScene.add(new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), skyMat));
    this.pmrem = new PMREMGenerator(renderer);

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
   * Transparent overlay (e.g. the ground light pools under lit windows) faded
   * in at night: opacity ramps with nightFactor up to `max`. The mesh is hidden
   * outright by day so the additive quads cost nothing while the sun is up.
   */
  addNightGlow(mat: THREE.Material, max: number, mesh: THREE.Object3D): void {
    mat.transparent = true;
    mesh.visible = false;
    this.nightGlows.push({ mat, max, mesh });
  }

  /** Shared cloud-sheet drift offset — terrain reads it so cloud SHADOWS track
   *  the visible clouds on the same wind. */
  get cloudDrift(): THREE.Vector2 {
    return this.cloudOffset;
  }

  /** Resize the sun's shadow map (panel quality knob / adaptive degrade). The
   *  existing map is disposed so three reallocates at the new resolution. */
  setShadowMapSize(size: number): void {
    this.sun.shadow.mapSize.set(size, size);
    this.sun.shadow.map?.dispose();
    this.sun.shadow.map = null;
  }

  /**
   * @param hours      time of day, 0..24
   * @param playerPos  shadow box + sky follow the player
   * @param overcast   0 = clear, 1 = heavy clouds (rain/snow weather)
   * @param time       elapsed seconds — drives cloud/mist drift
   * @param windDir    unit wind direction (world XZ) — clouds + mist drift along it
   * @param windStrength gust-modulated strength scaling the drift speed
   */
  update(
    hours: number,
    playerPos: THREE.Vector3,
    overcast: number,
    time: number,
    windDir: THREE.Vector2,
    windStrength: number,
  ): void {
    // --- Real solar position from time of day + day of year ---------------
    // All the astronomy lives in solar.ts (pure + unit-tested); here we just
    // turn it into a world-space direction the lights and sky follow.
    const sunPos = sunPosition(this.dayOfYear, hours, this.latitude);
    const d = sunWorldDirection(sunPos);
    const sunDir = new THREE.Vector3(d.x, d.y, d.z);
    this.sunDirection.copy(sunDir);

    // Smooth ramps: daylight fades through dusk (elevation -5deg..+5deg).
    const elevDeg = THREE.MathUtils.radToDeg(sunPos.elevation);
    this.dayFactor = THREE.MathUtils.smoothstep(elevDeg, -4, 8);
    this.nightFactor = 1 - THREE.MathUtils.smoothstep(elevDeg, -8, 2);

    // How "golden" the moment is: a low BUT lit sun. 1 at the horizon, 0 by
    // the time the sun climbs past ~25 deg. Drives the warm-sun / cool-fill
    // split that makes sunrise and sunset read.
    const lowSun = (1 - THREE.MathUtils.smoothstep(elevDeg, 2, 25)) * this.dayFactor;
    // Blue hour: a bump while the sun sits just below the horizon (civil
    // twilight, ~-6..-4 deg) — no direct sun, the world lit only by the deep
    // blue sky dome.
    const blueHour = THREE.MathUtils.smoothstep(elevDeg, -8, -5) * (1 - THREE.MathUtils.smoothstep(elevDeg, -4.5, 0));

    // Sun light: elevation-driven color ramp (red horizon -> white noon).
    // Low sun is dimmer (long air path) but still strong enough to throw
    // the long shadows that make golden hour read.
    sunColorAt(elevDeg, this.sun.color);

    // --- Node sky palette (ADR-12 Phase 1) -------------------------------
    // Drive the dome gradient + sun from the sun state: day = blue zenith / pale
    // horizon; low sun warms + reddens the horizon; night collapses to dark navy
    // so the stars read; overcast greys + flattens it. Values are HDR (ACES tone-
    // maps them) and hand-tunable — Olek's eyes are the judge.
    const day = this.dayFactor;
    const grey = overcast * 0.6;
    // Zenith: a proper bright sky-blue by day (NOT near-navy — that read as a dark
    // cap overhead), collapsing to dark navy at night so stars show.
    this.uZenith.value.setRGB(
      THREE.MathUtils.lerp(0.04 + 0.18 * day, 0.22 * day, grey),
      THREE.MathUtils.lerp(0.05 + 0.36 * day, 0.24 * day, grey),
      THREE.MathUtils.lerp(0.10 + 0.72 * day, 0.26 * day, grey),
    );
    // Horizon: pale blue by day; lowSun warms + reddens it; blue hour lifts blue.
    this.uHorizon.value.setRGB(
      (0.32 + 0.28 * day) * (1 + lowSun * 1.4),
      (0.36 + 0.32 * day) * (1 + lowSun * 0.4),
      (0.40 + 0.42 * day) * (1 - lowSun * 0.55) + 0.1 * blueHour,
    );
    this.uGround.value.setRGB(0.06 + 0.2 * day, 0.07 + 0.2 * day, 0.08 + 0.22 * day);
    this.uSunCol.value.copy(this.sun.color);
    this.uSunInt.value = day * (1 - overcast * 0.85); // disc/halo only when sun's up + clear
    this.uSunDir.value.copy(sunDir);
    // Scattering: a small Mie aureole all day, swelling at low sun; azimuthal
    // horizon warmth only at sunrise/sunset. Both off under heavy overcast.
    this.uMie.value = (0.1 + lowSun * 0.5) * day * (1 - overcast);
    this.uHazeWarm.value = lowSun * 0.9 * (1 - overcast);
    this.skyDome.position.copy(playerPos);
    const airDim = 0.3 + 0.7 * THREE.MathUtils.smoothstep(elevDeg, 0, 30);
    this.sun.intensity = 3.4 * airDim * this.dayFactor * (1 - overcast * 0.75);
    this.sun.position.copy(playerPos).addScaledVector(sunDir, 250);
    this.sun.target.position.copy(playerPos);
    // castShadow stays ON permanently (set once in the constructor). Toggling it
    // per-frame made three alloc/destroy the 4096² shadow-map texture, and on
    // WebGPU destroying it mid-submit crashes the device ("Destroyed texture used
    // in a submit") — the freeze on time-of-day changes. The shadow vanishes at
    // night anyway because sun.intensity ramps to 0 with dayFactor, so keeping the
    // map allocated costs only an unused shadow pass when the sun is down.

    // Moon: opposite the sun, cool and dim.
    const moonDir = sunDir.clone().negate();
    this.moon.intensity = 0.35 * this.nightFactor * (1 - overcast * 0.7);
    this.moon.position.copy(playerPos).addScaledVector(moonDir, 250);
    this.moon.target.position.copy(playerPos);

    // Ambient = the blue sky dome. A shadowed surface receives ONLY this fill
    // (the directional sun is occluded by the shadow map), so SATURATING it
    // toward deep blue at low sun is exactly what turns golden-hour shadows
    // blue while the warm sun keeps the lit faces gold. The blue-ness rides on
    // HUE + SATURATION, not brightness — kept dim enough that the sun still
    // wins on lit surfaces (otherwise the whole scene just goes blue).
    const skySat = Math.min(0.9, 0.3 + 0.45 * lowSun + 0.35 * blueHour);
    const skyLum = 0.45 + 0.22 * this.dayFactor + 0.08 * blueHour;
    this.hemi.color.setHSL(0.6, skySat, skyLum);
    // Unify: nudge the sky-fill toward the ACTUAL overhead colour so ambient
    // picks up the scattered sky. Kept gentle (0.2) — this drives the blue-shadow
    // balance, so it's the one knob to watch when eyeballing.
    this.hemi.color.lerp(this.uZenith.value, 0.2);
    // Faint warm earth-bounce by day; neutral-cool otherwise.
    this.hemi.groundColor.setHSL(0.09, 0.16 * this.dayFactor, 0.1 + 0.14 * this.dayFactor);
    this.hemi.intensity = (0.14 + 0.42 * this.dayFactor + 0.22 * blueHour) * (1 - overcast * 0.4);

    // IBL strength rides every frame (capture is throttled below). Pull it
    // DOWN at low sun: the sky env carries the warm horizon, which would creep
    // back into the shadows and undo the blue — let the cool hemi fill win.
    this.scene.environmentIntensity = (0.22 + 0.5 * this.dayFactor) * (1 - 0.35 * lowSun);

    this.starsMat.opacity = this.nightFactor * (1 - overcast) * 0.9;
    this.stars.position.copy(playerPos);

    // Fog: bluish day haze, darker at night, thick when overcast.
    const fog = this.scene.fog as THREE.FogExp2;
    // Altitude thinning: haze hugs the ground, so density falls off with the
    // camera's height. Climbing (or droning) above the tile clears the air for
    // crisp aerial shots — pairs with the panel's fog slider + drone preset.
    const altThin = Math.exp(-Math.max(0, playerPos.y - 5) / 120);
    fog.density = (0.0012 + overcast * 0.0045 + this.nightFactor * 0.0008) * this.fogScale * altThin;
    // Unified aerial perspective: the haze IS the horizon sky it fades into, so
    // derive fog from uHorizon and warm it toward the sun with the SAME factor as
    // the dome's azimuthal term (one warmth source — no double-warm), then grey
    // it out under overcast.
    fog.color.copy(this.uHorizon.value);
    fog.color.lerp(this.uSunCol.value, lowSun * 0.35 * (1 - overcast));
    fog.color.lerp(this.fogGrey, overcast * 0.6);

    this.renderer.toneMappingExposure = 0.45 + 0.6 * this.dayFactor;

    for (const e of this.nightEmissives) {
      e.mat.emissiveIntensity = e.intensity * this.nightFactor;
    }
    for (const g of this.nightGlows) {
      const lit = this.nightFactor > 0.02;
      g.mesh.visible = lit;
      if (lit) g.mat.opacity = g.max * this.nightFactor;
    }

    // --- Wind-driven drift for the cloud + mist sheets ---------------------
    // Accumulate offset = ∫ windDir·speed·strength dt so direction changes pan
    // smoothly. A small baseline keeps a lazy drift even in near-calm air.
    const driftDt = THREE.MathUtils.clamp(time - this.lastDriftTime, 0, 0.1);
    this.lastDriftTime = time;
    const driftSpeed = 0.004 * (0.25 + windStrength);
    this.cloudOffset.x += windDir.x * driftSpeed * driftDt;
    this.cloudOffset.y += windDir.y * driftSpeed * driftDt;
    this.mistOffset.x += windDir.x * driftSpeed * 2.4 * driftDt;
    this.mistOffset.y += windDir.y * driftSpeed * 2.4 * driftDt;

    // --- Clouds: drift overhead, brighten by day, thicken with overcast ----
    this.clouds.position.set(playerPos.x, 280, playerPos.z);
    this.cloudTex.offset.copy(this.cloudOffset);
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
    this.mistTex.offset.copy(this.mistOffset);
    const dawnDusk = THREE.MathUtils.smoothstep(elevDeg, -3, 5) * (1 - THREE.MathUtils.smoothstep(elevDeg, 7, 18));
    const mistLum = 0.55 + 0.4 * this.dayFactor;
    this.mistMat.color.setRGB(mistLum, mistLum * 1.01, mistLum * 1.03);
    this.mistMat.opacity = dawnDusk * 0.32;
    this.mist.visible = this.mistEnabled && this.mistMat.opacity > 0.01;

    // --- Sun disc (god-rays source) + time-of-day color grade -------------
    this.sunMesh.position.copy(playerPos).addScaledVector(sunDir, 4000);
    this.sunMesh.visible = elevDeg > -1 && overcast < 0.6;
    (this.sunMesh.material as THREE.MeshBasicMaterial).color.copy(this.sun.color);

    // Environment (IBL): re-capture only when the sun moved noticeably or the
    // cloud cover changed — PMREM is expensive. The actual capture is deferred to
    // a frame-safe point (it disposes the previous target, which must not happen
    // mid-submit), so we just flag it dirty here.
    if (Math.abs(elevDeg - this.lastEnvElevation) > 1.5 || Math.abs(overcast - this.lastEnvOvercast) > 0.2) {
      this.lastEnvElevation = elevDeg;
      this.lastEnvOvercast = overcast;
      this.onEnvDirty();
    }
  }

  /**
   * Re-capture the sky into the scene environment map (IBL). MUST be called at a
   * frame-safe point (no GPU submit in flight) — it disposes the previous render
   * target, illegal mid-submit on WebGPU. The caller (main loop) drains this via
   * its deferred-GPU-op queue. The sky material's uniforms are already current,
   * so PMREM captures the sky as it looks this frame.
   */
  captureEnvironment(): void {
    this.envTarget?.dispose();
    this.envTarget = this.pmrem.fromScene(this.envScene, 0.04);
    this.scene.environment = this.envTarget.texture;
  }
}
