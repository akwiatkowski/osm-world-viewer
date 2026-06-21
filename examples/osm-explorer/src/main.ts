/**
 * OSM Explorer 2 host application.
 *
 * Thin wrapper around the world-viewer library: resolves the place from the
 * URL, loads the scene, wires the desired modules, and binds keyboard shortcuts.
 */

import { createWorldViewer, type WorldViewer } from "@world-viewer/WorldViewer";
import { createFpsPlayerModule } from "@world-viewer/modules/fpsPlayerModule";
import { createProceduralTrafficModule } from "@world-viewer/modules/proceduralTrafficModule";
import { createTransitModule } from "@world-viewer/modules/transitModule";
import { createControlPanelModule } from "@world-viewer/modules/controlPanelModule";
import { loadManifest, loadWorld, resolvePlace } from "@world-viewer-app/places";
import { SEASONS } from "@world-viewer/core/atmosphere/season";
import { showError } from "@world-viewer/core/hud";

async function main(): Promise<void> {
  const manifest = await loadManifest();
  const requestedPlace = new URLSearchParams(location.search).get("place");
  const place = resolvePlace(manifest, requestedPlace);
  if (!place) {
    throw new Error("No cells extracted yet — run the Miasteczko extractor (engines=[:render3d]).");
  }

  const params = new URLSearchParams(location.search);
  const initialHours = params.has("hours") ? parseFloat(params.get("hours")!) : undefined;
  const initialDate = params.has("date") ? parseFloat(params.get("date")!) : undefined;
  const initialLook = params.get("look") as "physical" | "cinematic" | "saturated" | null;
  const initialWeather = params.get("weather") as "clear" | "rain" | "snow" | null;
  const initialSeason = params.get("season") ?? undefined;

  const canvas = document.createElement("canvas");
  document.body.appendChild(canvas);

  const viewer = await createWorldViewer({
    canvas,
    source: { load: () => loadWorld(place.cell) },
    initial: {
      hours: initialHours,
      dayOfYear: initialDate,
      season: initialSeason,
      look: initialLook ?? undefined,
      weather: initialWeather ?? undefined,
    },
    modules: [
      createFpsPlayerModule(),
      createProceduralTrafficModule(),
      createTransitModule({ cell: place.cell }),
      createControlPanelModule({
        worldName: place.name,
        lat: place.lat,
        places: manifest,
        currentSlug: place.slug,
        onSelectPlace: (next) => {
          if (next === place.slug) return;
          const url = new URL(location.href);
          url.searchParams.set("place", next);
          location.assign(url.toString());
        },
      }),
    ],
  });

  bindKeys(viewer);
}

function bindKeys(viewer: WorldViewer): void {
  const LOOK_MODES: Array<"physical" | "cinematic" | "saturated"> = ["physical", "cinematic", "saturated"];
  let lookIdx = Math.max(0, LOOK_MODES.indexOf(viewer.state.look));
  let seasonIdx = Math.max(0, SEASONS.findIndex((s) => s.name === viewer.state.seasonName));

  window.addEventListener("keydown", (e) => {
    switch (e.code) {
      case "KeyC":
        viewer.state.weather = viewer.state.weather === "clear" ? "rain" : viewer.state.weather === "rain" ? "snow" : "clear";
        break;
      case "KeyN":
        seasonIdx = (seasonIdx + 1) % SEASONS.length;
        viewer.state.dayOfYear = SEASONS[seasonIdx].dayOfYear;
        break;
      case "KeyP":
        viewer.state.paused = !viewer.state.paused;
        break;
      case "BracketLeft":
        viewer.state.timeSpeed = Math.max(1, viewer.state.timeSpeed / 2);
        break;
      case "BracketRight":
        viewer.state.timeSpeed = Math.min(1920, viewer.state.timeSpeed * 2);
        break;
      case "KeyG":
        lookIdx = (lookIdx + 1) % LOOK_MODES.length;
        viewer.state.look = LOOK_MODES[lookIdx];
        break;
      case "KeyL":
        viewer.state.labelsVisible = !viewer.state.labelsVisible;
        break;
      case "KeyV":
        viewer.state.trafficEnabled = !viewer.state.trafficEnabled;
        break;
      case "Digit1":
        viewer.state.hours = 7;
        break;
      case "Digit2":
        viewer.state.hours = 12;
        break;
      case "Digit3":
        viewer.state.hours = 18.5;
        break;
      case "Digit4":
        viewer.state.hours = 0;
        break;
      default:
        return;
    }
  });
}

main().catch((err) => {
  console.error(err);
  showError(`Failed to start:\n\n${err.message ?? err}`);
});
