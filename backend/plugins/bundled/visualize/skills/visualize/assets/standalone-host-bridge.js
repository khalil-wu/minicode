/**
 * Standalone fallback bridge for `window.openai` (`widgetState`, `setWidgetState`, `sendFollowUpMessage`).
 */
(function (root) {
  "use strict";
  const STORAGE_KEY = "minicode.visualize.widgetState";
  let state = null;
  try {
    const raw = root.localStorage?.getItem(STORAGE_KEY);
    if (raw) state = JSON.parse(raw);
  } catch { /* ignore storage restrictions */ }

  if (!root.openai) {
    root.openai = {
      get widgetState() { return state; },
      async setWidgetState(next) {
        const snapshot = next && typeof next === "object"
          ? { modelContent: next.modelContent ?? null, privateContent: next.privateContent ?? null }
          : null;
        const encoded = JSON.stringify(snapshot);
        if (encoded && encoded.length > 16384) {
          throw new Error("widgetState snapshot exceeds 16 KiB limit");
        }
        state = snapshot;
        try { root.localStorage?.setItem(STORAGE_KEY, encoded); } catch { /* ignore */ }
        if (typeof root.dispatchEvent === "function" && typeof root.CustomEvent === "function") {
          root.dispatchEvent(new root.CustomEvent("openai:set_globals", { detail: { globals: { widgetState: state } } }));
        }
      },
      async sendFollowUpMessage() {
        return undefined;
      },
    };
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
