# Waterfall Charts (`waterfall`)

- `spec`: `{ type: "waterfall", x, y, beginning, ending?, valueFormat?, xLabel?, yLabel? }`.
- Connects a `beginning` total to an `ending` total via signed, non-overlapping deltas (`y`) that reconcile cleanly to the net change.
- For rate changes, bridge weighted percentage-point contributions rather than raw unweighted ratios.
