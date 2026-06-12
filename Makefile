.PHONY: help install extract dev build test clean

help:
	@echo "OSM Explorer 2 — targets"
	@echo ""
	@echo "  make install   — Python venv + npm dependencies"
	@echo "  make extract   — generate web/public/world.json from config.json"
	@echo "  make dev       — start the Vite dev server"
	@echo "  make build     — typecheck + production build"
	@echo "  make test      — pytest (extractor) + vitest (geometry)"
	@echo "  make clean     — remove caches and generated world"
	@echo ""

install:
	cd tools && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
	cd web && mise exec -- npm install

extract:
	cd tools && .venv/bin/python extract_world.py

dev:
	cd web && mise exec -- npm run dev

build:
	cd web && mise exec -- npm run build

test:
	cd tools && .venv/bin/python -m pytest test_extract.py -q
	cd web && mise exec -- npm test

clean:
	rm -rf cache/* web/public/world.json web/dist
