/**
 * Moving traffic: trains, buses and bicycles roaming the world with dynamic
 * night lighting. Round 1 = vehicles only (pedestrians come later).
 *
 * Every agent is a rigid mesh driven by a Route (timestamped waypoints) from a
 * pluggable RouteSource — see routegraph.ts for the why. Movement is purely
 * KINEMATIC (we lerp along the route and drape onto terrain); no Rapier bodies,
 * no collision. That's plenty convincing for traffic seen from the street.
 *
 * Lighting follows the lamps.ts playbook, which the WebGPU backend forces on us:
 *   - Tail lights, lit windows, bike LEDs → emissive material + bloom only. No
 *     real light, so it scales to dozens of agents for free.
 *   - Head lights → ONE shared pool of pre-allocated PointLights, repositioned
 *     to the nearest few agents each frame. Real lights are expensive and you
 *     must never add/remove them mid-frame on WebGPU (device crash), so we
 *     allocate once and only modulate intensity/position.
 */

import * as THREE from "three";
import type { WorldData } from "@world-viewer/types";
import type { DayNight } from "@world-viewer/core/atmosphere/sky";
import {
  buildRoadGraph,
  LocalRouteSource,
  RailRouteSource,
  sampleRoute,
  SPEED,
  type AgentKind,
  type Route,
  type RouteSource,
} from "@world-viewer/routegraph";
import { dampAngle, makeRng } from "@world-viewer/geometry";

/** Heading-damping responsiveness — how fast a vehicle swings to face its
 *  travel direction. Lower = lazier, longer lean through a corner. */
const YAW_LAMBDA = 4;

type HeightFn = (x: number, z: number) => number;

// ── Tunables ──────────────────────────────────────────────────────────────────
const TRAIN_CAP = 2; //          at most this many trains regardless of line count
const TRAIN_CARS = 3; //         cars per train (lead car carries the headlight)
const CAR_LEN = 18; //           car body length (m), along travel
const CAR_GAP = 1.2; //          coupling gap between cars (m)
const TRAIN_LIFT = 0.55; //      raise body so wheels sit on the rail head (m)
const BUS_CAP = 6; //            max buses; scaled down on sparse road networks
const BUS_LEN = 11; //           bus body length (m)
const BUS_LIFT = 0.5; //         wheel radius (m)
const BIKE_CAP = 24; //          max bicycles; scaled by available cycle edges
const HEADLIGHT_POOL = 6; //     shared real PointLights across ALL agents
const HEADLIGHT_RANGE = 90; //   only the nearest agents within this get a light (m)

export interface TrafficResult {
  group: THREE.Group;
  update(dt: number, playerPos: THREE.Vector3, nightFactor: number): void;
  setEnabled(on: boolean): void;
  isEnabled(): boolean;
}

/** A single moving thing in the world. */
interface Agent {
  kind: AgentKind;
  /** Mesh roots to position each frame (≥1; trains have one per car). */
  cars: THREE.Object3D[];
  /** Trailing delay per car so cars follow the lead car's exact track (s). */
  carDelay: number[];
  source: RouteSource;
  route: Route | null;
  /** Per-agent base offset into sim-time (staggers identical lines). */
  tOffset: number;
  /** Vertical lift from terrain to the mesh origin (m). */
  lift: number;
  /** Forward distance from the lead-car origin to the headlight mount (m). */
  headlightAhead: number;
}

// ── Mesh factories ──────────────────────────────────────────────────────────

/**
 * One train car: a dark body with an emissive window band, built along +Z so a
 * yaw of atan2(dirX, dirZ) aligns it with travel. The window material is shared
 * (passed in) so the whole fleet lights up together via one addNightEmissive.
 */
function makeTrainCar(bodyMat: THREE.Material, windowMat: THREE.Material): THREE.Group {
  const car = new THREE.Group();
  const w = 2.9;
  const h = 3.2;
  const body = new THREE.Mesh(new THREE.BoxGeometry(w, h, CAR_LEN), bodyMat);
  body.position.y = h / 2;
  body.castShadow = true;
  car.add(body);

  // Window band: a slightly oversized thin slab on each side, emissive at night.
  const bandH = 0.9;
  const bandY = h * 0.62;
  const windows = new THREE.Mesh(new THREE.BoxGeometry(w + 0.04, bandH, CAR_LEN * 0.82), windowMat);
  windows.position.y = bandY;
  car.add(windows);
  return car;
}

/** A small emissive lamp box (head/tail light) at a local offset, built along +Z. */
function lampBox(mat: THREE.Material, x: number, y: number, z: number, size = 0.22): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(size, size, 0.06), mat);
  m.position.set(x, y, z);
  return m;
}

/** A bus: body + emissive window strip, white head lamps (+Z), red tail lamps (-Z). */
function makeBus(
  bodyMat: THREE.Material,
  windowMat: THREE.Material,
  headMat: THREE.Material,
  tailMat: THREE.Material,
): THREE.Group {
  const bus = new THREE.Group();
  const w = 2.5;
  const h = 3.1;
  const body = new THREE.Mesh(new THREE.BoxGeometry(w, h, BUS_LEN), bodyMat);
  body.position.y = h / 2;
  body.castShadow = true;
  bus.add(body);

  const windows = new THREE.Mesh(new THREE.BoxGeometry(w + 0.04, 0.8, BUS_LEN * 0.8), windowMat);
  windows.position.y = h * 0.6;
  bus.add(windows);

  const front = BUS_LEN / 2;
  bus.add(lampBox(headMat, -0.8, 0.9, front));
  bus.add(lampBox(headMat, 0.8, 0.9, front));
  bus.add(lampBox(tailMat, -0.8, 0.9, -front));
  bus.add(lampBox(tailMat, 0.8, 0.9, -front));
  return bus;
}

/** A bicycle + rider: two wheels, a frame/rider block, white front + red rear LED. */
function makeBicycle(
  frameMat: THREE.Material,
  riderMat: THREE.Material,
  headMat: THREE.Material,
  tailMat: THREE.Material,
): THREE.Group {
  const bike = new THREE.Group();
  const wheelR = 0.34;
  // Wheel: a thin cylinder. Default axis is Y; rotate so the axle lies along X
  // (perpendicular to travel +Z) → the wheel disc stands up in the Y-Z plane.
  const wheelGeo = new THREE.CylinderGeometry(wheelR, wheelR, 0.06, 12);
  wheelGeo.rotateZ(Math.PI / 2);
  const wheelMat = new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.8 });
  for (const z of [0.55, -0.55]) {
    const wheel = new THREE.Mesh(wheelGeo, wheelMat);
    wheel.position.set(0, wheelR, z);
    bike.add(wheel);
  }
  // Frame bar + a simple rider block sitting above.
  const frame = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.5, 1.0), frameMat);
  frame.position.set(0, wheelR + 0.35, 0);
  bike.add(frame);
  const rider = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.95, 0.4), riderMat);
  rider.position.set(0, wheelR + 0.95, -0.1);
  rider.castShadow = true;
  bike.add(rider);

  bike.add(lampBox(headMat, 0, wheelR + 0.4, 0.62, 0.1));
  bike.add(lampBox(tailMat, 0, wheelR + 0.7, -0.62, 0.1));
  return bike;
}

// ── Build ─────────────────────────────────────────────────────────────────────

export function buildTraffic(world: WorldData, heightAt: HeightFn, dayNight: DayNight): TrafficResult {
  const group = new THREE.Group();
  group.name = "traffic";

  const agents: Agent[] = [];

  // Shared materials (one per class → one night-emissive registration each).
  const trainBodyMat = new THREE.MeshStandardMaterial({ color: 0x9aa3ad, roughness: 0.5, metalness: 0.4 });
  const trainWindowMat = new THREE.MeshStandardMaterial({
    color: 0x202c34,
    emissive: new THREE.Color(0xffe9b0),
    emissiveIntensity: 0,
    roughness: 0.2,
    metalness: 0.3,
  });
  // Bright enough to cross bloom's 1.0 threshold at night exposure (see lamps.ts).
  dayNight.addNightEmissive(trainWindowMat, 4);

  // ── Trains: one per active line, capped. ──
  const railSource = new RailRouteSource(world.rails ?? []);
  const trainCount = Math.min(TRAIN_CAP, railSource.lineCount);
  for (let line = 0; line < trainCount; line++) {
    const cars: THREE.Object3D[] = [];
    const carDelay: number[] = [];
    for (let c = 0; c < TRAIN_CARS; c++) {
      const car = makeTrainCar(trainBodyMat, trainWindowMat);
      group.add(car);
      cars.push(car);
      // Each car trails the lead by its center-to-center spacing, expressed as
      // a sim-time delay (route is constant-speed, so an earlier sample sits
      // exactly that far back along the track).
      carDelay.push((c * (CAR_LEN + CAR_GAP)) / SPEED.train);
    }
    agents.push({
      kind: "train",
      cars,
      carDelay,
      source: railSource,
      route: railSource.routeForLine(line, 0),
      tOffset: line * 137, // de-sync multiple trains on shared geometry
      lift: TRAIN_LIFT,
      headlightAhead: CAR_LEN / 2 + 0.3,
    });
  }

  // ── Road vehicles (buses + bicycles) on the connected road graph. ──
  const rng = makeRng(909); // deterministic spawn — reloads don't reshuffle
  const graph = buildRoadGraph(world.roads);
  const roadSource = new LocalRouteSource(graph, rng);

  // Shared emissive lamp/window materials (one night-emissive registration each).
  const busBodyMat = new THREE.MeshStandardMaterial({ color: 0x2f6fb0, roughness: 0.5, metalness: 0.2 });
  const busWindowMat = new THREE.MeshStandardMaterial({
    color: 0x202c34,
    emissive: new THREE.Color(0xffe9b0),
    emissiveIntensity: 0,
    roughness: 0.2,
  });
  const headMat = new THREE.MeshStandardMaterial({
    color: 0xfff6e0,
    emissive: new THREE.Color(0xfff2d0),
    emissiveIntensity: 0,
  });
  const tailMat = new THREE.MeshStandardMaterial({
    color: 0x551515,
    emissive: new THREE.Color(0xff2a1a),
    emissiveIntensity: 0,
  });
  const bikeFrameMat = new THREE.MeshStandardMaterial({ color: 0x202428, roughness: 0.6, metalness: 0.4 });
  const bikeRiderMat = new THREE.MeshStandardMaterial({ color: 0x884030, roughness: 0.8 });
  dayNight.addNightEmissive(busWindowMat, 4);
  dayNight.addNightEmissive(headMat, 6);
  dayNight.addNightEmissive(tailMat, 5);

  // Count usable edges per kind to scale the fleet down on sparse networks.
  const busEdges = graph.edges.filter((e) => e.kinds.has("bus")).length;
  const bikeEdges = graph.edges.filter((e) => e.kinds.has("bicycle")).length;
  const busCount = busEdges > 0 ? Math.min(BUS_CAP, Math.max(1, Math.floor(busEdges / 4))) : 0;
  const bikeCount = bikeEdges > 0 ? Math.min(BIKE_CAP, Math.max(2, Math.floor(bikeEdges / 2))) : 0;

  const spawnRoadAgent = (
    kind: AgentKind,
    mesh: THREE.Object3D,
    lift: number,
    headlightAhead: number,
  ): void => {
    group.add(mesh);
    // Spread starts across sim-time so they don't all leave the same spot at once.
    const tOffset = rng() * 600;
    agents.push({
      kind,
      cars: [mesh],
      carDelay: [0],
      source: roadSource,
      route: roadSource.nextRoute(kind, tOffset),
      tOffset,
      lift,
      headlightAhead,
    });
  };

  for (let i = 0; i < busCount; i++) {
    spawnRoadAgent("bus", makeBus(busBodyMat, busWindowMat, headMat, tailMat), BUS_LIFT, BUS_LEN / 2 + 0.2);
  }
  for (let i = 0; i < bikeCount; i++) {
    spawnRoadAgent("bicycle", makeBicycle(bikeFrameMat, bikeRiderMat, headMat, tailMat), 0, 0.7);
  }

  // ── Shared headlight pool (warm white). ──
  const headlights: THREE.PointLight[] = [];
  for (let i = 0; i < HEADLIGHT_POOL; i++) {
    const light = new THREE.PointLight(0xfff2d0, 0, 60, 1.6);
    group.add(light);
    headlights.push(light);
  }

  let simTime = 0;
  let enabled = true;
  const tmpDir = new THREE.Vector3();
  // Scratch list of headlight candidates, reused each frame (no per-frame alloc).
  const candidates: { x: number; y: number; z: number; d: number }[] = [];

  const place = (obj: THREE.Object3D, x: number, z: number, dirX: number, dirZ: number, lift: number, dt: number): void => {
    obj.position.set(x, heightAt(x, z) + lift, z);
    // Mesh is modelled along +Z; this yaw turns +Z to face (dirX, dirZ). Ease
    // toward it (don't snap) so turns read as a gradual lean. A freshly (re)spawned
    // car has no meaningful prior heading, so it snaps on its first placement.
    const target = Math.atan2(dirX, dirZ);
    if (obj.userData.yawInit) {
      obj.rotation.y = dampAngle(obj.rotation.y, target, YAW_LAMBDA, dt);
    } else {
      obj.rotation.y = target;
      obj.userData.yawInit = true;
    }
  };

  const update = (dt: number, playerPos: THREE.Vector3, nightFactor: number): void => {
    if (!enabled) {
      group.visible = false;
      return;
    }
    group.visible = true;
    simTime += dt;

    candidates.length = 0;

    for (const agent of agents) {
      const tHead = simTime + agent.tOffset;

      // Road agents run one-shot routes; refresh when exhausted. Trains loop.
      if (!agent.route || (!agent.route.loop && sampleRoute(agent.route, tHead) === null)) {
        agent.route = agent.source.nextRoute(agent.kind, tHead);
        if (!agent.route) {
          for (const car of agent.cars) { car.visible = false; car.userData.yawInit = false; }
          continue;
        }
      }

      // Lead car defines the headlight mount.
      let leadPose: { x: number; z: number; dirX: number; dirZ: number } | null = null;
      for (let c = 0; c < agent.cars.length; c++) {
        const pose = sampleRoute(agent.route, tHead - agent.carDelay[c]);
        const car = agent.cars[c];
        if (!pose) {
          car.visible = false;
          car.userData.yawInit = false;
          continue;
        }
        car.visible = true;
        place(car, pose.x, pose.z, pose.dirX, pose.dirZ, agent.lift, dt);
        if (c === 0) leadPose = pose;
      }

      // Register this agent's headlight position (front of the lead car).
      if (leadPose && agent.headlightAhead > 0) {
        const hx = leadPose.x + leadPose.dirX * agent.headlightAhead;
        const hz = leadPose.z + leadPose.dirZ * agent.headlightAhead;
        candidates.push({
          x: hx,
          y: heightAt(hx, hz) + agent.lift + 1.4,
          z: hz,
          d: tmpDir.set(hx - playerPos.x, 0, hz - playerPos.z).lengthSq(),
        });
      }
    }

    // Assign the pooled lights to the nearest night-active candidates.
    if (nightFactor < 0.05) {
      for (const l of headlights) l.intensity = 0;
    } else {
      candidates.sort((a, b) => a.d - b.d);
      const range2 = HEADLIGHT_RANGE * HEADLIGHT_RANGE;
      headlights.forEach((light, i) => {
        const cand = candidates[i];
        if (cand && cand.d < range2) {
          light.position.set(cand.x, cand.y, cand.z);
          light.intensity = 9 * nightFactor;
        } else {
          light.intensity = 0;
        }
      });
    }
  };

  return {
    group,
    update,
    setEnabled(on: boolean): void {
      enabled = on;
    },
    isEnabled(): boolean {
      return enabled;
    },
  };
}

import type { ViewerContext, ViewerModule } from "@world-viewer/modules/module";

/** Module wrapper for procedural traffic. Reads `ctx.state.trafficEnabled`. */
export function createProceduralTrafficModule(): ViewerModule {
  let traffic: TrafficResult | null = null;
  return {
    name: "procedural-traffic",
    init(ctx: ViewerContext): void {
      traffic = buildTraffic(ctx.world, ctx.heightAt, ctx.dayNight);
      ctx.scene.add(traffic.group);
    },
    update(ctx: ViewerContext, dt: number): void {
      if (!traffic) return;
      traffic.setEnabled(ctx.state.trafficEnabled);
      const playerPos = ctx.player?.position ?? ctx.camera.position;
      traffic.update(dt, playerPos, ctx.dayNight.nightFactor);
    },
    dispose(): void {
      traffic = null;
    },
  };
}
