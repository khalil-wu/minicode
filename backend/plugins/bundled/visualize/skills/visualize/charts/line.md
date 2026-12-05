# Line Charts (`line`)

- `spec`: `{ type: "line", x, y, series?, xScale?: "linear"|"log", yScale?: "linear"|"log", xDomain?, yDomain?, startAtZero?, showValues?, showLegend?, colors?, valueFormat?, referenceLines?, referenceBands?, annotations?, uncertainty?, tooltipFields? }`.
- Keep time axes proportional when observations are unevenly spaced; use `null` for missing intervals.
- Prefer direct labeling or <= 5 distinct series; use `uncertainty` (`bars` or `band`) only when confidence intervals are explicitly relevant.
