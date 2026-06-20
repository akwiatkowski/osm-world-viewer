/**
 * Control panel — native DOM, zero-dependency, toggled with Tab.
 *
 * Opening releases pointer lock so the controls are clickable and grabs the
 * keyboard (the player stops moving); closing hands both back. The panel is
 * the home for time-of-day, date (which also drives the season), time speed,
 * the look-mode grade, wind, fog (incl. a clear "drone" preset) and the
 * graphics-quality knobs, plus a live readout of the clock, FPS and the day's
 * sun times (sunrise / sunset / golden & blue hours).
 *
 * Inputs are the setters (their events call into the bindings); the panel is
 * kept in sync the other way by update(), which refreshes any control the user
 * is NOT currently touching — so keyboard shortcuts and the panel never fight.
 */

import type { LookMode } from "@world-viewer/core/post";
import { buildTree, comparePlaces, type SortKey, type VoivodeshipGroup } from "@world-viewer-app/places";
import { dateFromDayOfYear, dayOfYearFromDate, sunEvents } from "@world-viewer/solar";
import type { PlaceMeta } from "@world-viewer/types";
import type { WeatherKind } from "@world-viewer/core/atmosphere/weather";

/** Live scene state pushed in every frame for the read-only readouts + sync. */
export interface PanelLive {
  hours: number;
  fps: number;
  dayOfYear: number;
  timeSpeed: number;
  paused: boolean;
  look: LookMode;
  weather: WeatherKind;
  seasonName: string;
  /** Wind base strength, 0..1. */
  windBase: number;
  /** Floating labels visible (kept in sync with the L key). */
  labels: boolean;
}

export interface QualityInitial {
  dpr: number;
  ao: boolean;
  bloom: number;
  mist: boolean;
  cloudShadows: boolean;
  shadow: number;
  fogScale: number;
  adaptive: boolean;
}

export interface PanelBindings {
  worldName: string;
  lat: number;
  /** Every prepared place, for the voivodeship → gmina → place browse tree. */
  places: PlaceMeta[];
  /** Slug of the place currently loaded (highlighted, non-clickable). */
  currentSlug: string;
  /** Called with a slug to switch place (caller reloads with ?place=). */
  onSelectPlace(slug: string): void;
  windDirDeg: number;
  /** Initial visibility of the (procedural) power lines toggle. */
  powerLines: boolean;
  /** Initial visibility of the plot-border / fence toggle. */
  borders: boolean;
  /** Initial enabled state of moving traffic. */
  traffic: boolean;
  quality: QualityInitial;
  setHours(h: number): void;
  setDayOfYear(d: number): void;
  setSpeed(s: number): void;
  setPaused(p: boolean): void;
  setLook(m: LookMode): void;
  setWeather(k: WeatherKind): void;
  setLabels(b: boolean): void;
  setPowerLines(b: boolean): void;
  setBorders(b: boolean): void;
  setTraffic(b: boolean): void;
  setWindDirDeg(deg: number): void;
  setWindBase(v: number): void;
  setFogScale(v: number): void;
  setDpr(v: number): void;
  setAO(b: boolean): void;
  setBloom(v: number): void;
  setMist(b: boolean): void;
  setCloudShadows(b: boolean): void;
  setShadow(size: number): void;
  setAdaptive(b: boolean): void;
  /** Capture a supersampled PNG of the current view and download it. */
  onRenderStill(): void;
  onOpenChange(open: boolean): void;
}

const SPEED_PRESETS = [1, 10, 60, 300, 900, 1800, 3600];

function fmtHour(h: number): string {
  const hh = Math.floor(((h % 24) + 24) % 24);
  const mm = Math.floor((((h % 1) + 1) % 1) * 60);
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function fmtEvent(t: number | null): string {
  return t === null ? "—" : fmtHour(t);
}

export class ControlPanel {
  private readonly root: HTMLElement;
  private open = false;
  private lastSunDay = NaN;

  // Cached controls we read/sync.
  private readonly el: {
    clock: HTMLElement;
    fps: HTMLElement;
    season: HTMLElement;
    sun: HTMLElement;
    date: HTMLInputElement;
    hour: HTMLInputElement;
    hourLabel: HTMLElement;
    speed: HTMLSelectElement;
    pause: HTMLInputElement;
    look: HTMLSelectElement;
    weather: HTMLSelectElement;
    labels: HTMLInputElement;
    windDir: HTMLInputElement;
    windStr: HTMLInputElement;
    fog: HTMLInputElement;
    voi: HTMLSelectElement;
    gmina: HTMLSelectElement;
    psort: HTMLSelectElement;
    placelist: HTMLElement;
  };

  // Places browse state. The tree is rebuilt when the sort key changes.
  private placeSort: SortKey = "name";
  private placeTree: VoivodeshipGroup[] = [];
  private selVoi = "";
  /** Selected gmina commune-key, or "*" for all gminas in the voivodeship. */
  private selGmina = "*";

  constructor(private readonly b: PanelBindings) {
    const root = document.createElement("div");
    root.id = "panel";
    root.innerHTML = this.markup();
    document.body.appendChild(root);
    this.root = root;
    this.injectStyle();

    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    this.el = {
      clock: q(".v-clock"),
      fps: q(".v-fps"),
      season: q(".v-season"),
      sun: q(".v-sun"),
      date: q("#c-date"),
      hour: q("#c-hour"),
      hourLabel: q(".v-hour"),
      speed: q("#c-speed"),
      pause: q("#c-pause"),
      look: q("#c-look"),
      weather: q("#c-weather"),
      labels: q("#c-labels"),
      windDir: q("#c-winddir"),
      windStr: q("#c-windstr"),
      fog: q("#c-fog"),
      voi: q("#c-voi"),
      gmina: q("#c-gmina"),
      psort: q("#c-psort"),
      placelist: q("#c-placelist"),
    };

    this.initQuality();
    this.wireEvents();
    this.initPlaces();
    this.setOpen(false);
  }

  // --- Public API -----------------------------------------------------------

  isOpen(): boolean {
    return this.open;
  }

  /** The slot the minimap canvas renders into (folded into the panel). */
  minimapContainer(): HTMLElement {
    return this.root.querySelector("#c-minimap") as HTMLElement;
  }

  toggle(): void {
    this.setOpen(!this.open);
  }

  /** Push live state for the readouts; sync any control not being edited. */
  update(live: PanelLive): void {
    if (!this.open) return;
    const active = document.activeElement;
    const idle = (e: HTMLElement) => e !== active;

    this.el.clock.textContent = fmtHour(live.hours);
    this.el.fps.textContent = `${Math.round(live.fps)} fps`;
    this.el.season.textContent = live.seasonName;

    if (live.dayOfYear !== this.lastSunDay) {
      this.lastSunDay = live.dayOfYear;
      this.refreshSunTimes(live.dayOfYear);
      if (idle(this.el.date)) {
        const { month, day } = dateFromDayOfYear(live.dayOfYear);
        this.el.date.value = `2025-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      }
    }

    if (idle(this.el.hour)) this.el.hour.value = String(live.hours);
    this.el.hourLabel.textContent = fmtHour(live.hours);
    if (idle(this.el.pause)) this.el.pause.checked = live.paused;
    if (idle(this.el.look)) this.el.look.value = live.look;
    if (idle(this.el.weather)) this.el.weather.value = live.weather;
    if (idle(this.el.labels)) this.el.labels.checked = live.labels;
    if (idle(this.el.windStr)) this.el.windStr.value = String(Math.round(live.windBase * 100));
    if (idle(this.el.speed)) {
      const nearest = SPEED_PRESETS.reduce((a, c) => (Math.abs(c - live.timeSpeed) < Math.abs(a - live.timeSpeed) ? c : a));
      this.el.speed.value = String(nearest);
    }
  }

  // --- Internals ------------------------------------------------------------

  private setOpen(open: boolean): void {
    this.open = open;
    this.root.classList.toggle("open", open);
    this.b.onOpenChange(open);
    if (open) this.refreshSunTimes(this.lastSunDay || 172);
  }

  private refreshSunTimes(dayOfYear: number): void {
    const e = sunEvents(dayOfYear, this.b.lat);
    if (e.polar === "day") {
      this.el.sun.innerHTML = `<span class="su-row">☀ midnight sun — no sunrise/sunset</span>`;
      return;
    }
    if (e.polar === "night") {
      this.el.sun.innerHTML = `<span class="su-row">🌑 polar night — sun never rises</span>`;
      return;
    }
    // A clickable hour: jumps the clock there. Null times aren't clickable.
    const go = (h: number | null, txt: string): string =>
      h === null ? txt : `<a class="su-go" data-h="${h}">${txt}</a>`;
    // Single-instant row (sunrise/sunset): name + time both jump to it.
    const instant = (label: string, t: number | null): string =>
      `<span class="su-row"><span>${go(t, label)}</span><span>${go(t, fmtEvent(t))}</span></span>`;
    // Period row: the name jumps to the period's CENTRE; start/end jump to each.
    const period = (label: string, a: number | null, b: number | null): string => {
      const center = a !== null && b !== null ? (a + b) / 2 : (a ?? b);
      return `<span class="su-row"><span>${go(center, label)}</span>` +
        `<span>${go(a, fmtEvent(a))} – ${go(b, fmtEvent(b))}</span></span>`;
    };
    this.el.sun.innerHTML =
      instant("🌅 sunrise", e.sunrise) +
      instant("🌇 sunset", e.sunset) +
      period("🟡 golden AM", e.goldenMorning?.[0] ?? null, e.goldenMorning?.[1] ?? null) +
      period("🟡 golden PM", e.goldenEvening?.[0] ?? null, e.goldenEvening?.[1] ?? null) +
      period("🔵 blue AM", e.blueMorning?.[0] ?? null, e.blueMorning?.[1] ?? null) +
      period("🔵 blue PM", e.blueEvening?.[0] ?? null, e.blueEvening?.[1] ?? null);
  }

  private initQuality(): void {
    const q = this.b.quality;
    const set = (sel: string, v: string | boolean) => {
      const e = this.root.querySelector(sel) as HTMLInputElement | HTMLSelectElement;
      if (typeof v === "boolean") (e as HTMLInputElement).checked = v;
      else e.value = v;
    };
    set("#c-dpr", String(q.dpr));
    set("#c-ao", q.ao);
    set("#c-bloom", String(Math.round(q.bloom * 100)));
    set("#c-mist", q.mist);
    set("#c-cloudshadow", q.cloudShadows);
    set("#c-shadow", String(q.shadow));
    set("#c-adaptive", q.adaptive);
    set("#c-power", this.b.powerLines);
    set("#c-borders", this.b.borders);
    set("#c-traffic", this.b.traffic);
    this.el.fog.value = String(Math.round(q.fogScale * 100));
    this.el.windDir.value = String(Math.round(this.b.windDirDeg));
    // windStr is synced from live wind.base by update() once the panel opens.
  }

  private wireEvents(): void {
    const b = this.b;
    const on = (sel: string, ev: string, fn: (e: HTMLInputElement) => void) =>
      this.root.querySelector(sel)!.addEventListener(ev, (e) => fn(e.target as HTMLInputElement));

    on("#c-date", "input", (e) => {
      const [, m, d] = e.value.split("-").map(Number);
      if (m && d) b.setDayOfYear(dayOfYearFromDate(m, d));
    });
    on("#c-hour", "input", (e) => b.setHours(parseFloat(e.value)));
    on("#c-speed", "change", (e) => b.setSpeed(parseInt(e.value, 10)));
    on("#c-pause", "change", (e) => b.setPaused(e.checked));
    on("#c-look", "change", (e) => b.setLook(e.value as LookMode));
    on("#c-weather", "change", (e) => b.setWeather(e.value as WeatherKind));
    on("#c-labels", "change", (e) => b.setLabels(e.checked));
    on("#c-power", "change", (e) => b.setPowerLines(e.checked));
    on("#c-borders", "change", (e) => b.setBorders(e.checked));
    on("#c-traffic", "change", (e) => b.setTraffic(e.checked));

    // Places browse: voivodeship → gmina → place list, re-sortable.
    on("#c-voi", "change", (e) => { this.selVoi = e.value; this.selGmina = "*"; this.populateGminas(); this.renderPlaceList(); });
    on("#c-gmina", "change", (e) => { this.selGmina = e.value; this.renderPlaceList(); });
    on("#c-psort", "change", (e) => { this.placeSort = e.value as SortKey; this.placeTree = buildTree(b.places, this.placeSort); this.renderPlaceList(); });
    this.el.placelist.addEventListener("click", (e) => {
      const row = (e.target as HTMLElement).closest("[data-slug]") as HTMLElement | null;
      const slug = row?.dataset.slug;
      if (slug && slug !== b.currentSlug) b.onSelectPlace(slug);
    });

    // Click a sun-time (or a period's name → its centre) to time-travel there.
    this.el.sun.addEventListener("click", (e) => {
      const t = (e.target as HTMLElement).closest("[data-h]") as HTMLElement | null;
      if (t?.dataset.h) {
        b.setHours(parseFloat(t.dataset.h));
        this.el.hour.value = t.dataset.h; // reflect immediately, before next sync
      }
    });
    on("#c-winddir", "input", (e) => b.setWindDirDeg(parseFloat(e.value)));
    on("#c-windstr", "input", (e) => b.setWindBase(parseFloat(e.value) / 100));
    on("#c-fog", "input", (e) => b.setFogScale(parseFloat(e.value) / 100));
    on("#c-dpr", "change", (e) => b.setDpr(parseFloat(e.value)));
    on("#c-ao", "change", (e) => b.setAO(e.checked));
    on("#c-bloom", "input", (e) => b.setBloom(parseFloat(e.value) / 100));
    on("#c-mist", "change", (e) => b.setMist(e.checked));
    on("#c-cloudshadow", "change", (e) => b.setCloudShadows(e.checked));
    on("#c-shadow", "change", (e) => b.setShadow(parseInt(e.value, 10)));
    on("#c-adaptive", "change", (e) => b.setAdaptive(e.checked));

    // "Clear (drone)" preset: kill fog + mist for crisp aerial flythroughs.
    this.root.querySelector("#c-drone")!.addEventListener("click", () => {
      b.setFogScale(0);
      b.setMist(false);
      this.el.fog.value = "0";
      (this.root.querySelector("#c-mist") as HTMLInputElement).checked = false;
    });

    this.root.querySelector("#c-still")!.addEventListener("click", () => b.onRenderStill());

    // Tab toggles the panel from anywhere; Esc closes it.
    window.addEventListener("keydown", (e) => {
      if (e.code === "Tab") {
        e.preventDefault();
        this.toggle();
      } else if (e.code === "Escape" && this.open) {
        this.setOpen(false);
      }
    });
    // Keep game/keyboard shortcuts from firing while editing the panel.
    this.root.addEventListener("keydown", (e) => {
      if ((e as KeyboardEvent).code !== "Tab") e.stopPropagation();
    });
  }

  // --- Places browse --------------------------------------------------------

  /** Build the tree, default the selection to where we currently are, render. */
  private initPlaces(): void {
    this.placeTree = buildTree(this.b.places, this.placeSort);
    const here = this.b.places.find((p) => p.slug === this.b.currentSlug);
    // Default the selection to where we currently are. Unmatched places (null
    // province/commune) live in the "—" bucket buildTree creates, so map null
    // to that key rather than falling through to the first voivodeship.
    this.selVoi = here ? (here.province ?? "—") : (this.placeTree[0]?.name ?? "");
    this.selGmina = here ? (here.commune ?? "—") : "*";

    // Voivodeship options (name-sorted; stable across sort changes).
    this.el.voi.replaceChildren(...this.placeTree.map((v) => {
      const o = document.createElement("option");
      o.value = v.name;
      o.textContent = v.name;
      return o;
    }));
    this.el.voi.value = this.selVoi;
    this.populateGminas();
    this.renderPlaceList();
  }

  /** Repopulate the gmina select for the selected voivodeship. */
  private populateGminas(): void {
    const voi = this.placeTree.find((v) => v.name === this.selVoi);
    const opts: HTMLOptionElement[] = [];
    const all = document.createElement("option");
    all.value = "*";
    all.textContent = `all gminas (${voi?.gminas.reduce((n, g) => n + g.places.length, 0) ?? 0})`;
    opts.push(all);
    for (const g of voi?.gminas ?? []) {
      const o = document.createElement("option");
      o.value = g.key;
      o.textContent = `${g.name}${g.type ? ` (${g.type})` : ""} · ${g.places.length}`;
      opts.push(o);
    }
    this.el.gmina.replaceChildren(...opts);
    // Keep the current gmina selected if it's still valid, else fall back to all.
    if (!opts.some((o) => o.value === this.selGmina)) this.selGmina = "*";
    this.el.gmina.value = this.selGmina;
  }

  /** Render the clickable place rows for the current voivodeship + gmina + sort. */
  private renderPlaceList(): void {
    const voi = this.placeTree.find((v) => v.name === this.selVoi);
    let places: PlaceMeta[] = [];
    if (voi) {
      if (this.selGmina === "*") {
        places = voi.gminas.flatMap((g) => g.places).sort((a, b) => comparePlaces(a, b, this.placeSort));
      } else {
        places = voi.gminas.find((g) => g.key === this.selGmina)?.places ?? [];
      }
    }
    const rows = places.map((p) => {
      const row = document.createElement("div");
      row.className = "place-row" + (p.slug === this.b.currentSlug ? " current" : "");
      row.dataset.slug = p.slug;
      const name = document.createElement("span");
      name.className = "pl-name";
      name.textContent = p.name;
      const stat = document.createElement("span");
      stat.className = "pl-stat";
      stat.textContent = this.placeStat(p);
      row.append(name, stat);
      return row;
    });
    this.el.placelist.replaceChildren(...rows);
  }

  /** One-line stat for a place row: population (if known) · buildings · area. */
  private placeStat(p: PlaceMeta): string {
    const parts: string[] = [];
    if (p.population != null) parts.push(`${p.population.toLocaleString("pl")} pop`);
    parts.push(`${p.buildingCount} bld`);
    parts.push(`${(p.areaM2 / 1e6).toFixed(2)} km²`);
    return parts.join(" · ");
  }

  private markup(): string {
    const opt = (vals: (string | number)[], labels?: string[]) =>
      vals.map((v, i) => `<option value="${v}">${labels ? labels[i] : v}</option>`).join("");
    return `
      <div class="hd"><b>${this.b.worldName}</b><span class="hint">Tab to close</span></div>
      <div class="info">
        <div class="big"><span class="v-clock">12:00</span><span class="v-fps">– fps</span></div>
        <div class="sub">season: <span class="v-season">summer</span></div>
        <div class="v-sun sun"></div>
      </div>
      <div class="map" id="c-minimap"></div>

      <div class="grp">Place</div>
      <div id="c-places">
        <label>Voivodeship <select id="c-voi"></select></label>
        <label>Gmina <select id="c-gmina"></select></label>
        <label>Sort <select id="c-psort">${opt(["name", "population", "buildings"], ["name", "population", "buildings"])}</select></label>
        <div class="placelist" id="c-placelist"></div>
      </div>

      <div class="grp">Time</div>
      <label>Date <input type="date" id="c-date" value="2025-06-21"></label>
      <label>Hour <span class="v-hour">12:00</span>
        <input type="range" id="c-hour" min="0" max="24" step="0.02" value="12"></label>
      <label>Speed
        <select id="c-speed">${opt(SPEED_PRESETS, ["1× real", "10×", "60× (1min/s)", "300×", "900× (15min/s)", "1800×", "3600× (1hr/s)"])}</select></label>
      <label class="ck"><input type="checkbox" id="c-pause"> Pause time</label>

      <div class="grp">Look &amp; weather</div>
      <label>Look
        <select id="c-look">${opt(["physical", "cinematic", "saturated"], ["physical realism", "cinematic", "saturated landscape"])}</select></label>
      <label>Weather
        <select id="c-weather">${opt(["clear", "rain", "snow"])}</select></label>
      <label class="ck"><input type="checkbox" id="c-labels"> Place &amp; street labels (L)</label>
      <label class="ck"><input type="checkbox" id="c-power"> Power lines</label>
      <label class="ck"><input type="checkbox" id="c-borders"> Plot borders / fences</label>
      <label class="ck"><input type="checkbox" id="c-traffic"> Moving traffic (V)</label>

      <div class="grp">Wind</div>
      <label>Direction <input type="range" id="c-winddir" min="0" max="360" step="1" value="0"></label>
      <label>Strength <input type="range" id="c-windstr" min="0" max="100" step="1" value="40"></label>

      <div class="grp">Atmosphere</div>
      <label>Fog <input type="range" id="c-fog" min="0" max="200" step="1" value="100"></label>
      <label class="ck"><input type="checkbox" id="c-mist"> Dawn mist</label>
      <label class="ck"><input type="checkbox" id="c-cloudshadow"> Cloud shadows</label>
      <button id="c-drone" type="button">Clear sky (drone)</button>
      <button id="c-still" type="button">📷 Render still (PNG)</button>

      <div class="grp">Quality</div>
      <label>Pixel ratio <select id="c-dpr">${opt([1, 1.5, 2], ["1×", "1.5×", "2× (retina)"])}</select></label>
      <label>Shadows <select id="c-shadow">${opt([1024, 2048, 4096], ["1k", "2k", "4k"])}</select></label>
      <label>Bloom <input type="range" id="c-bloom" min="0" max="150" step="5" value="55"></label>
      <label class="ck"><input type="checkbox" id="c-ao"> Ambient occlusion</label>
      <label class="ck"><input type="checkbox" id="c-adaptive"> Auto-drop quality if &lt;5 fps</label>
    `;
  }

  private injectStyle(): void {
    const style = document.createElement("style");
    style.textContent = `
      #panel { position: fixed; top: 0; right: 0; width: 420px; max-height: 100vh;
               overflow-y: auto; z-index: 20; box-sizing: border-box;
               padding: 12px 14px 20px; color: #e8eef6;
               font: 12px/1.5 ui-monospace, Menlo, monospace;
               background: rgba(12, 16, 22, 0.82); backdrop-filter: blur(8px);
               border-left: 1px solid rgba(255,255,255,0.08);
               transform: translateX(100%); transition: transform 0.18s ease;
               display: none; }
      #panel.open { transform: translateX(0); display: block; }
      #panel .hd { display: flex; justify-content: space-between; align-items: baseline;
                   font-size: 14px; margin-bottom: 8px; }
      #panel .hint { font-size: 10px; opacity: 0.5; }
      #panel .info { background: rgba(255,255,255,0.05); border-radius: 8px;
                     padding: 8px 10px; margin-bottom: 10px; }
      #panel .big { display: flex; justify-content: space-between; align-items: baseline; }
      #panel .v-clock { font-size: 22px; font-weight: 700; }
      #panel .v-fps { font-size: 11px; opacity: 0.7; }
      #panel .sub { font-size: 11px; opacity: 0.75; margin: 2px 0 6px; }
      #panel .map { margin: 10px 0 4px; }
      #panel .sun { display: flex; flex-direction: column; gap: 1px; font-size: 11px; }
      #panel .su-row { display: flex; justify-content: space-between; opacity: 0.85; }
      #panel .su-go { cursor: pointer; text-decoration: underline dotted; text-underline-offset: 2px; }
      #panel .su-go:hover { color: #ffd98a; opacity: 1; }
      #panel .grp { margin: 12px 0 4px; font-size: 10px; letter-spacing: 0.08em;
                    text-transform: uppercase; opacity: 0.5; }
      #panel label { display: flex; align-items: center; justify-content: space-between;
                     gap: 8px; margin: 5px 0; }
      #panel label.ck { justify-content: flex-start; gap: 6px; }
      #panel input[type=range] { flex: 1; min-width: 0; accent-color: #6ab0ff; }
      #panel select, #panel input[type=date] { background: rgba(0,0,0,0.35);
                     color: #e8eef6; border: 1px solid rgba(255,255,255,0.15);
                     border-radius: 5px; padding: 2px 4px; font: inherit; }
      #panel button { width: 100%; margin-top: 4px; padding: 5px; cursor: pointer;
                      background: rgba(106,176,255,0.18); color: #cfe3ff; font: inherit;
                      border: 1px solid rgba(106,176,255,0.4); border-radius: 6px; }
      #panel button:hover { background: rgba(106,176,255,0.3); }
      #panel .placelist { max-height: 168px; overflow-y: auto; margin-top: 4px;
                          border: 1px solid rgba(255,255,255,0.1); border-radius: 6px; }
      #panel .place-row { display: flex; flex-direction: column; gap: 1px;
                          padding: 4px 8px; cursor: pointer;
                          border-bottom: 1px solid rgba(255,255,255,0.05); }
      #panel .place-row:last-child { border-bottom: none; }
      #panel .place-row:hover { background: rgba(106,176,255,0.14); }
      #panel .place-row.current { background: rgba(106,176,255,0.22); cursor: default; }
      #panel .place-row.current .pl-name::after { content: " ●"; color: #6ab0ff; font-size: 9px; }
      #panel .pl-name { font-size: 12px; }
      #panel .pl-stat { font-size: 10px; opacity: 0.6; }
    `;
    document.head.appendChild(style);
  }
}

import * as THREE from "three";
import type { ViewerContext, ViewerModule } from "@world-viewer/modules/module";
import { SchematicMap } from "@world-viewer/modules/minimapModule";

export interface ControlPanelModuleOptions {
  worldName: string;
  lat: number;
  places: PlaceMeta[];
  currentSlug: string;
  onSelectPlace?: (slug: string) => void;
}

/**
 * Module wrapper for the control panel. Mutates `ctx.state` directly for most
 * toggles; GPU-resource changes (DPR, shadow-map size) are queued via
 * `ctx.queueGpuOp`. The schematic map is rendered into the panel's own
 * minimap container.
 */
export function createControlPanelModule(options: ControlPanelModuleOptions): ViewerModule {
  let panel: ControlPanel | null = null;
  let minimap: SchematicMap | null = null;
  let lastSeasonName = "";

  return {
    name: "control-panel",
    init(ctx: ViewerContext): void {
      const canvas = ctx.renderer.domElement;
      panel = new ControlPanel({
        worldName: options.worldName,
        lat: options.lat,
        places: options.places,
        currentSlug: options.currentSlug,
        onSelectPlace: options.onSelectPlace ?? (() => {}),
        windDirDeg: THREE.MathUtils.radToDeg(ctx.state.windDirection),
        powerLines: ctx.state.powerLinesVisible,
        borders: ctx.state.bordersVisible,
        traffic: ctx.state.trafficEnabled,
        quality: {
          dpr: ctx.quality.dpr,
          ao: ctx.quality.ao,
          bloom: ctx.quality.bloom,
          mist: ctx.quality.mist,
          cloudShadows: ctx.state.cloudShadows,
          shadow: ctx.quality.shadow,
          fogScale: ctx.state.fogScale,
          adaptive: ctx.state.adaptive,
        },
        setHours: (h) => { ctx.state.hours = h; },
        setDayOfYear: (d) => { ctx.state.dayOfYear = d; },
        setSpeed: (s) => { ctx.state.timeSpeed = THREE.MathUtils.clamp(s, 1, 3600); },
        setPaused: (p) => { ctx.state.paused = p; },
        setLook: (m) => { ctx.state.look = m; },
        setWeather: (k) => { ctx.state.weather = k; },
        setLabels: (b) => { ctx.state.labelsVisible = b; },
        setPowerLines: (b) => { ctx.state.powerLinesVisible = b; },
        setBorders: (b) => { ctx.state.bordersVisible = b; },
        setTraffic: (b) => { ctx.state.trafficEnabled = b; },
        setWindDirDeg: (deg) => { ctx.state.windDirection = THREE.MathUtils.degToRad(deg); },
        setWindBase: (v) => { ctx.state.windBase = v; },
        setFogScale: (v) => { ctx.state.fogScale = v; },
        setDpr: (v) => {
          ctx.quality.dpr = v;
          ctx.queueGpuOp(() => {
            ctx.renderer.setPixelRatio(v);
            ctx.renderer.setSize(window.innerWidth, window.innerHeight);
          });
        },
        setAO: (b) => { ctx.quality.ao = b; },
        setBloom: (v) => { ctx.quality.bloom = v; },
        setMist: (b) => { ctx.quality.mist = b; },
        setCloudShadows: (b) => { ctx.state.cloudShadows = b; },
        setShadow: (size) => {
          ctx.quality.shadow = size;
          ctx.queueGpuOp(() => ctx.dayNight.setShadowMapSize(size));
        },
        setAdaptive: (b) => { ctx.state.adaptive = b; },
        onRenderStill: () => { void ctx.captureStill(); },
        onOpenChange: (open) => {
          ctx.player?.setInputEnabled(!open);
          if (open) document.exitPointerLock();
          else canvas.requestPointerLock?.();
        },
      });

      // Whole-tile schematic map folded into the panel.
      const teleHalf = ctx.world.sizeMeters / 2;
      minimap = new SchematicMap(ctx.world, panel.minimapContainer(), (x, z) => {
        const cx = THREE.MathUtils.clamp(x, -teleHalf, teleHalf);
        const cz = THREE.MathUtils.clamp(z, -teleHalf, teleHalf);
        ctx.player?.teleport(new THREE.Vector3(cx, ctx.heightAt(cx, cz) + 1.5, cz));
      });
    },
    update(ctx: ViewerContext, _dt: number, now: number): void {
      if (!panel) return;
      panel.update({
        hours: ctx.state.hours,
        fps: ctx.hud.lastFps,
        dayOfYear: ctx.state.dayOfYear,
        timeSpeed: ctx.state.timeSpeed,
        paused: ctx.state.paused,
        look: ctx.state.look,
        weather: ctx.state.weather,
        seasonName: lastSeasonName,
        windBase: ctx.state.windBase,
        labels: ctx.state.labelsVisible,
      });
      if (panel.isOpen() && ctx.player) {
        minimap?.update(ctx.player.position, ctx.player.yaw, now);
      }
    },
    dispose(): void {
      panel = null;
      minimap = null;
    },
  };
}
