# Chart Annotations, Reference Lines, Bands & Uncertainty

- `referenceLines`: array of `{ axis: "y"|"x", value, label }` (for `line` charts, X-axis also supports `{ axis: "x", between: [a, b], fraction?, label }`).
- `referenceBands`: array of `{ axis, from, to, label }` shading target or threshold intervals.
- `annotations`: point callouts `{ kind: "point", id, field, label, at }` or `{ ..., rowId }` when `spec.rowId` identifies rows.
- `uncertainty`: `{ lower, upper, style: "bars"|"band", label? }` — plot point estimates by default unless precision intervals are requested or threshold-critical.
- Supported on single-measure `line`, `area`, `bar`, `horizontalBar`, and ungrouped `scatter` specs.
