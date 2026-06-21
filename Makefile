.PHONY: help install dev build build-demo test clean

# osm-world-viewer — library + demo
# The library lives in src/. The OSM Explorer demo lives in examples/osm-explorer/.
# Scenes come from the Miasteczko geo-extractor (Julia, separate repo) into
# ~/projects/llm/output/geo-extracts; examples/osm-explorer/public/data symlinks to it.

help:
	@echo "osm-world-viewer — targets"
	@echo ""
	@echo "  make install      — npm dependencies (root + workspaces)"
	@echo "  make dev          — start the OSM Explorer demo dev server"
	@echo "  make build        — typecheck + build the library"
	@echo "  make build-demo   — typecheck + build the demo"
	@echo "  make test         — vitest (library tests)"
	@echo "  make clean        — remove build output"
	@echo ""
	@echo "  Scenes come from the Miasteczko geo-extractor (Julia); the demo reads"
	@echo "  ~/projects/llm/output/geo-extracts via examples/osm-explorer/public/data symlink."

install:
	mise exec -- npm install

dev:
	mise exec -- npm run dev

build:
	mise exec -- npm run build

build-demo:
	mise exec -- npm run build:demo

test:
	mise exec -- npm test

clean:
	rm -rf dist examples/osm-explorer/dist
