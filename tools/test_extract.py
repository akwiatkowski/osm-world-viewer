"""Unit tests for the pure helpers in extract_world.py (no I/O, no OSM data)."""

import math
from types import SimpleNamespace

import numpy as np
import pytest

from extract_world import (
    BACKDROP_HALF_M,
    BACKDROP_RESOLUTION,
    area_kind,
    barrier_kind,
    build_world,
    building_height,
    building_kind,
    compute_bbox,
    latlon_to_local,
    parse_height_m,
    parse_uldk_polygon,
    road_surface,
)


def _empty_osm():
    """Minimal OSM stand-in: every collection empty (build_world iterates them)."""
    return SimpleNamespace(
        buildings=[], roads=[], waterways=[], trees=[], lamps=[],
        barriers=[], power_lines=[],
        areas={"forest": [], "grass": [], "farmland": [], "water": [], "wetland": []},
    )


class TestCoordinates:
    def test_bbox_is_centered_and_ordered(self):
        west, south, east, north = compute_bbox(52.0, 17.0, 250)
        assert west < 17.0 < east
        assert south < 52.0 < north

    def test_bbox_spans_requested_meters(self):
        half = 250
        west, south, east, north = compute_bbox(52.0, 17.0, half)
        # Latitude: 1 deg ~ 111.32 km.
        assert (north - south) * 111320 == pytest.approx(2 * half, rel=0.01)
        # Longitude shrinks with cos(lat).
        assert (east - west) * 111320 * math.cos(math.radians(52)) == pytest.approx(2 * half, rel=0.01)

    def test_local_axes_point_east_and_south(self):
        # A point north of center must have negative z (Three.js -Z = north).
        x, z = latlon_to_local(52.001, 17.0, 52.0, 17.0)
        assert x == pytest.approx(0)
        assert z < 0
        # A point east of center must have positive x.
        x, z = latlon_to_local(52.0, 17.001, 52.0, 17.0)
        assert x > 0
        assert z == pytest.approx(0)

    def test_roundtrip_distance(self):
        x, z = latlon_to_local(52.001, 17.001, 52.0, 17.0)
        # ~111m north, ~68.5m east at 52N.
        assert abs(z) == pytest.approx(111.32, rel=0.01)
        assert x == pytest.approx(68.5, rel=0.02)


class TestHeightParsing:
    @pytest.mark.parametrize(
        "raw,expected",
        [
            ("12", 12.0),
            ("12.5", 12.5),
            ("12 m", 12.0),
            ("12m", 12.0),
            (None, None),
            ("", None),
            ("tall", None),
            ("99999", None),  # sanity bound
            ("0.1", None),  # below minimum plausible height
        ],
    )
    def test_parse_height_m(self, raw, expected):
        assert parse_height_m(raw) == expected

    def test_height_tag_wins(self):
        h, levels = building_height({"height": "9", "building:levels": "1"})
        assert h == 9.0
        assert levels == 1

    def test_levels_fallback(self):
        h, levels = building_height({"building:levels": "2"})
        assert h == pytest.approx(5.6)  # 2 x 2.8 m/level
        assert levels == 2

    def test_no_tags(self):
        assert building_height({}) == (None, None)

    def test_garbage_levels(self):
        h, levels = building_height({"building:levels": "many"})
        assert h is None
        assert levels is None


class TestClassification:
    def test_amenity_overrides_building_tag(self):
        # v1 finding: amenity tags always override the building tag.
        assert building_kind({"building": "yes", "amenity": "place_of_worship"}) == "church"

    @pytest.mark.parametrize(
        "tags,expected",
        [
            ({"building": "church"}, "church"),
            ({"building": "barn"}, "barn"),
            ({"building": "garage"}, "garage"),
            ({"building": "apartments"}, "block"),
            ({"building": "retail"}, "commercial"),
            ({"building": "industrial"}, "industrial"),
            ({"building": "yes"}, "house"),
        ],
    )
    def test_building_kinds(self, tags, expected):
        assert building_kind(tags) == expected

    @pytest.mark.parametrize(
        "tags,expected",
        [
            ({"landuse": "forest"}, "forest"),
            ({"natural": "wood"}, "forest"),
            ({"landuse": "meadow"}, "grass"),
            ({"leisure": "park"}, "grass"),
            ({"landuse": "farmland"}, "farmland"),
            ({"natural": "water"}, "water"),
            ({"natural": "wetland"}, "wetland"),
            ({"natural": "wetland", "wetland": "reedbed"}, "wetland"),
            ({"landuse": "residential"}, None),
        ],
    )
    def test_area_kinds(self, tags, expected):
        assert area_kind(tags) == expected

    def test_road_surface(self):
        assert road_surface({"highway": "track"}) == "gravel"
        assert road_surface({"highway": "residential", "surface": "gravel"}) == "gravel"
        assert road_surface({"highway": "residential"}) == "asphalt"
        assert road_surface({"highway": "primary", "surface": "asphalt"}) == "asphalt"

    @pytest.mark.parametrize(
        "tags,expected",
        [
            ({"barrier": "wall"}, ("wall", 1.8)),
            ({"barrier": "city_wall"}, ("wall", 3.0)),
            ({"barrier": "fence"}, ("fence", 1.5)),
            ({"barrier": "hedge"}, ("hedge", 1.2)),
            ({"barrier": "gate"}, None),  # not rendered as a line barrier
            ({"highway": "residential"}, None),
        ],
    )
    def test_barrier_kind(self, tags, expected):
        assert barrier_kind(tags) == expected


class TestBarriersAndPower:
    CFG = {"name": "T", "lat": 52.0, "lon": 17.0, "size": 1000.0}

    def test_barrier_height_tag_overrides_default(self):
        osm = _empty_osm()
        osm.barriers = [
            {"coords": [(52.0, 17.0), (52.0, 17.001)], "tags": {"barrier": "fence", "height": "2.2"}},
            {"coords": [(52.0, 17.0), (52.0, 17.001)], "tags": {"barrier": "hedge"}},
        ]
        world = build_world(self.CFG, osm, np.zeros((2, 2)), 2, 2, 0.0)
        assert len(world["barriers"]) == 2
        fence, hedge = world["barriers"]
        assert fence["kind"] == "fence"
        assert fence["height"] == 2.2  # OSM height tag wins
        assert hedge["kind"] == "hedge"
        assert hedge["height"] == 1.2  # default for hedge
        assert len(fence["path"]) == 2

    def test_power_line_minor_flag(self):
        osm = _empty_osm()
        osm.power_lines = [
            {"coords": [(52.0, 17.0), (52.0, 17.001)], "tags": {"power": "minor_line"}},
            {"coords": [(52.0, 17.0), (52.0, 17.001)], "tags": {"power": "line"}},
        ]
        world = build_world(self.CFG, osm, np.zeros((2, 2)), 2, 2, 0.0)
        assert [p["minor"] for p in world["powerLines"]] == [True, False]

    def test_collections_default_empty(self):
        world = build_world(self.CFG, _empty_osm(), np.zeros((2, 2)), 2, 2, 0.0)
        assert world["barriers"] == []
        assert world["powerLines"] == []

    def test_small_parcel_becomes_fence_barrier(self):
        # A small plot (~300 m²) under the default 2000 m² cap → a fence barrier.
        ring = [(52.0, 17.0), (52.0, 17.0002), (51.9998, 17.0002), (51.9998, 17.0)]
        world = build_world(self.CFG, _empty_osm(), np.zeros((2, 2)), 2, 2, 0.0, parcels=[ring])
        assert len(world["barriers"]) == 1
        assert world["barriers"][0]["kind"] == "fence"
        assert world["barriers"][0]["height"] == 0.9
        assert len(world["barriers"][0]["path"]) == 4

    def test_big_parcel_is_skipped(self):
        # A ~7600 m² plot exceeds the default 2000 m² cap → no fence.
        ring = [(52.0, 17.0), (52.0, 17.001), (51.999, 17.001), (51.999, 17.0)]
        world = build_world(self.CFG, _empty_osm(), np.zeros((2, 2)), 2, 2, 0.0, parcels=[ring])
        assert world["barriers"] == []

    def test_max_plot_area_is_configurable(self):
        ring = [(52.0, 17.0), (52.0, 17.001), (51.999, 17.001), (51.999, 17.0)]
        cfg = {**self.CFG, "max_plot_area": 10000}  # raise the cap → kept
        world = build_world(cfg, _empty_osm(), np.zeros((2, 2)), 2, 2, 0.0, parcels=[ring])
        assert len(world["barriers"]) == 1


class TestUldkParsing:
    OK = "0\nSRID=4326;POLYGON((17.2143 52.4844,17.2146 52.4844,17.2146 52.4847,17.2143 52.4844))|302112_5.0012.51/21"

    def test_parses_id_and_latlon_ring(self):
        pid, ring = parse_uldk_polygon(self.OK)
        assert pid == "302112_5.0012.51/21"
        # WKT "lon lat" → stored as (lat, lon).
        assert ring[0] == pytest.approx((52.4844, 17.2143))
        assert len(ring) == 4

    @pytest.mark.parametrize("resp", [
        None,
        "",
        "1\n",                       # status != 0 (not found)
        "0\nSRID=4326;POINT(17 52)",  # no polygon ring
    ])
    def test_bad_responses_return_none(self, resp):
        assert parse_uldk_polygon(resp) is None


class TestBackdrop:
    CFG = {"name": "T", "lat": 52.0, "lon": 17.0, "size": 1000.0}

    def test_build_world_emits_backdrop_relative_to_center(self):
        bh = np.array([[100.0, 110.0], [120.0, 130.0]], dtype=float)
        world = build_world(self.CFG, _empty_osm(), np.zeros((2, 2)), 2, 2, 100.0, (bh, 2, 2))
        b = world["backdrop"]
        assert (b["cols"], b["rows"]) == (2, 2)
        assert b["resolution"] == BACKDROP_RESOLUTION
        assert b["halfExtent"] == BACKDROP_HALF_M
        assert len(b["heights"]) == 4
        # Heights are stored relative to the tile center elevation (100 m here).
        assert b["heights"][0] == 0.0
        assert b["heights"][3] == 30.0

    def test_backdrop_is_optional(self):
        world = build_world(self.CFG, _empty_osm(), np.zeros((2, 2)), 2, 2, 100.0)
        assert "backdrop" not in world
