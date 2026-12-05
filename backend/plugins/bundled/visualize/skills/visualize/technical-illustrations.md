# Technical Illustrations & Architectural Overviews

- Use clean vector SVG geometry sized dynamically to its container (`width: 100%`, responsive `viewBox` with legible >= 11px text).
- Keep structural outlines `1px`–`1.5px` in `--border` / `--muted-foreground`; reserve `--viz-series-1..6` soft low-opacity fills for distinct subsystems or data-flow phases.
- Set `fill="none"` explicitly on open `<path>` and `<polyline>` connectors so SVG never auto-closes stroke paths into filled triangles.
- Set `pointer-events="none"` on decorative backgrounds, guide rails, and leader lines so interactive nodes and `[data-tooltip]` targets remain cleanly clickable and focusable.
- For before/after state changes or multi-step screen walkthroughs, render connected compact stages in sequence and highlight only the changed field or active transition.
- Pair every visual indicator with text labels or distinct marker shapes so meaning never depends solely on color.
