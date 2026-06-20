/**
 * Bare-host example (type-checked, not built into the demo app).
 *
 * Survival-defence shape: area + atmosphere only, no FPS player, no traffic,
 * no transit, no control panel. The host provides its own camera, controls,
 * towers, and UI.
 */
import { createWorldViewer } from "@world-viewer/WorldViewer";
import { loadWorld } from "@world-viewer-app/places";

async function initBare(): Promise<void> {
  const canvas = document.createElement("canvas");
  document.body.appendChild(canvas);

  const viewer = await createWorldViewer({
    canvas,
    source: { load: () => loadWorld("52.809_16.176") },
    modules: [], // no optional modules
    initial: { hours: 12, season: "summer" },
    quality: { dpr: 1, ao: false, bloom: 0.3, mist: false, shadow: 2048 },
  });

  // Host can attach custom camera/controls, read colliders for tower placement,
  // drive time/weather directly, or wire its own renderer loop.
  void viewer;
}

void initBare();
