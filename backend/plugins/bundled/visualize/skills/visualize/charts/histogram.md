# Histograms (`histogram`)

- **Raw input**: `{ type: "histogram", input: "raw", x: "latency_ms", xLabel: "Latency (ms)", showValues?, showLegend? }` — runtime bins raw numeric observations automatically.
- **Binned input**: `{ type: "histogram", input: "binned", x: { lower: "min", upper: "max", label: "Latency (ms)" }, y: "count", binLayout?: "equal"|"proportional", statistic?: "count"|"frequency"|"density" }`.
- `valueFormat` is not supported on `histogram`.
