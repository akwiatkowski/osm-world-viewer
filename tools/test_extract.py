"""Unit tests for the pure helpers in extract_world.py (no I/O, no OSM data)."""

import json
import math
from types import SimpleNamespace

import numpy as np
import pytest

import extract_world
from extract_world import (
    BACKDROP_HALF_M,
    BACKDROP_RESOLUTION,
    area_kind,
    barrier_kind,
    build_meta,
    build_world,
    building_height,
    building_kind,
    clean_commune,
    compute_bbox,
    dedup_points_to_grid,
    enrich_place,
    haversine_m,
    latlon_to_local,
    load_config,
    nearest_locality,
    parse_height_m,
    parse_uldk_polygon,
    place_is_current,
    rail_electrified,
    rail_state,
    road_surface,
    slugify,
)


def _empty_osm():
    """Minimal OSM stand-in: every collection empty (build_world iterates them)."""
    return SimpleNamespace(
        buildings=[], roads=[], waterways=[], trees=[], lamps=[],
        barriers=[], power_lines=[], rails=[], stations=[], platforms=[],
        areas={"forest": [], "grass": [], "farmland": [], "water": [], "wetland": [],
               "scrub": [], "orchard": [], "vineyard": []},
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
            # Scrub / orchard / vineyard split out of grass+farmland.
            ({"natural": "scrub"}, "scrub"),
            ({"landuse": "orchard"}, "orchard"),
            ({"landuse": "vineyard"}, "vineyard"),
            ({"landuse": "residential"}, None),
        ],
    )
    def test_area_kinds(self, tags, expected):
        assert area_kind(tags) == expected

    @pytest.mark.parametrize(
        "tags,expected",
        [
            ({"leisure": "park"}, "lawn"),
            ({"landuse": "village_green"}, "lawn"),
            ({"landuse": "meadow"}, "meadow"),
            ({"natural": "grassland"}, "meadow"),
            ({"landuse": "grass"}, "meadow"),
        ],
    )
    def test_grass_subkind(self, tags, expected):
        from extract_world import grass_subkind
        assert grass_subkind(tags) == expected

    def test_dedup_points_to_grid(self):
        # Two points within one cell collapse to the first; a far one survives.
        cell = 0.001
        pts = [(52.0000, 17.0000), (52.0003, 17.0002), (52.0050, 17.0050)]
        kept = dedup_points_to_grid(pts, cell)
        assert kept == [(52.0000, 17.0000), (52.0050, 17.0050)]
        # Order-preserving, and identical points dedupe.
        assert dedup_points_to_grid([(1.0, 1.0), (1.0, 1.0)], cell) == [(1.0, 1.0)]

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
        # Flora kinds present and empty for an empty world.
        assert world["scrub"] == [] and world["orchards"] == [] and world["vineyards"] == []
        assert world["grassKinds"] == []

    def test_flora_areas_split_and_grasskinds_aligned(self):
        osm = _empty_osm()
        sq = [(52.0, 17.0), (52.0, 17.001), (52.001, 17.001), (52.0, 17.0)]
        osm.areas["scrub"] = [{"coords": sq, "tags": {"natural": "scrub"}}]
        osm.areas["orchard"] = [{"coords": sq, "tags": {"landuse": "orchard"}}]
        osm.areas["vineyard"] = [{"coords": sq, "tags": {"landuse": "vineyard"}}]
        osm.areas["grass"] = [
            {"coords": sq, "tags": {"leisure": "park"}},       # lawn
            {"coords": sq, "tags": {"landuse": "meadow"}},     # meadow
        ]
        world = build_world(self.CFG, osm, np.zeros((2, 2)), 2, 2, 0.0)
        assert len(world["scrub"]) == 1 and len(world["orchards"]) == 1 and len(world["vineyards"]) == 1
        assert world["grassKinds"] == ["lawn", "meadow"]

    def test_build_world_tolerates_areas_missing_optional_keys(self):
        # A hand-built osm whose areas dict omits "grass" (and others) must not
        # crash — emission reads osm.areas.get(kind, []), never []-indexes.
        osm = _empty_osm()
        osm.areas = {"forest": [], "water": []}  # deliberately sparse
        world = build_world(self.CFG, osm, np.zeros((2, 2)), 2, 2, 0.0)
        assert world["grassKinds"] == [] and world["forestLeaf"] == []
        assert world["scrub"] == [] and world["grass"] == []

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


class TestRailways:
    CFG = {"name": "T", "lat": 52.0, "lon": 17.0, "size": 1000.0}

    @pytest.mark.parametrize("tags,expected", [
        ({"railway": "rail"}, "active"),
        ({"railway": "disused"}, "disused"),
        ({"railway": "abandoned"}, "abandoned"),
        ({"railway": "rail", "disused": "yes"}, "disused"),
        ({"railway": "rail", "disused:railway": "rail"}, "disused"),
        ({"railway": "rail", "abandoned:railway": "rail"}, "abandoned"),
    ])
    def test_rail_state(self, tags, expected):
        assert rail_state(tags) == expected

    @pytest.mark.parametrize("tags,expected", [
        ({"electrified": "contact_line"}, True),
        ({"electrified": "yes"}, True),
        ({"electrified": "no"}, False),
        ({}, False),
    ])
    def test_rail_electrified(self, tags, expected):
        assert rail_electrified(tags) == expected

    def test_build_world_emits_rails_with_flags(self):
        osm = _empty_osm()
        osm.rails = [
            {"coords": [(52.0, 17.0), (52.0, 17.001)],
             "tags": {"railway": "rail", "electrified": "contact_line", "usage": "main"}},
            {"coords": [(52.0, 17.0), (52.0, 17.001)],
             "tags": {"railway": "rail", "service": "siding"}},
            {"coords": [(52.0, 17.0), (52.0, 17.001)], "tags": {"railway": "abandoned"}},
        ]
        world = build_world(self.CFG, osm, np.zeros((2, 2)), 2, 2, 0.0)
        assert len(world["rails"]) == 3
        main, siding, gone = world["rails"]
        assert main["electrified"] is True and main["state"] == "active" and main["service"] is None
        assert siding["service"] == "siding" and siding["electrified"] is False
        assert gone["state"] == "abandoned"

    def test_build_world_emits_stations_and_platforms(self):
        osm = _empty_osm()
        osm.stations = [(52.0, 17.0, {"railway": "station", "name": "Mogilno"}),
                        (52.001, 17.0, {"railway": "halt", "name": "Foo"})]
        osm.platforms = [
            # closed ring → area
            {"coords": [(52.0, 17.0), (52.0, 17.0005), (52.0005, 17.0005), (52.0, 17.0)],
             "tags": {"railway": "platform"}},
            # open line
            {"coords": [(52.0, 17.0), (52.0, 17.0005)], "tags": {"railway": "platform"}},
        ]
        world = build_world(self.CFG, osm, np.zeros((2, 2)), 2, 2, 0.0)
        stations = world["stations"]
        assert stations[0]["name"] == "Mogilno" and stations[0]["halt"] is False
        assert stations[1]["halt"] is True
        assert world["platforms"][0]["area"] is True
        assert world["platforms"][1]["area"] is False

    def test_railway_collections_default_empty(self):
        world = build_world(self.CFG, _empty_osm(), np.zeros((2, 2)), 2, 2, 0.0)
        assert world["rails"] == [] and world["stations"] == [] and world["platforms"] == []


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

    def test_multipolygon_takes_first_ring(self):
        # Mogilno returned MULTIPOLYGON parcels that broke the old ((..)) slicer.
        resp = ("0\nSRID=4326;MULTIPOLYGON(((17.94 52.65,17.95 52.65,17.95 52.66,17.94 52.65)),"
                "((17.80 52.60,17.81 52.60,17.81 52.61,17.80 52.60)))|123_4.56")
        pid, ring = parse_uldk_polygon(resp)
        assert pid == "123_4.56"
        assert ring[0] == pytest.approx((52.65, 17.94))  # first ring, "lon lat" → (lat, lon)
        assert len(ring) == 4

    def test_polygon_with_hole_takes_outer_ring(self):
        resp = ("0\nSRID=4326;POLYGON((17.0 52.0,17.1 52.0,17.1 52.1,17.0 52.0),"
                "(17.04 52.04,17.06 52.04,17.06 52.06,17.04 52.04))|p")
        pid, ring = parse_uldk_polygon(resp)
        assert ring[0] == pytest.approx((52.0, 17.0))
        assert len(ring) == 4  # outer ring only, hole ignored


class TestSlugify:
    @pytest.mark.parametrize("name,expected", [
        ("Gorzkie Pole", "gorzkie-pole"),
        ("Łódź", "lodz"),            # stroke-L must survive (premap, not NFKD)
        ("Świętej Wandy", "swietej-wandy"),
        ("Żółć Ćma!", "zolc-cma"),
        ("  Multiple   Spaces  ", "multiple-spaces"),
        ("", "place"),               # never empty
        ("---", "place"),
    ])
    def test_slugify(self, name, expected):
        assert slugify(name) == expected


class TestCleanCommune:
    def test_splits_name_and_type(self):
        assert clean_commune("Pobiedziska-gmina miejsko-wiejska") == ("Pobiedziska", "miejsko-wiejska")
        assert clean_commune("Warszawa-gmina miejska") == ("Warszawa", "miejska")

    def test_plain_string_passes_through(self):
        assert clean_commune("Whatever") == ("Whatever", None)

    def test_none_and_empty(self):
        assert clean_commune(None) == (None, None)
        assert clean_commune("") == (None, None)


class TestCatalogMatch:
    LOCS = [
        {"name": "Jerzyn", "latitude": 52.4972, "longitude": 17.2255,
         "province": "wielkopolskie", "commune": "Pobiedziska-gmina miejsko-wiejska",
         "population": 0, "kind": "village"},
        {"name": "Warszawa", "latitude": 52.2319, "longitude": 21.0067,
         "province": "mazowieckie", "commune": "Warszawa-gmina miejska",
         "population": 1702139, "kind": "city"},
    ]

    def test_haversine_known_distance(self):
        # ~1 deg latitude ≈ 111.2 km.
        assert haversine_m(52.0, 17.0, 53.0, 17.0) == pytest.approx(111195, rel=0.01)

    def test_nearest_picks_closest(self):
        loc, d = nearest_locality(52.4858, 17.2135, self.LOCS)
        assert loc["name"] == "Jerzyn"
        assert d == pytest.approx(1506, rel=0.02)

    def test_nearest_empty_catalog(self):
        loc, d = nearest_locality(52.0, 17.0, [])
        assert loc is None
        assert d == float("inf")

    def test_exact_match_inherits_population(self):
        # Same name + ~0 m → the place *is* that locality.
        meta = enrich_place({"name": "Warszawa", "lat": 52.2319, "lon": 21.0067}, self.LOCS)
        assert meta["province"] == "mazowieckie"
        assert meta["population"] == 1702139
        assert meta["kind"] == "city"
        assert meta["communeName"] == "Warszawa"

    def test_name_match_at_distance_still_inherits(self):
        # Centering on Mogilno's train station (~270 m from the town centroid):
        # same name within the grouping radius → inherit population, not just group.
        meta = enrich_place({"name": "Mogilno", "lat": 52.65859, "lon": 17.94618}, [
            {"name": "Mogilno", "latitude": 52.6578, "longitude": 17.95,
             "province": "kujawsko-pomorskie", "commune": "Mogilno-gmina miejsko-wiejska",
             "population": 12465, "kind": "city"},
        ])
        assert meta["population"] == 12465
        assert meta["kind"] == "city"
        assert meta["communeName"] == "Mogilno"

    def test_nearby_borrows_grouping_only(self):
        # Custom pin (Gorzkie Pole) near Jerzyn: groups under it, but no population.
        meta = enrich_place({"name": "Gorzkie Pole", "lat": 52.4858, "lon": 17.2135}, self.LOCS)
        assert meta["province"] == "wielkopolskie"
        assert meta["communeName"] == "Pobiedziska"
        assert meta["population"] is None        # not inherited from Jerzyn
        assert meta["kind"] == "village"
        assert meta["matchedLocality"] == "Jerzyn"

    def test_no_catalog_leaves_grouping_blank(self):
        meta = enrich_place({"name": "Nowhere", "lat": 52.0, "lon": 17.0}, [])
        assert meta["province"] is None
        assert meta["commune"] is None
        assert meta["matchDistanceM"] is None


class TestLoadConfig:
    def _write(self, tmp_path, monkeypatch, payload):
        cfg = tmp_path / "config.json"
        cfg.write_text(json.dumps(payload), encoding="utf-8")
        monkeypatch.setattr(extract_world, "CONFIG_PATH", cfg)

    def test_places_list_applies_defaults_and_overrides(self, tmp_path, monkeypatch):
        self._write(tmp_path, monkeypatch, {
            "tile_size_meters": 1000, "fetch_parcels": True, "max_plot_area_m2": 1500,
            "places": [
                {"name": "Aville", "lat": 52.0, "lon": 17.0},
                {"name": "Btown", "lat": 51.5, "lon": 18.0, "size_meters": 1800},
            ],
        })
        cfg = load_config([])
        assert cfg["output"] is None
        a, b = cfg["places"]
        assert (a["slug"], a["size"], a["fetch_parcels"], a["max_plot_area"]) == ("aville", 1000.0, True, 1500.0)
        assert b["size"] == 1800.0  # per-place override

    def test_backward_compat_single_place(self, tmp_path, monkeypatch):
        self._write(tmp_path, monkeypatch, {
            "name": "Oldstyle", "lat": 52.0, "lon": 17.0, "size_meters": 1200,
        })
        cfg = load_config([])
        assert len(cfg["places"]) == 1
        assert cfg["places"][0]["slug"] == "oldstyle"
        assert cfg["places"][0]["size"] == 1200.0

    def test_place_filter_by_slug(self, tmp_path, monkeypatch):
        self._write(tmp_path, monkeypatch, {
            "places": [
                {"name": "Aville", "lat": 52.0, "lon": 17.0},
                {"name": "Btown", "lat": 51.5, "lon": 18.0},
            ],
        })
        cfg = load_config(["--place", "btown"])
        assert [p["slug"] for p in cfg["places"]] == ["btown"]

    def test_cli_adhoc_overrides_config(self, tmp_path, monkeypatch):
        self._write(tmp_path, monkeypatch, {"places": [{"name": "X", "lat": 1.0, "lon": 1.0}]})
        cfg = load_config(["--lat", "52.0", "--lon", "19.0", "--name", "Ad Hoc",
                           "--size", "1500", "--output", str(tmp_path / "w.json")])
        assert len(cfg["places"]) == 1
        assert cfg["places"][0]["slug"] == "ad-hoc"
        assert cfg["places"][0]["size"] == 1500.0
        assert cfg["output"] == tmp_path / "w.json"

    def test_force_flag_defaults_off(self, tmp_path, monkeypatch):
        self._write(tmp_path, monkeypatch, {"places": [{"name": "X", "lat": 1.0, "lon": 1.0}]})
        assert load_config([])["force"] is False
        assert load_config(["--force"])["force"] is True


class TestPlaceIsCurrent:
    """place_is_current decides whether `make extract` may skip a place."""

    def _place(self, slug="aville", lat=52.0, lon=17.0, size=1000.0):
        return {"slug": slug, "name": "Aville", "lat": lat, "lon": lon, "size": size}

    def _extract_to(self, tmp_path, monkeypatch, place, **meta_overrides):
        """Write a world.json + meta.json for `place` under a temp PLACES_DIR."""
        monkeypatch.setattr(extract_world, "PLACES_DIR", tmp_path)
        place_dir = tmp_path / place["slug"]
        place_dir.mkdir(parents=True)
        (place_dir / "world.json").write_text('{"buildings":[]}', encoding="utf-8")
        meta = {"slug": place["slug"], "lat": place["lat"], "lon": place["lon"],
                "sizeMeters": place["size"], **meta_overrides}
        (place_dir / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
        return place_dir

    def test_fully_extracted_and_matching_is_current(self, tmp_path, monkeypatch):
        place = self._place()
        self._extract_to(tmp_path, monkeypatch, place)
        assert place_is_current(place) is True

    def test_missing_place_dir_is_not_current(self, tmp_path, monkeypatch):
        monkeypatch.setattr(extract_world, "PLACES_DIR", tmp_path)
        assert place_is_current(self._place()) is False

    def test_missing_meta_is_not_current(self, tmp_path, monkeypatch):
        place = self._place()
        place_dir = self._extract_to(tmp_path, monkeypatch, place)
        (place_dir / "meta.json").unlink()
        assert place_is_current(place) is False

    def test_empty_world_is_not_current(self, tmp_path, monkeypatch):
        place = self._place()
        place_dir = self._extract_to(tmp_path, monkeypatch, place)
        (place_dir / "world.json").write_text("", encoding="utf-8")
        assert place_is_current(place) is False

    def test_corrupt_meta_is_not_current(self, tmp_path, monkeypatch):
        place = self._place()
        place_dir = self._extract_to(tmp_path, monkeypatch, place)
        (place_dir / "meta.json").write_text("{not json", encoding="utf-8")
        assert place_is_current(place) is False

    @pytest.mark.parametrize("changed", [
        {"lat": 52.5}, {"lon": 18.0}, {"size": 1800.0},
    ])
    def test_config_change_invalidates(self, tmp_path, monkeypatch, changed):
        # Extract one tile, then edit the place's center/size in config → stale.
        on_disk = self._place()
        self._extract_to(tmp_path, monkeypatch, on_disk)
        assert place_is_current({**on_disk, **changed}) is False


class TestMeta:
    def test_build_meta_carries_stats_and_grouping(self):
        place = {"slug": "x", "name": "X", "lat": 52.0, "lon": 17.0, "size": 1000.0}
        world = {"buildings": [{}, {}, {}]}
        enrichment = {
            "province": "wielkopolskie", "commune": "Pobiedziska-gmina miejsko-wiejska",
            "communeName": "Pobiedziska", "communeType": "miejsko-wiejska",
            "population": None, "kind": "village",
        }
        meta = build_meta(place, world, enrichment)
        assert meta["buildingCount"] == 3
        assert meta["areaM2"] == 1_000_000.0
        assert meta["province"] == "wielkopolskie"
        assert meta["communeName"] == "Pobiedziska"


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
