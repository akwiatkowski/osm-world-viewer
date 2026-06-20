/**
 * Entry point: load world.json, build the scene, wire physics + effects,
 * run the loop. Physics steps at a fixed 60 Hz inside an accumulator;
 * rendering runs at display refresh.
 */

import RAPIER from "@dimforge/rapier3d-compat";
import * as THREE from "three";
// WebGPU migration (ADR-12): the renderer is the one symbol the regular `three`
// types lack (they're WebGL-build types). Import it explicitly from the WebGPU
// entrypoint; the Vite alias makes the rest of `three` resolve to the same build.
import { WebGPURenderer } from "three/webgpu";
import { buildBackdrop } from "@world-viewer/core/area/backdrop";
import { buildBuildings } from "@world-viewer/core/area/buildings";
import { createPost, type LookMode } from "@world-viewer/core/post";
import { buildCemeteries } from "@world-viewer/core/area/cemeteries";
import { buildFences } from "@world-viewer/core/area/fences";
import { buildLandmarks } from "@world-viewer/core/area/landmarks";
import { buildLabels } from "@world-viewer/core/area/labels";
import { buildLamps } from "@world-viewer/core/area/lamps";
import { buildPowerLines } from "@world-viewer/core/area/power";
import { buildRails } from "@world-viewer/core/area/rails";
import { SchematicMap } from "@world-viewer/modules/minimapModule";
import { buildStaticColliders, Player } from "@world-viewer/modules/fpsPlayerModule";
import { buildReeds } from "@world-viewer/core/area/reeds";
import { buildRoads } from "@world-viewer/core/area/roads";
import { buildTraffic } from "@world-viewer/modules/proceduralTrafficModule";
import { ControlPanel } from "@world-viewer/modules/controlPanelModule";
import { loadManifest, loadWorld, resolvePlace } from "@world-viewer-app/places";
import { SEASONS, seasonForDay, type Seasonal } from "@world-viewer/core/atmosphere/season";
import { DayNight } from "@world-viewer/core/atmosphere/sky";
import { Terrain } from "@world-viewer/core/area/terrain";
import { loadTransit } from "@world-viewer/modules/transitModule";
import { Hud, showError } from "@world-viewer/core/hud";
import { buildVegetation } from "@world-viewer/core/area/vegetation";
import { buildWater } from "@world-viewer/core/area/water";
import { Weather } from "@world-viewer/core/atmosphere/weather";
import { Wind } from "@world-viewer/core/atmosphere/wind";

const PHYSICS_DT = 1 / 60;

/**
 * "📷 Render still": render one supersampled (2×) frame, downscale to a
 * high-quality PNG and download it, then restore the live renderer/post size.
 * Self-contained so init() doesn't carry the buffer-juggling inline.
 */
function makeCaptureStill(
  renderer: WebGPURenderer,
  post: { renderAsync(): Promise<unknown> },
  camera: THREE.PerspectiveCamera,
  setPostSize: (w: number, h: number) => void,
): () => Promise<void> {
  return async () => {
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
    const ctx = out.getContext("2d")!;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(renderer.domElement, 0, 0, w, h);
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
  };
}

async function init(): Promise<void> {
  // Which place are we loading? The manifest lists every prepared place; the
  // ?place=<slug> query picks one (default: the first). Switching place in the
  // panel just sets the query and reloads — the scene is built once at startup.
  const manifest = await loadManifest();
  const requestedPlace = new URLSearchParams(location.search).get("place");
  const place = resolvePlace(manifest, requestedPlace);
  if (!place) {
    throw new Error("No cells extracted yet — run the Miasteczko extractor (engines=[:render3d]).");
  }
  const slug = place.slug;

  const [world] = await Promise.all([
    loadWorld(place.cell),
    RAPIER.init(),
  ]);

  // WebGPU migration (ADR-12): WebGPURenderer is now the ONLY renderer. The Vite
  // alias ^three$ -> three/webgpu makes every `import * as THREE from "three"`
  // resolve to the WebGPU build at runtime (a single instance — so node lights
  // and materials share class identity with the renderer).
  const renderer = new WebGPURenderer({ antialias: true, powerPreference: "high-performance" });
  await renderer.init(); // WebGPU device handshake — must complete before first render.
  // Cap DPR at 2: retina at full 2x+ DPR with AO is the main MacBook killer.
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  // ACES tone mapping runs on the renderer. The pmndrs composer that used to do
  // this is gone; the node post chain that replaces it lands in a later phase.
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  document.body.appendChild(renderer.domElement);

  // WebGPU resource mutations (renderer resize, shadow-map realloc, PMREM env
  // capture) MUST NOT run mid-frame: destroying a texture/target while an
  // unawaited renderAsync from the previous frame still references it crashes the
  // device. Queue them here; the loop drains them only when no frame is in flight.
  // `frameInFlight` also serializes rendering so frames never overlap. (WebGL
  // tolerated mid-frame disposal; WebGPU does not.) Declared up here so the
  // DayNight env-capture callback below can enqueue into it.
  const pendingGpuOps: Array<() => void> = [];
  let frameInFlight = false;
  // "📷 Render still" (panel): captured at a frame-safe point; the loop pauses
  // rendering while `capturing` so the renderer isn't resized mid-frame.
  let stillRequested = false;
  let capturing = false;

  // IBL is captured ONCE, then static. PMREM.fromScene is a synchronous GPU pass
  // (cube render + prefilter, no async variant) — it stalls the whole frame for
  // ~a second every time it runs, which is far too visible to do at runtime. So
  // we capture a single env map on the first dirty (during load, where the hitch
  // is hidden) and never re-capture. Reflections are subtle, so a fixed sky env
  // (vs one tracking the sun) is barely perceptible. The capture still runs only
  // when no frame is in flight (it disposes/allocates a render target).
  let envDirty = false;
  let envCaptured = false;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(72, window.innerWidth / window.innerHeight, 0.1, 5000);

  // --- World construction ---------------------------------------------------
  const terrain = new Terrain(world);
  const heightAt = (x: number, z: number): number => terrain.heightAt(x, z);
  scene.add(terrain.mesh);

  // Distant terrain backdrop (coarse DEM ring) — older worlds omit it.
  if (world.backdrop) scene.add(buildBackdrop(world.backdrop, world.sizeMeters / 2));

  const buildings = buildBuildings(world, heightAt);
  scene.add(buildings.group);

  scene.add(buildRoads(world, heightAt));

  // Railways: ballast + rails + sleepers, platforms (station names are labels).
  scene.add(buildRails(world, heightAt));

  const vegetation = buildVegetation(world, heightAt);
  scene.add(vegetation.group);

  const water = buildWater(world, terrain);
  scene.add(water.group);

  const reeds = buildReeds(world, heightAt);
  scene.add(reeds.group);

  // Cemeteries: headstones + a low perimeter wall (landuse=cemetery).
  scene.add(buildCemeteries(world, heightAt));

  // man_made landmarks (water towers, silos, chimneys, masts) + wayside POIs.
  scene.add(buildLandmarks(world, heightAt));

  // Property boundaries: fences, walls, hedges (only walls collide).
  const fences = buildFences(world, heightAt);
  scene.add(fences.group);

  // Overhead power lines: poles + catenary wires (procedural fallback when OSM
  // maps none). Togglable in the panel.
  const power = buildPowerLines(world, heightAt);
  scene.add(power.group);

  // Floating place & street labels (hidden until toggled with L / panel).
  const labels = buildLabels(world, heightAt);
  scene.add(labels.group);

  // DayNight takes the WebGPURenderer directly now (PMREM IBL capture +
  // toneMappingExposure both need it). onEnvDirty just FLAGS the env dirty; the
  // loop debounces + runs captureEnvironment at a frame-safe point (it disposes
  // the previous env target, which is illegal mid-submit on WebGPU).
  const dayNight = new DayNight(scene, renderer, world.lat, () => {
    envDirty = true;
  });
  // High enough to cross bloom's 1.0 luminance threshold at night exposure.
  dayNight.addNightEmissive(buildings.litGlass, 3.5);
  // Warm light pools on the ground under lit windows — the "inverted shadows".
  dayNight.addNightGlow(buildings.windowGlow.mat, 0.9, buildings.windowGlow.mesh);

  const lamps = buildLamps(world, heightAt, dayNight);
  scene.add(lamps.group);

  // Moving traffic: trains/buses/bikes with night headlights + emissive glow.
  const traffic = buildTraffic(world, heightAt, dayNight);
  scene.add(traffic.group);

  // TEMPORARY: Miasteczko transit PoC overlay (Szamocin only; no-op elsewhere).
  const transit = await loadTransit(scene, heightAt, place.cell);

  const weather = new Weather(scene);

  // Shared wind: one direction + strength driving foliage sway, cloud/mist
  // drift and rain/snow slant coherently. Panel will expose direction/strength.
  const wind = new Wind();
  wind.setDirection(2.4); // a default south-westerly-ish drift

  // --- Physics ----------------------------------------------------------------
  const physics = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  buildStaticColliders(physics, terrain.colliderData(), { vertices: buildings.colliderVertices, indices: buildings.colliderIndices }, vegetation.treeColliders);
  // Only walls block movement (fences/plot borders + hedges are passable, so
  // excluded upstream — keeps the panel "borders" toggle from leaving ghosts).
  if (fences.colliderIndices.length > 0) {
    physics.createCollider(RAPIER.ColliderDesc.trimesh(fences.colliderVertices, fences.colliderIndices));
  }

  // Spawn on the road point closest to the tile center — guaranteed to be
  // outdoors and walkable (v1 lesson: never spawn inside a building).
  let spawn = new THREE.Vector3(0, terrain.heightAt(0, 0) + 2, 0);
  let bestDist = Infinity;
  for (const road of world.roads) {
    for (const [x, z] of road.path) {
      const d = x * x + z * z;
      if (d < bestDist) {
        bestDist = d;
        spawn = new THREE.Vector3(x, terrain.heightAt(x, z) + 1.5, z);
      }
    }
  }
  // Debug/verification hooks: ?x=…&z=…&yaw=…&hours=…&weather=rain
  const params = new URLSearchParams(location.search);
  if (params.has("x") || params.has("z")) {
    const px = parseFloat(params.get("x") ?? "0");
    const pz = parseFloat(params.get("z") ?? "0");
    spawn = new THREE.Vector3(px, terrain.heightAt(px, pz) + 1.5, pz);
  }
  const player = new Player(physics, spawn, camera, renderer.domElement);
  if (params.has("yaw")) player.yaw = parseFloat(params.get("yaw")!);
  if (params.has("pitch")) player.pitch = parseFloat(params.get("pitch")!);

  // --- Post + HUD ---------------------------------------------------------------
  // WebGPU node post chain (ADR-12 Phase 3): bloom + color grade + vignette + ACES.
  const { post, setLook, setAO, setBloom, setSize: setPostSize } = createPost(renderer, scene, camera);
  const hud = new Hud();

  // --- Time of day state ----------------------------------------------------------
  let hours = params.has("hours") ? parseFloat(params.get("hours")!) : 10;
  let timeSpeed = 60; // game-seconds per real-second (x60: 1 game-min/sec)
  let timePaused = false;

  // Color-grade look preset. The warm-light/blue-shadow split comes from the
  // lighting; this just seasons it (G cycles; the panel owns it too).
  const LOOK_MODES: LookMode[] = ["physical", "cinematic", "saturated"];
  let lookIdx = Math.max(0, LOOK_MODES.indexOf(params.get("look") as LookMode));
  setLook(LOOK_MODES[lookIdx]);
  const weatherParam = params.get("weather");
  if (weatherParam === "rain" || weatherParam === "snow") weather.set(weatherParam, true);

  // Date drives BOTH the sun (declination) and nature (interpolated foliage /
  // snow / ice via seasonForDay). seasonIdx tracks the nearest keyframe for the
  // N-key snap; ?season= or ?date= (day-of-year) pick the start.
  let seasonIdx = Math.max(0, SEASONS.findIndex((s) => s.name === params.get("season")));
  let dayOfYear = params.has("date") ? parseFloat(params.get("date")!) : SEASONS[seasonIdx].dayOfYear;
  let seasonName = "summer";
  // Subsystems that repaint on a season change (only setSeason is common across
  // them — update/setSun/setWind signatures genuinely differ, so they stay
  // per-subsystem in the loop).
  const seasonal: Seasonal[] = [terrain, vegetation, water, reeds, fences, buildings];
  const applyDay = (doy: number): void => {
    dayOfYear = doy;
    const s = seasonForDay(doy);
    seasonName = s.name;
    dayNight.dayOfYear = doy;
    for (const sub of seasonal) sub.setSeason(s);
  };
  applyDay(dayOfYear);

  // State changes are reflected in the control panel's live readout (no
  // always-on HUD) — keys just mutate state.
  window.addEventListener("keydown", (e) => {
    switch (e.code) {
      case "KeyC":
        weather.cycle();
        break;
      case "KeyN":
        seasonIdx = (seasonIdx + 1) % SEASONS.length;
        applyDay(SEASONS[seasonIdx].dayOfYear);
        break;
      case "KeyP":
        timePaused = !timePaused;
        break;
      case "BracketLeft":
        timeSpeed = Math.max(1, timeSpeed / 2);
        break;
      case "BracketRight":
        timeSpeed = Math.min(1920, timeSpeed * 2);
        break;
      case "KeyG":
        lookIdx = (lookIdx + 1) % LOOK_MODES.length;
        setLook(LOOK_MODES[lookIdx]);
        break;
      case "KeyL":
        labels.setVisible(!labels.isVisible());
        break;
      case "KeyV":
        traffic.setEnabled(!traffic.isEnabled());
        break;
      case "Digit1": hours = 7; break;
      case "Digit2": hours = 12; break;
      case "Digit3": hours = 18.5; break;
      case "Digit4": hours = 0; break;
      default: return; // unhandled key (movement etc.)
    }
  });

  const resize = (): void => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    setPostSize(window.innerWidth, window.innerHeight);
  };
  window.addEventListener("resize", () => pendingGpuOps.push(resize));

  // --- Control panel (Tab) ----------------------------------------------------------
  // Quality knobs the panel drives. Adaptive degrade flips these on a sustained
  // sub-5-fps stall when enabled (emergency floor, Olek's spec).
  let adaptive = false;
  let cloudShadows = true;
  const canvas = renderer.domElement;
  const panel = new ControlPanel({
    worldName: world.name,
    lat: world.lat,
    places: manifest,
    currentSlug: slug,
    // Switching place = set ?place= and reload; the scene is built once at boot.
    onSelectPlace: (next) => {
      if (next === slug) return;
      const url = new URL(location.href);
      url.searchParams.set("place", next);
      location.assign(url.toString());
    },
    windDirDeg: THREE.MathUtils.radToDeg(wind.direction),
    powerLines: power.group.visible,
    borders: true,
    traffic: traffic.isEnabled(),
    quality: { dpr: renderer.getPixelRatio(), ao: true, bloom: 0.55, mist: true, cloudShadows: true, shadow: 4096, fogScale: 1, adaptive: false },
    setHours: (h) => { hours = h; },
    setDayOfYear: (d) => { applyDay(d); },
    setSpeed: (s) => { timeSpeed = THREE.MathUtils.clamp(s, 1, 3600); },
    setPaused: (p) => { timePaused = p; },
    setLook: (m) => { lookIdx = LOOK_MODES.indexOf(m); setLook(m); },
    setWeather: (k) => { weather.set(k); },
    setLabels: (b) => { labels.setVisible(b); },
    setPowerLines: (b) => { power.group.visible = b; },
    setBorders: (b) => { fences.setBordersVisible(b); },
    setTraffic: (b) => { traffic.setEnabled(b); },
    setWindDirDeg: (deg) => wind.setDirection(THREE.MathUtils.degToRad(deg)),
    setWindBase: (v) => wind.setBase(v),
    setFogScale: (v) => { dayNight.fogScale = v; },
    // DPR + shadow-map size reallocate GPU resources — defer to a frame-safe point.
    setDpr: (v) => pendingGpuOps.push(() => { renderer.setPixelRatio(v); resize(); }),
    setAO: (b) => setAO(b),
    setBloom: (v) => setBloom(v),
    setMist: (b) => { dayNight.mistEnabled = b; },
    setCloudShadows: (b) => { cloudShadows = b; },
    setShadow: (size) => pendingGpuOps.push(() => dayNight.setShadowMapSize(size)),
    setAdaptive: (b) => { adaptive = b; },
    onRenderStill: () => { stillRequested = true; },
    onOpenChange: (open) => {
      player.setInputEnabled(!open);
      if (open) document.exitPointerLock();
      else canvas.requestPointerLock?.();
    },
  });
  // Whole-tile schematic map, folded into the panel (rendered only while it's
  // open). Clicking it teleports: clamp to the tile (terrain collider only
  // covers it) and snap to the ground, keeping the current facing.
  const teleHalf = world.sizeMeters / 2;
  const minimap = new SchematicMap(world, panel.minimapContainer(), (x, z) => {
    const cx = THREE.MathUtils.clamp(x, -teleHalf, teleHalf);
    const cz = THREE.MathUtils.clamp(z, -teleHalf, teleHalf);
    player.teleport(new THREE.Vector3(cx, terrain.heightAt(cx, cz) + 1.5, cz));
  });

  // Adaptive quality ladder. A sustained sub-5-fps stall steps DOWN one rung;
  // a sustained comfortable framerate steps back UP, restoring the rung's
  // setting. (Emergency floor — if the user tweaks these in the panel during an
  // active degrade, recovery restores the defaults below.)
  const initialDpr = renderer.getPixelRatio();
  const ladder: { down: () => void; up: () => void }[] = [
    { down: () => pendingGpuOps.push(() => { renderer.setPixelRatio(1); resize(); }), up: () => pendingGpuOps.push(() => { renderer.setPixelRatio(initialDpr); resize(); }) },
    { down: () => setAO(false), up: () => setAO(true) },
    { down: () => pendingGpuOps.push(() => dayNight.setShadowMapSize(2048)), up: () => pendingGpuOps.push(() => dayNight.setShadowMapSize(4096)) },
    { down: () => setBloom(0), up: () => setBloom(0.55) },
  ];
  let qualityLevel = 0; // 0 = full quality; higher = more rungs dropped
  let stallTime = 0;
  let recoverTime = 0;

  // --- Loop -------------------------------------------------------------------------
  let accumulator = 0;
  let last = performance.now();
  let elapsed = 0;
  const sunTravelView = new THREE.Vector3(); // sun→scene direction, view space

  // Supersampled PNG capture: render the post chain at 2x the window, downscale
  // into a 2D canvas (clean AA), and download. The loop pauses rendering while
  // `capturing` so the renderer isn't resized out from under an in-flight frame.
  const captureStill = makeCaptureStill(renderer, post, camera, setPostSize);

  renderer.setAnimationLoop(() => {
    const now = performance.now();

    // Apply queued GPU-resource changes (DPR/resize/shadow realloc) + the debounced
    // IBL re-capture only when no frame is in flight — a safe point where no submit
    // references the resources.
    if (!frameInFlight && !capturing) {
      if (pendingGpuOps.length > 0) {
        // Drain ATOMICALLY (splice clears first) and isolate failures: a throwing
        // op must never wedge the queue into re-running it every frame. (e.g. a
        // window resize that lands before the post chain's first render makes
        // bloom.setSize throw — harmless; the chain sizes itself on first render.)
        const ops = pendingGpuOps.splice(0);
        for (const op of ops) {
          try {
            op();
          } catch (e) {
            console.error("deferred GPU op failed:", e);
          }
        }
      }
      // Render-still capture (panel button): pause the loop's rendering while it
      // resizes + renders + downloads, then restores.
      if (stillRequested) {
        stillRequested = false;
        capturing = true;
        captureStill().finally(() => {
          capturing = false;
        });
      }
      // Capture the env map ONCE (first dirty, during load) then never again —
      // PMREM stalls the frame ~1s, unacceptable at runtime. Static env reflects
      // a fixed sky; fine because reflections are subtle.
      if (envDirty && !envCaptured) {
        dayNight.captureEnvironment();
        envDirty = false;
        envCaptured = true;
      }
    }

    // Clamp huge gaps (tab switch) so physics doesn't spiral.
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    elapsed += dt;

    accumulator += dt;
    while (accumulator >= PHYSICS_DT) {
      player.step(PHYSICS_DT);
      accumulator -= PHYSICS_DT;
    }
    player.syncCamera();

    if (!timePaused) {
      hours = (hours + (dt * timeSpeed) / 3600) % 24;
    }

    wind.update(elapsed);
    dayNight.update(hours, player.position, weather.overcast, elapsed, wind.dir, wind.strength);
    // Cloud shadows: subtle, only with sun up + clear-ish sky, tracking the
    // cloud sheet's drift. Off when toggled or under overcast (already grey).
    const cloudShadowStrength = cloudShadows ? dayNight.dayFactor * (1 - weather.overcast) * 0.22 : 0;
    terrain.setCloudShadow(cloudShadowStrength, dayNight.cloudDrift);
    lamps.update(player.position, dayNight.nightFactor);
    traffic.update(dt, player.position, dayNight.nightFactor);
    transit?.update(dt); // TEMPORARY transit PoC (null off-Szamocin)
    weather.update(dt, elapsed, camera.position, wind.dir, wind.strength);
    vegetation.update(elapsed, camera.position);
    vegetation.setWind(wind.dir, wind.strength);
    // Leaf backlight: sun travel direction (sun→scene) in view space.
    camera.updateMatrixWorld();
    sunTravelView.copy(dayNight.sunDirection).negate().transformDirection(camera.matrixWorldInverse);
    vegetation.setSun(sunTravelView, dayNight.sun.color, dayNight.dayFactor);
    water.update(elapsed);
    reeds.update(elapsed);
    labels.update(camera.position);

    hud.tickFps(now);
    if (panel.isOpen()) {
      minimap.update(player.position, player.yaw, now);
      panel.update({
        hours,
        fps: hud.lastFps,
        dayOfYear,
        timeSpeed,
        paused: timePaused,
        look: LOOK_MODES[lookIdx],
        weather: weather.kind,
        seasonName,
        windBase: wind.base,
        labels: labels.isVisible(),
      });
    }

    // Adaptive quality: drop a rung after 1 s below 5 fps; restore a rung after
    // 4 s comfortably above 50 fps.
    if (adaptive && hud.lastFps > 0) {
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

    // Serialize rendering: don't issue a new frame while the previous renderAsync
    // is still in flight, so the queued resource mutations above never race a
    // submit (and frames don't pile up when the GPU is slow).
    if (!frameInFlight && !capturing) {
      frameInFlight = true;
      // Render through the node post chain (scene pass + bloom/grade/vignette/ACES).
      post.renderAsync().finally(() => {
        frameInFlight = false;
      });
    }
  });
}

init().catch((err) => {
  console.error(err);
  showError(`Failed to start:\n\n${err.message ?? err}`);
});
