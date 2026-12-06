# Area & Stacked Area Charts (`area` / `stackedArea`)

- Use `type: "area"` for continuous magnitude over ordered X (supports `y` single/wide tuple or `series`, `yScale: "linear"|"log"`, `referenceLines`, `referenceBands`, `annotations`, `tooltipFields`).
- Use `type: "stackedArea"` for part-to-whole composition over time (`x`, `y` wide tuple or `y`+`series`).
- Keep `startAtZero: true` for filled areas so area proportions remain visually honest; represent unobserved periods with `null` rather than interpolated zeros.
