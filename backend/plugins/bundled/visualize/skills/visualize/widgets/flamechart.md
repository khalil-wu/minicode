# Flame Chart Widget (`widgets/flamechart.md`)

- Always use `"mode":"wide"` for sampled CPU or execution-stack flame charts.
- Render call frames proportionally to inclusive time/samples with click-to-zoom, breadcrumb reset, and `[data-tooltip]` showing function name, self time, total time, and percentage of root.
- Keep frame labels legible (>= 11px) and clip cleanly inside frame bounds without overflow.
