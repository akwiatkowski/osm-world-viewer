import { describe, expect, it } from "vitest";
import {
  buildRoadGraph,
  LocalRouteSource,
  RailRouteSource,
  sampleRoute,
  type Route,
} from "@world-viewer/routegraph";
import { makeRng } from "@world-viewer/geometry";
import type { RailData, RoadData } from "@world-viewer/types";

const road = (path: [number, number][], highway = "residential"): RoadData => ({
  path,
  highway,
  width: 5,
  surface: "asphalt",
  name: null,
});

describe("buildRoadGraph", () => {
  it("splits a way at a junction shared with another way", () => {
    // Horizontal way 0→100 and a vertical way meeting it at (50,0).
    const roads = [
      road([
        [0, 0],
        [50, 0],
        [100, 0],
      ]),
      road([
        [50, 0],
        [50, 50],
      ]),
    ];
    const g = buildRoadGraph(roads);
    // (50,0) is shared by both ways → junction → horizontal way split in two.
    // Edges: [0,0]-[50,0], [50,0]-[100,0], [50,0]-[50,50] = 3.
    expect(g.edges.length).toBe(3);
    // The junction node has degree 3.
    const junctionId = [...g.nodes.values()].find((n) => n.x === 50 && n.z === 0)!.id;
    expect(g.adjacency.get(junctionId)!.length).toBe(3);
  });

  it("keeps a straight way with no junctions as a single edge", () => {
    const g = buildRoadGraph([
      road([
        [0, 0],
        [10, 0],
        [20, 0],
      ]),
    ]);
    expect(g.edges.length).toBe(1);
    expect(g.edges[0].length).toBeCloseTo(20);
  });

  it("excludes highway classes no agent travels (e.g. footway)", () => {
    const g = buildRoadGraph([road([[0, 0], [10, 0]], "footway")]);
    expect(g.edges.length).toBe(0);
  });

  it("tags edges with the kinds allowed on that class", () => {
    const g = buildRoadGraph([road([[0, 0], [10, 0]], "motorway")]);
    // Motorway: buses yes, bicycles no.
    expect(g.edges[0].kinds.has("bus")).toBe(true);
    expect(g.edges[0].kinds.has("bicycle")).toBe(false);
  });
});

describe("LocalRouteSource", () => {
  it("produces a route with monotonically increasing timestamps", () => {
    const g = buildRoadGraph([
      road([
        [0, 0],
        [50, 0],
        [100, 0],
      ]),
      road([
        [50, 0],
        [50, 50],
      ]),
    ]);
    const src = new LocalRouteSource(g, makeRng(1));
    const route = src.nextRoute("bus", 100)!;
    expect(route).not.toBeNull();
    expect(route.loop).toBe(false);
    for (let i = 1; i < route.waypoints.length; i++) {
      expect(route.waypoints[i].t).toBeGreaterThanOrEqual(route.waypoints[i - 1].t);
    }
    expect(route.waypoints[0].t).toBeCloseTo(100);
  });

  it("returns null when no edge is usable by the kind", () => {
    const g = buildRoadGraph([road([[0, 0], [10, 0]], "motorway")]);
    // motorway carries no bicycles.
    expect(new LocalRouteSource(g, makeRng(1)).nextRoute("bicycle", 0)).toBeNull();
  });
});

describe("RailRouteSource", () => {
  const rail = (path: [number, number][], state: RailData["state"] = "active"): RailData => ({
    path,
    state,
    electrified: true,
    service: null,
  });

  it("only routes active lines long enough to matter", () => {
    const src = new RailRouteSource([
      rail([[0, 0], [200, 0]]), // active, long
      rail([[0, 0], [10, 0]]), // active but too short
      rail([[0, 100], [200, 100]], "disused"), // long but disused
    ]);
    expect(src.lineCount).toBe(1);
  });

  it("builds a looping there-and-back route", () => {
    const src = new RailRouteSource([rail([[0, 0], [200, 0]])]);
    const route = src.routeForLine(0, 0)!;
    expect(route.loop).toBe(true);
    // First and last waypoint coincide (out then back).
    const first = route.waypoints[0];
    const last = route.waypoints[route.waypoints.length - 1];
    expect(last.x).toBeCloseTo(first.x);
    expect(last.z).toBeCloseTo(first.z);
  });
});

describe("sampleRoute", () => {
  const straight: Route = {
    waypoints: [
      { x: 0, z: 0, t: 0 },
      { x: 10, z: 0, t: 10 },
    ],
    loop: false,
  };

  it("interpolates the midpoint and reports travel direction", () => {
    const pose = sampleRoute(straight, 5)!;
    expect(pose.x).toBeCloseTo(5);
    expect(pose.z).toBeCloseTo(0);
    expect(pose.dirX).toBeCloseTo(1);
    expect(pose.dirZ).toBeCloseTo(0);
  });

  it("clamps to the start before the route begins", () => {
    const pose = sampleRoute(straight, -3)!;
    expect(pose.x).toBeCloseTo(0);
  });

  it("returns null once a one-shot route has finished", () => {
    expect(sampleRoute(straight, 11)).toBeNull();
  });

  it("wraps time for looping routes", () => {
    const loop: Route = {
      waypoints: [
        { x: 0, z: 0, t: 0 },
        { x: 10, z: 0, t: 10 },
        { x: 0, z: 0, t: 20 },
      ],
      loop: true,
    };
    // t=25 wraps to t=5 → halfway out → x≈5.
    const pose = sampleRoute(loop, 25)!;
    expect(pose.x).toBeCloseTo(5);
  });
});
