# UI Mockup Variants & Design Controls (`Tweak`)

## Variant Carousel (`.viz-carousel`)

- Present one complete design at a time inside `.viz-carousel` with `aria-label` and direct children tagged `data-variant="<Short Name>"` (no numeric prefixes). Start with the first variant visible and mark others `hidden`.
- Do not author custom carousel navigation JS or CSS; the visualization host runtime supplies previous/next navigation, count, and picker while preserving each variant's DOM state.

```html
<div class="viz-carousel" aria-label="Layout variants">
  <section data-variant="Compact" aria-label="Compact layout">...</section>
  <section data-variant="Editorial" aria-label="Editorial layout" hidden>...</section>
</div>
```

## Design Controls (`globalThis.Tweak`)

- Render the initial mockup state first, then guard `if (globalThis.Tweak)` so standalone HTML continues to work cleanly when the host panel is absent:

```js
const state = { radius: 14, accent: "#0169cc", compact: false, density: "comfortable" };
const root = document.getElementById("mockup-stage");
function render() {
  root.style.borderRadius = `${state.radius}px`;
  root.style.setProperty("--stage-accent", state.accent);
  root.dataset.compact = String(state.compact);
  root.dataset.density = state.density;
}
render();
if (globalThis.Tweak) {
  const tweak = new Tweak({ container: root, onChange: render });
  tweak.addSlider(state, "radius", { label: "Corner radius", min: 0, max: 32, unit: "px" });
  tweak.addColorPicker(state, "accent", { label: "Accent", reference: "--stage-accent" });
  tweak.addToggle(state, "compact", { label: "Compact mode" });
  tweak.addSelect(state, "density", { label: "Density", options: ["compact", "comfortable", "spacious"] });
}
```

- Limits: up to 12 controls per component and up to 12 options per select. `onChange` must be a deterministic local render function. Call `tweak.dispose()` only when unmounting a component dynamically.
