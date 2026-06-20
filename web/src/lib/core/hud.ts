/**
 * Minimal heads-up layer: just a crosshair for a clean screen during play —
 * all readouts (clock, FPS, weather, sun times) and the minimap live in the
 * Tab control panel now. We still measure FPS here so the panel can show it.
 */

export class Hud {
  private frames = 0;
  private lastFpsUpdate = 0;
  /** Most recent measured FPS — read by the control panel readout. */
  lastFps = 0;

  constructor() {
    const root = document.createElement("div");
    root.id = "hud";
    // A crosshair, plus a one-time hint that fades out so the panel (and
    // mouse-look) are discoverable without cluttering the clean play screen.
    root.innerHTML = `<div class="crosshair"></div>
      <div class="hint">click to look &nbsp;·&nbsp; <b>Tab</b> for controls</div>`;
    document.body.appendChild(root);

    const style = document.createElement("style");
    style.textContent = `
      #hud { position: fixed; inset: 0; pointer-events: none; z-index: 10;
             font-family: ui-monospace, Menlo, monospace; }
      #hud .crosshair { position: absolute; top: 50%; left: 50%; width: 4px; height: 4px;
                        margin: -2px 0 0 -2px; border-radius: 50%;
                        background: rgba(255,255,255,0.75);
                        box-shadow: 0 0 2px rgba(0,0,0,0.6); }
      #hud .hint { position: absolute; bottom: 28px; left: 50%; transform: translateX(-50%);
                   color: #fff; font-size: 13px; padding: 8px 16px; border-radius: 8px;
                   background: rgba(10,14,20,0.5); text-shadow: 0 1px 3px rgba(0,0,0,0.8);
                   animation: hudHintFade 1s ease 6s forwards; }
      @keyframes hudHintFade { to { opacity: 0; visibility: hidden; } }
    `;
    document.head.appendChild(style);
  }

  /** Call once per rendered frame; refreshes the FPS measurement every second. */
  tickFps(now: number): void {
    this.frames++;
    if (now - this.lastFpsUpdate > 1000) {
      this.lastFps = (this.frames * 1000) / (now - this.lastFpsUpdate);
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
