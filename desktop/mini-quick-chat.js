"use strict";

const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { closeWindowsAfterDraftCommit } = require("./window-lifecycle");

const QUICK_CHAT_GATE = "1532120159";
const WINDOW_KIND = "mini-quick-chat";
const DEFAULT_MAC_HOTKEY = "Alt+Space";
const DEFAULT_OTHER_HOTKEY = "Super+Alt+P";
const MAC_FALLBACK_HOTKEYS = Object.freeze(["CommandOrControl+Shift+Space", "Alt+Shift+Space"]);
const SUPPORTED_QUICK_CHAT_PLATFORMS = new Set(["darwin", "win32", "linux"]);
const MAC_OPTION_MODIFIER_MASK = 524288;
const MAC_SPACE_KEY_CODE = 49;

// W10DW3-06: Mini Quick Chat works cross-platform (macOS/Windows/Linux) whenever
// the desktop feature gate explicitly resolves to boolean `true`.
function quickChatEnabled(platform, readFeatureGate) {
  return SUPPORTED_QUICK_CHAT_PLATFORMS.has(platform) && readFeatureGate(QUICK_CHAT_GATE) === true;
}

function defaultQuickChatHotkey(platform = process.platform) {
  return platform === "darwin" ? DEFAULT_MAC_HOTKEY : DEFAULT_OTHER_HOTKEY;
}

function parseRaycastOptionSpaceConflict(parsed) {
  if (!parsed || typeof parsed !== "object") return false;
  const raw = String(parsed.raycastGlobalHotkey ?? "");
  return /(?:Option|Alt)[+-]49\b|(?:Option|Alt)\+Space/i.test(raw);
}

function parseAlfredOptionSpaceConflict(parsed) {
  if (!parsed || typeof parsed !== "object") return false;
  const candidate = parsed["hotkey.default"] ?? parsed.hotkey?.default ?? null;
  if (!candidate || typeof candidate !== "object") return false;
  const key = Number(candidate.key);
  const mod = Number(candidate.mod);
  return key === MAC_SPACE_KEY_CODE && (mod & MAC_OPTION_MODIFIER_MASK) === MAC_OPTION_MODIFIER_MASK;
}

function execPlutilJsonAsync(plistPath, execFileFn = childProcess.execFile) {
  return new Promise((resolve) => {
    try {
      execFileFn(
        "plutil",
        ["-convert", "json", "-o", "-", plistPath],
        { encoding: "utf8", timeout: 1_500, maxBuffer: 2 * 1024 * 1024 },
        (error, stdout) => {
          if (error || !stdout) { resolve(null); return; }
          try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
        },
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * Asynchronous non-blocking macOS Option+Space conflict detector that converts
 * real binary `bplist00` preference files via `plutil -convert json -o -`
 * (never calling synchronous `fs.readFileSync` on startup and never applying
 * ASCII regexes to binary integer fields).
 */
async function detectMacQuickChatHotkeyConflictsAsync({
  platform = process.platform,
  homeDir = os.homedir(),
  fsModule = fs,
  execFile = childProcess.execFile,
  readPlistObject = null,
  readPlistText = null,
} = {}) {
  if (platform !== "darwin") return { conflicted: false, conflicts: [] };
  const conflicts = [];
  const prefsDir = path.join(homeDir, "Library", "Preferences");

  const readObject = async (plistPath) => {
    if (typeof readPlistObject === "function") {
      try { return await readPlistObject(plistPath); } catch { return null; }
    }
    if (typeof readPlistText === "function") {
      try {
        const text = String((await readPlistText(plistPath)) || "");
        if (!text) return null;
        try { return JSON.parse(text); } catch { return { __rawText: text }; }
      } catch {
        return null;
      }
    }
    try {
      await fsModule.promises.access(plistPath);
    } catch {
      return null;
    }
    return execPlutilJsonAsync(plistPath, execFile);
  };

  const raycastPath = path.join(prefsDir, "com.raycast.macos.plist");
  const raycastObj = await readObject(raycastPath);
  if (raycastObj) {
    const matched = typeof raycastObj.__rawText === "string"
      ? /raycastGlobalHotkey[\s\S]{0,120}(?:Option-49|Alt-49|Option\+Space)/i.test(raycastObj.__rawText)
      : parseRaycastOptionSpaceConflict(raycastObj);
    if (matched) conflicts.push("Raycast");
  }

  const alfredPath = path.join(prefsDir, "com.runningwithcrayons.Alfred-Preferences.plist");
  const alfredObj = await readObject(alfredPath);
  if (alfredObj) {
    const matched = typeof alfredObj.__rawText === "string"
      ? /hotkey\.default[\s\S]{0,160}524288[\s\S]{0,80}49|49[\s\S]{0,80}524288/i.test(alfredObj.__rawText)
      : parseAlfredOptionSpaceConflict(alfredObj);
    if (matched) conflicts.push("Alfred");
  }

  return { conflicted: conflicts.length > 0, conflicts };
}

/**
 * Synchronous helper retained ONLY for injected in-memory tests (never performs
 * blocking disk I/O on binary plists in production).
 */
function detectMacQuickChatHotkeyConflicts({
  platform = process.platform,
  readPlistObject = null,
  readPlistText = null,
} = {}) {
  if (platform !== "darwin") return { conflicted: false, conflicts: [] };
  const conflicts = [];
  if (typeof readPlistObject === "function") {
    const raycastObj = readPlistObject("com.raycast.macos.plist");
    if (parseRaycastOptionSpaceConflict(raycastObj)) conflicts.push("Raycast");
    const alfredObj = readPlistObject("com.runningwithcrayons.Alfred-Preferences.plist");
    if (parseAlfredOptionSpaceConflict(alfredObj)) conflicts.push("Alfred");
  } else if (typeof readPlistText === "function") {
    const rayText = String(readPlistText("com.raycast.macos.plist") || "");
    if (/raycastGlobalHotkey[\s\S]{0,120}(?:Option-49|Alt-49|Option\+Space)/i.test(rayText)) conflicts.push("Raycast");
    const alfText = String(readPlistText("com.runningwithcrayons.Alfred-Preferences.plist") || "");
    if (/hotkey\.default[\s\S]{0,160}524288[\s\S]{0,80}49|49[\s\S]{0,80}524288/i.test(alfText)) conflicts.push("Alfred");
  }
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
  detectHotkeyConflicts = null,
  detectHotkeyConflictsAsync = detectMacQuickChatHotkeyConflictsAsync,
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
  let openedFromExternalApp = false;
  let registeredAccelerator = null;
  let hotkeyConflict = null;
  let configuredHotkey = null;
  let hotkeyRegistrationSeq = 0;
  let savedAcceleratorBeforeClose = null;
  const isEnabled = () => quickChatEnabled(platform, readFeatureGate);
  const isOpen = () => Boolean(window && !window.isDestroyed() && window.isVisible());
  const publishVisibility = () => window?.webContents.send("minicode:miniQuickChat:visibility", isOpen());
  const publishOverlayAction = (action, extra = {}) => {
    if (window && !window.isDestroyed()) {
      window.webContents.send("minicode:miniQuickChat:overlayAction", { action, ...extra });
    }
  };
  const restorePreviousApplicationFocus = () => {
    // W10DW3-06: Only restore external application focus when this Quick Chat
    // session was actually opened from an external foreground app. Never call
    // `app.hide()` when opened from inside MiniCode's own main window.
    if (!openedFromExternalApp || !previousExternalTarget) return false;
    const externalTarget = previousExternalTarget;
    if (typeof restoreExternalFocus === "function") {
      try {
        restoreExternalFocus(externalTarget);
        return true;
      } catch (error) {
        onError?.(error);
        return false;
      }
    }
    if (platform === "darwin" && app && typeof app.hide === "function") {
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
    const shouldRestore = restoreFocus && openedFromExternalApp && Boolean(previousExternalTarget);
    if (shouldRestore) {
      restorePreviousApplicationFocus();
    }
    openedFromExternalApp = false;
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
    if (!disposing) {
      savedAcceleratorBeforeClose = registeredAccelerator;
    }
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
    const platformPanelOptions = platform === "darwin"
      ? { type: "panel" }
      : platform === "win32"
        ? { accentColor: false, roundedCorners: false, thickFrame: false }
        : {};
    // Eb1N / O3F3: the composer is 330px wide and 40px tall before measurement,
    // with 16px of transparent clearance. Subsequent size comes from its DOM.
    const win = new BrowserWindow({ width, height: 72,
      x: workArea.x + workArea.width - width, y: workArea.y,
      frame: false, transparent: true, backgroundColor: "#00000000", show: false,
      focusable: false, resizable: false, maximizable: false, minimizable: false,
      skipTaskbar: true, title: "MiniCode Mini",
      ...platformPanelOptions,
      webPreferences: { preload: path.join(__dirname, "mini-quick-chat-preload.js"),
        contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false } });
    const record = windowManager.registerAuxiliaryWindow(win, {
      kind: WINDOW_KIND, windowOwnerId: WINDOW_KIND, runtime: getRuntimeConfig() });
    window = win;
    ready = false;
    route = null;
    win.setMenuBarVisibility(false);
    win.setAlwaysOnTop(true, "floating");
    if (platform === "darwin") {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    } else if (typeof win.setVisibleOnAllWorkspaces === "function") {
      win.setVisibleOnAllWorkspaces(true);
    }
    win.on("close", event => { if (!disposing) { event.preventDefault(); hide(); } });
    win.on("closed", () => {
      if (window !== win) return;
      window = null; ready = false; route = null; previousExternalTarget = null; openedFromExternalApp = false;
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
    // Check whether a MiniCode main window currently owns focus BEFORE taking focus.
    const focusedNow = typeof BrowserWindow.getFocusedWindow === "function" ? BrowserWindow.getFocusedWindow() : null;
    const focusedMainWindow = Boolean(
      focusedNow && windowManager?.getMainWindows?.()?.includes(focusedNow),
    );
    // Resolve the actual external target before this window can take focus.
    const externalTarget = focusedMainWindow ? null : await frontmostWindow();
    if (requestId !== focusRequest || disposing) return false;
    if (!window) creating ??= createWindow().finally(() => { creating = null; });
    const win = creating ? await creating : window;
    if (requestId !== focusRequest || disposing || win.isDestroyed()) return false;
    // Always overwrite previousExternalTarget so a stale external app from a
    // prior session can never cause `app.hide()` to hide MiniCode's main window.
    previousExternalTarget = externalTarget || null;
    openedFromExternalApp = Boolean(externalTarget) && !focusedMainWindow;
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
    const restoredExternalFocus = Boolean(openedFromExternalApp && previousExternalTarget);
    hide({ restoreFocus: true });
    return { state: "hidden", visible: false, focused: false, restoredExternalFocus };
  };
  const applyHotkeyCandidates = (desired, conflictInfo, { isDefaultBinding = false } = {}) => {
    unregisterGlobalHotkey();
    hotkeyConflict = null;
    if (!isEnabled() || disposing || !globalShortcut || typeof globalShortcut.register !== "function") {
      return getHotkeyState();
    }
    // 1:1 with Codex `eta`/`eeG`: conflict detection ONLY clears the macOS default
    // `Alt+Space` binding when the user has not explicitly bound a hotkey; never
    // silently invent an unrequested fallback accelerator and never override an
    // explicit user choice (including explicit `Alt+Space`).
    const isDefaultMacAltSpace = isDefaultBinding
      && platform === "darwin"
      && desired.toLowerCase() === DEFAULT_MAC_HOTKEY.toLowerCase();
    if (isDefaultMacAltSpace && conflictInfo?.conflicted) {
      hotkeyConflict = {
        desired,
        conflicts: Array.isArray(conflictInfo.conflicts) ? conflictInfo.conflicts : ["system"],
        reason: "launcher-conflict",
        clearedDefault: true,
      };
      return getHotkeyState();
    }
    try {
      const ok = globalShortcut.register(desired, () => {
        void toggleFromHotkey().catch(onError);
      });
      if (ok) {
        registeredAccelerator = desired;
        return getHotkeyState();
      }
    } catch (error) {
      onError?.(error);
    }
    hotkeyConflict = { desired, conflicts: ["os-registered"], reason: "registration-failed" };
    return getHotkeyState();
  };
  const registerGlobalHotkey = (customHotkey = configuredHotkey) => {
    configuredHotkey = customHotkey === undefined ? null : customHotkey;
    hotkeyRegistrationSeq += 1;
    unregisterGlobalHotkey();
    hotkeyConflict = null;
    if (!isEnabled() || disposing || !globalShortcut || typeof globalShortcut.register !== "function") {
      return getHotkeyState();
    }
    if (configuredHotkey === "") return getHotkeyState();
    const isDefaultBinding = configuredHotkey === null;
    const desired = !isDefaultBinding && typeof configuredHotkey === "string" && configuredHotkey.trim()
      ? configuredHotkey.trim()
      : defaultQuickChatHotkey(platform);
    const shouldCheckDefaultConflict = isDefaultBinding
      && platform === "darwin"
      && desired.toLowerCase() === DEFAULT_MAC_HOTKEY.toLowerCase();
    const conflictInfo = shouldCheckDefaultConflict && typeof detectHotkeyConflicts === "function"
      ? detectHotkeyConflicts({ platform })
      : { conflicted: false, conflicts: [] };
    return applyHotkeyCandidates(desired, conflictInfo, { isDefaultBinding });
  };
  const registerGlobalHotkeyAsync = async (customHotkey = configuredHotkey) => {
    configuredHotkey = customHotkey === undefined ? null : customHotkey;
    const seq = ++hotkeyRegistrationSeq;
    unregisterGlobalHotkey();
    hotkeyConflict = null;
    if (!isEnabled() || disposing || !globalShortcut || typeof globalShortcut.register !== "function") {
      return getHotkeyState();
    }
    if (configuredHotkey === "") return getHotkeyState();
    const isDefaultBinding = configuredHotkey === null;
    const desired = !isDefaultBinding && typeof configuredHotkey === "string" && configuredHotkey.trim()
      ? configuredHotkey.trim()
      : defaultQuickChatHotkey(platform);
    const shouldCheckDefaultConflict = isDefaultBinding
      && platform === "darwin"
      && desired.toLowerCase() === DEFAULT_MAC_HOTKEY.toLowerCase();
    let conflictInfo = { conflicted: false, conflicts: [] };
    if (shouldCheckDefaultConflict) {
      if (typeof detectHotkeyConflicts === "function") {
        conflictInfo = await Promise.resolve(detectHotkeyConflicts({ platform }));
      } else if (typeof detectHotkeyConflictsAsync === "function") {
        conflictInfo = await detectHotkeyConflictsAsync({ platform });
      }
    }
    if (seq !== hotkeyRegistrationSeq || disposing) return getHotkeyState();
    return applyHotkeyCandidates(desired, conflictInfo, { isDefaultBinding });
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
    registerGlobalHotkeyAsync,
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
    cancelClose() {
      const restoreAccelerator = disposing ? savedAcceleratorBeforeClose : null;
      disposing = false;
      savedAcceleratorBeforeClose = null;
      if (
        restoreAccelerator
        && configuredHotkey !== ""
        && isEnabled()
        && globalShortcut
        && typeof globalShortcut.register === "function"
      ) {
        hotkeyRegistrationSeq += 1;
        applyHotkeyCandidates(restoreAccelerator, { conflicted: false, conflicts: [] }, {
          isDefaultBinding: configuredHotkey === null,
        });
      }
      return getHotkeyState();
    },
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
  detectMacQuickChatHotkeyConflictsAsync,
  parseRaycastOptionSpaceConflict,
  parseAlfredOptionSpaceConflict,
  QUICK_CHAT_GATE,
  WINDOW_KIND,
  DEFAULT_MAC_HOTKEY,
  DEFAULT_OTHER_HOTKEY,
  MAC_FALLBACK_HOTKEYS,
};
