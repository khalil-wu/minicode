# Heatmaps (`heatmap`)

- `spec`: `{ type: "heatmap", x, y, value, xOrder?, yOrder?, colorDomain?, hideMissingCells?, showValues?, missingValues?: "gap", tooltipFields?, valueFormat?, xLabel?, yLabel? }`.
- Provide `xOrder`/`yOrder` whenever categorical axes have natural non-alphabetical order (days of week, hours, cohorts).
- Use `missingValues: "gap"` when missing pairs are unobserved rather than zero, and include count fields in `tooltipFields` for rate heatmaps.
