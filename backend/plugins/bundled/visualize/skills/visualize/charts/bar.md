# Bar Charts (`bar` / `horizontalBar` / `stackedBar` / `horizontalStackedBar` / `stackedBar100` / `horizontalStackedBar100`)

- Vertical bars put categories on `x` and numeric measure(s) on `y`; horizontal bars put categories on `y` and numeric measure(s) on `x` (prefer horizontal bars for long labels or >7 categories).
- Use `sortOrder: "original"|"ascending"|"descending"` to order categorical bars; preserve chronological order for time periods.
- Use `stackedBar` for additive part-to-whole totals and `stackedBar100` / `horizontalStackedBar100` for 100% normalized shares (never set `valueFormat` on normalized 100% specs).
- Keep grouped rate charts leaving unobserved pairs as `null` gaps while keeping measured zeros visible.
