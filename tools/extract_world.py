#!/usr/bin/env python3
"""
Extract a "world tile" from OSM + SRTM data for the Three.js explorer.

Unlike osm-explorer v1 (which built meshes in Python and exported .glb for
Godot), v2 extracts only *semantic* data — footprints, polylines, heights,
tags — and writes a compact world.json. All geometry, materials and effects
are built at runtime in TypeScript, where we have PBR materials, procedural
textures and GPU instancing.

Pipeline:
    config.json (lat/lon/size)
      -> osmium extract (clips bbox out of the 1.9 GB Poland PBF in seconds)
      -> pyosmium parse (buildings, roads, water, landuse, trees, lamps)
      -> rasterio DEM sample (SRTM 90m GeoTIFF, bilinear resample to 2 m grid)
      -> web/public/world.json

Coordinates in the output are local meters relative to the configured center:
+X = east, +Z = south (so -Z = north). This matches Three.js camera-forward
(-Z) convention and is identical to what v1 used for Godot.

Usage:
    python extract_world.py                 # uses ../config.json
    python extract_world.py --lat 52.48 --lon 17.21 --size 1000 --name Foo
"""

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import numpy as np
import osmium
import rasterio
from rasterio.transform import Affine
from rasterio.warp import reproject, Resampling
from rasterio.windows import from_bounds

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------

PROJECT_ROOT = Path(__file__).parent.parent
CONFIG_PATH = PROJECT_ROOT / "config.json"
CACHE_DIR = PROJECT_ROOT / "cache"
OUTPUT_PATH = PROJECT_ROOT / "web" / "public" / "world.json"

OSM_PBF = Path("/Users/olek/projects/llm/input/osm/poland-latest.osm.pbf")
DEM_TIF = Path("/Users/olek/projects/llm/input/elevation/srtm/poland-srtm3-90m.tif")
# Local UMP-pcPL slippy tile cache (ump.waw.pl) — minimap source, offline.
UMP_TILES = Path.home() / "projects/self/odkrywajacpolske/env/full/public/local/tiles/ump"
# Minimap zoom levels: z16 ~370 m/tile at 52N (close), z14 for overview.
MINIMAP_ZOOMS = (14, 15, 16)

CLIP_PBF = CACHE_DIR / "clip.osm.pbf"

# GUGiK cadastral parcels (działki) — the real source for Polish plot borders
# (OSM doesn't map them). We query the free ULDK point service at each building
# centroid and render parcels that contain a building as garden-plot fences.
# Responses are cached (append-only) under this dir; override with the env var.
# Fetching is opt-in (--parcels / config fetch_parcels) so default extracts stay
# offline. See findings/drone-telemetry.md sibling note on GUGiK.
GUGIK_CACHE_DIR = Path(os.environ.get("GUGIK_CACHE_DIR", Path.home() / "projects/llm/input/gugik"))
ULDK_URL = "https://uldk.gugik.gov.pl/"
ULDK_PAUSE_S = 0.12  # polite delay between live (uncached) requests
# Plot fence height (m) for rendered cadastral boundaries — low garden fence.
PARCEL_FENCE_HEIGHT = 0.9
# Don't fence parcels larger than this (m²) — big rural/field plots aren't
# garden boundaries. Override with config.json "max_plot_area_m2".
MAX_PLOT_AREA_M2 = 2000.0

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

# Terrain grid resolution. 2 m/px over a 500 m tile gives a 251x251 grid
# (~63k heights, ~350 KB of JSON) — plenty for SRTM 90m source data, which
# we bilinearly oversample anyway.
TERRAIN_RESOLUTION = 2.0

# Distant backdrop: a coarse, wide DEM ring around the detailed tile so the
# horizon reads as continuous receding land instead of a hard edge into void.
# 3 km half-extent (6 km span) at 80 m/cell keeps it to a ~75x75 grid the GPU
# shrugs off; the haze (aerial perspective) fades its far edge into the sky.
BACKDROP_HALF_M = 3000.0
BACKDROP_RESOLUTION = 80.0

# Storey height used when OSM gives building:levels but not height.
# Polish residential construction averages ~2.8 m floor-to-floor.
METERS_PER_LEVEL = 2.8

# Default road widths (meters) by highway class. Same table as v1,
# loosely based on Polish road design standards (Dz.U. 2022 poz. 1518).
ROAD_WIDTHS = {
    "motorway": 14.0, "trunk": 10.0, "primary": 9.0,
    "secondary": 8.0, "tertiary": 7.0, "residential": 5.0,
    "living_street": 4.0, "service": 3.5, "track": 2.5,
    "path": 1.5, "footway": 1.5, "cycleway": 2.0,
    "unclassified": 5.0, "pedestrian": 4.0,
}
DEFAULT_ROAD_WIDTH = 5.0

# Unpaved surfaces render with a gravel texture instead of asphalt.
UNPAVED_HIGHWAYS = {"track", "path", "bridleway"}
UNPAVED_SURFACES = {"gravel", "dirt", "ground", "unpaved", "sand", "grass", "compacted", "fine_gravel"}

# Landuse/natural values treated as forest (tree-filled at runtime).
FOREST_TAGS = {("landuse", "forest"), ("natural", "wood")}

# Landuse/natural values treated as open grass (denser grass tufts, meadow tint).
GRASS_TAGS = {
    ("landuse", "meadow"), ("landuse", "grass"), ("landuse", "village_green"),
    ("natural", "grassland"), ("natural", "scrub"), ("leisure", "park"),
}

# Farmland gets its own tint (plowed-field brown/yellow mix).
FARMLAND_TAGS = {("landuse", "farmland"), ("landuse", "orchard"), ("landuse", "vineyard")}

# barrier=* values we render as line barriers, and a default height (m) each.
# Polish property boundaries: masonry walls (mur) ~1.8 m, fences (płot) ~1.5 m,
# clipped hedges (żywopłot) ~1.2 m. OSM `height` tag overrides when present.
BARRIER_KINDS = {
    "wall": ("wall", 1.8),
    "city_wall": ("wall", 3.0),
    "fence": ("fence", 1.5),
    "hedge": ("hedge", 1.2),
}

# power=* line ways we render (overhead cables on poles). Lattice transmission
# pylons (power=line at high voltage) are coarse for a village tile, so both
# distribution classes use simple poles; `minor` picks pole height/material.
POWER_LINE_VALUES = {"line", "minor_line"}


# ---------------------------------------------------------------------------
# Config / CLI
# ---------------------------------------------------------------------------

def load_config(argv=None):
    """Merge config.json with CLI overrides. CLI wins."""
    parser = argparse.ArgumentParser(description="Extract OSM world tile")
    parser.add_argument("--lat", type=float, help="Center latitude")
    parser.add_argument("--lon", type=float, help="Center longitude")
    parser.add_argument("--size", type=float, help="Tile size in meters (square)")
    parser.add_argument("--name", type=str, help="Display name of the place")
    parser.add_argument("--output", type=str, help="Output JSON path")
    parser.add_argument("--parcels", action="store_true",
                        help="Fetch GUGiK cadastral plot borders (network; cached under GUGIK_CACHE_DIR)")
    args = parser.parse_args(argv)

    config = {}
    if CONFIG_PATH.exists():
        with open(CONFIG_PATH) as f:
            config = json.load(f)

    lat = args.lat if args.lat is not None else config.get("lat")
    lon = args.lon if args.lon is not None else config.get("lon")
    if lat is None or lon is None:
        print("ERROR: no coordinates. Provide --lat/--lon or create config.json")
        print("       (copy config.example.json and fill in a place you like)")
        sys.exit(1)

    return {
        "name": args.name or config.get("name", "Unnamed"),
        "lat": lat,
        "lon": lon,
        "size": args.size or config.get("size_meters", 1000.0),
        "output": Path(args.output) if args.output else OUTPUT_PATH,
        "fetch_parcels": args.parcels or config.get("fetch_parcels", False),
        "max_plot_area": config.get("max_plot_area_m2", MAX_PLOT_AREA_M2),
    }


# ---------------------------------------------------------------------------
# Coordinate conversion (equirectangular — fine for sub-km tiles)
# ---------------------------------------------------------------------------

def compute_bbox(center_lat, center_lon, half_size_m):
    """Bounding box (west, south, east, north) for a square tile."""
    lat_rad = math.radians(center_lat)
    # 1 deg latitude ~ 111.32 km everywhere; longitude shrinks with cos(lat).
    m_per_deg_lat = 111320.0
    m_per_deg_lon = 111320.0 * math.cos(lat_rad)
    dlat = half_size_m / m_per_deg_lat
    dlon = half_size_m / m_per_deg_lon
    return (center_lon - dlon, center_lat - dlat, center_lon + dlon, center_lat + dlat)


def latlon_to_local(lat, lon, center_lat, center_lon):
    """lat/lon -> local meters. +X = east, +Z = south (-Z = north)."""
    lat_rad = math.radians(center_lat)
    m_per_deg_lat = 111320.0
    m_per_deg_lon = 111320.0 * math.cos(lat_rad)
    x = (lon - center_lon) * m_per_deg_lon
    z = -(lat - center_lat) * m_per_deg_lat
    return x, z


# ---------------------------------------------------------------------------
# Tag parsing helpers
# ---------------------------------------------------------------------------

def parse_height_m(value):
    """
    Parse an OSM height-ish tag value to meters.
    Handles '12', '12.5', '12 m', '12m'. Returns None on garbage.
    """
    if not value:
        return None
    cleaned = value.strip().lower().removesuffix("m").strip()
    try:
        h = float(cleaned)
    except ValueError:
        return None
    # Sanity bounds: ignore obviously broken data (e.g. height=99999).
    return h if 0.5 <= h <= 200.0 else None


def building_height(tags):
    """
    Best-effort building height in meters from OSM tags.
    Priority: height > building:levels (x2.8m) > None (runtime heuristic).
    Returns (height_or_None, levels_or_None).
    """
    h = parse_height_m(tags.get("height") or tags.get("building:height"))
    levels = None
    raw_levels = tags.get("building:levels")
    if raw_levels:
        try:
            levels = max(1, min(50, int(float(raw_levels))))
        except (ValueError, OverflowError):
            levels = None
    if h is None and levels is not None:
        h = levels * METERS_PER_LEVEL
    return h, levels


def building_kind(tags):
    """
    Coarse building classification driving runtime materials/heuristics.
    Priority order follows v1 findings: amenity > building tag.
    """
    amenity = tags.get("amenity", "")
    btype = tags.get("building", "yes")
    if btype in ("church", "chapel", "cathedral") or amenity == "place_of_worship":
        return "church"
    if btype in ("industrial", "warehouse", "hangar") or tags.get("landuse") == "industrial":
        return "industrial"
    if btype in ("farm", "barn", "shed", "sty", "cowshed", "stable", "farm_auxiliary"):
        return "barn"
    if btype in ("garage", "garages", "carport"):
        return "garage"
    if btype in ("apartments", "dormitory") or amenity in ("school", "hospital", "townhall"):
        return "block"
    if btype in ("retail", "commercial", "office", "supermarket") or amenity in ("shop", "restaurant", "cafe"):
        return "commercial"
    return "house"


def road_surface(tags):
    """'asphalt' or 'gravel' — picks the runtime road texture."""
    highway = tags.get("highway", "")
    surface = tags.get("surface", "")
    if highway in UNPAVED_HIGHWAYS or surface in UNPAVED_SURFACES:
        return "gravel"
    return "asphalt"


def area_kind(tags):
    """Classify a closed way into forest / grass / farmland / water / None."""
    items = set(tags.items())
    if items & FOREST_TAGS:
        return "forest"
    if items & GRASS_TAGS:
        return "grass"
    if items & FARMLAND_TAGS:
        return "farmland"
    if tags.get("natural") == "water" or tags.get("landuse") in ("reservoir", "basin"):
        return "water"
    # Marsh/reedbed/swamp — where mappers actually marked reed beds. Drives
    # dense reed placement in the renderer (distinct from open water).
    if tags.get("natural") == "wetland":
        return "wetland"
    return None


def barrier_kind(tags):
    """Classify a barrier=* way into (kind, default_height) or None to skip."""
    return BARRIER_KINDS.get(tags.get("barrier", ""))


def slippy_tile(lat, lon, zoom):
    """(lat, lon) -> slippy-map tile indices (x, y) at the given zoom."""
    n = 2 ** zoom
    x = int((lon + 180.0) / 360.0 * n)
    y = int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
    return x, y


def copy_map_tiles(bbox, out_root):
    """
    Copy UMP map tiles covering the bbox (+1 tile margin) next to world.json
    so the in-game minimap works offline. Silently skips when the local UMP
    cache isn't present — the minimap then falls back to a plain background.
    """
    if not UMP_TILES.exists():
        print("Minimap tiles: UMP cache not found, skipping")
        return
    min_lon, min_lat, max_lon, max_lat = bbox
    copied = 0
    for z in MINIMAP_ZOOMS:
        x0, y0 = slippy_tile(max_lat, min_lon, z)  # NW corner
        x1, y1 = slippy_tile(min_lat, max_lon, z)  # SE corner
        for x in range(x0 - 1, x1 + 2):
            for y in range(y0 - 1, y1 + 2):
                src = UMP_TILES / str(z) / str(x) / f"{y}.png"
                if not src.exists():
                    continue
                dst = out_root / "tiles" / str(z) / str(x) / f"{y}.png"
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src, dst)
                copied += 1
    print(f"Minimap tiles: copied {copied} (zooms {MINIMAP_ZOOMS})")


# ---------------------------------------------------------------------------
# GUGiK cadastral parcels (ULDK)
# ---------------------------------------------------------------------------

def parse_uldk_polygon(resp):
    """
    Parse a ULDK GetParcelByXY response into (parcel_id, ring) where ring is a
    list of (lat, lon). Returns None on an error status or unparseable geometry.
    Expected body: "0\\nSRID=4326;POLYGON((lon lat,lon lat,...))|<id>".
    Pure (no I/O) so it is unit-tested.
    """
    if not resp:
        return None
    lines = resp.strip().splitlines()
    if len(lines) < 2 or lines[0].strip() != "0":
        return None  # status != 0 → "not found" / error
    parts = lines[1].split("|")
    geom = parts[0]
    parcel_id = parts[1].strip() if len(parts) > 1 and parts[1].strip() else geom
    start = geom.find("((")
    end = geom.find("))", start)
    if start < 0 or end < 0:
        return None
    ring = []
    for pair in geom[start + 2:end].split(","):
        xy = pair.split()
        if len(xy) < 2:
            continue
        # WKT is "lon lat"; we store (lat, lon) to match latlon_to_local.
        ring.append((float(xy[1]), float(xy[0])))
    return (parcel_id, ring) if len(ring) >= 3 else None


def uldk_parcel_at(lat, lon):
    """
    Fetch the cadastral parcel containing (lat, lon) from ULDK, with an
    append-only on-disk cache under GUGIK_CACHE_DIR. Returns the raw response
    text, or None on network/parse failure (caller then just skips that point).
    """
    GUGIK_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache = GUGIK_CACHE_DIR / f"{lat:.5f}_{lon:.5f}.txt"
    if cache.exists():
        return cache.read_text()
    url = f"{ULDK_URL}?request=GetParcelByXY&xy={lon},{lat},4326&result=geom_wkt,id&srid=4326"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "osm-explorer-2/1.0"})
        with urllib.request.urlopen(req, timeout=20) as r:
            text = r.read().decode("utf-8", "replace")
    except Exception as e:  # noqa: BLE001 — any network error → skip this parcel
        print(f"  ULDK fetch failed at {lat:.5f},{lon:.5f}: {e}")
        return None
    # Only cache successful lookups so transient errors aren't frozen in.
    if text.strip().startswith("0"):
        cache.write_text(text)
    time.sleep(ULDK_PAUSE_S)
    return text


def fetch_building_parcels(buildings):
    """
    For each building, look up the cadastral parcel under its centroid and
    return the unique parcels (deduped by id) as rings of (lat, lon). These
    become the real garden-plot boundaries. Misses (water/road centroids,
    unmapped parcels) are silently skipped.
    """
    seen = set()
    rings = []
    print(f"Fetching GUGiK parcels for {len(buildings)} buildings "
          f"(cache: {GUGIK_CACHE_DIR}) ...")
    for b in buildings:
        coords = b["coords"]
        lat = sum(c[0] for c in coords) / len(coords)
        lon = sum(c[1] for c in coords) / len(coords)
        parsed = parse_uldk_polygon(uldk_parcel_at(lat, lon))
        if not parsed:
            continue
        pid, ring = parsed
        if pid in seen:
            continue
        seen.add(pid)
        rings.append(ring)
    print(f"  unique parcels: {len(rings)}")
    return rings


# ---------------------------------------------------------------------------
# OSM clip + parse
# ---------------------------------------------------------------------------

def clip_osm(bbox):
    """osmium CLI clips the bbox out of the full Poland PBF (fast, ~seconds)."""
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    bbox_str = f"{bbox[0]},{bbox[1]},{bbox[2]},{bbox[3]}"
    cmd = ["osmium", "extract", "--bbox", bbox_str, "--overwrite",
           str(OSM_PBF), "-o", str(CLIP_PBF)]
    print(f"Clipping OSM to bbox {bbox_str} ...")
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        print(f"osmium extract failed:\n{result.stderr}")
        sys.exit(1)
    print(f"  clip: {CLIP_PBF.stat().st_size / 1024:.0f} KB")


class WorldHandler(osmium.SimpleHandler):
    """Collect everything the renderer needs from the clipped PBF."""

    def __init__(self):
        super().__init__()
        self.buildings = []
        self.roads = []
        self.areas = {"forest": [], "grass": [], "farmland": [], "water": [], "wetland": []}
        self.waterways = []
        self.trees = []        # individual natural=tree nodes
        self.lamps = []        # highway=street_lamp nodes
        self.barriers = []     # barrier=fence/wall/hedge ways
        self.power_lines = []  # power=line/minor_line ways

    def node(self, n):
        tags = dict(n.tags)
        if not tags:
            return
        if tags.get("natural") == "tree":
            self.trees.append((n.location.lat, n.location.lon))
        elif tags.get("highway") == "street_lamp":
            self.lamps.append((n.location.lat, n.location.lon))

    def way(self, w):
        tags = dict(w.tags)
        coords = [(n.location.lat, n.location.lon) for n in w.nodes if n.location.valid()]
        if len(coords) < 2:
            return

        # building=no is explicit negation, not a building.
        if tags.get("building", "no") != "no" and len(coords) >= 3:
            self.buildings.append({"coords": coords, "tags": tags})
            return
        if "highway" in tags and tags["highway"] not in ("street_lamp", "proposed", "construction"):
            self.roads.append({"coords": coords, "tags": tags})
            return
        if tags.get("waterway") in ("river", "stream", "canal", "ditch", "drain"):
            self.waterways.append({"coords": coords, "tags": tags})
            return
        if barrier_kind(tags):
            self.barriers.append({"coords": coords, "tags": tags})
            return
        if tags.get("power") in POWER_LINE_VALUES:
            self.power_lines.append({"coords": coords, "tags": tags})
            return
        kind = area_kind(tags)
        if kind and len(coords) >= 3:
            self.areas[kind].append({"coords": coords, "tags": tags})


def parse_osm():
    print("Parsing clipped OSM ...")
    handler = WorldHandler()
    handler.apply_file(str(CLIP_PBF), locations=True)
    print(f"  buildings: {len(handler.buildings)}  roads: {len(handler.roads)}")
    print(f"  forest: {len(handler.areas['forest'])}  grass: {len(handler.areas['grass'])}"
          f"  farmland: {len(handler.areas['farmland'])}  water: {len(handler.areas['water'])}"
          f"  wetland: {len(handler.areas['wetland'])}")
    print(f"  waterways: {len(handler.waterways)}  trees: {len(handler.trees)}  lamps: {len(handler.lamps)}")
    print(f"  barriers: {len(handler.barriers)}  power lines: {len(handler.power_lines)}")
    return handler


# ---------------------------------------------------------------------------
# DEM sampling (straight from v1, minus the mesh building)
# ---------------------------------------------------------------------------

def sample_dem(bbox, center_lat):
    """
    Resample the SRTM GeoTIFF onto a regular local grid.
    Returns (heights row-major north->south, cols, rows, center_elevation).
    Falls back to a flat grid when the DEM has no coverage here.
    """
    min_lon, min_lat, max_lon, max_lat = bbox
    width_m = (max_lon - min_lon) * 111320.0 * math.cos(math.radians(center_lat))
    height_m = (max_lat - min_lat) * 111320.0
    cols = max(2, int(width_m / TERRAIN_RESOLUTION) + 1)
    rows = max(2, int(height_m / TERRAIN_RESOLUTION) + 1)
    print(f"Sampling DEM onto {cols}x{rows} grid ({width_m:.0f}m x {height_m:.0f}m) ...")

    if not DEM_TIF.exists():
        print("  WARNING: DEM file missing — flat terrain")
        return np.zeros((rows, cols), dtype=np.float32), cols, rows, 0.0

    with rasterio.open(DEM_TIF) as src:
        # Read with 20% margin: bilinear reprojection needs neighbors beyond
        # the exact bbox or edge pixels smear (v1 lesson).
        dlon_buf = (max_lon - min_lon) * 0.2
        dlat_buf = (max_lat - min_lat) * 0.2
        window = from_bounds(min_lon - dlon_buf, min_lat - dlat_buf,
                             max_lon + dlon_buf, max_lat + dlat_buf, src.transform)
        dem_window = src.read(1, window=window, boundless=True, fill_value=0)
        win_transform = src.window_transform(window)

        # Mask voids BEFORE bilinear reprojection — afterwards nodata has
        # blended into neighbors and -32768 spikes poison the terrain.
        nodata = src.nodata if src.nodata is not None else -32768
        dem_window = np.where(dem_window == nodata, 0.0, dem_window)

        dst_transform = Affine.translation(min_lon, max_lat) * Affine.scale(
            (max_lon - min_lon) / cols,
            (min_lat - max_lat) / rows,  # negative scale: rows advance south
        )
        dst = np.empty((rows, cols), dtype=np.float32)
        reproject(source=dem_window, src_transform=win_transform, src_crs=src.crs,
                  destination=dst, dst_transform=dst_transform, dst_crs=src.crs,
                  resampling=Resampling.bilinear)

    if not np.any(dst):
        print("  WARNING: no DEM coverage at this location — flat terrain")
    center_elev = float(dst[rows // 2, cols // 2])
    print(f"  center elevation: {center_elev:.1f} m, range "
          f"[{float(dst.min()):.1f}, {float(dst.max()):.1f}]")
    return dst, cols, rows, center_elev


def sample_backdrop(center_lat, center_lon, half_m, res_m):
    """
    Coarse, wide DEM grid for the distant-terrain backdrop. Same bilinear
    reprojection as sample_dem but over a much larger bbox at low resolution.
    Returns (heights row-major north->south, cols, rows). Flat zeros when the
    DEM is missing or has no coverage here.
    """
    bbox = compute_bbox(center_lat, center_lon, half_m)
    min_lon, min_lat, max_lon, max_lat = bbox
    span = 2 * half_m
    cols = max(2, int(span / res_m) + 1)
    rows = max(2, int(span / res_m) + 1)
    print(f"Sampling backdrop DEM onto {cols}x{rows} grid ({span:.0f}m span) ...")

    if not DEM_TIF.exists():
        print("  WARNING: DEM file missing — flat backdrop")
        return np.zeros((rows, cols), dtype=np.float32), cols, rows

    with rasterio.open(DEM_TIF) as src:
        dlon_buf = (max_lon - min_lon) * 0.1
        dlat_buf = (max_lat - min_lat) * 0.1
        window = from_bounds(min_lon - dlon_buf, min_lat - dlat_buf,
                             max_lon + dlon_buf, max_lat + dlat_buf, src.transform)
        dem_window = src.read(1, window=window, boundless=True, fill_value=0)
        win_transform = src.window_transform(window)
        nodata = src.nodata if src.nodata is not None else -32768
        dem_window = np.where(dem_window == nodata, 0.0, dem_window)
        dst_transform = Affine.translation(min_lon, max_lat) * Affine.scale(
            (max_lon - min_lon) / cols,
            (min_lat - max_lat) / rows,
        )
        dst = np.empty((rows, cols), dtype=np.float32)
        reproject(source=dem_window, src_transform=win_transform, src_crs=src.crs,
                  destination=dst, dst_transform=dst_transform, dst_crs=src.crs,
                  resampling=Resampling.bilinear)
    return dst, cols, rows


# ---------------------------------------------------------------------------
# Conversion to local-space output records
# ---------------------------------------------------------------------------

def to_local_ring(coords, center_lat, center_lon):
    """Convert a lat/lon ring to local [x, z] pairs, dropping the closing dup."""
    pts = [latlon_to_local(la, lo, center_lat, center_lon) for la, lo in coords]
    if len(pts) > 1 and pts[0] == pts[-1]:
        pts = pts[:-1]
    return [[round(x, 2), round(z, 2)] for x, z in pts]


def to_local_path(coords, center_lat, center_lon):
    return [[round(x, 2), round(z, 2)]
            for x, z in (latlon_to_local(la, lo, center_lat, center_lon) for la, lo in coords)]


def polygon_area_m2(path):
    """Absolute shoelace area (m²) of a ring given as local [x, z] pairs."""
    a = 0.0
    n = len(path)
    for i in range(n):
        x1, z1 = path[i]
        x2, z2 = path[(i + 1) % n]
        a += x1 * z2 - x2 * z1
    return abs(a) / 2.0


def build_world(cfg, osm, heights, cols, rows, center_elev, backdrop=None, parcels=None):
    lat, lon = cfg["lat"], cfg["lon"]

    buildings = []
    for b in osm.buildings:
        h, levels = building_height(b["tags"])
        buildings.append({
            "footprint": to_local_ring(b["coords"], lat, lon),
            "height": round(h, 2) if h else None,
            "levels": levels,
            "kind": building_kind(b["tags"]),
            "roofShape": b["tags"].get("roof:shape"),  # null -> runtime heuristic
            "name": b["tags"].get("name"),
            "housenumber": b["tags"].get("addr:housenumber"),
        })

    roads = []
    for r in osm.roads:
        hw = r["tags"].get("highway", "residential")
        roads.append({
            "path": to_local_path(r["coords"], lat, lon),
            "highway": hw,
            "width": ROAD_WIDTHS.get(hw, DEFAULT_ROAD_WIDTH),
            "surface": road_surface(r["tags"]),
            "name": r["tags"].get("name"),
        })

    def rings(kind):
        return [to_local_ring(a["coords"], lat, lon) for a in osm.areas[kind]]

    waterways = [{
        "path": to_local_path(w["coords"], lat, lon),
        # Stream/ditch ~2m, river ~8m — OSM width tag wins when present.
        "width": parse_height_m(w["tags"].get("width")) or
                 (8.0 if w["tags"].get("waterway") == "river" else 2.0),
    } for w in osm.waterways]

    barriers = []
    for bar in osm.barriers:
        kind, default_h = barrier_kind(bar["tags"])
        barriers.append({
            "path": to_local_path(bar["coords"], lat, lon),
            "kind": kind,
            "height": round(parse_height_m(bar["tags"].get("height")) or default_h, 2),
        })
    # Real GUGiK cadastral parcels (only those containing a building) become
    # garden-plot fences — the authentic plot borders OSM lacks. Big rural/field
    # parcels are skipped (max_plot_area, from config) — they aren't fenced.
    if parcels:
        max_area = cfg.get("max_plot_area", MAX_PLOT_AREA_M2)
        for ring in parcels:
            local = to_local_path(ring, lat, lon)
            if polygon_area_m2(local) > max_area:
                continue
            barriers.append({
                "path": local,
                "kind": "fence",
                "height": PARCEL_FENCE_HEIGHT,
            })

    power_lines = [{
        "path": to_local_path(p["coords"], lat, lon),
        # minor_line = local distribution (wood poles); line = bigger concrete.
        "minor": p["tags"].get("power") == "minor_line",
    } for p in osm.power_lines]

    world = {
        "name": cfg["name"],
        "lat": lat,
        "lon": lon,
        "sizeMeters": cfg["size"],
        "terrain": {
            "cols": cols,
            "rows": rows,
            "resolution": TERRAIN_RESOLUTION,
            "centerElevation": round(center_elev, 2),
            # Heights relative to center, cm precision, row-major N->S.
            "heights": [round(float(v) - center_elev, 2) for v in heights.flatten()],
        },
        "buildings": buildings,
        "roads": roads,
        "forests": rings("forest"),
        "grass": rings("grass"),
        "farmland": rings("farmland"),
        "water": rings("water"),
        "wetlands": rings("wetland"),
        "waterways": waterways,
        "barriers": barriers,
        "powerLines": power_lines,
        "trees": [[round(x, 2), round(z, 2)] for x, z in
                  (latlon_to_local(la, lo, lat, lon) for la, lo in osm.trees)],
        "lamps": [[round(x, 2), round(z, 2)] for x, z in
                  (latlon_to_local(la, lo, lat, lon) for la, lo in osm.lamps)],
    }

    if backdrop is not None:
        bh, bcols, brows = backdrop
        world["backdrop"] = {
            "cols": bcols,
            "rows": brows,
            "resolution": BACKDROP_RESOLUTION,
            "halfExtent": BACKDROP_HALF_M,
            # Heights relative to the tile center elevation (same frame as the
            # detailed terrain) so the backdrop lines up at the seam.
            "heights": [round(float(v) - center_elev, 1) for v in bh.flatten()],
        }

    return world


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main(argv=None):
    cfg = load_config(argv)
    print(f"=== OSM Explorer 2: {cfg['name']} ===")
    print(f"Center: {cfg['lat']:.6f}, {cfg['lon']:.6f}  tile: {cfg['size']:.0f}m")

    bbox = compute_bbox(cfg["lat"], cfg["lon"], cfg["size"] / 2)
    clip_osm(bbox)
    osm = parse_osm()
    heights, cols, rows, center_elev = sample_dem(bbox, cfg["lat"])
    backdrop = sample_backdrop(cfg["lat"], cfg["lon"], BACKDROP_HALF_M, BACKDROP_RESOLUTION)
    parcels = fetch_building_parcels(osm.buildings) if cfg["fetch_parcels"] else None

    world = build_world(cfg, osm, heights, cols, rows, center_elev, backdrop, parcels)

    out = cfg["output"]
    out.parent.mkdir(parents=True, exist_ok=True)
    with open(out, "w") as f:
        json.dump(world, f, separators=(",", ":"))
    print(f"Saved: {out} ({out.stat().st_size / (1024 * 1024):.1f} MB)")

    copy_map_tiles(bbox, out.parent)


if __name__ == "__main__":
    main()
