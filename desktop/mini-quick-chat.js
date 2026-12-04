"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { closeWindowsAfterDraftCommit } = require("./window-lifecycle");

const QUICK_CHAT_GATE = "1532120159";
const WINDOW_KIND = "mini-quick-chat";
const DEFAULT_MAC_HOTKEY = "Alt+Space";
const DEFAULT_OTHER_HOTKEY = "Super+Alt+P";
const MAC_FALLBACK_HOTKEYS = Object.freeze(["CommandOrControl+Shift+Space", "Alt+Shift+Space"]);

// pu3n.Pe / Quid.nb: this gate has an actual bootstrap owner in Codex.
function quickChatEnabled(platform, readFeatureGate) {
  return platform === "darwin" && readFeatureGate(QUICK_CHAT_GATE) === true;
}

function defaultQuickChatHotkey(platform = process.platform) {
  return platform === "darwin" ? DEFAULT_MAC_HOTKEY : DEFAULT_OTHER_HOTKEY;
}

/**
 * Detect common macOS launcher/system hotkey conflicts for Option+Space (Alt+Space)
 * without requiring a proprietary native helper binary.
 */
function detectMacQuickChatHotkeyConflicts({
  platform = process.platform,
  homeDir = os.homedir(),
  fsModule = fs,
  readPlistText = null,
} = {}) {
  if (platform !== "darwin") return { conflicted: false, conflicts: [] };
  const conflicts = [];
  const checkPlist = (label, plistPath, pattern) => {
    try {
      let text = "";
      if (typeof readPlistText === "function") {
        text = String(readPlistText(plistPath) || "");
      } else if (fsModule.existsSync(plistPath)) {
        text = fsModule.readFileSync(plistPath, "utf8");
      }
      if (text && pattern.test(text)) conflicts.push(label);
    } catch {
      // Ignore unreadable preference plists.
    }
  };
  const prefsDir = path.join(homeDir, "Library", "Preferences");
  // Raycast stores "Option-49" (49 = macOS kVK_Space) in raycastGlobalHotkey.
  checkPlist("Raycast", path.join(prefsDir, "com.raycast.macos.plist"), /raycastGlobalHotkey[\s\S]{0,120}(?:Option-49|Alt-49|Option\+Space)/i);
  // Alfred default/custom Option+Space hotkey check (key 49 + Option mask 524288).
  checkPlist("Alfred", path.join(prefsDir, "com.runningwithcrayons.Alfred-Preferences.plist"), /hotkey\.default[\s\S]{0,160}524288[\s\S]{0,80}49|49[\s\S]{0,80}524288/i);
  return { conflicted: conflicts.length > 0, conflicts };
}

function resolveDisplayWorkArea(screen) {
  try {
    if (screen && typeof screen.getCursorScreenPoint === "function" && typeof screen.getDisplayNearestPoint === "function") {
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      if (display?.workArea) return display.workArea;
    }
  } catch {
    // Fallback to primary display.
  }
  return screen.getPrimaryDisplay().workArea;
}

function createMiniQuickChat({
  BrowserWindow,
  screen,
  windowManager,
  readFeatureGate,
  getRuntimeConfig,
  getAppshotState,
  frontmostWindow,
  onRouteReleased,
  onClosed,
  onError,
  globalShortcut = null,
  app = null,
  detectHotkeyConflicts = detectMacQuickChatHotkeyConflicts,
  restoreExternalFocus = null,
  platform = process.platform,
}) {
  let window = null;
  let creating = null;
  let route = null;
  let ready = false;
  let disposing = false;
  let focusRequest = 0;
  let previousExternalTarget = null;
  let registeredAccelerator = null;
  let hotkeyConflict = null;
  let configuredHotkey = null;
  const isEnabled = () => quickChatEnabled(platform, readFeatureGate);
  const isOpen = () => Boolean(window && !window.isDestroyed() && window.isVisible());
  const publishVisibility = () => window?.webContents.send("minicode:miniQuickChat:visibility", isOpen());
  const publishOverlayAction = (action, extra = {}) => {
    if (window && !window.isDestroyed()) {
      window.webContents.send("minicode:miniQuickChat:overlayAction", { action, ...extra });
    }
  };
  const restorePreviousApplicationFocus = () => {
    if (!previousExternalTarget) return false;
    if (typeof restoreExternalFocus === "function") {
      try {
        restoreExternalFocus(previousExternalTarget);
        return true;
      } catch (error) {
        onError?.(error);
        return false;
      }
    }
    if (platform === "darwin" && app && typeof app.hide === "function") {
      // Only hide the app to restore external foreground focus when no main window is focused.
      const mainFocused = windowManager?.getMainWindows?.()?.some(win => win && !win.isDestroyed?.() && win.isFocused?.());
      if (!mainFocused) {
        try {
          app.hide();
          return true;
        } catch (error) {
          onError?.(error);
        }
      }
    }
    return false;
  };
  const hide = ({ restoreFocus = false } = {}) => {
    focusRequest++;
    if (!isOpen()) return false;
    window.setFocusable(false);
    if (typeof window.blur === "function") {
      try { window.blur(); } catch { /* ignore */ }
    }
    window.hide();
    publishVisibility();
    if (restoreFocus) restorePreviousApplicationFocus();
    return true;
  };
  const unregisterGlobalHotkey = () => {
    if (registeredAccelerator && globalShortcut && typeof globalShortcut.unregister === "function") {
      try { globalShortcut.unregister(registeredAccelerator); } catch { /* ignore */ }
    }
    registeredAccelerator = null;
  };
  const prepareClose = () => {
    focusRequest++;
    disposing = true;
    unregisterGlobalHotkey();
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
    const workArea = resolveDisplayWorkArea(screen);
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
  const open = async () => {
    if (!isEnabled() || disposing) return false;
    const requestId = ++focusRequest;
    // Resolve the actual external target before this window can take focus.
    const externalTarget = await frontmostWindow();
    if (requestId !== focusRequest || disposing) return false;
    if (!window) creating ??= createWindow().finally(() => { creating = null; });
    const win = creating ? await creating : window;
    if (requestId !== focusRequest || disposing || win.isDestroyed()) return false;
    if (externalTarget) previousExternalTarget = externalTarget;
    // Reposition onto cursor display's top-right workArea when opening from hidden state.
    if (!win.isVisible()) {
      const workArea = resolveDisplayWorkArea(screen);
      const bounds = win.getBounds();
      win.setBounds({
        ...bounds,
        x: workArea.x + workArea.width - bounds.width,
        y: workArea.y,
      });
    }
    win.showInactive();
    win.setFocusable(true);
    win.focus();
    publishVisibility();
    if (ready) win.webContents.send("minicode:miniQuickChat:focus");
    publishOverlayAction("focus-quick-chat");
    return true;
  };
  const toggleFromHotkey = async () => {
    if (!isEnabled() || disposing) return { state: "disabled", visible: false, focused: false };
    if (!isOpen()) {
      const opened = await open();
      return { state: opened ? "opened" : "cancelled", visible: opened && isOpen(), focused: opened };
    }
    const focusedWindow = typeof BrowserWindow.getFocusedWindow === "function" ? BrowserWindow.getFocusedWindow() : null;
    if (focusedWindow !== window) {
      window.showInactive();
      window.setFocusable(true);
      window.focus();
      publishVisibility();
      if (ready) window.webContents.send("minicode:miniQuickChat:focus");
      publishOverlayAction("focus-quick-chat");
      return { state: "focused", visible: true, focused: true };
    }
    publishOverlayAction("toggle-quick-chat");
    const restoredExternalFocus = Boolean(previousExternalTarget);
    hide({ restoreFocus: true });
    return { state: "hidden", visible: false, focused: false, restoredExternalFocus };
  };
  const registerGlobalHotkey = (customHotkey = configuredHotkey) => {
    configuredHotkey = customHotkey === undefined ? null : customHotkey;
    unregisterGlobalHotkey();
    hotkeyConflict = null;
    if (!isEnabled() || disposing || !globalShortcut || typeof globalShortcut.register !== "function") {
      return getHotkeyState();
    }
    // Explicit empty string disables global hotkey binding.
    if (configuredHotkey === "") return getHotkeyState();
    const desired = typeof configuredHotkey === "string" && configuredHotkey.trim()
      ? configuredHotkey.trim()
      : defaultQuickChatHotkey(platform);
    const isDefaultMacAltSpace = platform === "darwin" && desired.toLowerCase() === DEFAULT_MAC_HOTKEY.toLowerCase();
    const candidates = [desired];
    if (isDefaultMacAltSpace) {
      const conflictInfo = typeof detectHotkeyConflicts === "function"
        ? detectHotkeyConflicts({ platform })
        : { conflicted: false, conflicts: [] };
      if (conflictInfo?.conflicted) {
        hotkeyConflict = {
          desired,
          conflicts: Array.isArray(conflictInfo.conflicts) ? conflictInfo.conflicts : ["system"],
          reason: "launcher-conflict",
        };
        candidates.length = 0;
        candidates.push(...MAC_FALLBACK_HOTKEYS);
      } else {
        candidates.push(...MAC_FALLBACK_HOTKEYS);
      }
    }
    for (const candidate of candidates) {
      try {
        const ok = globalShortcut.register(candidate, () => {
          void toggleFromHotkey().catch(onError);
        });
        if (ok) {
          registeredAccelerator = candidate;
          if (candidate !== desired && !hotkeyConflict) {
            hotkeyConflict = { desired, conflicts: ["os-registered"], reason: "registration-conflict" };
          }
          return getHotkeyState();
        }
      } catch (error) {
        onError?.(error);
      }
    }
    if (!hotkeyConflict) {
      hotkeyConflict = { desired, conflicts: ["os-registered"], reason: "registration-failed" };
    }
    return getHotkeyState();
  };
  const getHotkeyState = () => ({
    enabled: isEnabled(),
    configuredHotkey,
    defaultHotkey: defaultQuickChatHotkey(platform),
    registeredAccelerator,
    conflict: hotkeyConflict ? { ...hotkeyConflict } : null,
  });

  return {
    isEnabled,
    isOpen,
    getWindow: () => window,
    open,
    hide,
    toggleFromHotkey,
    registerGlobalHotkey,
    unregisterGlobalHotkey,
    getHotkeyState,
    publishRoute(next) {
      const wasReady = ready;
      route = next;
      ready = route.canAccept;
      if (ready && !wasReady) {
        if (isOpen()) window.webContents.send("minicode:miniQuickChat:focus");
      }
    },
    resize({ width, height } = {}) {
      if (!window || window.isDestroyed()) return false;
      const w = Number(width);
      const h = Number(height);
      if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0) return false;
      const bounds = window.getBounds();
      window.setBounds({ ...bounds, width: Math.ceil(w), height: Math.ceil(h) });
      return true;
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

module.exports = {
  createMiniQuickChat,
  quickChatEnabled,
  defaultQuickChatHotkey,
  detectMacQuickChatHotkeyConflicts,
  QUICK_CHAT_GATE,
  WINDOW_KIND,
  DEFAULT_MAC_HOTKEY,
  DEFAULT_OTHER_HOTKEY,
  MAC_FALLBACK_HOTKEYS,
};
