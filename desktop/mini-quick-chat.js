"use strict";

const path = require("node:path");
const { closeWindowsAfterDraftCommit } = require("./window-lifecycle");

const QUICK_CHAT_GATE = "1532120159";
const WINDOW_KIND = "mini-quick-chat";

// pu3n.Pe / Quid.nb: this gate has an actual bootstrap owner in Codex.
function quickChatEnabled(platform, readFeatureGate) {
  return platform === "darwin" && readFeatureGate(QUICK_CHAT_GATE) === true;
}

function createMiniQuickChat({ BrowserWindow, screen, windowManager, readFeatureGate,
  getRuntimeConfig, getAppshotState, frontmostWindow, onRouteReleased, onClosed, onError, platform = process.platform }) {
  let window = null;
  let creating = null;
  let route = null;
  let ready = false;
  let disposing = false;
  let focusRequest = 0;
  let previousExternalTarget = null;
  const isEnabled = () => quickChatEnabled(platform, readFeatureGate);
  const isOpen = () => Boolean(window && !window.isDestroyed() && window.isVisible());
  const publishVisibility = () => window?.webContents.send("minicode:miniQuickChat:visibility", isOpen());
  const hide = () => {
    focusRequest++;
    if (!isOpen()) return;
    window.setFocusable(false);
    window.hide();
    publishVisibility();
  };
  const prepareClose = () => {
    focusRequest++;
    disposing = true;
    if (window && !window.isDestroyed()) {
      const record = windowManager.getAuxiliaryWindowRecord(window);
      record.nativeCloseAttempt = true;
    }
  };
  const createWindow = async () => {
    const primaryTarget = windowManager.getFrontendTarget();
    const target = primaryTarget.type === "url"
      ? { type: "url", value: new URL("mini-quick-chat.html", primaryTarget.value).href }
      : { type: "file", value: path.join(path.dirname(primaryTarget.value), "mini-quick-chat.html") };
    const workArea = screen.getPrimaryDisplay().workArea;
    const width = Math.min(330, workArea.width - 32) + 32;
    // Eb1N / O3F3: the composer is 330px wide and 40px tall before measurement,
    // with 16px of transparent clearance. Subsequent size comes from its DOM.
    const win = new BrowserWindow({ width, height: 72,
      x: workArea.x + workArea.width - width, y: workArea.y,
      frame: false, transparent: true, backgroundColor: "#00000000", show: false,
      focusable: false, resizable: false, maximizable: false, minimizable: false,
      skipTaskbar: true, title: "MiniCode Mini",
      webPreferences: { preload: path.join(__dirname, "mini-quick-chat-preload.js"),
        contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false } });
    const record = windowManager.registerAuxiliaryWindow(win, {
      kind: WINDOW_KIND, windowOwnerId: WINDOW_KIND, runtime: getRuntimeConfig() });
    window = win;
    ready = false;
    route = null;
    win.setMenuBarVisibility(false);
    win.setAlwaysOnTop(true, "floating");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.on("close", event => { if (!disposing) { event.preventDefault(); hide(); } });
    win.on("closed", () => {
      if (window !== win) return;
      window = null; ready = false; route = null; previousExternalTarget = null;
      onClosed(record);
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event, url) => {
      if (!windowManager.isTrustedRendererUrl(target, url)) event.preventDefault();
    });
    win.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) { ready = false; route = null; onRouteReleased(win.webContents.id); }
    });
    win.webContents.on("render-process-gone", () => { ready = false; route = null; onRouteReleased(win.webContents.id); });
    try {
      if (target.type === "url") await win.loadURL(target.value);
      else await win.loadFile(target.value);
    } catch (error) { win.destroy(); throw error; }
    return win;
  };
  return {
    isEnabled,
    isOpen,
    getWindow: () => window,
    async open() {
      if (!isEnabled() || disposing) return false;
      const requestId = ++focusRequest;
      // Resolve the actual external target before this window can take focus.
      const externalTarget = await frontmostWindow();
      if (requestId !== focusRequest || disposing) return false;
      if (!window) creating ??= createWindow().finally(() => { creating = null; });
      const win = creating ? await creating : window;
      if (requestId !== focusRequest || disposing || win.isDestroyed()) return false;
      if (externalTarget) previousExternalTarget = externalTarget;
      win.showInactive();
      win.setFocusable(true);
      win.focus();
      publishVisibility();
      if (ready) win.webContents.send("minicode:miniQuickChat:focus");
      return true;
    },
    hide,
    publishRoute(next) {
      const wasReady = ready;
      route = next;
      ready = route.canAccept;
      if (ready && !wasReady) {
        if (isOpen()) window.webContents.send("minicode:miniQuickChat:focus");
      }
    },
    resize({ width, height }) {
      const bounds = window.getBounds();
      window.setBounds({ ...bounds, width: Math.ceil(width), height: Math.ceil(height) });
    },
    publishAppshotState(state) {
      if (window && !window.isDestroyed()) window.webContents.send("minicode:appshots:stateChanged", state);
    },
    handleQuickChatAppshotShortcut(threadTarget = null, { preferVisibleMini = false, onUnavailable, target } = {}) {
      const win = window;
      const focused = BrowserWindow.getFocusedWindow();
      if (!isEnabled() || !getAppshotState().hasAcceptedIntro || !isOpen() || !ready || !route?.allowed || !route.canAccept
        || !preferVisibleMini && focused && focused !== win) return false;
      const selectedTarget = Promise.resolve(target ?? previousExternalTarget ?? frontmostWindow());
      void selectedTarget.then(externalTarget => {
        if (!externalTarget || window !== win || win.isDestroyed() || !isEnabled() || !getAppshotState().hasAcceptedIntro
          || !ready || !route?.allowed || !route.canAccept || !isOpen()) {
          if (preferVisibleMini) onUnavailable?.();
          return;
        }
        previousExternalTarget = externalTarget;
        win.webContents.send("minicode:appshots:shortcut", { destination: "current", target: externalTarget, threadTarget });
      }).catch(onError);
      return true;
    },
    prepareClose,
    cancelClose() { disposing = false; },
    async dispose({ timeoutMs = 8_000 } = {}) {
      prepareClose();
      if (window && !window.isDestroyed()) {
        await closeWindowsAfterDraftCommit([window], { timeoutMs, forceOnTimeout: true });
      }
    },
  };
}

module.exports = { createMiniQuickChat, quickChatEnabled, QUICK_CHAT_GATE, WINDOW_KIND };
