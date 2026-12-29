"use strict";

const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const DOCUMENT = pathToFileURL(path.join(__dirname, "browser-annotation-toolbar.html")).href;
const PRELOAD = path.join(__dirname, "browser-annotation-toolbar-preload.js");
const HEIGHT = 40;
const INSET = 16;
const clamp = (value, min, max) => Math.min(Math.max(min, value), Math.max(min, max));

// 49173 webview b6CF.j mounts JbtR.g in a portal above its <webview>.
// MiniCode keeps webviewTag disabled. A tightly bounded sibling view puts
// the same controls above the live page without granting it host actions.
function createAnnotationToolbars(WebContentsView, session) {
  const byEntry = new WeakMap();
  const bySender = new Map();
  let partition;
  function toolbarSession() {
    if (partition) return partition;
    const isolated = session.fromPartition("minicode-browser-annotation-toolbar", { cache: false });
    isolated.setPermissionCheckHandler(() => false);
    isolated.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
    isolated.setDisplayMediaRequestHandler?.((_request, respond) => respond({}));
    isolated.on("will-download", event => event.preventDefault());
    isolated.webRequest.onBeforeRequest((details, respond) => respond({ cancel: details.url !== DOCUMENT }));
    partition = isolated;
    return partition;
  }

  function showOriginal(bar, held) {
    if (!!bar.original === held) return;
    bar.original = held;
    bar.showOriginal?.(held);
  }

  function dispose(entry) {
    const bar = byEntry.get(entry);
    if (!bar) return;
    showOriginal(bar, false);
    byEntry.delete(entry);
    bySender.delete(bar.contents);
    bar.owner.off("closed", bar.close);
    bar.page.off("destroyed", bar.close);
    try {
      if (!bar.owner.isDestroyed()) bar.owner.contentView.removeChildView(bar.view);
    } finally {
      if (!bar.contents.isDestroyed()) bar.contents.close({ waitForBeforeUnload: false });
    }
  }

  function current(bar) {
    return byEntry.get(bar.entry) === bar && !bar.contents.isDestroyed() && !bar.owner.isDestroyed()
      && !bar.page.isDestroyed() && bar.entry.window === bar.owner && bar.entry.view?.webContents === bar.page
      && bar.active();
  }

  function place(bar) {
    if (!current(bar)) return;
    const frame = bar.entry.view.getBounds();
    const inset = Math.round(INSET * bar.zoom);
    const width = Math.min(frame.width - 2 * inset, Math.ceil(bar.width * bar.zoom));
    const height = Math.round(HEIGHT * bar.zoom);
    if (!bar.loaded || width <= 0 || height + 2 * inset > frame.height || !bar.entry.presented) {
      bar.view.setVisible(false);
      return;
    }
    const baseX = Math.round((frame.width - width) / 2);
    // b6CF.j uses the bottom of the renderer rectangle. Rounding the
    // origin and height down independently loses a pixel at half points.
    const requested = bar.entry.lastRequestedBounds?.payload;
    const bottom = Math.round((Number(requested?.y) + Number(requested?.height)) * bar.zoom);
    const correction = bottom - (frame.y + frame.height);
    const baseY = frame.height - inset - height + (Math.abs(correction) <= 2 ? correction : 0);
    const x = clamp(baseX + Math.round(bar.offset.x), inset, frame.width - inset - width);
    const y = clamp(baseY + Math.round(bar.offset.y), inset, baseY);
    bar.offset = { x: x - baseX, y: y - baseY };
    bar.view.setBounds({ x: frame.x + x, y: frame.y + y, width, height });
    bar.view.setVisible(true);
  }

  function paint(bar) {
    if (!bar.loaded || !current(bar)) return;
    if (!bar.state.hasQueuedTweaks || !bar.entry.presented || bar.state.busy) showOriginal(bar, false);
    const zoom = bar.owner.webContents.getZoomFactor?.() || 1;
    const available = Math.max(0, bar.entry.view.getBounds().width / zoom - 2 * INSET);
    if (zoom !== bar.zoom) {
      bar.contents.setZoomFactor(zoom);
      bar.zoom = zoom;
    }
    const command = { type: "annotation-toolbar", token: bar.token, available, suspended: bar.suspended, original: !!bar.original, ...bar.state };
    const serialized = JSON.stringify(command);
    if (bar.lastCommand !== serialized) {
      bar.lastCommand = serialized;
      bar.contents.send("minicode:browserAnnotation:command", command);
    }
    place(bar);
  }

  function sync(entry, descriptor) {
    let bar = byEntry.get(entry);
    if (bar && (!descriptor || !current(bar) || bar.requestId !== descriptor.requestId)) {
      dispose(entry);
      bar = undefined;
    }
    if (!descriptor) return;
    if (bar) {
      bar.state = descriptor.state;
      bar.notify = descriptor.notify;
      bar.showOriginal = descriptor.showOriginal;
      paint(bar);
      return;
    }
    if (!entry.presented || !descriptor.active()) return;
    const owner = entry.window, page = entry.view.webContents;
    const view = new WebContentsView({ webPreferences: {
      preload: PRELOAD, session: toolbarSession(), webviewTag: false, sandbox: true, contextIsolation: true,
      nodeIntegration: false, nodeIntegrationInSubFrames: false, webSecurity: true, devTools: false,
      allowRunningInsecureContent: false, navigateOnDragDrop: false, spellcheck: false,
    } });
    const contents = view.webContents;
    const close = () => { if (byEntry.get(entry) === bar) dispose(entry); };
    bar = { ...descriptor, owner, entry, view, contents, page, close, token: randomUUID(), zoom: 1,
      offset: { x: 0, y: 0 }, width: 0, loaded: false, suspended: false };
    byEntry.set(entry, bar);
    bySender.set(contents, bar);
    view.setVisible(false);
    view.setBackgroundColor("#00000000");
    owner.contentView.addChildView(view);
    owner.once("closed", close);
    page.once("destroyed", close);
    contents.once("destroyed", close);
    contents.once("render-process-gone", close);
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    for (const type of ["will-navigate", "will-frame-navigate", "will-redirect", "will-attach-webview"]) {
      contents.on(type, event => event.preventDefault());
    }
    contents.on("did-navigate", (_event, url) => { if (url !== DOCUMENT) close(); });
    void contents.loadURL(DOCUMENT).then(() => {
      if (!current(bar) || contents.getURL() !== DOCUMENT) return close();
      bar.loaded = true;
      paint(bar);
    }).catch(close);
  }

  function setSuspended(entry, suspended) {
    const bar = byEntry.get(entry);
    if (!bar || bar.suspended === suspended) return;
    bar.suspended = suspended;
    paint(bar);
  }

  function receive(event, message) {
    const bar = bySender.get(event.sender);
    if (!bar || !bar.loaded || !current(bar) || message?.token !== bar.token || !event.senderFrame
      || event.senderFrame !== bar.contents.mainFrame || bar.contents.getURL() !== DOCUMENT) return false;
    const { action, width, dx, dy } = message;
    if (action === "size" && Number.isFinite(width) && width > 0 && width <= 4096) {
      bar.width = width;
      place(bar);
      return true;
    }
    if (action === "restore" && bar.original) {
      showOriginal(bar, false);
      paint(bar);
      return true;
    }
    if (!bar.entry.presented || !bar.width) return false;
    if (action === "original") {
      if (!bar.state.hasQueuedTweaks || bar.state.busy || !bar.state.count) return false;
      showOriginal(bar, true);
      paint(bar);
      return true;
    }
    if (action === "grab") bar.drag = bar.offset;
    else if (action === "release") bar.drag = undefined;
    else if (action === "reset") bar.offset = { x: 0, y: 0 };
    else if (action === "step" || action === "drag") {
      const start = action === "step" ? bar.offset : bar.drag;
      if (!start || !Number.isFinite(dx) || !Number.isFinite(dy)) return false;
      const scale = action === "step" ? bar.zoom : 1;
      bar.offset = { x: start.x + dx * scale, y: start.y + dy * scale };
    } else {
      if (!["capture", "exit", "toggle", "discard", "send", "add"].includes(action)) return false;
      if (!bar.state.count || bar.state.busy) return false;
      if (action === "send" && (!bar.state.canSubmit || !bar.owner.isFocused() || !bar.contents.isFocused())) return false;
      bar.notify(action);
      return true;
    }
    place(bar);
    return true;
  }

  return { dispose, receive, setSuspended, sync };
}

module.exports = { createAnnotationToolbars };
