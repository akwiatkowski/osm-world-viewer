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
import re
import shutil
import subprocess
import sys
import time
import unicodedata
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

# Generated worlds + the prepared-places manifest live outside the repo, under
# the shared ~/projects/llm/output tree (mirrors ~/projects/llm/input). The dev
# server reaches them via web/public/data, a gitignored symlink to OUTPUT_ROOT.
# Each place gets its own subdirectory.
OUTPUT_ROOT = Path.home() / "projects/llm/output/osm-explorer-2"
PLACES_DIR = OUTPUT_ROOT / "places"
MANIFEST_PATH = OUTPUT_ROOT / "manifest.json"

OSM_PBF = Path("/Users/olek/projects/llm/input/osm/poland-latest.osm.pbf")
DEM_TIF = Path("/Users/olek/projects/llm/input/elevation/srtm/poland-srtm3-90m.tif")
# Merged Polish localities catalog (~44k records: name, lat/lon, province,
# commune, population). Used to slot each extracted place into the
# voivodeship -> gmina -> place tree by nearest match. See
# ~/projects/llm/input/geo/polish-cities for how it's built.
LOCALITIES_PATH = Path.home() / "projects/llm/input/geo/polish-cities/processed/localities.json"
# A config place is matched to the nearest catalog locality within this radius.
# A town centroid can sit several hundred metres from a chosen tile center (e.g.
# centering on the train station), so the *name* — not a tight distance — decides
# whether the place IS that locality (inherit population/kind) or merely sits near
# it (borrow province/commune for grouping only).
GROUP_MATCH_M = 3000.0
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
# Parcel fetching makes one live ULDK request per building, so big town tiles
# (thousands of buildings) would take an hour+. Auto-defer parcels when a tile
# has more buildings than this; --force-parcels overrides (run it as a final
# pass for the big tiles once the worlds themselves are extracted).
PARCEL_BUILDING_LIMIT = 500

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
# Surface classification → one of three runtime road textures.
DIRT_HIGHWAYS = {"path", "footway", "bridleway", "steps"}     # pedestrian trails
DIRT_SURFACES = {"dirt", "ground", "earth", "mud", "grass", "sand"}
GRAVEL_SURFACES = {"gravel", "fine_gravel", "compacted", "unpaved", "pebblestone"}
PAVED_SURFACES = {"asphalt", "concrete", "paved", "paving_stones", "sett", "cobblestone", "chipseal"}

# Landuse/natural values treated as forest (tree-filled at runtime).
FOREST_TAGS = {("landuse", "forest"), ("natural", "wood")}

# Landuse/natural values treated as open grass (denser grass tufts, meadow tint).
GRASS_TAGS = {
    ("landuse", "meadow"), ("landuse", "grass"), ("landuse", "village_green"),
    ("natural", "grassland"), ("leisure", "park"),
}

# Mown lawns vs wild meadow — drives short striped grass vs tall flowery grass.
# A grass polygon is a "lawn" if any of these tags is present, else "meadow".
LAWN_TAGS = {("leisure", "park"), ("landuse", "village_green")}

# Farmland gets its own tint (plowed-field brown/yellow mix).
FARMLAND_TAGS = {("landuse", "farmland")}

# Scrub (low bushes), orchards (grid fruit trees) and vineyards (trellis rows)
# each get their own renderer treatment instead of being lumped into grass/farmland.
SCRUB_TAGS = {("natural", "scrub")}
ORCHARD_TAGS = {("landuse", "orchard")}
VINEYARD_TAGS = {("landuse", "vineyard")}

# man_made vertical landmarks + historic wayside POIs (node-tagged), rendered as
# simple geometry (cylinders / a small cross). The kind string drives the shape.
MANMADE_LANDMARKS = {"water_tower", "silo", "chimney", "mast", "tower", "communications_tower", "storage_tank"}
HISTORIC_POIS = {"wayside_shrine", "wayside_cross"}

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

# railway=* way values rendered as track (ballast + rails + sleepers). Heavy
# rail + narrow gauge + the historic states; trams/light_rail are rare in the
# small towns we target but render the same way. service sidings/yards render
# thinner. railway=construction/proposed are skipped.
RAIL_WAY_VALUES = {"rail", "narrow_gauge", "light_rail", "tram", "disused", "abandoned"}


# ---------------------------------------------------------------------------
# Config / CLI
# ---------------------------------------------------------------------------

def _place_record(name, lat, lon, size, fetch_parcels, max_plot_area):
    """Normalize one place into the dict the rest of the pipeline consumes."""
    return {
        "name": name or "Unnamed",
        "slug": slugify(name or "place"),
        "lat": lat,
        "lon": lon,
        "size": float(size),
        "fetch_parcels": bool(fetch_parcels),
        "max_plot_area": float(max_plot_area),
    }


def load_config(argv=None):
    """
    Resolve the list of places to extract from config.json + CLI overrides.

    Returns {"places": [place_record, ...], "output": Path|None}. When --output
    is given (only meaningful with a single ad-hoc --lat/--lon place) the world
    is written there verbatim and the manifest/meta side outputs are skipped.

    Config schema (new): a `places` list plus shared defaults
    (`tile_size_meters`, `fetch_parcels`, `max_plot_area_m2`); each place may
    override `size_meters`. The old single-place schema (top-level lat/lon/name)
    is still accepted for backward compatibility.
    """
    parser = argparse.ArgumentParser(description="Extract OSM world tile(s)")
    parser.add_argument("--lat", type=float, help="Center latitude (ad-hoc single place)")
    parser.add_argument("--lon", type=float, help="Center longitude (ad-hoc single place)")
    parser.add_argument("--size", type=float, help="Tile size in meters (square)")
    parser.add_argument("--name", type=str, help="Display name of the place")
    parser.add_argument("--place", type=str, help="Extract only this slug from config.json")
    parser.add_argument("--output", type=str, help="Write world.json here (ad-hoc; skips manifest/meta)")
    parser.add_argument("--parcels", action="store_true",
                        help="Force GUGiK plot borders on for ALL places, ignoring the "
                             "per-tile building-count limit (the final heavy pass; network, cached)")
    parser.add_argument("--force", action="store_true",
                        help="Re-extract every place even if it is already on disk "
                             "(default: skip places whose world.json/meta.json match config)")
    args = parser.parse_args(argv)

    config = {}
    if CONFIG_PATH.exists():
        with open(CONFIG_PATH) as f:
            config = json.load(f)

    default_size = config.get("tile_size_meters", config.get("size_meters", 1000.0))
    default_parcels = config.get("fetch_parcels", False)
    max_plot_area = config.get("max_plot_area_m2", MAX_PLOT_AREA_M2)

    # Ad-hoc single place straight from the CLI (--lat/--lon win over config).
    if args.lat is not None and args.lon is not None:
        place = _place_record(
            args.name or "Unnamed", args.lat, args.lon,
            args.size or default_size, args.parcels or default_parcels, max_plot_area)
        return {"places": [place], "output": Path(args.output) if args.output else None,
                "force_parcels": args.parcels, "force": args.force}

    raw_places = config.get("places")
    # Backward compat: an old single-place config (top-level lat/lon).
    if not raw_places and config.get("lat") is not None and config.get("lon") is not None:
        raw_places = [{"name": config.get("name"), "lat": config["lat"],
                       "lon": config["lon"], "size_meters": config.get("size_meters")}]

    if not raw_places:
        print("ERROR: no places. Provide --lat/--lon or add a `places` list to config.json")
        print("       (copy config.example.json and fill in places you like)")
        sys.exit(1)

    places = []
    for p in raw_places:
        if p.get("lat") is None or p.get("lon") is None:
            print(f"  skipping place without lat/lon: {p.get('name', '?')}")
            continue
        places.append(_place_record(
            p.get("name"), p["lat"], p["lon"],
            p.get("size_meters") or default_size,
            args.parcels or default_parcels, max_plot_area))

    if args.place:
        wanted = slugify(args.place)
        places = [p for p in places if p["slug"] == wanted]
        if not places:
            print(f"ERROR: no place with slug '{wanted}' in config.json")
            sys.exit(1)

    return {"places": places, "output": Path(args.output) if args.output else None,
            "force_parcels": args.parcels, "force": args.force}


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


def haversine_m(lat1, lon1, lat2, lon2):
    """Great-circle distance in meters. Used to match places to the catalog."""
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlmb = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dlmb / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


# ---------------------------------------------------------------------------
# Localities catalog + place identity
# ---------------------------------------------------------------------------

# Polish stroke-L doesn't decompose under NFKD (unlike the accented vowels), so
# fold it explicitly before normalization or 'Łódź' loses its first letter.
_SLUG_PREMAP = str.maketrans({"ł": "l", "Ł": "L"})


def slugify(name):
    """
    Filesystem- and URL-safe slug from a place name. Folds Polish diacritics to
    ASCII ('Łódź' -> 'lodz'), lowercases, and joins words with hyphens. Pure.
    """
    folded = name.translate(_SLUG_PREMAP)
    folded = unicodedata.normalize("NFKD", folded).encode("ascii", "ignore").decode()
    folded = folded.lower()
    folded = re.sub(r"[^a-z0-9]+", "-", folded).strip("-")
    return folded or "place"


def clean_commune(commune):
    """
    Split a catalog commune string into (display_name, type). The dataset stores
    e.g. 'Pobiedziska-gmina miejsko-wiejska' -> ('Pobiedziska', 'miejsko-wiejska').
    Returns (commune, None) when the suffix isn't present. Pure.
    """
    if not commune:
        return None, None
    marker = "-gmina "
    idx = commune.find(marker)
    if idx < 0:
        return commune, None
    return commune[:idx], commune[idx + len(marker):].strip() or None


def load_localities(path=LOCALITIES_PATH):
    """Load the localities catalog as a list of dicts. [] if the file is absent."""
    if not path.exists():
        print(f"  WARNING: localities catalog missing ({path}) — places won't be "
              "grouped by voivodeship/gmina")
        return []
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def nearest_locality(lat, lon, localities):
    """
    Nearest catalog locality to (lat, lon) and its distance in meters.
    Returns (locality_dict, distance_m) or (None, inf) when the catalog is empty.
    Pure (no I/O) so it is unit-tested.
    """
    best, best_d = None, float("inf")
    for loc in localities:
        d = haversine_m(lat, lon, loc["latitude"], loc["longitude"])
        if d < best_d:
            best, best_d = loc, d
    return best, best_d


def enrich_place(place, localities):
    """
    Resolve a config place into catalog metadata for the browse tree.

    - Name match (nearest locality within GROUP_MATCH_M shares the place's name):
      the place *is* that locality, so inherit province/commune/population/kind.
    - Nearby only (within GROUP_MATCH_M, different name): borrow province/commune
      for grouping; population is unknown (None) and kind defaults to 'village'.
    - No usable match: province/commune stay None (frontend buckets as '—').

    Returns a dict of metadata fields. Pure given `localities`.
    """
    loc, dist = nearest_locality(place["lat"], place["lon"], localities)
    province = commune = population = None
    kind = "village"
    matched_name = None
    if loc is not None and dist <= GROUP_MATCH_M:
        province = loc.get("province")
        commune = loc.get("commune")
        matched_name = loc["name"]
        if slugify(place["name"]) == slugify(loc["name"]):
            # Same name → treat as that locality and inherit its stats.
            population = loc.get("population") or None
            kind = loc.get("kind", "village")
    commune_name, commune_type = clean_commune(commune)
    return {
        "province": province,
        "commune": commune,
        "communeName": commune_name,
        "communeType": commune_type,
        "population": population,
        "kind": kind,
        "matchedLocality": matched_name,
        "matchDistanceM": round(dist, 1) if loc is not None else None,
    }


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
    """'asphalt' | 'gravel' | 'dirt' — picks the runtime road texture. An explicit
    paved surface wins; otherwise dirt/gravel surfaces and pedestrian/track classes
    map to the unpaved textures."""
    highway = tags.get("highway", "")
    surface = tags.get("surface", "")
    if surface in PAVED_SURFACES:
        return "asphalt"
    if surface in DIRT_SURFACES:
        return "dirt"
    if surface in GRAVEL_SURFACES:
        return "gravel"
    if highway in DIRT_HIGHWAYS:
        return "dirt"
    if highway == "track":
        return "gravel"
    return "asphalt"


# Ordered (tag-set → kind): first match wins. Order matters — scrub/orchard/
# vineyard are checked before grass/farmland so they split out of the lump.
_AREA_TAGSETS = (
    (FOREST_TAGS, "forest"),
    (SCRUB_TAGS, "scrub"),
    (ORCHARD_TAGS, "orchard"),
    (VINEYARD_TAGS, "vineyard"),
    (GRASS_TAGS, "grass"),
    (FARMLAND_TAGS, "farmland"),
)


def area_kind(tags):
    """Classify a closed way into forest / grass / scrub / orchard / vineyard /
    farmland / water / wetland / cemetery / None."""
    items = set(tags.items())
    for tagset, kind in _AREA_TAGSETS:
        if items & tagset:
            return kind
    if tags.get("natural") == "water" or tags.get("landuse") in ("reservoir", "basin"):
        return "water"
    # Marsh/reedbed/swamp — where mappers actually marked reed beds. Drives
    # dense reed placement in the renderer (distinct from open water).
    if tags.get("natural") == "wetland":
        return "wetland"
    # Cemeteries (landuse=cemetery / amenity=grave_yard) — rendered with a low
    # wall, rows of headstones, and scattered trees.
    if tags.get("landuse") == "cemetery" or tags.get("amenity") == "grave_yard":
        return "cemetery"
    return None


def grass_subkind(tags):
    """'lawn' (mown park/green) or 'meadow' (wild) — drives grass length + stripes."""
    return "lawn" if set(tags.items()) & LAWN_TAGS else "meadow"


def forest_leaf(tags):
    """OSM leaf_type → 'broadleaf' | 'needleleaf' | 'mixed' | None (unknown).
    Drives which tree species the renderer scatters in this forest instead of a
    fixed random mix. natural=wood with no leaf_type stays None (mixed)."""
    lt = tags.get("leaf_type", "")
    if lt in ("broadleaved", "broadleaf"):
        return "broadleaf"
    if lt in ("needleleaved", "needleleaf"):
        return "needleleaf"
    if lt == "mixed":
        return "mixed"
    return None


def barrier_kind(tags):
    """Classify a barrier=* way into (kind, default_height) or None to skip."""
    return BARRIER_KINDS.get(tags.get("barrier", ""))


def rail_state(tags):
    """'active' | 'disused' | 'abandoned' for a railway way. Disused/abandoned
    render rusty and overgrown. Handles both railway=disused and disused=yes
    tagging styles."""
    rw = tags.get("railway", "")
    if rw in ("disused", "abandoned"):
        return rw
    if "abandoned:railway" in tags or tags.get("abandoned") == "yes":
        return "abandoned"
    if "disused:railway" in tags or tags.get("disused") == "yes":
        return "disused"
    return "active"


def rail_electrified(tags):
    """True when the line carries overhead contact wire (drives catenary later)."""
    return tags.get("electrified", "no") not in ("no", "", "contact_line:no")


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

    Some parcels come back as MULTIPOLYGON or a polygon with holes (nested
    parens); we take the first ring's coordinates regardless of nesting — the
    outer boundary of the first polygon, which is the garden fence we want.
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
    # The first parenthesized run of pure coordinate text is the first ring,
    # whether the geometry is POLYGON((...)) or MULTIPOLYGON(((...)),(...)).
    m = re.search(r"\(([-0-9eE.,\s]+)\)", geom)
    if not m:
        return None
    ring = []
    for pair in m.group(1).split(","):
        xy = pair.split()
        if len(xy) < 2:
            continue
        # WKT is "lon lat"; we store (lat, lon) to match latlon_to_local.
        try:
            ring.append((float(xy[1]), float(xy[0])))
        except ValueError:
            return None  # malformed coordinate → skip this parcel entirely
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


# Buildings in one plot share a parcel, so querying every building centroid
# wastes ULDK requests (the slow, network-bound cold path). Collapse centroids
# to a coarse grid first — one query per occupied ~8 m cell — trading a rare edge
# case (two distinct small parcels in one cell → only one queried) for far fewer
# requests on town tiles. Parcels-with-buildings are garden plots, comfortably
# larger than the cell. ~0.00008° ≈ 8.9 m lat / 5.5 m lon at 52°N.
GUGIK_DEDUP_CELL_DEG = 0.00008


def dedup_points_to_grid(points, cell):
    """Keep the first point seen per `cell`-sized grid square. `points` is an
    iterable of (lat, lon); returns the kept list (order-preserving)."""
    seen = set()
    kept = []
    for lat, lon in points:
        key = (round(lat / cell), round(lon / cell))
        if key not in seen:
            seen.add(key)
            kept.append((lat, lon))
    return kept


def fetch_building_parcels(buildings):
    """
    Look up the cadastral parcel under each building's plot and return the unique
    parcels (deduped by id) as rings of (lat, lon) — the real garden-plot
    boundaries. Building centroids are grid-deduped first to cut request count.
    Misses (water/road centroids, unmapped parcels) are silently skipped.
    """
    centroids = [
        (sum(c[0] for c in b["coords"]) / len(b["coords"]),
         sum(c[1] for c in b["coords"]) / len(b["coords"]))
        for b in buildings
    ]
    points = dedup_points_to_grid(centroids, GUGIK_DEDUP_CELL_DEG)
    seen = set()
    rings = []
    total = len(points)
    print(f"Fetching GUGiK parcels for {len(buildings)} buildings "
          f"→ {total} grid points (cache: {GUGIK_CACHE_DIR}) ...")
    for i, (lat, lon) in enumerate(points, 1):
        parsed = parse_uldk_polygon(uldk_parcel_at(lat, lon))
        if parsed:
            pid, ring = parsed
            if pid not in seen:
                seen.add(pid)
                rings.append(ring)
        # In-place progress; \r keeps it on one line. Newline after the loop.
        print(f"\r  {i}/{total} points, {len(rings)} unique parcels ...",
              end="", flush=True)
    print(f"\r  unique parcels: {len(rings)}" + " " * 20)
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
    try:
        result = subprocess.run(cmd, capture_output=True, text=True)
    except FileNotFoundError:
        print("ERROR: `osmium` not found on PATH — install osmium-tool "
              "(brew install osmium-tool).", file=sys.stderr)
        sys.exit(1)
    if result.returncode != 0:
        print(f"osmium extract failed:\n{result.stderr}", file=sys.stderr)
        sys.exit(1)
    print(f"  clip: {CLIP_PBF.stat().st_size / 1024:.0f} KB")


class WorldHandler(osmium.SimpleHandler):
    """Collect everything the renderer needs from the clipped PBF."""

    def __init__(self):
        super().__init__()
        self.buildings = []
        self.roads = []
        self.areas = {"forest": [], "grass": [], "farmland": [], "water": [], "wetland": [],
                      "scrub": [], "orchard": [], "vineyard": [], "cemetery": []}
        self.waterways = []
        self.trees = []        # individual natural=tree nodes
        self.lamps = []        # highway=street_lamp nodes
        self.barriers = []     # barrier=fence/wall/hedge ways
        self.power_lines = []  # power=line/minor_line ways
        self.rails = []        # railway=rail/... ways (track)
        self.stations = []     # railway=station/halt nodes (named points)
        self.platforms = []    # railway=platform ways/areas
        self.tree_rows = []    # natural=tree_row lines (rows of trees)
        self.landmarks = []    # man_made/historic point landmarks (lat, lon, kind)

    def node(self, n):
        tags = dict(n.tags)
        if not tags:
            return
        if tags.get("natural") == "tree":
            self.trees.append((n.location.lat, n.location.lon))
        elif tags.get("highway") == "street_lamp":
            self.lamps.append((n.location.lat, n.location.lon))
        elif tags.get("railway") in ("station", "halt"):
            self.stations.append((n.location.lat, n.location.lon, tags))
        elif tags.get("man_made") in MANMADE_LANDMARKS:
            self.landmarks.append((n.location.lat, n.location.lon, tags["man_made"]))
        elif tags.get("historic") in HISTORIC_POIS:
            self.landmarks.append((n.location.lat, n.location.lon, tags["historic"]))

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
        rw = tags.get("railway")
        if rw in RAIL_WAY_VALUES:
            self.rails.append({"coords": coords, "tags": tags})
            return
        if rw == "platform" or tags.get("public_transport") == "platform":
            self.platforms.append({"coords": coords, "tags": tags})
            return
        if tags.get("natural") == "tree_row":
            self.tree_rows.append({"coords": coords, "tags": tags})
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
    print(f"  scrub: {len(handler.areas['scrub'])}  orchard: {len(handler.areas['orchard'])}"
          f"  vineyard: {len(handler.areas['vineyard'])}")
    print(f"  waterways: {len(handler.waterways)}  trees: {len(handler.trees)}  lamps: {len(handler.lamps)}")
    print(f"  barriers: {len(handler.barriers)}  power lines: {len(handler.power_lines)}")
    print(f"  rails: {len(handler.rails)}  stations: {len(handler.stations)}  platforms: {len(handler.platforms)}")
    return handler


# ---------------------------------------------------------------------------
# DEM sampling (straight from v1, minus the mesh building)
# ---------------------------------------------------------------------------

def _resample_dem(bbox, cols, rows, margin):
    """Bilinearly reproject the SRTM GeoTIFF onto a regular cols×rows grid over
    `bbox` (min_lon, min_lat, max_lon, max_lat). `margin` is the fractional bbox
    expansion of the read window — bilinear needs neighbours beyond the exact
    bbox or edge pixels smear (v1 lesson). Returns the float32 grid (row-major
    north→south), or None when the DEM file is missing."""
    if not DEM_TIF.exists():
        return None
    min_lon, min_lat, max_lon, max_lat = bbox
    with rasterio.open(DEM_TIF) as src:
        dlon_buf = (max_lon - min_lon) * margin
        dlat_buf = (max_lat - min_lat) * margin
        window = from_bounds(min_lon - dlon_buf, min_lat - dlat_buf,
                             max_lon + dlon_buf, max_lat + dlat_buf, src.transform)
        dem_window = src.read(1, window=window, boundless=True, fill_value=0)
        win_transform = src.window_transform(window)
        # Mask voids BEFORE bilinear reprojection — afterwards nodata has blended
        # into neighbours and -32768 spikes poison the terrain.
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
    return dst


def sample_dem(bbox, center_lat):
    """
    Resample the SRTM GeoTIFF onto the fine local terrain grid.
    Returns (heights row-major north->south, cols, rows, center_elevation).
    Falls back to a flat grid when the DEM has no coverage here.
    """
    min_lon, min_lat, max_lon, max_lat = bbox
    width_m = (max_lon - min_lon) * 111320.0 * math.cos(math.radians(center_lat))
    height_m = (max_lat - min_lat) * 111320.0
    cols = max(2, int(width_m / TERRAIN_RESOLUTION) + 1)
    rows = max(2, int(height_m / TERRAIN_RESOLUTION) + 1)
    print(f"Sampling DEM onto {cols}x{rows} grid ({width_m:.0f}m x {height_m:.0f}m) ...")

    dst = _resample_dem(bbox, cols, rows, 0.2)
    if dst is None:
        print("  WARNING: DEM file missing — flat terrain")
        return np.zeros((rows, cols), dtype=np.float32), cols, rows, 0.0
    if not np.any(dst):
        print("  WARNING: no DEM coverage at this location — flat terrain")
    center_elev = float(dst[rows // 2, cols // 2])
    print(f"  center elevation: {center_elev:.1f} m, range "
          f"[{float(dst.min()):.1f}, {float(dst.max()):.1f}]")
    return dst, cols, rows, center_elev


def sample_backdrop(center_lat, center_lon, half_m, res_m):
    """
    Coarse, wide DEM grid for the distant-terrain backdrop — same reprojection
    as sample_dem over a much larger bbox at low resolution.
    Returns (heights row-major north->south, cols, rows). Flat zeros when the
    DEM is missing.
    """
    bbox = compute_bbox(center_lat, center_lon, half_m)
    span = 2 * half_m
    cols = rows = max(2, int(span / res_m) + 1)
    print(f"Sampling backdrop DEM onto {cols}x{rows} grid ({span:.0f}m span) ...")

    dst = _resample_dem(bbox, cols, rows, 0.1)
    if dst is None:
        print("  WARNING: DEM file missing — flat backdrop")
        return np.zeros((rows, cols), dtype=np.float32), cols, rows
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
        return [to_local_ring(a["coords"], lat, lon) for a in osm.areas.get(kind, [])]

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

    rails = [{
        "path": to_local_path(r["coords"], lat, lon),
        "state": rail_state(r["tags"]),
        "electrified": rail_electrified(r["tags"]),
        # siding/yard/spur/crossover render as a thinner service track; mainline = None.
        "service": r["tags"].get("service"),
    } for r in osm.rails]

    landmarks = []
    for la, lo, kind in getattr(osm, "landmarks", []):
        x, z = latlon_to_local(la, lo, lat, lon)
        landmarks.append({"x": round(x, 2), "z": round(z, 2), "kind": kind})

    def _is_area(coords, tags):
        return tags.get("area") == "yes" or (len(coords) >= 4 and coords[0] == coords[-1])

    platforms = [{
        "path": to_local_path(p["coords"], lat, lon),
        "area": _is_area(p["coords"], p["tags"]),
    } for p in osm.platforms]

    stations = []
    for la, lo, tags in osm.stations:
        x, z = latlon_to_local(la, lo, lat, lon)
        stations.append({
            "x": round(x, 2),
            "z": round(z, 2),
            "name": tags.get("name"),
            "halt": tags.get("railway") == "halt",  # halt = minor stop, no building
        })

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
        # Per-forest leaf type (broadleaf|needleleaf|mixed|null), index-aligned
        # with "forests" — biases the tree species the renderer scatters.
        "forestLeaf": [forest_leaf(a["tags"]) for a in osm.areas.get("forest", [])],
        "grass": rings("grass"),
        # Per-grass-polygon subkind (lawn|meadow), index-aligned with "grass".
        "grassKinds": [grass_subkind(a["tags"]) for a in osm.areas.get("grass", [])],
        "scrub": rings("scrub"),
        "orchards": rings("orchard"),
        "vineyards": rings("vineyard"),
        "cemeteries": rings("cemetery"),
        "farmland": rings("farmland"),
        "water": rings("water"),
        "wetlands": rings("wetland"),
        "waterways": waterways,
        "barriers": barriers,
        "powerLines": power_lines,
        "rails": rails,
        "stations": stations,
        "platforms": platforms,
        "trees": [[round(x, 2), round(z, 2)] for x, z in
                  (latlon_to_local(la, lo, lat, lon) for la, lo in osm.trees)],
        "treeRows": [to_local_path(t["coords"], lat, lon) for t in getattr(osm, "tree_rows", [])],
        "landmarks": landmarks,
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
# Per-place metadata + manifest
# ---------------------------------------------------------------------------

def build_meta(place, world, enrichment):
    """The per-place metadata record (meta.json) and manifest entry. Carries the
    browse-tree fields plus the two stats the UI sorts on (building count, area)."""
    return {
        "slug": place["slug"],
        "name": place["name"],
        "lat": place["lat"],
        "lon": place["lon"],
        "sizeMeters": place["size"],
        "areaM2": round(place["size"] * place["size"], 1),
        "buildingCount": len(world["buildings"]),
        "province": enrichment["province"],
        "commune": enrichment["commune"],
        "communeName": enrichment["communeName"],
        "communeType": enrichment["communeType"],
        "population": enrichment["population"],
        "kind": enrichment["kind"],
    }


def place_is_current(place):
    """
    True when `place` is already fully extracted on disk and still matches the
    config — so a plain `make extract` can skip it (the "already processed"
    case). A place counts as done when both world.json and meta.json exist and
    the meta's center/size still match config; editing a place's lat/lon/size
    invalidates the cached output and forces a rebuild ("something missing").

    Deliberately NOT required: parcel fences (an opt-in --parcels pass that a
    plain run would only defer again) and minimap tiles (the UMP cache may be
    legitimately absent). Pure given the filesystem.
    """
    place_dir = PLACES_DIR / place["slug"]
    world_path = place_dir / "world.json"
    meta_path = place_dir / "meta.json"
    if not (world_path.exists() and world_path.stat().st_size > 0 and meta_path.exists()):
        return False
    try:
        with open(meta_path, encoding="utf-8") as f:
            meta = json.load(f)
    except (json.JSONDecodeError, OSError):
        return False  # corrupt/unreadable meta → treat as not done, re-extract
    return (
        round(meta.get("lat", float("nan")), 6) == round(place["lat"], 6)
        and round(meta.get("lon", float("nan")), 6) == round(place["lon"], 6)
        and round(meta.get("sizeMeters", float("nan")), 2) == round(place["size"], 2)
    )


def write_manifest():
    """Rebuild manifest.json by scanning every places/<slug>/meta.json on disk,
    so it always mirrors what's actually extracted (not just this run's places)."""
    entries = []
    if PLACES_DIR.exists():
        for meta_path in sorted(PLACES_DIR.glob("*/meta.json")):
            with open(meta_path, encoding="utf-8") as f:
                entries.append(json.load(f))
    entries.sort(key=lambda e: (e.get("name") or "").lower())
    MANIFEST_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(MANIFEST_PATH, "w", encoding="utf-8") as f:
        json.dump({"places": entries}, f, ensure_ascii=False, indent=2)
    print(f"Manifest: {len(entries)} place(s) -> {MANIFEST_PATH}")


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def extract_place(place, localities, output_override=None, force_parcels=False):
    """
    Extract a single place to its own directory (or to output_override).
    Returns a (slug, building_count) tuple when parcels were *deferred* (the tile
    wanted them but exceeded PARCEL_BUILDING_LIMIT and --parcels wasn't given),
    else None — so the caller can summarize what still needs a parcel pass.
    """
    enrichment = enrich_place(place, localities)
    where = enrichment["province"] or "—"
    gmina = enrichment["communeName"] or "—"
    print(f"=== {place['name']}  ({where} / {gmina})  tile {place['size']:.0f}m ===")
    print(f"Center: {place['lat']:.6f}, {place['lon']:.6f}  slug: {place['slug']}")

    bbox = compute_bbox(place["lat"], place["lon"], place["size"] / 2)
    clip_osm(bbox)
    osm = parse_osm()
    heights, cols, rows, center_elev = sample_dem(bbox, place["lat"])
    backdrop = sample_backdrop(place["lat"], place["lon"], BACKDROP_HALF_M, BACKDROP_RESOLUTION)

    n_buildings = len(osm.buildings)
    deferred = None
    if place["fetch_parcels"] and (force_parcels or n_buildings <= PARCEL_BUILDING_LIMIT):
        parcels = fetch_building_parcels(osm.buildings)
    else:
        parcels = None
        if place["fetch_parcels"]:
            print(f"  Parcels DEFERRED: {n_buildings} buildings > {PARCEL_BUILDING_LIMIT} limit "
                  f"(re-run `extract_world.py --place {place['slug']} --parcels` later)")
            deferred = (place["slug"], n_buildings)

    world = build_world(place, osm, heights, cols, rows, center_elev, backdrop, parcels)

    if output_override is not None:
        # Ad-hoc one-off: write world.json verbatim, no meta/manifest/tiles dir.
        output_override.parent.mkdir(parents=True, exist_ok=True)
        with open(output_override, "w") as f:
            json.dump(world, f, separators=(",", ":"))
        print(f"Saved: {output_override} ({output_override.stat().st_size / (1024 * 1024):.1f} MB)")
        copy_map_tiles(bbox, output_override.parent)
        return deferred

    place_dir = PLACES_DIR / place["slug"]
    place_dir.mkdir(parents=True, exist_ok=True)
    world_path = place_dir / "world.json"
    with open(world_path, "w") as f:
        json.dump(world, f, separators=(",", ":"))
    print(f"Saved: {world_path} ({world_path.stat().st_size / (1024 * 1024):.1f} MB)")

    meta = build_meta(place, world, enrichment)
    with open(place_dir / "meta.json", "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)

    copy_map_tiles(bbox, place_dir)
    return deferred


def main(argv=None):
    cfg = load_config(argv)
    places = cfg["places"]
    localities = load_localities()

    # Skip places already extracted and unchanged in config — unless --force, or
    # the --parcels heavy pass (which must re-run to fill in deferred tiles), or
    # an ad-hoc --output run (one-off, written verbatim, never tracked on disk).
    if not (cfg["force"] or cfg["force_parcels"] or cfg["output"] is not None):
        fresh, skipped = [], []
        for p in places:
            (skipped if place_is_current(p) else fresh).append(p)
        if skipped:
            print(f"Skipping {len(skipped)} already-extracted place(s): "
                  + ", ".join(p["slug"] for p in skipped))
            print("  (pass --force to rebuild them, or edit a place's lat/lon/size in config)")
        places = fresh

    print(f"OSM Explorer 2: extracting {len(places)} place(s)\n")

    deferred = []
    for i, place in enumerate(places, 1):
        print(f"--- [{i}/{len(places)}] ---")
        d = extract_place(place, localities, cfg["output"], cfg["force_parcels"])
        if d:
            deferred.append(d)

    if deferred:
        print("\nParcels deferred for large tiles (run the final pass when ready):")
        for slug, n in deferred:
            print(f"  {slug}  ({n} buildings)")
        print("  → extract_world.py --parcels   (all)   or   --place <slug> --parcels")

    if cfg["output"] is None:
        write_manifest()


if __name__ == "__main__":
    main()
