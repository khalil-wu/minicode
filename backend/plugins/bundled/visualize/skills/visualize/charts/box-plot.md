# Box Plot (`boxPlot`)

- `spec`: `{ type: "boxPlot", x, y, yAxisPosition?, whiskers?: "tukey"|"minMax"|{ percentiles: [low, high] }, xLabel?, yLabel? }`.
- Supply raw numeric observations in `rows` (or pre-aggregated summaries matching the schema); keep outliers visible and units explicit on `yLabel`.
- `valueFormat` is not supported on `boxPlot`; format units clearly in axis labels and titles.
