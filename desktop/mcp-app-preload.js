"use strict";

const { ipcRenderer } = require("electron");
const MESSAGE_CHANNEL = "minicode:mcpApp:message";

// The outer document belongs to MiniCode. Its child keeps the MCP resource's
// own origin, so App code never receives Electron APIs or the host document.
window.addEventListener("message", event => {
  const frame = document.querySelector("iframe");
  if (!frame || !frame.contentWindow || !frame.src) return;
  let frameOrigin = "";
  try { frameOrigin = new URL(frame.src).origin; } catch { return; }
  if (event.source === frame.contentWindow && event.origin === frameOrigin) {
    ipcRenderer.sendToHost(MESSAGE_CHANNEL, event.data);
  }
});
ipcRenderer.on(MESSAGE_CHANNEL, (_event, message) => {
  const frame = document.querySelector("iframe");
  if (!frame || !frame.contentWindow || !frame.src) return;
  let frameOrigin = "";
  try { frameOrigin = new URL(frame.src).origin; } catch { return; }
  try {
    frame.contentWindow.postMessage(message, frameOrigin);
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
