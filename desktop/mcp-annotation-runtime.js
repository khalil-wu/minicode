"use strict";

/**
 * Self-contained MCP App sandbox annotation runtime injected via CDP
 * Runtime.addBinding + Page.addScriptToEvaluateOnNewDocument (Codex parity:
 * mcp-annotation-runtime.js + early-bootstrap-916 @2856953-2857600).
 */

const MCP_ANNOTATION_BINDING_NAME = "__minicodeMcpAnnotationBridge";
const MCP_ANNOTATION_WORLD_NAME = "minicode-mcp-annotation-isolated-world";
const SITE_AUTH_WINDOW_MS = 5000;

function buildMcpAnnotationRuntimeScript({
  bindingName = MCP_ANNOTATION_BINDING_NAME,
  authWindowMs = SITE_AUTH_WINDOW_MS,
} = {}) {
  return `(() => {
  if (globalThis.__minicodeMcpAnnotationInstalled) return;
  globalThis.__minicodeMcpAnnotationInstalled = true;
  const BINDING = ${JSON.stringify(bindingName)};
  const AUTH_WINDOW_MS = ${Math.max(500, Number(authWindowMs) || SITE_AUTH_WINDOW_MS)};
  let lastActivationAt = 0;
  let mode = "off";
  let overlayHost = null;
  let shadowRoot = null;
  let highlightBox = null;
  let markersLayer = null;
  let markers = [];
  let markersVisible = true;
  let screenshotHidden = false;

  const noteActivation = () => { lastActivationAt = Date.now(); };
  const authorizeSiteRequest = () => (Date.now() - lastActivationAt) <= AUTH_WINDOW_MS;

  const sendToHost = (payload) => {
    try {
      const fn = globalThis[BINDING];
      if (typeof fn === "function") fn(JSON.stringify(payload));
    } catch {}
  };

  const cssSelectorFor = (el) => {
    if (!el || !(el instanceof Element)) return "";
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur instanceof Element && cur !== document.documentElement && depth < 6) {
      let part = cur.tagName.toLowerCase();
      if (cur.classList && cur.classList.length > 0) {
        part += "." + Array.from(cur.classList).slice(0, 2).map((c) => CSS.escape(c)).join(".");
      }
      const parent = cur.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((s) => s.tagName === cur.tagName);
        if (siblings.length > 1) part += ":nth-of-type(" + (siblings.indexOf(cur) + 1) + ")";
      }
      parts.unshift(part);
      cur = parent;
      depth++;
    }
    return parts.join(" > ");
  };

  const readAnnotationMetadata = (el) => {
    let cur = el instanceof Element ? el : null;
    while (cur) {
      const raw = cur.getAttribute("oai-annotation-metadata");
      if (raw) {
        try { return JSON.parse(raw); } catch { return { raw }; }
      }
      cur = cur.parentElement;
    }
    return null;
  };

  const ensureOverlay = () => {
    const root = document.documentElement;
    if (!root) return null;
    if (overlayHost && overlayHost.isConnected) return shadowRoot;
    overlayHost = document.createElement("div");
    overlayHost.setAttribute("data-minicode-mcp-annotation-root", "true");
    try { overlayHost.setAttribute("popover", "manual"); } catch {}
    overlayHost.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;margin:0;padding:0;border:0;background:transparent;pointer-events:none;z-index:2147483647;overflow:visible;";
    shadowRoot = overlayHost.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = [
      ".mc-box{position:fixed;pointer-events:none;border:2px solid #2563eb;background:rgba(37,99,235,0.10);border-radius:4px;box-sizing:border-box;display:none;}",
      ".mc-marker{position:fixed;pointer-events:auto;width:22px;height:22px;border-radius:999px;background:#2563eb;color:#fff;font:600 11px/22px system-ui,sans-serif;text-align:center;box-shadow:0 2px 6px rgba(0,0,0,0.28);cursor:pointer;transform:translate(-50%,-50%);}",
    ].join("");
    highlightBox = document.createElement("div");
    highlightBox.className = "mc-box";
    markersLayer = document.createElement("div");
    shadowRoot.append(style, highlightBox, markersLayer);
    root.appendChild(overlayHost);
    try { if (typeof overlayHost.showPopover === "function") overlayHost.showPopover(); } catch {}
    return shadowRoot;
  };

  const renderMarkers = () => {
    if (!ensureOverlay() || !markersLayer) return;
    markersLayer.textContent = "";
    if (!markersVisible || screenshotHidden) return;
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      const badge = document.createElement("button");
      badge.type = "button";
      badge.className = "mc-marker";
      badge.textContent = String(m.index ?? i + 1);
      badge.style.left = (Number(m.x) || 0) + "px";
      badge.style.top = (Number(m.y) || 0) + "px";
      badge.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        sendToHost({ type: "annotation-marker-clicked", id: m.id });
      });
      markersLayer.appendChild(badge);
    }
  };

  const setMode = (nextMode) => {
    const normalized = nextMode === "comment" || nextMode === "design" ? nextMode : "off";
    if (mode === normalized) return;
    mode = normalized;
    if (highlightBox && mode === "off") highlightBox.style.display = "none";
    document.dispatchEvent(new CustomEvent("oaiannotationmodechange", {
      detail: { mode, active: mode !== "off" },
    }));
  };

  document.addEventListener("pointerdown", noteActivation, true);
  document.addEventListener("keydown", (event) => {
    noteActivation();
    if (event.key === "Escape" && mode !== "off") {
      event.preventDefault();
      event.stopImmediatePropagation();
      setMode("off");
      sendToHost({ type: "exit-annotation-mode" });
    }
  }, true);

  document.addEventListener("mousemove", (event) => {
    if (mode === "off" || screenshotHidden) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target === overlayHost) return;
    if (!ensureOverlay() || !highlightBox) return;
    const rect = target.getBoundingClientRect();
    highlightBox.style.display = "block";
    highlightBox.style.left = rect.left + "px";
    highlightBox.style.top = rect.top + "px";
    highlightBox.style.width = rect.width + "px";
    highlightBox.style.height = rect.height + "px";
  }, true);

  document.addEventListener("click", (event) => {
    if (mode === "off" || !event.isTrusted) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target === overlayHost) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const rect = target.getBoundingClientRect();
    sendToHost({
      type: mode === "design" ? "open-design-editor-at-point" : "create-comment-at-point",
      x: event.clientX,
      y: event.clientY,
      selector: cssSelectorFor(target),
      tagName: target.tagName.toLowerCase(),
      textSnippet: (target.textContent || "").trim().slice(0, 160),
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      metadata: readAnnotationMetadata(target),
      annotatable: target.hasAttribute("oai-annotatable") || Boolean(target.closest("[oai-annotatable]")),
      multiSelect: Boolean(event.shiftKey),
    });
  }, true);

  for (const eventName of [
    "codex:register-annotation-controls",
    "codex:update-annotation-controls",
    "codex:dispose-annotation-controls",
  ]) {
    document.addEventListener(eventName, (event) => {
      if (!authorizeSiteRequest() && eventName !== "codex:register-annotation-controls") return;
      sendToHost({
        type: "site-annotation-api",
        eventName,
        detail: event && "detail" in event ? event.detail : null,
        authorized: authorizeSiteRequest(),
      });
    }, true);
  }

  // Tamper-resistant MutationObserver: remount ShadowDOM overlay if documentElement is replaced.
  try {
    const observer = new MutationObserver(() => {
      if (overlayHost && !overlayHost.isConnected && document.documentElement) {
        overlayHost = null;
        shadowRoot = null;
        if (mode !== "off" || markers.length > 0) renderMarkers();
      }
    });
    observer.observe(document, { childList: true, subtree: false });
  } catch {}

  globalThis.__minicodeMcpAnnotationControl = {
    setState(next) {
      if (!next || typeof next !== "object") return;
      if ("mode" in next) setMode(next.mode);
      if ("markersVisible" in next) markersVisible = Boolean(next.markersVisible);
      if (Array.isArray(next.markers)) markers = next.markers;
      renderMarkers();
    },
    prepareScreenshot() {
      screenshotHidden = true;
      if (overlayHost) overlayHost.style.visibility = "hidden";
      return true;
    },
    clearScreenshot() {
      screenshotHidden = false;
      if (overlayHost) overlayHost.style.visibility = "visible";
      renderMarkers();
      return true;
    },
  };
})();`;
}

module.exports = {
  MCP_ANNOTATION_BINDING_NAME,
  MCP_ANNOTATION_WORLD_NAME,
  SITE_AUTH_WINDOW_MS,
  buildMcpAnnotationRuntimeScript,
};
