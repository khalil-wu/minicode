"use strict";

const { ipcRenderer } = require("electron");
const editedPasswords = new WeakSet();

document.addEventListener("click", event => {
  if (!event.isTrusted || event.button !== 0) return;
  if (!event.defaultPrevented && (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)) {
    const anchor = typeof event.composedPath === "function"
      ? event.composedPath().find(node => (
          (typeof HTMLAnchorElement === "function" && node instanceof HTMLAnchorElement)
          || (typeof HTMLAreaElement === "function" && node instanceof HTMLAreaElement)
          || (typeof SVGAElement === "function" && node instanceof SVGAElement)
        ))
      : null;
    if (anchor) {
      const svg = typeof SVGAElement === "function" && anchor instanceof SVGAElement;
      if (svg ? (anchor.hasAttribute("href") || anchor.hasAttributeNS("http://www.w3.org/1999/xlink", "href")) : anchor.hasAttribute("href")) {
        const url = svg ? URL.parse(anchor.href.baseVal, anchor.baseURI)?.href : anchor.href;
        if (url && /^https?:/i.test(url)) {
          const accepted = ipcRenderer.sendSync("minicode:browserLink:click", {
            documentUrl: location.href,
            url,
            modifiers: { ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey },
          });
          if (accepted) {
            event.preventDefault();
            event.stopImmediatePropagation();
            return;
          }
        }
      }
    }
  }
  // SPA / fetch-based login capture: when a user clicks an explicit submit control
  // without firing native <form> submit. Strictly exclude non-submit buttons such as
  // password visibility toggles (eye icons), reset/clear/cancel buttons, and type="button".
  if (typeof document.querySelectorAll === "function") {
    const target = event.target;
    if (target && typeof target === "object") {
      const buttonLike = typeof target.closest === "function"
        ? target.closest("button, input[type='submit'], [role='button']")
        : null;
      if (buttonLike && isLikelyPasswordSubmitControl(buttonLike) && typeof setTimeout === "function") {
        const container = buttonLike.form || document;
        setTimeout(() => { collectAndEmitPasswordSubmission(container); }, 0);
      }
    }
  }
}, true);

const NON_SUBMIT_BUTTON_LABEL_RE = /\b(?:show|hide|toggle|reveal|eye|visibility|visible|mask|unmask|clear|reset|cancel|close|back|forgot|help)\b/i;

function isLikelyPasswordSubmitControl(el) {
  if (!el || typeof el !== "object") return false;
  const tag = String(el.tagName || "").toUpperCase();
  const rawType = typeof el.getAttribute === "function"
    ? el.getAttribute("type")
    : el.type;
  const type = String(rawType || "").trim().toLowerCase();
  // Explicitly reject button/reset controls (e.g. eye-icon visibility toggles).
  if (tag === "BUTTON" && (type === "button" || type === "reset")) return false;
  if (tag === "INPUT" && type !== "submit") return false;
  // Reject toggle buttons with aria-pressed / aria-expanded.
  const ariaPressed = typeof el.getAttribute === "function" ? el.getAttribute("aria-pressed") : el.ariaPressed;
  const ariaExpanded = typeof el.getAttribute === "function" ? el.getAttribute("aria-expanded") : el.ariaExpanded;
  if (ariaPressed != null && ariaPressed !== "") return false;
  if (ariaExpanded != null && ariaExpanded !== "") return false;
  // Reject controls whose accessible label/title/name/id/class indicates show/hide/clear/etc.
  const metaParts = [
    typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : el.ariaLabel,
    typeof el.getAttribute === "function" ? el.getAttribute("title") : el.title,
    el.name,
    el.id,
    typeof el.className === "string" ? el.className : "",
  ].filter(Boolean).join(" ");
  if (metaParts && NON_SUBMIT_BUTTON_LABEL_RE.test(metaParts)) return false;
  if (tag === "INPUT" && type === "submit") return true;
  if (tag === "BUTTON") {
    // HTML <button> without type attribute defaults to submit inside a form, or explicit type="submit".
    return type === "submit" || type === "";
  }
  // Custom [role="button"] elements must carry explicit submit/login semantics.
  const text = String(el.textContent || "").trim();
  return /\b(?:sign\s*in|log\s*in|login|submit|continue|next|enter)\b|登录|提交|继续/i.test(`${text} ${metaParts}`);
}

// This runs in the sandboxed isolated preload world. No IPC function or saved
// credential data is exposed to the page. Programmatic DOM input is excluded.
let lastPasswordSubmittedKey = "";
let lastPasswordSubmittedAt = 0;

function collectAndEmitPasswordSubmission(container) {
  if (!container || typeof container.querySelectorAll !== "function") return false;
  if (!["http:", "https:"].includes(location.protocol)) return false;
  const inputs = [...container.querySelectorAll("input")];
  const passwords = inputs.filter(input => input.type === "password" && !input.disabled && editedPasswords.has(input) && input.value);
  const password = passwords.find(input => input.autocomplete === "new-password") ?? passwords[0];
  if (!password) return false;
  const username = inputs.find(input => input.autocomplete === "username" && !input.disabled)
    ?? inputs.slice(0, inputs.indexOf(password)).findLast(input => !input.disabled && ["email", "text"].includes(input.type));
  const oldPassword = password.autocomplete === "new-password"
    ? inputs.find(input => input.type === "password" && input.autocomplete === "current-password")?.value
    : undefined;
  const usernameVal = username?.value ?? "";
  const dedupKey = `${location.origin}\0${usernameVal}\0${password.value}`;
  const now = Date.now();
  if (dedupKey === lastPasswordSubmittedKey && now - lastPasswordSubmittedAt < 2500) return false;
  lastPasswordSubmittedKey = dedupKey;
  lastPasswordSubmittedAt = now;
  ipcRenderer.send("minicode:browserPassword:submitted", {
    origin: location.origin,
    documentUrl: location.href,
    username: usernameVal,
    password: password.value,
    ...(oldPassword ? { oldPassword } : {}),
  });
  return true;
}

document.addEventListener("input", event => {
  if (event.isTrusted && event.target instanceof HTMLInputElement && event.target.type === "password") editedPasswords.add(event.target);
}, true);

document.addEventListener("submit", event => {
  if (!event.isTrusted || !(event.target instanceof HTMLFormElement) || !["http:", "https:"].includes(location.protocol)) return;
  collectAndEmitPasswordSubmission(event.target);
}, true);

// SPA / fetch-based login capture: when a user submits a trusted edited password
// via Enter key without firing a native <form> submit (button clicks are handled
// in the unified capture click listener above).
document.addEventListener("keydown", event => {
  if (!event.isTrusted || event.key !== "Enter") return;
  if (!(event.target instanceof HTMLInputElement) || event.target.type !== "password" || !editedPasswords.has(event.target)) return;
  const container = event.target.form || (typeof document.querySelectorAll === "function" ? document : null);
  if (!container) return;
  if (typeof setTimeout === "function") {
    setTimeout(() => { collectAndEmitPasswordSubmission(container); }, 0);
  }
}, true);

// ---------------------------------------------------------------------------
// Mouse 4th / 5th side-button Back / Forward navigation (Codex BROWSER-03)
// ---------------------------------------------------------------------------
const handleMouseSideButton = event => {
  if (!event.isTrusted || (event.button !== 3 && event.button !== 4)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  // Codex parity (browser-page-preload.js): suppress mousedown/auxclick and
  // emit mouse navigation exactly once on mouseup to avoid double navigation.
  if (event.type === "mouseup") {
    ipcRenderer.send("minicode:browserNav:mouseNavigation", {
      direction: event.button === 3 ? "back" : "forward",
      documentUrl: location.href,
    });
  }
};
const sideButtonTarget = typeof window !== "undefined" ? window : null;
if (sideButtonTarget && typeof sideButtonTarget.addEventListener === "function") {
  for (const type of ["mousedown", "mouseup", "auxclick"]) {
    sideButtonTarget.addEventListener(type, handleMouseSideButton, true);
  }
}

// ---------------------------------------------------------------------------
// Web image drag capture for dragging page images into composer (BROWSER-03 / W8DT1-04)
// ---------------------------------------------------------------------------
let imageDragSequence = 0;
let activeImageDragId = "";
const MAX_INLINE_DRAG_IMAGE_PIXELS = 4096 * 4096;
const MAX_INLINE_DRAG_DATA_URL_CHARS = 8 * 1024 * 1024;

function captureInlineImageDataUrl(img) {
  try {
    if (!img || typeof document === "undefined" || typeof document.createElement !== "function") return "";
    const src = img.currentSrc || img.src || "";
    if (/^data:image\//i.test(src)) return src.length <= MAX_INLINE_DRAG_DATA_URL_CHARS ? src : "";
    const width = Number(img.naturalWidth || img.width || 0);
    const height = Number(img.naturalHeight || img.height || 0);
    if (!img.complete || width <= 0 || height <= 0 || width * height > MAX_INLINE_DRAG_IMAGE_PIXELS) return "";
    const canvas = document.createElement("canvas");
    if (!canvas || typeof canvas.getContext !== "function" || typeof canvas.toDataURL !== "function") return "";
    canvas.width = width;
    canvas.height = height;
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d || typeof ctx2d.drawImage !== "function") return "";
    ctx2d.drawImage(img, 0, 0, width, height);
    const dataUrl = canvas.toDataURL("image/png");
    return typeof dataUrl === "string" && dataUrl.startsWith("data:image/") && dataUrl.length <= MAX_INLINE_DRAG_DATA_URL_CHARS
      ? dataUrl
      : "";
  } catch {
    // Cross-origin tainted canvases throw SecurityError; fall back to main-process session.fetch.
    return "";
  }
}

document.addEventListener("dragstart", event => {
  if (!event.isTrusted || typeof HTMLImageElement === "undefined") return;
  const img = event.target instanceof HTMLImageElement
    ? event.target
    : (typeof event.composedPath === "function" ? event.composedPath().find(node => node instanceof HTMLImageElement) : null);
  if (!img) return;
  const src = img.currentSrc || img.src || "";
  if (!src || !/^(?:https?|data|blob):/i.test(src)) return;
  const dragId = `drag_${++imageDragSequence}_${Date.now()}`;
  activeImageDragId = dragId;
  const dataUrl = captureInlineImageDataUrl(img);
  ipcRenderer.send("minicode:browserImageDrag:started", {
    dragId,
    url: src,
    ...(dataUrl ? { dataUrl } : {}),
    alt: img.alt || "",
    documentUrl: location.href,
    width: img.naturalWidth || img.width || 0,
    height: img.naturalHeight || img.height || 0,
  });
}, true);

document.addEventListener("dragend", event => {
  if (!event.isTrusted) return;
  const dragId = activeImageDragId;
  activeImageDragId = "";
  ipcRenderer.send("minicode:browserImageDrag:ended", {
    ...(dragId ? { dragId } : {}),
    documentUrl: location.href,
  });
}, true);

// ---------------------------------------------------------------------------
// Preload-level WebMCP policy query & toolchange event relay (W8DT1-03)
// ---------------------------------------------------------------------------
if (typeof window !== "undefined") {
  try {
    const webMcpPolicy = ipcRenderer.sendSync("minicode:browserWebMcp:getPolicy", { origin: location.origin });
    if (webMcpPolicy && typeof webMcpPolicy === "object") {
      globalThis.__miniCodeWebMcpPolicy = webMcpPolicy;
    }
  } catch {}
  let lastToolChangeSentAt = 0;
  const emitWebMcpToolChange = (detail = null) => {
    const now = Date.now();
    if (now - lastToolChangeSentAt < 25) return;
    lastToolChangeSentAt = now;
    try {
      ipcRenderer.send("minicode:browserWebMcp:toolChange", {
        origin: (detail && typeof detail.origin === "string" && detail.origin) || location.origin,
        documentUrl: (detail && typeof detail.documentUrl === "string" && detail.documentUrl) || location.href,
      });
    } catch {}
  };
  document.addEventListener("minicode:webmcp-toolchange", event => {
    emitWebMcpToolChange(event && "detail" in event ? event.detail : null);
  }, true);
  try {
    const contexts = [
      typeof navigator !== "undefined" ? navigator.modelContext : null,
      typeof document !== "undefined" ? document.modelContext : null,
    ].filter(Boolean);
    for (const ctx of new Set(contexts)) {
      if (typeof ctx.addEventListener === "function") {
        ctx.addEventListener("toolchange", () => emitWebMcpToolChange());
      }
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// In-page ShadowDOM Annotation / Comment / Design Mode Runtime (BROWSER-01)
// ---------------------------------------------------------------------------
if (typeof window !== "undefined") (function mountBrowserCommentRuntime() {
  let policy = { enabled: true, allowSiteApi: true, canUseAnnotationMultiSelect: true };
  try {
    const queried = ipcRenderer.sendSync("minicode:browserAnnotation:getPolicy", { origin: location.origin });
    if (queried && typeof queried === "object") policy = { ...policy, ...queried };
  } catch {}
  if (!policy.enabled) return;

  let mode = "off"; // "off" | "comment" | "design"
  let markersVisible = true;
  let markers = [];
  let screenshotHidden = false;
  let overlayHost = null;
  let shadowRoot = null;
  let highlightBox = null;
  let highlightBadge = null;
  let markersLayer = null;
  let activeScrub = null;

  const escapeCssIdent = value => {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
    return String(value).replace(/([^\w-])/g, "\\$1");
  };

  const getParentAcrossShadow = node => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const rootNode = typeof node.getRootNode === "function" ? node.getRootNode() : null;
    if (rootNode && rootNode !== document && rootNode.host instanceof Element) {
      return rootNode.host;
    }
    return null;
  };

  const resolveDeepTarget = event => {
    if (event && typeof event.composedPath === "function") {
      const path = event.composedPath();
      if (Array.isArray(path)) {
        for (const node of path) {
          if (!(node instanceof Element)) continue;
          if (overlayHost && (node === overlayHost || (typeof overlayHost.contains === "function" && overlayHost.contains(node)))) {
            return null;
          }
          return node;
        }
      }
    }
    const target = event?.target instanceof Element ? event.target : null;
    if (!target || target === overlayHost) return null;
    return target;
  };

  const cssSelectorInTree = el => {
    if (!el || !(el instanceof Element)) return "";
    if (el.id) return `#${escapeCssIdent(el.id)}`;
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur instanceof Element && cur !== document.documentElement && depth < 6) {
      let part = cur.tagName.toLowerCase();
      if (cur.classList && cur.classList.length > 0) {
        part += "." + Array.from(cur.classList).slice(0, 2).map(c => escapeCssIdent(c)).join(".");
      }
      const parent = cur.parentElement;
      if (parent && parent.children) {
        const siblings = Array.from(parent.children).filter(s => s.tagName === cur.tagName);
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      cur = parent;
      depth++;
    }
    return parts.join(" > ");
  };

  const cssSelectorFor = el => {
    if (!el || !(el instanceof Element)) return "";
    const segments = [];
    let cur = el;
    let shadowDepth = 0;
    while (cur && cur instanceof Element && shadowDepth < 6) {
      segments.unshift(cssSelectorInTree(cur));
      const rootNode = typeof cur.getRootNode === "function" ? cur.getRootNode() : null;
      if (rootNode && rootNode !== document && rootNode.host instanceof Element) {
        cur = rootNode.host;
        shadowDepth++;
      } else {
        break;
      }
    }
    return segments.filter(Boolean).join(" >>> ");
  };

  const readAnnotationMetadata = el => {
    let cur = el instanceof Element ? el : null;
    while (cur) {
      const raw = typeof cur.getAttribute === "function" ? cur.getAttribute("oai-annotation-metadata") : null;
      if (raw) {
        try { return JSON.parse(raw); } catch { return { raw }; }
      }
      cur = getParentAcrossShadow(cur);
    }
    return null;
  };

  const isAnnotatableElement = el => {
    let cur = el instanceof Element ? el : null;
    while (cur) {
      if (typeof cur.hasAttribute === "function" && cur.hasAttribute("oai-annotatable")) return true;
      cur = getParentAcrossShadow(cur);
    }
    return false;
  };

  const ensureOverlay = () => {
    const root = document.documentElement;
    if (!root) return null;
    if (overlayHost && overlayHost.isConnected) return shadowRoot;
    overlayHost = document.createElement("div");
    overlayHost.setAttribute("data-minicode-browser-annotation-root", "true");
    try { overlayHost.setAttribute("popover", "manual"); } catch {}
    overlayHost.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;margin:0;padding:0;border:0;background:transparent;pointer-events:none;z-index:2147483647;overflow:visible;";
    shadowRoot = overlayHost.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = [
      ".mc-box{position:fixed;pointer-events:none;border:2px solid #2563eb;background:rgba(37,99,235,0.10);border-radius:4px;box-sizing:border-box;display:none;}",
      ".mc-box[data-mode='design']{border-color:#9333ea;background:rgba(147,51,234,0.10);}",
      ".mc-badge{position:fixed;pointer-events:none;background:#111827;color:#f9fafb;font:500 11px/1.2 ui-monospace,monospace;padding:2px 6px;border-radius:4px;display:none;white-space:nowrap;}",
      // 49173 browser-page-preload.js nI, nM, nv and nO. The tip at
      // (0, 26) is the anchor. The label scales with the pin, not the page.
      ".mc-marker{position:fixed;pointer-events:auto;border:0;background:transparent;transform:translate(0,-100%);transform-origin:0 100%;cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0;width:26px;height:26px}",
      ".mc-marker-motion{position:relative;display:flex;align-items:center;justify-content:center;width:100%;height:100%;pointer-events:none;transform-origin:bottom left;scale:1}",
      ".mc-marker:hover .mc-marker-motion,.mc-marker[data-selected=true] .mc-marker-motion{scale:1.08}",
      ".mc-marker-icon{position:absolute;inset:0;width:100%;height:100%;display:grid;isolation:isolate;pointer-events:none;border-radius:50% 50% 50% 3px;background:#339cff}",
      ".mc-marker-icon::after{content:'';grid-area:1 / 1;border-radius:inherit;box-shadow:0 0 0 1px white}",
      ".mc-marker-label{position:relative;color:white;font-size:11px;font-weight:700;line-height:1;pointer-events:none}",
    ].join("");
    highlightBox = document.createElement("div");
    highlightBox.className = "mc-box";
    highlightBadge = document.createElement("div");
    highlightBadge.className = "mc-badge";
    markersLayer = document.createElement("div");
    shadowRoot.append(style, highlightBox, highlightBadge, markersLayer);
    root.appendChild(overlayHost);
    try { if (typeof overlayHost.showPopover === "function") overlayHost.showPopover(); } catch {}
    return shadowRoot;
  };

  let markerContext;
  let markerZoom = 1;
  let markerLayout = [];
  let markerFrame = 0;
  // Report only the picker's presentation after it has handled a trusted
  // Space transition, including editable targets where it remains active.
  // No key values, page content or action authority cross this boundary.
  const reportPickerState = event => {
    if (!markerContext || !event.isTrusted || event.code !== "Space" || event.repeat) return;
    const layer = document.querySelector("[data-minicode-picker=annotation]");
    if (!layer) return;
    const token = markerContext;
    window.requestAnimationFrame(() => {
      if (markerContext === token && layer.isConnected) ipcRenderer.send("minicode:browserAnnotation:event", {
        type: "annotation-picker-state", markerContext: token, suspended: layer.style.display === "none",
      });
    });
  };
  window.addEventListener("keydown", reportPickerState, true);
  window.addEventListener("keyup", reportPickerState, true);
  const findTarget = selector => {
    let root = document;
    try {
      const path = selector.split(/\s*>>>\s*/);
      for (let i = 0; i < path.length; i++) {
        const element = root?.querySelector(path[i]);
        if (i === path.length - 1) return element;
        root = element?.shadowRoot;
      }
    } catch {}
    return null;
  };
  const placeMarkers = () => {
    markerFrame = 0;
    for (const item of markerLayout) {
      const { marker, button } = item;
      const { rect, selector, viewportPoint: point } = marker;
      if (selector && !item.element?.isConnected) item.element = findTarget(selector);
      const live = item.element?.getBoundingClientRect();
      if (selector && (!live?.width || !live.height)) {
        button.style.display = "none";
        continue;
      }
      let x = marker.x, y = marker.y;
      if (live) {
        const fx = point && rect?.width ? (point.x - rect.x) / rect.width : .5;
        const fy = point && rect?.height ? (point.y - rect.y) / rect.height : .5;
        x = live.left + live.width * fx;
        y = live.top + live.height * fy;
      } else if (rect) {
        x = (point?.x ?? rect.x + rect.width / 2) * (window.innerWidth / marker.viewportSize?.width || 1);
        y = point?.y ?? rect.y + rect.height / 2;
        if (marker.pageScroll) {
          x += marker.pageScroll.x - window.scrollX;
          y += marker.pageScroll.y - window.scrollY;
        }
      }
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        button.style.display = "none";
        continue;
      }
      button.style.display = "";
      button.style.left = x + "px";
      button.style.top = y + "px";
    }
  };
  const queueMarkerLayout = () => {
    if (!markerLayout.length || markerFrame) return;
    markerFrame = window.requestAnimationFrame(placeMarkers);
  };
  window.addEventListener("scroll", queueMarkerLayout, { capture: true, passive: true });
  window.addEventListener("resize", queueMarkerLayout, { passive: true });

  const renderMarkers = () => {
    if (markerFrame) window.cancelAnimationFrame(markerFrame);
    markerFrame = 0;
    markerLayout = [];
    if (markersLayer) markersLayer.textContent = "";
    if (!markersVisible || !markers.length || screenshotHidden || !ensureOverlay()) return;
    const token = markerContext;
    for (const marker of markers) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "mc-marker";
      if (markerZoom !== 1) button.style.transform = `translate(0,-100%) scale(${1 / markerZoom})`;
      button.setAttribute("aria-label", marker.label || "Browser comment " + marker.index);
      button.setAttribute("data-browser-comment-marker", "true");
      button.setAttribute("data-selected", String(Boolean(marker.selected)));
      if (marker.draft) button.setAttribute("data-browser-comment-draft-marker", "true");
      const motion = document.createElement("span");
      motion.className = "mc-marker-motion";
      const icon = document.createElement("span");
      icon.setAttribute("aria-hidden", "true");
      icon.className = "mc-marker-icon";
      const label = document.createElement("span");
      label.className = "mc-marker-label";
      label.textContent = marker.index == null ? "" : String(marker.index);
      motion.append(icon, label);
      button.appendChild(motion);
      const live = event => event.isTrusted && button.isConnected && !screenshotHidden && markersVisible && token === markerContext;
      const preview = (event, show) => {
        if (!live(event) || marker.draft || marker.selected) return;
        const bounds = button.getBoundingClientRect();
        ipcRenderer.send("minicode:browserAnnotation:event", {
          type: show ? "browser-sidebar-runtime-open-comment-preview" : "browser-sidebar-runtime-close-comment-preview",
          id: marker.id, anchorId: marker.anchorId, markerContext: token,
          point: show ? { x: bounds.left, y: bounds.bottom, width: window.innerWidth, height: window.innerHeight } : null,
          documentUrl: location.href,
        });
      };
      button.addEventListener("mouseenter", event => preview(event, true));
      button.addEventListener("mouseleave", event => preview(event, false));
      button.addEventListener("mousedown", event => event.preventDefault());
      button.addEventListener("click", event => {
        if (!live(event)) return;
        event.preventDefault();
        event.stopPropagation();
        ipcRenderer.send("minicode:browserAnnotation:event", {
          type: "annotation-marker-clicked",
          id: marker.id, anchorId: marker.anchorId, markerContext: token,
          documentUrl: location.href,
        });
      });
      markersLayer.appendChild(button);
      markerLayout.push({ marker, button });
    }
    placeMarkers();
  };

  const setMode = nextMode => {
    const normalized = nextMode === "comment" || nextMode === "design" ? nextMode : "off";
    if (mode === normalized) return;
    mode = normalized;
    if (highlightBox) {
      highlightBox.dataset.mode = mode;
      if (mode === "off") highlightBox.style.display = "none";
    }
    if (highlightBadge && mode === "off") highlightBadge.style.display = "none";
    document.dispatchEvent(new CustomEvent("oaiannotationmodechange", {
      detail: { mode, active: mode !== "off" },
    }));
  };

  const captureTextSelection = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const text = sel.toString().trim();
    if (!text) return null;
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const container = range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range.commonAncestorContainer?.parentElement;
    return {
      text: text.slice(0, 2000),
      selector: cssSelectorFor(container),
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      metadata: readAnnotationMetadata(container),
      documentUrl: location.href,
    };
  };

  document.addEventListener("mousemove", event => {
    if (activeScrub && activeScrub.el) {
      const delta = Math.round((event.clientX - activeScrub.startX) * (activeScrub.step || 1));
      const nextValue = `${activeScrub.baseNumber + delta}${activeScrub.unit}`;
      activeScrub.el.style[activeScrub.property] = nextValue;
      ipcRenderer.send("minicode:browserAnnotation:event", {
        type: "browser-sidebar-runtime-design-scrub-changed",
        selector: activeScrub.selector,
        property: activeScrub.property,
        value: nextValue,
        documentUrl: location.href,
      });
      return;
    }
    if (mode === "off" || screenshotHidden) return;
    const target = resolveDeepTarget(event);
    if (!target) return;
    if (!ensureOverlay() || !highlightBox || !highlightBadge) return;
    const rect = target.getBoundingClientRect();
    highlightBox.dataset.mode = mode;
    highlightBox.style.display = "block";
    highlightBox.style.left = `${rect.left}px`;
    highlightBox.style.top = `${rect.top}px`;
    highlightBox.style.width = `${rect.width}px`;
    highlightBox.style.height = `${rect.height}px`;
    highlightBadge.style.display = "block";
    highlightBadge.textContent = target.tagName.toLowerCase() + (target.id ? `#${target.id}` : "");
    highlightBadge.style.left = `${Math.max(4, rect.left)}px`;
    highlightBadge.style.top = `${Math.max(4, rect.top - 22)}px`;
  }, true);

  document.addEventListener("mouseup", () => {
    if (activeScrub) activeScrub = null;
  }, true);

  document.addEventListener("click", event => {
    if (mode === "off" || !event.isTrusted) return;
    const target = resolveDeepTarget(event);
    if (!target) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const rect = target.getBoundingClientRect();
    const selector = cssSelectorFor(target);
    if (mode === "design") {
      ipcRenderer.send("minicode:browserAnnotation:event", {
        type: "browser-sidebar-runtime-open-design-editor-at-point",
        x: event.clientX,
        y: event.clientY,
        selector,
        tagName: target.tagName.toLowerCase(),
        rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        documentUrl: location.href,
      });
      return;
    }
    const selectionPayload = captureTextSelection();
    ipcRenderer.send("minicode:browserAnnotation:event", {
      type: selectionPayload ? "create-comment-from-selection" : "browser-sidebar-runtime-create-comment-at-point",
      x: event.clientX,
      y: event.clientY,
      selector,
      tagName: target.tagName.toLowerCase(),
      textSnippet: (selectionPayload?.text || target.textContent || "").trim().slice(0, 240),
      rect: selectionPayload?.rect || { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      metadata: readAnnotationMetadata(target),
      annotatable: isAnnotatableElement(target),
      multiSelect: Boolean(policy.canUseAnnotationMultiSelect && event.shiftKey),
      documentUrl: location.href,
    });
  }, true);

  if (policy.allowSiteApi) {
    for (const eventName of [
      "codex:register-annotation-controls",
      "codex:update-annotation-controls",
      "codex:dispose-annotation-controls",
    ]) {
      document.addEventListener(eventName, event => {
        ipcRenderer.send("minicode:browserAnnotation:event", {
          type: "site-annotation-api",
          eventName,
          detail: event && "detail" in event ? event.detail : null,
          documentUrl: location.href,
        });
      }, true);
    }
  }

  if (typeof ipcRenderer.on === "function") ipcRenderer.on("minicode:browserAnnotation:command", (_event, command) => {
    if (!command || typeof command !== "object") return;
    if (command.type === "set-state") {
      if ("mode" in command) setMode(command.mode);
      if ("markersVisible" in command) markersVisible = Boolean(command.markersVisible);
      if (Array.isArray(command.markers)) {
        markers = command.markers;
        markerContext = command.markerContext;
        markerZoom = Number.isFinite(command.zoom) && command.zoom > 0 ? command.zoom : 1;
      }
      renderMarkers();
      return;
    }
    if (command.type === "prepare-comment-screenshot") {
      screenshotHidden = true;
      if (overlayHost) overlayHost.style.visibility = "hidden";
      ipcRenderer.send("minicode:browserAnnotation:event", {
        type: "browser-sidebar-runtime-prepare-comment-screenshot-ack",
        requestId: command.requestId || null,
      });
      return;
    }
    if (command.type === "clear-comment-screenshot") {
      screenshotHidden = false;
      if (overlayHost) overlayHost.style.visibility = "visible";
      renderMarkers();
      return;
    }
    if (command.type === "capture-text-selection") {
      ipcRenderer.send("minicode:browserAnnotation:event", {
        type: "capture-text-selection-result",
        requestId: command.requestId || null,
        selection: captureTextSelection(),
      });
      return;
    }
    if (command.type === "highlight-anchor") {
      if (!ensureOverlay() || !highlightBox || !highlightBadge) return;
      let rect = null;
      let labelText = command.label || "";
      if (typeof command.selector === "string" && command.selector.trim()) {
        try {
          const el = findTarget(command.selector.trim());
          if (el) {
            const box = el.getBoundingClientRect();
            rect = { x: box.left, y: box.top, width: box.width, height: box.height };
            if (!labelText) labelText = el.tagName.toLowerCase() + (el.id ? `#${el.id}` : "");
          }
        } catch {}
      }
      if (!rect && command.rect && typeof command.rect === "object") {
        rect = {
          x: Number(command.rect.x) || 0,
          y: Number(command.rect.y) || 0,
          width: Math.max(0, Number(command.rect.width) || 0),
          height: Math.max(0, Number(command.rect.height) || 0),
        };
      }
      if (!rect) return;
      highlightBox.dataset.mode = command.mode === "design" ? "design" : "comment";
      highlightBox.style.display = "block";
      highlightBox.style.left = `${rect.x}px`;
      highlightBox.style.top = `${rect.y}px`;
      highlightBox.style.width = `${rect.width}px`;
      highlightBox.style.height = `${rect.height}px`;
      if (labelText) {
        highlightBadge.style.display = "block";
        highlightBadge.textContent = labelText;
        highlightBadge.style.left = `${Math.max(4, rect.x)}px`;
        highlightBadge.style.top = `${Math.max(4, rect.y - 22)}px`;
      } else {
        highlightBadge.style.display = "none";
      }
      return;
    }
    if (command.type === "clear-highlight") {
      if (highlightBox) highlightBox.style.display = "none";
      if (highlightBadge) highlightBadge.style.display = "none";
      return;
    }
    if (command.type === "start-design-scrub" && typeof command.selector === "string" && typeof command.property === "string") {
      const el = document.querySelector(command.selector);
      if (!el) return;
      activeScrub = {
        el,
        selector: command.selector,
        property: command.property,
        startX: Number(command.startX) || 0,
        baseNumber: Number(command.baseNumber) || 0,
        unit: typeof command.unit === "string" ? command.unit : "px",
        step: Number(command.step) || 1,
      };
    }
  });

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
})();
