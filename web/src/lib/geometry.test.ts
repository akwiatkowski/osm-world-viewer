import { describe, expect, it } from "vitest";
import {
  buildRibbon,
  distSqToPolyline,
  distSqToSegment,
  ensureWinding,
  isSliverPolygon,
  makeRng,
  orientedBoundingBox,
  pointInPolygon,
  PolygonSet,
  polygonArea,
  projectToPolyline,
  scatterInPolygon,
  SegmentSet,
  signedArea,
  smoothRing,
  densifyPath,
} from "@world-viewer/geometry";
import type { Vec2 } from "@world-viewer/types";

// Unit square in (x, z) with positive shoelace under our convention.
const SQUARE: Vec2[] = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
];

describe("makeRng", () => {
  it("is deterministic for the same seed", () => {
    const a = makeRng(42);
    const b = makeRng(42);
    for (let i = 0; i < 10; i++) expect(a()).toBe(b());
  });

  it("yields values in [0, 1)", () => {
    const rng = makeRng(7);
    for (let i = 0; i < 1000; i++) {
      const v = rng();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});

describe("pointInPolygon", () => {
  it("detects inside and outside points", () => {
    expect(pointInPolygon(0.5, 0.5, SQUARE)).toBe(true);
    expect(pointInPolygon(1.5, 0.5, SQUARE)).toBe(false);
    expect(pointInPolygon(-0.1, 0.5, SQUARE)).toBe(false);
  });

  it("handles concave polygons", () => {
    // L-shape: notch cut from the top-right quadrant.
    const lShape: Vec2[] = [
      [0, 0],
      [2, 0],
      [2, 1],
      [1, 1],
      [1, 2],
      [0, 2],
    ];
    expect(pointInPolygon(0.5, 1.5, lShape)).toBe(true);
    expect(pointInPolygon(1.5, 1.5, lShape)).toBe(false); // inside the notch
  });
});

describe("winding helpers", () => {
  it("computes signed area with the documented sign convention", () => {
    expect(signedArea(SQUARE)).toBeCloseTo(1);
    expect(signedArea([...SQUARE].reverse())).toBeCloseTo(-1);
  });

  it("ensureWinding normalizes to positive shoelace", () => {
    const fixed = ensureWinding([...SQUARE].reverse());
    expect(signedArea(fixed)).toBeGreaterThan(0);
    // Already-positive rings pass through untouched.
    expect(ensureWinding(SQUARE)).toBe(SQUARE);
  });

  it("outward normal convention: (dz, -dx) points away from a square interior", () => {
    const fp = ensureWinding(SQUARE);
    // Edge (0,0)->(1,0) of the unit square: interior lies at z>0,
    // so outward must be (0,-1).
    const [x1, z1] = fp[0];
    const [x2, z2] = fp[1];
    const dx = x2 - x1;
    const dz = z2 - z1;
    const len = Math.hypot(dx, dz);
    const nx = dz / len;
    const nz = -dx / len;
    const probe: Vec2 = [(x1 + x2) / 2 + nx * 0.01, (z1 + z2) / 2 + nz * 0.01];
    expect(pointInPolygon(probe[0], probe[1], fp)).toBe(false);
  });
});

describe("distSqToSegment", () => {
  it("measures perpendicular distance inside the segment span", () => {
    expect(distSqToSegment(0.5, 1, 0, 0, 1, 0)).toBeCloseTo(1);
  });

  it("clamps to endpoints beyond the span", () => {
    expect(distSqToSegment(2, 0, 0, 0, 1, 0)).toBeCloseTo(1);
    expect(distSqToSegment(-3, 0, 0, 0, 1, 0)).toBeCloseTo(9);
  });
});

describe("distSqToPolyline", () => {
  // L-shaped path along the X axis then up the Z axis.
  const path: Vec2[] = [
    [0, 0],
    [10, 0],
    [10, 10],
  ];

  it("takes the minimum over all segments", () => {
    // Point near the middle of the second segment, 2 m to its left.
    expect(distSqToPolyline(8, 5, path)).toBeCloseTo(4);
    // Point near the first segment.
    expect(distSqToPolyline(5, 1, path)).toBeCloseTo(1);
  });

  it("clamps beyond the path endpoints", () => {
    expect(distSqToPolyline(-3, 0, path)).toBeCloseTo(9);
    expect(distSqToPolyline(10, 14, path)).toBeCloseTo(16);
  });

  it("handles a single-point path as distance to that point", () => {
    expect(distSqToPolyline(3, 4, [[0, 0]])).toBeCloseTo(25);
  });
});

describe("buildRibbon", () => {
  it("offsets a straight path by half the width on each side", () => {
    const { pairs } = buildRibbon(
      [
        [0, 0],
        [10, 0],
      ],
      4,
    );
    expect(pairs).toHaveLength(2);
    // Perp of +X direction is +Z on the left under our rotation.
    expect(pairs[0].lz).toBeCloseTo(2);
    expect(pairs[0].rz).toBeCloseTo(-2);
    expect(pairs[1].dist).toBeCloseTo(10);
  });

  it("skips duplicate points instead of emitting NaN", () => {
    const { pairs } = buildRibbon(
      [
        [0, 0],
        [0, 0],
        [5, 0],
      ],
      2,
    );
    for (const p of pairs) {
      expect(Number.isFinite(p.lx)).toBe(true);
      expect(Number.isFinite(p.rz)).toBe(true);
    }
  });
});

describe("orientedBoundingBox", () => {
  it("recovers a rotated rectangle with fill ~1", () => {
    // 4x2 rectangle rotated 30 degrees.
    const angle = Math.PI / 6;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const rect: Vec2[] = [
      [0, 0],
      [4 * cos, 4 * sin],
      [4 * cos - 2 * sin, 4 * sin + 2 * cos],
      [-2 * sin, 2 * cos],
    ];
    const obb = orientedBoundingBox(rect);
    expect(obb.longLen).toBeCloseTo(4, 1);
    expect(obb.shortLen).toBeCloseTo(2, 1);
    expect(obb.fill).toBeCloseTo(1, 2);
    // Long axis should align with the rotation direction (up to sign).
    expect(Math.abs(obb.longAxis[0] * cos + obb.longAxis[1] * sin)).toBeCloseTo(1, 3);
  });

  it("reports low fill for an L-shape", () => {
    const lShape: Vec2[] = [
      [0, 0],
      [2, 0],
      [2, 1],
      [1, 1],
      [1, 2],
      [0, 2],
    ];
    expect(orientedBoundingBox(lShape).fill).toBeLessThan(0.8);
    expect(polygonArea(lShape)).toBeCloseTo(3);
  });
});

describe("scatterInPolygon", () => {
  it("places all points inside and respects the keep filter", () => {
    const big: Vec2[] = [
      [0, 0],
      [50, 0],
      [50, 50],
      [0, 50],
    ];
    const pts = scatterInPolygon(big, 5, makeRng(1), (x) => x < 25);
    expect(pts.length).toBeGreaterThan(10);
    for (const [x, z] of pts) {
      expect(pointInPolygon(x, z, big)).toBe(true);
      expect(x).toBeLessThan(25);
    }
  });
});

describe("densifyPath", () => {
  it("subdivides long segments to the max step", () => {
    const path = densifyPath(
      [
        [0, 0],
        [30, 0],
      ],
      6,
    );
    expect(path.length).toBe(6); // 0, 6, 12, 18, 24, 30
    for (let i = 1; i < path.length; i++) {
      const step = Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
      expect(step).toBeLessThanOrEqual(6.001);
    }
    expect(path[path.length - 1]).toEqual([30, 0]);
  });
});

describe("PolygonSet", () => {
  // Two separated 10×10 squares, placed far apart so the grid spans many cells.
  const a: [number, number][] = [[0, 0], [10, 0], [10, 10], [0, 10]];
  const b: [number, number][] = [[200, 200], [210, 200], [210, 210], [200, 210]];

  it("matches a brute-force linear scan over random points", () => {
    const polys = [a, b];
    const set = new PolygonSet(polys, 16);
    const brute = (x: number, z: number) => polys.some((p) => pointInPolygon(x, z, p));
    const rng = makeRng(99);
    for (let i = 0; i < 4000; i++) {
      const x = rng() * 260 - 20;
      const z = rng() * 260 - 20;
      expect(set.contains(x, z)).toBe(brute(x, z));
    }
  });

  it("handles obvious in/out cases and the empty set", () => {
    const set = new PolygonSet([a, b], 16);
    expect(set.contains(5, 5)).toBe(true);
    expect(set.contains(205, 205)).toBe(true);
    expect(set.contains(100, 100)).toBe(false); // gap between squares
    expect(set.contains(-50, -50)).toBe(false); // outside extent
    expect(new PolygonSet([]).contains(0, 0)).toBe(false);
  });
});

describe("SegmentSet", () => {
  it("matches a brute-force nearest-segment scan", () => {
    const segs = [
      { ax: 0, az: 0, bx: 50, bz: 0, rSq: 9 },   // within 3 m of the x-axis run
      { ax: 100, az: 100, bx: 100, bz: 160, rSq: 4 }, // within 2 m
    ];
    const set = new SegmentSet(segs, 16);
    const brute = (x: number, z: number) =>
      segs.some((s) => distSqToSegment(x, z, s.ax, s.az, s.bx, s.bz) < s.rSq);
    const rng = makeRng(7);
    for (let i = 0; i < 4000; i++) {
      const x = rng() * 200 - 20;
      const z = rng() * 220 - 20;
      expect(set.near(x, z)).toBe(brute(x, z));
    }
    expect(new SegmentSet([]).near(0, 0)).toBe(false);
  });
});

describe("projectToPolyline", () => {
  it("projects an off-line point onto the nearest segment", () => {
    const path: Vec2[] = [
      [0, 0],
      [10, 0],
      [10, 10],
    ];
    const p = projectToPolyline(5, 3, path);
    expect(p).not.toBeNull();
    expect(p!.x).toBeCloseTo(5);
    expect(p!.z).toBeCloseTo(0);
    expect(p!.seg).toBe(0);
  });

  it("clamps to segment endpoints", () => {
    const path: Vec2[] = [
      [0, 0],
      [10, 0],
    ];
    const before = projectToPolyline(-5, 0, path);
    expect(before!.x).toBeCloseTo(0);
    expect(before!.t).toBe(0);

    const after = projectToPolyline(15, 5, path);
    expect(after!.x).toBeCloseTo(10);
    expect(after!.t).toBe(1);
  });
});

describe("smoothRing", () => {
  it("doubles vertices and keeps closure", () => {
    const square: Vec2[] = [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ];
    const s = smoothRing(square, 1);
    expect(s.length).toBe(8);
    expect(s[0][0]).toBeCloseTo(2.5);
    expect(s[0][1]).toBeCloseTo(0);
    expect(s[s.length - 1][0]).toBeCloseTo(0);
    expect(s[s.length - 1][1]).toBeCloseTo(2.5);
  });
});

describe("isSliverPolygon", () => {
  it("flags a long thin rod", () => {
    const rod: Vec2[] = [
      [0, 0],
      [100, 0],
      [100, 1],
      [0, 1],
    ];
    expect(isSliverPolygon(rod)).toBe(true);
  });

  it("keeps a square", () => {
    const square: Vec2[] = [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ];
    expect(isSliverPolygon(square)).toBe(false);
  });

  it("keeps a long wide river because fill ratio is high", () => {
    const river: Vec2[] = [
      [0, 0],
      [100, 0],
      [100, 8],
      [0, 8],
    ];
    expect(isSliverPolygon(river)).toBe(false);
  });
});
