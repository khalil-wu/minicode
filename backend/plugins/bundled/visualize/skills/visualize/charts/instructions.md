# Standard Chart Interface

Read this file, the target chart family guide, and applicable shared guides in one batch.

## Runtime & Canonical Mounting

```yaml
chart_base_url: "https://persistent.oaistatic.com/plugins/visualize/charts/1.8.14"
```

Use `<section id="..." data-viz-composition>`, an owned `<div data-viz-container></div>`, and `<script type="application/json" data-viz-chart>` holding strict JSON matching `public-api.d.ts`:

```html
<section id="monthly-usage" data-viz-composition>
  <div data-viz-container></div>
  <script type="application/json" data-viz-chart>
    {
      "id": "monthly-usage",
      "title": "Monthly usage (GB)",
      "spec": { "type": "area", "x": "month", "y": "usage", "yLabel": "GB" },
      "columns": ["month", "usage"],
      "rows": [["Jan", 12], ["Feb", 18], ["Mar", 31]]
    }
  </script>
</section>
<script type="module">
  import { mountChart } from "https://persistent.oaistatic.com/plugins/visualize/charts/1.8.14/element.js";
  const root = document.getElementById("monthly-usage");
  const config = JSON.parse(root.querySelector("[data-viz-chart]").textContent);
  mountChart(root.querySelector("[data-viz-container]"), config);
</script>
```

## Validation & Limits

- Run `node <skill-dir>/scripts/chart_check.mjs <fragment.html>` before replying.
- Limits: <= 2,000 rows/chart, <= 1 MB inline HTML (<= 2 MB dashboard), IDs/titles non-empty <= 1,000 chars, height in `120..800` px (default `280`).
- Column names must be non-empty, unique, and must not be `__proto__`, `constructor`, or `prototype`. Tuple rows must match `columns.length`; numbers must be finite (`null` for missing observations).
- Comparisons: `{ "charts": [c1, c2] }` or 3 charts with distinct IDs and no extra wrapper keys.
- Escape `<` inside inline JSON scripts as `\u003c`.
- Assign a fresh full envelope to `chart.config` on updates; mutating nested properties in place does not re-render.
