const { app, BrowserWindow, WebContentsView, clipboard, contentTracing, crashReporter, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, powerSaveBlocker, protocol, safeStorage, screen, session, shell, systemPreferences, Tray, webContents } = require("electron");
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const {
  sanitizeProcessEnv,
  applyCodexChromiumSwitches,
  loadLoginShellEnvironment,
} = require("./startup-env");

// Configure isolated userData before claiming the single-instance lock so
// separate test/dev profiles do not collide, then bail out immediately on lock
// loss before any disk reads, subsystem wiring, or app.whenReady() execution.
if (process.env.MINICODE_USER_DATA_DIR) {
  app.setPath("userData", process.env.MINICODE_USER_DATA_DIR);
} else {
  app.setPath("userData", path.join(app.getPath("appData"), require("./package.json").name));
}

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
  if (typeof app.exit === "function") app.exit(0);
  return;
}

if (!app.isPackaged) {
  sanitizeProcessEnv(process.env);
}
applyCodexChromiumSwitches(app.commandLine);

// ---------------------------------------------------------------------------
// Extracted modules
// ---------------------------------------------------------------------------

const utils = require("./utils");
const security = require("./security");
const backendSidecar = require("./backend-sidecar");
const cdpBridge = require("./cdp-bridge");
const embeddedBrowserManager = require("./embedded-browser-manager");
const { createVSCodeWorkbenchHost } = require("./vscode-workbench-host");
const { resolveVSCodeWorkbenchRuntime } = require("./vscode-workbench-runtime");
const { ChromiumBrowserService } = require("./chromium-browser-service");
const { createNativeBrowserProxy } = require("./native-browser-proxy");
const embeddedBrowserBridge = require("./embedded-browser-bridge");
const { RealtimeVoiceManager, stopBackendRealtimeSession, stopBackendRealtimeViaWebSocket } = require("./realtime-voice-manager");
const ptyManager = require("./pty-manager");
const windowManager = require("./window-manager");
const { releaseEditorWindow, closeWindowsAfterDraftCommit } = require("./window-lifecycle");
const { externalBackendHostContract, verifyExternalBackendHostContract } = require("./backend-host-contract");
const ipcHandlers = require("./ipc-handlers");
const updater = require("./updater");
const crashReporting = require("./crash-reporter");
const { setupWindowsSandbox } = require("./windows-sandbox-setup");
const { popupApplicationMenu, attachMainWindowContextMenu } = require("./menu-popup");
const { createOrphanExecReaper, createChildProcessCrashTracker } = require("./orphan-reaper");
const desktopPreferences = require("./preferences");
const browserHistory = require("./browser-history");
const browserBookmarks = require("./browser-bookmarks");
const { createBrowserProfileImporter, isExternalBrowserImportAllowed } = require("./browser-profile-import");
const { createBrowserPersonalData } = require("./browser-personal-data");
const { registerSandboxSchemes, createSandboxServices } = require("./sandbox-services");
const { VSCODE_WEBVIEW_SCHEME } = require("./vscode-webview-protocol");
const platformResilience = require("./platform-resilience");
const { startGeneralMaintenance } = require("./general-maintenance");
const notificationSounds = require("./notification-sounds");
const { createPetManager } = require("./pet-manager");
const { createPetActionBridge } = require("./pet-action-bridge");
const { createDictationHotkeys } = require("./dictation-hotkeys");
const { createArtifactSessionHost } = require("./artifact-session-host");
const { createCodexAppPipe } = require("./codex-app-pipe");
const { createNativeExecPolicyRuntime } = require("./native-execpolicy");
const { createDictationSetupWindow } = require("./dictation-setup-window");
const { createDictationPlaybackDucker } = require("./dictation-playback-ducking");
const { createAppshots, createWindowsAppshotBridge, createRegionScreenshotController } = require("./appshots");
const { createCuaPipWindowController } = require("./cua-pip-window");
const { createMiniQuickChat } = require("./mini-quick-chat");
const { RealtimeVoiceHotkey } = require("./realtime-voice-hotkey");
const { createPopoutWindow } = require("./popout-window");
const { createTaskPresence } = require("./task-presence");
const { createDockIcon } = require("./dock-icon");
const { RemoteDesktop } = require("./remote-desktop");
const { createThreadCatalogStore } = require("./thread-catalog-store");
const { createDesktopAccessInputs } = require("./source-desktop-access-inputs");
const { createDesktopThreadReadState } = require("./source-desktop-thread-read-state");
const { ThreadReadStateGlobalStore } = require("./source-thread-read-state-store");
const {
  createAboutWindowController,
  createTaskManagerWindowController,
  createTraceRecordingController,
} = require("./about-window");
let remoteDesktop = null;
let petManager = null;
let desktopAccessInputs = null;
let desktopThreadReadState = null;
let threadReadStateGlobalStore = null;
let petInitialization = null;
let mcpAppSandbox = null;
let sandboxServices = null;
let generalMaintenance = null;
let orphanExecReaper = null;
let lastOrphanReclamationSummary = null;
const childProcessCrashTracker = createChildProcessCrashTracker();
const { hideTabDragPreview, disposeTabDragPreview, updateTabDragPreview } =
  require("./tab-drag-preview").createTabDragPreview({ BrowserWindow, screen });
let keyboardLayoutSubscriptionId = null;
let lastKeyboardLayoutSignature = "";
let cachedRosettaTranslated = null;
function getRosettaTranslated() {
  if (cachedRosettaTranslated === null) {
    cachedRosettaTranslated = platformResilience.isRunningUnderRosetta();
  }
  return cachedRosettaTranslated;
}
// Electron requires registerSchemesAsPrivileged to be called at most once before app ready.
registerSandboxSchemes(protocol, [platformResilience.APP_PRIVILEGED_SCHEME, VSCODE_WEBVIEW_SCHEME]);
const petActionBridge = createPetActionBridge(windowManager.getWindowByInstanceId);
const dictationHotkeys = createDictationHotkeys({ app, globalShortcut, systemPreferences, shell, getMainWindows: windowManager.getMainWindows,
  getFocusedMainWindow: windowManager.getFocusedMainWindow, getFocusedWebContents: () => webContents.getFocusedWebContents(),
  openSetupWindow: () => dictationSetup.open(),
  preferences: desktopPreferences,
  onDictationActiveChanged: active => realtimeVoiceManager?.setDictationActive?.(active) });
const dictationSetup = createDictationSetupWindow({ BrowserWindow, screen, hotkeys: dictationHotkeys,
  getFrontendTarget: windowManager.getFrontendTarget,
  getLocale: () => desktopPreferences.getPreferences().localeOverride ?? app.getLocale(),
  isAppQuitting: () => appQuitRequested || quitCleanupStarted || rollbackPreparationInProgress,
  nativeTheme,
  onError: error => appendDesktopLog(`[dictation] ${error.message}`) });
const popoutWindow = createPopoutWindow({ globalShortcut, preferences: desktopPreferences,
  createNewWindow: windowManager.createNewWindow, getFocusedMainWindow: windowManager.getFocusedMainWindow,
  getWindowMenuState: window => applicationMenuStates.get(window),
  getWindowRecord: windowManager.getWindowRecord, focusMainWindow: windowManager.focusMainWindow,
  onError: error => dialog.showErrorBox("Popout Window", error.message) });
const dockIcon = createDockIcon({ app, nativeTheme, nativeImage, getPreferences: desktopPreferences.getPreferences });
const miniQuickChat = createMiniQuickChat({ BrowserWindow, screen, windowManager, globalShortcut, app,
  readFeatureGate: gate => desktopPreferences.readDesktopFeatureGate(gate),
  getRuntimeConfig: getBackendRuntimeConfig,
  getAppshotState: () => appshots.get(),
  frontmostWindow: () => appshots.frontmostWindow(),
  onRouteReleased: senderId => appshots.releaseRoute(senderId),
  onClosed: record => {
    appshots.releaseWindow(record.webContents.id);
    void releaseWindowResources(record);
    if (appQuitRequested && !windowManager.getMainWindows().length && !windowManager.getAuxiliaryWindows().length) app.quit();
  },
  onError: error => appendDesktopLog(`[mini-quick-chat] ${error.message}`),
});
const appshots = createAppshots({ app, getMainWindows: windowManager.getMainWindows,
  getFocusedMainWindow: windowManager.getFocusedMainWindow, focusMainWindow: windowManager.focusMainWindow,
  getPreferences: desktopPreferences.getPreferences, logger: appendDesktopLog,
  windowsCaptureBridge: process.platform === "win32" ? createWindowsAppshotBridge({ desktopCapturer }) : null,
  getQuickChatEnabled: miniQuickChat.isEnabled,
  handleQuickChatAppshotShortcut: (...args) => miniQuickChat.handleQuickChatAppshotShortcut(...args),
  onError: error => { appendDesktopLog(`[appshots] ${error.message}`); dialog.showErrorBox("Appshots", error.message); },
  readRequirements: async (window, workspaceRoot, signal) => {
    const runtime = getWindowRuntimeConfig(window);
    const url = new URL("/api/settings/agent-config", runtime.apiBaseUrl);
    url.searchParams.set("workspace_root", workspaceRoot);
    const response = await fetch(url, { headers: { "X-MiniCode-Token": runtime.runtimeToken }, cache: "no-store", signal });
    if (!response.ok) throw new Error((await response.json()).detail);
    return (await response.json()).requirements;
  },
});
appshots.onStateChanged(state => miniQuickChat.publishAppshotState(state));
app.on("browser-window-focus", (_event, window) => {
  dictationHotkeys.noteFocusedWindow(window);
  void dictationHotkeys.recheck().catch(error => appendDesktopLog(`[dictation] ${error.message}`));
  if (windowManager.getMainWindows().includes(window)) {
    popoutWindow.noteFocusedWindow(window);
    appshots.noteFocusedWindow(window);
  }
});
app.on("browser-window-blur", (_event, window) => {
  if (windowManager.getMainWindows().includes(window)) appshots.noteBlurredWindow(window);
});

// ---------------------------------------------------------------------------
// Optional native PTY (lazy-loaded on first terminal spawn to avoid cold-start C++ addon load)
// ---------------------------------------------------------------------------

function loadNativePty() {
  if (process.platform === "win32") {
    const { createWindowsPty } = require("./windows-pty");
    return createWindowsPty(app.isPackaged
      ? path.join(process.resourcesPath, "windows-sandbox", "codex.exe")
      : path.join(__dirname, "windows-sandbox-runtime", "codex.exe"));
  }
  try {
    return require("node-pty");
  } catch {
    // A missing native Unix PTY is reported when its actual owner starts it.
    return null;
  }
}

// ---------------------------------------------------------------------------
// File path constants
// ---------------------------------------------------------------------------

const PRELOAD_FILE = path.join(__dirname, "preload.js");
const STARTUP_ERROR_FILE = path.join(__dirname, "startup-error.html");
const STARTUP_ERROR_PRELOAD_FILE = path.join(__dirname, "startup-error-preload.js");

// ---------------------------------------------------------------------------
// Backend / runtime configuration
// ---------------------------------------------------------------------------

const BACKEND_HOST = utils.BACKEND_HOST;
const BACKEND_PORT = Number(process.env.MINICODE_BACKEND_PORT || "8000");
let resolvedBackendPort = BACKEND_PORT;
let resolvedApiBaseUrl =
  process.env.MINICODE_API_BASE_URL || `http://${BACKEND_HOST}:${BACKEND_PORT}`;
let resolvedWsBaseUrl =
  process.env.MINICODE_WS_BASE_URL || `ws://${BACKEND_HOST}:${BACKEND_PORT}`;
let backendRuntimeRevision = 0;
const FRONTEND_DEV_URL = (process.env.MINICODE_FRONTEND_URL || "").trim();
let resolvedFrontendUrl = FRONTEND_DEV_URL;
const MANAGE_BACKEND = process.env.MINICODE_SKIP_BACKEND !== "1";
const RUNTIME_TOKEN =
  process.env.MINICODE_RUNTIME_TOKEN ||
  crypto.randomBytes(32).toString("hex");
// Embedded tool admission is a backend capability. The general API token is
// visible to the main renderer, so it cannot attest backend-owned navigation.
const EMBEDDED_BROWSER_TOKEN = MANAGE_BACKEND ? crypto.randomBytes(32).toString("hex") : String(process.env.MINICODE_EMBEDDED_BROWSER_TOKEN || "");

function resolvePythonCommand() {
  if (process.env.MINICODE_PYTHON) return process.env.MINICODE_PYTHON;
  if (app.isPackaged && process.platform === "win32") {
    const bundled = path.join(process.resourcesPath, "python-runtime", "python.exe");
    if (fs.existsSync(bundled)) return bundled;
  }
  return process.platform === "win32" ? "py" : "python3";
}

const PYTHON_COMMAND = resolvePythonCommand();
const GITHUB_CLI_COMMAND = process.env.MINICODE_GH_COMMAND || (process.platform === "win32" ? path.join(
  app.isPackaged ? process.resourcesPath : path.join(getAppRoot(), "desktop"),
  "github-runtime", "bin", "gh.exe",
) : "");
if (GITHUB_CLI_COMMAND) process.env.MINICODE_GH_COMMAND = GITHUB_CLI_COMMAND;
if (path.isAbsolute(GITHUB_CLI_COMMAND)) {
  const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === "path") || "PATH";
  process.env[pathKey] = [path.dirname(GITHUB_CLI_COMMAND), process.env[pathKey]].filter(Boolean).join(path.delimiter);
}

const RENDERER_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http://localhost:* http://127.0.0.1:*",
  "font-src 'self' data:",
  "connect-src 'self' blob: http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:* https://localhost:* https://127.0.0.1:* wss://localhost:* wss://127.0.0.1:*",
  "frame-src 'self' data: blob: http://localhost:* http://127.0.0.1:* http://*.localhost:*",
  "worker-src 'self' blob:",
  "media-src 'self' data: blob: http://localhost:* http://127.0.0.1:*",
  "form-action 'self'",
].join("; ");

// Dev variant: the Vite react-refresh preamble is an inline module script, so
// script-src must allow inline (and localhost) content when serving from the
// dev server. Production (file:) keeps the strict policy above.
const RENDERER_CSP_DEV = RENDERER_CSP.replace(
  "script-src 'self'",
  "script-src 'self' 'unsafe-inline' http://localhost:* http://127.0.0.1:*",
);

function installRendererCspHeaders(targetSession = session.defaultSession) {
  targetSession.webRequest.onHeadersReceived((details, callback) => {
    const isDevDocument =
      Boolean(FRONTEND_DEV_URL) && details.url.startsWith(FRONTEND_DEV_URL);
    const isRendererDocument =
      details.resourceType === "mainFrame" &&
      (details.url.startsWith("file:") || details.url.startsWith(`${platformResilience.APP_PROTOCOL_ORIGIN}/`) || isDevDocument);
    if (!isRendererDocument) {
      callback({ responseHeaders: details.responseHeaders });
      return;
    }
    const responseHeaders = { ...(details.responseHeaders || {}) };
    for (const name of Object.keys(responseHeaders)) {
      if (name.toLowerCase() === "content-security-policy") delete responseHeaders[name];
    }
    responseHeaders["Content-Security-Policy"] = [isDevDocument ? RENDERER_CSP_DEV : RENDERER_CSP];
    callback({ responseHeaders });
  });
}

// ---------------------------------------------------------------------------
// Module-level state
// ---------------------------------------------------------------------------

const pendingDeepLinksByWindow = new Map();
const unassignedPendingDeepLinks = [];
let startupFailureWindow = null;
let startupRetryInFlight = false;
let lastPickedWorkspaceRoot = "";
const recentDiagnosticIncidents = [];
let startupFailureState = {
  title: "MiniCode Desktop couldn't finish startup",
  message: "The desktop shell could not reach the backend sidecar yet.",
  detail: "",
  logsPath: "",
};

// ---------------------------------------------------------------------------
// App initialization
// ---------------------------------------------------------------------------

if (
  process.env.MINICODE_DISABLE_HARDWARE_ACCELERATION === "1"
  || process.env.MINICODE_ENABLE_HARDWARE_ACCELERATION === "0"
) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("disable-gpu");
  app.commandLine.appendSwitch("disable-gpu-compositing");
  app.commandLine.appendSwitch("disable-gpu-rasterization");
}
if (process.env.MINICODE_DISABLE_CHROMIUM_SANDBOX === "1") {
  app.commandLine.appendSwitch("no-sandbox");
}
if (process.env.MINICODE_ENABLE_EMBEDDED_BROWSER_CDP === "1") {
  app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1");
  app.commandLine.appendSwitch(
    "remote-debugging-port",
    process.env.MINICODE_BROWSER_DEBUG_PORT || "9222",
  );
}
desktopPreferences.init(path.join(app.getPath("userData"), "desktop-preferences.json"), {
  defaultTaskDirectory: process.env.MINICODE_DEFAULT_TASK_DIRECTORY || path.join(app.getPath("documents"), "MiniCode"),
});
browserHistory.init(path.join(app.getPath("userData"), "browser-history.json"), { logger: appendDesktopLog });
browserBookmarks.init(path.join(app.getPath("userData"), "browser-bookmarks.json"), { logger: appendDesktopLog });
const threadCatalogStore = createThreadCatalogStore({
  userData: app.getPath("userData"),
  appVersion: typeof app.getVersion === "function" ? app.getVersion() : "",
  logger: message => appendDesktopLog(message),
});
void threadCatalogStore.ready().catch(error => {
  appendDesktopLog(`[thread-catalog] initial warmup failed: ${error?.message || String(error)}`);
});
const browserPersonalData = createBrowserPersonalData({ filePath: path.join(app.getPath("userData"), "browser-personal-data.enc"), safeStorage });
crashReporting.init({ crashReporter, app, logger: appendDesktopLog });

// ---------------------------------------------------------------------------
// Core functions retained in main.js
// ---------------------------------------------------------------------------

function getAppRoot() {
  return app.isPackaged ? process.resourcesPath : path.resolve(__dirname, "..");
}

let preparedVSCodeWorkbenchRuntime = null;
function getVSCodeWorkbenchRuntime() {
  if (!preparedVSCodeWorkbenchRuntime) {
    preparedVSCodeWorkbenchRuntime = resolveVSCodeWorkbenchRuntime({ appRoot: getAppRoot(), packaged: app.isPackaged });
  }
  return preparedVSCodeWorkbenchRuntime;
}
const vscodeWorkbenchHost = createVSCodeWorkbenchHost({ WebContentsView,
  setTitlebarHeight: (win, height) => windowManager.setSourceTitlebarHeight(win, height),
  getSessionRequestHandler: createdSession => managedSessionRequestHandlers.get(createdSession),
  getRuntime: getVSCodeWorkbenchRuntime, getStateRoot: () => app.getPath("userData"), log: appendDesktopLog });

const chromiumBrowserService = new ChromiumBrowserService({
  registryPath: path.join(getAppRoot(), "backend", "plugins", "bundled", "chrome", "scripts", "extension-ids.json"),
});

function resolveDesktopIconPath() {
  const iconCandidates = [
    path.join(__dirname, "build", "icon.ico"),
    path.join(process.resourcesPath || "", "build", "icon.ico"),
  ];
  for (const iconPath of iconCandidates) {
    if (iconPath && fs.existsSync(iconPath)) {
      return iconPath;
    }
  }
  return undefined;
}

const DESKTOP_ICON_PATH = resolveDesktopIconPath();
const taskPresence = createTaskPresence({ app, Tray, Menu, nativeImage, nativeTheme, powerSaveBlocker,
  getPreferences: desktopPreferences.getPreferences,
  iconPath: path.join(__dirname, "build", "trayTemplate.png"),
  lightIconPath: path.join(__dirname, "build", "dock-icon-light.png"),
  darkIconPath: path.join(__dirname, "build", "dock-icon-dark.png"),
  linuxIconPath: path.join(__dirname, "build", "icon.png"),
  onOpenApp: windowManager.createMainWindow,
  onNewChat: async () => {
    const window = windowManager.getMainWindow();
    if (!window) return windowManager.createNewWindow();
    windowManager.focusMainWindow(window);
    window.webContents.send("minicode:menu:new-chat");
  },
  onSendFeedback: async () => {
    const window = windowManager.getMainWindow() || await windowManager.createMainWindow();
    if (window) {
      windowManager.focusMainWindow(window);
      dispatchDeepLink({ kind: "settings", section: "feedback" }, window);
    }
  },
  onOpenThread: async thread => {
    const existing = windowManager.getMainWindows().find(window =>
      (windowManager.getWindowRecord(window).remoteHostId ?? null) === thread.remoteHostId);
    if (existing) {
      dispatchDeepLink({ kind: "conversation", conversationId: thread.conversationId }, existing);
    } else {
      const host = thread.remoteHostId ? await getRemoteDesktop().connect(thread.remoteHostId) : null;
      await windowManager.createNewWindow({ conversationId: thread.conversationId,
        remoteHostId: thread.remoteHostId, runtime: host?.runtime() ?? null });
    }
  },
  onError: error => {
    appendDesktopLog(`[tray] ${error.message}`);
    dialog.showErrorBox(app.getName(), error.message);
  },
});

// Logging wrapper that also tracks the log path in startupFailureState
function appendDesktopLog(message) {
  utils.appendDesktopLog(message);
  try {
    startupFailureState = {
      ...startupFailureState,
      logsPath: utils.getDesktopLogPath(),
    };
  } catch {
    // noop
  }
}

function recordDiagnosticIncident(kind, details = {}) {
  const incident = crashReporting.redactSensitiveFields({
    kind: String(kind || "unknown"),
    at: new Date().toISOString(),
    details: details && typeof details === "object" ? details : { message: String(details) },
  });
  recentDiagnosticIncidents.push(incident);
  if (recentDiagnosticIncidents.length > 50) recentDiagnosticIncidents.shift();
  appendDesktopLog(`[desktop:incident] ${JSON.stringify(incident)}`);
  return incident;
}

function isBenignPipeError(error) {
  if (!error) return false;
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof error === "object" && error ? error.code : "";
  return code === "EPIPE" || /broken pipe/i.test(message);
}

function writeStdout(message) {
  appendDesktopLog(message.trimEnd());
  try {
    if (!process.stdout.destroyed && process.stdout.writable) {
      process.stdout.write(message);
    }
  } catch (error) {
    if (error?.code !== "EPIPE") {
      appendDesktopLog(`[desktop:stdout-error] ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function writeStderr(message) {
  appendDesktopLog(message.trimEnd());
  try {
    if (!process.stderr.destroyed && process.stderr.writable) {
      process.stderr.write(message);
    }
  } catch (error) {
    if (error?.code !== "EPIPE") {
      appendDesktopLog(`[desktop:stderr-error] ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Process-level error handlers
// ---------------------------------------------------------------------------

const handleFatalProcessError = platformResilience.createFatalProcessErrorHandler({
  isBenignPipeError,
  recordDiagnosticIncident,
  appendDesktopLog,
  flushDesktopLogSync: utils.flushDesktopLogSync,
  onFatalRecovery: async (error) => {
    if (app.isReady?.() && !appQuitRequested && !quitCleanupStarted) {
      await createStartupFailureWindow(
        serializeError(error, "MiniCode Desktop encountered an unexpected main-process error."),
      );
      for (const win of windowManager.getMainWindows()) {
        if (win && !win.isDestroyed?.()) {
          try { win.destroy(); } catch {}
        }
      }
    }
  },
});

process.on("uncaughtException", (error) => {
  handleFatalProcessError("uncaughtException", error);
});

process.on("unhandledRejection", (reason) => {
  handleFatalProcessError("unhandledRejection", reason);
});

// ---------------------------------------------------------------------------
// Error serialization & diagnostics
// ---------------------------------------------------------------------------

function serializeError(error, contextLabel) {
  const baseMessage = error instanceof Error ? error.message : String(error);
  const detail = error instanceof Error && error.stack ? error.stack : baseMessage;
  return {
    title: "MiniCode Desktop couldn't finish startup",
    message: crashReporting.redactStringSecrets(contextLabel || baseMessage),
    detail: crashReporting.redactStringSecrets(detail),
    logsPath: utils.getDesktopLogPath(),
  };
}

function buildDiagnosticsPayload() {
  const logPath = utils.getDesktopLogPath();
  let crashDumpsPath = "";
  try {
    crashDumpsPath = typeof app.getPath === "function" ? app.getPath("crashDumps") : "";
  } catch { /* ignore */ }
  return {
    generatedAt: new Date().toISOString(),
    app: {
      name: app.getName(),
      version: app.getVersion(),
      isPackaged: app.isPackaged,
      userData: app.getPath("userData"),
      appRoot: getAppRoot(),
    },
    release: {
      channel: crashReporting.getReleaseChannel(),
      // Permission decisions and enforced filesystem/network capabilities
      // come from the live harness/execution plane, not desktop constants.
      capabilitySource: "runtime.capabilities.inspect",
    },
    runtime: {
      platform: process.platform,
      arch: process.arch,
      rosettaTranslated: getRosettaTranslated(),
      node: process.versions.node,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
    },
    crashReporting: {
      crashDumpsPath,
      lastCrashReport: crashReporting.readLastCrashReport(crashReporter),
    },
    backend: {
      apiBaseUrl: resolvedApiBaseUrl,
      wsBaseUrl: resolvedWsBaseUrl,
      port: resolvedBackendPort,
      managedByApp: backendSidecar.isBackendManagedByApp(),
      hasProcess: Boolean(backendSidecar.getBackendProcess()),
      restartAttempt: backendSidecar.getBackendRestartAttempt(),
      manageBackend: MANAGE_BACKEND,
      pythonCommand: PYTHON_COMMAND,
      sandboxRuntime: process.env.MINICODE_SANDBOX_RUNTIME || "auto",
      sandboxImage: process.env.MINICODE_SANDBOX_IMAGE || "minicode-agent-sandbox:latest",
    },
    windows: {
      hasMainWindow: Boolean(windowManager.getMainWindow() && !windowManager.getMainWindow().isDestroyed()),
      registered: windowManager.getMainWindows().map((window) => {
        const record = windowManager.getWindowRecord(window);
        return { windowOwnerId: record.windowOwnerId, windowInstanceId: record.windowInstanceId };
      }),
      hasStartupFailureWindow: Boolean(startupFailureWindow && !startupFailureWindow.isDestroyed()),
      savedState: windowManager.readWindowState(),
    },
    startupFailure: startupFailureState,
    logs: {
      desktopLogPath: logPath,
      desktopLogExists: fs.existsSync(logPath),
    },
    processMetrics: typeof app.getAppMetrics === "function" ? app.getAppMetrics() : [],
    childProcessCrashes: childProcessCrashTracker.getSnapshot(),
    orphanReclamation: lastOrphanReclamationSummary,
    nativeExecPolicy: typeof nativeExecPolicyRuntime !== "undefined" && typeof nativeExecPolicyRuntime?.getStatus === "function"
      ? nativeExecPolicyRuntime.getStatus()
      : null,
    recentIncidents: recentDiagnosticIncidents.slice(),
  };
}

const exportedDiagnosticArchives = new Set();
const DIAGNOSTIC_IPC_MAX_EXTRA_ATTACHMENTS = 32;
const DIAGNOSTIC_IPC_MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;

function getDiagnosticArchivesDir() {
  return path.join(app.getPath("userData"), "diagnostics");
}

function resolveManagedBackendLogPath(desktopLogPath) {
  if (typeof desktopLogPath !== "string" || !desktopLogPath.trim()) return "";
  try {
    const logDir = path.dirname(path.resolve(desktopLogPath));
    const candidate = path.join(logDir, "backend.log");
    if (!fs.existsSync(candidate)) return "";
    const lstat = fs.lstatSync(candidate);
    if (!lstat.isFile() || lstat.isSymbolicLink()) return "";
    const realDir = fs.realpathSync(logDir);
    const realCandidate = fs.realpathSync(candidate);
    const rel = path.relative(realDir, realCandidate);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "";
    return realCandidate;
  } catch {
    return "";
  }
}

function exportDesktopDiagnostics(options = {}, ownerWin = null) {
  utils.flushDesktopLogSync();
  const opts = options && typeof options === "object" ? options : {};
  // W10DW7-08: Never trust renderer-supplied filesystem paths for reading or writing diagnostic archives.
  if (Object.prototype.hasOwnProperty.call(opts, "savePath") && opts.savePath != null && String(opts.savePath).trim() !== "") {
    throw new Error("Diagnostic archive savePath cannot be specified by renderer.");
  }
  if (Object.prototype.hasOwnProperty.call(opts, "backendLogPath") && opts.backendLogPath != null && String(opts.backendLogPath).trim() !== "") {
    throw new Error("Diagnostic archive backendLogPath cannot be specified by renderer.");
  }
  const extraAttachments = Array.isArray(opts.extraAttachments) ? opts.extraAttachments : [];
  if (extraAttachments.length > DIAGNOSTIC_IPC_MAX_EXTRA_ATTACHMENTS) {
    throw new Error(`Diagnostic export supports at most ${DIAGNOSTIC_IPC_MAX_EXTRA_ATTACHMENTS} extra attachments.`);
  }
  for (const item of extraAttachments) {
    if (!item || typeof item !== "object") continue;
    const raw = item.data;
    const byteLen = Buffer.isBuffer(raw)
      ? raw.length
      : (ArrayBuffer.isView(raw) ? raw.byteLength : Buffer.byteLength(String(raw ?? ""), "utf8"));
    if (byteLen > DIAGNOSTIC_IPC_MAX_ATTACHMENT_BYTES) {
      throw new Error(`Diagnostic attachment exceeds maximum size (${DIAGNOSTIC_IPC_MAX_ATTACHMENT_BYTES} bytes).`);
    }
  }
  const diagnosticsDir = getDiagnosticArchivesDir();
  const logPath = utils.getDesktopLogPath();
  const managedBackendLogPath = resolveManagedBackendLogPath(logPath);
  let crashDumpsDir = "";
  try {
    crashDumpsDir = typeof app.getPath === "function" ? app.getPath("crashDumps") : "";
  } catch { /* ignore */ }
  const broadcastProgress = (progressEvent) => {
    const targets = ownerWin && !ownerWin.isDestroyed?.()
      ? [ownerWin]
      : windowManager.getMainWindows();
    for (const win of targets) {
      if (win && !win.isDestroyed?.() && typeof win.webContents?.send === "function") {
        win.webContents.send("minicode:diagnostics:progress", progressEvent);
      }
    }
  };
  const archive = crashReporting.createDiagnosticArchive({
    outputDir: diagnosticsDir,
    savePath: null,
    reportId: typeof opts.reportId === "string" && opts.reportId.trim() ? opts.reportId.trim() : null,
    diagnosticsPayload: buildDiagnosticsPayload(),
    ringLogText: utils.getDesktopLogRingText(),
    desktopLogPath: logPath,
    backendLogPath: managedBackendLogPath,
    crashDumpsDir,
    lastCrashReport: crashReporting.readLastCrashReport(crashReporter),
    backendDiagnostics: opts.backendDiagnostics ?? null,
    connectivityEnv: process.env,
    runtimeInfo: {
      apiBaseUrl: resolvedApiBaseUrl,
      wsBaseUrl: resolvedWsBaseUrl,
    },
    extraAttachments,
    onProgress: broadcastProgress,
    logger: appendDesktopLog,
  });
  try {
    exportedDiagnosticArchives.add(fs.realpathSync(archive.path));
  } catch {
    exportedDiagnosticArchives.add(path.resolve(archive.path));
  }
  return archive;
}

function revealDiagnosticArchive(archivePath) {
  if (typeof archivePath !== "string" || !archivePath.trim()) {
    throw new Error("Diagnostic archive path is required.");
  }
  const trimmed = archivePath.trim();
  const diagnosticsDir = getDiagnosticArchivesDir();
  if (!fs.existsSync(diagnosticsDir)) {
    throw new Error("Diagnostic archive directory does not exist.");
  }
  if (!fs.existsSync(trimmed)) {
    throw new Error("Diagnostic archive file no longer exists.");
  }
  const diagnosticsDirReal = fs.realpathSync(diagnosticsDir);
  const resolvedReal = fs.realpathSync(trimmed);
  const stat = fs.statSync(resolvedReal);
  if (!stat.isFile()) {
    throw new Error("Diagnostic archive path must reference a regular file.");
  }
  if (path.extname(resolvedReal).toLowerCase() !== ".zip") {
    throw new Error("Diagnostic archive path must reference a .zip file.");
  }
  const relative = path.relative(diagnosticsDirReal, resolvedReal);
  const strictlyInside = Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
  if (!strictlyInside) {
    throw new Error("Diagnostic archive path is outside the allowed diagnostics directory.");
  }
  shell.showItemInFolder(resolvedReal);
  return { revealed: true, path: resolvedReal };
}

// ---------------------------------------------------------------------------
// Backend runtime resolution
// ---------------------------------------------------------------------------

async function resolveBackendRuntime() {
  let nextBackendPort = resolvedBackendPort;
  if (MANAGE_BACKEND && !backendSidecar.getBackendProcess()) {
    nextBackendPort = await utils.findAvailablePort(BACKEND_PORT);
    if (nextBackendPort !== BACKEND_PORT) {
      appendDesktopLog(`[backend] port ${BACKEND_PORT} is busy; using ${nextBackendPort}`);
    }
  }

  let nextApiBaseUrl;
  let nextWsBaseUrl;
  if (MANAGE_BACKEND) {
    nextApiBaseUrl = `http://${BACKEND_HOST}:${nextBackendPort}`;
    nextWsBaseUrl = `ws://${BACKEND_HOST}:${nextBackendPort}`;
  } else {
    nextApiBaseUrl =
      process.env.MINICODE_API_BASE_URL || `http://${BACKEND_HOST}:${nextBackendPort}`;
    nextWsBaseUrl =
      process.env.MINICODE_WS_BASE_URL || `ws://${BACKEND_HOST}:${nextBackendPort}`;
  }

  const previousRuntime = getBackendRuntimeConfig();
  const runtimeChanged =
    nextBackendPort !== resolvedBackendPort
    || nextApiBaseUrl !== resolvedApiBaseUrl
    || nextWsBaseUrl !== resolvedWsBaseUrl;
  resolvedBackendPort = nextBackendPort;
  resolvedApiBaseUrl = nextApiBaseUrl;
  resolvedWsBaseUrl = nextWsBaseUrl;
  if (runtimeChanged) backendRuntimeRevision += 1;
  process.env.MINICODE_BACKEND_PORT = String(resolvedBackendPort);
  process.env.MINICODE_API_BASE_URL = resolvedApiBaseUrl;
  process.env.MINICODE_WS_BASE_URL = resolvedWsBaseUrl;
  resolvedFrontendUrl = FRONTEND_DEV_URL || process.env.MINICODE_FRONTEND_URL || "";
  if (resolvedFrontendUrl) {
    process.env.MINICODE_FRONTEND_URL = resolvedFrontendUrl;
  }
  process.env.MINICODE_RUNTIME_TOKEN = RUNTIME_TOKEN;
  const nextRuntime = getBackendRuntimeConfig();
  if (runtimeChanged && windowManager.getMainWindows().length > 0) {
    publishBackendRuntimeChange(previousRuntime, nextRuntime);
  }
  return nextRuntime;
}

function getBackendRuntimeConfig() {
  return {
    revision: backendRuntimeRevision,
    backendPort: resolvedBackendPort,
    apiBaseUrl: resolvedApiBaseUrl,
    wsBaseUrl: resolvedWsBaseUrl,
    runtimeToken: RUNTIME_TOKEN,
  };
}

function getWindowRuntimeConfig(window) {
  const record = windowManager.getWindowRecord(window) || windowManager.getAuxiliaryWindowRecord(window);
  return { ...(record.remoteHostId ? record.runtime : getBackendRuntimeConfig()), windowOwnerId: record.windowOwnerId, windowInstanceId: record.windowInstanceId, windowBindingToken: record.windowBindingToken,
    vscodeWorkbench: { available: !record.remoteHostId && !!getVSCodeWorkbenchRuntime() } };
}

const windowCleanupTasks = new Map();
let desktopCleanupFailed = false;

function getRemoteDesktop() {
  if (!remoteDesktop) {
    remoteDesktop = new RemoteDesktop({ userData: app.getPath("userData"),
      bridgeEndpoint: process.env.MINICODE_EMBEDDED_BROWSER_ENDPOINT, windowManager,
      browserBridge: embeddedBrowserBridge, log: appendDesktopLog });
    remoteDesktop.onHostDisconnected(hostId => {
      realtimeVoiceManager.handleHostDisconnected(hostId);
    });
  }
  return remoteDesktop;
}

const realtimeVoiceManager = new RealtimeVoiceManager({
  windowManager,
  getRemoteDesktop,
  getPreferences: () => (typeof desktopPreferences !== "undefined" ? desktopPreferences.getPreferences() : {}),
  logger: appendDesktopLog,
  stopBackendVoiceSession: async ({ threadId, claimId, reason, record }) => {
    const runtime = record?.remoteHostId
      ? record.runtime
      : (typeof getBackendRuntimeConfig === "function" ? getBackendRuntimeConfig() : null);
    if (!runtime || !threadId) return;
    // W10DW3-02: Call authenticated POST /api/realtime/stop (strict response.ok
    // verification + `{ conversationId, threadId, sessionId, reason }`) with automatic
    // fallback to the real `/ws` `thread/realtime/stop` command on 404/405.
    if (typeof stopBackendRealtimeSession === "function") {
      await stopBackendRealtimeSession({
        apiBaseUrl: runtime.apiBaseUrl,
        wsBaseUrl: runtime.wsBaseUrl,
        runtimeToken: runtime.runtimeToken,
        threadId,
        sessionId: claimId || "",
        reason: reason || "cleanup",
        logger: appendDesktopLog,
      });
    } else if (typeof stopBackendRealtimeViaWebSocket === "function") {
      await stopBackendRealtimeViaWebSocket({
        wsBaseUrl: runtime.wsBaseUrl,
        apiBaseUrl: runtime.apiBaseUrl,
        runtimeToken: runtime.runtimeToken,
        threadId,
        logger: appendDesktopLog,
      });
    }
  },
});

const realtimeVoiceHotkey = new RealtimeVoiceHotkey({
  globalShortcut,
  getMainWindows: windowManager.getMainWindows,
  getFocusedMainWindow: windowManager.getFocusedMainWindow,
  logger: appendDesktopLog,
});

const dictationPlaybackDucker = createDictationPlaybackDucker({ logger: appendDesktopLog });

async function releaseLocalEditorWindow(record, runtime) {
  // A preloaded renderer may close before its managed sidecar finishes booting.
  // Only this window can have no editor owner. Never swallow a release failure.
  if (record.startupBackend) {
    try { await record.startupBackend; }
    catch {
      if (!backendSidecar.getBackendProcess()) return;
    }
    record.startupBackend = null;
  }
  await releaseEditorWindow(runtime);
}

function releaseWindowResources(record, retry = false) {
  if (record.cleanupTask && !retry) return record.cleanupTask;
  const runtime = { ...record.runtime, windowOwnerId: record.windowOwnerId, windowInstanceId: record.windowInstanceId,
    desktopLifecycleToken: EMBEDDED_BROWSER_TOKEN };
  embeddedBrowserBridge.releaseWindow(record.windowInstanceId);
  realtimeVoiceManager.releaseWindow(record.windowInstanceId);
  embeddedBrowserManager.releaseWindow(record.windowInstanceId);
  const cleanupTask = record.remoteHostId ? remoteDesktop.releaseWindow(record, retry) : Promise.all([
    ptyManager.releaseWindow(record.windowInstanceId),
    releaseLocalEditorWindow(record, runtime),
  ]);
  record.cleanupTask = cleanupTask;
  record.cleanupError = null;
  windowCleanupTasks.set(record, cleanupTask);
  void cleanupTask.then(() => {
    if (windowCleanupTasks.get(record) === cleanupTask) windowCleanupTasks.delete(record);
  }, (error) => {
    // Retain the rejected operation until the next explicit shutdown attempt
    // retries this same owner. The error must remain observable by drain.
    if (record.cleanupTask === cleanupTask) record.cleanupError = error;
    appendDesktopLog(`[desktop] window ${record.windowInstanceId} cleanup failed: ${error.message}`);
  });
  return record.cleanupTask;
}

async function launchManagedBackend(preResolvedRuntime = null) {
  let reusedRuntime = preResolvedRuntime;
  return backendSidecar.launchBackendSidecar({
    resolveRuntime: async () => {
      if (reusedRuntime) {
        const locked = reusedRuntime;
        reusedRuntime = null;
        return locked;
      }
      return resolveBackendRuntime();
    },
    getRuntime: getBackendRuntimeConfig,
    timeoutMs: BACKEND_STARTUP_TIMEOUT_MS,
  });
}

function publishBackendRuntimeChange(previousRuntime, nextRuntime) {
  const windows = [...windowManager.getMainWindows(), ...windowManager.getAuxiliaryWindows()];
  for (const win of windows) {
    const record = windowManager.getWindowRecord(win) || windowManager.getAuxiliaryWindowRecord(win);
    if (!record.remoteHostId) record.runtime = { ...nextRuntime };
  }
  if (
    previousRuntime.apiBaseUrl === nextRuntime.apiBaseUrl
    && previousRuntime.wsBaseUrl === nextRuntime.wsBaseUrl
  ) {
    return;
  }
  for (const win of windows) {
    if ((windowManager.getWindowRecord(win) || windowManager.getAuxiliaryWindowRecord(win)).remoteHostId) continue;
    win.webContents.send("minicode:runtime:changed", getWindowRuntimeConfig(win));
  }
}

async function restartManagedBackend(reason) {
  if (!MANAGE_BACKEND) return;
  const previousRuntime = getBackendRuntimeConfig();
  appendDesktopLog(`[backend] restarting sidecar after ${reason}`);
  const nextRuntime = await launchManagedBackend();
  publishBackendRuntimeChange(previousRuntime, nextRuntime);
  if (startupFailureWindow && !windowManager.getMainWindow()) {
    await windowManager.createMainWindow();
    closeStartupFailureWindow();
  }
}

function getRendererAdditionalArguments() {
  return [
    `--minicode-api-base-url=${resolvedApiBaseUrl}`,
    `--minicode-ws-base-url=${resolvedWsBaseUrl}`,
  ];
}

// ---------------------------------------------------------------------------
// Deep link & menu helpers
// ---------------------------------------------------------------------------

const {
  normalizeDeepLinkTarget: parseDeepLinkTarget,
  isLocalDeepLinkUrl,
} = require("./deep-link");

function normalizeDeepLinkTarget(target) {
  return parseDeepLinkTarget(target);
}

function extractLaunchFileTarget(argv = []) {
  if (!Array.isArray(argv)) return null;
  const selfEntries = new Set([path.resolve(process.execPath), path.resolve(__filename)]);
  if (require.main?.filename) selfEntries.add(path.resolve(require.main.filename));
  let skippedDefaultAppEntry = !process.defaultApp;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== "string") continue;
    const trimmed = arg.trim();
    if (!trimmed || trimmed.startsWith("-") || isLocalDeepLinkUrl(trimmed)) continue;
    if (!skippedDefaultAppEntry) {
      skippedDefaultAppEntry = true;
      continue;
    }
    if (i === 1 && /\.c?js$/i.test(trimmed)) continue;
    if (!path.isAbsolute(trimmed)) continue;
    const resolved = path.resolve(trimmed);
    if (selfEntries.has(resolved)) continue;
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        return { kind: "file", path: resolved };
      }
    } catch {
      // Ignore unreadable launch file candidate
    }
  }
  return null;
}

function dispatchDeepLink(target, win = windowManager.getFocusedMainWindow(), { rawUrl = null, handoff = null } = {}) {
  const normalizedTarget = normalizeDeepLinkTarget(target);
  if (!normalizedTarget) return false;

  const preservedRawUrl = typeof rawUrl === "string" && rawUrl.trim()
    ? rawUrl.trim()
    : (typeof target === "string" && target.trim() ? target.trim() : null);
  const entry = {
    id: crypto.randomUUID(),
    target: normalizedTarget,
    rawUrl: preservedRawUrl,
    windowInstanceId: win ? windowManager.getWindowRecord(win)?.windowInstanceId ?? null : null,
  };
  // Only the native transfer that opened this window may supply an owner
  // and a single-use token. Ordinary links pass through the normal parser.
  if (handoff && normalizedTarget.kind === "browser" && handoff.windowInstanceId === entry.windowInstanceId
    && handoff.viewId === normalizedTarget.viewId && handoff.url === normalizedTarget.url) {
    normalizedTarget.conversationId = handoff.conversationId;
    normalizedTarget.transferToken = handoff.transferToken;
  }
  let isQueueHead = true;
  if (entry.windowInstanceId) {
    const queue = pendingDeepLinksByWindow.get(entry.windowInstanceId) || [];
    queue.push(entry);
    pendingDeepLinksByWindow.set(entry.windowInstanceId, queue);
    isQueueHead = queue.length === 1;
  } else {
    unassignedPendingDeepLinks.push(entry);
  }
  if (win && !win.isDestroyed()) {
    windowManager.focusMainWindow(win);
    if (isQueueHead && typeof win.webContents?.send === "function") {
      win.webContents.send("minicode:deep-link", { id: entry.id, target: entry.target });
    }
  }
  return true;
}

function getPendingDeepLink(win) {
  const record = windowManager.getWindowRecord(win);
  if (!record) return null;
  const { windowInstanceId } = record;
  let queue = pendingDeepLinksByWindow.get(windowInstanceId);
  if ((!queue || queue.length === 0) && unassignedPendingDeepLinks.length > 0) {
    const adopted = unassignedPendingDeepLinks.shift();
    adopted.windowInstanceId = windowInstanceId;
    queue = queue || [];
    queue.push(adopted);
    pendingDeepLinksByWindow.set(windowInstanceId, queue);
  }
  if (!queue || queue.length === 0) return null;
  return { id: queue[0].id, target: queue[0].target };
}

function getPendingDeepLinks(win) {
  const record = windowManager.getWindowRecord(win);
  if (!record) return [];
  const { windowInstanceId } = record;
  const queue = pendingDeepLinksByWindow.get(windowInstanceId) || [];
  if (unassignedPendingDeepLinks.length > 0) {
    while (unassignedPendingDeepLinks.length > 0) {
      const adopted = unassignedPendingDeepLinks.shift();
      adopted.windowInstanceId = windowInstanceId;
      queue.push(adopted);
    }
    pendingDeepLinksByWindow.set(windowInstanceId, queue);
  }
  return queue.map((item) => ({ id: item.id, target: item.target }));
}

function acknowledgeDeepLink(id, win) {
  const record = windowManager.getWindowRecord(win);
  if (!record) return false;
  const { windowInstanceId } = record;
  const queue = pendingDeepLinksByWindow.get(windowInstanceId);
  if (!queue || queue.length === 0) return false;
  const idx = queue.findIndex((item) => item.id === String(id || ""));
  if (idx < 0) return false;
  queue.splice(idx, 1);
  if (queue.length === 0) pendingDeepLinksByWindow.delete(windowInstanceId);
  const next = getPendingDeepLink(win);
  if (next && win && !win.isDestroyed() && typeof win.webContents?.send === "function") {
    win.webContents.send("minicode:deep-link", next);
  }
  return true;
}

function sendWorkbenchMenuEvent(channel, win = windowManager.getFocusedMainWindow(), payload) {
  if (!win || win.isDestroyed()) return false;
  const sourceContents = vscodeWorkbenchHost.getActiveWebContents(win);
  const sourceKey = {
    "minicode:menu:undo-app-action": ["Z", false],
    "minicode:menu:redo-app-action": process.platform === "darwin" ? ["Z", true] : ["Y", false],
    "minicode:menu:find-in-thread": ["F", false],
    "minicode:menu:find-next-in-thread": process.platform === "darwin" ? ["G", false] : ["F3", false],
    "minicode:menu:find-previous-in-thread": process.platform === "darwin" ? ["G", true] : ["F3", true],
    "minicode:menu:close-tab": ["W", false],
    "minicode:menu:settings": [",", false],
    "minicode:menu:toggle-sidebar": ["B", false],
    "minicode:menu:toggle-bottom-panel": ["J", false],
  }[channel];
  if (sourceContents && sourceKey && vscodeWorkbenchHost.getInputSurface(win) === "workbench") {
    sourceContents.focus();
    // Original findController.ts binds F3 / Shift+F3 without Control.
    const modifiers = [...(sourceKey[0] === "F3" ? [] : [process.platform === "darwin" ? "meta" : "control"]), ...(sourceKey[1] ? ["shift"] : [])];
    for (const type of ["keyDown", "keyUp"]) sourceContents.sendInputEvent({ type, keyCode: sourceKey[0], modifiers });
    return true;
  }
  if (payload === undefined) win.webContents.send(channel);
  else win.webContents.send(channel, payload);
  windowManager.focusMainWindow(win);
  return true;
}

const desktopNotifications = new Map();
const activeDotNotifications = new Map();

function normalizeNotificationMatchId(value) {
  return value == null ? "" : String(value).trim();
}

function syncDotBadgeAndBroadcast(eventType, detail = {}) {
  const unreadDotCount = activeDotNotifications.size;
  if (typeof process !== "undefined" && process.platform === "darwin" && typeof app?.dock?.setBadge === "function") {
    try { app.dock.setBadge(unreadDotCount > 0 ? String(unreadDotCount) : ""); } catch { /* ignore */ }
  }
  const windows = typeof windowManager?.getMainWindows === "function" ? windowManager.getMainWindows() : [];
  for (const win of windows) {
    if (!win || win.isDestroyed?.()) continue;
    if (typeof win.flashFrame === "function") {
      if (unreadDotCount === 0) {
        try { win.flashFrame(false); } catch { /* ignore */ }
      } else if (eventType === "delivered" && typeof win.isFocused === "function" && !win.isFocused()) {
        try { win.flashFrame(true); } catch { /* ignore */ }
      }
    }
    if (typeof win.webContents?.send === "function") {
      try {
        win.webContents.send("minicode:notifications:dotEvent", {
          type: eventType,
          unreadDotCount,
          timestamp: Date.now(),
          ...detail,
        });
      } catch { /* ignore */ }
    }
  }
}

function hideDesktopNotifications(selector = {}, owner) {
  if (selector?.onlyIfFocused && !owner?.isFocused?.()) return 0;
  const hasConvKey = Boolean(selector && Object.prototype.hasOwnProperty.call(selector, "conversationId") && selector.conversationId !== undefined);
  const selectorConv = normalizeNotificationMatchId(selector?.conversationId);
  const selectorDotId = normalizeNotificationMatchId(selector?.dotId);
  const hasTask = normalizeNotificationMatchId(selector?.taskId) !== "";
  const hasDotId = selectorDotId !== "";
  let hidden = 0;
  const hasIdentity = selector?.requestId != null || selector?.turnId != null || selector?.messageId != null;
  const matchesIdentity = receipt => (selector?.requestId == null || receipt.requestId === selector.requestId)
    && ["turnId", "messageId", "taskId"].every(key => selector?.[key] == null
      || normalizeNotificationMatchId(receipt[key]) === normalizeNotificationMatchId(selector[key]));
  const clearedDotKeys = new Set();
  for (const [notification, receipt] of desktopNotifications) {
    if (selector?.clearAllDots === true && receipt.kind !== "dot") continue;
    if (hasConvKey) {
      if (normalizeNotificationMatchId(receipt.conversationId) !== selectorConv) continue;
    } else if (!hasTask && !hasDotId && !hasIdentity && selector?.clearAllDots !== true) {
      if (receipt.conversationId !== selector?.conversationId) continue;
    }
    if (!matchesIdentity(receipt)) continue;
    if (hasDotId && normalizeNotificationMatchId(receipt.dotId) !== selectorDotId && receipt.dotKey !== selectorDotId) continue;
    notification.close();
    desktopNotifications.delete(notification);
    if (receipt.kind === "dot" && receipt.dotKey) {
      if (activeDotNotifications.delete(receipt.dotKey)) {
        clearedDotKeys.add(receipt.dotKey);
      }
    }
    hidden += 1;
  }
  const hasDotFilter = (hasConvKey && selectorConv !== "") || hasTask || hasDotId || hasIdentity || selector?.clearAllDots === true;
  if (hasDotFilter) {
    for (const [dotKey, entry] of activeDotNotifications) {
      if (hasConvKey && normalizeNotificationMatchId(entry.conversationId) !== selectorConv) continue;
      if (!matchesIdentity(entry)) continue;
      if (hasDotId && dotKey !== selectorDotId && normalizeNotificationMatchId(entry.dotId) !== selectorDotId) continue;
      activeDotNotifications.delete(dotKey);
      clearedDotKeys.add(dotKey);
      hidden += 1;
    }
  }
  // An individual receipt can disappear while its conversation still owns
  // other unread dots. Only a conversation-wide hide clears them together.
  if (hasTask || hasDotId || hasIdentity) {
    for (const dotId of clearedDotKeys) {
      syncDotBadgeAndBroadcast("cleared", { dotId, conversationId: selectorConv || null });
    }
  } else if (clearedDotKeys.size > 0) {
    syncDotBadgeAndBroadcast("cleared", { conversationId: selectorConv || null });
  }
  return hidden;
}

function showDesktopNotification(payload, owner) {
  const focusSuppressed = typeof windowManager.isSystemFocusSuppressed === "function"
    && windowManager.isSystemFocusSuppressed();
  const focused = !focusSuppressed
    && windowManager.getMainWindows().some((window) => window.isFocused());
  if (!desktopPreferences.shouldNotify(payload.kind, focused)) return false;

  const notificationTarget = normalizeDeepLinkTarget(payload?.target);
  const threadId = notificationTarget?.conversationId
    || (typeof payload?.conversationId === "string" && payload.conversationId.trim() ? payload.conversationId.trim() : null)
    || (typeof payload?.threadId === "string" && payload.threadId.trim() ? payload.threadId.trim() : null);

  // W10UX-11: Suppress OS popup & sound notifications for muted threads across both preference and pet mute stores.
  const mutedByPrefs = Boolean(
    threadId && typeof desktopPreferences?.isThreadMuted === "function" && desktopPreferences.isThreadMuted(threadId),
  );
  const mutedByPet = Boolean(
    threadId && typeof petManager !== "undefined" && petManager?.getState?.()?.mutedConversationIds?.includes(threadId),
  );
  if (mutedByPrefs || mutedByPet) return false;

  if ((payload.kind === "permission" || payload.kind === "question" || payload.kind === "dot")
    && payload.conversationVisible && !focusSuppressed && owner?.isFocused?.()) return false;

  const normalizedDotId = normalizeNotificationMatchId(payload?.dotId) || null;
  const dotKey = payload.kind === "dot"
    ? String(normalizedDotId || payload.taskId || payload.messageId || threadId || `dot-${Date.now()}`)
    : null;

  // W10DW7-05: Deduplicate dot notifications across both OS-supported and unsupported platforms.
  if (payload.kind === "dot" && normalizedDotId) {
    const normThread = normalizeNotificationMatchId(threadId);
    const duplicateInOs = [...desktopNotifications.values()].some((receipt) =>
      receipt.kind === "dot"
      && normalizeNotificationMatchId(receipt.dotId) === normalizedDotId
      && normalizeNotificationMatchId(receipt.conversationId) === normThread);
    const duplicateInActive = activeDotNotifications.has(dotKey)
      || [...activeDotNotifications.values()].some((entry) =>
        normalizeNotificationMatchId(entry.dotId) === normalizedDotId
        && normalizeNotificationMatchId(entry.conversationId) === normThread);
    if (duplicateInOs || duplicateInActive) return false;
  }

  const dotReceipt = dotKey && {
    conversationId: threadId || null,
    taskId: payload.taskId ?? null,
    requestId: payload.requestId,
    turnId: payload.turnId,
    messageId: payload.messageId,
    dotId: normalizedDotId,
  };
  if (!Notification.isSupported()) {
    if (payload.kind === "dot" && dotKey) {
      activeDotNotifications.set(dotKey, dotReceipt);
      syncDotBadgeAndBroadcast("delivered", {
        dotId: dotKey,
        conversationId: threadId || null,
        title: typeof payload?.title === "string" && payload.title.trim() ? payload.title.trim() : "MiniCode",
        body: typeof payload?.body === "string" ? payload.body : "",
      });
      return true;
    }
    return false;
  }

  if (payload.kind === "completion" && payload.messageId && [...desktopNotifications.values()].some((receipt) =>
    receipt.kind === "completion" && receipt.messageId === payload.messageId
    && receipt.conversationId === notificationTarget?.conversationId)) return false;
  if (payload.requestId && [...desktopNotifications.values()].some((receipt) =>
    receipt.requestId === payload.requestId && receipt.conversationId === notificationTarget?.conversationId
    && ["turnId", "messageId", "taskId"].every((key) => receipt[key] === payload[key]))) return false;

  const title = typeof payload?.title === "string" && payload.title.trim()
    ? payload.title.trim()
    : "MiniCode";
  const body = typeof payload?.body === "string" ? payload.body : "";

  const sound = desktopPreferences.getPreferences().notificationSound;
  const delivery = notificationSounds.prepareNotificationSound(sound, app.getPath("userData"));
  const createNotification = soundOptions => {
    const notification = new Notification({ title, body, icon: DESKTOP_ICON_PATH, ...soundOptions });
    notification.on("click", () => {
      const win = owner && !owner.isDestroyed() ? owner : windowManager.getFocusedMainWindow();
      windowManager.focusMainWindow(win);
      if (notificationTarget) dispatchDeepLink(notificationTarget, win);
      if (dotKey && activeDotNotifications.delete(dotKey)) {
        syncDotBadgeAndBroadcast("cleared", { dotId: dotKey, conversationId: threadId || null });
      }
    });
    // W10DW7-05: Banner timeout must not clear the unread dot badge.
    notification.on("close", () => desktopNotifications.delete(notification));
    notification.on("failed", () => desktopNotifications.delete(notification));
    return notification;
  };
  let notification = createNotification(delivery.options);
  desktopNotifications.set(notification, {
    kind: payload.kind,
    requestId: payload.requestId,
    conversationId: threadId ?? notificationTarget?.conversationId,
    turnId: payload.turnId,
    messageId: payload.messageId,
    taskId: payload.taskId,
    dotId: normalizedDotId ?? payload.dotId,
    dotKey,
  });
  const show = () => {
    if (!desktopNotifications.has(notification)) return false;
    const focusSuppressed = typeof windowManager.isSystemFocusSuppressed === "function"
      && windowManager.isSystemFocusSuppressed();
    const focused = !focusSuppressed && windowManager.getMainWindows().some(window => window.isFocused());
    const suppressed = owner?.isDestroyed?.() || !desktopPreferences.shouldNotify(payload.kind, focused)
      || threadId && desktopPreferences.isThreadMuted?.(threadId)
      || threadId && typeof petManager !== "undefined" && petManager?.getState?.()?.mutedConversationIds?.includes(threadId)
      || ["permission", "question", "dot"].includes(payload.kind) && payload.conversationVisible
        && !focusSuppressed && owner?.isFocused?.();
    if (suppressed) { desktopNotifications.delete(notification); return false; }
    try { notification.show(); } catch (error) {
      desktopNotifications.delete(notification);
      appendDesktopLog(`[notifications] show failed: ${error.message}`);
      return false;
    }
    // macOS owns Notification.sound. Delivery never shares the preview player.
    if (process.platform !== "darwin" && sound !== "none") {
      void notificationSounds.playSound(sound, app.getPath("userData"))
        .catch(error => appendDesktopLog(`[notifications] sound failed: ${error.message}`));
    }
    if (payload.kind === "dot" && dotKey) {
      activeDotNotifications.set(dotKey, dotReceipt);
      syncDotBadgeAndBroadcast("delivered", { dotId: dotKey, conversationId: threadId || null, title, body });
    }
    return true;
  };
  if (delivery.ready) {
    return delivery.ready.then(show, error => {
      appendDesktopLog(`[notifications] sound staging failed: ${error.message}`);
      const receipt = desktopNotifications.get(notification);
      if (!receipt) return false;
      desktopNotifications.delete(notification);
      notification.close?.();
      notification = createNotification({ silent: sound === "none" });
      desktopNotifications.set(notification, receipt);
      return show();
    });
  }
  return show();
}

function syncMutedThreadsWithPetManager(manager, prefsApi = typeof desktopPreferences !== "undefined" ? desktopPreferences : null) {
  if (!manager || !prefsApi || typeof prefsApi.getMutedThreadIds !== "function") return [];
  const prefMuted = prefsApi.getMutedThreadIds()
    .filter((id) => typeof id === "string" && id.trim())
    .map((id) => id.trim());
  const petState = typeof manager.getState === "function" ? manager.getState() : null;
  const petMuted = Array.isArray(petState?.mutedConversationIds)
    ? petState.mutedConversationIds.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim())
    : [];
  const merged = [...new Set([...prefMuted, ...petMuted])];
  const prefSet = new Set(prefMuted);
  const petSet = new Set(petMuted);
  if (merged.length !== prefMuted.length || merged.some((id) => !prefSet.has(id))) {
    try { prefsApi.setPreferences?.({ mutedThreadIds: merged }); } catch { /* ignore */ }
  }
  for (const id of merged) {
    if (!petSet.has(id)) {
      try { manager.setNotificationMuted?.({ conversationId: id, muted: true }); } catch { /* ignore */ }
    }
  }
  return merged;
}

async function getNotificationPermissionStatus() {
  if (process.platform !== "darwin" && process.platform !== "win32") return null;
  if (typeof Notification?.getPermissionStatus !== "function") return null;
  const status = await Notification.getPermissionStatus();
  if (status === "granted") return "enabled";
  if (status === "denied") return "disabled";
  if (status === "not-determined") return "not-determined";
  return null;
}

async function openNotificationSettings() {
  if (process.platform === "win32") {
    await shell.openExternal("ms-settings:notifications");
    return true;
  }
  if (process.platform === "darwin") {
    await shell.openExternal("x-apple.systempreferences:com.apple.Notifications-Settings.extension");
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Application menu
// ---------------------------------------------------------------------------

const applicationMenuStates = new WeakMap();

function setApplicationMenuState(window, state) {
  applicationMenuStates.set(window, state);
  void dictationHotkeys.suspend(window.webContents.id, state.shortcutRecording === true, "application-menu")
    .catch(error => appendDesktopLog(`[desktop] dictation shortcut capture: ${error.message}`));
  window.webContents.setIgnoreMenuShortcuts(state.shortcutRecording === true);
  if (window === windowManager.getFocusedMainWindow()) buildApplicationMenu(window);
}

// 49173 early-bootstrap-601, eK. The application menu owns this command
// on macOS. Manual installation still requires both preflights.
function updateMenuItems(label) {
  const status = updater.getStatus();
  const version = status.version ? ` ${status.version}` : "";
  const busy = ["checking", "downloading", "installing"].includes(status.status);
  const request = action => () => requestUpdateFromMenu(label, action).catch(() => {
    appendDesktopLog("[updater] could not display the update result");
  });
  const items = [{ label: label("检查更新…", "Check for Updates…"), enabled: !busy, click: request("check") }];
  if (status.status === "available" || status.status === "cancelled") {
    items.push({ label: label(`下载更新${version}`, `Download Update${version}`), click: request("download") });
  } else if (status.status === "downloading") {
    items.push({ label: label(`正在下载更新${version}…`, `Downloading Update${version}…`), enabled: false });
  } else if (status.status === "ready") {
    items.push({ label: label(`安装更新${version}并重启`, `Install Update${version} and Restart`), click: request("install") });
  }
  if (status.codeSigned === false) {
    items.push({ label: label("此构建未签名：更新仅校验 HTTPS 与 SHA-512", "Unsigned build: updates verified by HTTPS and SHA-512 only"), enabled: false });
  }
  return items;
}

// Codex early-bootstrap-601 Aa.installUpdate: when the user install plan has
// warnings (active turns, side-chat streams, pending requests), confirm with
// the same "Update now?" dialog before quitting to install.
function updateConfirmationLocale() {
  const locale = desktopPreferences.getPreferences().localeOverride ?? app.getLocale();
  return /^zh(?:[-_](?:cn|sg|hans.*))?$/i.test(locale);
}

async function confirmInstallUpdate(owner, preflight) {
  const warnings = preflight?.checks?.filter(check => check.severity === "warning"
    && ["turn.running", "side_chat.running", "prompt.pending"].includes(check.code)) ?? [];
  if (process.platform === "linux" || warnings.length === 0) return true;
  const chinese = updateConfirmationLocale();
  const name = app.getName();
  const title = chinese ? `现在更新 ${name}？` : `Update ${name} now?`;
  const detail = chinese
    ? `${name} 将退出并安装更新，这会中断此电脑上正在进行的本地会话`
    : `${name} will quit to install the update, which will interrupt active local sessions on this machine`;
  const options = {
    type: "warning",
    buttons: [chinese ? "更新" : "Update", chinese ? "取消" : "Cancel"],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
    title,
    message: title,
    detail,
  };
  const target = owner && !owner.isDestroyed?.()
    ? owner
    : (typeof BrowserWindow !== "undefined" ? BrowserWindow.getFocusedWindow() : null);
  const result = target ? await dialog.showMessageBox(target, options) : await dialog.showMessageBox(options);
  return result.response === 0;
}

async function installUpdateWithConfirmation(owner, payload = {}) {
  const reason = payload?.reason === "idle" ? "idle" : "user";
  const preflight = await updater.preflight({ reason });
  if (!preflight.allowed) return { installed: false, reason: "preflight_blocked", preflight };
  if (reason === "user" && !(await confirmInstallUpdate(owner, preflight))) {
    return { installed: false, reason: "cancelled", preflight };
  }
  const result = await updater.install({ fingerprint: preflight.fingerprint, reason });
  if (result.installed) return result;
  return { ...result, preflight: result.preflight ?? preflight };
}

// Mirror early-bootstrap-53 W/K for user-initiated requests only. Updater
// transport errors can contain private URLs, so use the localized messages.
async function requestUpdateFromMenu(label, action) {
  let status;
  let preflight;
  try {
    if (action === "install") {
      const result = await installUpdateWithConfirmation(windowManager.getFocusedMainWindow(), { reason: "user" });
      if (result.installed || result.reason === "cancelled") return;
      preflight = result.preflight;
      status = "error";
    } else {
      const accepted = await updater[action]();
      status = updater.getStatus().status;
      if (status === "cancelled") return;
      if (accepted === false) status = "error";
    }
  } catch {
    status = "error";
  }
  const blocking = preflight?.checks?.filter(check => check.severity === "blocking").map(check => check.message);
  if (blocking?.length) {
    await dialog.showMessageBox({
      type: "info",
      title: label("暂时无法安装更新", "The update cannot be installed yet"),
      message: label("请先完成或关闭以下活动，再安装更新：", "Finish or close the following before installing the update:"),
      detail: blocking.join("\n"),
    });
    return;
  }
  const name = app.getName();
  const message = {
    current: label(`${name} 已是最新版本`, `${name} is up to date`),
    available: label("有可用更新", "Update available"),
    ready: label(`${name} 更新已准备好安装`, `${name} update is ready to install`),
    error: action === "install"
      ? label(`无法安装 ${name} 更新。请重新检查更新。`, `Unable to install the ${name} update. Try checking for updates again.`)
      : label(`无法检查 ${name} 的更新`, `Unable to check for ${name} updates`),
  }[status];
  if (message) await dialog.showMessageBox({
    type: status === "error" ? "error" : "info", buttons: [label("好", "OK")], defaultId: 0, noLink: true, message,
  });
}

function buildApplicationMenu(owner = windowManager.getFocusedMainWindow()) {
  const locale = desktopPreferences.getPreferences().localeOverride ?? app.getLocale();
  const chinese = /^zh(?:[-_](?:cn|sg|hans.*))?$/i.test(locale);
  const label = (zh, en) => chinese ? zh : en;
  const state = owner && applicationMenuStates.get(owner);
  const targetWindow = () => owner ?? windowManager.getFocusedMainWindow();
  const send = (event, payload) => sendWorkbenchMenuEvent(event, targetWindow(), payload);
  const browserCommand = (action, source) => {
    const window = targetWindow();
    return window && embeddedBrowserManager.runMenuCommand(window, webContents.getFocusedWebContents(), action, source);
  };
  const find = (action, event) => {
    if (!browserCommand(action)) send(event);
  };
  const editHistory = (action) => {
    if (browserCommand(action)) return;
    send(`minicode:menu:${action}-app-action`);
  };
  const stepZoom = (delta) => {
    const window = targetWindow();
    if (window && applicationMenuStates.get(window)?.imagePreviewOpen) {
      window.webContents.send("minicode:menu:image-preview-zoom", delta === 0 ? { type: "reset-zoom" } : { type: "step-zoom", delta });
      return;
    }
    if (browserCommand(delta === 0 ? "reset-zoom" : delta > 0 ? "zoom-in" : "zoom-out")) return;
    if (window && !window.isDestroyed()) {
      const factor = delta === 0 ? 1 : Math.round(Math.min(3, Math.max(.5, window.webContents.getZoomFactor() + delta * .1)) * 100) / 100;
      window.webContents.setZoomFactor(factor);
      windowManager.publishWindowState(window);
    }
  };
  const close = (_item, browserWindow, menuEvent) => {
    const source = menuEvent?.triggeredByAccelerator === true ? "keyboard" : "button";
    if (browserCommand("close", source)) return;
    if (send("minicode:menu:close-tab", { source }) === false) {
      const win = browserWindow && !browserWindow.isDestroyed?.() ? browserWindow : targetWindow();
      if (win && !win.isDestroyed?.()) void windowManager.requestCloseWindow?.(win, source);
    }
  };
  const canReloadBrowser = owner && embeddedBrowserManager.canReloadVisiblePage(owner, webContents.getFocusedWebContents());
  const editorFocused = state?.editorFocused === true && !canReloadBrowser;
  const terminalFocused = state?.terminalFocused === true && !canReloadBrowser;
  const editableFocused = state?.editableFocused === true || state?.textInputFocused === true;
  const canNavigateBrowser = Boolean(canReloadBrowser) && !editorFocused && !terminalFocused && !editableFocused;
  const browserBackAccelerator = process.platform === "darwin" ? "Command+Left" : "Alt+Left";
  const browserForwardAccelerator = process.platform === "darwin" ? "Command+Right" : "Alt+Right";
  const hidden = (title, accelerator, click) => ({
    label: title, accelerator, acceleratorWorksWhenHidden: true, visible: false, click,
  });
  // Codex Desktop 26.1218.42203 app.asar, early-bootstrap-601-fa8b2e9b87ed57f8.js
  // previousThread / nextThread and native-menu-locales/zh-CN.json.
  const sidebarItemModifier = process.platform === "darwin" ? "Command+Alt+" : "Ctrl+Alt+";
  // Codex 49173 previousTab/nextTab, before the renderer sends its keymap.
  const tabModifier = process.platform === "darwin" ? "Command+Shift+" : "Ctrl+Shift+";
  const sidebarAccelerator = state?.editorFocused ? "Ctrl+B" : "Ctrl+Shift+S";
  const editorWorkspace = state?.bottomPanelToggleEnabled === true;
  const openAboutAction = () => {
    if (typeof aboutWindow !== "undefined" && typeof aboutWindow?.open === "function") {
      aboutWindow.open();
    } else {
      app.setAboutPanelOptions({ applicationName: app.getName(), applicationVersion: app.getVersion() });
      app.showAboutPanel();
    }
  };
  const template = [
    ...(process.platform === "darwin" ? [{
      id: "minicode-menu-app",
      label: app.getName(),
      submenu: [
        {
          id: "minicode-app-about",
          label: label("关于 " + app.getName(), "About " + app.getName()),
          click: openAboutAction,
        },
        { type: "separator" },
        {
          label: label("设置…", "Settings…"),
          accelerator: "Command+,",
          click: () => send("minicode:menu:settings"),
        },
        ...updater.isAvailable() ? updateMenuItems(label) : [],
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    }] : []),
    {
      id: "minicode-menu-file",
      label: label("文件", "File"),
      submenu: [
        {
          label: label("新建窗口", "New Window"),
          visible: true,
          click: () => {
            if (!windowManager.getMainWindow()) { void attemptAppStartup("new-window"); return; }
            void windowManager.createNewWindow().catch((error) => {
              appendDesktopLog("[desktop] new window failed: " + error.message);
              dialog.showErrorBox("New window failed", error.message);
            });
          },
        },
        {
          label: label("新建聊天", "New Chat"), accelerator: "Ctrl+N",
          click: () => send("minicode:menu:new-chat"),
        },
        {
          // Codex 26.1218.42203 early-bootstrap-601: this command belongs to the menu window.
          label: label("新建临时聊天", "New Temporary Chat"), accelerator: "CommandOrControl+Shift+N",
          enabled: state?.temporaryChatEnabled === true,
          click: () => send("minicode:menu:new-temporary-chat"),
        },
        {
          label: label("新建项目…", "New Project…"), enabled: state?.newProjectEnabled === true,
          click: () => send("minicode:menu:new-project"),
        },
        hidden("New Chat", "Ctrl+Shift+O", () => send("minicode:menu:new-chat")),
        hidden(label("新建独立聊天", "New standalone chat"), "CommandOrControl+Alt+O", () => send("minicode:menu:quick-chat")),
        hidden(label("重命名聊天", "Rename chat"), "CommandOrControl+Alt+R", () => send("minicode:menu:rename-thread")),
        hidden(label("置顶/取消置顶聊天", "Pin/unpin chat"), "CommandOrControl+Alt+P", () => send("minicode:menu:toggle-thread-pin")),
        hidden(label("归档聊天", "Archive chat"), "CommandOrControl+Shift+A", () => send("minicode:menu:archive-thread")),
        hidden(label("复制深层链接", "Copy deeplink"), "CommandOrControl+Alt+L", () => send("minicode:menu:copy-deeplink")),
        hidden(label("复制工作目录", "Copy working directory"), "CommandOrControl+Shift+C", () => send("minicode:menu:copy-working-directory")),
        hidden(label("复制会话 ID", "Copy Session ID"), undefined, () => {
          const activeSessionId = typeof state?.activeConversationId === "string" && state.activeConversationId.trim()
            ? state.activeConversationId.trim()
            : (typeof state?.sessionId === "string" && state.sessionId.trim() ? state.sessionId.trim() : "");
          if (activeSessionId && typeof clipboard !== "undefined" && typeof clipboard?.writeText === "function") {
            try { clipboard.writeText(activeSessionId); } catch { /* ignore */ }
          }
          send("minicode:menu:copy-session-id");
        }),
        hidden(label("侧边聊天", "Open Side Chat"), "CommandOrControl+Alt+S", () => send("minicode:menu:open-side-chat")),
        hidden(label("复制最后一个代码块", "Copy Last Code Block"), "CommandOrControl+Shift+;", () => send("minicode:menu:copy-last-code-block")),
        hidden(label("删除聊天", "Delete Chat"), undefined, () => send("minicode:menu:delete-chat")),
        hidden(label("标记为未读", "Mark as Unread"), "CommandOrControl+Shift+U", () => send("minicode:menu:mark-thread-unread")),
        hidden(label("在新窗口中打开", "Open in New Window"), undefined, () => send("minicode:menu:open-thread-in-new-window")),
        ...editorWorkspace ? [{ type: "separator" }] : [],
        {
          label: label("打开文件夹…", "Open Folder…"), accelerator: "Ctrl+O",
          visible: editorWorkspace, acceleratorWorksWhenHidden: true,
          click: () => send("minicode:menu:open-folder"),
        },
        { type: "separator" },
        { label: label("关闭标签页", "Close Tab"), accelerator: "CommandOrControl+W", click: close },
        hidden("Close Tab", "Ctrl+F4", close),
        { type: "separator" },
        { role: "quit", label: label("退出 " + app.getName(), "Quit " + app.getName()), accelerator: "Ctrl+Q" },
      ],
    },
    {
      id: "minicode-menu-edit",
      label: label("编辑", "Edit"),
      role: "editMenu",
      submenu: [
        { label: label("撤销", "Undo"), accelerator: "CmdOrCtrl+Z", click: () => editHistory("undo") },
        { label: label("重做", "Redo"), accelerator: process.platform === "darwin" ? "Command+Shift+Z" : "Ctrl+Y", click: () => editHistory("redo") },
        { type: "separator" },
        { role: "cut", label: label("剪切", "Cut") },
        { role: "copy", label: label("复制", "Copy") },
        { role: "paste", label: label("粘贴", "Paste") },
        { role: "pasteAndMatchStyle", label: label("粘贴并匹配样式", "Paste and Match Style") },
        { role: "delete", label: label("删除", "Delete") },
        { type: "separator" },
        { role: "selectAll", label: label("全选", "Select All") },
        { type: "separator" },
        {
          label: label("设置…", "Settings…"), accelerator: "Ctrl+,",
          click: () => send("minicode:menu:settings"),
        },
      ],
    },
    {
      id: "minicode-menu-view",
      label: label("视图", "View"),
      submenu: [
        {
          label: label("显示/隐藏侧边栏", "Toggle Sidebar"), accelerator: sidebarAccelerator,
          click: () => send("minicode:menu:toggle-sidebar"),
        },
        ...state?.editorFocused ? [] : [hidden("Toggle Sidebar", "Ctrl+B", () => send("minicode:menu:toggle-sidebar"))],
        {
          label: label("显示/隐藏底部面板", "Toggle Bottom Panel"), accelerator: "Ctrl+J",
          visible: editorWorkspace, acceleratorWorksWhenHidden: true,
          enabled: state?.bottomPanelToggleEnabled === true,
          click: () => send("minicode:menu:toggle-bottom-panel"),
        },
        {
          label: label("切换摘要面板固定状态", "Toggle Pinned Summary"),
          click: () => send("minicode:menu:toggle-pinned-summary"),
        },
        {
          label: label("打开终端", "Open Terminal"), accelerator: "Ctrl+\u0060",
          visible: editorWorkspace, acceleratorWorksWhenHidden: true,
          enabled: state?.terminalEnabled === true,
          click: () => send("minicode:shortcut:terminal"),
        },
        {
          label: label("显示/隐藏导航面板", "Toggle navigation panel"), accelerator: "Ctrl+Shift+E",
          click: () => send("minicode:menu:toggle-file-tree"),
        },
        {
          label: label("显示/隐藏“变更”面板", "Toggle Changes Panel"), accelerator: "Ctrl+Alt+B",
          click: () => send("minicode:menu:toggle-side-panel"),
        },
        { ...hidden(label("打开审查标签页", "Open Review Tab"), "Ctrl+Shift+G", () => send("minicode:menu:open-review-tab")), enabled: true },
        { ...hidden(label("切换审查标签页", "Toggle Review Tab"), undefined, () => send("minicode:menu:toggle-review-tab")), enabled: true },
        { ...hidden(label("在聊天和标签页之间切换", "Switch between Chat and tabs"), undefined, () => send("minicode:menu:toggle-workspace-tabs")), enabled: true },
        ...Array.from({ length: 9 }, (_, idx) => {
          const tabNum = idx + 1;
          return {
            ...hidden(label(`聚焦标签页 ${tabNum}`, `Focus Tab ${tabNum}`), undefined, () => {
              send("minicode:menu:focus-tab", { index: tabNum });
              send(`minicode:menu:focus-tab-${tabNum}`);
            }),
            enabled: true,
          };
        }),
        {
          label: label("完整视图", "Full view"),
          click: () => send("minicode:menu:toggle-full-view"),
        },
        {
          label: label("循环切换工作区布局", "Cycle workspace layout"),
          click: () => send("minicode:menu:cycle-layout"),
        },
        {
          label: label("浏览器", "Browser"), enabled: editorWorkspace,
          submenu: [
            { label: label("新建标签页", "New tab"), accelerator: "Ctrl+T", click: () => send("minicode:menu:open-browser-tab") },
            { label: label("聚焦浏览器地址栏", "Focus Browser Address Bar"), click: () => send("minicode:menu:focus-browser-address-bar") },
            { label: label("复制浏览器网址", "Copy Browser URL"), enabled: Boolean(canReloadBrowser), click: () => browserCommand("copy-url") },
            { label: label("重新加载浏览器页面", "Reload Browser Page"), accelerator: "Ctrl+R", enabled: Boolean(canReloadBrowser), click: () => browserCommand("reload") },
          ],
        },
        { ...hidden("Force Reload Browser Page", "Ctrl+Shift+R", () => browserCommand("hard-reload")), enabled: Boolean(canReloadBrowser) },
        { ...hidden("Browser Back", canNavigateBrowser ? browserBackAccelerator : undefined, () => browserCommand("back")), enabled: canNavigateBrowser },
        { ...hidden("Browser Forward", canNavigateBrowser ? browserForwardAccelerator : undefined, () => browserCommand("forward")), enabled: canNavigateBrowser },
        { type: "separator" },
        {
          label: label("查找", "Find"), accelerator: "Ctrl+F",
          click: () => find("open-find", "minicode:menu:find-in-thread"),
        },
        hidden("Find Next", "Ctrl+G", () => find("find-next", "minicode:menu:find-next-in-thread")),
        hidden("Find Previous", process.platform === "darwin" ? "Command+Shift+G" : "Shift+F3", () => find("find-previous", "minicode:menu:find-previous-in-thread")),
        { type: "separator" },
        {
          label: label("返回", "Back"), accelerator: "CommandOrControl+[",
          click: () => send("minicode:menu:navigate-back"),
        },
        {
          label: label("前进", "Forward"), accelerator: process.platform === "darwin" ? "CommandOrControl+]" : undefined,
          click: () => send("minicode:menu:navigate-forward"),
        },
        { type: "separator" },
        {
          label: label("上一个侧边栏项目", "Previous Sidebar Item"), accelerator: sidebarItemModifier + "[",
          click: () => send("minicode:menu:previous-thread"),
        },
        hidden("Previous Sidebar Item", sidebarItemModifier + "Left", () => send("minicode:menu:previous-thread")),
        {
          label: label("下一个侧边栏项目", "Next Sidebar Item"), accelerator: sidebarItemModifier + "]",
          click: () => send("minicode:menu:next-thread"),
        },
        hidden("Next Sidebar Item", sidebarItemModifier + "Right", () => send("minicode:menu:next-thread")),
        { type: "separator" },
        {
          label: label("上一个标签页", "Previous Tab"), accelerator: tabModifier + "[",
          click: () => send("minicode:menu:previous-tab"),
        },
        ...process.platform === "darwin" ? [] : [hidden("Previous Tab", "Ctrl+PageUp", () => send("minicode:menu:previous-tab"))],
        hidden("Previous Tab", "Ctrl+Shift+Tab", () => send("minicode:menu:previous-tab")),
        {
          label: label("下一个标签页", "Next Tab"), accelerator: tabModifier + "]",
          click: () => send("minicode:menu:next-tab"),
        },
        ...process.platform === "darwin" ? [] : [hidden("Next Tab", "Ctrl+PageDown", () => send("minicode:menu:next-tab"))],
        hidden("Next Tab", "Ctrl+Tab", () => send("minicode:menu:next-tab")),
        { type: "separator" },
        { label: label("放大", "Zoom In"), accelerator: "CmdOrCtrl+Plus", click: () => stepZoom(1) },
        ...(process.platform === "darwin" ? [] : [hidden("Zoom In", "Ctrl+=", () => stepZoom(1))]),
        { label: label("缩小", "Zoom Out"), accelerator: "CmdOrCtrl+-", click: () => stepZoom(-1) },
        { label: label("实际大小", "Actual Size"), accelerator: "CmdOrCtrl+0", click: () => stepZoom(0) },
        hidden("Zoom In", "CmdOrCtrl+numadd", () => browserCommand("zoom-in")),
        hidden("Zoom Out", "CmdOrCtrl+numsub", () => browserCommand("zoom-out")),
        hidden("Actual Size", "CmdOrCtrl+num0", () => browserCommand("reset-zoom")),
        { type: "separator" },
        ...(process.platform === "darwin"
          ? [hidden(label("切换全屏", "Toggle Full Screen"), "Command+Control+F", () => {
            const window = targetWindow();
            if (window && !window.isDestroyed()) window.setFullScreen(!window.isFullScreen());
          })]
          : [{
            label: label("切换全屏", "Toggle Full Screen"), accelerator: "F11",
            click: () => {
              const window = targetWindow();
              if (window && !window.isDestroyed()) window.setFullScreen(!window.isFullScreen());
            },
          }]),
        { role: "toggleDevTools", label: label("切换开发者工具", "Toggle Developer Tools") },
        hidden(label("打开命令菜单", "Open command menu"), "Ctrl+K", () => send("minicode:menu:open-command-menu")),
        hidden(label("搜索文件…", "Search Files…"), "Ctrl+P", () => send("minicode:menu:search-files")),
      ],
    },
    ...(process.platform === "darwin" ? [{
      role: "windowMenu", label: label("窗口", "Window"),
      submenu: [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }],
    }] : []),
    {
      id: "minicode-menu-help", role: "help",
      label: label("帮助", "Help"),
      submenu: [
        {
          id: "minicode-help-documentation",
          label: label("文档", "Documentation"),
          click: () => { void shell.openExternal("https://developers.openai.com/codex/app"); },
        },
        {
          id: "minicode-help-keyboard-shortcuts",
          label: label("键盘快捷键", "Keyboard Shortcuts"), accelerator: "Ctrl+/",
          click: () => send("minicode:menu:open-shortcuts"),
        },
        {
          id: "minicode-help-whats-new",
          label: label("新功能", "What's New"),
          click: () => { void shell.openExternal("https://developers.openai.com/codex/changelog"); },
        },
        { type: "separator" },
        {
          id: "minicode-help-troubleshooting",
          label: label("故障排除", "Troubleshooting"),
          click: () => { void shell.openExternal("https://developers.openai.com/codex/app/troubleshooting"); },
        },
        {
          id: "minicode-help-system-status",
          label: label("系统状态", "System Status"),
          click: () => { void shell.openExternal("https://status.openai.com"); },
        },
        {
          id: "minicode-help-send-feedback",
          label: label("发送反馈", "Send Feedback"),
          click: () => send("minicode:menu:send-feedback"),
        },
        { type: "separator" },
        {
          id: "minicode-help-task-manager",
          label: label("任务管理器", "Task Manager"),
          click: () => {
            if (typeof taskManager !== "undefined" && typeof taskManager?.open === "function") {
              taskManager.open();
            }
          },
        },
        (() => {
          const desc = typeof traceController !== "undefined" && typeof traceController?.getMenuItemDescriptor === "function"
            ? traceController.getMenuItemDescriptor(locale)
            : { state: "idle", label: label("开始性能跟踪", "Start Performance Trace"), enabled: true };
          return {
            id: "minicode-help-trace",
            label: desc.label,
            enabled: desc.enabled,
            click: () => {
              if (typeof traceController !== "undefined" && typeof traceController?.toggle === "function") {
                void traceController.toggle();
              }
            },
          };
        })(),
        {
          id: "minicode-help-restart-record-startup",
          label: label("重启并录制启动性能", "Restart and Record Startup Performance"),
          click: () => {
            if (typeof traceController !== "undefined" && typeof traceController?.restartAndRecordStartup === "function") {
              traceController.restartAndRecordStartup();
            }
          },
        },
        { type: "separator" },
        ...process.platform !== "darwin" && process.platform !== "linux" && updater.isAvailable() ? updateMenuItems(label) : [],
        {
          label: label("关于 " + app.getName(), "About " + app.getName()),
          click: openAboutAction,
        },
      ],
    },
  ];
  const commands = [
    ["undoAppAction", ["撤销", "Undo"]], ["redoAppAction", ["重做", "Redo"]],
    ["newWindow", ["新建窗口", "New Window"]], ["newConversation", ["新建聊天", "New Chat"]], ["temporaryChat", ["新建临时聊天", "New Temporary Chat"]], ["newProject", ["新建项目…", "New Project…"]],
    ["openFolder", ["打开文件夹…", "Open Folder…"]], ["closeTab", ["关闭标签页", "Close Tab"]], ["quit", ["退出 " + app.getName(), "Quit " + app.getName()]],
    ["settings", ["设置…", "Settings…"]], ["leftSidebar", ["显示/隐藏侧边栏", "Toggle Sidebar"]], ["bottomPanel", ["显示/隐藏底部面板", "Toggle Bottom Panel"]],
    ["pinnedSummary", ["切换摘要面板固定状态", "Toggle Pinned Summary"]], ["terminal", ["打开终端", "Open Terminal"]],
    ["fileTree", ["显示/隐藏导航面板", "Toggle navigation panel"]], ["sidePanel", ["显示/隐藏“变更”面板", "Toggle Changes Panel"]],
    ["openReviewTab", ["打开审查标签页", "Open Review Tab"]], ["toggleReviewTab", ["切换审查标签页", "Toggle Review Tab"]],
    ["toggleWorkspaceTabs", ["在聊天和标签页之间切换", "Switch between Chat and tabs"]],
    ...Array.from({ length: 9 }, (_, idx) => [`focusTab${idx + 1}`, [`聚焦标签页 ${idx + 1}`, `Focus Tab ${idx + 1}`]]),
    ["showWorkspaceTabView", ["完整视图", "Full view"]], ["stepWorkspaceLayout", ["循环切换工作区布局", "Cycle workspace layout"]],
    ["browserTab", ["新建标签页", "New tab"]], ["browserAddress", ["聚焦浏览器地址栏", "Focus Browser Address Bar"]], ["browserCopyUrl", ["复制浏览器网址", "Copy Browser URL"]],
    ["browserReload", ["重新加载浏览器页面", "Reload Browser Page"]], ["browserHardReload", ["Force Reload Browser Page"]],
    ["browserBack", ["Browser Back"]], ["browserForward", ["Browser Forward"]], ["find", ["查找", "Find"]], ["findNext", ["Find Next"]], ["findPrevious", ["Find Previous"]],
    ["navigateBack", ["返回", "Back"]], ["navigateForward", ["前进", "Forward"]],
    ["previousConversation", ["上一个侧边栏项目", "Previous Sidebar Item"]], ["nextConversation", ["下一个侧边栏项目", "Next Sidebar Item"]],
    ["previousTab", ["上一个标签页", "Previous Tab"]], ["nextTab", ["下一个标签页", "Next Tab"]],
    ["zoomIn", ["放大", "Zoom In"]], ["zoomOut", ["缩小", "Zoom Out"]], ["zoomReset", ["实际大小", "Actual Size"]],
    ["fullScreen", ["切换全屏", "Toggle Full Screen"]], ["commandPalette", ["打开命令菜单", "Open command menu"]], ["globalSearch", ["搜索文件…", "Search Files…"]],
    ["shortcutHelp", ["键盘快捷键", "Keyboard Shortcuts"]],
    ["renameThread", ["重命名聊天", "Rename chat"]], ["toggleThreadPin", ["置顶/取消置顶聊天", "Pin/unpin chat"]],
    ["archiveThread", ["归档聊天", "Archive chat"]], ["copyDeeplink", ["复制深层链接", "Copy deeplink"]],
    ["copyWorkingDirectory", ["复制工作目录", "Copy working directory"]], ["copySessionId", ["复制会话 ID", "Copy Session ID"]], ["openSideChat", ["侧边聊天", "Open Side Chat"]],
    ["newProjectlessTask", ["新建独立聊天", "New standalone chat"]], ["copyLastCodeBlock", ["复制最后一个代码块", "Copy Last Code Block"]],
    ["deleteChat", ["删除聊天", "Delete Chat"]], ["markThreadUnread", ["标记为未读", "Mark as Unread"]],
    ["openThreadInNewWindow", ["在新窗口中打开", "Open in New Window"]],
  ];
  const commandByLabel = new Map(commands.flatMap(([action, labels]) => labels.map(title => [title, action])));
  const assigned = new Set();
  const additionalShortcuts = [];
  const overrides = new Set(state?.shortcutOverrides || []);
  const isUnmodifiedCtrlLetter = (chord) => typeof chord === "string" && /^(?:Ctrl|CommandOrControl)\+[A-Za-z]$/i.test(chord.trim());
  const shouldYieldAccelerator = (action, chord, isAlias) => {
    if (!chord) return false;
    // The renderer owns the default Forward chord outside macOS.
    if (action === "navigateForward" && process.platform !== "darwin" && !overrides.has(action)) return true;
    if ((action === "browserBack" || action === "browserForward") && !canNavigateBrowser) return true;
    if (editorFocused && !overrides.has(action)) {
      if (action === "browserTab" || action === "commandPalette" || action === "find") return true;
      if (action === "newConversation" && isAlias && /^(?:Ctrl|CommandOrControl)\+Shift\+O$/i.test(chord.trim())) return true;
    }
    if (terminalFocused && !overrides.has(action)) {
      if (action === "browserTab" || action === "find") return true;
      if (process.platform !== "darwin" && isUnmodifiedCtrlLetter(chord)) return true;
    }
    return false;
  };
  const applyKeymap = (items) => {
    for (const item of items) {
      const action = commandByLabel.get(item.label);
      if (action) {
        if (!assigned.has(action)) {
          assigned.add(action);
          item.id = "minicode-shortcut-" + action;
          if (state?.accelerators) {
            let nextAccel = state.accelerators[action] ?? undefined;
            if (process.platform === "darwin" && !overrides.has(action)) {
              if (action === "browserBack" && typeof nextAccel === "string" && /^Alt\+(?:Arrow)?Left$/i.test(nextAccel.trim())) {
                nextAccel = "Command+Left";
              } else if (action === "browserForward" && typeof nextAccel === "string" && /^Alt\+(?:Arrow)?Right$/i.test(nextAccel.trim())) {
                nextAccel = "Command+Right";
              } else if (action === "fullScreen" && typeof nextAccel === "string" && /^(?:Ctrl|Control)\+(?:CommandOrControl|Command)\+F$/i.test(nextAccel.trim())) {
                // Codex 49173 app.asar: macOS uses the hidden Command+Control+F item, not F11.
                nextAccel = "Command+Control+F";
              }
            }
            item.accelerator = nextAccel;
          }
          if (action === "closeTab" && state?.editorFocused && state.accelerators?.closeEditor) item.accelerator = state.accelerators.closeEditor;
          if (action === "leftSidebar" && state?.editorFocused && state.accelerators?.leftSidebar
            && state.accelerators.leftSidebar === state.accelerators.saveAllFiles) {
            item.accelerator = state.acceleratorBindings
              ? state.acceleratorBindings.leftSidebar.find(chord => !state.acceleratorBindings.saveAllFiles.includes(chord))
              : state.shortcutOverrides.includes("leftSidebar") ? undefined : "Ctrl+B";
          }
          if (shouldYieldAccelerator(action, item.accelerator, false)) {
            item.accelerator = undefined;
          }
          for (const accelerator of (state?.acceleratorBindings?.[action] || []).slice(1)) {
            if (process.platform === "darwin" && !overrides.has(action)
              && ((action === "browserBack" && /^Alt\+(?:Arrow)?Left$/i.test(String(accelerator).trim()))
                || (action === "browserForward" && /^Alt\+(?:Arrow)?Right$/i.test(String(accelerator).trim())))) {
              continue;
            }
            if (accelerator === item.accelerator || action === "leftSidebar" && state.editorFocused && state.acceleratorBindings.saveAllFiles.includes(accelerator)) continue;
            if (shouldYieldAccelerator(action, accelerator, true)) continue;
            additionalShortcuts.push({ ...item, id: undefined, accelerator, visible: false, acceleratorWorksWhenHidden: true });
          }
        } else if (state?.acceleratorBindings || state?.shortcutOverrides?.includes(action) || state?.accelerators && !state.accelerators[action]
          || shouldYieldAccelerator(action, item.accelerator, true)) {
          item.accelerator = undefined;
        }
      }
      if (item.submenu) applyKeymap(item.submenu);
    }
  };
  applyKeymap(template);
  template.find(item => item.id === "minicode-menu-file").submenu.push(...additionalShortcuts);
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function executeApplicationMenuAction(window, action) {
  if (action === "nativeTextUndo" || action === "nativeTextRedo") {
    window.webContents[action === "nativeTextUndo" ? "undo" : "redo"]();
    return true;
  }
  buildApplicationMenu(window);
  const item = Menu.getApplicationMenu().getMenuItemById("minicode-shortcut-" + action);
  if (!item) throw new TypeError("Unknown native menu command: " + action);
  if (!item.enabled) return false;
  if (item.role === "quit") app.quit();
  else item.click(action === "closeTab" ? { triggeredByAccelerator: true } : {}, window, window.webContents);
  return true;
}

// ---------------------------------------------------------------------------
// Startup failure window
// ---------------------------------------------------------------------------

function closeStartupFailureWindow() {
  if (!startupFailureWindow || startupFailureWindow.isDestroyed()) {
    startupFailureWindow = null;
    return;
  }
  startupFailureWindow.close();
  startupFailureWindow = null;
}

function broadcastStartupFailureState() {
  if (!startupFailureWindow || startupFailureWindow.isDestroyed()) return;
  startupFailureWindow.webContents.send("minicode:startup:state", startupFailureState);
}

async function createStartupFailureWindow(errorPayload) {
  startupFailureState = {
    ...startupFailureState,
    ...errorPayload,
    logsPath: errorPayload.logsPath || utils.getDesktopLogPath(),
  };

  if (startupFailureWindow && !startupFailureWindow.isDestroyed()) {
    startupFailureWindow.show();
    startupFailureWindow.focus();
    broadcastStartupFailureState();
    return startupFailureWindow;
  }

  startupFailureWindow = new BrowserWindow({
    width: 720,
    height: 560,
    minWidth: 640,
    minHeight: 480,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: "#f3f6fa",
    title: "MiniCode Startup Recovery",
    icon: DESKTOP_ICON_PATH,
    webPreferences: {
      preload: STARTUP_ERROR_PRELOAD_FILE,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
    },
  });

  startupFailureWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  for (const eventName of ["will-navigate", "will-redirect"]) {
    startupFailureWindow.webContents.on(eventName, (event) => {
      event.preventDefault();
    });
  }

  startupFailureWindow.on("ready-to-show", () => {
    startupFailureWindow?.show();
    broadcastStartupFailureState();
  });

  startupFailureWindow.on("closed", () => {
    startupFailureWindow = null;
  });

  await startupFailureWindow.loadFile(STARTUP_ERROR_FILE);
  return startupFailureWindow;
}

// ---------------------------------------------------------------------------
// Timing configuration
// ---------------------------------------------------------------------------

function readPositiveIntFromEnv(name, fallback) {
  const rawValue = process.env[name];
  if (!rawValue) return fallback;
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

const BACKEND_STARTUP_TIMEOUT_MS = readPositiveIntFromEnv(
  "MINICODE_BACKEND_STARTUP_TIMEOUT_MS", 90000,
);
const BACKEND_RESTART_INITIAL_DELAY_MS = readPositiveIntFromEnv(
  "MINICODE_BACKEND_RESTART_INITIAL_DELAY_MS", 800,
);
const BACKEND_RESTART_MAX_DELAY_MS = readPositiveIntFromEnv(
  "MINICODE_BACKEND_RESTART_MAX_DELAY_MS", 20000,
);

// ---------------------------------------------------------------------------
// Module wiring — pass dependencies to each extracted module
// ---------------------------------------------------------------------------

const trustedWorkspaceRoots = new Set([
  path.resolve(process.cwd()),
  getAppRoot(),
]);
const trustedWorkspaceLedgerPath = path.join(
  app.getPath("userData"),
  "data",
  "trusted_workspaces.json",
);
security.init({
  initialRoots: trustedWorkspaceRoots,
  readOnlyRoots: [path.join(app.getPath("userData"), "data", "tool-results")],
  userOutputRoots: [
    app.getPath("desktop"),
    app.getPath("documents"),
    app.getPath("downloads"),
  ],
  trustedRootsFile: trustedWorkspaceLedgerPath,
  logger: appendDesktopLog,
});

const nativeExecPolicyRuntime = createNativeExecPolicyRuntime({
  desktopDir: __dirname,
  resourcesDir: app.isPackaged ? process.resourcesPath : null,
  logger: appendDesktopLog,
});

const codexAppPipe = createCodexAppPipe({
  getMainWindows: windowManager.getMainWindows,
  getWindowRecord: windowManager.getWindowRecord,
  getWindowByInstanceId: windowManager.getWindowByInstanceId,
  getFocusedMainWindow: windowManager.getFocusedMainWindow,
  focusMainWindow: windowManager.focusMainWindow,
  getWindowMenuState: (win) => applicationMenuStates.get(win) || null,
  showDesktopNotification,
  dispatchDeepLink,
  openMiniOverlay: async () => {
    if (petManager && typeof petManager.invokeAvatarOverlay === "function") {
      const current = petManager.getState();
      if (current.miniOpen) return current;
      return petManager.invokeAvatarOverlay();
    }
    return miniQuickChat.wake();
  },
  sendMenuEvent: (channel, win, payload) => {
    if (!win || win.isDestroyed?.() || typeof win.webContents?.send !== "function") return false;
    if (payload !== undefined) win.webContents.send(channel, payload);
    else win.webContents.send(channel);
    return true;
  },
  logger: appendDesktopLog,
});

const artifactSessionHost = createArtifactSessionHost({
  logger: appendDesktopLog,
});
artifactSessionHost.onEvent((event) => {
  for (const win of windowManager.getMainWindows()) {
    if (win && !win.isDestroyed?.() && typeof win.webContents?.send === "function") {
      try { win.webContents.send("minicode:artifactSession:event", event); } catch { /* ignore */ }
    }
  }
  if (event?.event === "session.patched" && event.sessionId && windowManager.getPresentationSlideshowState?.(event.sessionId)) {
    try {
      const latest = artifactSessionHost.getSession(event.sessionId);
      if (latest?.artifactType === "presentation") {
        windowManager.syncPresentationSlideshow(event.sessionId, { slides: latest.state?.slides });
      }
    } catch { /* ignore */ }
  }
});

function resolveArtifactTemplatePickerScriptPath() {
  if (app.isPackaged) {
    const unpacked = path.join(process.resourcesPath, "app.asar.unpacked", "artifact-template-picker-mcp.mjs");
    if (fs.existsSync(unpacked)) return unpacked;
  }
  return path.join(__dirname, "artifact-template-picker-mcp.mjs");
}

backendSidecar.init({
  writeStdout,
  writeStderr,
  getAppRoot,
  sleep: utils.sleep,
  restartBackend: restartManagedBackend,
  config: {
    manageBackend: MANAGE_BACKEND,
    pythonCommand: PYTHON_COMMAND,
    githubCliCommand: GITHUB_CLI_COMMAND,
    backendHost: BACKEND_HOST,
    get resolvedBackendPort() { return resolvedBackendPort; },
    get resolvedApiBaseUrl() { return resolvedApiBaseUrl; },
    get resolvedWsBaseUrl() { return resolvedWsBaseUrl; },
    get resolvedFrontendUrl() { return resolvedFrontendUrl; },
    runtimeToken: RUNTIME_TOKEN,
    stateRoot: app.getPath("userData"),
    appResourcesDir: app.isPackaged ? process.resourcesPath : getAppRoot(),
    editorLanguageServicesDir: app.isPackaged ? path.join(process.resourcesPath, "language-services") : path.join(__dirname, "language-services"),
    desktopDir: app.getPath("desktop"),
    documentsDir: app.getPath("documents"),
    downloadsDir: app.getPath("downloads"),
    getExtraEnv: () => {
      const execPolicyStatus = nativeExecPolicyRuntime.getStatus();
      return {
        ...artifactSessionHost.getBackendEnv(),
        ...codexAppPipe.getBackendEnv(),
        // Reuse the runtime selected by the desktop. Account-specific HOME
        // directories cannot resolve user-level PATH shims reliably.
        MINICODE_CODEX_CLI_PATH: desktopAccessInputs?.transport?.executablePath ?? "",
        MINICODE_ARTIFACT_TEMPLATE_PICKER_SCRIPT: resolveArtifactTemplatePickerScriptPath(),
        MINICODE_ARTIFACT_TEMPLATE_PICKER_ENABLED: "1",
        ...(execPolicyStatus.available && execPolicyStatus.binaryPath ? {
          MINICODE_EXECPOLICY_DIR: execPolicyStatus.binaryDir || path.dirname(execPolicyStatus.binaryPath),
          MINICODE_EXECPOLICY_BINARY: execPolicyStatus.binaryPath,
        } : {}),
      };
    },
    restartInitialDelayMs: BACKEND_RESTART_INITIAL_DELAY_MS,
    restartMaxDelayMs: BACKEND_RESTART_MAX_DELAY_MS,
    restartJitterRatio: 0.15,
  },
});

cdpBridge.init({
  logger: appendDesktopLog,
});

const aboutWindow = createAboutWindowController({
  BrowserWindow,
  app,
  clipboard,
  ipcMain,
  nativeTheme,
  getLocale: () => desktopPreferences.getPreferences().localeOverride ?? app.getLocale(),
  getParentWindow: windowManager.getFocusedMainWindow,
});

const taskManager = createTaskManagerWindowController({
  BrowserWindow,
  app,
  nativeTheme,
  getLocale: () => desktopPreferences.getPreferences().localeOverride ?? app.getLocale(),
  getParentWindow: windowManager.getFocusedMainWindow,
  getSidecarProcessInfo: () => {
    const proc = backendSidecar.getBackendProcess?.();
    return proc?.pid ? { pid: proc.pid, name: "MiniCode Backend Sidecar" } : null;
  },
});

const traceController = createTraceRecordingController({
  contentTracing,
  app,
  shell,
  getMainWindows: windowManager.getMainWindows,
  onStateChanged: () => buildApplicationMenu(),
  logger: appendDesktopLog,
});

function emitStartupProgress(stage, progress, detail = "") {
  const payload = {
    stage: String(stage || ""),
    progress: Math.max(0, Math.min(1, Number(progress) || 0)),
    detail: String(detail || ""),
    timestamp: Date.now(),
  };
  for (const win of windowManager.getMainWindows()) {
    if (win && !win.isDestroyed?.()) {
      win.webContents.send("minicode:startup:progress", payload);
    }
  }
}

function broadcastPowerEvent(type) {
  const payload = { type: String(type || ""), timestamp: Date.now() };
  for (const win of windowManager.getMainWindows()) {
    if (win && !win.isDestroyed?.()) {
      win.webContents.send("minicode:power:event", payload);
    }
  }
}

const cuaPipWindow = createCuaPipWindowController({
  BrowserWindow,
  ipcMain,
  screen,
  nativeTheme,
  app,
  getLocale: () => desktopPreferences.getPreferences().localeOverride ?? app.getLocale(),
  onReturnToMain: async (conversationId) => {
    const target = windowManager.getFocusedMainWindow()
      || windowManager.getMainWindows()[0]
      || await windowManager.createMainWindow();
    if (conversationId) dispatchDeepLink({ kind: "conversation", conversationId }, target);
    windowManager.focusMainWindow(target);
  },
  onExpandToSidebar: async (conversationId) => {
    const target = windowManager.getFocusedMainWindow()
      || windowManager.getMainWindows()[0]
      || await windowManager.createMainWindow();
    if (conversationId) dispatchDeepLink({ kind: "conversation", conversationId }, target);
    sendWorkbenchMenuEvent("minicode:menu:open-browser-tab", target);
    windowManager.focusMainWindow(target);
  },
  onSendToPet: async ({ conversationId, frame } = {}) => {
    if (!petManager) return;
    if (typeof petManager.openMini === "function") {
      await petManager.openMini({ conversationId, frame });
    } else if (typeof petManager.update === "function") {
      await petManager.update({ miniOpen: true, petVisible: true });
    }
  },
  onStateChanged: (state) => {
    for (const win of windowManager.getMainWindows()) {
      if (win && !win.isDestroyed?.()) {
        win.webContents.send("minicode:cuaPip:stateChanged", state);
      }
    }
  },
  logger: appendDesktopLog,
});

const regionScreenshot = createRegionScreenshotController({
  app,
  globalShortcut,
  nativeImage,
  getMainWindows: windowManager.getMainWindows,
  getFocusedMainWindow: windowManager.getFocusedMainWindow,
  createPrimaryWindow: (options) => windowManager.createMainWindow(options),
  focusMainWindow: windowManager.focusMainWindow,
  logger: appendDesktopLog,
});

ptyManager.init({
  loadPty: loadNativePty,
  sanitizedPtyEnv: utils.sanitizedPtyEnv,
  getWorktreeShellEnvironmentForCwd: (cwd) => utils.readWorktreeShellEnvironmentForCwd(cwd, {
    stateRoots: [
      process.env.MINICODE_STATE_ROOT,
      app.getPath("userData"),
      getAppRoot(),
      path.join(app.getPath("home"), ".minicode"),
    ].filter(Boolean),
    logger: appendDesktopLog,
  }),
  appendDesktopLog,
  getWindowByInstanceId: windowManager.getWindowByInstanceId,
  assertTrustedPath: security.assertTrustedPath,
  onExecSpawned: (entry) => orphanExecReaper?.registerActiveExec?.(entry),
  onExecExited: (pid) => orphanExecReaper?.unregisterActiveExec?.(pid),
});

windowManager.init({
  appendDesktopLog,
  isHttpUrl: utils.isHttpUrl,
  getRendererAdditionalArguments,
  preloadFile: PRELOAD_FILE,
  desktopIconPath: DESKTOP_ICON_PATH,
  frontendDevUrl: FRONTEND_DEV_URL,
  getAppRoot,
  isAppQuitting: () => appQuitRequested || rollbackPreparationInProgress,
  onBeforeMainWindowClose: (mainWindow, record) => {
    record.sourceUnloadRequired = vscodeWorkbenchHost.hasReadySources(mainWindow);
    if (!record.sourceUnloadRequired || !record.parentDraftsCommitted) {
      return vscodeWorkbenchHost.checkWindowClose(mainWindow, { quitting: record.quitClose && record.sourceUnloadRequired });
    }
    return Promise.resolve(vscodeWorkbenchHost.closeWindowSources(mainWindow, {
      isCurrent: () => windowManager.getWindowRecord(mainWindow) === record
        && record.parentDraftsCommitted === true && record.sourceUnloadRequired === true,
    })).then(allowed => {
      record.sourceUnloadRequired = vscodeWorkbenchHost.hasReadySources(mainWindow);
      return allowed;
    });
  },
  onPrimaryWindowClosing: () => {
    hideTabDragPreview();
  },
  onMainWindowCreated: (mainWindow, record) => {
    sandboxServices.attachOwner(mainWindow.webContents);
    attachMainWindowContextMenu(mainWindow, {
      Menu,
      clipboard,
      shell,
      getLocale: () => desktopPreferences.getPreferences().localeOverride ?? app.getLocale(),
    });
    record.dictationSenderId = mainWindow.webContents.id;
    if (!record.remoteHostId) record.runtime = getBackendRuntimeConfig();
    else installRendererCspHeaders(mainWindow.webContents.session);
    updater.registerWindow(record.windowInstanceId);
    mainWindow.on("focus", () => {
      if (typeof mainWindow.flashFrame === "function") {
        try { mainWindow.flashFrame(false); } catch { /* ignore */ }
      }
      buildApplicationMenu(mainWindow);
    });
    mainWindow.on("blur", () => hideTabDragPreview(mainWindow));
    mainWindow.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        hideTabDragPreview(mainWindow);
        dictationHotkeys.releaseWindow(record.dictationSenderId);
      }
    });
    mainWindow.webContents.on("did-navigate", () => {
      taskPresence.releaseOwner(record.dictationSenderId);
      realtimeVoiceManager.releaseWindow(record.windowInstanceId);
      dictationHotkeys.releaseWindow(record.dictationSenderId);
      appshots.releaseRoute(record.dictationSenderId);
      updater.invalidateActivity(record.windowInstanceId, "activity.renderer_navigation");
      petActionBridge.release(record.windowInstanceId);
    });
    mainWindow.webContents.on("render-process-gone", () => {
      taskPresence.releaseOwner(record.dictationSenderId);
      realtimeVoiceManager.releaseWindow(record.windowInstanceId);
      dictationHotkeys.releaseWindow(record.dictationSenderId);
      appshots.releaseRoute(record.dictationSenderId);
      updater.invalidateActivity(record.windowInstanceId, "activity.renderer_gone");
      petActionBridge.release(record.windowInstanceId);
      windowManager.setUnsentReviewComments(mainWindow, { count: 0 });
      hideTabDragPreview(mainWindow);
    });
  },
  onMainWindowClosed: (_mainWindow, record) => {
    void vscodeWorkbenchHost.dispose(_mainWindow);
    hideTabDragPreview(_mainWindow);
    windowManager.closePresentationSlideshowsForOwner?.(_mainWindow);
    if (typeof codexAppPipe !== "undefined" && typeof codexAppPipe?.cancelRelaysForWindow === "function") {
      codexAppPipe.cancelRelaysForWindow(record.windowInstanceId);
    }
    taskPresence.releaseOwner(record.dictationSenderId);
    updater.unregisterWindow(record.windowInstanceId);
    petManager?.releaseActivity(record.windowInstanceId);
    petActionBridge.release(record.windowInstanceId);
    dictationHotkeys.releaseWindow(record.dictationSenderId);
    appshots.releaseWindow(record.dictationSenderId);
    void releaseWindowResources(record);
    if (typeof pendingDeepLinksByWindow !== "undefined") {
      const orphanedDeepLinks = pendingDeepLinksByWindow.get(record.windowInstanceId);
      if (orphanedDeepLinks?.length) {
        pendingDeepLinksByWindow.delete(record.windowInstanceId);
        for (const entry of orphanedDeepLinks) {
          // Do not re-queue window-bound transferred WebContentsView deep links after the
          // destination window closes and destroys that view.
          if (entry?.target?.kind === "browser" && entry.target.viewId) continue;
          entry.windowInstanceId = null;
          unassignedPendingDeepLinks.push(entry);
        }
      }
    }
    if (appQuitRequested && _mainWindow === quitCodeWindow) {
      // This owner has passed both the parent draft and native source barriers.
      app.quit();
    } else if ((appQuitRequested || process.platform !== "darwin") && windowManager.getMainWindows().length === 0 && windowManager.getAuxiliaryWindows().length === 0) {
      dictationSetup.dispose();
      app.quit();
    }
  },
  onMainWindowCloseCancelled: mainWindow => {
    quitCodeWindow = null;
    appQuitRequested = false;
    quitCleanupStarted = false;
    windowManager.resetAppQuitting?.();
    dictationSetup.cancelClose();
    miniQuickChat.cancelClose();
    backendSidecar.resetStopRequested();
    void Promise.resolve(vscodeWorkbenchHost.restoreAfterCloseCancelled(mainWindow))
      .catch(error => appendDesktopLog(`[desktop] Code workspace recovery after close cancellation failed: ${error.message}`));
  },
  onMainWindowUnloadPrevented: mainWindow => {
    void Promise.resolve(vscodeWorkbenchHost.restoreAfterCloseCancelled(mainWindow))
      .catch(error => appendDesktopLog(`[desktop] Code workspace recovery after parent unload prevention failed: ${error.message}`));
  },
  onDiagnosticIncident: recordDiagnosticIncident,
});

const nativeBrowserProxy = createNativeBrowserProxy({
  executionId: "embedded-browser",
  logger: appendDesktopLog,
});

embeddedBrowserManager.init({
  appendDesktopLog,
  pageSnapshotsFile: path.join(app.getPath("userData"), "browser-page-snapshots.json"),
  getLocale: () => desktopPreferences.getPreferences().localeOverride ?? app.getLocale(),
  getShortcutPreferences: desktopPreferences.getPreferences,
  getWindowMenuState: win => applicationMenuStates.get(win),
  getWindowByInstanceId: windowManager.getWindowByInstanceId,
  getMainWindows: windowManager.getMainWindows,
  getManagedBlockedHosts: () => readManagedBlockedHosts(),
  nativeBrowserProxy,
  assessBrowserNavigationPolicy: cdpBridge.assessBrowserNavigationPolicy,
  browserHistory,
  browserPersonalData,
  onDeepLink: (url, win) => dispatchDeepLink(url, win),
  onOpenLinkInNewWindow: (ownerEntry, linkURL) => {
    const popup = new BrowserWindow({
      width: 1120,
      height: 760,
      show: true,
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        preload: path.join(__dirname, "browser-password-preload.js"),
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        allowRunningInsecureContent: false,
        plugins: false,
        partition: "persist:minicode-browser",
      },
    });
    embeddedBrowserManager.registerStandaloneBrowserWindow(popup, ownerEntry, linkURL);
    popup.webContents.setWindowOpenHandler(({ url }) => (
      embeddedBrowserManager.isAllowedNavigationUrl(url) ? { action: "allow" } : { action: "deny" }
    ));
    void popup.loadURL(linkURL).catch(error => {
      appendDesktopLog(`[desktop] open link in new window navigation failed: ${error?.message || error}`);
    });
  },
  onMenuStateChanged: (window) => {
    if (window === windowManager.getFocusedMainWindow()) buildApplicationMenu(window);
  },
  onAgentFramePreview: (frame) => {
    cuaPipWindow.pushFrame({ ...frame, autoShow: frame?.autoShow !== false });
  },
});

embeddedBrowserBridge.init({
  manager: embeddedBrowserManager,
  voiceManager: realtimeVoiceManager,
  getWindowRecordByInstanceId: windowManager.getWindowRecordByInstanceId,
  getMiniQuickChatWindowRecordByInstanceId: id => windowManager.getAuxiliaryWindowRecordByInstanceId(id, "mini-quick-chat"),
  token: EMBEDDED_BROWSER_TOKEN,
  endpoint: MANAGE_BACKEND ? "" : process.env.MINICODE_EMBEDDED_BROWSER_ENDPOINT,
  appendDesktopLog,
});

function readLocalHistoryCompressionFromSettingsFiles() {
  const candidates = [
    process.env.MINICODE_STATE_ROOT ? path.join(process.env.MINICODE_STATE_ROOT, "settings.json") : "",
    path.join(app.getPath("userData"), "settings.json"),
    path.join(getAppRoot(), "settings.json"),
    path.join(app.getPath("home"), ".minicode", "settings.json"),
  ].filter(Boolean);
  for (const filePath of [...new Set(candidates)]) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const features = parsed && typeof parsed === "object" ? parsed.features : null;
      if (features && typeof features === "object" && typeof features.local_thread_store_compression === "boolean") {
        return { enabled: features.local_thread_store_compression, locked: false, source: "user" };
      }
    } catch {
      // Ignore unreadable settings files and try next candidate.
    }
  }
  return { enabled: false, locked: false, source: "default" };
}

async function readLocalHistoryCompressionFeature() {
  if (resolvedApiBaseUrl) {
    try {
      const response = await fetch(`${resolvedApiBaseUrl}/api/settings/general/local-history-compression`, {
        method: "GET",
        headers: { "X-MiniCode-Token": RUNTIME_TOKEN },
      });
      if (response.ok) {
        const payload = await response.json();
        if (payload && typeof payload.enabled === "boolean") {
          return {
            enabled: payload.enabled,
            locked: Boolean(payload.locked),
            source: typeof payload.source === "string" ? payload.source : "default",
          };
        }
      } else if (response.status === 404) {
        const fallback = await fetch(`${resolvedApiBaseUrl}/api/settings/feature-flags`, {
          method: "GET",
          headers: { "X-MiniCode-Token": RUNTIME_TOKEN },
        });
        if (fallback.ok) {
          const payload = await fallback.json();
          const entry = payload?.effective?.local_thread_store_compression;
          if (entry && typeof entry.enabled === "boolean") {
            return { enabled: entry.enabled, locked: false, source: "effective" };
          }
        }
      }
    } catch {
      // Fall back to local settings.json when backend is starting up.
    }
  }
  return readLocalHistoryCompressionFromSettingsFiles();
}

async function writeLocalHistoryCompressionFeature(enabled) {
  if (!resolvedApiBaseUrl) {
    throw new Error("Backend settings endpoint is unavailable.");
  }
  const desired = Boolean(enabled);
  const response = await fetch(`${resolvedApiBaseUrl}/api/settings/general/local-history-compression`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-MiniCode-Token": RUNTIME_TOKEN },
    body: JSON.stringify({ enabled: desired }),
  });
  if (response.ok) {
    const payload = await response.json();
    return {
      enabled: typeof payload?.enabled === "boolean" ? payload.enabled : desired,
      locked: Boolean(payload?.locked),
      source: typeof payload?.source === "string" ? payload.source : "user",
    };
  }
  if (response.status === 404) {
    const fallback = await fetch(`${resolvedApiBaseUrl}/api/settings/feature-flags`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-MiniCode-Token": RUNTIME_TOKEN },
      body: JSON.stringify({ flags: { local_thread_store_compression: desired } }),
    });
    if (fallback.ok) {
      const payload = await fallback.json();
      const entry = payload?.effective?.local_thread_store_compression;
      return {
        enabled: typeof entry?.enabled === "boolean" ? entry.enabled : desired,
        locked: false,
        source: "user",
      };
    }
    const text = await fallback.text().catch(() => "");
    throw new Error(text || `Failed to update features.local_thread_store_compression (HTTP ${fallback.status}).`);
  }
  const text = await response.text().catch(() => "");
  let detail = text;
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed?.detail === "string" && parsed.detail.trim()) detail = parsed.detail.trim();
  } catch {}
  throw new Error(detail || `Failed to update features.local_thread_store_compression (HTTP ${response.status}).`);
}

ipcHandlers.init({
  vscodeWorkbenchHost,
  getWindowMenuState: win => applicationMenuStates.get(win),
  getAccessInputs: () => desktopAccessInputs?.inputs ?? null,
  readGuidedDiagnosticsStatus: () => desktopAccessInputs?.readGuidedDiagnosticsStatus(),
  getThreadReadState: () => desktopThreadReadState,
  appshots,
  miniQuickChat,
  artifactSessionHost,
  codexAppPipe,
  openPresentationSlideshowWindow: windowManager.openPresentationSlideshowWindow,
  syncPresentationSlideshow: windowManager.syncPresentationSlideshow,
  closePresentationSlideshow: windowManager.closePresentationSlideshow,
  getPresentationSlideshowState: windowManager.getPresentationSlideshowState,
  getAuxiliaryWindowForSender: windowManager.getAuxiliaryWindowForSender,
  getPreferenceWindows: () => [...windowManager.getMainWindows(), ...windowManager.getAuxiliaryWindows()],
  realtimeVoiceManager,
  realtimeVoiceHotkey,
  dictationHotkeys,
  dictationSetup,
  dictationPlaybackDucker,
  getBackendRuntimeConfig,
  getPendingBackendLaunch: backendSidecar.getPendingBackendLaunch,
  browserPersonalData,
  getMcpAppSandbox: () => mcpAppSandbox,
  getVisualizationSandbox: () => sandboxServices.visualizations,
  getPetManager: async () => { await petInitialization; return petManager; },
  refreshPets: async () => {
    petInitialization = petManager.initialize();
    const state = await petInitialization;
    for (const window of windowManager.getMainWindows()) window.webContents.send("minicode:pets:refreshed");
    return state;
  },
  completePetAction: (ownerId, result) => petActionBridge.complete(ownerId, result),
  getRemoteDesktop,
  desktopPreferences,
  aboutWindow,
  taskManager,
  traceController,
  cuaPipWindow,
  regionScreenshot,
  onStartupScreenDismissed: () => appendDesktopLog("[desktop] startup screen dismissed by renderer"),
  dockIcon,
  taskPresence,
  onLocaleChanged: () => { buildApplicationMenu(); syncDockMenu(); taskPresence.syncPreferences(); dictationSetup.syncLocale(); petManager?.syncLocale?.(); },
  getGeneralMaintenance: () => generalMaintenance,
  readLocalHistoryCompressionFeature,
  writeLocalHistoryCompressionFeature,
  updateTabDragPreview,
  getKeyboardLayoutInfo,
  setUnsentReviewComments: windowManager.setUnsentReviewComments,
  popoutWindow,
  browserHistory,
  browserBookmarks,
  threadCatalogStore,
  getMainWindows: windowManager.getMainWindows,
  browserProfileImport: createBrowserProfileImporter({
    history: browserHistory,
    bookmarks: browserBookmarks,
    isImportAllowed: () => isExternalBrowserImportAllowed({
      env: process.env,
      preferences: desktopPreferences.getPreferences(),
    }),
    getChromeHistoryDecision: () => embeddedBrowserManager.getChromeHistoryDecision(),
  }),
  createNewWindow: windowManager.createNewWindow,
  focusMainWindow: windowManager.focusMainWindow,
  focusSourceWindow: windowManager.focusSourceWindow,
  getWindowByInstanceId: windowManager.getWindowByInstanceId,
  requestCloseWindow: windowManager.requestCloseWindow,
  setWindowTitle: windowManager.setWindowTitle,
  returnPopoutToMain: (win, payload = {}) => popoutWindow.returnToMain({
    sourceWindow: win,
    conversationId: payload?.conversationId || null,
    dispatchToMain: (targetWin, target) => dispatchDeepLink(target, targetWin),
  }),
  popupApplicationMenu: async (key, window) => {
    buildApplicationMenu(window);
    await popupApplicationMenu(Menu.getApplicationMenu(), key, window);
    if (vscodeWorkbenchHost.getInputSurface(window) === "workbench") vscodeWorkbenchHost.focus(window);
    else if (!window.isDestroyed()) window.webContents.focus();
  },
  setApplicationMenuState,
  executeApplicationMenuAction,
  setupWindowsSandbox: () => setupWindowsSandbox({
    scriptPath: app.isPackaged
      ? path.join(process.resourcesPath, "windows-sandbox", "setup-desktop-user-sandbox.ps1")
      : path.join(__dirname, "scripts", "setup-desktop-user-sandbox.ps1"),
    apiBaseUrl: resolvedApiBaseUrl,
    runtimeToken: RUNTIME_TOKEN,
    shellProcessId: process.pid,
    powershellCommand: process.platform === "win32"
      ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "",
  }),
  getWindowForSender: windowManager.getWindowForSender,
  getWindowState: windowManager.getWindowState,
  getWindowRecord: windowManager.getWindowRecord,
  captureUnloadIntent: windowManager.captureUnloadIntent,
  cancelUnload: windowManager.cancelUnload,
  resumeUnload: windowManager.resumeUnload,
  getStartupFailureWindow: () => startupFailureWindow,
  forceQuitFromRecovery: () => {
    dictationSetup.dispose();
    if (desktopCleanupFailed || quitCleanupStarted) {
      quitCleanupComplete = true;
      if (typeof app.exit === "function") app.exit(0);
      else app.quit();
      return;
    }
    app.quit();
  },
  showDesktopNotification,
  hideDesktopNotifications,
  getNotificationPermissionStatus,
  openNotificationSettings,
  dispatchDeepLink,
  acknowledgeDeepLink,
  getPendingDeepLink,
  getPendingDeepLinks,
  attemptAppStartup,
  get startupFailureState() { return startupFailureState; },
  getDesktopLogPath: utils.getDesktopLogPath,
  appendDesktopLog,
  exportDesktopDiagnostics,
  revealDiagnosticArchive,
  discoverChromeCdp: cdpBridge.discoverChromeCdp,
  assessBrowserNavigationPolicy: cdpBridge.assessBrowserNavigationPolicy,
  captureChromeTargetScreenshot: cdpBridge.captureChromeTargetScreenshot,
  navigateChromeTarget: cdpBridge.navigateChromeTarget,
  clickChromeTarget: cdpBridge.clickChromeTarget,
  typeIntoChromeTarget: cdpBridge.typeIntoChromeTarget,
  embeddedBrowserManager,
  chromiumBrowserService,
  ptyManager,
  updater,
  installUpdateWithConfirmation,
  getRuntimeConfig: getWindowRuntimeConfig,
  getLastPickedWorkspaceRoot: () => lastPickedWorkspaceRoot,
  setLastPickedWorkspaceRoot: (v) => { lastPickedWorkspaceRoot = v; },
});

// ---------------------------------------------------------------------------
// App startup orchestration
// ---------------------------------------------------------------------------

async function attemptAppStartup(source = "startup") {
  if (rollbackPreparationInProgress) return false;
  if (startupRetryInFlight) return false;

  startupRetryInFlight = true;
  appendDesktopLog(`[desktop] startup attempt (${source})`);
  let mainWindowReady = null;
  try {
    if (desktopCleanupFailed) await drainDesktopResources();
    backendSidecar.resetStopRequested();
    const externalContract = MANAGE_BACKEND ? null : externalBackendHostContract();
    // Desktop WebSocket admission proves its window binding through this
    // native endpoint before the backend can publish a connected session.
    if (typeof emitStartupProgress === "function") emitStartupProgress("bridge", 0.2, "Starting desktop bridge");
    process.env.MINICODE_EMBEDDED_BROWSER_ENDPOINT = await embeddedBrowserBridge.start();
    process.env.MINICODE_EMBEDDED_BROWSER_TOKEN = EMBEDDED_BROWSER_TOKEN;
    if (typeof artifactSessionHost !== "undefined" && typeof artifactSessionHost?.start === "function") {
      try {
        await artifactSessionHost.start();
      } catch (err) {
        appendDesktopLog(`[artifact-session-host] startup deferred: ${err?.message || err}`);
      }
    }
    if (typeof codexAppPipe !== "undefined" && typeof codexAppPipe?.start === "function") {
      try {
        await codexAppPipe.start();
      } catch (err) {
        appendDesktopLog(`[codex-app-pipe] startup deferred: ${err?.message || err}`);
      }
    }
    if (typeof emitStartupProgress === "function") emitStartupProgress("backend", 0.5, "Connecting backend runtime");
    let backendReadyPromise = null;
    if (MANAGE_BACKEND) {
      // Lock the backend port first so the concurrently warming renderer binds
      // to the final runtime port without triggering a dynamic-port reload.
      const preResolvedRuntime = typeof resolveBackendRuntime === "function"
        ? await resolveBackendRuntime()
        : null;
      backendReadyPromise = preResolvedRuntime
        ? launchManagedBackend(preResolvedRuntime)
        : launchManagedBackend();
    } else {
      // External backend host: prove host-private peer identity before opening
      // any main window or initializing capture routes against the peer.
      const runtime = await resolveBackendRuntime();
      await backendSidecar.waitForBackendReady(runtime.apiBaseUrl, BACKEND_STARTUP_TIMEOUT_MS);
      await verifyExternalBackendHostContract(runtime.apiBaseUrl, RUNTIME_TOKEN, externalContract);
    }
    const appshotsPromise = appshots.initialize();
    if (!petManager) {
      const initialPrefs = typeof desktopPreferences !== "undefined" && typeof desktopPreferences?.getPreferences === "function"
        ? desktopPreferences.getPreferences()
        : {};
      petManager = createPetManager({
        configRoot: process.env.MINICODE_CONFIG_DIR || path.join(app.getPath("home"), ".minicode"),
        builtinAssetRoot: app.isPackaged
          ? path.join(process.resourcesPath, "frontend", "dist", "pets")
          : path.join(getAppRoot(), "frontend", "public", "pets"),
        getMainWindow: windowManager.getFocusedMainWindow,
        globalShortcut: typeof globalShortcut !== "undefined" ? globalShortcut : null,
        initialPetVisibility: initialPrefs.petVisibility,
        initialOpenAvatarOverlayShortcut: initialPrefs.openAvatarOverlayShortcut,
        onShortcutPersisted: (patch) => {
          try {
            desktopPreferences?.setPreferences?.({
              ...(Object.hasOwn(patch, "openAvatarOverlayShortcut") ? { openAvatarOverlayShortcut: patch.openAvatarOverlayShortcut } : {}),
              ...(Object.hasOwn(patch, "petVisibility") ? { petVisibility: patch.petVisibility } : {}),
            });
          } catch { /* ignore sync errors */ }
        },
        getLocale: () => desktopPreferences.getPreferences().localeOverride ?? app.getLocale(),
        onOpenSettings: async window => {
          const target = window || await windowManager.createMainWindow();
          sendWorkbenchMenuEvent("minicode:menu:open-pets-settings", target);
        },
        onOpenMain: async () => {
          const target = windowManager.getFocusedMainWindow() || await windowManager.createMainWindow();
          sendWorkbenchMenuEvent("minicode:menu:focus-composer", target);
        },
        onOpenTask: async (ownerId, conversationId) => {
          const target = windowManager.getWindowByInstanceId(ownerId) || await windowManager.createMainWindow();
          dispatchDeepLink({ kind: "conversation", conversationId }, target);
        },
        onTaskAction: (ownerId, taskId, actionId) => petActionBridge.request(ownerId, taskId, actionId),
        onTaskFollowup: (ownerId, taskId, prompt) => petActionBridge.requestFollowup(ownerId, taskId, prompt),
        onStateChanged: state => {
          for (const window of windowManager.getMainWindows()) window.webContents.send("minicode:pets:stateChanged", state);
        },
        onNotificationMutedChanged: ({ conversationId, muted }) => {
          try {
            if (typeof desktopPreferences !== "undefined") {
              if (muted) desktopPreferences?.muteThread?.(conversationId);
              else desktopPreferences?.unmuteThread?.(conversationId);
            }
            if (muted && typeof hideDesktopNotifications === "function") {
              hideDesktopNotifications({ conversationId }, null);
            }
            const mutedThreadIds = typeof desktopPreferences !== "undefined" && typeof desktopPreferences?.getMutedThreadIds === "function"
              ? desktopPreferences.getMutedThreadIds()
              : [];
            for (const window of windowManager.getMainWindows()) {
              window.webContents?.send?.("minicode:notifications:mutedThreadsChanged", mutedThreadIds);
            }
          } catch { /* ignore secondary mute sync errors */ }
        },
      });
    }
    const initializedPets = petManager;
    petInitialization = Promise.resolve(initializedPets.initialize()).then((state) => {
      if (typeof syncMutedThreadsWithPetManager === "function") {
        syncMutedThreadsWithPetManager(initializedPets);
      }
      return state;
    });
    mainWindowReady = MANAGE_BACKEND
      ? windowManager.createMainWindow({ deferShow: true, startupBackend: backendReadyPromise })
      : windowManager.createMainWindow();
    const [backendResult, appshotsResult, windowResult] = await Promise.allSettled([
      backendReadyPromise ?? Promise.resolve(),
      appshotsPromise,
      mainWindowReady,
    ]);
    if (backendResult.status === "rejected") throw backendResult.reason;
    if (appshotsResult.status === "rejected") throw appshotsResult.reason;
    if (windowResult.status === "rejected") throw windowResult.reason;
    if (MANAGE_BACKEND && typeof windowManager.revealMainWindow === "function") {
      windowManager.revealMainWindow(windowResult.value);
    }
    void petInitialization.then(async () => {
      await mainWindowReady;
      if (petManager === initializedPets) return initializedPets.restoreMini();
    }).catch(error => appendDesktopLog(`[pets] restore failed: ${error.message}`));
    generalMaintenance?.dispose();
    generalMaintenance = startGeneralMaintenance({
      getPreferences: desktopPreferences.getPreferences,
      getCompressionEnabled: async () => (await readLocalHistoryCompressionFeature()).enabled,
      onCompressionRead: desktopPreferences.syncLocalHistoryCompressionCache,
      getIdleSeconds: () => powerMonitor.getSystemIdleTime(),
      runMaintenance: async (payload, options = {}) => {
        const response = await fetch(`${resolvedApiBaseUrl}/api/settings/general/maintenance`, {
          method: "POST", headers: { "Content-Type": "application/json", "X-MiniCode-Token": RUNTIME_TOKEN },
          body: JSON.stringify(payload),
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        if (!response.ok) throw new Error(await response.text());
        return response.json();
      },
      onError: error => appendDesktopLog(`[history maintenance] ${error.message}`),
    });
    try { popoutWindow.initialize(); }
    catch (error) { dialog.showErrorBox("Popout Window shortcut", error.message); }
    if (typeof regionScreenshot !== "undefined" && typeof regionScreenshot?.initialize === "function") {
      try { regionScreenshot.initialize(); }
      catch (error) { appendDesktopLog(`[region-screenshot] initialize failed: ${error?.message || error}`); }
    }
    try { taskPresence.syncPreferences(); }
    catch (error) { appendDesktopLog(`[tray] ${error.message}`); dialog.showErrorBox("MiniCode", error.message); }
    if (typeof emitStartupProgress === "function") emitStartupProgress("ready", 1, "MiniCode Desktop ready");
    if (typeof threadCatalogStore !== "undefined" && threadCatalogStore?.syncFromLocalStorage) {
      const stateRoot = process.env.MINICODE_STATE_ROOT || app.getPath("userData");
      void threadCatalogStore.syncFromLocalStorage({
        dataRoot: stateRoot,
        hostId: "local",
        hostKind: "local",
        displayName: "Local",
      });
    }
    closeStartupFailureWindow();
    appendDesktopLog(`[desktop] startup attempt succeeded (${source})`);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendDesktopLog(`[desktop] startup attempt failed (${source}): ${message}`);
    // Create and show the recovery surface BEFORE destroying any concurrently
    // opened main window so Windows/Linux never hit a 0-window state and quit.
    await createStartupFailureWindow(
      serializeError(error, "MiniCode could not reach the backend or load the app shell."),
    );
    if (mainWindowReady) {
      const openedWindow = await Promise.resolve(mainWindowReady).catch(() => null);
      if (openedWindow && typeof openedWindow.isDestroyed === "function" && !openedWindow.isDestroyed()) {
        try { openedWindow.destroy(); } catch {}
      }
    }
    return false;
  } finally {
    startupRetryInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// App event handlers
// ---------------------------------------------------------------------------

app.on("second-instance", (_event, argv) => {
  const deepLinks = argv.filter((arg) => isLocalDeepLinkUrl(arg));
  if (deepLinks.length > 0) {
    for (const deepLink of deepLinks) dispatchDeepLink(deepLink);
  } else {
    const launchFile = extractLaunchFileTarget(argv);
    if (launchFile) dispatchDeepLink(launchFile);
  }
  windowManager.focusMainWindow(windowManager.getFocusedMainWindow());
});

app.on("open-url", (event, url) => {
  event.preventDefault();
  const normalized = platformResilience.normalizeExternalOpenUrl(url, normalizeDeepLinkTarget);
  if (normalized) dispatchDeepLink(normalized, undefined, { rawUrl: url });
});

app.on("open-file", (event, filePath) => {
  event.preventDefault();
  if (filePath) dispatchDeepLink({ kind: "file", path: filePath });
});

let quitCleanupComplete = false;
let quitCleanupStarted = false;
let appQuitRequested = false;
let quitCodeWindow = null;
let rollbackPreparationInProgress = false;

async function drainDesktopResources() {
  let threadReadStateCloseError = null;
  try {
    if (typeof updater !== "undefined" && updater?.dispose) updater.dispose();
    if (typeof aboutWindow !== "undefined" && aboutWindow?.dispose) aboutWindow.dispose();
    if (typeof taskManager !== "undefined" && taskManager?.dispose) taskManager.dispose();
    if (typeof cuaPipWindow !== "undefined" && cuaPipWindow?.dispose) cuaPipWindow.dispose();
    if (typeof regionScreenshot !== "undefined" && regionScreenshot?.dispose) regionScreenshot.dispose();
    if (typeof disposeTabDragPreview === "function") disposeTabDragPreview();
    if (typeof disposeKeyboardLayoutWatcher === "function") disposeKeyboardLayoutWatcher();
    if (typeof ipcHandlers !== "undefined" && ipcHandlers?.disposeSearchWorkers) ipcHandlers.disposeSearchWorkers();
    if (typeof ipcHandlers !== "undefined") ipcHandlers.disposeAccessInputsSubscriptions?.();
    if (typeof desktopThreadReadState !== "undefined" && desktopThreadReadState) {
      desktopThreadReadState.dispose();
      desktopThreadReadState = null;
    }
    if (typeof threadReadStateGlobalStore !== "undefined" && threadReadStateGlobalStore) {
      try { await threadReadStateGlobalStore.close(); }
      catch (error) { threadReadStateCloseError = error; }
      finally { threadReadStateGlobalStore = null; }
    }
    if (typeof desktopAccessInputs !== "undefined" && desktopAccessInputs) {
      await desktopAccessInputs.dispose();
      desktopAccessInputs = null;
    }
    dockIcon.dispose();
    popoutWindow.dispose();
    taskPresence.dispose();
    if (typeof dictationSetup !== "undefined" && dictationSetup?.dispose) dictationSetup.dispose();
    await dictationHotkeys.dispose();
    await dictationPlaybackDucker.setActive(false);
    realtimeVoiceHotkey.dispose();
    await miniQuickChat.dispose();
    await appshots.dispose();
    generalMaintenance?.dispose();
    generalMaintenance = null;
    windowManager.clearWindowStateSaveTimer();
    windowManager.persistWindowState();
    const pending = Array.from(windowCleanupTasks, ([record, task]) =>
      desktopCleanupFailed && record.cleanupError ? releaseWindowResources(record, true) : task);
    await Promise.all(pending);
    // Closed windows have already left windowManager, while their original
    // workbench process groups can still be draining. Await the host's owners.
    await vscodeWorkbenchHost.disposeAll();
    await ptyManager.killAllSessions();
    petManager?.dispose();
    petManager = null;
    petInitialization = null;
    if (remoteDesktop) await remoteDesktop.close();
    if (typeof threadCatalogStore !== "undefined" && threadCatalogStore) await threadCatalogStore.close();
    if (typeof artifactSessionHost !== "undefined" && typeof artifactSessionHost?.dispose === "function") {
      await artifactSessionHost.dispose();
    }
    windowManager.closeAllPresentationSlideshows?.();
    if (typeof codexAppPipe !== "undefined" && typeof codexAppPipe?.dispose === "function") {
      await codexAppPipe.dispose();
    }
    await backendSidecar.stopBackendSidecar();
    if (backendSidecar.getBackendProcess()) throw new Error("The backend is still running; rollback data cannot be prepared.");
    if (typeof orphanExecReaper !== "undefined" && orphanExecReaper?.clearOwnedExecs) orphanExecReaper.clearOwnedExecs();
    const bridgeStop = embeddedBrowserBridge.stop();
    try {
      embeddedBrowserManager.disposeAll();
    } finally {
      await bridgeStop;
    }
    if (threadReadStateCloseError) throw threadReadStateCloseError;
    desktopCleanupFailed = false;
  } catch (error) {
    desktopCleanupFailed = true;
    throw error;
  }
}

async function prepareAutomaticRollback() {
  rollbackPreparationInProgress = true;
  windowManager.markAppQuitting?.();
  backendSidecar.requestBackendStop();
  try {
    if (typeof dictationSetup !== "undefined" && dictationSetup?.dispose) dictationSetup.dispose();
    miniQuickChat.prepareClose();
    await closeWindowsAfterDraftCommit(windowManager.getAuxiliaryWindows(), { timeoutMs: 10_000, forceOnTimeout: true });
    await closeWindowsAfterDraftCommit(windowManager.getMainWindows(), { timeoutMs: 15_000, forceOnTimeout: false });
    await drainDesktopResources();
    const pythonCommand = app.isPackaged && process.platform === "win32"
      ? path.join(process.resourcesPath, "python-runtime", "python.exe") : PYTHON_COMMAND;
    return await updater.prepareRollbackData({ pythonCommand, backendRoot: getAppRoot(), stateRoot: app.getPath("userData") });
  } catch (error) {
    rollbackPreparationInProgress = false;
    windowManager.resetAppQuitting?.();
    if (typeof dictationSetup !== "undefined" && dictationSetup?.cancelClose) dictationSetup.cancelClose();
    miniQuickChat.cancelClose?.();
    backendSidecar.resetStopRequested?.();
    throw error;
  }
}
app.on("before-quit", (event) => {
  if (quitCleanupComplete) return;
  event.preventDefault();
  if (rollbackPreparationInProgress || quitCleanupStarted) return;
  if (!appQuitRequested && !windowManager.confirmAppQuit()) return;
  const mains = windowManager.getMainWindows();
  const windows = [...mains, ...windowManager.getAuxiliaryWindows()];
  const starting = !appQuitRequested;
  if (starting) {
    appQuitRequested = true;
    windowManager.markAppQuitting?.();
  }
  // A Code owner can veto asynchronously even after its parent saved drafts.
  // Keep the other windows and the sidecar restart timer intact until closed.
  // Repeated Quit targets that same owner even as its sources are unloading.
  if (starting || quitCodeWindow) {
    if (!mains.includes(quitCodeWindow)) {
      quitCodeWindow = mains.find(window => vscodeWorkbenchHost.hasReadySources(window)) ?? null;
    }
    if (quitCodeWindow) {
      quitCodeWindow.close();
      return;
    }
    dictationSetup.dispose();
    try { browserHistory.flushSync(); } catch (error) { appendDesktopLog(`[desktop] browser history flush failed: ${error.message}`); }
    try { browserBookmarks.flushSync(); } catch (error) { appendDesktopLog(`[desktop] browser bookmarks flush failed: ${error.message}`); }
    try { embeddedBrowserManager.persistWindowSnapshots?.(); } catch (error) { appendDesktopLog(`[desktop] browser page snapshots flush failed: ${error.message}`); }
    try { utils.flushDesktopLogSync(); } catch { /* ignore shutdown flush errors */ }
    backendSidecar.requestBackendStop();
    if (windows.length) miniQuickChat.prepareClose();
  }
  if (windows.length) {
    // Repeated quits still ask a pending Code owner to recheck its latest
    // working copies. A synchronous veto cancels the remaining closes.
    for (const window of windows) {
      if (!appQuitRequested) break;
      window.close();
    }
    return;
  }
  quitCleanupStarted = true;
  void drainDesktopResources().then(() => {
    try { utils.flushDesktopLogSync(); } catch { /* ignore shutdown flush errors */ }
    quitCleanupComplete = true;
    app.quit();
  }).catch(async (error) => {
    quitCleanupStarted = false;
    appQuitRequested = false;
    windowManager.resetAppQuitting?.();
    appendDesktopLog(`[desktop] shutdown failed: ${error.message}`);
    try {
      await createStartupFailureWindow(serializeError(error, "MiniCode could not finish shutting down its owned resources."));
    } catch (windowError) {
      appendDesktopLog(`[desktop] failed to show shutdown failure surface: ${windowError.message}`);
    }
  });
});

app.on("window-all-closed", () => {
  if (rollbackPreparationInProgress || startupRetryInFlight) return;
  if (appQuitRequested || process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", async () => {
  void dictationHotkeys.recheck().catch(error => appendDesktopLog(`[dictation] ${error.message}`));
  if (appQuitRequested) return;
  const restored = windowManager.showLastActivePrimaryWindow?.();
  if (restored) {
    const rec = windowManager.getWindowRecord?.(restored);
    if (rec?.windowInstanceId) embeddedBrowserManager.syncWindowPresentation?.(rec.windowInstanceId);
    return;
  }
  if (windowManager.getMainWindows().length === 0) {
    await attemptAppStartup("activate");
  }
});

// ---------------------------------------------------------------------------
// macOS Dock menu, global managed network policy & local app-host bridges
// ---------------------------------------------------------------------------

function syncDockMenu() {
  if (process.platform !== "darwin") return;
  if (!app?.dock || typeof app.dock.setMenu !== "function") return;
  const locale = desktopPreferences.getPreferences().localeOverride ?? app.getLocale();
  const chinese = /^zh(?:[-_](?:cn|sg|hans.*))?$/i.test(locale);
  const label = (zh, en) => (chinese ? zh : en);
  const dockMenu = Menu.buildFromTemplate([
    {
      label: label("新聊天", "New Chat"),
      click: async () => {
        const target = windowManager.getFocusedMainWindow()
          || windowManager.showLastActivePrimaryWindow?.()
          || await windowManager.createNewWindow().catch(() => null);
        if (target) {
          const rec = windowManager.getWindowRecord?.(target);
          if (rec?.windowInstanceId) embeddedBrowserManager.syncWindowPresentation?.(rec.windowInstanceId);
          sendWorkbenchMenuEvent("minicode:menu:new-chat", target);
        }
      },
    },
    {
      label: label("新建窗口", "New Window"),
      click: () => {
        if (!windowManager.getMainWindow()) { void attemptAppStartup("dock-new-window"); return; }
        void windowManager.createNewWindow().catch((error) => {
          appendDesktopLog("[desktop] dock new window failed: " + error.message);
        });
      },
    },
  ]);
  app.dock.setMenu(dockMenu);
}

function readManagedBlockedHosts() {
  return security.readManagedBlockedHosts({
    userDataDir: typeof app?.getPath === "function" ? app.getPath("userData") : "",
    env: process.env,
  });
}

const managedSessionRequestHandlers = new WeakMap();
function applyGlobalManagedSessionPolicy(createdSession) {
  if (!createdSession) return;
  try {
    createdSession.setWebsiteReportingEnabled?.(false);
  } catch {}
  // Dedicated external-egress partitions (embedded browser, MCP apps, in-memory visualization
  // sandboxes) enforce security.isManagedBlockedUrl inside their own webRequest.onBeforeRequest
  // handlers; avoid clobbering those handlers on session-created.
  if (security.isManagedNetworkSession(createdSession)) return;
  const rawStoragePath = typeof createdSession.getStoragePath === "function" ? createdSession.getStoragePath() : "";
  if (rawStoragePath === null) return;
  const storagePath = String(rawStoragePath || "");
  if (/(?:minicode-mcp-|minicode-visualization-sandbox|minicode-browser)/i.test(storagePath)) return;
  if (!createdSession.webRequest || typeof createdSession.webRequest.onBeforeRequest !== "function") {
    return;
  }
  const requestHandler = (details, callback) => {
    const blockedHosts = readManagedBlockedHosts();
    if (blockedHosts.size > 0 && security.isManagedBlockedUrl(details.url, blockedHosts)) {
      appendDesktopLog(`[desktop] managed network policy blocked ${String(details.url || "").slice(0, 200)}`);
      callback({ cancel: true });
      return;
    }
    callback({ cancel: false });
  };
  managedSessionRequestHandlers.set(createdSession, requestHandler);
  createdSession.webRequest.onBeforeRequest(requestHandler);
}

let keyboardLayoutRevision = 0;

function getKeyboardLayoutInfo() {
  const locale = desktopPreferences.getPreferences().localeOverride ?? app.getLocale?.() ?? "en-US";
  return {
    platform: process.platform,
    locale,
    layout: `${process.platform}:${locale}`,
    revision: keyboardLayoutRevision,
  };
}

function broadcastKeyboardLayoutChanged(reason = "system") {
  keyboardLayoutRevision += 1;
  const info = { ...getKeyboardLayoutInfo(), reason };
  const sig = `${info.layout}:${info.revision}`;
  if (sig === lastKeyboardLayoutSignature) return info;
  lastKeyboardLayoutSignature = sig;
  for (const win of windowManager.getMainWindows()) {
    if (win && !win.isDestroyed?.()) {
      win.webContents?.send?.("minicode:host:keyboardLayoutChanged", info);
    }
  }
  return info;
}

function startKeyboardLayoutWatcher() {
  if (process.platform === "darwin" && typeof systemPreferences?.subscribeNotification === "function" && keyboardLayoutSubscriptionId === null) {
    try {
      keyboardLayoutSubscriptionId = systemPreferences.subscribeNotification(
        "AppleSelectedInputSourcesChangedNotification",
        () => { broadcastKeyboardLayoutChanged("input-source"); },
      );
    } catch {}
  }
}

function disposeKeyboardLayoutWatcher() {
  if (keyboardLayoutSubscriptionId !== null && typeof systemPreferences?.unsubscribeNotification === "function") {
    try { systemPreferences.unsubscribeNotification(keyboardLayoutSubscriptionId); } catch {}
  }
  keyboardLayoutSubscriptionId = null;
}

app.on("session-created", (createdSession) => {
  applyGlobalManagedSessionPolicy(createdSession);
});

app.on("child-process-gone", (_event, details) => {
  const tracked = childProcessCrashTracker.record(details);
  if (tracked.audioService) {
    appendDesktopLog(`[desktop] AudioService process gone (count=${childProcessCrashTracker.getSnapshot().audioService.crashes}): reason=${tracked.payload.reason} exitCode=${tracked.payload.exitCode}`);
  }
  if (tracked.deduplicated) return;
  recordDiagnosticIncident("child-process-gone", tracked.payload);
});

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

app.whenReady().then(async () => {
  if (!singleInstanceLock) return;
  if (getRosettaTranslated()) {
    appendDesktopLog("[platform] Running under Rosetta 2 translation on Apple Silicon; native arm64 build is recommended.");
  }
  if (app.isPackaged && process.platform === "darwin") {
    const moveResult = platformResilience.maybeMoveToApplicationsWithRelaunchEvents({
      app,
      pendingEntries: unassignedPendingDeepLinks,
      logger: appendDesktopLog,
    });
    if (moveResult.status === "moved") {
      return;
    }
  }
  const appDistDir = path.dirname(windowManager.getFrontendDistFile());
  if (platformResilience.installAppProtocolHandler({ protocol, distDir: appDistDir, logger: appendDesktopLog })) {
    windowManager.setAppProtocolReady(true);
  }
  app.setAppUserModelId("MiniCode.Desktop");
  orphanExecReaper = createOrphanExecReaper({
    userDataDir: app.getPath("userData"),
    logger: appendDesktopLog,
  });
  lastOrphanReclamationSummary = orphanExecReaper.reclaimOrphanedExecs();
  applyGlobalManagedSessionPolicy(session.defaultSession);
  desktopAccessInputs = createDesktopAccessInputs({
    applicationNetwork: {
      assertAllowed(url) { if (security.isManagedBlockedUrl(url, readManagedBlockedHosts())) throw new Error("Request blocked by managed network policy"); },
      fetch: (url, options) => session.defaultSession.fetch(url, options),
    },
    cwd: getAppRoot(), desktopDir: __dirname, resourcesPath: process.resourcesPath,
    isPackaged: app.isPackaged, version: app.getVersion(),
    onRuntimeUnavailable: () => appendDesktopLog("[app-server] The source native runtime is unavailable for this build."),
  });
  try {
    threadReadStateGlobalStore = new ThreadReadStateGlobalStore({ directory: app.getPath("userData"), logger: () => appendDesktopLog("[thread-read-state] Failed to persist native global state.") });
    await threadReadStateGlobalStore.ready();
    desktopThreadReadState = createDesktopThreadReadState({ globalState: threadReadStateGlobalStore, ...desktopAccessInputs });
  } catch (error) {
    appendDesktopLog("[thread-read-state] Native global state is unavailable.");
    await threadReadStateGlobalStore?.close().catch(() => {});
    threadReadStateGlobalStore = null;
  }
  startKeyboardLayoutWatcher();
  // Load packaged login shell PATH concurrently with Electron subsystem setup
  // and updater initialization rather than serially blocking window launch.
  const loginShellEnvPromise = loadLoginShellEnvironment({
    isPackaged: app.isPackaged,
    logger: appendDesktopLog,
  }).catch(error => appendDesktopLog(`[startup-env] login shell load failed: ${error?.message || error}`));
  dockIcon.initialize();
  sandboxServices = createSandboxServices({
    session,
    ipcMain,
    logger: appendDesktopLog,
    clipboard,
    nativeImage,
    userDataDir: app.getPath("userData"),
    getManagedBlockedHosts: () => readManagedBlockedHosts(),
  });
  mcpAppSandbox = sandboxServices.mcpAppSandbox;
  installRendererCspHeaders();
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient("minicode", process.execPath, [path.resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient("minicode");
  }
  buildApplicationMenu();
  syncDockMenu();
  ipcHandlers.registerIpcHandlers();
  if (powerMonitor && typeof powerMonitor.on === "function") {
    powerMonitor.on("suspend", () => {
      windowManager.setSystemFocusSuppressed(true);
      remoteDesktop?.setSystemSuspended?.(true);
      desktopAccessInputs?.setSystemSuspended(true);
      broadcastPowerEvent("suspend");
    });
    powerMonitor.on("resume", () => {
      windowManager.setSystemFocusSuppressed(false);
      desktopAccessInputs?.setSystemSuspended(false);
      remoteDesktop?.setSystemSuspended?.(false);
      broadcastPowerEvent("resume");
    });
    powerMonitor.on("lock-screen", () => {
      windowManager.setSystemFocusSuppressed(true);
      broadcastPowerEvent("lock-screen");
    });
    powerMonitor.on("unlock-screen", () => {
      windowManager.setSystemFocusSuppressed(false);
      remoteDesktop?.retrySshAuthenticationPausedConnections?.();
      broadcastPowerEvent("unlock-screen");
    });
  }
  app.on("browser-window-focus", () => {
    remoteDesktop?.retrySshAuthenticationPausedConnections?.();
  });
  appendDesktopLog("[desktop] app ready");
  const relaunchedOpenEvents = platformResilience.consumeRelaunchOpenEvents(process.env);
  for (const filePath of relaunchedOpenEvents.filePaths) {
    dispatchDeepLink({ kind: "file", path: filePath });
  }
  for (const rawUrl of relaunchedOpenEvents.urls) {
    const normalized = platformResilience.normalizeExternalOpenUrl(rawUrl, normalizeDeepLinkTarget);
    if (normalized) dispatchDeepLink(normalized);
  }
  const initialDeepLinks = process.argv.filter(
    (arg) => typeof arg === "string" && arg.startsWith("minicode://"),
  );
  if (initialDeepLinks.length > 0) {
    for (const initialDeepLink of initialDeepLinks) dispatchDeepLink(initialDeepLink);
  } else {
    const launchFile = extractLaunchFileTarget(process.argv);
    if (launchFile) dispatchDeepLink(launchFile);
  }
  let rollbackLaunched;
  try {
    const updaterInitPromise = updater.init({
      app,
      powerMonitor,
      getMainWindows: windowManager.getMainWindows,
      getWindowRecord: windowManager.getWindowRecord,
      logger: appendDesktopLog,
      getActivePtySessions: () => ptyManager.listActiveSessions(),
      getActiveDownloadIds: embeddedBrowserManager.getActiveDownloadIds,
      getVoiceRestartBlockers: () => realtimeVoiceManager.getRestartBlockers(),
      prepareRollback: prepareAutomaticRollback,
      completeRollback: () => { rollbackPreparationInProgress = false; },
      getPreferences: desktopPreferences.getPreferences,
      onStatusChanged: () => buildApplicationMenu(),
    });
    await traceController.maybeStartPendingStartupTrace(process.argv);
    void miniQuickChat.registerGlobalHotkeyAsync(desktopPreferences.getPreferences().miniQuickChatHotkey)
      .catch(error => appendDesktopLog(`[mini-quick-chat] async hotkey registration failed: ${error?.message || error}`));
    void realtimeVoiceHotkey.registerGlobalHotkeyAsync(desktopPreferences.getPreferences().realtimeVoiceHotkey || null)
      .catch(error => appendDesktopLog(`[realtime-voice] async hotkey registration failed: ${error?.message || error}`));
    [rollbackLaunched] = await Promise.all([updaterInitPromise, loginShellEnvPromise]);
  } catch (error) {
    await createStartupFailureWindow(serializeError(error, "MiniCode could not safely prepare the previous version. Current user content was preserved."));
    return;
  }
  if (rollbackLaunched) return;
  const startupSucceeded = await attemptAppStartup("when-ready");
  if (startupSucceeded) updater.markHealthy();
  if (traceController.getState().startupTraceActive && traceController.getState().state === "recording") {
    void traceController.stopRecording({ autoFinalize: true, reveal: true });
  }
});
