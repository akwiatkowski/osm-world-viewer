/**
 * TEMPORARY transit PoC overlay (throwaway — not the clean integration).
 *
 * Drops Miasteczko's simulated buses onto the 3D scene: a marker per stop, a
 * colored line per route, and InstancedMesh buses that glide there-and-back
 * along each route's polyline driven by a module-level sim clock. Coordinates
 * in transit.json are ALREADY in this viewer's local-meter frame (+X east,
 * +Z south, origin = scene center), so no projection is needed.
 *
 * Hardcoded file path + target cell on purpose. The proper version (place-system
 * hookup, gzip, occupancy color, graceful fallback) comes later.
 */

import * as THREE from "three";
import { dampAngle, smoothPath } from "@world-viewer/geometry";

/** Heading-damping responsiveness for buses (matches traffic.ts feel). */
const YAW_LAMBDA = 4;

/** Served from web/public/transit.json (symlink to the microsim output). */
const TRANSIT_URL = "transit.json";
/** Only overlay onto the Szamocin scene the data belongs to. */
const TARGET_CELL = "52.999_17.071";

/** Sim clock, minutes-from-midnight. Starts at 06:00; advances each frame. */
let clockMin = 360;
/** 1 sim-minute per real second (so a full day ≈ 24 s). */
const SIM_MIN_PER_SEC = 60;

interface RawStop { x: number; z: number; name: string; }
interface RawRoute {
  color: string;
  polyline: [number, number][];
  timetable: { departures: number[]; roundTripMin: number };
}
interface TransitJson { stops: RawStop[]; routes: RawRoute[]; }

/** Per-route precompute: cumulative arc-length lookup + the bus instances. */
interface Route {
  pts: [number, number][];
  /** cum[i] = length from pts[0] to pts[i]; cum[last] = total. */
  cum: number[];
  total: number;
  departures: number[];
  roundTripMin: number;
  mesh: THREE.InstancedMesh;
  /** Per-departure eased heading + whether it's been seeded (so spawns snap). */
  yaw: Float64Array;
  yawInit: Uint8Array;
}

export interface TransitOverlay {
  /** Advance the clock and reposition all active buses. Call once per frame. */
  update(dt: number): void;
}

/** Point (and travel direction) at fraction `u` (0..1) of the polyline length. */
function alongPolyline(r: Route, u: number): { x: number; z: number; dx: number; dz: number } {
  const target = THREE.MathUtils.clamp(u, 0, 1) * r.total;
  // Walk segments until the cumulative length passes `target`.
  let i = 1;
  while (i < r.cum.length && r.cum[i] < target) i++;
  const a = r.pts[i - 1];
  const b = r.pts[i] ?? a;
  const segLen = r.cum[i] - r.cum[i - 1] || 1;
  const t = (target - r.cum[i - 1]) / segLen;
  return {
    x: a[0] + (b[0] - a[0]) * t,
    z: a[1] + (b[1] - a[1]) * t,
    dx: b[0] - a[0],
    dz: b[1] - a[1],
  };
}

/** Tiny fixed HH:MM readout so you can see the clock advance. */
function makeClockReadout(): HTMLDivElement {
  const el = document.createElement("div");
  el.style.cssText =
    "position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:50;" +
    "font:600 14px ui-monospace,monospace;color:#fff;background:rgba(0,0,0,.55);" +
    "padding:3px 8px;border-radius:6px;pointer-events:none";
  document.body.appendChild(el);
  return el;
}

export async function loadTransit(
  scene: THREE.Scene,
  getGroundY: (x: number, z: number) => number,
  cell: string,
): Promise<TransitOverlay | null> {
  if (cell !== TARGET_CELL) return null; // data only matches the Szamocin scene

  const res = await fetch(TRANSIT_URL);
  if (!res.ok) return null;
  const data = (await res.json()) as TransitJson;

  const group = new THREE.Group();
  group.name = "transit-overlay";
  scene.add(group);

  // --- Stops: a small post at each. ---
  const stopGeo = new THREE.CylinderGeometry(2, 2, 6, 8);
  const stopMat = new THREE.MeshStandardMaterial({ color: 0xffd400, emissive: 0x554800, emissiveIntensity: 0.6 });
  const stops = new THREE.InstancedMesh(stopGeo, stopMat, data.stops.length);
  const dummy = new THREE.Object3D();
  data.stops.forEach((s, i) => {
    dummy.position.set(s.x, getGroundY(s.x, s.z) + 3, s.z);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    stops.setMatrixAt(i, dummy.matrix);
  });
  stops.instanceMatrix.needsUpdate = true;
  group.add(stops);

  // --- Routes: a lifted line + a bus InstancedMesh, per route. ---
  // Buses glow (emissive) so they read at any time of day; box is long on +Z.
  const busGeo = new THREE.BoxGeometry(6, 6, 16);
  const routes: Route[] = data.routes.map((r) => {
    const col = new THREE.Color(r.color);

    // Route line, lifted just above the ground it follows.
    const linePts = r.polyline.map((p) => new THREE.Vector3(p[0], getGroundY(p[0], p[1]) + 1.5, p[1]));
    const lineGeo = new THREE.BufferGeometry().setFromPoints(linePts);
    group.add(new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: col })));

    // Round the road-following polyline into a smooth curve, then take its
    // cumulative arc lengths so buses glide along the curve, not the corners.
    const pts = smoothPath(r.polyline, 6) as [number, number][];
    const cum = [0];
    for (let i = 1; i < pts.length; i++) {
      const dx = pts[i][0] - pts[i - 1][0];
      const dz = pts[i][1] - pts[i - 1][1];
      cum.push(cum[i - 1] + Math.hypot(dx, dz));
    }

    // Capacity = #departures (a route can never have more buses live than that).
    const cap = Math.max(8, r.timetable.departures.length);
    const busMat = new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 0.5 });
    const mesh = new THREE.InstancedMesh(busGeo, busMat, cap);
    mesh.count = 0;
    mesh.frustumCulled = false; // count changes each frame; skip stale-bounds culling
    group.add(mesh);

    const nDep = r.timetable.departures.length;
    return {
      pts, cum, total: cum[cum.length - 1] || 1,
      departures: r.timetable.departures, roundTripMin: r.timetable.roundTripMin, mesh,
      yaw: new Float64Array(nDep), yawInit: new Uint8Array(nDep),
    };
  });

  const clockEl = makeClockReadout();
  // Scrub the clock with , / .  (±15 sim-min) — minimal, no slider lib.
  window.addEventListener("keydown", (e) => {
    if (e.key === ",") clockMin = (clockMin + 1440 - 15) % 1440;
    else if (e.key === ".") clockMin = (clockMin + 15) % 1440;
  });

  const busDummy = new THREE.Object3D();

  return {
    update(dt: number): void {
      clockMin = (clockMin + dt * SIM_MIN_PER_SEC) % 1440;
      const hh = Math.floor(clockMin / 60);
      const mm = Math.floor(clockMin % 60);
      clockEl.textContent = `transit ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;

      for (const r of routes) {
        let n = 0;
        for (let di = 0; di < r.departures.length; di++) {
          const since = clockMin - r.departures[di];
          if (since < 0 || since > r.roundTripMin) {
            r.yawInit[di] = 0; // off the road now; next trip starts fresh
            continue;
          }
          const frac = since / r.roundTripMin;               // 0..1 over the round trip
          const u = frac < 0.5 ? frac * 2 : (1 - frac) * 2;   // there-and-back along the line
          const p = alongPolyline(r, u);
          // Buses run backward on the return leg, so flip the facing for u falling.
          const target = frac < 0.5 ? Math.atan2(p.dx, p.dz) : Math.atan2(-p.dx, -p.dz);
          if (r.yawInit[di]) r.yaw[di] = dampAngle(r.yaw[di], target, YAW_LAMBDA, dt);
          else { r.yaw[di] = target; r.yawInit[di] = 1; }
          busDummy.position.set(p.x, getGroundY(p.x, p.z) + 4, p.z);
          busDummy.rotation.set(0, r.yaw[di], 0);
          busDummy.updateMatrix();
          r.mesh.setMatrixAt(n++, busDummy.matrix);
        }
      r.mesh.count = n;
      r.mesh.instanceMatrix.needsUpdate = true;
      }
    },
  };
}

import type { ViewerContext, ViewerModule } from "@world-viewer/modules/module";

export interface TransitModuleOptions {
  /** Quantized cell key the transit data belongs to (e.g. "52.999_17.071"). */
  cell: string;
}

/** Module wrapper for the temporary transit PoC overlay. */
export function createTransitModule(options: TransitModuleOptions): ViewerModule {
  let transit: { update(dt: number): void } | null = null;
  return {
    name: "transit-poc",
    async init(ctx: ViewerContext): Promise<void> {
      transit = await loadTransit(ctx.scene, ctx.heightAt, options.cell);
    },
    update(_ctx: ViewerContext, dt: number): void {
      transit?.update(dt);
    },
    dispose(): void {
      transit = null;
    },
  };
}
