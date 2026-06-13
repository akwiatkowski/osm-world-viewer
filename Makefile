.PHONY: help install extract extract-force dev build test clean

# Generated worlds + manifest live here; web/public/data symlinks to it.
OUTPUT_DIR := $(HOME)/projects/llm/output/osm-explorer-2

help:
	@echo "OSM Explorer 2 — targets"
	@echo ""
	@echo "  make install   — Python venv + npm dependencies"
	@echo "  make extract   — build places in config.json into $(OUTPUT_DIR)/places/ (skips already-extracted)"
	@echo "  make extract-force — re-extract every place, ignoring existing output"
	@echo "  make dev       — start the Vite dev server"
	@echo "  make build     — typecheck + production build"
	@echo "  make test      — pytest (extractor) + vitest (geometry)"
	@echo "  make clean     — remove caches, generated worlds + manifest, build output"
	@echo ""

install:
	cd tools && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
	cd web && mise exec -- npm install

extract:
	cd tools && .venv/bin/python extract_world.py

extract-force:
	cd tools && .venv/bin/python extract_world.py --force

dev:
	cd web && mise exec -- npm run dev

build:
	cd web && mise exec -- npm run build

test:
	cd tools && .venv/bin/python -m pytest test_extract.py -q
	cd web && mise exec -- npm test

clean:
	rm -rf cache/* web/dist
	rm -rf "$(OUTPUT_DIR)/places" "$(OUTPUT_DIR)/manifest.json"
	rm -rf web/public/world.json web/public/tiles
