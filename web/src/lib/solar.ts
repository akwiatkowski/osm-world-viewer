/**
 * Solar geometry — pure, framework-free, unit-tested.
 *
 * Two jobs:
 *   1. sunPosition(): where the sun is (elevation + azimuth) for a given
 *      day-of-year, time-of-day and latitude. sky.ts drives the sun light,
 *      sky shader and shadow box from this.
 *   2. sunEvents(): the day's light landmarks — sunrise, sunset, and the
 *      golden- and blue-hour windows — for the control-panel readout.
 *
 * Conventions:
 *   - The in-game clock IS local solar time. We deliberately ignore the
 *     equation of time and the timezone/longitude offset, so solar noon is
 *     exactly 12:00 and every event is symmetric about it. Good to a few
 *     minutes — far inside what the eye reads as "the sun is in the right
 *     place".
 *   - Angles are radians unless a name says ...Deg.
 *   - Azimuth is measured FROM north, increasing CLOCKWISE (0 = N, 90 = E,
 *     180 = S, 270 = W), matching a compass.
 */

const DEG = Math.PI / 180;

/** Earth's axial tilt — the maximum solar declination. */
const AXIAL_TILT_DEG = 23.44;

/**
 * Apparent sunrise/sunset altitude: the sun's centre sits 0.833 deg BELOW
 * the true horizon when its upper limb touches it — ~34' of atmospheric
 * refraction plus the 16' semi-diameter of the disc. Standard value used by
 * the NOAA solar calculator.
 */
const HORIZON_DEG = -0.833;

/** Golden hour: warm directional light while the sun is below +6 deg. */
const GOLDEN_DEG = 6;
/** Blue hour: the soft blue band with the sun between -6 and -4 deg. */
const BLUE_LOW_DEG = -6;
const BLUE_HIGH_DEG = -4;

/** Days per month in the 365-day (no-leap) model the sun math assumes. */
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Day-of-year (1..365) from a 1-based month and day. */
export function dayOfYearFromDate(month: number, day: number): number {
  let d = day;
  for (let m = 0; m < month - 1; m++) d += MONTH_DAYS[m];
  return d;
}

/** Inverse: 1-based {month, day} from a day-of-year (wraps to 1..365). */
export function dateFromDayOfYear(dayOfYear: number): { month: number; day: number } {
  let d = (((Math.round(dayOfYear) - 1) % 365) + 365) % 365 + 1;
  let m = 0;
  while (d > MONTH_DAYS[m]) {
    d -= MONTH_DAYS[m];
    m++;
  }
  return { month: m + 1, day: d };
}

export interface SunPosition {
  /** Angle above the horizon, radians (negative = below). */
  elevation: number;
  /** Compass bearing of the sun, radians from north, clockwise. */
  azimuth: number;
}

/** A [start, end] pair of clock hours (0..24), or null when it never occurs. */
export type HourWindow = [number, number] | null;

export interface SunEvents {
  /** "none" normal; "day" = midnight sun; "night" = sun never rises. */
  polar: "none" | "day" | "night";
  /** Clock hour the upper limb crosses the horizon (null if polar). */
  sunrise: number | null;
  sunset: number | null;
  /** Morning blue hour [-6 deg, -4 deg] and the golden hour [-4 deg, +6 deg]. */
  blueMorning: HourWindow;
  goldenMorning: HourWindow;
  /** Evening golden hour [+6 deg, -4 deg] and blue hour [-4 deg, -6 deg]. */
  goldenEvening: HourWindow;
  blueEvening: HourWindow;
}

/**
 * Solar declination via Cooper's approximation (±0.5 deg). Earth's axial
 * tilt projected onto the season: +23.44 deg at the June solstice, -23.44
 * at December. The +10 offset places the December solstice near day 355.
 */
export function solarDeclination(dayOfYear: number): number {
  return -AXIAL_TILT_DEG * DEG * Math.cos((2 * Math.PI * (dayOfYear + 10)) / 365);
}

/**
 * Sun elevation + azimuth from the standard horizontal-coordinate formulas
 * (e.g. the NOAA solar calculator), with the hour angle taken straight from
 * the local-solar-time clock (15 deg per hour from noon).
 */
export function sunPosition(dayOfYear: number, hours: number, latDeg: number): SunPosition {
  const decl = solarDeclination(dayOfYear);
  const phi = latDeg * DEG;
  const H = (hours - 12) * 15 * DEG; // hour angle: 0 at noon, +west

  const sinEl = Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(H);
  const elevation = Math.asin(Math.max(-1, Math.min(1, sinEl)));

  // Azimuth measured from SOUTH, west-positive; +PI rotates it to a
  // from-north clockwise compass bearing.
  const azSouth = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(decl) * Math.cos(phi));
  let azimuth = azSouth + Math.PI;
  if (azimuth < 0) azimuth += 2 * Math.PI;
  if (azimuth >= 2 * Math.PI) azimuth -= 2 * Math.PI;

  return { elevation, azimuth };
}

/**
 * Unit world-space direction toward the sun. World axes: +X = east, +Y = up,
 * -Z = north (matching the rest of the app). Convenience for sky.ts.
 */
export function sunWorldDirection(p: SunPosition): { x: number; y: number; z: number } {
  const cosEl = Math.cos(p.elevation);
  return {
    x: Math.sin(p.azimuth) * cosEl,
    y: Math.sin(p.elevation),
    z: -Math.cos(p.azimuth) * cosEl,
  };
}

/**
 * Clock hour at which the sun passes a target altitude, on the given side of
 * noon. Returns null when the sun never reaches that altitude that day
 * (e.g. no -6 deg crossing during a bright sub-polar summer night).
 *
 * Inverts elevation(H): cos(H) = (sin h - sin φ sin δ) / (cos φ cos δ).
 */
function hourAtAltitude(
  altDeg: number,
  decl: number,
  phi: number,
  side: "morning" | "evening",
): number | null {
  const cosH = (Math.sin(altDeg * DEG) - Math.sin(phi) * Math.sin(decl)) / (Math.cos(phi) * Math.cos(decl));
  if (cosH < -1 || cosH > 1) return null; // altitude never reached this day
  const offset = (Math.acos(cosH) / DEG) / 15; // hours from solar noon
  return side === "morning" ? 12 - offset : 12 + offset;
}

/** [start, end] only if both edges occur, else null. */
function window(a: number | null, b: number | null): HourWindow {
  return a === null || b === null ? null : [a, b];
}

/**
 * The day's light landmarks for a date + latitude. All times are local solar
 * clock hours; windows are ordered as the sun travels (ascending in the
 * morning, descending in the evening).
 */
export function sunEvents(dayOfYear: number, latDeg: number): SunEvents {
  const decl = solarDeclination(dayOfYear);
  const phi = latDeg * DEG;

  // Polar check from the elevation extremes (noon = highest, midnight = lowest).
  const noonEl = sunPosition(dayOfYear, 12, latDeg).elevation;
  const midnightEl = sunPosition(dayOfYear, 0, latDeg).elevation;
  const horizon = HORIZON_DEG * DEG;
  const polar: SunEvents["polar"] = noonEl < horizon ? "night" : midnightEl > horizon ? "day" : "none";

  const at = (alt: number, side: "morning" | "evening") => hourAtAltitude(alt, decl, phi, side);

  return {
    polar,
    sunrise: at(HORIZON_DEG, "morning"),
    sunset: at(HORIZON_DEG, "evening"),
    blueMorning: window(at(BLUE_LOW_DEG, "morning"), at(BLUE_HIGH_DEG, "morning")),
    goldenMorning: window(at(BLUE_HIGH_DEG, "morning"), at(GOLDEN_DEG, "morning")),
    goldenEvening: window(at(GOLDEN_DEG, "evening"), at(BLUE_HIGH_DEG, "evening")),
    blueEvening: window(at(BLUE_HIGH_DEG, "evening"), at(BLUE_LOW_DEG, "evening")),
  };
}
