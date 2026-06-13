/**
 * WebGPU spike — STANDALONE PROBE (not wired into the app; open
 * /probe-webgpu.html via `make dev`).
 *
 * Imports ONLY from `three/webgpu` + `three/tsl`, which both resolve to the
 * SAME build (build/three.webgpu.js) — so the whole page lives on a SINGLE
 * three instance. The dual-instance breakage that cripples `?webgpu=1` in the
 * main app (lights "not found" because their class identity comes from the
 * separate WebGL `three` build; `Sky` ShaderMaterial "not compatible") cannot
 * happen here. Hard rules for this file:
 *   - NO `import ... from "three"` (that's the WebGL build = second instance).
 *   - NO `three/addons/*` (addons import "three", reintroducing the 2nd copy).
 *   - NO postprocessing / n8ao (WebGL + EffectComposer only).
 *
 * Goal: a LIT, CORRECT WebGPU render to (1) get a fair perf read on the M4 Pro
 * and (2) prove the TSL NodeMaterial porting pattern terrain.ts/vegetation.ts
 * will need. The ground material ports terrain.ts's signature moves to TSL:
 * low-frequency landuse-tint patches + a time-drifting cloud-shadow darkening.
 */

import * as THREE from "three/webgpu";
import { Fn, vec3, mix, smoothstep, time, positionWorld, mx_noise_float } from "three/tsl";

const hud = document.getElementById("hud") as HTMLDivElement;

// --- Renderer ----------------------------------------------------------------
const renderer = new THREE.WebGPURenderer({ antialias: true, powerPreference: "high-performance" });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
document.body.appendChild(renderer.domElement);

// WebGPU device handshake — must finish before the first render.
await renderer.init();

// --- Scene + camera ----------------------------------------------------------
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9ec6e6);

const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 3000);

// --- Lights (the exact node-light types that FAILED in the dual-instance app) -
const sun = new THREE.DirectionalLight(0xfff3e0, 3.0);
sun.position.set(220, 300, 140);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
const sc = sun.shadow.camera;
sc.left = -350;
sc.right = 350;
sc.top = 350;
sc.bottom = -350;
sc.near = 1;
sc.far = 900;
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.5;
scene.add(sun);
scene.add(sun.target);

// Saturated blue sky-fill (mirrors the project's hemisphere split).
const hemi = new THREE.HemisphereLight(0x9fc4ff, 0x4a4030, 0.6);
scene.add(hemi);

// --- Ground: a TSL material porting terrain.ts's key shading -----------------
// colorNode runs per-fragment on the GPU. positionWorld is the fragment's world
// position; .xz is the ground plane. This is the pattern the real terrain port
// follows — just with more layers (snow, furrows, anti-tiling macro wave).
const groundColorNode = Fn(() => {
  const p = positionWorld;

  // Landuse-like patches: low-frequency noise blends grass <-> dirt.
  const patch = mx_noise_float(p.mul(0.012)).mul(0.5).add(0.5);
  const grass = vec3(0.24, 0.40, 0.16);
  const dirt = vec3(0.46, 0.37, 0.25);
  const base = mix(grass, dirt, patch);

  // Drifting cloud shadow: a second, larger-scale noise scrolled by time darkens
  // the ground — the same effect terrain.ts bakes via a scrolling noise patch.
  const cloud = mx_noise_float(p.mul(0.006).add(vec3(time.mul(3.0), 0.0, time.mul(1.0)))).mul(0.5).add(0.5);
  const shade = smoothstep(0.45, 0.75, cloud).mul(0.4);

  return base.mul(shade.oneMinus());
});

const groundMat = new THREE.MeshStandardNodeMaterial({ roughness: 0.95, metalness: 0.0 });
groundMat.colorNode = groundColorNode();
const ground = new THREE.Mesh(new THREE.PlaneGeometry(2000, 2000, 1, 1), groundMat);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

// --- "Buildings": instanced boxes to load the GPU + exercise shadow casting --
const COUNT = 625; // 25 x 25 grid
const boxGeo = new THREE.BoxGeometry(1, 1, 1);
const boxMat = new THREE.MeshStandardNodeMaterial({ color: 0xb9a98f, roughness: 0.8, metalness: 0.0 });
const boxes = new THREE.InstancedMesh(boxGeo, boxMat, COUNT);
boxes.castShadow = true;
boxes.receiveShadow = true;

const mat = new THREE.Matrix4();
const rot = new THREE.Quaternion();
const scl = new THREE.Vector3();
const pos = new THREE.Vector3();
// Deterministic pseudo-random layout (Math.random not needed; integer hashes
// keep it reproducible run-to-run for stable perf comparison).
for (let i = 0; i < COUNT; i++) {
  const gx = (i % 25) - 12;
  const gz = Math.floor(i / 25) - 12;
  const jitterX = (((i * 73) % 17) / 17 - 0.5) * 0.6;
  const jitterZ = (((i * 131) % 19) / 19 - 0.5) * 0.6;
  const h = 6 + ((i * 53) % 42);
  pos.set((gx + jitterX) * 34, h / 2, (gz + jitterZ) * 34);
  scl.set(8 + ((i * 29) % 8), h, 8 + ((i * 37) % 8));
  mat.compose(pos, rot, scl);
  boxes.setMatrixAt(i, mat);
}
boxes.instanceMatrix.needsUpdate = true;
scene.add(boxes);

// --- Resize ------------------------------------------------------------------
window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// --- Backend readout + FPS ---------------------------------------------------
// Confirms we're truly on WebGPU and not silently on the WebGL2 fallback.
const isWebGPU = Boolean((renderer.backend as { isWebGPUBackend?: boolean })?.isWebGPUBackend);
const backendLabel = isWebGPU ? "WebGPU" : "WebGL2 fallback";

let frames = 0;
let fpsLast = performance.now();
let fps = 0;

// --- Loop: slow auto-orbit so perf is steady and the scene reads as 3D -------
const start = performance.now();
renderer.setAnimationLoop(() => {
  const now = performance.now();
  const elapsed = (now - start) / 1000;
  const radius = 320;
  camera.position.set(Math.cos(elapsed * 0.12) * radius, 130, Math.sin(elapsed * 0.12) * radius);
  camera.lookAt(0, 10, 0);

  renderer.render(scene, camera);

  frames++;
  if (now - fpsLast >= 500) {
    fps = Math.round((frames * 1000) / (now - fpsLast));
    frames = 0;
    fpsLast = now;
    hud.textContent =
      `backend : ${backendLabel}\n` +
      `fps     : ${fps}\n` +
      `content : ${COUNT} shadow-casting boxes + TSL ground\n` +
      `dpr     : ${renderer.getPixelRatio()}   ${window.innerWidth}×${window.innerHeight}`;
  }
});
