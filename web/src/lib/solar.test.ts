import { describe, expect, it } from "vitest";
import { dateFromDayOfYear, dayOfYearFromDate, solarDeclination, sunEvents, sunPosition } from "@world-viewer/solar";

// Default world tile latitude (Gorzkie Pole, central-Poland lowland).
const LAT = 52.4858;

const SUMMER = 172; // June 21
const WINTER = 355; // Dec 21
const EQUINOX = 80; // ~March 21

const deg = (rad: number): number => (rad * 180) / Math.PI;

describe("date <-> dayOfYear", () => {
  it("maps Jan 1 to day 1 and Dec 31 to day 365", () => {
    expect(dayOfYearFromDate(1, 1)).toBe(1);
    expect(dayOfYearFromDate(12, 31)).toBe(365);
  });
  it("maps the summer solstice (Jun 21) near day 172", () => {
    expect(dayOfYearFromDate(6, 21)).toBe(172);
  });
  it("round-trips through dateFromDayOfYear", () => {
    for (const doy of [1, 50, 172, 288, 355, 365]) {
      const { month, day } = dateFromDayOfYear(doy);
      expect(dayOfYearFromDate(month, day)).toBe(doy);
    }
  });
});

describe("solarDeclination", () => {
  it("is near zero at the equinox", () => {
    expect(Math.abs(deg(solarDeclination(EQUINOX)))).toBeLessThan(1.5);
  });
  it("is +23.4 deg at the summer solstice", () => {
    expect(deg(solarDeclination(SUMMER))).toBeCloseTo(23.4, 0);
  });
  it("is -23.4 deg at the winter solstice", () => {
    expect(deg(solarDeclination(WINTER))).toBeCloseTo(-23.4, 0);
  });
});

describe("sunPosition", () => {
  it("puts the sun due south and high at summer-solstice noon", () => {
    const p = sunPosition(SUMMER, 12, LAT);
    // Noon elevation = 90 - |lat - decl| = 90 - |52.49 - 23.44| ~ 61 deg.
    expect(deg(p.elevation)).toBeCloseTo(61, 0);
    // Azimuth measured from north, clockwise: due south = 180 deg.
    expect(deg(p.azimuth)).toBeCloseTo(180, 0);
  });

  it("keeps the sun low at winter-solstice noon", () => {
    const p = sunPosition(WINTER, 12, LAT);
    // 90 - |52.49 + 23.44| ~ 14 deg — the long-shadow winter sun.
    expect(deg(p.elevation)).toBeCloseTo(14, 0);
  });

  it("places the sun below the horizon at midnight", () => {
    expect(sunPosition(SUMMER, 0, LAT).elevation).toBeLessThan(0);
  });

  it("rises in the east in the morning", () => {
    // 06:00 summer — azimuth should be roughly easterly (45..135 deg).
    const az = deg(sunPosition(SUMMER, 6, LAT).azimuth);
    expect(az).toBeGreaterThan(45);
    expect(az).toBeLessThan(135);
  });
});

describe("sunEvents", () => {
  it("gives a ~12 h day symmetric around noon at the equinox", () => {
    const e = sunEvents(EQUINOX, LAT);
    expect(e.polar).toBe("none");
    expect(e.sunrise).not.toBeNull();
    expect(e.sunset).not.toBeNull();
    // Equation of time ignored -> sunrise/sunset symmetric about solar noon.
    expect(e.sunrise! + e.sunset!).toBeCloseTo(24, 1);
    // Refraction makes the day a touch over 12 h.
    expect(e.sunset! - e.sunrise!).toBeGreaterThan(12);
    expect(e.sunset! - e.sunrise!).toBeLessThan(12.6);
  });

  it("has a long day at the summer solstice", () => {
    const e = sunEvents(SUMMER, LAT);
    expect(e.sunrise!).toBeLessThan(4); // before 04:00 local solar
    expect(e.sunset!).toBeGreaterThan(20); // after 20:00
  });

  it("has a short day at the winter solstice (~15:50 sunset)", () => {
    const e = sunEvents(WINTER, LAT);
    expect(e.sunrise!).toBeGreaterThan(8);
    expect(e.sunset!).toBeGreaterThan(15.5);
    expect(e.sunset!).toBeLessThan(16);
  });

  it("orders blue -> golden -> sunrise in the morning", () => {
    const e = sunEvents(SUMMER, LAT);
    // blueMorning = [-6deg, -4deg], goldenMorning = [-4deg, +6deg].
    expect(e.blueMorning![0]).toBeLessThan(e.blueMorning![1]);
    expect(e.blueMorning![1]).toBeCloseTo(e.goldenMorning![0], 5);
    expect(e.goldenMorning![0]).toBeLessThan(e.sunrise!);
    expect(e.sunrise!).toBeLessThan(e.goldenMorning![1]);
  });

  it("mirrors the morning windows in the evening", () => {
    const e = sunEvents(SUMMER, LAT);
    // goldenEvening = [+6deg, -4deg], blueEvening = [-4deg, -6deg]; descending.
    expect(e.goldenEvening![0]).toBeLessThan(e.goldenEvening![1]);
    expect(e.goldenEvening![1]).toBeCloseTo(e.blueEvening![0], 5);
    expect(e.blueEvening![0]).toBeLessThan(e.blueEvening![1]);
  });

  it("reports polar day inside the Arctic circle at the summer solstice", () => {
    const e = sunEvents(SUMMER, 78);
    expect(e.polar).toBe("day");
    expect(e.sunrise).toBeNull();
    expect(e.sunset).toBeNull();
  });

  it("reports polar night inside the Arctic circle at the winter solstice", () => {
    const e = sunEvents(WINTER, 78);
    expect(e.polar).toBe("night");
    expect(e.sunrise).toBeNull();
  });
});
