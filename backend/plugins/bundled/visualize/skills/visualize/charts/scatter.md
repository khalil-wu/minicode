# Scatter Plots (`scatter`)

- `spec`: `{ type: "scatter", x, y, series?, fit?: "linear"|"quadratic", xScale?: "linear"|"log", yScale?: "linear"|"log", xDomain?, yDomain?, startAtZero?, colors?, valueFormat?, referenceLines?, referenceBands?, annotations?, uncertainty?, xLabel?, yLabel? }`.
- `fit` computes least-squares trendlines in original coordinates per series.
- Reference lines/bands/annotations/uncertainty apply when `series` is omitted.
