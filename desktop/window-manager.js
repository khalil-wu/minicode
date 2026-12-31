"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const crypto = require("node:crypto");
const os = require("node:os");
const { BrowserWindow, shell, dialog } = require("electron");
const desktopPreferences = require("./preferences");
const { atomicWriteTextSync } = require("./utils");

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_WINDOW_STATE = {
  width: 1280,
  height: 820,
  minWidth: 480,
  minHeight: 600,
  x: undefined,
  y: undefined,
  isMaximized: false,
  isFullScreen: false,
};

const WINDOW_GEOMETRY_TOKENS = Object.freeze({
  toolbarHeight: 46,
  compactHeaderHeight: 44,
  windowsTitleBarHeight: 36,
  trafficLightX: 16,
  trafficLightHeight: 14,
  defaultSidebarWidth: desktopPreferences.DEFAULT_SIDEBAR_WIDTH,
  minSidebarWidth: desktopPreferences.MIN_SIDEBAR_WIDTH,
  maxSidebarWidth: desktopPreferences.MAX_SIDEBAR_WIDTH,
});

function windowButtonPosition(zoomFactor) {
  const headerHeight = arguments.length > 1 && Number.isFinite(Number(arguments[1])) ? Number(arguments[1]) : 46;
  return { x: 16, y: Math.round((headerHeight * zoomFactor - 14) / 2) };
}

// Codex 49173 early-bootstrap-601-25fd1694ab86a9a9.js, detached / ezC / ezI.
function detachedTitleBarOverlay(zoomFactor) {
  return {
    color: "#00000000",
    symbolColor: require("electron").nativeTheme?.shouldUseDarkColors ? "#ffffff" : "#1f1f1f",
    height: Math.round(WINDOW_GEOMETRY_TOKENS.windowsTitleBarHeight * zoomFactor),
  };
}

// Original VS Code getMacOSWindowControlsPosition, MIT; see
// NOTICE.source-vscode-workbench-chrome. Only the source Code row uses it.
function getMacOSWindowControlsPosition(height, osVersion, horizontalInset) {
  const buttonHeight = parseFloat(osVersion) >= 25 ? 14 : 16;
  const offset = Math.floor((height - buttonHeight) / 2);
  return !offset && horizontalInset === undefined ? null : { x: horizontalInset ?? offset + 1, y: offset };
}

function initialWindowBackdropOptions() {
  let dark = true;
  let opaqueWindows = false;
  try {
    const { nativeTheme } = require("electron");
    if (typeof nativeTheme?.shouldUseDarkColors === "boolean") {
      dark = nativeTheme.shouldUseDarkColors;
    }
  } catch { /* test context without nativeTheme */ }
  try {
    const prefs = desktopPreferences.getPreferences?.() || {};
    if (typeof prefs.opaqueWindows === "boolean") opaqueWindows = prefs.opaqueWindows;
    if (prefs.themeMode === "light") dark = false;
    else if (prefs.themeMode === "dark") dark = true;
  } catch { /* ignore */ }
  const backgroundColor = !opaqueWindows && (process.platform === "darwin" || process.platform === "win32")
    ? "#00000000"
    : (dark ? "#080808" : "#f9f9f9");
  const backdrop = {};
  if (!opaqueWindows && process.platform === "darwin") {
    backdrop.vibrancy = "menu";
  } else if (!opaqueWindows && process.platform === "win32") {
    const buildNumber = Number(require("node:os").release().split(".")[2]);
    if (Number.isFinite(buildNumber) && buildNumber >= 22621) {
      backdrop.backgroundMaterial = "mica";
    }
  }
  return { backgroundColor, ...backdrop };
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const mainWindows = new Map();
const auxiliaryWindows = new Map();
const windowStateSaveTimers = new Map();
let systemFocusSuppressed = false;
let isAppQuitting = false;
let confirmingAppQuit = false;
let approvedQuitReviews = new Set();
let lastActivePrimaryWindow = null;

// Dependencies injected via init()
let appendDesktopLog = () => {};
let isHttpUrl = () => false;
let getRendererAdditionalArguments = () => [];
let preloadFile = "";
let desktopIconPath;
let frontendDevUrl = "";
let getAppRoot = () => process.cwd();
let onMainWindowCreated = null;
let onMainWindowClosed = null;
let onBeforeMainWindowClose = null;
let onMainWindowCloseCancelled = () => {};
let onMainWindowUnloadPrevented = () => {};
let onPrimaryWindowClosing = null;
let isAppQuittingFn = null;
let onDiagnosticIncident = null;
let appProtocolReady = false;

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

function init(deps) {
  if (typeof deps.appendDesktopLog === "function") appendDesktopLog = deps.appendDesktopLog;
  if (typeof deps.isHttpUrl === "function") isHttpUrl = deps.isHttpUrl;
  if (typeof deps.getRendererAdditionalArguments === "function") getRendererAdditionalArguments = deps.getRendererAdditionalArguments;
  if (typeof deps.preloadFile === "string") preloadFile = deps.preloadFile;
  if (deps.desktopIconPath !== undefined) desktopIconPath = deps.desktopIconPath;
  if (typeof deps.frontendDevUrl === "string") frontendDevUrl = deps.frontendDevUrl;
  if (typeof deps.getAppRoot === "function") getAppRoot = deps.getAppRoot;
  if (typeof deps.onMainWindowCreated === "function") onMainWindowCreated = deps.onMainWindowCreated;
  if (typeof deps.onMainWindowClosed === "function") onMainWindowClosed = deps.onMainWindowClosed;
  if (typeof deps.onBeforeMainWindowClose === "function") onBeforeMainWindowClose = deps.onBeforeMainWindowClose;
  if (typeof deps.onMainWindowCloseCancelled === "function") onMainWindowCloseCancelled = deps.onMainWindowCloseCancelled;
  if (typeof deps.onMainWindowUnloadPrevented === "function") onMainWindowUnloadPrevented = deps.onMainWindowUnloadPrevented;
  if (typeof deps.onPrimaryWindowClosing === "function") onPrimaryWindowClosing = deps.onPrimaryWindowClosing;
  if (typeof deps.isAppQuitting === "function") isAppQuittingFn = deps.isAppQuitting;
  if (typeof deps.onDiagnosticIncident === "function") onDiagnosticIncident = deps.onDiagnosticIncident;
  if (typeof deps.appProtocolReady === "boolean") appProtocolReady = deps.appProtocolReady;
}

function confirmAppQuit() {
  // Installed 26.1218.51550, early-bootstrap-601-123723b3f74b8be0.js,
  // hasPendingLocalGitReviewComments and before-quit. One application alert
  // precedes markAppQuitting. Never send the draft summaries to this alert.
  if (confirmingAppQuit) return false;
  const pending = new Set();
  for (const record of mainWindows.values()) {
    if (record.closeDialogPending) return false;
    if (record.unsentReviewComments?.count > 0) pending.add(record.unsentReviewComments);
  }
  if (!pending.size) return true;
  confirmingAppQuit = true;
  try {
    const { app } = require("electron");
    const locale = desktopPreferences.getPreferences().localeOverride ?? app.getLocale();
    const chinese = /^zh(?:[-_](?:cn|sg|hans.*))?$/i.test(locale);
    const response = dialog.showMessageBoxSync({
      type: "warning",
      message: chinese ? "退出 " + app.getName() + "？" : "Quit " + app.getName() + "?",
      detail: chinese ? "退出后，尚未发送的 Git 审阅评论将被丢弃。" : "Quitting will discard unsent Git review comments.",
      buttons: chinese ? ["取消", "退出"] : ["Cancel", "Quit"],
      defaultId: 0, cancelId: 0, noLink: true,
    });
    if (response !== 1) return false;
    // Native modal loops can dispatch IPC. A new or replaced draft must have
    // its own confirmation, even if the comment count is unchanged.
    for (const record of mainWindows.values()) {
      if (record.unsentReviewComments?.count > 0 && !pending.has(record.unsentReviewComments)) return false;
    }
    approvedQuitReviews = pending;
    return true;
  } catch (error) {
    appendDesktopLog("[desktop] could not confirm quitting: " + error.message);
    return false;
  } finally {
    confirmingAppQuit = false;
  }
}

function markAppQuitting() {
  isAppQuitting = true;
  const primary = getPrimaryWindows()[0] || getMainWindow();
  if (primary && !primary.isDestroyed?.()) {
    try { persistWindowState(primary); } catch {}
  }
}

function resetAppQuitting() {
  isAppQuitting = false;
  approvedQuitReviews.clear();
  for (const record of mainWindows.values()) {
    if (!record.quitClose) continue;
    record.quitClose = false;
    // Another window may have cancelled while this Code owner was checking
    // backups, flushing parent drafts or committing its native sources.
    const pending = record.sourceClosePending;
    if (pending) {
      pending.cancelled = true;
      pending.repeat = false;
    }
    if (record.unloadIntent?.action === "close") record.unloadIntent = null;
    record.parentDraftsCommitted = false;
    record.sourceUnloadRequired = false;
    record.nativeCloseAttempt = false;
    invalidateCloseDialog(record);
  }
}

function getAppQuitting() {
  return isAppQuitting || (typeof isAppQuittingFn === "function" && isAppQuittingFn() === true);
}

function invalidateCloseDialog(record) {
  const request = record.closeDialogRequest;
  record.closeDialogRequest = null;
  record.closeDialogPending = false;
  record.closeConfirmed = false;
  request?.abort();
}

function deferSourceWindowClose(window, record, event, resumed) {
  if (!onBeforeMainWindowClose || resumed) return false;
  if (record.sourceClosePending) {
    record.sourceClosePending.repeat = true;
    event.preventDefault();
    return true;
  }
  const pending = { cancelled: false, repeat: false };
  const retireCancelled = () => {
    if (!pending.cancelled) return false;
    record.sourceClosePending = null;
    if (!window.isDestroyed?.()) {
      // The host shares in-flight checks. Wait for the revoked check to
      // settle before dispatching a close requested after cancellation.
      onMainWindowUnloadPrevented(window, record);
      if (pending.repeat) window.close();
    }
    return true;
  };
  const cancel = error => {
    if (retireCancelled()) return;
    record.sourceClosePending = null;
    record.closeConfirmed = false;
    record.nativeCloseAttempt = false;
    record.parentDraftsCommitted = false;
    record.sourceUnloadRequired = false;
    if (window.isDestroyed?.()) return;
    if (error) appendDesktopLog(`[desktop] original Code close check failed: ${error.message || error}`);
    window.emit("close-cancelled");
    onMainWindowCloseCancelled(window);
  };
  let first;
  try { first = onBeforeMainWindowClose(window, record); }
  catch (error) { event.preventDefault(); cancel(error); return true; }
  if (first === true) return false;
  event.preventDefault();
  record.sourceClosePending = pending;
  void (async () => {
    let allowed = await first;
    while (!pending.cancelled && allowed === true && pending.repeat && !window.isDestroyed?.()) {
      pending.repeat = false;
      allowed = await onBeforeMainWindowClose(window, record);
    }
    if (retireCancelled()) return;
    record.sourceClosePending = null;
    if (window.isDestroyed?.()) return;
    if (allowed !== true) { cancel(); return; }
    // This allowance applies to this synchronous retry only. A parent draft
    // barrier or user confirmation can veto it; the next close checks again.
    record.sourceCloseResume = true;
    window.close();
  })().catch(cancel);
  return true;
}

function isPrimaryMainWindowRecord(record) {
  return Boolean(record && !record.popout && !record.detached);
}

function getPrimaryWindows() {
  return Array.from(mainWindows.values())
    .filter((record) => isPrimaryMainWindowRecord(record) && record.window && !record.window.isDestroyed?.())
    .map((record) => record.window);
}

function setAppProtocolReady(ready) {
  appProtocolReady = Boolean(ready);
}

// ---------------------------------------------------------------------------
// Window state persistence
// ---------------------------------------------------------------------------

function getWindowStateFilePath(windowOwnerId = "primary") {
  const { app } = require("electron");
  return path.join(app.getPath("userData"), windowOwnerId === "primary" ? "window-state.json" : `window-state-${windowOwnerId}.json`);
}

function sanitizeWindowState(rawState) {
  if (!rawState || typeof rawState !== "object") {
    return { ...DEFAULT_WINDOW_STATE };
  }

  const nextState = { ...DEFAULT_WINDOW_STATE };
  for (const key of ["width", "height", "minWidth", "minHeight", "x", "y"]) {
    const value = rawState[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      nextState[key] = Math.floor(value);
    }
  }

  if (typeof rawState.isMaximized === "boolean") {
    nextState.isMaximized = rawState.isMaximized;
  }
  if (typeof rawState.isFullScreen === "boolean") {
    nextState.isFullScreen = rawState.isFullScreen;
  }

  if (nextState.x !== undefined && nextState.y !== undefined) {
    const { screen } = require("electron");
    const displays = screen.getAllDisplays();
    const isOnScreen = displays.some((display) => {
      const { x: dx, y: dy, width: dw, height: dh } = display.workArea;
      return (
        nextState.x >= dx &&
        nextState.x < dx + dw - 64 &&
        nextState.y >= dy &&
        nextState.y < dy + dh - 64
      );
    });
    if (!isOnScreen) {
      nextState.x = undefined;
      nextState.y = undefined;
    }
  }

  return nextState;
}

function readWindowState(windowOwnerId = "primary", restoreWorkspace = false) {
  try {
    const statePath = getWindowStateFilePath(windowOwnerId);
    if (!fs.existsSync(statePath)) {
      return { ...DEFAULT_WINDOW_STATE };
    }
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const state = sanitizeWindowState(raw);
    // The private restore target never enters diagnostics or renderer startup
    // arguments. A folder requires independent admission. An empty draft
    // can only resume its own entry in the original workbench's history.
    const target = raw?.codeWorkspace;
    if (restoreWorkspace && target?.file === null && /^secondary-[1-9]\d*$/.test(windowOwnerId)
      && typeof target.root === "string" && path.isAbsolute(target.root) && !/^[/\\]{2}|[\0-\x1f\x7f]/.test(target.root)
      && target.draftId === undefined && typeof target.conversationId === "string" && target.conversationId) {
      state.codeWorkspace = { root: target.root, file: null, conversationId: target.conversationId };
    } else if (restoreWorkspace && typeof target?.file === "string" && path.isAbsolute(target.file)
      && !/^[/\\]{2}|[\0-\x1f\x7f]/.test(target.file) && target.file.toLowerCase().endsWith(".code-workspace")) {
      if (typeof target.root === "string" && path.isAbsolute(target.root) && target.draftId === undefined
        && typeof target.conversationId === "string" && target.conversationId) {
        state.codeWorkspace = { root: target.root, file: target.file, conversationId: target.conversationId };
      } else if (target.root === "" && target.conversationId === undefined && typeof target.draftId === "string" && target.draftId) {
        state.codeWorkspace = { root: "", file: target.file, draftId: target.draftId };
      }
    }
    return state;
  } catch {
    return { ...DEFAULT_WINDOW_STATE };
  }
}

function persistWindowState(window = null) {
  const windows = window ? [window] : getMainWindows();
  for (const win of windows) persistOneWindowState(win);
}

function persistOneWindowState(win) {
  if (win.isDestroyed()) return;
  const record = getWindowRecord(win);

  try {
    // A resize or cancelled close can precede the new session's admission.
    // Keep an existing matching restore target on disk until that decision.
    let codeWorkspace = record.codeWorkspace;
    const pending = record.initialSavedWorkspace;
    if (!codeWorkspace && pending?.root) {
      const prior = readWindowState(record.windowOwnerId, true).codeWorkspace;
      if (prior?.root === pending.root && prior.file === pending.file) codeWorkspace = prior;
    }
    const isFullScreen = typeof win.isFullScreen === "function" ? win.isFullScreen() : false;
    const bounds = (win.isMaximized() || isFullScreen)
      ? win.getNormalBounds()
      : win.getBounds();
    const payload = {
      ...DEFAULT_WINDOW_STATE,
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      isMaximized: win.isMaximized(),
      isFullScreen,
      ...(codeWorkspace ? { codeWorkspace } : {}),
    };
    const statePath = getWindowStateFilePath(record.windowOwnerId);
    atomicWriteTextSync(statePath, JSON.stringify(payload, null, 2));
  } catch (error) {
    appendDesktopLog(`[desktop] failed to persist window state: ${error.message}`);
  }
}

function queueWindowStatePersist(win = getMainWindow()) {
  if (!win) return;
  clearWindowStateSaveTimer(win);
  windowStateSaveTimers.set(win, setTimeout(() => {
    windowStateSaveTimers.delete(win);
    persistWindowState(win);
  }, 180));
}

function clearWindowStateSaveTimer(window = null) {
  for (const [win, timer] of windowStateSaveTimers) {
    if (window && win !== window) continue;
    clearTimeout(timer);
    windowStateSaveTimers.delete(win);
  }
}

// ---------------------------------------------------------------------------
// Renderer diagnostics
// ---------------------------------------------------------------------------

function attachRendererDiagnostics(window, label) {
  window.webContents.on("console-message", ({ level, message, lineNumber: line, sourceId }) => {
    appendDesktopLog(`[renderer:console][${label}] level=${level} ${sourceId}:${line} ${message}`);
  });
  window.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    appendDesktopLog(
      `[renderer:did-fail-load][${label}] code=${errorCode} mainFrame=${isMainFrame} url=${validatedURL} ${errorDescription}`
    );
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    appendDesktopLog(`[renderer:gone][${label}] reason=${details.reason} exitCode=${details.exitCode}`);
    if (onDiagnosticIncident) {
      onDiagnosticIncident("render-process-gone", {
        label,
        reason: details.reason,
        exitCode: details.exitCode,
      });
    }
  });
}

// ---------------------------------------------------------------------------
// Frontend target resolution
// ---------------------------------------------------------------------------

function getFrontendDistFile() {
  return process.env.MINICODE_FRONTEND_DIST_FILE || path.join(getAppRoot(), "frontend", "dist", "index.html");
}

function getFrontendTarget() {
  if (frontendDevUrl) {
    return { type: "url", value: frontendDevUrl };
  }

  const frontendDistFile = getFrontendDistFile();
  if (!fs.existsSync(frontendDistFile)) {
    throw new Error(
      "Missing frontend build output. Run: npm --prefix frontend run build"
    );
  }

  let isPackaged = false;
  try {
    isPackaged = Boolean(require("electron").app?.isPackaged);
  } catch { /* test context */ }
  const useAppProtocol = appProtocolReady && (
    process.env.MINICODE_USE_APP_PROTOCOL === "1"
    || (isPackaged && process.env.MINICODE_USE_FILE_PROTOCOL !== "1")
  );
  if (useAppProtocol) {
    return { type: "url", value: "app://-/index.html", distFile: frontendDistFile };
  }

  return { type: "file", value: frontendDistFile };
}

// ---------------------------------------------------------------------------
// Main window
// ---------------------------------------------------------------------------

function focusMainWindow(mainWindow = getMainWindow()) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return false;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  mainWindow.focus();
  return true;
}

async function requestCloseWindow(window, source) {
  const record = getWindowRecord(window);
  record.closeSource = source;
  window.close();
  return true;
}

function isTrustedRendererUrl(target, candidateUrl) {
  try {
    const expected = target.type === "url"
      ? new URL(target.value)
      : pathToFileURL(path.resolve(target.value));
    const candidate = new URL(candidateUrl);
    if (expected.protocol === "file:") {
      return candidate.protocol === "file:" && candidate.host === expected.host && candidate.pathname === expected.pathname;
    }
    if (expected.protocol === "app:") {
      return candidate.protocol === "app:" && candidate.host === expected.host;
    }
    return candidate.origin === expected.origin;
  } catch {
    return false;
  }
}

async function createMainWindow({ deferShow = false, startupBackend = null } = {}) {
  const existing = getMainWindow();
  if (existing) {
    focusMainWindow(existing);
    return existing;
  }
  // Codex 26.1218 general-start-screen: "chat" always starts on a fresh chat
  // instead of restoring the last opened conversation or draft.
  const startScreen = desktopPreferences.getPreferences().startScreen === "chat" ? "chat" : "last";
  return createNewWindow({ restoreLastConversation: startScreen !== "chat", deferShow, startupBackend });
}

function revealMainWindow(win) {
  if (!win || win.isDestroyed?.()) return false;
  const record = mainWindows.get(win.webContents);
  if (record) {
    record.deferShow = false;
    record.startupBackend = null;
  }
  if (!record || record.readyToShow) {
    if (!win.isVisible?.()) win.show?.();
  }
  return true;
}

function nextWindowOwnerId(reopen) {
  const owners = new Set(Array.from(mainWindows.values(), (record) => record.windowOwnerId));
  if (!reopen && !owners.has("primary")) return "primary";

  // WindowsStateHandler matches a saved workspace by identity. Our local
  // workbench's authority and browser storage also depend on its window
  // owner. A single folder and a descriptor in that folder are distinct.
  // Only select a free slot here. Admission and the new session stay separate.
  let entries = [];
  try { entries = fs.readdirSync(path.dirname(getWindowStateFilePath()), { withFileTypes: true }); }
  catch { /* A new profile may have no saved window states yet. */ }
  for (const entry of entries) {
    const owner = entry.isFile() && /^window-state-(secondary-[1-9]\d*)\.json$/.exec(entry.name)?.[1];
    if (!owner || owners.has(owner)) continue;
    const saved = readWindowState(owner, true).codeWorkspace;
    if (!saved?.root) continue;
    if (reopen && saved.root === reopen.root && saved.file === reopen.file) return owner;
    owners.add(owner);
  }
  // Explicit Code targets still need a secondary slot when their opener
  // outlives the primary window. Primary is reserved for ordinary startup.
  let slot = 1;
  while (owners.has(`secondary-${slot}`)) slot += 1;
  return `secondary-${slot}`;
}

async function createNewWindow({ conversationId = null, restoreLastConversation = false, remoteHostId = null, runtime = null, settingsTab,
  windowOwnerId: requestedOwnerId, popout = false, detached = false, detachedKind = null, sourceWindowInstanceId = null, detachedTarget = null,
  initialWorkspaceRoot = "", initialSettingsTarget, initialCodeWorkspace, initialCodeWorkspaceFile, initialCodeOpener, deferShow = false, startupBackend = null } = {}) {
  const { app } = require("electron");
  const target = getFrontendTarget();
  // Only the live ordinary Code opener can request a matching free slot.
  // A null file identifies a folder. Missing fields in old state do not.
  const reopen = !remoteHostId && !popout && !detached && !initialSettingsTarget && !restoreLastConversation && !conversationId
    && initialCodeWorkspace && initialCodeOpener && initialCodeOpener.file === initialCodeWorkspaceFile
    ? { root: initialCodeWorkspace, file: initialCodeWorkspaceFile ?? null } : undefined;
  const windowOwnerId = requestedOwnerId ?? nextWindowOwnerId(reopen);
  const windowInstanceId = crypto.randomUUID();
  const windowBindingToken = crypto.randomBytes(32).toString("hex");
  const savedWindowState = readWindowState(windowOwnerId, restoreLastConversation && !remoteHostId && !popout && !detached
    && !conversationId && !initialSettingsTarget && !initialWorkspaceRoot && initialCodeWorkspace === undefined);
  const initialBackdrop = initialWindowBackdropOptions();
  const isCompactHeader = Boolean(popout || detached);
  const detachedBrowser = detached && detachedKind === "browser";
  const mainWindow = new BrowserWindow({
    x: savedWindowState.x,
    y: savedWindowState.y,
    width: savedWindowState.width,
    height: savedWindowState.height,
    minWidth: DEFAULT_WINDOW_STATE.minWidth,
    minHeight: DEFAULT_WINDOW_STATE.minHeight,
    resizable: true,
    maximizable: true,
    show: false,
    ...(detachedBrowser
      ? process.platform === "darwin"
        ? { titleBarStyle: "hiddenInset", titleBarOverlay: true, trafficLightPosition: windowButtonPosition(1, 44) }
        : { titleBarStyle: "hidden", titleBarOverlay: detachedTitleBarOverlay(1) }
      : process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset", trafficLightPosition: windowButtonPosition(1, isCompactHeader ? 44 : 46), acceptFirstMouse: true }
      : { frame: false }),
    autoHideMenuBar: true,
    ...initialBackdrop,
    title: "MiniCode",
    icon: desktopIconPath,
    webPreferences: {
      ...(remoteHostId ? { partition: `persist:minicode-host-${remoteHostId}` } : {}),
      zoomFactor: 1,
      preload: preloadFile,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      sandbox: true,
      additionalArguments: [
        ...getRendererAdditionalArguments(),
        `--minicode-window-owner-id=${windowOwnerId}`,
        `--minicode-window-instance-id=${windowInstanceId}`,
        ...(detached ? ["--minicode-window-mode=detached"] : []),
        ...(detached && detachedKind ? [`--minicode-detached-kind=${detachedKind}`] : []),
        ...(detached && sourceWindowInstanceId ? [`--minicode-source-window-instance-id=${sourceWindowInstanceId}`] : []),
        ...(remoteHostId ? [`--minicode-remote-host-id=${remoteHostId}`] : []),
      ],
    },
  });
  const normalizedWorkspaceRoot = typeof initialWorkspaceRoot === "string" ? initialWorkspaceRoot.trim() : "";
  const initialNavigation = initialSettingsTarget
    ? { conversationId: null, settingsTarget: initialSettingsTarget }
    : popout
      ? { conversationId, popout, workspaceRoot: normalizedWorkspaceRoot, restoreLastConversation }
      : detached
        ? {
            conversationId,
            detached: true,
            ...(detachedKind ? { detachedKind } : {}),
            ...(sourceWindowInstanceId ? { sourceWindowInstanceId } : {}),
            ...(normalizedWorkspaceRoot ? { workspaceRoot: normalizedWorkspaceRoot } : {}),
            ...(detachedTarget ? { detachedTarget } : {}),
          }
        : restoreLastConversation
          ? (normalizedWorkspaceRoot ? { conversationId: null, workspaceRoot: normalizedWorkspaceRoot, restoreLastConversation } : null)
          : { conversationId, ...(normalizedWorkspaceRoot ? { workspaceRoot: normalizedWorkspaceRoot } : {}),
              ...(typeof initialCodeWorkspace === "string" ? { codeWorkspace: initialCodeWorkspace } : {}) };
  const record = { window: mainWindow, webContents: mainWindow.webContents, windowOwnerId, windowInstanceId, windowBindingToken,
    remoteHostId, runtime, initialNavigation,
    ...(savedWindowState.codeWorkspace ? { codeWorkspace: savedWindowState.codeWorkspace,
      initialSavedWorkspace: savedWindowState.codeWorkspace } : {}),
    // Keep a saved-workspace target on this window instance only. The renderer
    // requests its own folder admission through the existing initial route.
    ...((initialCodeWorkspaceFile || reopen) && initialNavigation?.codeWorkspace && !remoteHostId
      ? { initialSavedWorkspace: { root: initialNavigation.codeWorkspace, file: initialCodeWorkspaceFile ?? null } } : {}),
    ...(initialCodeOpener && typeof initialNavigation?.codeWorkspace === "string" && !remoteHostId
      ? { initialCodeOpener: { ...initialCodeOpener, root: initialNavigation.codeWorkspace } } : {}),
    pendingProviderSettings: settingsTab === "provider",
    popout: Boolean(popout),
    detached: Boolean(detached),
    detachedKind: detachedKind || null,
    sourceWindowInstanceId: sourceWindowInstanceId || null,
    detachedTarget: detachedTarget || null,
    deferShow: Boolean(deferShow), readyToShow: false, startupBackend,
    nativeCloseAttempt: false, requestedReload: null, unloadIntent: null,
    closeDialogPending: false, closeDialogRequest: null,
    unsentReviewComments: { count: 0, conversationId: "", summary: "" } };
  mainWindows.set(record.webContents, record);
  if (isPrimaryMainWindowRecord(record)) {
    lastActivePrimaryWindow = mainWindow;
  }

  if (onMainWindowCreated) onMainWindowCreated(mainWindow, record);

  mainWindow.on("ready-to-show", () => {
    record.readyToShow = true;
    if (!record.deferShow && !mainWindow.isDestroyed?.()) {
      mainWindow.show();
    }
  });

  mainWindow.on("focus", () => {
    if (isPrimaryMainWindowRecord(record)) {
      lastActivePrimaryWindow = mainWindow;
      record.hiddenOnClose = false;
    }
  });

  mainWindow.on("move", () => queueWindowStatePersist(mainWindow));
  mainWindow.on("resize", () => queueWindowStatePersist(mainWindow));
  mainWindow.on("maximize", () => queueWindowStatePersist(mainWindow));
  mainWindow.on("unmaximize", () => queueWindowStatePersist(mainWindow));
  mainWindow.on("enter-full-screen", () => queueWindowStatePersist(mainWindow));
  mainWindow.on("leave-full-screen", () => queueWindowStatePersist(mainWindow));
  mainWindow.on("close", (event) => {
    const sourceCloseResume = record.sourceCloseResume === true;
    record.sourceCloseResume = false;
    const source = record.closeSource ?? "native";
    record.closeSource = undefined;
    if (confirmingAppQuit || record.closeDialogPending) {
      event.preventDefault();
      return;
    }
    record.quitClose = getAppQuitting();
    const unsentCount = Number(record.unsentReviewComments?.count) || 0;
    // Installed Codex's close listener bypasses this preference during app quit.
    // The existing parent-draft and original source unload checks still run.
    const needsClosePref = !getAppQuitting() && desktopPreferences.needsCloseConfirmation(source);
    const needsReviewConfirmation = unsentCount > 0 && !approvedQuitReviews.has(record.unsentReviewComments);
    // The native answer follows the exact review snapshot through Code checks
    // and parent draft acknowledgement. An empty update still honors the user's
    // ordinary close preference confirmation.
    if (needsReviewConfirmation && record.closeConfirmed !== record.unsentReviewComments) record.closeConfirmed = false;
    if (!record.closeConfirmed && (needsReviewConfirmation || needsClosePref)) {
      const reviewsAtPrompt = record.unsentReviewComments;
      event.preventDefault();
      record.closeDialogPending = true;
      const request = new AbortController();
      record.closeDialogRequest = request;
      // Original confirmWindowClose rejects the result of a replaced AppView.
      // This native-dialog adaptation uses the existing registered record and
      // pending request, revoked by the original ebn navigation lifecycle.
      const isCurrent = () => record.closeDialogRequest === request
        && !request.signal.aborted
        && mainWindows.get(record.webContents) === record
        && !mainWindow.isDestroyed?.()
        && !record.webContents.isDestroyed?.();
      const cancel = () => {
        if (!isCurrent()) return;
        record.closeDialogRequest = null;
        record.closeDialogPending = false;
        record.parentDraftsCommitted = false;
        record.sourceUnloadRequired = false;
        mainWindow.emit("close-cancelled");
        onMainWindowCloseCancelled(mainWindow);
      };
      const locale = desktopPreferences.getPreferences().localeOverride ?? require("electron").app.getLocale();
      const chinese = /^zh(?:[-_](?:cn|sg|hans.*))?$/i.test(locale);
      const summary = typeof reviewsAtPrompt?.summary === "string" ? reviewsAtPrompt.summary.trim() : "";
      const boxOptions = unsentCount > 0
        ? {
            type: "warning",
            title: chinese ? "存在未发送的本地评审评论" : "Unsent local review comments",
            message: chinese
              ? `当前窗口还有 ${unsentCount} 条未发送的本地 Git 评审评论。确认关闭并丢弃吗？`
              : `This window has ${unsentCount} unsent local Git review comment${unsentCount === 1 ? "" : "s"}. Close anyway?`,
            ...(summary ? { detail: summary.slice(0, 300) } : {}),
            buttons: chinese ? ["取消", "仍要关闭"] : ["Cancel", "Close Anyway"],
            defaultId: 0,
            cancelId: 0,
          }
        : {
            type: "question",
            title: chinese ? "关闭窗口" : "Close window",
            message: chinese ? "关闭这个 MiniCode 窗口？" : "Close this MiniCode window?",
            buttons: chinese ? ["取消", "关闭"] : ["Cancel", "Close"],
            defaultId: 0,
            cancelId: 0,
          };
      try {
        void dialog.showMessageBox(mainWindow, { ...boxOptions, signal: request.signal }).then(({ response }) => {
          if (!isCurrent()) return;
          if (response !== 1) { cancel(); return; }
          record.closeDialogRequest = null;
          record.closeDialogPending = false;
          record.closeConfirmed = reviewsAtPrompt;
          mainWindow.close();
        }, cancel);
      } catch {
        cancel();
      }
      return;
    }
    clearWindowStateSaveTimer(mainWindow);
    persistWindowState(mainWindow);
    const isPrimary = isPrimaryMainWindowRecord(record);
    const hasOtherPrimary = isPrimary && getPrimaryWindows().some((candidate) => candidate !== mainWindow);
    if (
      process.platform === "darwin"
      && !getAppQuitting()
      && isPrimary
      && !hasOtherPrimary
      && typeof mainWindow.hide === "function"
    ) {
      record.closeConfirmed = false;
      record.nativeCloseAttempt = false;
      record.parentDraftsCommitted = false;
      record.sourceUnloadRequired = false;
      record.hiddenOnClose = true;
      if (typeof onPrimaryWindowClosing === "function") {
        try { onPrimaryWindowClosing(mainWindow, record); } catch {}
      }
      if (mainWindow.isFullScreen?.()) {
        event.preventDefault();
        if (!record.pendingHideAfterFullScreen) {
          record.pendingHideAfterFullScreen = true;
          mainWindow.once("leave-full-screen", () => {
            record.pendingHideAfterFullScreen = false;
            if (!getAppQuitting() && record.hiddenOnClose && !mainWindow.isDestroyed?.()) {
              mainWindow.hide();
            }
          });
          mainWindow.setFullScreen(false);
        }
        return;
      }
      event.preventDefault();
      mainWindow.hide();
      return;
    }
    if (deferSourceWindowClose(mainWindow, record, event, sourceCloseResume)) return;
    record.nativeCloseAttempt = true;
    record.requestedReload = null;
  });

  mainWindow.on("closed", () => {
    invalidateCloseDialog(record);
    clearWindowStateSaveTimer(mainWindow);
    if (lastActivePrimaryWindow === mainWindow) {
      lastActivePrimaryWindow = null;
    }
    mainWindows.delete(record.webContents);
    if (onMainWindowClosed) onMainWindowClosed(mainWindow, record);
  });

  attachRendererDiagnostics(mainWindow, `${windowOwnerId}/${windowInstanceId}`);

  mainWindow.webContents.on("will-prevent-unload", () => {
    record.nativeCloseAttempt = false;
    record.closeConfirmed = false;
    onMainWindowUnloadPrevented(mainWindow, record);
  });
  mainWindow.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) invalidateCloseDialog(record);
  });
  mainWindow.webContents.on("render-process-gone", () => invalidateCloseDialog(record));
  mainWindow.webContents.once("destroyed", () => invalidateCloseDialog(record));
  mainWindow.webContents.on("did-navigate", () => {
    invalidateCloseDialog(record);
    record.nativeCloseAttempt = false;
    record.requestedReload = null;
    record.unloadIntent = null;
    record.closeSource = undefined;
    record.parentDraftsCommitted = false;
    record.sourceUnloadRequired = false;
    record.unsentReviewComments = { count: 0, conversationId: "", summary: "" };
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  const publishState = () => publishWindowState(mainWindow);
  mainWindow.on("maximize", publishState);
  mainWindow.on("unmaximize", publishState);
  mainWindow.on("focus", publishState);
  mainWindow.on("blur", publishState);
  mainWindow.on("enter-full-screen", publishState);
  mainWindow.on("leave-full-screen", publishState);
  mainWindow.webContents.on("zoom-changed", publishState);
  if (detachedBrowser) {
    mainWindow.on("always-on-top-changed", publishState);
    if (process.platform !== "darwin") {
      const { nativeTheme } = require("electron");
      const updateOverlay = () => {
        if (!mainWindow.isDestroyed()) mainWindow.setTitleBarOverlay(detachedTitleBarOverlay(mainWindow.webContents.getZoomFactor()));
      };
      mainWindow.webContents.on("zoom-changed", updateOverlay);
      nativeTheme?.on("updated", updateOverlay);
      mainWindow.once("closed", () => nativeTheme?.off("updated", updateOverlay));
    }
  }

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (isTrustedRendererUrl(target, url)) return;
    appendDesktopLog(`[desktop] blocked renderer navigation to ${url || "unknown URL"}`);
    event.preventDefault();
  });

  try {
    if (target.type === "url") {
      await mainWindow.loadURL(target.value);
    } else {
      await mainWindow.loadFile(target.value);
    }
  } catch (error) {
    mainWindow.destroy();
    throw error;
  }

  if (!app.isPackaged && process.env.MINICODE_OPEN_DEVTOOLS === "1") {
    mainWindow.webContents.openDevTools();
  }

  if (savedWindowState.isFullScreen) {
    mainWindow.setFullScreen(true);
  } else if (savedWindowState.isMaximized) {
    mainWindow.maximize();
  }

  return mainWindow;
}

// ---------------------------------------------------------------------------
// Accessors
// ---------------------------------------------------------------------------

function getWindowState(win) {
  return {
    isMaximized: win.isMaximized(),
    isFocused: !(typeof systemFocusSuppressed === "boolean" && systemFocusSuppressed) && win.isFocused(),
    isFullScreen: win.isFullScreen(),
    zoomFactor: win.webContents.getZoomFactor(),
    ...(mainWindows.get(win.webContents)?.detached && typeof win.isAlwaysOnTop === "function"
      ? { isAlwaysOnTop: win.isAlwaysOnTop() } : {}),
  };
}

function setSystemFocusSuppressed(suppressed) {
  const next = Boolean(suppressed);
  if (systemFocusSuppressed === next) return;
  systemFocusSuppressed = next;
  for (const win of getMainWindows()) {
    if (!win.isDestroyed()) publishWindowState(win);
  }
}

function isSystemFocusSuppressed() {
  return systemFocusSuppressed;
}

function publishWindowState(win) {
  const state = getWindowState(win);
  const record = typeof mainWindows !== "undefined" && win?.webContents ? mainWindows.get(win.webContents) : null;
  if (process.platform === "darwin") {
    const zoom = record?.detached && record.detachedKind === "browser" ? Math.min(1, state.zoomFactor) : state.zoomFactor;
    win.setWindowButtonPosition(record?.sourceTitlebarHeight
      ? getMacOSWindowControlsPosition(record.sourceTitlebarHeight, os.release(), 16)
      : windowButtonPosition(zoom, (record?.popout || record?.detached) ? 44 : 46));
  }
  win.webContents.send("minicode:window:state", state);
}

function setSourceTitlebarHeight(win, height) {
  const record = win?.webContents ? mainWindows.get(win.webContents) : null;
  if (!record || win.isDestroyed?.()) return;
  const next = Number.isFinite(height) && height > 0 && height <= 100 ? height : undefined;
  if (record.sourceTitlebarHeight === next) return;
  record.sourceTitlebarHeight = next;
  publishWindowState(win);
}

function focusSourceWindow(win) {
  const record = win ? getWindowRecord(win) : null;
  if (!record || (!record.detached && !record.sourceWindowInstanceId)) return null;
  const expectedRemoteHostId = record.remoteHostId ?? null;
  const matchesHost = (candidate) => Boolean(
    candidate
    && candidate !== win
    && !candidate.isDestroyed?.()
    && (getWindowRecord(candidate)?.remoteHostId ?? null) === expectedRemoteHostId,
  );
  const sourceId = record.sourceWindowInstanceId;
  let sourceWin = sourceId ? getWindowByInstanceId(sourceId) : null;
  if (!matchesHost(sourceWin)) {
    sourceWin = getMainWindows().find((candidate) => matchesHost(candidate)) || null;
  }
  if (!sourceWin) return null;
  focusMainWindow(sourceWin);
  return sourceWin;
}

function showLastActivePrimaryWindow() {
  const candidate = lastActivePrimaryWindow && !lastActivePrimaryWindow.isDestroyed?.()
    ? lastActivePrimaryWindow
    : (getPrimaryWindows()[0] || null);
  if (!candidate || candidate.isDestroyed?.()) {
    lastActivePrimaryWindow = null;
    return null;
  }
  const record = getWindowRecord(candidate);
  if (record) {
    record.hiddenOnClose = false;
    record.pendingHideAfterFullScreen = false;
    record.deferShow = false;
  }
  if (candidate.isMinimized?.()) candidate.restore();
  candidate.show?.();
  candidate.focus?.();
  return candidate;
}

function getMainWindow() {
  const records = Array.from(mainWindows.values());
  return (records.find((record) => record.windowOwnerId === "primary") || records[0])?.window || null;
}

function setMainWindow(win) {
  const current = getMainWindow();
  if (current) mainWindows.delete(current.webContents);
  if (win) mainWindows.set(win.webContents, { window: win, webContents: win.webContents, windowOwnerId: "primary", windowInstanceId: crypto.randomUUID(), windowBindingToken: crypto.randomBytes(32).toString("hex") });
}

function getMainWindows() {
  return Array.from(mainWindows.values(), (record) => record.window);
}

function getWindowRecord(window) {
  return mainWindows.get(window.webContents) || null;
}

function getWindowForSender(sender) {
  return mainWindows.get(sender)?.window || null;
}

function registerAuxiliaryWindow(window, { kind, windowOwnerId = null, runtime = {} } = {}) {
  const record = { window, webContents: window.webContents, kind, windowOwnerId, runtime,
    remoteHostId: runtime?.remoteHost?.id ?? null, windowInstanceId: crypto.randomUUID(),
    windowBindingToken: crypto.randomBytes(32).toString("hex"),
    nativeCloseAttempt: false, requestedReload: null, unloadIntent: null };
  auxiliaryWindows.set(record.webContents, record);
  window.once("closed", () => auxiliaryWindows.delete(record.webContents));
  attachRendererDiagnostics(window, `${kind}/${record.windowInstanceId}`);
  return record;
}

function getAuxiliaryWindowRecord(window) {
  return auxiliaryWindows.get(window.webContents) || null;
}

function getAuxiliaryWindowRecordByInstanceId(instanceId, kind) {
  return Array.from(auxiliaryWindows.values()).find(record => record.windowInstanceId === instanceId && record.kind === kind) || null;
}

function getAuxiliaryWindowForSender(sender, kind) {
  const record = auxiliaryWindows.get(sender);
  return record?.kind === kind ? record.window : null;
}

function getAuxiliaryWindows() {
  return Array.from(auxiliaryWindows.values(), record => record.window);
}

const getOwnedWindowRecord = window => getWindowRecord(window) || getAuxiliaryWindowRecord(window);

function getWindowByInstanceId(instanceId) {
  return getWindowRecordByInstanceId(instanceId)?.window || null;
}

function getWindowRecordByInstanceId(instanceId) {
  return Array.from(mainWindows.values()).find((record) => record.windowInstanceId === instanceId) || null;
}

function getFocusedMainWindow() {
  const focused = BrowserWindow.getFocusedWindow();
  return focused && getWindowRecord(focused) ? focused : getMainWindow();
}

function captureUnloadIntent(window) {
  const record = getOwnedWindowRecord(window);
  const intent = { id: crypto.randomUUID(), action: record.nativeCloseAttempt ? "close" : "reload",
    ignoreCache: record.nativeCloseAttempt ? false : record.requestedReload === true };
  if (intent.action === "close" && record.sourceUnloadRequired && !record.parentDraftsCommitted) {
    intent.sourceUnloadRequired = true;
  }
  record.requestedReload = null;
  record.unloadIntent = { ...intent, closeConfirmed: record.closeConfirmed };
  return intent;
}

function reloadWindow(window, ignoreCache = false) {
  const record = getOwnedWindowRecord(window);
  record.nativeCloseAttempt = false;
  record.requestedReload = ignoreCache;
  if (ignoreCache) window.webContents.reloadIgnoringCache();
  else window.webContents.reload();
}

// A prevented unload can still resume after a successful flush. Only the
// renderer holding the current intent can report a terminal commit failure.
function cancelUnload(window, intentId) {
  const record = getWindowRecord(window);
  const intent = record?.unloadIntent;
  if (!intent || intent.id !== intentId) return false;
  record.unloadIntent = null;
  if (intent.action === "close") {
    record.nativeCloseAttempt = false;
    record.closeConfirmed = false;
    record.parentDraftsCommitted = false;
    record.sourceUnloadRequired = false;
    window.emit("close-cancelled");
    onMainWindowCloseCancelled(window);
  }
  return true;
}

function resumeUnload(window, intentId) {
  const record = getOwnedWindowRecord(window);
  const intent = record.unloadIntent;
  if (!intent || intent.id !== intentId) return false;
  record.unloadIntent = null;
  if (intent.action === "close") {
    record.closeConfirmed = intent.closeConfirmed;
    if (intent.sourceUnloadRequired) record.parentDraftsCommitted = true;
    window.close();
  }
  else reloadWindow(window, intent.ignoreCache);
  return true;
}

function setUnsentReviewComments(window, payload = {}) {
  const record = getWindowRecord(window);
  if (!record) return { count: 0, conversationId: "", summary: "" };
  const rawCount = typeof payload === "number" ? payload : payload?.count;
  const count = Number.isFinite(Number(rawCount)) ? Math.max(0, Math.min(10_000, Math.floor(Number(rawCount)))) : 0;
  const conversationId = typeof payload?.conversationId === "string" ? payload.conversationId.trim().slice(0, 128) : "";
  const summary = typeof payload?.summary === "string" ? payload.summary.trim().slice(0, 300) : "";
  record.unsentReviewComments = { count, conversationId, summary };
  return { ...record.unsentReviewComments };
}

function setWindowTitle(window, rawTitle) {
  if (!window || window.isDestroyed?.()) return "";
  const normalized = typeof rawTitle === "string"
    ? rawTitle.replace(/[\r\n\0]+/g, " ").trim().slice(0, 160)
    : "";
  const nextTitle = normalized || "MiniCode";
  const record = getWindowRecord(window);
  if (record) record.title = nextTitle;
  try {
    if (typeof window.setTitle === "function") window.setTitle(nextTitle);
  } catch {}
  return nextTitle;
}

const presentationSlideshows = new Map();

function buildSlideshowWindowHtml(role, title) {
  const safeTitle = String(title || "MiniCode Presentation")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  const heading = role === "notes" ? `${safeTitle} — Presenter Notes` : safeTitle;
  const isNotes = role === "notes";
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: https: http:;"><title>${heading}</title><style>*{box-sizing:border-box}body{margin:0;background:#0d0e12;color:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;display:flex;flex-direction:column;height:100vh;overflow:hidden}header{padding:10px 16px;border-bottom:1px solid #262830;font-size:13px;display:flex;justify-content:space-between;align-items:center;flex-shrink:0}main{flex:1;min-height:0;padding:16px;display:flex;gap:16px;overflow:hidden}.stage-shell{flex:1;min-width:0;min-height:0;display:flex;align-items:center;justify-content:center;overflow:hidden}.slide-frame{position:relative;overflow:hidden;border-radius:8px;box-shadow:0 16px 48px rgba(0,0,0,0.45);transform-origin:center center;flex-shrink:0;color:#111}.slide-el{position:absolute;box-sizing:border-box;overflow:hidden}.slide-text{width:100%;height:100%;white-space:pre-wrap;word-break:break-word;line-height:1.35;padding:4px 6px}.slide-img{width:100%;height:100%;object-fit:contain;display:block}.slide-img-fallback{width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:12px;color:#64748b;background:rgba(148,163,184,0.12);padding:8px;text-align:center}.slide-shape{width:100%;height:100%;position:relative;display:flex;align-items:center;justify-content:center;text-align:center;padding:6px}.slide-chart{width:100%;height:100%;display:flex;flex-direction:column;background:rgba(255,255,255,0.92);border-radius:6px;padding:6px 8px}.slide-chart-title{font-size:12px;font-weight:600;color:#1e293b;margin-bottom:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.notes-rail{width:340px;flex-shrink:0;display:flex;flex-direction:column;gap:12px;min-height:0}.next-card{background:#181a20;border:1px solid #2b2e38;border-radius:8px;padding:10px;display:flex;flex-direction:column;gap:8px}.next-label{font-size:11px;text-transform:uppercase;letter-spacing:0.04em;color:#94a3b8}.next-preview{width:100%;height:160px;display:flex;align-items:center;justify-content:center;overflow:hidden;background:#0b0c10;border-radius:6px}pre{flex:1;min-height:0;overflow:auto;white-space:pre-wrap;font-family:inherit;font-size:15px;line-height:1.55;margin:0;padding:12px;background:#181a20;border:1px solid #2b2e38;border-radius:8px;color:#e5e7eb}</style></head><body><header><span id="slide-counter">Slide 1</span><span id="slide-timer">00:00</span></header><main><div id="stage-shell" class="stage-shell"><div id="slide-body" class="slide-frame"></div></div><aside id="notes-rail" class="notes-rail" style="display:${isNotes ? "flex" : "none"}"><div class="next-card"><span class="next-label">Next Slide</span><div id="next-preview" class="next-preview"></div></div><pre id="slide-notes"></pre></aside></main><script>(function(){var IS_NOTES=${isNotes ? "true" : "false"};var SVG_NS="http://www.w3.org/2000/svg";var PALETTE=["#2563eb","#10b981","#f59e0b","#ef4444","#8b5cf6","#06b6d4"];var SAFE_COLOR=/^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|[a-zA-Z]{3,24}|(?:rgb|rgba|hsl|hsla)\\(\\s*[0-9.%\\s,/+-]+\\))$/;var SAFE_GRADIENT=/^(?:linear|radial)-gradient\\([0-9a-zA-Z#%.,\\s/+-]+\\)$/;var lastState=null;var safeBg=function(v){if(typeof v!=="string")return"#ffffff";var t=v.trim();if(SAFE_COLOR.test(t)||SAFE_GRADIENT.test(t))return t;return"#ffffff";};var safeColor=function(v,fb){if(typeof v!=="string")return fb;var t=v.trim();return SAFE_COLOR.test(t)?t:fb;};var safeImg=function(src){if(typeof src!=="string")return"";var t=src.trim();if(/^data:image\\/(png|jpeg|jpg|gif|webp|svg\\+xml|bmp);base64,/i.test(t))return t;if(/^https?:\\/\\//i.test(t))return t;return"";};var dimsFor=function(ar){if(ar==="4:3")return{w:800,h:600};if(ar==="16:10")return{w:800,h:500};return{w:800,h:450};};var fmt=function(ms){var s=Math.max(0,Math.floor((Number(ms)||0)/1000));var m=String(Math.floor(s/60)).padStart(2,"0");var r=String(s%60).padStart(2,"0");return m+":"+r;};var svgEl=function(tag,attrs){var n=document.createElementNS(SVG_NS,tag);if(attrs){Object.keys(attrs).forEach(function(k){if(attrs[k]!==undefined&&attrs[k]!==null)n.setAttribute(k,String(attrs[k]));});}return n;};var renderChart=function(el){var wrap=document.createElement("div");wrap.className="slide-chart";var cfg=el.chart||el;var title=cfg.title||el.title||"";if(title){var h=document.createElement("div");h.className="slide-chart-title";h.textContent=String(title);wrap.appendChild(h);}var cats=Array.isArray(cfg.categories)?cfg.categories:[];var series=Array.isArray(cfg.series)&&cfg.series.length?cfg.series:[{name:"Series 1",values:Array.isArray(cfg.values)?cfg.values:[30,55,40,75]}];var kind=String(cfg.chartType||cfg.type||"bar").toLowerCase();var svg=svgEl("svg",{viewBox:"0 0 320 180",preserveAspectRatio:"xMidYMid meet"});svg.style.width="100%";svg.style.flex="1";svg.style.minHeight="0";if(kind==="pie"||kind==="doughnut"){var vals=(series[0]&&Array.isArray(series[0].values)?series[0].values:[]).map(function(x){return Math.max(0,Number(x)||0);});var sum=vals.reduce(function(a,b){return a+b;},0)||1;var ang=-Math.PI/2;for(var i=0;i<vals.length;i+=1){var frac=vals[i]/sum;var next=ang+frac*Math.PI*2;var x1=160+68*Math.cos(ang),y1=90+68*Math.sin(ang);var x2=160+68*Math.cos(next),y2=90+68*Math.sin(next);var large=frac>0.5?1:0;var d="M 160 90 L "+x1+" "+y1+" A 68 68 0 "+large+" 1 "+x2+" "+y2+" Z";svg.appendChild(svgEl("path",{d:d,fill:PALETTE[i%PALETTE.length],stroke:"#fff","stroke-width":1.5}));ang=next;}if(kind==="doughnut"){svg.appendChild(svgEl("circle",{cx:160,cy:90,r:34,fill:"#fff"}));}}else{var maxV=1;series.forEach(function(s){(Array.isArray(s.values)?s.values:[]).forEach(function(v){var n=Number(v)||0;if(n>maxV)maxV=n;});});var count=Math.max(1,cats.length,series.reduce(function(m,s){return Math.max(m,(s.values||[]).length);},0));svg.appendChild(svgEl("line",{x1:28,y1:156,x2:306,y2:156,stroke:"#cbd5e1","stroke-width":1}));svg.appendChild(svgEl("line",{x1:28,y1:16,x2:28,y2:156,stroke:"#cbd5e1","stroke-width":1}));if(kind==="line"||kind==="area"||kind==="scatter"){series.forEach(function(s,si){var vals=Array.isArray(s.values)?s.values:[];var color=safeColor(s.color,PALETTE[si%PALETTE.length]);var pts=[];for(var j=0;j<vals.length;j+=1){var px=36+(count>1?(j/(count-1))*260:130);var py=152-(Math.max(0,Number(vals[j])||0)/maxV)*128;pts.push(px+","+py);svg.appendChild(svgEl("circle",{cx:px,cy:py,r:3.2,fill:color}));}if(kind!=="scatter"&&pts.length>1){svg.appendChild(svgEl("polyline",{points:pts.join(" "),fill:"none",stroke:color,"stroke-width":2.2}));}});}else{var slot=268/count;var bw=Math.max(6,(slot-8)/Math.max(1,series.length));series.forEach(function(s,si){var vals=Array.isArray(s.values)?s.values:[];var color=safeColor(s.color,PALETTE[si%PALETTE.length]);for(var j=0;j<vals.length;j+=1){var hVal=(Math.max(0,Number(vals[j])||0)/maxV)*132;var bx=32+j*slot+si*bw;svg.appendChild(svgEl("rect",{x:bx,y:156-hVal,width:Math.max(4,bw-2),height:hVal,rx:2,fill:color}));}});}}wrap.appendChild(svg);return wrap;};var renderSlideInto=function(container,slide,aspectRatio,maxW,maxH){container.textContent="";var dims=dimsFor(aspectRatio);var scale=Math.min(Math.max(0.1,(maxW||dims.w)/dims.w),Math.max(0.1,(maxH||dims.h)/dims.h));container.style.width=dims.w+"px";container.style.height=dims.h+"px";container.style.transform="scale("+scale+")";container.style.background=safeBg(slide&&slide.background);var els=Array.isArray(slide&&slide.elements)?slide.elements:[];for(var i=0;i<els.length;i+=1){var el=els[i];if(!el||typeof el!=="object")continue;var wrap=document.createElement("div");wrap.className="slide-el";wrap.setAttribute("data-element-kind",String(el.kind||"text"));wrap.style.left=(Number(el.x)||0)+"px";wrap.style.top=(Number(el.y)||0)+"px";wrap.style.width=Math.max(16,Number(el.width)||160)+"px";wrap.style.height=Math.max(16,Number(el.height)||48)+"px";if(Number(el.rotation)){wrap.style.transform="rotate("+Number(el.rotation)+"deg)";}if(typeof el.opacity==="number"&&isFinite(el.opacity)){wrap.style.opacity=String(Math.max(0,Math.min(1,el.opacity)));}var b=el.border;var hasBorder=b&&b.style&&b.style!=="none";var borderCss=hasBorder?(Math.max(1,Number(b.width)||1)+"px "+String(b.style)+" "+safeColor(b.color,"#2563eb")):"";if(el.kind==="image"){var src=safeImg(el.src);if(src){var img=document.createElement("img");img.className="slide-img";img.src=src;img.alt=String(el.alt||"");if(el.crop&&typeof el.crop==="object"){var c=el.crop;var topP=Math.max(0,Math.min(90,(Number(c.top)||0)*100));var rightP=Math.max(0,Math.min(90,(Number(c.right)||0)*100));var bottomP=Math.max(0,Math.min(90,(Number(c.bottom)||0)*100));var leftP=Math.max(0,Math.min(90,(Number(c.left)||0)*100));img.style.clipPath="inset("+topP+"% "+rightP+"% "+bottomP+"% "+leftP+"%)";}if(borderCss)wrap.style.border=borderCss;img.onerror=function(){wrap.textContent="";var fb=document.createElement("div");fb.className="slide-img-fallback";fb.textContent=String(el.alt||"Image unavailable");wrap.appendChild(fb);};wrap.appendChild(img);}else{var fb=document.createElement("div");fb.className="slide-img-fallback";fb.textContent=String(el.alt||"Image unavailable");wrap.appendChild(fb);}}else if(el.kind==="chart"){if(borderCss)wrap.style.border=borderCss;wrap.appendChild(renderChart(el));}else if(el.kind==="shape"){var box=document.createElement("div");box.className="slide-shape";var shape=String(el.shape||"rectangle");var fill=safeColor(el.fill,"#dbeafe");var stroke=hasBorder?safeColor(b.color,"#2563eb"):"none";var sw=hasBorder?Math.max(1,Number(b.width)||2):0;if(shape==="triangle"||shape==="diamond"||shape==="arrow"||shape==="callout"){var ssvg=svgEl("svg",{viewBox:"0 0 100 100",preserveAspectRatio:"none"});ssvg.style.position="absolute";ssvg.style.inset="0";ssvg.style.width="100%";ssvg.style.height="100%";if(shape==="callout"){ssvg.appendChild(svgEl("path",{d:"M8,6 H92 Q96,6 96,10 V70 Q96,74 92,74 H36 L16,95 L22,74 H8 Q4,74 4,70 V10 Q4,6 8,6 Z",fill:fill,stroke:stroke,"stroke-width":sw}));}else{var pts=shape==="triangle"?"50,3 97,97 3,97":(shape==="diamond"?"50,3 97,50 50,97 3,50":"3,28 64,28 64,6 97,50 64,94 64,72 3,72");ssvg.appendChild(svgEl("polygon",{points:pts,fill:fill,stroke:stroke,"stroke-width":sw}));}box.appendChild(ssvg);}else{box.style.background=fill;if(borderCss)box.style.border=borderCss;if(shape==="ellipse"||shape==="circle")box.style.borderRadius="50%";else if(shape==="rounded")box.style.borderRadius="12px";}if(el.text){var span=document.createElement("span");span.style.position="relative";span.style.zIndex="1";span.style.color=safeColor(el.color,"#0f172a");span.style.fontSize=(Number(el.fontSize)||16)+"px";span.textContent=String(el.text);box.appendChild(span);}wrap.appendChild(box);}else{var txt=document.createElement("div");txt.className="slide-text";txt.style.color=safeColor(el.color,"#0f172a");txt.style.fontSize=(Number(el.fontSize)||20)+"px";if(el.bold)txt.style.fontWeight="700";if(el.italic)txt.style.fontStyle="italic";if(el.underline)txt.style.textDecoration="underline";if(el.align)txt.style.textAlign=String(el.align);if(el.fill)txt.style.background=safeColor(el.fill,"transparent");if(borderCss)txt.style.border=borderCss;txt.textContent=String(el.text||el.title||"");wrap.appendChild(txt);}container.appendChild(wrap);}};var render=function(st){if(!st||typeof st!=="object")return;lastState=st;var counter=document.getElementById("slide-counter");var timer=document.getElementById("slide-timer");var shell=document.getElementById("stage-shell");var body=document.getElementById("slide-body");var notes=document.getElementById("slide-notes");var nextWrap=document.getElementById("next-preview");if(counter)counter.textContent="Slide "+((st.currentSlideIndex||0)+1)+" / "+(st.totalSlides||1);if(timer)timer.textContent=fmt(st.elapsedMs);if(body&&shell){var rect=shell.getBoundingClientRect();renderSlideInto(body,st.activeSlide,st.aspectRatio,rect.width||800,rect.height||450);}if(IS_NOTES&&nextWrap){nextWrap.textContent="";if(st.nextSlide){var nextFrame=document.createElement("div");nextFrame.className="slide-frame";nextWrap.appendChild(nextFrame);var nrect=nextWrap.getBoundingClientRect();renderSlideInto(nextFrame,st.nextSlide,st.aspectRatio,nrect.width||280,nrect.height||150);}else{nextWrap.textContent="End of presentation";}}if(notes){notes.textContent=IS_NOTES?String(st.speakerNotes||""):"";}};window.addEventListener("resize",function(){if(lastState)render(lastState);});if(window.__MINICODE_SLIDESHOW__&&typeof window.__MINICODE_SLIDESHOW__.onSlideshowState==="function"){window.__MINICODE_SLIDESHOW__.onSlideshowState(render);}})();</script></body></html>`;
}

function getAllDisplaysSafe() {
  try {
    const electron = require("electron");
    if (electron?.screen && typeof electron.screen.getAllDisplays === "function") {
      return electron.screen.getAllDisplays() || [];
    }
  } catch { /* test context without screen */ }
  return [];
}

function serializeSlideshowState(entry) {
  const now = Date.now();
  const elapsedMs = entry.timerRunning
    ? entry.elapsedBeforeStartMs + Math.max(0, now - entry.timerStartedAt)
    : entry.elapsedBeforeStartMs;
  const activeSlide = entry.slides[entry.currentSlideIndex] || null;
  const nextSlide = entry.slides[entry.currentSlideIndex + 1] || null;
  return {
    sessionId: entry.sessionId,
    title: entry.title,
    aspectRatio: entry.aspectRatio || "16:9",
    totalSlides: entry.slides.length,
    currentSlideIndex: entry.currentSlideIndex,
    withNotes: entry.withNotes,
    timerRunning: entry.timerRunning,
    elapsedMs,
    activeSlide,
    nextSlide,
    speakerNotes: activeSlide?.speakerNotes || "",
    stageWindowOpen: Boolean(entry.stageWindow && !entry.stageWindow.isDestroyed?.()),
    notesWindowOpen: Boolean(entry.notesWindow && !entry.notesWindow.isDestroyed?.()),
  };
}

function broadcastSlideshowState(entry, eventType = "updated") {
  const state = { type: eventType, ...serializeSlideshowState(entry) };
  const targets = [entry.stageWindow, entry.notesWindow, entry.ownerWindow];
  for (const win of targets) {
    if (win && !win.isDestroyed?.() && typeof win.webContents?.send === "function") {
      try { win.webContents.send("minicode:artifactSession:slideshowState", state); } catch { /* ignore */ }
    }
  }
  return state;
}

function closePresentationSlideshow(sessionId) {
  const id = typeof sessionId === "string" ? sessionId.trim() : "";
  const entry = presentationSlideshows.get(id);
  if (!entry) return { closed: false, sessionId: id };
  presentationSlideshows.delete(id);
  entry.closing = true;
  for (const win of [entry.notesWindow, entry.stageWindow]) {
    if (win && !win.isDestroyed?.()) {
      try { win.close(); } catch { /* ignore */ }
    }
  }
  entry.stageWindow = null;
  entry.notesWindow = null;
  broadcastSlideshowState(entry, "closed");
  return { closed: true, sessionId: id };
}

function closePresentationSlideshowsForOwner(ownerWindow) {
  if (!ownerWindow) return 0;
  let closed = 0;
  for (const [id, entry] of Array.from(presentationSlideshows.entries())) {
    if (entry.ownerWindow === ownerWindow) {
      if (closePresentationSlideshow(id).closed) closed += 1;
    }
  }
  return closed;
}

function closeAllPresentationSlideshows() {
  let closed = 0;
  for (const id of Array.from(presentationSlideshows.keys())) {
    if (closePresentationSlideshow(id).closed) closed += 1;
  }
  return closed;
}

async function openPresentationSlideshowWindow({
  sessionId,
  title = "Presentation",
  aspectRatio = "16:9",
  slides = [],
  currentSlideIndex = 0,
  withNotes = false,
  fullscreen = true,
  ownerWindow = null,
} = {}) {
  const id = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : "";
  if (!id) throw new Error("Presentation slideshow requires a sessionId.");
  const normalizedSlides = Array.isArray(slides) && slides.length > 0
    ? slides.map((s, idx) => ({
      id: typeof s?.id === "string" ? s.id : `slide-${idx + 1}`,
      background: typeof s?.background === "string" ? s.background : "#ffffff",
      elements: Array.isArray(s?.elements) ? s.elements : [],
      speakerNotes: typeof s?.speakerNotes === "string" ? s.speakerNotes : "",
    }))
    : [{ id: "slide-1", background: "#ffffff", elements: [], speakerNotes: "" }];
  const clampedIdx = Math.max(0, Math.min(normalizedSlides.length - 1, Number.isInteger(currentSlideIndex) ? currentSlideIndex : 0));

  if (presentationSlideshows.has(id)) {
    closePresentationSlideshow(id);
  }

  const displays = getAllDisplaysSafe();
  const stageDisplay = displays.length > 1 ? displays[1] : displays[0];
  const notesDisplay = displays[0];
  const pendingWindows = [];
  const createSafeChild = (opts, role) => {
    const win = new BrowserWindow({
      show: true,
      backgroundColor: "#111111",
      webPreferences: {
        preload: path.join(__dirname, "presentation-slideshow-preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
      ...opts,
    });
    pendingWindows.push(win);
    win.webContents?.setWindowOpenHandler?.(() => ({ action: "deny" }));
    win.webContents?.on?.("will-navigate", (ev) => ev.preventDefault());
    const ownerRec = ownerWindow ? getWindowRecord(ownerWindow) : null;
    registerAuxiliaryWindow(win, {
      kind: `presentation-${role}`,
      windowOwnerId: ownerRec?.windowOwnerId || `presentation-${role}-${id}`,
      runtime: ownerRec?.runtime || {},
    });
    return win;
  };

  // A partially constructed pair has no session entry for owner cleanup yet.
  let stageWindow;
  let notesWindow = null;
  try {
    const stageBounds = stageDisplay?.bounds || { x: 80, y: 60, width: 1280, height: 720 };
    stageWindow = createSafeChild({
      title: `${title} — Slideshow`,
      x: stageBounds.x,
      y: stageBounds.y,
      width: stageBounds.width,
      height: stageBounds.height,
      fullscreen: Boolean(fullscreen),
    }, "stage");

    if (withNotes) {
      const notesBounds = notesDisplay?.workArea || notesDisplay?.bounds || { x: 120, y: 100, width: 960, height: 640 };
      notesWindow = createSafeChild({
        title: `${title} — Presenter Notes`,
        x: notesBounds.x,
        y: notesBounds.y,
        width: Math.min(1040, notesBounds.width),
        height: Math.min(720, notesBounds.height),
        fullscreen: false,
      }, "notes");
    }
  } catch (error) {
    for (const win of pendingWindows.reverse()) {
      try { if (!win.isDestroyed()) win.close(); } catch { /* preserve the startup error */ }
    }
    throw error;
  }

  const entry = {
    sessionId: id,
    title: String(title || "Presentation"),
    aspectRatio: typeof aspectRatio === "string" && aspectRatio.trim() ? aspectRatio.trim() : "16:9",
    slides: normalizedSlides,
    currentSlideIndex: clampedIdx,
    withNotes: Boolean(withNotes),
    timerRunning: true,
    timerStartedAt: Date.now(),
    elapsedBeforeStartMs: 0,
    stageWindow,
    notesWindow,
    ownerWindow: ownerWindow || null,
    closing: false,
  };
  presentationSlideshows.set(id, entry);

  const onWindowClosed = (closedRole) => {
    if (entry.closing) return;
    if (closedRole === "stage") {
      // Closing the main slideshow window tears down the paired notes window too.
      closePresentationSlideshow(id);
    } else if (closedRole === "notes") {
      entry.notesWindow = null;
      entry.withNotes = false;
      broadcastSlideshowState(entry, "updated");
    }
  };
  stageWindow.on?.("closed", () => onWindowClosed("stage"));
  notesWindow?.on?.("closed", () => onWindowClosed("notes"));
  // Mirror PresentationEditorSlideshow when a native window owns keyboard focus.
  for (const win of pendingWindows) {
    win.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.meta || input.control || input.alt || input.isComposing) return;
      if (presentationSlideshows.get(id) !== entry || win.isDestroyed()) return;
      let index = entry.currentSlideIndex;
      switch (input.key) {
        case "Escape":
          event.preventDefault();
          closePresentationSlideshow(id);
          return;
        case "ArrowRight": case "ArrowDown": case "PageDown": case " ": index++; break;
        case "ArrowLeft": case "ArrowUp": case "PageUp": index--; break;
        case "Home": index = 0; break;
        case "End": index = entry.slides.length - 1; break;
        default: return;
      }
      event.preventDefault();
      if (index !== entry.currentSlideIndex && index >= 0 && index < entry.slides.length) {
        syncPresentationSlideshow(id, { currentSlideIndex: index });
      }
    });
  }
  // Keep the pair registered during navigation so owner and quit cleanup can cancel it.
  const load = async (win, role) => {
    const html = buildSlideshowWindowHtml(role, title);
    try {
      await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    } catch (error) {
      // The presenter can dismiss notes while the stage is still loading.
      if (role === "notes" && !entry.notesWindow) return;
      throw error;
    }
  };
  try {
    await Promise.all([load(stageWindow, "stage"), notesWindow && load(notesWindow, "notes")]);
  } catch (error) {
    if (presentationSlideshows.get(id) === entry) {
      closePresentationSlideshow(id);
      throw error;
    }
  }
  const current = presentationSlideshows.get(id);
  if (current !== entry) {
    // A late IPC reply must not reset the owner's replacement slideshow.
    return current && current.ownerWindow === entry.ownerWindow
      ? { type: "synced", ...serializeSlideshowState(current) }
      : { type: "closed", ...serializeSlideshowState(entry) };
  }
  return broadcastSlideshowState(entry, "opened");
}

function syncPresentationSlideshow(sessionId, patch = {}) {
  const id = typeof sessionId === "string" ? sessionId.trim() : "";
  const entry = presentationSlideshows.get(id);
  if (!entry) throw new Error(`Presentation slideshow is not active for session: ${id}`);
  if (typeof patch.aspectRatio === "string" && patch.aspectRatio.trim()) {
    entry.aspectRatio = patch.aspectRatio.trim();
  }
  if (Array.isArray(patch.slides) && patch.slides.length > 0) {
    const activeId = entry.slides[entry.currentSlideIndex]?.id;
    entry.slides = patch.slides.map((s, idx) => ({
      id: typeof s?.id === "string" ? s.id : `slide-${idx + 1}`,
      background: typeof s?.background === "string" ? s.background : "#ffffff",
      elements: Array.isArray(s?.elements) ? s.elements : [],
      speakerNotes: typeof s?.speakerNotes === "string" ? s.speakerNotes : "",
    }));
    // session.patched carries slides alone. Match PresentationEditor.applyOps
    // when a slide moves or disappears, unless the caller also navigates.
    if (!Number.isInteger(patch.currentSlideIndex)) {
      entry.currentSlideIndex = Math.max(0, entry.slides.findIndex((slide) => slide.id === activeId));
    }
  }
  if (Number.isInteger(patch.currentSlideIndex)) {
    entry.currentSlideIndex = Math.max(0, Math.min(entry.slides.length - 1, patch.currentSlideIndex));
  }
  if (typeof patch.speakerNotes === "string" && entry.slides[entry.currentSlideIndex]) {
    entry.slides[entry.currentSlideIndex].speakerNotes = patch.speakerNotes;
  }
  if (patch.timerAction === "pause" && entry.timerRunning) {
    entry.elapsedBeforeStartMs += Math.max(0, Date.now() - entry.timerStartedAt);
    entry.timerRunning = false;
  } else if (patch.timerAction === "start" && !entry.timerRunning) {
    entry.timerStartedAt = Date.now();
    entry.timerRunning = true;
  } else if (patch.timerAction === "reset") {
    entry.elapsedBeforeStartMs = 0;
    entry.timerStartedAt = Date.now();
  }
  return broadcastSlideshowState(entry, "updated");
}

function getPresentationSlideshowState(sessionId) {
  const entry = presentationSlideshows.get(typeof sessionId === "string" ? sessionId.trim() : "");
  return entry ? serializeSlideshowState(entry) : null;
}

function readWindowStatePublic() {
  return readWindowState();
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  init,
  DEFAULT_WINDOW_STATE,
  WINDOW_GEOMETRY_TOKENS,
  windowButtonPosition,
  getMacOSWindowControlsPosition,

  // Window state
  readWindowState: readWindowStatePublic,
  getWindowState,
  setSystemFocusSuppressed,
  isSystemFocusSuppressed,
  publishWindowState,
  setSourceTitlebarHeight,
  persistWindowState,
  queueWindowStatePersist,
  clearWindowStateSaveTimer,

  // Window management
  createMainWindow,
  createNewWindow,
  revealMainWindow,
  focusMainWindow,
  focusSourceWindow,
  showLastActivePrimaryWindow,
  getPrimaryWindows,
  confirmAppQuit,
  markAppQuitting,
  resetAppQuitting,
  getAppQuitting,
  getMainWindow,
  getMainWindows,
  getWindowRecord,
  getWindowForSender,
  registerAuxiliaryWindow,
  getAuxiliaryWindowRecord,
  getAuxiliaryWindowRecordByInstanceId,
  getAuxiliaryWindowForSender,
  getAuxiliaryWindows,
  getWindowByInstanceId,
  getWindowRecordByInstanceId,
  getFocusedMainWindow,
  captureUnloadIntent,
  cancelUnload,
  resumeUnload,
  reloadWindow,
  setMainWindow,
  setUnsentReviewComments,
  setWindowTitle,
  requestCloseWindow,
  buildSlideshowWindowHtml,
  openPresentationSlideshowWindow,
  syncPresentationSlideshow,
  closePresentationSlideshow,
  closePresentationSlideshowsForOwner,
  closeAllPresentationSlideshows,
  getPresentationSlideshowState,

  // Frontend target
  getFrontendDistFile,
  getFrontendTarget,
  setAppProtocolReady,
  isTrustedRendererUrl,
};
