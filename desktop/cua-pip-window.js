"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { atomicWriteTextSync, readJsonFileWithRecovery } = require("./utils");

const CUA_PIP_FRAME_CHANNEL = "minicode:cuaPip:frame";
const CUA_PIP_STATE_CHANNEL = "minicode:cuaPip:state";
const CUA_PIP_CONTROL_CHANNEL = "minicode:cuaPip:control";
const PIP_POSITIONS = Object.freeze(["bottom-right", "bottom-left", "top-right", "top-left"]);
const DEFAULT_PIP_WIDTH = 360;
const DEFAULT_PIP_HEIGHT = 240;
const MIN_PIP_WIDTH = 260;
const MIN_PIP_HEIGHT = 176;
const MAX_PIP_WIDTH = 640;
const MAX_PIP_HEIGHT = 480;

function isChineseLocale(locale) {
  return /^zh(?:[-_](?:cn|sg|hans.*))?$/i.test(String(locale || ""));
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildCuaPipHtml({ darkMode = true, locale = "en-US" } = {}) {
  const zh = isChineseLocale(locale);
  const bg = darkMode ? "#111318" : "#f7f8fa";
  const fg = darkMode ? "#f3f4f6" : "#111827";
  const border = darkMode ? "rgba(255,255,255,0.14)" : "rgba(17,24,39,0.14)";
  const btnBg = darkMode ? "rgba(255,255,255,0.08)" : "rgba(17,24,39,0.06)";
  const labels = {
    title: zh ? "自动化实时监控" : "Live Automation Preview",
    waiting: zh ? "等待画面帧…" : "Waiting for preview frame…",
    returnMain: zh ? "切回主窗" : "Return",
    expandSidebar: zh ? "侧栏" : "Sidebar",
    sendPet: zh ? "宠物" : "Pet",
    moveCorner: zh ? "切换角落" : "Corner",
    hideChat: zh ? "隐藏本会话" : "Hide chat",
    hideAll: zh ? "隐藏全部" : "Hide all",
  };

  return `<!doctype html>
<html lang="${escapeHtml(locale)}">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'">
  <title>${escapeHtml(labels.title)}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; height: 100%; overflow: hidden; background: ${bg}; color: ${fg}; font: 12px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; user-select: none; }
    .shell { display: flex; flex-direction: column; width: 100%; height: 100%; border: 1px solid ${border}; border-radius: 10px; overflow: hidden; }
    .header { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 6px 8px; border-bottom: 1px solid ${border}; -webkit-app-region: drag; }
    .title { font-weight: 600; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .actions { display: flex; align-items: center; gap: 4px; -webkit-app-region: no-drag; }
    button { border: 1px solid ${border}; background: ${btnBg}; color: ${fg}; border-radius: 6px; padding: 2px 6px; font-size: 10px; cursor: pointer; }
    button:hover { opacity: 0.85; }
    .stage { position: relative; flex: 1; display: flex; align-items: center; justify-content: center; overflow: hidden; background: #000; }
    #pip-frame { width: 100%; height: 100%; object-fit: contain; display: none; }
    #pip-placeholder { color: rgba(255,255,255,0.65); font-size: 11px; }
    #pip-cursor { position: absolute; width: 14px; height: 14px; border-radius: 999px; border: 2px solid #fff; background: rgba(59,130,246,0.85); pointer-events: none; transform: translate(-50%, -50%); transition: left 120ms ease-out, top 120ms ease-out; display: none; box-shadow: 0 0 8px rgba(59,130,246,0.9); }
    .footer { display: flex; align-items: center; justify-content: space-between; gap: 4px; padding: 5px 8px; border-top: 1px solid ${border}; }
  </style>
</head>
<body>
  <div class="shell">
    <div class="header">
      <span class="title" id="pip-title">${escapeHtml(labels.title)}</span>
      <div class="actions">
        <button id="btn-pos" type="button">${escapeHtml(labels.moveCorner)}</button>
        <button id="btn-sidebar" type="button">${escapeHtml(labels.expandSidebar)}</button>
        <button id="btn-return" type="button">${escapeHtml(labels.returnMain)}</button>
      </div>
    </div>
    <div class="stage" id="pip-stage">
      <img id="pip-frame" alt="${escapeHtml(labels.title)}" />
      <span id="pip-placeholder">${escapeHtml(labels.waiting)}</span>
      <div id="pip-cursor"></div>
    </div>
    <div class="footer">
      <button id="btn-pet" type="button">${escapeHtml(labels.sendPet)}</button>
      <div class="actions">
        <button id="btn-hide-chat" type="button">${escapeHtml(labels.hideChat)}</button>
        <button id="btn-hide-all" type="button">${escapeHtml(labels.hideAll)}</button>
      </div>
    </div>
  </div>
  <script>
    (function () {
      var bridge = window.minicodeCuaPipBridge;
      var img = document.getElementById("pip-frame");
      var placeholder = document.getElementById("pip-placeholder");
      var titleEl = document.getElementById("pip-title");
      var cursorEl = document.getElementById("pip-cursor");
      var activeConversationId = null;

      function bind(id, action) {
        var btn = document.getElementById(id);
        if (btn && bridge && typeof bridge.control === "function") {
          btn.addEventListener("click", function () {
            void bridge.control(action, { conversationId: activeConversationId }).catch(function () {});
          });
        }
      }
      bind("btn-pos", "toggle-position");
      bind("btn-sidebar", "expand-sidebar");
      bind("btn-return", "return-to-main");
      bind("btn-pet", "send-to-pet");
      bind("btn-hide-chat", "hide-chat");
      bind("btn-hide-all", "hide-all");

      if (bridge && typeof bridge.onFrame === "function") {
        bridge.onFrame(function (frame) {
          if (!frame || typeof frame !== "object") return;
          if (frame.conversationId) activeConversationId = frame.conversationId;
          if (frame.title && titleEl) titleEl.textContent = String(frame.title);
          if (typeof frame.dataUrl === "string" && frame.dataUrl.indexOf("data:image/") === 0) {
            img.src = frame.dataUrl;
            img.style.display = "block";
            placeholder.style.display = "none";
          }
          if (frame.cursor && frame.cursor.visible && Number.isFinite(frame.cursor.x) && Number.isFinite(frame.cursor.y)) {
            var w = Number(frame.width) > 0 ? Number(frame.width) : 1;
            var h = Number(frame.height) > 0 ? Number(frame.height) : 1;
            cursorEl.style.left = Math.max(0, Math.min(100, (frame.cursor.x / w) * 100)) + "%";
            cursorEl.style.top = Math.max(0, Math.min(100, (frame.cursor.y / h) * 100)) + "%";
            cursorEl.style.display = "block";
          } else {
            cursorEl.style.display = "none";
          }
        });
      }
      if (bridge && typeof bridge.onState === "function") {
        bridge.onState(function (state) {
          if (state && state.conversationId) activeConversationId = state.conversationId;
        });
      }
    })();
  </script>
</body>
</html>`;
}

function createCuaPipWindowController({
  BrowserWindow,
  ipcMain = null,
  screen = null,
  nativeTheme = null,
  app = null,
  preferencesPath = "",
  preloadPath = path.join(__dirname, "cua-pip-preload.js"),
  getLocale = () => "en-US",
  onReturnToMain = () => {},
  onExpandToSidebar = () => {},
  onSendToPet = () => {},
  onStateChanged = () => {},
  logger = () => {},
  platform = process.platform,
} = {}) {
  let pipWin = null;
  let ipcRegistered = false;
  let displayListenersAttached = false;
  let disposed = false;
  let rendererReady = false;
  let pendingFrame = null;
  let pendingState = null;
  let saveTimer = null;
  let dirtyPersisted = false;
  let activeConversationId = null;
  let lastFrame = null;

  let persisted = {
    position: "bottom-right",
    width: DEFAULT_PIP_WIDTH,
    height: DEFAULT_PIP_HEIGHT,
    hiddenGlobally: false,
    hiddenConversations: [],
  };

  const resolvePrefsPath = () => {
    if (preferencesPath) return preferencesPath;
    if (typeof app?.getPath === "function") {
      return path.join(app.getPath("userData"), "cua-pip-state.json");
    }
    return "";
  };

  const loadPersisted = () => {
    const file = resolvePrefsPath();
    if (!file || !fs.existsSync(file)) return;
    const { value } = readJsonFileWithRecovery(file, {
      fallback: () => ({}),
      validate: parsed => Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed)),
      logger,
    });
    if (PIP_POSITIONS.includes(value.position)) persisted.position = value.position;
    if (Number.isFinite(Number(value.width))) {
      persisted.width = Math.max(MIN_PIP_WIDTH, Math.min(MAX_PIP_WIDTH, Math.round(Number(value.width))));
    }
    if (Number.isFinite(Number(value.height))) {
      persisted.height = Math.max(MIN_PIP_HEIGHT, Math.min(MAX_PIP_HEIGHT, Math.round(Number(value.height))));
    }
    if (typeof value.hiddenGlobally === "boolean") persisted.hiddenGlobally = value.hiddenGlobally;
    if (Array.isArray(value.hiddenConversations)) {
      persisted.hiddenConversations = Array.from(new Set(
        value.hiddenConversations.filter(id => typeof id === "string" && id.trim()).map(id => id.trim()),
      )).slice(-200);
    }
  };

  const savePersisted = () => {
    dirtyPersisted = false;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    const file = resolvePrefsPath();
    if (!file) return;
    try {
      atomicWriteTextSync(file, `${JSON.stringify(persisted, null, 2)}\n`);
    } catch (error) {
      logger(`[cua-pip] failed to persist PiP state: ${error?.message || error}`);
    }
  };

  const scheduleSavePersisted = () => {
    dirtyPersisted = true;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (dirtyPersisted) savePersisted();
    }, 250);
    saveTimer.unref?.();
  };

  const flushPersisted = () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (dirtyPersisted) savePersisted();
  };

  loadPersisted();

  const resolveIpcMain = () => {
    if (ipcMain) return ipcMain;
    try { return require("electron").ipcMain || null; } catch { return null; }
  };

  const computeBounds = () => {
    let workArea = { x: 0, y: 0, width: 1440, height: 900 };
    try {
      const display = screen?.getPrimaryDisplay?.();
      if (display?.workArea) workArea = display.workArea;
    } catch { /* fallback */ }
    const margin = 16;
    const width = Math.min(persisted.width, Math.max(MIN_PIP_WIDTH, workArea.width - margin * 2));
    const height = Math.min(persisted.height, Math.max(MIN_PIP_HEIGHT, workArea.height - margin * 2));
    const rightX = workArea.x + workArea.width - width - margin;
    const leftX = workArea.x + margin;
    const bottomY = workArea.y + workArea.height - height - margin;
    const topY = workArea.y + margin;
    switch (persisted.position) {
      case "bottom-left": return { x: leftX, y: bottomY, width, height };
      case "top-right": return { x: rightX, y: topY, width, height };
      case "top-left": return { x: leftX, y: topY, width, height };
      case "bottom-right":
      default: return { x: rightX, y: bottomY, width, height };
    }
  };

  const applyBounds = () => {
    if (!pipWin || pipWin.isDestroyed?.()) return;
    pipWin.setBounds?.(computeBounds());
  };

  const onDisplayChange = () => {
    if (!disposed) applyBounds();
  };

  const attachDisplayListeners = () => {
    if (displayListenersAttached || typeof screen?.on !== "function") return;
    displayListenersAttached = true;
    screen.on("display-added", onDisplayChange);
    screen.on("display-removed", onDisplayChange);
    screen.on("display-metrics-changed", onDisplayChange);
  };

  const detachDisplayListeners = () => {
    if (!displayListenersAttached || typeof screen?.removeListener !== "function") return;
    displayListenersAttached = false;
    screen.removeListener("display-added", onDisplayChange);
    screen.removeListener("display-removed", onDisplayChange);
    screen.removeListener("display-metrics-changed", onDisplayChange);
  };

  const getState = () => ({
    visible: Boolean(pipWin && !pipWin.isDestroyed?.() && pipWin.isVisible?.()),
    position: persisted.position,
    width: persisted.width,
    height: persisted.height,
    conversationId: activeConversationId,
    hiddenGlobally: persisted.hiddenGlobally,
    hiddenConversations: [...persisted.hiddenConversations],
    hasFrame: Boolean(lastFrame),
  });

  const sendFrameToPip = (frame) => {
    if (!frame || !pipWin || pipWin.isDestroyed?.()) return false;
    if (!rendererReady) {
      pendingFrame = frame;
      return false;
    }
    pipWin.webContents?.send?.(CUA_PIP_FRAME_CHANNEL, frame);
    return true;
  };

  const publishState = () => {
    const state = getState();
    if (pipWin && !pipWin.isDestroyed?.()) {
      if (rendererReady) {
        pipWin.webContents?.send?.(CUA_PIP_STATE_CHANNEL, state);
      } else {
        pendingState = state;
      }
    }
    try { onStateChanged(state); } catch { /* ignore */ }
    return state;
  };

  const hide = () => {
    if (pipWin && !pipWin.isDestroyed?.()) {
      pipWin.hide?.();
    }
    return publishState();
  };

  const setHiddenGlobally = (hidden) => {
    persisted.hiddenGlobally = Boolean(hidden);
    savePersisted();
    if (persisted.hiddenGlobally) return hide();
    return publishState();
  };

  const setHiddenForChat = (conversationId, hidden = true) => {
    const cid = typeof conversationId === "string" ? conversationId.trim() : "";
    if (!cid) return getState();
    const set = new Set(persisted.hiddenConversations);
    if (hidden) set.add(cid);
    else set.delete(cid);
    persisted.hiddenConversations = [...set].slice(-200);
    savePersisted();
    if (hidden && activeConversationId === cid) return hide();
    return publishState();
  };

  const setPosition = (position) => {
    if (!PIP_POSITIONS.includes(position)) {
      throw new TypeError(`Unsupported PiP position: ${String(position)}`);
    }
    persisted.position = position;
    savePersisted();
    applyBounds();
    return publishState();
  };

  const togglePosition = () => {
    const idx = PIP_POSITIONS.indexOf(persisted.position);
    const next = PIP_POSITIONS[(idx + 1) % PIP_POSITIONS.length];
    return setPosition(next);
  };

  const handleControl = async (action, payload = {}) => {
    const cid = (typeof payload.conversationId === "string" && payload.conversationId.trim())
      ? payload.conversationId.trim()
      : activeConversationId;
    switch (action) {
      case "return-to-main":
        hide();
        await onReturnToMain(cid);
        return { ok: true, action, conversationId: cid, state: getState() };
      case "expand-sidebar":
        hide();
        await onExpandToSidebar(cid);
        return { ok: true, action, conversationId: cid, state: getState() };
      case "send-to-pet":
        hide();
        await onSendToPet({ conversationId: cid, frame: lastFrame });
        return { ok: true, action, conversationId: cid, state: getState() };
      case "hide-chat":
        return { ok: true, action, state: setHiddenForChat(cid, true) };
      case "hide-all":
        return { ok: true, action, state: setHiddenGlobally(true) };
      case "toggle-position":
        return { ok: true, action, state: togglePosition() };
      case "close":
      case "hide":
        return { ok: true, action, state: hide() };
      default:
        throw new Error(`Unsupported CUA PiP action: ${String(action || "")}`);
    }
  };

  const ensureIpcHandlers = () => {
    if (ipcRegistered) return;
    const ipc = resolveIpcMain();
    if (!ipc || typeof ipc.handle !== "function") return;
    ipcRegistered = true;
    ipc.handle(CUA_PIP_CONTROL_CHANNEL, (event, payload = {}) => {
      if (!pipWin || pipWin.isDestroyed?.() || !event?.sender || event.sender !== pipWin.webContents) {
        const err = new Error("Untrusted CUA PiP IPC sender.");
        err.code = "ERR_UNTRUSTED_IPC_SENDER";
        throw err;
      }
      return handleControl(payload?.action, payload);
    });
  };

  const removeIpcHandlers = () => {
    if (!ipcRegistered) return;
    ipcRegistered = false;
    const ipc = resolveIpcMain();
    if (ipc && typeof ipc.removeHandler === "function") {
      try { ipc.removeHandler(CUA_PIP_CONTROL_CHANNEL); } catch { /* ignore */ }
    }
  };

  const ensureWindow = () => {
    if (disposed || typeof BrowserWindow !== "function") return null;
    if (pipWin && !pipWin.isDestroyed?.()) return pipWin;
    ensureIpcHandlers();
    const bounds = computeBounds();
    const platformOptions = platform === "darwin"
      ? { type: "panel" }
      : platform === "win32"
        ? { accentColor: false, roundedCorners: false, thickFrame: false }
        : {};
    const win = new BrowserWindow({
      ...bounds,
      minWidth: MIN_PIP_WIDTH,
      minHeight: MIN_PIP_HEIGHT,
      maxWidth: MAX_PIP_WIDTH,
      maxHeight: MAX_PIP_HEIGHT,
      frame: false,
      resizable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      title: isChineseLocale(getLocale()) ? "自动化实时监控" : "Live Automation Preview",
      backgroundColor: nativeTheme?.shouldUseDarkColors === false ? "#f7f8fa" : "#111318",
      autoHideMenuBar: true,
      ...platformOptions,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    });
    pipWin = win;
    win.setMenuBarVisibility?.(false);
    win.setAlwaysOnTop?.(true, "floating");
    if (platform === "darwin") {
      win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    } else {
      win.setVisibleOnAllWorkspaces?.(true);
    }
    win.webContents?.setWindowOpenHandler?.(() => ({ action: "deny" }));
    win.webContents?.on?.("will-navigate", (event, url) => {
      if (!String(url || "").startsWith("data:text/html;")) event.preventDefault();
    });
    win.on("resize", () => {
      if (win.isDestroyed?.()) return;
      const b = win.getBounds?.();
      if (b && Number.isFinite(b.width) && Number.isFinite(b.height)) {
        persisted.width = Math.max(MIN_PIP_WIDTH, Math.min(MAX_PIP_WIDTH, Math.round(b.width)));
        persisted.height = Math.max(MIN_PIP_HEIGHT, Math.min(MAX_PIP_HEIGHT, Math.round(b.height)));
        scheduleSavePersisted();
      }
    });
    win.on("closed", () => {
      flushPersisted();
      if (pipWin === win) {
        pipWin = null;
        rendererReady = false;
        pendingFrame = null;
        pendingState = null;
      }
      removeIpcHandlers();
      publishState();
    });
    attachDisplayListeners();
    const supportsFinishLoad = typeof win.webContents?.once === "function";
    rendererReady = !supportsFinishLoad;
    if (supportsFinishLoad) {
      win.webContents.once("did-finish-load", () => {
        if (pipWin !== win || win.isDestroyed?.()) return;
        rendererReady = true;
        const replayState = pendingState || getState();
        pendingState = null;
        win.webContents?.send?.(CUA_PIP_STATE_CHANNEL, replayState);
        const replayFrame = pendingFrame || lastFrame;
        pendingFrame = null;
        if (replayFrame) {
          win.webContents?.send?.(CUA_PIP_FRAME_CHANNEL, replayFrame);
        }
      });
    }
    const html = buildCuaPipHtml({
      darkMode: nativeTheme?.shouldUseDarkColors !== false,
      locale: getLocale(),
    });
    // Load static HTML shell ONCE; all video/screenshot frames flow incrementally via IPC.
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    return win;
  };

  const show = ({ conversationId = activeConversationId, force = false } = {}) => {
    if (disposed) return getState();
    const cid = typeof conversationId === "string" && conversationId.trim() ? conversationId.trim() : activeConversationId;
    if (cid) activeConversationId = cid;
    if (force) {
      if (persisted.hiddenGlobally) persisted.hiddenGlobally = false;
      if (cid && persisted.hiddenConversations.includes(cid)) {
        persisted.hiddenConversations = persisted.hiddenConversations.filter(item => item !== cid);
      }
      savePersisted();
    } else {
      if (persisted.hiddenGlobally) return getState();
      if (cid && persisted.hiddenConversations.includes(cid)) return getState();
    }
    const win = ensureWindow();
    if (!win) return getState();
    applyBounds();
    if (typeof win.showInactive === "function") win.showInactive();
    else win.show?.();
    const state = publishState();
    if (lastFrame && (!cid || lastFrame.conversationId === cid)) {
      sendFrameToPip(lastFrame);
    }
    return state;
  };

  const pushFrame = (frame = {}) => {
    if (disposed || !frame || typeof frame !== "object") return { delivered: false };
    const dataUrl = typeof frame.dataUrl === "string" ? frame.dataUrl.trim() : "";
    if (dataUrl && !dataUrl.startsWith("data:image/")) {
      throw new TypeError("CUA PiP preview frame must be a data:image/* URL.");
    }
    const cid = typeof frame.conversationId === "string" && frame.conversationId.trim()
      ? frame.conversationId.trim()
      : activeConversationId;
    if (cid) activeConversationId = cid;
    const normalized = {
      conversationId: cid,
      title: typeof frame.title === "string" ? frame.title : "",
      dataUrl: dataUrl || lastFrame?.dataUrl || "",
      width: Number.isFinite(Number(frame.width)) ? Number(frame.width) : (lastFrame?.width || 1280),
      height: Number.isFinite(Number(frame.height)) ? Number(frame.height) : (lastFrame?.height || 720),
      cursor: frame.cursor && typeof frame.cursor === "object"
        ? {
            visible: Boolean(frame.cursor.visible),
            x: Number(frame.cursor.x) || 0,
            y: Number(frame.cursor.y) || 0,
          }
        : (lastFrame?.cursor || { visible: false, x: 0, y: 0 }),
      updatedAt: Date.now(),
    };
    lastFrame = normalized;
    if (frame.autoShow === true) {
      show({ conversationId: cid, force: false });
    }
    if (pipWin && !pipWin.isDestroyed?.() && pipWin.isVisible?.()) {
      const delivered = sendFrameToPip(normalized);
      return { delivered, queued: !delivered, state: getState() };
    }
    return { delivered: false, queued: false, state: getState() };
  };

  const dispose = () => {
    disposed = true;
    flushPersisted();
    detachDisplayListeners();
    removeIpcHandlers();
    rendererReady = false;
    pendingFrame = null;
    pendingState = null;
    if (pipWin && !pipWin.isDestroyed?.()) {
      pipWin.destroy?.();
    }
    pipWin = null;
  };

  return {
    open: show,
    show,
    hide,
    pushFrame,
    setPosition,
    togglePosition,
    setHiddenForChat,
    setHiddenGlobally,
    handleControl,
    getState,
    getWindow: () => pipWin,
    dispose,
  };
}

module.exports = {
  CUA_PIP_FRAME_CHANNEL,
  CUA_PIP_STATE_CHANNEL,
  CUA_PIP_CONTROL_CHANNEL,
  PIP_POSITIONS,
  buildCuaPipHtml,
  createCuaPipWindowController,
};
