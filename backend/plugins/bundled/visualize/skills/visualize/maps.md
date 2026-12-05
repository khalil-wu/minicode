# Maps

- Let the map dominate the composition. Use at most one compact selection/detail area and only requested controls.
- Always project published GeoJSON/TopoJSON and sourced longitude/latitude with `d3-geo`; never hard-code or hand-draw geographic outlines. Use schematic maps only when explicitly asked.
- For world countries, import `https://esm.sh/@d3-maps/atlas@1.0.0/world/countries/countries-110m` and convert with `topojson-client@3.1.0` (`feature(world, world.objects.features).features`). Join input ISO3 directly to `feature.properties.id`.
- For US states or counties, use `https://cdn.jsdelivr.net/npm/us-atlas@3/counties-10m.json/+esm`.
- Ensure geographic legibility: show full city/region context behind points or partial choropleths, frame locations with modest padding, and verify projections offline before replying.
