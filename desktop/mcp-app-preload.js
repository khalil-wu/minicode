"use strict";

const { ipcRenderer } = require("electron");
const MESSAGE_CHANNEL = "minicode:mcpApp:message";

function resolveActiveAppFrame() {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return null;
  const frame = document.querySelector("iframe");
  if (!frame || frame.isConnected === false || !frame.contentWindow || typeof frame.src !== "string" || !frame.src.trim()) {
    return null;
  }
  let parsed;
  try { parsed = new URL(frame.src); } catch { return null; }
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.origin || parsed.origin === "null") {
    return null;
  }
  return { frame, frameOrigin: parsed.origin };
}

// The outer document belongs to MiniCode. Its child keeps the MCP resource's
// own origin, so App code never receives Electron APIs or the host document.
window.addEventListener("message", event => {
  const active = resolveActiveAppFrame();
  if (!active) return;
  if (event.source === active.frame.contentWindow && event.origin === active.frameOrigin) {
    ipcRenderer.sendToHost(MESSAGE_CHANNEL, event.data);
  }
});
ipcRenderer.on(MESSAGE_CHANNEL, (_event, message) => {
  const active = resolveActiveAppFrame();
  if (!active) return;
  try {
    active.frame.contentWindow.postMessage(message, active.frameOrigin);
  } catch {}
});

// Forward mouse 4th/5th side buttons to host window navigation (Codex DESKTOP-05).
// Suppress mousedown/auxclick and emit exactly once on mouseup to avoid double triggers.
const handleMouseSideButton = event => {
  if (!event.isTrusted || (event.button !== 3 && event.button !== 4)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (event.type === "mouseup") {
    ipcRenderer.sendToHost("minicode:mcpApp:mouseNavigation", {
      direction: event.button === 3 ? "back" : "forward",
    });
  }
};
for (const type of ["mousedown", "mouseup", "auxclick"]) {
  window.addEventListener(type, handleMouseSideButton, true);
}

// Forward host command shortcuts and DevTools toggle out of the outer sandbox frame.
window.addEventListener("keydown", event => {
  if (!event.isTrusted) return;
  const mod = Boolean(event.metaKey || event.ctrlKey);
  const key = String(event.key || "").toLowerCase();
  if (event.key === "F12" || (mod && event.shiftKey && key === "i")) {
    event.preventDefault();
    event.stopImmediatePropagation();
    ipcRenderer.sendToHost("minicode:mcpApp:openDevTools");
    return;
  }
  if (mod && !event.altKey && ["k", "w", ",", "p"].includes(key)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    ipcRenderer.sendToHost("minicode:mcpApp:shortcut", {
      key,
      shift: Boolean(event.shiftKey),
    });
  }
}, true);
