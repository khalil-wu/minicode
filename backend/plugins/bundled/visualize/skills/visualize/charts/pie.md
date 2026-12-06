# Pie & Donut Charts (`pie`)

- `spec`: `{ type: "pie", category, value, innerRadius?, showValues?, showLegend?, colors?, valueFormat?, centerValue?, centerLabel? }`.
- Set `innerRadius: 0` for a solid pie or omit for the default donut (`54/82` ratio); optionally pair donut with `centerValue` and `centerLabel`.
- Keep categories concise (<= 6 slices; group small tail categories into `"Other"` only when preserving exact total). Use bars instead when precise magnitude comparison matters more than share.
