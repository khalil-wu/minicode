# Stack Trace Widget (`widgets/stacktrace.md`)

- Always use `"mode":"wide"` for multi-frame error stack traces.
- Highlight in-app frames over third-party/runtime frames, allow toggling vendor frames, and display file path, line/column, symbol name, and optional code snippet context cleanly in `<code>` / `<pre><code>`.
