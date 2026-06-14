/**
 * Minimap: north-up circular map in the corner, drawn from locally cached
 * UMP-pcPL slippy tiles (copied next to world.json by the extractor).
 *
 * Player position in local meters is converted back to lat/lon (inverse of
 * the extractor's equirectangular projection), then to global slippy pixel
 * coordinates; tiles are blitted around it. Screen mapping is free of any
 * rotation gymnastics: slippy x grows east (screen right), slippy y grows
 * south (screen down), and the world's +X/+Z are exactly east/south too —
 * so the view cone direction is simply the camera's forward (x, z).
 *
 * M key cycles zoom (close → mid → far → hidden).
 *
 * Clicking the map teleports: the clicked pixel is mapped back through the
 * slippy projection to local meters and handed to `onTeleport`.
 */

import type * as THREE from "three";

const SIZE = 264; // canvas CSS pixels — sized to the panel column
const TILE = 256;
const ZOOMS = [16, 15, 14];

export class Minimap {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly tiles = new Map<string, HTMLImageElement | "missing" | "loading">();
  private zoomIdx = 0;
  private lastDraw = 0;
  // Center of the last draw in global slippy pixels (+ its zoom) — the basis
  // for inverting a click back to a world position.
  private lastCenterPx = 0;
  private lastCenterPy = 0;

  /**
   * @param container the panel slot the map renders into.
   * @param tileBase URL prefix where this cell's slippy tiles live (e.g.
   *   "./data/<cell>/render3d/tiles"). The geo-extractor's basemap engine is
   *   deferred, so this dir is usually absent — tile fetches 404, each tile is
   *   marked "missing", and the map degrades to a flat land-color fill (no
   *   hard-fail).
   * @param onTeleport called with local meters (x, z) when the map is clicked.
   */
  constructor(
    private readonly centerLat: number,
    private readonly centerLon: number,
    container: HTMLElement,
    private readonly tileBase: string,
    onTeleport?: (x: number, z: number) => void,
  ) {
    this.canvas = document.createElement("canvas");
    // Render at 2x for retina crispness; CSS size stays SIZE.
    this.canvas.width = SIZE * 2;
    this.canvas.height = SIZE * 2;
    this.canvas.style.cssText = `
      display: block; width: ${SIZE}px; height: ${SIZE}px; margin: 0 auto;
      border-radius: 50%; border: 2px solid rgba(255,255,255,0.4);
      box-shadow: 0 2px 12px rgba(0,0,0,0.45);
    `;
    container.appendChild(this.canvas);
    const ctx = this.canvas.getContext("2d")!;
    ctx.scale(2, 2);
    this.ctx = ctx;

    // M cycles zoom (close -> mid -> far -> close). The map is shown whenever
    // the control panel is open, so there's no separate hide state.
    window.addEventListener("keydown", (e) => {
      if (e.code === "KeyM") this.zoomIdx = (this.zoomIdx + 1) % ZOOMS.length;
    });

    if (onTeleport) {
      this.canvas.style.cursor = "crosshair";
      this.canvas.title = "click to teleport";
      this.canvas.addEventListener("click", (e) => {
        const rect = this.canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        // Ignore clicks outside the circular clip.
        const dx = sx - SIZE / 2;
        const dy = sy - SIZE / 2;
        if (dx * dx + dy * dy > (SIZE / 2) * (SIZE / 2)) return;
        const [x, z] = this.screenToLocal(sx, sy);
        onTeleport(x, z);
      });
    }
  }

  /** Inverse of the draw projection: a screen pixel → local meters (x, z). */
  private screenToLocal(sx: number, sy: number): [number, number] {
    const zoom = ZOOMS[this.zoomIdx];
    const n = 2 ** zoom;
    // Screen pixel → global slippy pixel (the map is centred on the player).
    const gpx = this.lastCenterPx - SIZE / 2 + sx;
    const gpy = this.lastCenterPy - SIZE / 2 + sy;
    // Global slippy pixel → lon/lat (inverse web-mercator).
    const lon = (gpx / (n * TILE)) * 360 - 180;
    const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * gpy) / (n * TILE))));
    const lat = (latRad * 180) / Math.PI;
    // lon/lat → local meters (inverse of toGlobalPixels' first step).
    const cLatRad = (this.centerLat * Math.PI) / 180;
    const x = (lon - this.centerLon) * 111320.0 * Math.cos(cLatRad);
    const z = (this.centerLat - lat) * 111320.0;
    return [x, z];
  }

  /** Local meters -> global slippy pixel coordinates at the given zoom. */
  private toGlobalPixels(x: number, z: number, zoom: number): [number, number] {
    const latRad = (this.centerLat * Math.PI) / 180;
    const lat = this.centerLat - z / 111320.0;
    const lon = this.centerLon + x / (111320.0 * Math.cos(latRad));
    const n = 2 ** zoom;
    const px = ((lon + 180) / 360) * n * TILE;
    const py = ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * n * TILE;
    return [px, py];
  }

  private tileImage(zoom: number, tx: number, ty: number): HTMLImageElement | null {
    const key = `${zoom}/${tx}/${ty}`;
    const cached = this.tiles.get(key);
    if (cached === "missing" || cached === "loading") return null;
    if (cached) return cached;
    this.tiles.set(key, "loading");
    const img = new Image();
    img.onload = () => this.tiles.set(key, img);
    img.onerror = () => this.tiles.set(key, "missing");
    img.src = `${this.tileBase}/${key}.png`;
    return null;
  }

  /** Throttled to ~10 fps — a minimap doesn't need more. Call only while the
   *  panel is open (the map isn't visible otherwise). */
  update(playerPos: THREE.Vector3, yaw: number, now: number): void {
    if (now - this.lastDraw < 100) return;
    this.lastDraw = now;

    const ctx = this.ctx;
    const zoom = ZOOMS[this.zoomIdx];
    const [px, py] = this.toGlobalPixels(playerPos.x, playerPos.z, zoom);
    this.lastCenterPx = px;
    this.lastCenterPy = py;

    ctx.save();
    ctx.beginPath();
    ctx.arc(SIZE / 2, SIZE / 2, SIZE / 2, 0, Math.PI * 2);
    ctx.clip();

    ctx.fillStyle = "#dce4da"; // UMP land color — fills missing tiles
    ctx.fillRect(0, 0, SIZE, SIZE);

    // Blit all tiles overlapping the viewport.
    const left = px - SIZE / 2;
    const top = py - SIZE / 2;
    const tx0 = Math.floor(left / TILE);
    const ty0 = Math.floor(top / TILE);
    const tx1 = Math.floor((left + SIZE) / TILE);
    const ty1 = Math.floor((top + SIZE) / TILE);
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const img = this.tileImage(zoom, tx, ty);
        if (img) ctx.drawImage(img, tx * TILE - left, ty * TILE - top);
      }
    }

    // View cone: camera forward is (-sin yaw, -cos yaw) in world (x, z),
    // which maps 1:1 to screen (right, down) — no extra transform needed.
    const fx = -Math.sin(yaw);
    const fz = -Math.cos(yaw);
    const cx = SIZE / 2;
    const cy = SIZE / 2;
    const coneLen = 26;
    const half = Math.PI / 7; // ~25 deg half-angle
    const ang = Math.atan2(fz, fx);
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, coneLen, ang - half, ang + half);
    ctx.closePath();
    const grad = ctx.createRadialGradient(cx, cy, 2, cx, cy, coneLen);
    grad.addColorStop(0, "rgba(255, 196, 64, 0.85)");
    grad.addColorStop(1, "rgba(255, 196, 64, 0)");
    ctx.fillStyle = grad;
    ctx.fill();

    // Player dot.
    ctx.beginPath();
    ctx.arc(cx, cy, 4, 0, Math.PI * 2);
    ctx.fillStyle = "#1a73e8";
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "#fff";
    ctx.stroke();

    // North indicator.
    ctx.font = "bold 11px ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.fillStyle = "rgba(255,255,255,0.9)";
    ctx.strokeStyle = "rgba(0,0,0,0.6)";
    ctx.lineWidth = 3;
    ctx.strokeText("N", SIZE / 2, 14);
    ctx.fillText("N", SIZE / 2, 14);

    ctx.restore();
  }
}
