/**
 * MiniCode Dashboard Annotations Layer
 * Renders accessible point & range annotations inside visualization dashboards
 * and forwards user review notes back to the host conversation via `window.openai.sendFollowUpMessage`.
 */
(function (root) {
  "use strict";

  function escapeText(value) {
    return String(value ?? "");
  }

  function createAnnotationController(container, options = {}) {
    if (!container) throw new TypeError("createAnnotationController requires a container element");
    const items = [];
    const onChange = typeof options.onChange === "function" ? options.onChange : () => {};

    function add(annotation) {
      const entry = {
        id: String(annotation?.id || `ann-${Date.now().toString(36)}-${items.length + 1}`),
        target: escapeText(annotation?.target || ""),
        label: escapeText(annotation?.label || ""),
        note: escapeText(annotation?.note || ""),
        resolved: Boolean(annotation?.resolved),
      };
      items.push(entry);
      render();
      onChange([...items]);
      return entry;
    }

    function resolve(id, resolved = true) {
      const found = items.find((item) => item.id === id);
      if (!found) return false;
      found.resolved = Boolean(resolved);
      render();
      onChange([...items]);
      return true;
    }

    function sendToChat(id) {
      const found = items.find((item) => item.id === id);
      if (!found) return Promise.resolve(false);
      const host = root.openai;
      if (host && typeof host.sendFollowUpMessage === "function") {
        return host
          .sendFollowUpMessage({
            title: `Investigate ${found.label || found.target || "annotation"}`,
            prompt: `Explain and investigate the annotated visual point (${found.target || found.label}): ${found.note || found.label}`,
          })
          .then(() => true)
          .catch(() => false);
      }
      return Promise.resolve(false);
    }

    function render() {
      let list = container.querySelector("[data-viz-annotations-list]");
      if (!list) {
        list = container.ownerDocument.createElement("ul");
        list.setAttribute("data-viz-annotations-list", "");
        list.className = "viz-annotations-list";
        list.setAttribute("aria-live", "polite");
        container.appendChild(list);
      }
      list.textContent = "";
      for (const entry of items) {
        const li = container.ownerDocument.createElement("li");
        li.dataset.annotationId = entry.id;
        if (entry.resolved) li.dataset.resolved = "true";
        const label = container.ownerDocument.createElement("strong");
        label.textContent = entry.label || entry.target;
        li.appendChild(label);
        if (entry.note) {
          const span = container.ownerDocument.createElement("span");
          span.className = "text-muted";
          span.textContent = ` — ${entry.note}`;
          li.appendChild(span);
        }
        list.appendChild(li);
      }
    }

    return Object.freeze({ add, resolve, sendToChat, list: () => [...items], render });
  }

  root.MiniCodeDashboardAnnotations = Object.freeze({ createAnnotationController });
})(typeof globalThis !== "undefined" ? globalThis : window);
