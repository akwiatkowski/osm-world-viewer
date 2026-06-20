/**
 * Route graph + route sources for moving traffic (trains, buses, bicycles).
 *
 * ── The spine of the feature ────────────────────────────────────────────────
 * Every moving agent is driven by a *route*: a list of timestamped waypoints
 * `(x, z, t)`. The mover (sampleRoute, below) interpolates the agent's position
 * from sim-time. Nothing in the renderer knows *where* the waypoints came from.
 *
 * That indirection is deliberate. Round 1 generates routes locally:
 *   - LocalRouteSource — random walks over a connected road graph (buses, bikes)
 *   - RailRouteSource  — there-and-back along active rail track (trains)
 * The much-later goal is an ApiRouteSource that fetches real (position, time)
 * traces from a live commute simulation. It implements the same RouteSource
 * interface and the rendering side is untouched.
 *
 * ── Why a graph at all ──────────────────────────────────────────────────────
 * world.json stores each OSM way as a bare polyline of [x,z] points — there are
 * NO node IDs that tell us where ways meet (the extractor drops them). So we
 * rebuild connectivity geometrically: snap every vertex to a coarse grid, treat
 * a grid cell shared by ≥2 ways (or any way endpoint) as a junction, and split
 * ways into edges between junctions. Agents random-walk this graph, turning at
 * junctions, which reads as believable roaming traffic.
 */

import type { RoadData, RailData, Vec2 } from "@world-viewer/types";
import { smoothPath } from "@world-viewer/geometry";

// ── Public route abstraction ────────────────────────────────────────────────

export type AgentKind = "bus" | "bicycle" | "train";

/** A point in space the agent should be at a given sim-time. */
export interface Waypoint {
  x: number;
  z: number;
  /** Sim-time in seconds at which the agent is at (x, z). */
  t: number;
}

export interface Route {
  waypoints: Waypoint[];
  /**
   * When true the mover wraps sim-time into the route's span, so the agent
   * repeats it forever (trains shuttling back and forth). When false the route
   * runs once and the mover asks the source for a fresh one (roaming bikes/buses).
   */
  loop: boolean;
}

/**
 * Pluggable supplier of routes. Round 1 has local generators; later an API
 * client implements the same shape. `t0` is the sim-time the route should start
 * at, so successive routes for one agent stitch together seamlessly.
 */
export interface RouteSource {
  nextRoute(kind: AgentKind, t0: number): Route | null;
}

// ── Travel speeds (m/s) ───────────────────────────────────────────────────────
// Deliberately a touch below real life — at village scale, real speeds blow past
// the camera too fast to enjoy. Tuned for "looks alive", Olek can adjust.
export const SPEED: Record<AgentKind, number> = {
  bicycle: 4.5, // ~16 km/h, relaxed cycling
  bus: 9.0, //     ~32 km/h, urban with stops averaged in
  train: 18.0, //  ~65 km/h, regional line
};

/** Highway classes each road-going kind is willing to travel. */
const BUS_HIGHWAYS = new Set([
  "motorway", "trunk", "primary", "secondary", "tertiary",
  "residential", "living_street", "unclassified", "service",
]);
const BIKE_HIGHWAYS = new Set([
  "cycleway", "path", "track", "residential", "living_street",
  "unclassified", "service", "tertiary", "secondary",
]);

function kindsForHighway(highway: string): Set<AgentKind> {
  const kinds = new Set<AgentKind>();
  if (BUS_HIGHWAYS.has(highway)) kinds.add("bus");
  if (BIKE_HIGHWAYS.has(highway)) kinds.add("bicycle");
  return kinds;
}

// ── Graph types ───────────────────────────────────────────────────────────────

interface GraphNode {
  id: number;
  x: number;
  z: number;
}

export interface GraphEdge {
  /** Endpoint node ids. */
  a: number;
  b: number;
  /** Centerline geometry from a → b (raw, not yet densified). */
  poly: Vec2[];
  /** Planar length in meters. */
  length: number;
  /** Which agent kinds may travel this edge. */
  kinds: Set<AgentKind>;
}

export interface RoadGraph {
  nodes: Map<number, GraphNode>;
  edges: GraphEdge[];
  /** node id → edges incident to it (each edge appears under both endpoints). */
  adjacency: Map<number, GraphEdge[]>;
}

/** Grid cell size for junction snapping (m). Vertices within a cell merge. */
const SNAP_M = 0.5;

function snapKey(x: number, z: number): string {
  return `${Math.round(x / SNAP_M)},${Math.round(z / SNAP_M)}`;
}

function polyLength(poly: Vec2[]): number {
  let len = 0;
  for (let i = 1; i < poly.length; i++) {
    len += Math.hypot(poly[i][0] - poly[i - 1][0], poly[i][1] - poly[i - 1][1]);
  }
  return len;
}

/**
 * Build a connected graph from OSM road ways.
 *
 * Two passes:
 *  1. Assign every vertex a node id by snapped position, and record which ways
 *     touch each node. A node is a *junction* if ≥2 distinct ways share it.
 *  2. Walk each way and cut it into edges at junctions (and at its own ends),
 *     keeping the polyline between cuts as edge geometry.
 */
export function buildRoadGraph(roads: RoadData[]): RoadGraph {
  const nodes = new Map<number, GraphNode>();
  const keyToId = new Map<string, number>();
  // node id → set of way indices touching it (junction test).
  const waysAtNode = new Map<number, Set<number>>();
  let nextId = 0;

  const nodeIdAt = (x: number, z: number): number => {
    const key = snapKey(x, z);
    let id = keyToId.get(key);
    if (id === undefined) {
      id = nextId++;
      keyToId.set(key, id);
      nodes.set(id, { id, x, z });
    }
    return id;
  };

  // Pass 1: register every vertex of every eligible way.
  const wayNodeIds: number[][] = [];
  roads.forEach((road, wi) => {
    if (road.path.length < 2) {
      wayNodeIds.push([]);
      return;
    }
    if (kindsForHighway(road.highway).size === 0) {
      wayNodeIds.push([]);
      return; // no agent travels this class — skip entirely
    }
    const ids = road.path.map(([x, z]) => {
      const id = nodeIdAt(x, z);
      let set = waysAtNode.get(id);
      if (!set) {
        set = new Set();
        waysAtNode.set(id, set);
      }
      set.add(wi);
      return id;
    });
    wayNodeIds.push(ids);
  });

  const isJunction = (id: number): boolean => (waysAtNode.get(id)?.size ?? 0) >= 2;

  // Pass 2: split ways into junction-to-junction edges.
  const edges: GraphEdge[] = [];
  roads.forEach((road, wi) => {
    const ids = wayNodeIds[wi];
    if (ids.length < 2) return;
    const kinds = kindsForHighway(road.highway);
    let start = 0;
    for (let i = 1; i < ids.length; i++) {
      // Cut at interior junctions and always at the final vertex.
      const atEnd = i === ids.length - 1;
      if (!atEnd && !isJunction(ids[i])) continue;
      const a = ids[start];
      const b = ids[i];
      if (a === b) {
        start = i;
        continue; // degenerate loop back to same node — skip
      }
      const poly = road.path.slice(start, i + 1);
      const length = polyLength(poly);
      if (length > 0.01) {
        edges.push({ a, b, poly, length, kinds });
      }
      start = i;
    }
  });

  // Build adjacency (each edge listed under both endpoints).
  const adjacency = new Map<number, GraphEdge[]>();
  const push = (id: number, e: GraphEdge): void => {
    let list = adjacency.get(id);
    if (!list) {
      list = [];
      adjacency.set(id, list);
    }
    list.push(e);
  };
  for (const e of edges) {
    push(e.a, e);
    push(e.b, e);
  }

  return { nodes, edges, adjacency };
}

/**
 * Append an edge's centerline to a waypoint list as constant-speed timestamps.
 * `forward` walks a→b, else b→a. The first vertex is skipped when `skipFirst`
 * is set (it coincides with the previous edge's last waypoint). Returns the
 * sim-time reached at the edge's far end.
 */
function emitEdge(
  out: Waypoint[],
  edge: GraphEdge,
  forward: boolean,
  speed: number,
  t0: number,
  stepM: number,
  skipFirst: boolean,
): number {
  const dense = smoothPath(forward ? edge.poly : [...edge.poly].reverse(), stepM);
  let t = t0;
  for (let i = 0; i < dense.length; i++) {
    if (i > 0) {
      const [px, pz] = dense[i - 1];
      const [x, z] = dense[i];
      t += Math.hypot(x - px, z - pz) / speed;
    }
    if (i === 0 && skipFirst) continue;
    out.push({ x: dense[i][0], z: dense[i][1], t });
  }
  return t;
}

/**
 * Generates roaming routes by random-walking the road graph. Deterministic for
 * a given seed so reloads don't reshuffle traffic (matches the world's PRNG
 * philosophy in geometry.ts/makeRng).
 */
export class LocalRouteSource implements RouteSource {
  private readonly stepM = 5;

  constructor(
    private readonly graph: RoadGraph,
    private readonly rng: () => number,
  ) {}

  /** Edges leaving `node` that `kind` may use, excluding `via` (no instant U-turn). */
  private exits(node: number, kind: AgentKind, via: GraphEdge | null): GraphEdge[] {
    const list = this.graph.adjacency.get(node) ?? [];
    const usable = list.filter((e) => e.kinds.has(kind) && e !== via);
    // Dead-end: allow turning back so the agent isn't stranded.
    return usable.length > 0 ? usable : list.filter((e) => e.kinds.has(kind));
  }

  nextRoute(kind: AgentKind, t0: number): Route | null {
    const speed = SPEED[kind];
    // Pick a random edge this kind can use as the starting point.
    const usableEdges = this.graph.edges.filter((e) => e.kinds.has(kind));
    if (usableEdges.length === 0) return null;

    const first = usableEdges[Math.floor(this.rng() * usableEdges.length)];
    let forward = this.rng() < 0.5;
    let edge = first;
    let node = forward ? edge.b : edge.a; // node we arrive at after this edge

    const waypoints: Waypoint[] = [];
    let t = emitEdge(waypoints, edge, forward, speed, t0, this.stepM, false);

    // Random walk a handful of edges so the route is a meaningful trip.
    const MAX_EDGES = 8;
    for (let step = 0; step < MAX_EDGES; step++) {
      const exits = this.exits(node, kind, edge);
      if (exits.length === 0) break;
      const next = exits[Math.floor(this.rng() * exits.length)];
      forward = next.a === node; // travel away from the node we're standing on
      t = emitEdge(waypoints, next, forward, speed, t, this.stepM, true);
      node = forward ? next.b : next.a;
      edge = next;
    }

    if (waypoints.length < 2) return null;
    return { waypoints, loop: false };
  }
}

/**
 * Drives trains along active rail track. Each rail way becomes a there-and-back
 * loop (the train shuttles end to end), since village lines rarely form a graph
 * worth routing. Returns a looping route so the mover repeats it forever.
 */
export class RailRouteSource implements RouteSource {
  private readonly stepM = 5;
  private readonly lines: Vec2[][];

  constructor(rails: RailData[]) {
    // Only live track, long enough to be worth a train, ordered longest-first.
    this.lines = rails
      .filter((r) => r.state === "active" && r.path.length >= 2)
      .map((r) => r.path)
      .filter((p) => polyLength(p) > 80)
      .sort((a, b) => polyLength(b) - polyLength(a));
  }

  /** How many distinct lines are available (one train per line). */
  get lineCount(): number {
    return this.lines.length;
  }

  /** Build a there-and-back route for line `index`, starting at sim-time t0. */
  routeForLine(index: number, t0: number): Route | null {
    const line = this.lines[index];
    if (!line) return null;
    const speed = SPEED.train;
    const dense = smoothPath(line, this.stepM);
    // Out and back: A→B then B→A so the train reverses at the terminus.
    const round: Vec2[] = [...dense, ...[...dense].reverse().slice(1)];

    const waypoints: Waypoint[] = [];
    let t = t0;
    for (let i = 0; i < round.length; i++) {
      if (i > 0) {
        const [px, pz] = round[i - 1];
        const [x, z] = round[i];
        t += Math.hypot(x - px, z - pz) / speed;
      }
      waypoints.push({ x: round[i][0], z: round[i][1], t });
    }
    if (waypoints.length < 2) return null;
    return { waypoints, loop: true };
  }

  nextRoute(_kind: AgentKind, t0: number): Route | null {
    return this.routeForLine(0, t0);
  }
}

// ── Pure mover ────────────────────────────────────────────────────────────────

export interface RoutePose {
  x: number;
  z: number;
  /** Unit travel direction (for orienting the mesh). */
  dirX: number;
  dirZ: number;
}

/**
 * Sample an agent's pose along a route at sim-time `t`.
 *
 * Looping routes wrap `t` into the route's span. One-shot routes return null
 * once `t` passes the final waypoint, signalling the caller to fetch the next
 * route. Before the first waypoint the pose clamps to the start.
 *
 * Pure and side-effect free → unit-testable (matches the repo's pinned-by-vitest
 * geometry convention).
 */
export function sampleRoute(route: Route, t: number): RoutePose | null {
  const wps = route.waypoints;
  if (wps.length < 2) return null;
  const t0 = wps[0].t;
  const tEnd = wps[wps.length - 1].t;
  const span = tEnd - t0;

  let local = t;
  if (route.loop) {
    if (span <= 0) return null;
    // Wrap into [t0, tEnd).
    local = t0 + ((((t - t0) % span) + span) % span);
  } else {
    if (t >= tEnd) return null; // route finished
    if (t <= t0) {
      const dir = direction(wps[0], wps[1]);
      return { x: wps[0].x, z: wps[0].z, ...dir };
    }
  }

  // Binary search would be overkill — routes are short. Linear scan for the
  // segment [i, i+1] containing `local`.
  for (let i = 1; i < wps.length; i++) {
    if (local <= wps[i].t) {
      const a = wps[i - 1];
      const b = wps[i];
      const dt = b.t - a.t;
      const f = dt > 0 ? (local - a.t) / dt : 0;
      const dir = direction(a, b);
      return { x: a.x + (b.x - a.x) * f, z: a.z + (b.z - a.z) * f, ...dir };
    }
  }
  // Numerical edge case (local == tEnd on a loop): pin to last.
  const last = wps[wps.length - 1];
  const dir = direction(wps[wps.length - 2], last);
  return { x: last.x, z: last.z, ...dir };
}

function direction(a: Waypoint, b: Waypoint): { dirX: number; dirZ: number } {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len = Math.hypot(dx, dz);
  if (len < 1e-6) return { dirX: 0, dirZ: 1 };
  return { dirX: dx / len, dirZ: dz / len };
}
