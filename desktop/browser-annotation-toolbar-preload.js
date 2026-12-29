"use strict";

// Codex 49173 JbtR.g / s2iK.q. This preload belongs only to the fixed local
// annotation toolbar. No API, token, or page content is exposed to a guest.
const { contextBridge, ipcRenderer } = require("electron");
const byId = id => document.getElementById(id);
let current;
let modifier = false;
let drag;
const isMac = process.platform === "darwin";
const addKey = event => isMac ? event.metaKey : event.ctrlKey;

function post(action, extra) {
  if (current) ipcRenderer.send("minicode:browserAnnotation:event", {
    type: "annotation-toolbar", token: current.token, action, ...extra,
  });
}

function updateSend() {
  if (!current) return;
  const button = byId("send");
  button.disabled = !current.count || current.busy || (!modifier && !current.canSubmit);
}

function label(id, value) {
  const item = byId(id);
  item.setAttribute("aria-label", value);
  if (id !== "bar" && id !== "send") item.title = value;
}

function paint(state) {
  current = state;
  const { labels, count, suspended, markersVisible } = state;
  document.documentElement.lang = labels.language;
  byId("bar").style.setProperty("--available", state.available + "px");
  for (const id of ["bar", "move", "capture", "original", "discard", "exit"]) label(id, labels[id]);
  byId("move").setAttribute("aria-description", labels.description);
  byId("space").textContent = labels.space;
  byId("paused").title = labels.paused;
  byId("paused").setAttribute("aria-hidden", String(!suspended));
  byId("count").setAttribute("aria-hidden", String(suspended));
  byId("count").textContent = count ? labels.count.replace("{count}", String(count)) : labels.status;
  label("toggle", markersVisible ? labels.hide : labels.show);
  byId("toggle").setAttribute("aria-pressed", String(!markersVisible));
  byId("toggle").disabled = !count;
  byId("original").disabled = !state.hasQueuedTweaks || state.busy;
  byId("original").setAttribute("aria-pressed", String(!!state.original));
  byId("discard").disabled = !count || state.busy;
  byId("send").textContent = labels.send;
  label("send", count ? (count === 1 ? labels.one : labels.many).replace("#", String(count)) : labels.send);
  updateSend();
  post("size", { width: byId("bar").getBoundingClientRect().width });
}

// Only the fixed local zaJQ.K editor document receives a presentation
// bridge. Neither the IPC event nor the token crosses isolated worlds.
if (location.protocol === "file:" && location.pathname.endsWith("/browser-comment-editor.html")) {
  let apply, trusted = false;
  for (const type of ["click", "keydown", "mouseup", "pointerup"]) {
    window.addEventListener(type, event => {
      trusted = event.isTrusted;
      setTimeout(() => { trusted = false; }, 0);
    }, true);
  }
  ipcRenderer.on("minicode:browserAnnotation:command", (_event, state) => {
    if (state?.type !== "annotation-toolbar" || !state.editor) return;
    current = state;
    apply?.(state.editor);
  });
  contextBridge.exposeInMainWorld("browserCommentView", {
    isMac,
    listen: callback => {
      if (apply || typeof callback !== "function") return;
      apply = callback;
      if (current) apply(current.editor);
    },
    notify: control => {
      if (!trusted && !["mounted", "move", "update-text", "preview-comment"].includes(control?.action)) return;
      post("editor", { control });
    },
  });
} else window.addEventListener("DOMContentLoaded", () => {
  ipcRenderer.on("minicode:browserAnnotation:command", (_event, state) => {
    if (state.type === "annotation-toolbar") paint(state);
  });
  for (const id of ["capture", "exit", "toggle", "discard", "send"]) {
    byId(id).addEventListener("click", event => {
      if (!event.isTrusted) return;
      const action = id === "send" && (modifier || addKey(event)) ? "add" : id;
      if (action === "send" && !current?.canSubmit) return;
      post(action);
    });
  }
  // 49173 853387 r2/oJ/oQ. The original is a hold, not a toggle.
  const original = byId("original");
  const restore = () => post("restore");
  original.addEventListener("pointerdown", event => {
    if (!event.isTrusted || !event.isPrimary || event.button !== 0 || original.disabled) return;
    original.setPointerCapture(event.pointerId);
    post("original");
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    original.addEventListener(type, event => {
      if (!event.isTrusted || !event.isPrimary) return;
      if (original.hasPointerCapture(event.pointerId)) original.releasePointerCapture(event.pointerId);
      restore();
    });
  }
  for (const type of ["keydown", "keyup"]) {
    original.addEventListener(type, event => {
      if (!event.isTrusted || event.repeat || event.isComposing || (event.key !== " " && event.key !== "Enter")) return;
      event.preventDefault();
      post(type === "keydown" ? "original" : "restore");
    });
  }
  original.addEventListener("blur", restore);
  window.addEventListener("blur", restore);
  const onModifiers = event => {
    modifier = addKey(event);
    updateSend();
  };
  window.addEventListener("keydown", event => {
    if (!event.isTrusted) return;
    onModifiers(event);
    if (event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      post("exit");
    }
  });
  window.addEventListener("keyup", onModifiers);
  // A modifier may already be held when focus moves from the page.
  window.addEventListener("pointermove", event => {
    if (event.isTrusted && modifier !== addKey(event)) onModifiers(event);
  });
  window.addEventListener("blur", () => {
    modifier = false;
    updateSend();
  });
  const move = byId("move");
  const deltas = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, -10], ArrowDown: [0, 10] };
  move.addEventListener("keydown", event => {
    if (!event.isTrusted || (!Object.hasOwn(deltas, event.key) && event.key !== "Home")) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Home") post("reset");
    else {
      const [dx, dy] = deltas[event.key];
      post("step", { dx, dy });
    }
  });
  move.addEventListener("pointerdown", event => {
    if (!event.isTrusted || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    move.focus();
    drag = { id: event.pointerId, x: event.screenX, y: event.screenY };
    move.setPointerCapture(event.pointerId);
    post("grab");
  });
  move.addEventListener("pointermove", event => {
    if (!event.isTrusted || drag?.id !== event.pointerId) return;
    event.preventDefault();
    post("drag", { dx: event.screenX - drag.x, dy: event.screenY - drag.y });
  });
  function release(event) {
    if (drag?.id !== event.pointerId) return;
    drag = undefined;
    if (move.hasPointerCapture(event.pointerId)) move.releasePointerCapture(event.pointerId);
    post("release");
  }
  for (const type of ["pointercancel", "pointerup", "lostpointercapture"]) move.addEventListener(type, release);
});
