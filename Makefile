.PHONY: help install dev build test clean

# Scenes are produced by the Miasteczko geo-extractor (Julia, separate repo)
# into ~/projects/llm/output/geo-extracts; web/public/data symlinks to it.
# See README "How it works". This project no longer extracts data itself.

help:
	@echo "OSM Explorer 2 — targets"
	@echo ""
	@echo "  make install   — npm dependencies"
	@echo "  make dev       — start the Vite dev server"
	@echo "  make build     — typecheck + production build"
	@echo "  make test      — vitest (geometry/winding/ribbons)"
	@echo "  make clean     — remove build output"
	@echo ""
	@echo "  Scenes come from the Miasteczko geo-extractor (Julia); this app only"
	@echo "  reads ~/projects/llm/output/geo-extracts via the web/public/data symlink."

install:
	cd web && mise exec -- npm install

dev:
	cd web && mise exec -- npm run dev

build:
	cd web && mise exec -- npm run build

test:
	cd web && mise exec -- npm test

clean:
	rm -rf web/dist
