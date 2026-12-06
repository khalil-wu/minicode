# Cartesian Inputs, Ordering & Missing Values

- **Wide form**: `{ x: "month", y: ["revenue", "cost"] }` — each tuple column is a separate measure.
- **Long form**: `{ x: "month", y: "amount", series: "segment" }` — one numeric measure partitioned by `series`.
- Bind exact case-sensitive column names; never pass computed expressions as field names.
- Missing observations use JSON `null` (rendered as gaps where appropriate); never substitute `0` for unknown values.
- Keep calendar years formatted as whole years without digit separators (e.g., `2025`).
