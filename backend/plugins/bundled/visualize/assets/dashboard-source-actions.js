/**
 * MiniCode Dashboard Source Actions Helper
 * Renders provenance citations and optional follow-up drilldown triggers for dashboards.
 */
(function (root) {
  "use strict";

  function bindDashboardSourceActions(rootEl, sources = []) {
    if (!rootEl) return;
    const list = Array.isArray(sources) ? sources : [];
    const bar = rootEl.querySelector("[data-viz-sources]") || rootEl;
    bar.setAttribute("data-source-count", String(list.length));
    for (const btn of rootEl.querySelectorAll("[data-viz-followup]")) {
      if (btn.dataset.vizFollowupBound === "true") continue;
      btn.dataset.vizFollowupBound = "true";
      btn.addEventListener("click", () => {
        const prompt = btn.getAttribute("data-viz-followup") || "";
        const title = btn.getAttribute("data-viz-followup-title") || undefined;
        if (!prompt.trim()) return;
        const host = root.openai;
        if (host && typeof host.sendFollowUpMessage === "function") {
          void host.sendFollowUpMessage({ prompt, ...(title ? { title: title.slice(0, 250) } : {}) });
        }
      });
    }
  }

  root.MiniCodeDashboardSourceActions = Object.freeze({ bindDashboardSourceActions });
})(typeof globalThis !== "undefined" ? globalThis : window);
