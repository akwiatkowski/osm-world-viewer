/**
 * Minimal HTML overlay: place name, clock, weather, FPS, key help, crosshair.
 * Plain DOM — no framework needed for a HUD this small.
 */

export class Hud {
  private readonly clock: HTMLElement;
  private readonly status: HTMLElement;
  private readonly fps: HTMLElement;
  private frames = 0;
  private lastFpsUpdate = 0;
  /** Most recent measured FPS — read by the control panel readout. */
  lastFps = 0;

  constructor(worldName: string) {
    const root = document.createElement("div");
    root.id = "hud";
    root.innerHTML = `
      <div class="panel top-left">
        <div class="title">${worldName}</div>
        <div class="clock">12:00</div>
        <div class="status">clear · time ×60</div>
        <div class="fps"></div>
      </div>
      <div class="panel bottom-left help">
        <b>WASD</b> move · <b>Shift</b> run · <b>Space</b> jump · <b>mouse</b> look (click to lock)<br>
        <b>F</b> fly (Space/Ctrl up·down) · <b>C</b> weather · <b>N</b> season · <b>P</b> pause time · <b>[ ]</b> time speed · <b>1–4</b> morning/noon/dusk/night · <b>G</b> look · <b>M</b> minimap zoom · <b>Tab</b> panel
      </div>
      <div class="crosshair"></div>
    `;
    document.body.appendChild(root);

    const style = document.createElement("style");
    style.textContent = `
      #hud { position: fixed; inset: 0; pointer-events: none; color: #fff;
             font-family: ui-monospace, Menlo, monospace; z-index: 10;
             text-shadow: 0 1px 3px rgba(0,0,0,0.8); }
      #hud .panel { position: absolute; background: rgba(10, 14, 20, 0.45);
                    padding: 10px 14px; border-radius: 8px; backdrop-filter: blur(4px); }
      #hud .top-left { top: 14px; left: 14px; }
      #hud .bottom-left { bottom: 14px; left: 14px; font-size: 12px; line-height: 1.7; }
      #hud .title { font-size: 16px; font-weight: 700; margin-bottom: 2px; }
      #hud .clock { font-size: 22px; }
      #hud .status, #hud .fps { font-size: 12px; opacity: 0.85; }
      #hud .crosshair { position: absolute; top: 50%; left: 50%; width: 4px; height: 4px;
                        margin: -2px 0 0 -2px; border-radius: 50%;
                        background: rgba(255,255,255,0.75); }
    `;
    document.head.appendChild(style);

    this.clock = root.querySelector(".clock")!;
    this.status = root.querySelector(".status")!;
    this.fps = root.querySelector(".fps")!;
  }

  setTime(hours: number): void {
    const h = Math.floor(hours) % 24;
    const m = Math.floor((hours % 1) * 60);
    this.clock.textContent = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }

  setStatus(weather: string, timeSpeed: number, paused: boolean, season: string, flying: boolean): void {
    const mode = flying ? "✈ fly · " : "";
    this.status.textContent = `${mode}${weather} · ${season} · time ${paused ? "paused" : `×${timeSpeed}`}`;
  }

  /** Call once per rendered frame; updates the FPS readout every second. */
  tickFps(now: number): void {
    this.frames++;
    if (now - this.lastFpsUpdate > 1000) {
      this.lastFps = (this.frames * 1000) / (now - this.lastFpsUpdate);
      this.fps.textContent = `${Math.round(this.lastFps)} fps`;
      this.frames = 0;
      this.lastFpsUpdate = now;
    }
  }
}

export function showError(message: string): void {
  const div = document.createElement("div");
  div.style.cssText = "position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:#101418;color:#e88;font-family:monospace;padding:40px;text-align:center;white-space:pre-wrap;";
  div.textContent = message;
  document.body.appendChild(div);
}
