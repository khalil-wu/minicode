/**
 * MiniCode Dashboard Layout Helper
 * Keeps responsive 1/2/3-column visualization grids cleanly reflowing from 320px to 1024px
 * without fixed widths or horizontal overflow.
 */
(function (root) {
  "use strict";

  function computeColumns(widthPx, maxColumns = 3) {
    const cap = Math.max(1, Math.min(4, Number(maxColumns) || 3));
    if (widthPx < 520) return 1;
    if (widthPx < 820) return Math.min(2, cap);
    return cap;
  }

  function applyDashboardLayout(gridEl, options = {}) {
    if (!gridEl) return () => {};
    const maxColumns = options.maxColumns ?? 3;
    const update = () => {
      const width = gridEl.getBoundingClientRect ? gridEl.getBoundingClientRect().width : 736;
      const cols = computeColumns(width || 736, maxColumns);
      gridEl.style.setProperty("--viz-dashboard-cols", String(cols));
      gridEl.dataset.columns = String(cols);
    };
    update();
    if (typeof root.ResizeObserver === "function") {
      const observer = new root.ResizeObserver(update);
      observer.observe(gridEl);
      return () => observer.disconnect();
    }
    return () => {};
  }

  root.MiniCodeDashboardLayout = Object.freeze({ computeColumns, applyDashboardLayout });
})(typeof globalThis !== "undefined" ? globalThis : window);
