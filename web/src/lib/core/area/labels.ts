/**
 * Floating place & street labels — canvas-sprite billboards drawn from the OSM
 * name tags already in world.json: the place name (big, centre of the tile),
 * named buildings (above their roof) and named roads (one per name, at the
 * mid-point of its longest run). Sprites always face the camera and fade with
 * distance so they label the world without cluttering it. Toggled with L and a
 * panel checkbox; hidden by default.
 *
 * Each label is its own small CanvasTexture + Sprite. A village has only a
 * handful of named features, so the draw-call count stays low; named roads are
 * de-duplicated by name to avoid one sign per OSM way segment.
 */

import * as THREE from "three";
import { polygonCentroid } from "@world-viewer/geometry";
import type { WorldData } from "@world-viewer/types";

// Distance band (m) over which a label fades from full to invisible.
const FADE_NEAR = 90;
const FADE_FAR = 240;

/** Fallback building heights (m) by kind when OSM gives neither height nor levels. */
const KIND_HEIGHT: Record<string, number> = {
  church: 12, block: 12, commercial: 8, industrial: 8, barn: 6, garage: 3, house: 6,
};

type LabelStyle = "place" | "building" | "road" | "station";

interface Label {
  sprite: THREE.Sprite;
  mat: THREE.SpriteMaterial;
}

/** Render text to a transparent rounded-pill canvas and wrap it in a Sprite. */
function makeLabel(text: string, style: LabelStyle, worldHeight: number): Label {
  const dpr = 2; // supersample for crisp text
  const fontPx = 34;
  const padX = 18;
  const padY = 9;
  const measure = document.createElement("canvas").getContext("2d")!;
  measure.font = `600 ${fontPx}px ui-sans-serif, system-ui, sans-serif`;
  const textW = Math.ceil(measure.measureText(text).width);

  const canvas = document.createElement("canvas");
  canvas.width = (textW + padX * 2) * dpr;
  canvas.height = (fontPx + padY * 2) * dpr;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(dpr, dpr);
  const w = canvas.width / dpr;
  const h = canvas.height / dpr;

  // Background pill — colour keyed to the label kind.
  const bg = style === "road" ? "rgba(26,48,84,0.78)"
    : style === "station" ? "rgba(28,54,40,0.82)"  // railway green
    : "rgba(12,16,22,0.72)";
  const accent = style === "place" ? "#ffd98a" : style === "station" ? "#bfe9c6" : "#ffffff";
  const r = h / 2;
  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.moveTo(r, 0);
  ctx.arcTo(w, 0, w, h, r);
  ctx.arcTo(w, h, 0, h, r);
  ctx.arcTo(0, h, 0, 0, r);
  ctx.arcTo(0, 0, w, 0, r);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = "rgba(255,255,255,0.18)";
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.font = `600 ${fontPx}px ui-sans-serif, system-ui, sans-serif`;
  ctx.fillStyle = accent;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.shadowColor = "rgba(0,0,0,0.85)";
  ctx.shadowBlur = 4;
  ctx.fillText(text, w / 2, h / 2 + 1);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false });
  const sprite = new THREE.Sprite(mat);
  // World-anchored: scale with distance (sizeAttenuation default true).
  sprite.scale.set(worldHeight * (w / h), worldHeight, 1);
  return { sprite, mat };
}

export interface LabelsResult {
  group: THREE.Group;
  /** Fade billboards by distance from the camera. */
  update(camPos: THREE.Vector3): void;
  setVisible(v: boolean): void;
  isVisible(): boolean;
}

export function buildLabels(world: WorldData, heightAt: (x: number, z: number) => number): LabelsResult {
  const group = new THREE.Group();
  group.name = "labels";
  group.visible = false;
  const labels: Label[] = [];

  const add = (l: Label, x: number, y: number, z: number): void => {
    l.sprite.position.set(x, y, z);
    group.add(l.sprite);
    labels.push(l);
  };

  // Place name — large, near the tile centre, well above the rooftops.
  if (world.name && world.name !== "Unnamed") {
    add(makeLabel(world.name, "place", 9), 0, heightAt(0, 0) + 28, 0);
  }

  // Named buildings — above the roof.
  for (const b of world.buildings) {
    if (!b.name) continue;
    const [cx, cz] = polygonCentroid(b.footprint);
    const est = b.height ?? (b.levels ? b.levels * 2.8 : KIND_HEIGHT[b.kind] ?? 6);
    add(makeLabel(b.name, "building", 3.2), cx, heightAt(cx, cz) + est + 2.5, cz);
  }

  // Named roads — one label per name, at the mid-point of its longest run.
  const best = new Map<string, { len: number; mid: [number, number] }>();
  for (const road of world.roads) {
    if (!road.name || road.path.length < 2) continue;
    let len = 0;
    for (let i = 1; i < road.path.length; i++) {
      len += Math.hypot(road.path[i][0] - road.path[i - 1][0], road.path[i][1] - road.path[i - 1][1]);
    }
    const prev = best.get(road.name);
    if (prev && prev.len >= len) continue;
    // Vertex nearest the half-length point — a stable, on-road anchor.
    let acc = 0;
    let mid = road.path[Math.floor(road.path.length / 2)];
    for (let i = 1; i < road.path.length; i++) {
      acc += Math.hypot(road.path[i][0] - road.path[i - 1][0], road.path[i][1] - road.path[i - 1][1]);
      if (acc >= len / 2) { mid = road.path[i]; break; }
    }
    best.set(road.name, { len, mid });
  }
  for (const [name, { mid }] of best) {
    add(makeLabel(name, "road", 2.6), mid[0], heightAt(mid[0], mid[1]) + 3, mid[1]);
  }

  // Railway stations / halts — a green sign floating above the platform.
  for (const st of world.stations ?? []) {
    if (!st.name) continue;
    add(makeLabel(`🚉 ${st.name}`, "station", st.halt ? 2.8 : 3.6),
        st.x, heightAt(st.x, st.z) + (st.halt ? 4.5 : 6), st.z);
  }

  return {
    group,
    update(camPos: THREE.Vector3) {
      if (!group.visible) return;
      for (const { sprite, mat } of labels) {
        const d = sprite.position.distanceTo(camPos);
        // 1 inside FADE_NEAR, 0 beyond FADE_FAR, linear in between.
        const o = THREE.MathUtils.clamp((FADE_FAR - d) / (FADE_FAR - FADE_NEAR), 0, 1);
        mat.opacity = o;
        sprite.visible = o > 0.01;
      }
    },
    setVisible(v: boolean) {
      group.visible = v;
    },
    isVisible() {
      return group.visible;
    },
  };
}
