# Coordinated Views & Persisted Interaction State

- Keep shared selection/filter state in a single local state object and propagate updates to every mounted chart (`chart.config = ...`) and readout element (`aria-live="polite"`).
- Keep category-to-color mappings stable across filter states via explicit `spec.colors`.
- Persist meaningful user selections with `window.openai?.setWidgetState({ modelContent, privateContent }).catch(() => {})` (< 16 KiB) and restore from `window.openai?.widgetState` + `openai:set_globals` events; never persist on initial load.
