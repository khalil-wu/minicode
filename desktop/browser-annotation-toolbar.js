"use strict";

const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const DOCUMENT = pathToFileURL(path.join(__dirname, "browser-annotation-toolbar.html")).href;
const PRELOAD = path.join(__dirname, "browser-annotation-toolbar-preload.js");
const HEIGHT = 40;
const INSET = 16;
const clamp = (value, min, max) => Math.min(Math.max(min, value), Math.max(min, max));

// Load just the local Vite entry and the exact static imports declared by
// that document. No desktop scheme, URL from a guest, or directory blanket.
function editorResources(directory) {
  const root = fs.realpathSync(directory);
  const resolve = relative => {
    const file = path.resolve(root, relative);
    if (fs.realpathSync(file) !== file || !fs.statSync(file).isFile()) throw new Error("Invalid editor asset");
    return file;
  };
  const file = resolve("browser-comment-editor.html");
  const document = pathToFileURL(file).href;
  const allowed = new Map([[document, "mainFrame"]]);
  const html = fs.readFileSync(file, "utf8");
  for (const [, asset, extension] of html.matchAll(/\b(?:href|src)="(\.\/assets\/[\w.-]+\.(js|css))"/g)) {
    allowed.set(pathToFileURL(resolve(asset)).href, extension === "js" ? "script" : "stylesheet");
  }
  if (![...allowed.values()].includes("script")) throw new Error("Missing editor script");
  return { document, allowed };
}

// 49173 early-bootstrap-601 edc / edh. Keep the outer eight DIP for
// resizing the owner. The card's drag limits remain relative to the guest.
function editorInsets(bar) {
  const { x, y, width, height } = bar.entry.view.getBounds();
  const owner = bar.owner.getContentBounds();
  return [y <= 0 ? 8 : 0, x + width >= owner.width ? 8 : 0,
    y + height >= owner.height ? 8 : 0, x <= 0 ? 8 : 0];
}

function receiveEditor(bar, control) {
  const action = control?.action;
  if (action === "mounted") {
    if (bar.ready) return false;
    clearTimeout(bar.timeout);
    bar.ready = true;
    bar.notify({ action });
    return true;
  }
  if (!bar.ready || !bar.entry.presented || bar.state.busy) return false;
  const { text, revision } = control || {};
  if (action === "move") {
    const { x, y } = control.offset || {};
    if (![x, y].every(Number.isFinite) || Math.abs(x) > 65536 || Math.abs(y) > 65536) return false;
    bar.notify({ action, offset: { x, y } });
  } else if (action === "preview-comment") {
    const { values } = control;
    if (!Number.isSafeInteger(revision) || revision <= bar.revision
      || !values || typeof values !== "object" || Array.isArray(values)) return false;
    const keys = new Set(bar.state.adjusting.declarations.map(item => item.property));
    if (typeof bar.state.adjusting.text === "string") keys.add("text");
    for (const [key, value] of Object.entries(values)) {
      if (!keys.has(key) || typeof value !== "string" || value.length > 4096) return false;
    }
    bar.revision = revision;
    bar.notify({ action, values, revision });
  } else if (action === "save" || action === "submit-direct" || action === "update-text") {
    if (typeof text !== "string" || text.length > 65536) return false;
    if (action !== "update-text") {
      if (bar.state.blocked || revision !== bar.state.adjusting.revision || bar.revision !== bar.state.acknowledged) return false;
      if (action === "submit-direct" && (!bar.state.canSend || bar.state.editing
        || !bar.owner.isFocused() || !bar.contents.isFocused())) return false;
    }
    bar.notify(action === "update-text" ? { action, text } : { action, text, revision });
  } else if (action === "toggle" || action === "cancel" || (action === "delete-comment" && bar.state.editing)) {
    bar.notify({ action });
  } else return false;
  return true;
}

// 49173 webview b6CF.j mounts JbtR.g in a portal above its <webview>.
// MiniCode keeps webviewTag disabled. A tightly bounded sibling view puts
// the same controls above the live page without granting it host actions.
function createAnnotationToolbars(WebContentsView, session, getEditorDirectory) {
  const byEntry = new WeakMap();
  const bySender = new Map();
  let partition, resources;
  function toolbarSession() {
    if (partition) return partition;
    const isolated = session.fromPartition("minicode-browser-annotation-toolbar", { cache: false });
    isolated.setPermissionCheckHandler(() => false);
    isolated.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
    isolated.setDisplayMediaRequestHandler?.((_request, respond) => respond({}));
    isolated.on("will-download", event => event.preventDefault());
    isolated.webRequest.onBeforeRequest((details, respond) => {
      const sender = [...bySender.values()].find(bar => bar.contents.id === details.webContentsId);
      const allowed = sender && (sender.editor
        ? resources.allowed.has(details.url) && resources.allowed.get(details.url) === details.resourceType
        : details.url === DOCUMENT);
      respond({ cancel: !allowed });
    });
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
    clearTimeout(bar.timeout);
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
    if (bar.editor) {
      const visible = !!(bar.loaded && bar.ready && bar.entry.presented && frame.width && frame.height);
      if (visible) {
        const [top, right, bottom, left] = editorInsets(bar);
        bar.view.setBounds({ x: frame.x + left, y: frame.y + top, width: Math.max(1, frame.width - left - right),
          height: Math.max(1, frame.height - top - bottom) });
      }
      bar.view.setVisible(visible);
      if (visible && !bar.shown && bar.owner.isFocused()) bar.contents.focus();
      bar.shown ||= visible;
      return;
    }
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
    const command = { type: "annotation-toolbar", token: bar.token, ...(bar.editor
      ? { editor: { ...bar.state, insets: editorInsets(bar).map(value => value / zoom) } }
      : { available, suspended: bar.suspended, original: !!bar.original, ...bar.state }) };
    const serialized = JSON.stringify(command);
    if (bar.lastCommand !== serialized) {
      bar.lastCommand = serialized;
      bar.contents.send("minicode:browserAnnotation:command", command);
    }
    place(bar);
  }

  function sync(entry, descriptor) {
    let bar = byEntry.get(entry);
    if (bar && (!descriptor || !current(bar) || bar.requestId !== descriptor.requestId || bar.editor !== descriptor.editor)) {
      dispose(entry);
      bar = undefined;
    }
    if (!descriptor) return;
    if (bar) {
      bar.active = descriptor.active;
      bar.state = descriptor.state;
      bar.notify = descriptor.notify;
      bar.showOriginal = descriptor.showOriginal;
      paint(bar);
      return;
    }
    if ((!entry.presented && !descriptor.editor) || !descriptor.active()) return;
    if (descriptor.editor) {
      try { resources ??= editorResources(getEditorDirectory()); } catch {
        descriptor.notify({ action: "unavailable" });
        return;
      }
    }
    const owner = entry.window, page = entry.view.webContents;
    const view = new WebContentsView({ webPreferences: {
      preload: PRELOAD, session: toolbarSession(), webviewTag: false, sandbox: true, contextIsolation: true,
      nodeIntegration: false, nodeIntegrationInSubFrames: false, webSecurity: true, devTools: false,
      allowRunningInsecureContent: false, navigateOnDragDrop: false, spellcheck: false,
    } });
    const contents = view.webContents;
    const close = () => {
      if (byEntry.get(entry) !== bar) return;
      dispose(entry);
      if (bar.editor && bar.active()) bar.notify({ action: "unavailable" });
    };
    const document = descriptor.editor ? resources.document : DOCUMENT;
    bar = { ...descriptor, owner, entry, view, contents, page, close, token: randomUUID(), zoom: 1,
      document, revision: 0, offset: { x: 0, y: 0 }, width: 0, loaded: false, suspended: false };
    if (bar.editor) bar.timeout = setTimeout(close, 5000);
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
    contents.on("did-navigate", (_event, url) => { if (url !== document) close(); });
    void contents.loadURL(document).then(() => {
      if (!current(bar) || contents.getURL() !== document) return close();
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
      || event.senderFrame !== bar.contents.mainFrame || bar.contents.getURL() !== bar.document) return false;
    if (bar.editor) {
      if (message.action !== "editor" || !receiveEditor(bar, message.control)) return false;
      if (message.control.action === "mounted") place(bar);
      return true;
    }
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
