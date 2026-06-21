import { describe, expect, it } from "vitest";
import { SEASONS, seasonForDay } from "@world-viewer/core/atmosphere/season";

const byName = (name: string) => SEASONS.find((s) => s.name === name)!;

describe("seasonForDay", () => {
  it("reproduces a keyframe season at its representative day", () => {
    const summer = seasonForDay(172);
    expect(summer.name).toBe("summer");
    expect(summer.snow).toBeCloseTo(0, 5);
    expect(summer.deciduousColor.getHex()).toBe(byName("summer").deciduousColor.getHex());
  });

  it("returns the exact requested day for the sun path", () => {
    expect(seasonForDay(200).dayOfYear).toBe(200);
  });

  it("buries grass under snow deep in winter", () => {
    const w = seasonForDay(355);
    expect(w.snow).toBeCloseTo(1, 5);
    expect(w.grassHidden).toBe(true);
  });

  it("blends snow between bracketing seasons (autumn->winter)", () => {
    // Day 320 sits between autumn (288, snow 0) and winter (355, snow 1).
    const s = seasonForDay(320);
    expect(s.snow).toBeGreaterThan(0);
    expect(s.snow).toBeLessThan(1);
  });

  it("interpolates deciduous color between summer green and autumn orange", () => {
    // Day 230 between summer (172) and autumn (288): redder than summer,
    // greener than autumn.
    const mid = seasonForDay(230).deciduousColor;
    const summer = byName("summer").deciduousColor;
    const autumn = byName("autumn").deciduousColor;
    expect(mid.r).toBeGreaterThan(summer.r);
    expect(mid.r).toBeLessThan(autumn.r);
  });

  it("wraps across New Year (winter -> spring)", () => {
    // Day 30 (late January) sits on the wrapped winter(355)->spring(105+365)
    // segment: still snowy but melting toward spring.
    const s = seasonForDay(30);
    expect(s.snow).toBeGreaterThan(0);
    expect(s.snow).toBeLessThan(1);
  });

  it("normalizes out-of-range days", () => {
    expect(seasonForDay(0).dayOfYear).toBe(365);
    expect(seasonForDay(366).dayOfYear).toBe(1);
  });
});
