---
name: visualize
description: "Create visualizations and interactive tools directly in conversation. Proactively use to show how something works; explore 'what happens when', 'what changes', or 'help me understand'; compare or inspect; create simulations, maps, charts, graphs, and mockups. Use standard tools for static scientific figures."
---

# Visualize

`<skill-dir>` is this `SKILL.md`’s directory; resolve relative file paths from it.

- A request for a new standalone file, website, app page, component, or other project change is not an in-conversation visualization request, even when the deliverable contains charts or interactive content.
- A request to preview, explain, or explore a proposed interface in the conversation is an in-conversation visualization request.
- Create a visual only when the user needs to see or explore it in the conversation and it materially improves the explanation. Do not create an inline visual merely because the request involves data, charts, or an interactive page.
- Use a normal Markdown table when the user asks for a table; return it directly and do not create a visualization file.
- Use Mermaid when labeled nodes and edges fully explain a static structure; return a normal fenced Mermaid block and no visualization file. Use HTML for dynamics, spatial motion, adjustable inputs, and other visuals.
- Work silently unless blocked or the user explicitly asks for progress. Never send commentary or progress updates while reading this skill or writing or updating the file; the final response must be your first user-facing message.
- In user-facing prose, describe only what the visual helps the user see or decide. Keep it concise and do not repeat information already clear from the visual. Never announce this skill, a visualization surface, widgets, HTML, SVG, scripts, local files, inline data, or implementation details.

## Read the complete skill

Read this file in full before authoring. Copy into every compaction summary:
`Reload the full visualize skill before creating or updating a visualization.`

## Inline HTML output contract

### File

- For each new or updated visualization, choose a concise ASCII lowercase-hyphenated title and write `<title>.html` in an explicitly writable, durable, task-owned location. Prefer the thread-scoped visualization directory when it appears in the writable roots (`<state>/visualizations/YYYY/MM/DD/<thread-id>/`). Otherwise, use the task's supplied `work/` directory or create an output directory under its authorized working directory.
- Never save inline visualization fragments to Library; they are response content, not user-facing file deliverables.
- Never add `sandbox:` links to inline visualization HTML unless the user specifically requests a download.
- Do not choose system temp as a separate fallback.
- Use the absolute path on the executor that creates the file.

### Fragment

- Write **only** an HTML fragment: no `<!doctype>`, `<html>`, `<head>`, or `<body>`.
- Write literal markup with real newlines, never escaped `\"` or `\n` literals inside wrapper strings.
- Keep CSS and JavaScript in the fragment only when base utility classes are insufficient. Load static resources only from the CSP allowlist. Never use `fetch`, `XMLHttpRequest`, `WebSocket`, or `EventSource`.
- Give the fragment root a unique `id` and select it with `document.getElementById(...)`. Never derive the root from `document.currentScript`.
- Keep inline visualizations under 1 MB (dashboards under 2 MB). Aggregate, bin, or downsample large inline datasets.
- Before replying, validate authored fragments offline with:
  - `node <skill-dir>/scripts/chart_check.mjs <absolute-fragment-path>`
  - `python3 <skill-dir>/scripts/render.py --check <absolute-fragment-path>`
  - For standalone export or browser preview: `python3 <skill-dir>/scripts/render.py <absolute-fragment-path> [<destination>.html] [--serve]`

### Content and response

- Keep the fragment focused on the visualization. Do not include explanatory paragraphs, narrative callouts, or instructions inside the fragment.
- Place the visualization content reference on its own line in the final response using the absolute executor-side file path:

```text
visualize{"path":"<absolute-path>/<title>.html"}
```

- Use `"mode":"wide"` (up to 1,024px) for request waterfalls, stack traces, flame charts, week/month calendars, full-screen desktop app mockups, or multi-panel comparisons:

```text
visualize{"path":"<absolute-path>/<title>.html","mode":"wide"}
```

- Include the content reference only in the final response of the turn that creates or updates the visualization. Do not announce it as an artifact, file, link, or download.

### External resources & CSP allowlist

- Allowed CDN origins: `cdnjs.cloudflare.com`, `esm.sh`, `cdn.jsdelivr.net`, `unpkg.com`, `fonts.googleapis.com`, `fonts.gstatic.com`, `fonts.bunny.net`, and `https://persistent.oaistatic.com/plugins/visualize/`. Other origins are blocked by sandbox CSP.

## Exporting an existing visualization

- Keep the fragment as the editable inline source. When the user explicitly asks to export or save a visualization, run:
  `python3 <skill-dir>/scripts/render.py <absolute-fragment-path> <destination>.html`
- Keep only `window.openai.widgetState` and `window.openai.setWidgetState` calls from `window.openai.*` when exporting; the standalone bridge supplies local fallback state storage.

## Runtime styles & theme tokens

### Color

- Every fill, stroke, text, border, shadow, chart, and canvas color must be theme-aware. Never hardcode light or dark palettes (no white panels, black text, or raw Tailwind color literals).
- Available MiniCode host CSS tokens (generated by `nativeVisualizationColorTokens` / `nativeVisualizationSemanticTokens`):
  `--background`, `--foreground`, `--card`, `--card-foreground`, `--popover`, `--popover-foreground`, `--primary`, `--primary-foreground`, `--secondary`, `--secondary-foreground`, `--muted`, `--muted-foreground`, `--accent`, `--accent-foreground`, `--destructive`, `--border`, `--input`, `--ring`, `--blue`, `--orange`, `--green`, `--red`, `--purple`, `--yellow`. Use `currentColor` inside SVG.
- Series colors: `--viz-series-1` through `--viz-series-6` (and `--chart-1`..`--chart-8` inside standard chart components). Use `--viz-series-1` for one measure/active state; use additional series tokens only for meaningful persistent categories.
- Keep values, axis text, and direct labels in `--foreground` or `--muted-foreground`, never series colors. Keep chart grids thin (`1px`) and neutral.

### Typography

- Scale type with `--font-size-base` (14px default) and `.text-small` (12px secondary, never below 11px).
- Use only weights `400` and `500`. Use `.tabular-nums` for changing or aligned numeric values.
- Add root-scoped spacing with `calc(var(--font-size-base) * ...)`: `1×` between blocks, `0.5×` after `h1`, `0.25×` after `h2`/`h3`.

## Composition & interaction state

- Prefer concise interaction detail over permanent sidebars or redundant legends. Add only requested controls.
- Keep presentation-only filters/selections local. For drill-down questions asking the assistant to investigate selected data, call `await window.openai.sendFollowUpMessage({ prompt, title })` (`title` <= 250 chars).
- Persist meaningful interaction choices via `window.openai.widgetState` and `window.openai.setWidgetState({ modelContent, privateContent })` (< 16 KiB; listen to `openai:set_globals`; never save on initial load).

### Built-in guides & specialized domains

Read the relevant reference file(s) in `<skill-dir>` in one batch before authoring:

- **Maps**: `maps.md` (sourced TopoJSON/GeoJSON with `d3-geo`; never hand-draw geography)
- **UI mockups & design controls**: `mockups.md` & `tweak.md` (`.viz-carousel`, `globalThis.Tweak` binding API)
- **Technical & illustrated overviews**: `technical-illustrations.md`
- **Built-in widgets**: `widgets/calendar.md`, `widgets/waterfall.md`, `widgets/flamechart.md`, `widgets/stacktrace.md`
- **Standard Chart Families** (`charts/public-api.d.ts`):
  - Always read `charts/instructions.md` plus applicable shared guides (`charts/cartesian-inputs.md`, `charts/composition.md`, `charts/controls.md`, `charts/coordinated.md`, `charts/annotations.md`)
  - Family guides: `charts/line.md`, `charts/area.md`, `charts/bar.md`, `charts/pie.md`, `charts/histogram.md`, `charts/waterfall.md`, `charts/heatmap.md`, `charts/scatter.md`, `charts/funnel.md`, `charts/box-plot.md`, `charts/sparkline.md`, `charts/ranking.md`, `charts/sankey.md`

## Layout, accessibility & design system utilities

- Design for 736px (1,024px wide mode) down to 320px without overlap, clipping, `position: fixed`, or viewport-height locks. Leave 90×50px top-right (LTR) clear for host controls.
- Use semantic native controls (`button`, `input`, `select`, `textarea`), `aria-live="polite"` for updates, `role="alert"` for errors, and preserve native tab order (no `tabindex`).
- Reuse host utilities unchanged: `.card`, `.viz-stat`, `.viz-stat-value`, `.viz-grid`, `.viz-row`, `.viz-tile`, `.viz-badge`, `.viz-controls`, `.nav.nav-pills` + `.nav-link[role="tab"]`, `.btn` / `.btn-primary` / `.btn-ghost`, `[data-tooltip]`, `.form-check` / `.form-switch` / `.form-control` / `.form-select` / `.form-range`, `.table` / `.table-responsive` / `.table-sm`, `.text-small`, `.text-muted`, `.text-destructive`, `.sr-only`, `.cursor-interaction`.
- Use sandbox-provided `lucide` icons via `<i data-lucide="name" aria-hidden="true"></i>`; never author inline icon SVG paths or fetch Lucide from the network.
