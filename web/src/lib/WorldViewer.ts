/**
 * WorldViewer — standalone library core.
 *
 * Loads area data, builds the scene (terrain, buildings, roads, vegetation,
 * water, atmosphere, etc.), runs the WebGPU render loop, and hosts optional
 * modules (FPS player, traffic, transit, control panel) via a shared context.
 *
 * The API is intentionally explicit: hosts can drive time, season, weather,
 * wind, look, and quality directly; modules receive the same context and
 * register per-frame work through it.
 */

import * as THREE from "three";
import { WebGPURenderer } from "three/webgpu";
import type { WorldData } from "@world-viewer/types";
import { buildBackdrop } from "@world-viewer/core/area/backdrop";
import { buildBuildings } from "@world-viewer/core/area/buildings";
import { buildCemeteries } from "@world-viewer/core/area/cemeteries";
import { buildFences } from "@world-viewer/core/area/fences";
import { buildLabels } from "@world-viewer/core/area/labels";
import { buildLandmarks } from "@world-viewer/core/area/landmarks";
import { buildLamps } from "@world-viewer/core/area/lamps";
import { buildPowerLines } from "@world-viewer/core/area/power";
import { buildRails } from "@world-viewer/core/area/rails";
import { buildReeds } from "@world-viewer/core/area/reeds";
import { buildRoads } from "@world-viewer/core/area/roads";
import { Terrain } from "@world-viewer/core/area/terrain";
import { buildVegetation } from "@world-viewer/core/area/vegetation";
import { buildWater } from "@world-viewer/core/area/water";
import { sanitiseWorld } from "@world-viewer/core/area/sanitize";
import { DayNight } from "@world-viewer/core/atmosphere/sky";
import { SEASONS, seasonForDay, type Seasonal } from "@world-viewer/core/atmosphere/season";
import { Weather } from "@world-viewer/core/atmosphere/weather";
import { Wind } from "@world-viewer/core/atmosphere/wind";
import { buildColliderData, type Colliders } from "@world-viewer/core/colliders";
import { createPost } from "@world-viewer/core/post";
import { Hud } from "@world-viewer/core/hud";
import type { QualityState, TickCallback, ViewerContext, WorldViewerOptions, WorldViewerState } from "@world-viewer/modules/module";

export interface WorldViewer {
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: WebGPURenderer;
  readonly world: WorldData;
  readonly heightAt: (x: number, z: number) => number;
  readonly colliders: Colliders;
  readonly dayNight: DayNight;
  readonly weather: Weather;
  readonly wind: Wind;
  readonly state: WorldViewerState;
  readonly quality: QualityState;
  readonly hud: Hud;
  readonly isRunning: () => boolean;
  captureStill: () => Promise<void>;
  dispose: () => void;
}

const DEFAULT_QUALITY: QualityState = {
  dpr: Math.min(window.devicePixelRatio, 2),
  ao: true,
  bloom: 0.55,
  mist: true,
  shadow: 4096,
};

/** Build the core world scene and start the render loop. */
export async function createWorldViewer(options: WorldViewerOptions): Promise<WorldViewer> {
  const { canvas, source, modules: rawModules = [], initial = {}, quality: qualityOverride = {} } = options;

  // --- Init timing instrumentation ------------------------------------------
  const timings: { phase: string; ms: number }[] = [];
  const timed = <T>(label: string, fn: () => T): T => {
    const start = performance.now();
    const result = fn();
    const ms = performance.now() - start;
    timings.push({ phase: label, ms });
    console.log(`[world-viewer] ${label}: ${ms.toFixed(1)} ms`);
    return result;
  };
  const timedAsync = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    const result = await fn();
    const ms = performance.now() - start;
    timings.push({ phase: label, ms });
    console.log(`[world-viewer] ${label}: ${ms.toFixed(1)} ms`);
    return result;
  };

  const rawWorld = await timedAsync("load world", () => source.load());
  const world = timed("sanitise world", () => sanitiseWorld(rawWorld));

  const renderer = timed("create renderer", () => new WebGPURenderer({ antialias: true, powerPreference: "high-performance", canvas }));
  await timedAsync("renderer.init", () => renderer.init());
  renderer.setPixelRatio(qualityOverride.dpr ?? DEFAULT_QUALITY.dpr);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;

  const pendingGpuOps: Array<() => void> = [];
  let frameInFlight = false;
  let stillRequested = false;
  let capturing = false;
  let envDirty = false;
  let envCaptured = false;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(72, window.innerWidth / window.innerHeight, 0.1, 5000);

  // --- Area construction ----------------------------------------------------
  const terrain = timed("terrain", () => new Terrain(world));
  const heightAt = (x: number, z: number): number => terrain.heightAt(x, z);
  scene.add(terrain.mesh);

  if (world.backdrop) {
    const bd = world.backdrop;
    scene.add(timed("backdrop", () => buildBackdrop(bd, world.sizeMeters / 2)));
  }

  const buildings = timed("buildings", () => buildBuildings(world, heightAt));
  scene.add(buildings.group);

  const roads = timed("roads", () => buildRoads(world, terrain));
  scene.add(roads);

  const rails = timed("rails", () => buildRails(world, terrain));
  scene.add(rails);

  const vegetation = timed("vegetation", () => buildVegetation(world, heightAt));
  scene.add(vegetation.group);

  const water = timed("water", () => buildWater(world, terrain));
  scene.add(water.group);

  const reeds = timed("reeds", () => buildReeds(world, heightAt));
  scene.add(reeds.group);

  const cemeteries = timed("cemeteries", () => buildCemeteries(world, heightAt));
  scene.add(cemeteries);

  const landmarks = timed("landmarks", () => buildLandmarks(world, heightAt));
  scene.add(landmarks);

  const fences = timed("fences", () => buildFences(world, heightAt));
  scene.add(fences.group);

  const power = timed("power lines", () => buildPowerLines(world, heightAt));
  scene.add(power.group);

  const labels = timed("labels", () => buildLabels(world, heightAt));
  scene.add(labels.group);

  // --- Atmosphere -----------------------------------------------------------
  const dayNight = timed("sky/atmosphere", () => new DayNight(scene, renderer, world.lat, () => {
    envDirty = true;
  }));

  const lamps = timed("lamps", () => buildLamps(world, heightAt, dayNight));
  scene.add(lamps.group);
  dayNight.addNightEmissive(buildings.litGlass, 3.5);
  dayNight.addNightGlow(buildings.windowGlow.mat, 0.9, buildings.windowGlow.mesh);

  const weather = timed("weather", () => new Weather(scene));
  const wind = timed("wind", () => new Wind());
  wind.setDirection(initial.windDirection ?? 2.4);

  // --- Collider data (pure geometry, no physics backend) --------------------
  const colliders = timed("colliders", () => buildColliderData({ world, terrain, buildings, vegetation, fences }));

  // --- Post + HUD -----------------------------------------------------------
  const { post, setLook, setAO, setBloom, setSize: setPostSize } = timed("post/HUD", () => createPost(renderer, scene, camera));
  const hud = new Hud();

  // --- State ----------------------------------------------------------------
  const seasonIdx = Math.max(0, SEASONS.findIndex((s) => s.name === initial.season));
  const state: WorldViewerState = {
    hours: initial.hours ?? 10,
    dayOfYear: initial.dayOfYear ?? SEASONS[seasonIdx].dayOfYear,
    timeSpeed: initial.timeSpeed ?? 60,
    paused: false,
    look: initial.look ?? "physical",
    weather: initial.weather ?? "clear",
    labelsVisible: false,
    powerLinesVisible: power.group.visible,
    bordersVisible: true,
    trafficEnabled: true,
    windDirection: wind.direction,
    windBase: wind.base,
    fogScale: 1,
    cloudShadows: true,
    adaptive: false,
    seasonName: "summer",
  };
  const quality: QualityState = {
    dpr: renderer.getPixelRatio(),
    ao: qualityOverride.ao ?? DEFAULT_QUALITY.ao,
    bloom: qualityOverride.bloom ?? DEFAULT_QUALITY.bloom,
    mist: qualityOverride.mist ?? DEFAULT_QUALITY.mist,
    shadow: qualityOverride.shadow ?? DEFAULT_QUALITY.shadow,
  };

  if (initial.weather) weather.set(initial.weather, true);
  setLook(state.look);
  setAO(quality.ao);
  setBloom(quality.bloom);
  dayNight.mistEnabled = quality.mist;

  const seasonal: Seasonal[] = [terrain, vegetation, water, reeds, fences, buildings];
  const applyDay = (doy: number): void => {
    state.dayOfYear = doy;
    const s = seasonForDay(doy);
    state.seasonName = s.name;
    dayNight.dayOfYear = doy;
    for (const sub of seasonal) sub.setSeason(s);
  };
  applyDay(state.dayOfYear);

  // --- Module context -------------------------------------------------------
  const tickCallbacks: TickCallback[] = [];
  const onTick = (cb: TickCallback): void => {
    tickCallbacks.push(cb);
  };

  const ctx: ViewerContext = {
    world,
    scene,
    camera,
    renderer,
    heightAt,
    dayNight,
    weather,
    wind,
    colliders,
    state,
    quality,
    hud,
    onTick,
    captureStill: () => captureStill(),
    queueGpuOp: (op) => pendingGpuOps.push(op),
  };

  // --- Modules --------------------------------------------------------------
  const modules = [...rawModules];
  await timedAsync("modules init", async () => {
    for (const m of modules) {
      await m.init?.(ctx);
    }
  });

  // --- Init summary ---------------------------------------------------------
  const total = timings.reduce((sum, t) => sum + t.ms, 0);
  const summary = timings.slice().sort((a, b) => b.ms - a.ms);
  console.group(`[world-viewer] init complete — ${total.toFixed(1)} ms total`);
  console.table(summary.map((t) => ({ phase: t.phase, ms: Math.round(t.ms), percent: `${((t.ms / total) * 100).toFixed(1)}%` })));
  console.groupEnd();

  // --- Resize ---------------------------------------------------------------
  const resize = (): void => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    setPostSize(window.innerWidth, window.innerHeight);
  };
  const onResize = (): void => {
    pendingGpuOps.push(resize);
  };
  window.addEventListener("resize", onResize);

  // --- Adaptive quality ladder ----------------------------------------------
  const initialDpr = quality.dpr;
  const ladder: { down: () => void; up: () => void }[] = [
    {
      down: () => pendingGpuOps.push(() => { renderer.setPixelRatio(1); resize(); }),
      up: () => pendingGpuOps.push(() => { renderer.setPixelRatio(initialDpr); resize(); }),
    },
    { down: () => setAO(false), up: () => setAO(true) },
    {
      down: () => pendingGpuOps.push(() => dayNight.setShadowMapSize(2048)),
      up: () => pendingGpuOps.push(() => dayNight.setShadowMapSize(quality.shadow)),
    },
    { down: () => setBloom(0), up: () => setBloom(quality.bloom) },
  ];
  let qualityLevel = 0;
  let stallTime = 0;
  let recoverTime = 0;

  // --- Still capture --------------------------------------------------------
  async function captureStill(): Promise<void> {
    const ss = 2;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const dpr = renderer.getPixelRatio();
    renderer.setPixelRatio(1);
    renderer.setSize(w * ss, h * ss, false);
    setPostSize(w * ss, h * ss);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    await post.renderAsync();
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    const ctx2d = out.getContext("2d")!;
    ctx2d.imageSmoothingQuality = "high";
    ctx2d.drawImage(renderer.domElement, 0, 0, w, h);
    out.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `osm-explorer-${Date.now()}.png`;
      a.click();
      URL.revokeObjectURL(a.href);
    }, "image/png");
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    setPostSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  // --- Loop -----------------------------------------------------------------
  let last = performance.now();
  let elapsed = 0;
  let running = true;
  let activeWeather = state.weather;
  let activeLook = state.look;
  let activeDayOfYear = state.dayOfYear;
  let activeShadow = quality.shadow;
  let activeAo = quality.ao;
  let activeBloom = quality.bloom;
  let activeMist = quality.mist;
  const sunTravelView = new THREE.Vector3();

  renderer.setAnimationLoop(() => {
    if (!running) return;
    const now = performance.now();

    // Drain deferred GPU-resource mutations at a frame-safe point.
    if (!frameInFlight && !capturing) {
      if (pendingGpuOps.length > 0) {
        const ops = pendingGpuOps.splice(0);
        for (const op of ops) {
          try {
            op();
          } catch (e) {
            console.error("deferred GPU op failed:", e);
          }
        }
      }
      if (stillRequested) {
        stillRequested = false;
        capturing = true;
        captureStill().finally(() => {
          capturing = false;
        });
      }
      if (envDirty && !envCaptured) {
        dayNight.captureEnvironment();
        envDirty = false;
        envCaptured = true;
      }
    }

    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    elapsed += dt;

    if (!state.paused) {
      state.hours = (state.hours + (dt * state.timeSpeed) / 3600) % 24;
    }

    wind.setDirection(state.windDirection);
    wind.setBase(state.windBase);
    wind.update(elapsed);

    if (state.weather !== activeWeather) {
      activeWeather = state.weather;
      weather.set(activeWeather);
    }
    if (state.look !== activeLook) {
      activeLook = state.look;
      setLook(activeLook);
    }
    if (state.dayOfYear !== activeDayOfYear) {
      activeDayOfYear = state.dayOfYear;
      applyDay(activeDayOfYear);
    }
    if (quality.ao !== activeAo) {
      activeAo = quality.ao;
      setAO(activeAo);
    }
    if (quality.bloom !== activeBloom) {
      activeBloom = quality.bloom;
      setBloom(activeBloom);
    }
    if (quality.mist !== activeMist) {
      activeMist = quality.mist;
      dayNight.mistEnabled = activeMist;
    }
    if (quality.shadow !== activeShadow) {
      activeShadow = quality.shadow;
      pendingGpuOps.push(() => dayNight.setShadowMapSize(activeShadow));
    }

    dayNight.update(state.hours, ctx.player?.position ?? camera.position, weather.overcast, elapsed, wind.dir, wind.strength);
    dayNight.fogScale = state.fogScale;

    const cloudShadowStrength = state.cloudShadows ? dayNight.dayFactor * (1 - weather.overcast) * 0.22 : 0;
    terrain.setCloudShadow(cloudShadowStrength, dayNight.cloudDrift);

    lamps.update(ctx.player?.position ?? camera.position, dayNight.nightFactor);
    vegetation.update(elapsed, camera.position);
    vegetation.setWind(wind.dir, wind.strength);
    camera.updateMatrixWorld();
    sunTravelView.copy(dayNight.sunDirection).negate().transformDirection(camera.matrixWorldInverse);
    vegetation.setSun(sunTravelView, dayNight.sun.color, dayNight.dayFactor);
    water.update(elapsed);
    reeds.update(elapsed);
    labels.setVisible(state.labelsVisible);
    labels.update(camera.position);
    power.group.visible = state.powerLinesVisible;
    fences.setBordersVisible(state.bordersVisible);

    hud.tickFps(now);

    // Module updates.
    for (const m of modules) {
      m.update?.(ctx, dt, elapsed);
    }
    for (const cb of tickCallbacks) {
      cb(dt, elapsed);
    }

    // Adaptive quality.
    if (state.adaptive && hud.lastFps > 0) {
      if (hud.lastFps < 5 && qualityLevel < ladder.length) {
        recoverTime = 0;
        stallTime += dt;
        if (stallTime > 1) {
          ladder[qualityLevel].down();
          qualityLevel++;
          stallTime = 0;
        }
      } else if (hud.lastFps > 50 && qualityLevel > 0) {
        stallTime = 0;
        recoverTime += dt;
        if (recoverTime > 4) {
          qualityLevel--;
          ladder[qualityLevel].up();
          recoverTime = 0;
        }
      } else {
        stallTime = 0;
        recoverTime = 0;
      }
    }

    if (!frameInFlight && !capturing) {
      frameInFlight = true;
      post.renderAsync().finally(() => {
        frameInFlight = false;
      });
    }
  });

  function dispose(): void {
    running = false;
    renderer.setAnimationLoop(null);
    window.removeEventListener("resize", onResize);
    for (const m of modules) m.dispose?.();
    renderer.dispose();
  }

  const viewer: WorldViewer = {
    scene,
    camera,
    renderer,
    world,
    heightAt,
    colliders,
    dayNight,
    weather,
    wind,
    state,
    quality,
    hud,
    isRunning: () => running,
    captureStill: () => {
      stillRequested = true;
      return new Promise((resolve) => {
        const check = () => {
          if (!capturing && !stillRequested) {
            resolve();
          } else {
            requestAnimationFrame(check);
          }
        };
        check();
      });
    },
    dispose,
  };

  return viewer;
}
