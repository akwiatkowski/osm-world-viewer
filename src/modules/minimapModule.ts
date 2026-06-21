/**
 * Schematic whole-tile map for the control panel.
 *
 * Renders the ENTIRE tile (the whole visible area) as a top-down 2D map drawn
 * directly from the scene's own WorldData — water, landuse, roads, rails and
 * building footprints — so it always matches the 3D world and needs no external
 * basemap tiles (the geo-extractor's tile engine is deferred). When real raster
 * tiles land later this can be swapped back for a slippy map; the public API
 * (update / click-to-teleport) is the same the old Minimap exposed.
 *
 * Frame is free of rotation gymnastics: world +X = east = screen right,
 * +Z = south = screen down, so the player's view cone is just camera-forward.
 *
 * The static layers are rasterised ONCE to an offscreen canvas; each frame only
 * blits that base and draws the player marker + view cone on top.
 */

import type * as THREE from "three";
import type { Vec2, WorldData } from "@world-viewer/types";

/** Colors — flat, map-like, readable at a glance. */
const C = {
  land: "#e7ebe1",
  farmland: "#e9dfc0",
  grass: "#cfe0ac",
  forest: "#a3c48c",
  water: "#a9cfe6",
  building: "#b3a597",
  asphalt: "#c9ccce",
  gravel: "#cdbfa6",
  dirt: "#bb9d76",
  rail: "#6b6b6b",
  player: "#2f7bff",
};

export class SchematicMap {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly base: HTMLCanvasElement; // pre-rendered static layers
  private readonly size: number; // CSS px (square)
  private readonly half: number; // tile half-extent in meters
  private hidden = false;
  private lastDraw = 0;

  constructor(
    private readonly world: WorldData,
    container: HTMLElement,
    onTeleport?: (x: number, z: number) => void,
  ) {
    this.half = world.sizeMeters / 2;
    // Fill the panel column; fall back if the panel is laid out at zero width.
    this.size = Math.max(240, container.clientWidth || 392);

    this.canvas = document.createElement("canvas");
    this.canvas.width = this.size * 2; // 2x for retina crispness
    this.canvas.height = this.size * 2;
    this.canvas.style.cssText = `
      display: block; width: ${this.size}px; height: ${this.size}px; margin: 0 auto;
      border-radius: 8px; border: 2px solid rgba(255,255,255,0.4);
      box-shadow: 0 2px 12px rgba(0,0,0,0.45);
    `;
    container.appendChild(this.canvas);
    const ctx = this.canvas.getContext("2d")!;
    ctx.scale(2, 2);
    this.ctx = ctx;

    this.base = document.createElement("canvas");
    this.base.width = this.size * 2;
    this.base.height = this.size * 2;
    const bctx = this.base.getContext("2d")!;
    bctx.scale(2, 2);
    this.renderBase(bctx);

    // M toggles the map (the panel shows it whenever open otherwise).
    window.addEventListener("keydown", (e) => {
      if (e.code === "KeyM") {
        this.hidden = !this.hidden;
        this.canvas.style.visibility = this.hidden ? "hidden" : "visible";
      }
    });

    if (onTeleport) {
      this.canvas.style.cursor = "crosshair";
      this.canvas.title = "click to teleport";
      this.canvas.addEventListener("click", (e) => {
        const rect = this.canvas.getBoundingClientRect();
        // Map via the actual rendered rect (robust to the border/DPR), as a
        // 0..1 fraction across the tile, then to local meters.
        const fx = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
        const fz = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
        onTeleport(fx * this.world.sizeMeters - this.half, fz * this.world.sizeMeters - this.half);
      });
    }
  }

  /** World meters (x, z) → CSS pixel on the map. */
  private toPx(x: number, z: number): [number, number] {
    const k = this.size / this.world.sizeMeters;
    return [(x + this.half) * k, (z + this.half) * k];
  }

  private fillPolys(ctx: CanvasRenderingContext2D, polys: Vec2[][] | undefined, color: string): void {
    if (!polys?.length) return;
    ctx.fillStyle = color;
    ctx.beginPath();
    for (const ring of polys) {
      if (ring.length < 3) continue;
      const [x0, y0] = this.toPx(ring[0][0], ring[0][1]);
      ctx.moveTo(x0, y0);
      for (let i = 1; i < ring.length; i++) {
        const [x, y] = this.toPx(ring[i][0], ring[i][1]);
        ctx.lineTo(x, y);
      }
      ctx.closePath();
    }
    ctx.fill();
  }

  private strokePath(ctx: CanvasRenderingContext2D, path: Vec2[], color: string, widthPx: number): void {
    if (path.length < 2) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = widthPx;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();
    const [x0, y0] = this.toPx(path[0][0], path[0][1]);
    ctx.moveTo(x0, y0);
    for (let i = 1; i < path.length; i++) {
      const [x, y] = this.toPx(path[i][0], path[i][1]);
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  /** Rasterise the static layers once. */
  private renderBase(ctx: CanvasRenderingContext2D): void {
    const w = this.world;
    ctx.fillStyle = C.land;
    ctx.fillRect(0, 0, this.size, this.size);

    // Landuse (painter's order: broad fills first, water on top).
    this.fillPolys(ctx, w.farmland, C.farmland);
    this.fillPolys(ctx, w.grass, C.grass);
    this.fillPolys(ctx, w.forests, C.forest);
    this.fillPolys(ctx, w.water, C.water);

    const k = this.size / w.sizeMeters;
    // Rails under roads.
    for (const r of w.rails ?? []) this.strokePath(ctx, r.path, C.rail, Math.max(1, 1.5 * k));
    // Roads, width scaled to the tile (min 1px so they stay visible zoomed out).
    for (const road of w.roads) {
      const color = road.surface === "gravel" ? C.gravel : road.surface === "dirt" ? C.dirt : C.asphalt;
      this.strokePath(ctx, road.path, color, Math.max(1, road.width * k));
    }
    // Building footprints.
    ctx.fillStyle = C.building;
    ctx.beginPath();
    for (const b of w.buildings) {
      const fp = b.footprint;
      if (fp.length < 3) continue;
      const [x0, y0] = this.toPx(fp[0][0], fp[0][1]);
      ctx.moveTo(x0, y0);
      for (let i = 1; i < fp.length; i++) {
        const [x, y] = this.toPx(fp[i][0], fp[i][1]);
        ctx.lineTo(x, y);
      }
      ctx.closePath();
    }
    ctx.fill();
  }

  /** Blit the base + draw the player marker and view cone. Throttled to ~20fps. */
  update(playerPos: THREE.Vector3, yaw: number, now: number): void {
    if (this.hidden || now - this.lastDraw < 50) return;
    this.lastDraw = now;

    const ctx = this.ctx;
    const s = this.size;
    ctx.clearRect(0, 0, s, s);
    ctx.drawImage(this.base, 0, 0, s, s);

    const [px, py] = this.toPx(playerPos.x, playerPos.z);
    // Camera forward in world (x, z) = (-sin yaw, -cos yaw); maps 1:1 to screen.
    const fx = -Math.sin(yaw);
    const fz = -Math.cos(yaw);
    const lx = -fz; // left perpendicular
    const lz = fx;
    const reach = 16;
    const wide = 9;

    ctx.fillStyle = "rgba(47,123,255,0.35)";
    ctx.beginPath();
    ctx.moveTo(px + fx * reach, py + fz * reach);
    ctx.lineTo(px + lx * wide, py + lz * wide);
    ctx.lineTo(px - lx * wide, py - lz * wide);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = C.player;
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(px, py, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
}
