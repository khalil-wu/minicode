# Interactive Chart Controls

- Place `.viz-controls` outside `<div data-viz-container>` so mounting/updating charts never destroys user focus or control DOM.
- Use native `.form-select`, `.form-range`, `.form-check`, or `.nav.nav-pills` buttons; initialize defaults before first mount.
- On control change, build a fresh complete `ChartConfig` envelope and assign `chart.config = nextConfig` (never mutate `chart.config.rows` in place).
- Recompute derived rates/numerators/denominators together whenever filters change.
