/** Provenance source formatter for interactive visualization dashboards. */
export function formatDashboardSources(sources = []) {
  return (Array.isArray(sources) ? sources : [])
    .filter((s) => s && typeof s.label === "string" && s.label.trim())
    .map((s) => ({ id: String(s.id || s.label), label: s.label.trim(), url: typeof s.url === "string" ? s.url : null }));
}
