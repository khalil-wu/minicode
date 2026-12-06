# UI Mockups

- Keep mockups inspectable, semantic, and interactive rather than fake screenshots.
- Match the target product's aesthetic inside the mockup stage while keeping outer chrome unframed and responsive across 320px–1024px.
- Use `.viz-carousel` (see `tweak.md`) when presenting multiple distinct layout/interaction directions (`data-variant="Minimal"`, `data-variant="Editorial"`, etc.) with equal stage height so navigation stays stationary.
- Use `globalThis.Tweak` (see `tweak.md`) to expose live design controls (sliders, colors, toggles, selects) without building custom floating inspector chrome.
- Keep first render immediately useful with realistic domain copy, keyboard-accessible controls, and local presentation state.
