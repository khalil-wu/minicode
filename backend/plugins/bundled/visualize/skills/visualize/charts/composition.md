# Chart Composition, Summaries & Tables

- Wrap each chart in `<section id="..." data-viz-composition>` with `<div data-viz-container></div>` and `<script type="application/json" data-viz-chart>`.
- Set `showHeader: false` on `SingleChart` when surrounding markup already provides the visible title and subtitle.
- Add an exact-values `.table` (wrapped in `.table-responsive` when wide) or `<details>` disclosure only when exact numerators/denominators or accessible lookup rows are needed.
- Keep analytical prose concise (1–2 sentences) outside the chart container; never repeat every bar value in prose.
