# Funnel Charts (`funnel`)

- `spec`: `{ type: "funnel", category, value, valueFormat? }`.
- Order stages sequentially from top of funnel to final conversion stage; values must be non-negative finite numbers representing stage counts.
- Preserve exact stage counts in `rows`; stage-to-stage conversion percentages are computed automatically by the chart renderer.
