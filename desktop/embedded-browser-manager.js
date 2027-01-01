"use strict";

const { BrowserWindow, WebContentsView, app, clipboard, dialog, ipcMain, session, shell, Menu } = require("electron");
const net = require("node:net");
const { EventEmitter } = require("node:events");
const { pipeline } = require("node:stream/promises");
const dns = require("node:dns").promises;
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { platform } = require("node:process");
const { atomicWriteTextSync } = require("./utils");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { isWithinTrustedWorkspace } = require("./security");
const { attachGuestAutofill, captureGuestOwner } = require("./browser-autofill");
const { permissionDocument, browserUseDecision, browserUseState, updateBrowserUsePermissions, readBrowserUseRequirements } = require("./browser-use-permissions");
const { rawCdpSubjectUrls } = require("./browser-cdp-policy");
const {
  webMcpExpression,
  DEFAULT_WEBMCP_MAX_TOOLS,
  DEFAULT_WEBMCP_MAX_TOTAL_DESCRIPTOR_BYTES,
  DEFAULT_WEBMCP_MAX_REGISTRATION_CHANGES,
  normalizeWebMcpLimits,
  createWebMcpPageState,
  computeWebMcpDescriptorBytes,
  canonicalWebMcpToolsFingerprint,
  createWebMcpDisabledError,
} = require("./browser-webmcp");
const { canonicalJson, publicBrowserCommand } = require("./browser-command-capture");
const { browserNumberShortcut, matchesBrowserShortcut } = require("./browser-shortcuts");
const { createCommentPreviews } = require("./browser-comment-preview");
const commentPreviews = createCommentPreviews(BrowserWindow);
const { createCommentAdjustments, rememberTarget } = require("./browser-annotation-adjustments");
const { createAnnotationToolbars } = require("./browser-annotation-toolbar");
const annotationToolbars = createAnnotationToolbars(WebContentsView, session, () => app?.isPackaged
  ? path.join(process.resourcesPath, "frontend", "dist")
  : path.dirname(process.env.MINICODE_FRONTEND_DIST_FILE || path.resolve(__dirname, "../frontend/dist/index.html")));
const { isConnectorOAuthCallbackUrl } = require("./deep-link");
const {
  normalizeHostnameForPolicy: normalizeNetworkHost,
  isLocalOrUnspecifiedLoopbackHost: isLoopbackHost,
  isLoopbackHost: isExplicitLoopbackHost,
  isAlwaysBlockedNonLoopbackHost,
  isAlwaysBlockedHost,
  isPrivateNetworkHost,
  isPrivateOrLinkLocalHost,
  isManagedBlockedUrl,
  readManagedBlockedHosts,
  markManagedNetworkSession,
} = require("./managed-network-policy");
const {
  DEFAULT_DETACHED_LIVE_TAB_BUDGET,
  WORKING_SET_SELECTED_PROTECTION_MS,
  sanitizeNavigationEntries,
  capturePageSnapshot,
  buildRestoredSnapshotSummary,
  restoreNavigationHistoryToWebContents,
  BrowserPageSnapshotStore,
  BrowserTabBudgetController,
  computeEntrySessionState,
  generateBrowserStorageId,
} = require("./browser-tab-lifecycle");

const DEFAULT_PARTITION = "persist:minicode-browser";
const GUEST_WEB_PREFERENCES = {
  contextIsolation: true, preload: path.join(__dirname, "browser-password-preload.js"),
  nodeIntegration: false, sandbox: true, partition: DEFAULT_PARTITION, spellcheck: true,
  allowRunningInsecureContent: true,
};
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,96}$/;
const CONTROL_DEFAULT_MAX_CHARS = 20_000;
const CONTROL_MAX_CHARS = 200_000;
const API_IMAGE_MAX_BASE64_SIZE = 5 * 1024 * 1024;
const OCCLUSION_CAPTURE_TIMEOUT_MS = 250;
// The first GPU readback can outlive the native window's presentation budget.
// Keep only the in-flight promise, never a cached page image or a live view.
const COLD_OCCLUSION_READBACK_GRACE_MS = 1000;
const occlusionReadyContents = new WeakSet();

let getWindowByInstanceId = () => null;
let getMainWindows = () => [];
let getLocale = () => app.getLocale();
let onDeepLink = null;
let onOpenLinkInNewWindow = null;
let getShortcutPreferences = require("./preferences").getPreferences;
let getWindowMenuState = () => null;
let appendDesktopLog = () => {};
let onMenuStateChanged = () => {};
let assessBrowserNavigationPolicy = null;
let getBrowserUseRequirements = () => readBrowserUseRequirements();
let getWebMcpLimits = null;
let isOwnedPreviewUrl = () => false;
let lookupHostAddresses = (host) => dns.lookup(host, { all: true, verbatim: true });
let getManagedBlockedHosts = () => readManagedBlockedHosts({
  userDataDir: typeof app?.getPath === "function" ? app.getPath("userData") : "",
});
let nativeBrowserProxy = null;
const DEFAULT_DRAGGED_IMAGE_FETCH_TIMEOUT_MS = 10_000;
let draggedImageFetchTimeoutMs = DEFAULT_DRAGGED_IMAGE_FETCH_TIMEOUT_MS;
let views = new Map();
const standaloneWindowEntries = new Map();
const activeViewIds = new Map();
const pendingNavigations = new Map();
let initialPersistenceWindowInstanceId = null;
let onTabBudgetEvent = () => {};
const pageSnapshotStore = new BrowserPageSnapshotStore({
  logger: (...args) => appendDesktopLog(...args),
});
const tabBudgetController = new BrowserTabBudgetController({
  budget: DEFAULT_DETACHED_LIVE_TAB_BUDGET,
  workingSetProtectionMs: WORKING_SET_SELECTED_PROTECTION_MS,
  getWindowEntries: (windowInstanceId) => Array.from(views.values()).filter(e => e.windowInstanceId === windowInstanceId),
  getActiveTabForWindow: (windowInstanceId) => {
    const tabId = activeViewIds.get(windowInstanceId) ?? null;
    const entry = tabId ? views.get(viewKey(windowInstanceId, tabId)) : null;
    return { conversationId: entry?.conversationId ?? null, tabId };
  },
  hasActiveDownload: (entry) => (
    Boolean(entry) && Array.isArray(downloadRecords) && downloadRecords.some(rec => (
      rec.state === "progressing"
      && downloadItems.has(rec.id)
      && rec.tabId === entry.id
      && rec.windowInstanceId === entry.windowInstanceId
    ))
  ),
  isNavigationPending: (entry) => Boolean(entry && pendingNavigations.has(entry.key)),
  onSuspendCandidate: (windowInstanceId, entry) => {
    suspendDetachedEntry(windowInstanceId, entry);
  },
  onBudgetEvent: (event) => {
    try { onTabBudgetEvent(event); } catch {}
  },
});
const configuredSessions = new WeakSet();
const sessionNativeProxyAttach = new WeakMap();
const NATIVE_PROXY_READY_TIMEOUT_MS = 1500;
const cookieTrackedSessions = new WeakSet();
let extensionsRestoredSessions = new WeakSet();
const entriesByWebContentsId = new Map();
const navigationMenus = new WeakMap();
const manualLoopbackHistory = new WeakMap();
const activeDraggedImagesByOwnerWebContentsId = new Map();
const MAX_DRAGGED_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TRACKED_COOKIE_TIMESTAMPS = 4000;
const SITE_PERMISSIONS = new Set(["clipboard-read", "geolocation", "media", "notifications"]);
const SITE_CATEGORIES = [
  { id: "camera", group: "permissions", defaultSetting: "ask", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "microphone", group: "permissions", defaultSetting: "ask", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "geolocation", group: "permissions", defaultSetting: "ask", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "notifications", group: "permissions", defaultSetting: "ask", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "clipboard-read", group: "permissions", defaultSetting: "ask", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "localNetwork", group: "permissions", defaultSetting: "ask", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "loopbackNetwork", group: "additionalPermissions", defaultSetting: "ask", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "automaticDownloads", group: "additionalPermissions", defaultSetting: "ask", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "usb", group: "additionalPermissions", defaultSetting: "ask", allowedSettings: ["ask", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "javascript", group: "content", defaultSetting: "allow", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "images", group: "content", defaultSetting: "allow", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "popups", group: "content", defaultSetting: "block", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "sound", group: "content", defaultSetting: "allow", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "cookies", group: "content", defaultSetting: "block", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "ads", group: "additionalContent", defaultSetting: "block", allowedSettings: ["allow", "block"], defaultSettings: ["block", "allow"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "backgroundSync", group: "additionalContent", defaultSetting: "allow", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "embeddedContent", group: "additionalContent", defaultSetting: "allow", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "handlers", group: "additionalContent", defaultSetting: "ask", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "pdfDocuments", group: "additionalContent", defaultSetting: "open-in-browser", allowedSettings: ["open-in-browser", "download"], defaultSettings: ["open-in-browser", "download"], supportsDefaultChoice: true, supportsSiteExceptions: false, prefKey: "plugins.always_open_pdf_externally" },
  { id: "insecureContent", group: "additionalContent", defaultSetting: "block", allowedSettings: ["allow", "block"], defaultSettings: ["block"], supportsDefaultChoice: false, supportsSiteExceptions: true },
  { id: "mediaKeySystem", group: "additionalContent", defaultSetting: "allow", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
];
const LEGACY_SITE_CATEGORIES = { media: ["camera", "microphone"], geolocation: ["geolocation"], notifications: ["notifications"], "clipboard-read": ["clipboard-read"] };
const sessionDeviceGrants = new Map();
let browserSettingsPath = "";
let browserSettingsLoaded = false;
let sitePolicyMeta = {
  originUpdatedAt: {},
  permissionUpdatedAt: {},
  defaultsUpdatedAt: {},
  deviceGrantedAt: {},
  cookieUpdatedAt: {},
  originFirstSeenAt: {},
  storageTrackingSince: 0,
};
let sitePolicyMetaLoaded = false;
let sitePolicyMetaSaveTimer = null;
let browserGuestMode = false;
const DEFAULT_BROWSER_SETTINGS = { downloadDirectory: null, promptForDownloadLocation: false,
  browserEnabled: true, deviceToolbarAlwaysOnNewTabs: false, sitePermissions: {} };
let browserSettings = { ...DEFAULT_BROWSER_SETTINGS };
const browserUseSessionGrants = new Map();
let browserUsePolicyRevision = 0;
let nextBrowserControlGeneration = 0;
const browserAgentControlOwners = new Map();
const pendingCursorArrivals = new Map();
let onAgentFramePreview = null;
let browserHistory = null;
let downloadRecords = null;
const downloadItems = new Map();
let browserPersonalData = null;

const browserText = (english, chinese) => /^zh(?:[-_](?:cn|sg|hans.*))?$/i.test(getLocale()) ? chinese : english;
const PERMISSION_LABELS = { camera: ["camera", "摄像头"], microphone: ["microphone", "麦克风"], geolocation: ["location", "位置"],
  notifications: ["notifications", "通知"], "clipboard-read": ["clipboard", "剪贴板"], localNetwork: ["local network", "本地网络"],
  loopbackNetwork: ["apps on this device", "设备上的应用"], automaticDownloads: ["automatic downloads", "自动下载多个文件"],
  handlers: ["protocol handlers", "协议处理程序"], mediaKeySystem: ["protected content IDs", "受保护内容 ID"], usb: ["USB devices", "USB 设备"] };
const getActiveDownloadIds = () => [...downloadItems.keys()];
const MAX_DOWNLOAD_RECORDS = 200;
const DOWNLOAD_PROGRESS_BROADCAST_MS = 120;
const DOWNLOAD_EXISTS_TTL_MS = 5_000;
const downloadFileExistsCache = new Map();
let lastDownloadBroadcastAt = 0;
let downloadBroadcastTimer = null;

function downloadsPath() { return path.join(path.dirname(settingsPath()), "browser-downloads.json"); }
function cachedFileExists(filePath, fallback = true) {
  if (!filePath || typeof filePath !== "string") return false;
  const cached = downloadFileExistsCache.get(filePath);
  if (cached) return cached.exists;
  return fallback;
}
function refreshDownloadFileExistsAsync(records = downloadRecords, { publishOnChange = true } = {}) {
  if (!Array.isArray(records) || records.length === 0) return Promise.resolve(false);
  const now = Date.now();
  const stale = [];
  for (const record of records) {
    if (!record?.path || typeof record.path !== "string") continue;
    const cached = downloadFileExistsCache.get(record.path);
    if (!cached || now - cached.checkedAt >= DOWNLOAD_EXISTS_TTL_MS) {
      const priorExists = cached ? cached.exists : (record.state !== "cancelled");
      stale.push({ filePath: record.path, priorExists });
    }
  }
  if (stale.length === 0) return Promise.resolve(false);
  return Promise.all(stale.map(async ({ filePath, priorExists }) => {
    let nextExists = false;
    try {
      await fs.promises.access(filePath);
      nextExists = true;
    } catch {
      nextExists = false;
    }
    downloadFileExistsCache.set(filePath, { exists: nextExists, checkedAt: Date.now() });
    return nextExists !== priorExists;
  })).then((changes) => {
    const changed = changes.some(Boolean);
    if (changed && publishOnChange && downloadRecords !== null) {
      publishDownloads();
    }
    return changed;
  });
}
function pruneDownloadFileExistsCache(retainedRecords) {
  const retainedPaths = new Set(
    (Array.isArray(retainedRecords) ? retainedRecords : [])
      .map(rec => rec?.path)
      .filter(p => typeof p === "string" && p.length > 0),
  );
  for (const cachedPath of Array.from(downloadFileExistsCache.keys())) {
    if (!retainedPaths.has(cachedPath)) {
      downloadFileExistsCache.delete(cachedPath);
    }
  }
}
function trimDownloadRecords(records = downloadRecords) {
  if (!Array.isArray(records) || records.length <= MAX_DOWNLOAD_RECORDS) return records;
  const active = [];
  const inactive = [];
  for (const rec of records) {
    if (downloadItems.has(rec.id)) active.push(rec);
    else inactive.push(rec);
  }
  const keepInactive = Math.max(0, MAX_DOWNLOAD_RECORDS - active.length);
  const retained = [...active, ...inactive.slice(0, keepInactive)];
  pruneDownloadFileExistsCache(retained);
  return retained;
}
function formatDownloadRecord(record) {
  const item = downloadItems.get(record.id);
  const paused = item ? Boolean(item.isPaused?.()) : false;
  const exists = cachedFileExists(record.path, record.state !== "cancelled");
  return {
    ...record,
    savePath: record.path,
    mimeType: typeof record.mimeType === "string" ? record.mimeType : "",
    speedBytesPerSec: Number.isFinite(Number(record.speedBytesPerSec)) ? Number(record.speedBytesPerSec) : 0,
    remainingMs: Number.isFinite(Number(record.remainingMs)) ? Number(record.remainingMs) : null,
    completedAt: Number.isFinite(Number(record.completedAt)) ? Number(record.completedAt) : null,
    updatedAt: Number.isFinite(Number(record.updatedAt)) ? Number(record.updatedAt) : Number(record.startedAt || 0),
    unacknowledged: Boolean(record.unacknowledged),
    canPause: Boolean(item && record.state === "progressing" && !paused),
    canResume: Boolean(item && (paused || record.state === "interrupted") && item.canResume?.()),
    canCancel: Boolean(item),
    fileExists: exists,
    exists,
  };
}
function listDownloads() {
  if (downloadRecords === null) {
    downloadRecords = fs.existsSync(downloadsPath()) ? JSON.parse(fs.readFileSync(downloadsPath(), "utf8")) : [];
    // Persisted entries have no DownloadItem after the owning app exited.
    downloadRecords = downloadRecords.map(record => ["progressing", "paused"].includes(record.state)
      ? { ...record, state: "interrupted", speedBytesPerSec: 0, remainingMs: null } : record);
    downloadRecords = trimDownloadRecords(downloadRecords);
    void refreshDownloadFileExistsAsync(downloadRecords);
  }
  return downloadRecords.map(formatDownloadRecord);
}
function saveDownloads(records = downloadRecords) {
  const bounded = trimDownloadRecords(records);
  atomicWriteTextSync(downloadsPath(), JSON.stringify(bounded));
  if (records === downloadRecords) downloadRecords = bounded;
}
function publishDownloads({ throttled = false } = {}) {
  if (throttled) {
    const now = Date.now();
    const elapsed = now - lastDownloadBroadcastAt;
    if (elapsed < DOWNLOAD_PROGRESS_BROADCAST_MS) {
      if (!downloadBroadcastTimer) {
        downloadBroadcastTimer = setTimeout(() => {
          downloadBroadcastTimer = null;
          publishDownloads({ throttled: false });
        }, DOWNLOAD_PROGRESS_BROADCAST_MS - elapsed);
        downloadBroadcastTimer.unref?.();
      }
      return;
    }
  }
  if (downloadBroadcastTimer) {
    clearTimeout(downloadBroadcastTimer);
    downloadBroadcastTimer = null;
  }
  lastDownloadBroadcastAt = Date.now();
  // Build snapshot ONCE outside the window loop (eliminates O(W*D) work & sync stat storms).
  const snapshot = listDownloads();
  for (const window of getMainWindows()) {
    if (window && !window.isDestroyed?.()) {
      window.webContents.send("minicode:embeddedBrowser:downloadsChanged", snapshot);
    }
  }
}
function publishDownloadPeek(record) {
  if (!record) return;
  const payload = formatDownloadRecord(record);
  for (const window of getMainWindows()) {
    if (window && !window.isDestroyed?.()) {
      window.webContents.send("minicode:embeddedBrowser:downloadPeek", payload);
    }
  }
}
function claimAgentControl(entry, control) {
  if (control.agentControl) {
    entry.agentControls.set(control.agentControl.id, control.agentControl);
    syncPreviewThrottling(entry);
    entry.manualNavigation = false;
    manualLoopbackHistory.delete(entry.view?.webContents);
    const pending = pendingNavigations.get(entry.key);
    if (entry.manualLoopbackOrigin || pending?.manualLoopbackOrigin) {
      // Retire the typed destination even if the agent releases before the
      // old load completes. Never stop an unrelated navigation or a new load.
      entry.manualLoopbackOrigin = "";
      if (pending?.manualLoopbackOrigin) pendingNavigations.delete(entry.key);
      syncNativeBrowserTargets();
      if (pending?.manualLoopbackOrigin && pending.submitted) entry.view.webContents.stop();
    }
  }
}

function clearAgentDownloadGrants(entry) {
  entry.allowedDownload = null;
  entry.blobDownload = null;
}

function consumeAllowedDownload(entry, url) {
  const grant = entry.allowedDownload;
  if (grant && grant.grantedAtMs < Date.now() - 10000) entry.allowedDownload = null;
  if (!entry.allowedDownload || grant.url !== url || entry.agentControls.get(grant.control.id)?.turnId !== grant.control.turnId) return null;
  clearAgentDownloadGrants(entry);
  return grant;
}

function closeBrowserDebugger(entry) {
  entry.fileChoosers.clear();
  const owner = entry.browserDebugger;
  if (!owner) return;
  entry.browserDebugger = null;
  entry.blobDownload = null;
  owner.debugger.removeListener("message", owner.onMessage);
  owner.debugger.removeListener("detach", owner.onDetach);
  if (!entry.view.webContents.isDestroyed() && owner.debugger.isAttached()) owner.debugger.detach();
}

function browserDebugger(entry) {
  if (entry.browserDebugger) return entry.browserDebugger.debugger;
  const debuggerApi = entry.view.webContents.debugger;
  if (entry.view.webContents.isDevToolsOpened() || debuggerApi.isAttached()) throw new Error("The original browser page debugger is owned by another consumer.");
  debuggerApi.attach("1.3");
  const owner = { debugger: debuggerApi, onMessage: (_event, method, params, sessionId) => {
    if (method !== "Page.downloadWillBegin" || typeof sessionId === "string" && sessionId.length > 0) return;
    const pending = entry.blobDownload;
    const parsed = typeof params?.url === "string" ? URL.parse(params.url) : null;
    if (!pending || parsed?.protocol !== "blob:" || parsed.origin !== pending.origin || params.frameId !== pending.frameId
      || pending.url !== null && params.url !== pending.url) return;
    entry.blobDownload = null;
    entry.allowedDownload = { url: params.url, grantedAtMs: Date.now(), control: pending.control };
  }, onDetach: () => {
    if (entry.browserDebugger !== owner) return;
    entry.browserDebugger = null;
    entry.blobDownload = null;
    entry.fileChoosers.clear();
    debuggerApi.removeListener("message", owner.onMessage);
    debuggerApi.removeListener("detach", owner.onDetach);
  } };
  entry.browserDebugger = owner;
  debuggerApi.on("message", owner.onMessage);
  debuggerApi.on("detach", owner.onDetach);
  return debuggerApi;
}

function clearPendingCursorArrivalsForEntry(entryKey) {
  for (const [k, waiter] of Array.from(pendingCursorArrivals.entries())) {
    if (!entryKey || k.startsWith(`${entryKey}:`)) {
      pendingCursorArrivals.delete(k);
      clearTimeout(waiter.timer);
      waiter.resolve({ arrived: false, reason: "released" });
    }
  }
}

function publishBrowserUseCursorState(entry, patch = {}) {
  if (!entry || !entry.view?.webContents || entry.view.webContents.isDestroyed?.()) return null;
  const prev = entry.aiCursor || { visible: false, x: 0, y: 0, moveSequence: 0, animateMovement: true, action: null, label: "" };
  const nextX = patch.x !== undefined && Number.isFinite(Number(patch.x)) ? Number(patch.x) : prev.x;
  const nextY = patch.y !== undefined && Number.isFinite(Number(patch.y)) ? Number(patch.y) : prev.y;
  const moved = nextX !== prev.x || nextY !== prev.y || patch.bumpSequence === true;
  const moveSequence = moved ? prev.moveSequence + 1 : prev.moveSequence;
  const win = getWindowByInstanceId(entry.windowInstanceId);
  const windowFocused = Boolean(win && !win.isDestroyed?.() && (typeof win.isFocused !== "function" || win.isFocused()));
  const activeTab = activeViewIds.get(entry.windowInstanceId) === entry.id;
  const animateMovement = patch.animateMovement !== undefined
    ? Boolean(patch.animateMovement)
    : Boolean(windowFocused && activeTab);
  entry.aiCursor = {
    visible: patch.visible !== undefined ? Boolean(patch.visible) : prev.visible,
    x: nextX,
    y: nextY,
    moveSequence,
    animateMovement,
    action: patch.action !== undefined ? patch.action : prev.action,
    label: typeof patch.label === "string" ? patch.label : prev.label,
  };
  emit(entry, "browser-use-cursor-state", { cursor: { ...entry.aiCursor } });
  if (win && !win.isDestroyed?.()) {
    win.webContents.send("minicode:embeddedBrowser:cursorState", {
      id: entry.id,
      conversationId: entry.conversationId,
      ...entry.aiCursor,
    });
  }
  return { ...entry.aiCursor };
}

function waitForBrowserUseCursorArrival(entry, moveSequence, timeoutMs = 250) {
  if (!entry || !Number.isFinite(Number(moveSequence)) || moveSequence <= 0) {
    return Promise.resolve({ arrived: false, reason: "invalid_sequence" });
  }
  const key = `${entry.key}:${moveSequence}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingCursorArrivals.delete(key);
      resolve({ arrived: false, reason: "timeout", moveSequence });
    }, Math.max(10, Math.min(Number(timeoutMs) || 250, 2_000)));
    timer.unref?.();
    pendingCursorArrivals.set(key, { resolve, timer });
  });
}

function acknowledgeBrowserUseCursorArrived(payload = {}) {
  const entry = selectEntry(payload.id, conversationIdFrom(payload), payload.window_instance_id);
  const moveSequence = Number(payload.moveSequence);
  if (!Number.isInteger(moveSequence) || moveSequence < 0) {
    throw new TypeError("cursorArrived requires a nonnegative integer moveSequence.");
  }
  const key = `${entry.key}:${moveSequence}`;
  const waiter = pendingCursorArrivals.get(key);
  if (waiter) {
    pendingCursorArrivals.delete(key);
    clearTimeout(waiter.timer);
    waiter.resolve({ arrived: true, moveSequence });
  }
  emit(entry, "browser-use-cursor-arrived", { moveSequence });
  return { ok: true, id: entry.id, conversationId: entry.conversationId, moveSequence, matchedWaiter: Boolean(waiter) };
}

function setBrowserUseCursorState(payload = {}) {
  const entry = selectEntry(payload.id, conversationIdFrom(payload), payload.window_instance_id);
  const state = publishBrowserUseCursorState(entry, payload);
  return { ok: Boolean(state), id: entry.id, conversationId: entry.conversationId, cursor: state };
}

function applyBrowserUseViewportToPage(entry, containerBounds = null) {
  if (!entry || !entry.view?.webContents || entry.view.webContents.isDestroyed?.()) return;
  const webContents = entry.view.webContents;
  if (entry.aiViewport?.locked) {
    const { width, height } = entry.aiViewport;
    const curBounds = containerBounds || entry.lastRequestedBounds?.bounds || entry.view.getBounds?.() || { x: 0, y: 0, width: 0, height: 0 };
    if (typeof webContents.enableDeviceEmulation === "function") {
      const panelW = Number(curBounds.width) || 0;
      const panelH = Number(curBounds.height) || 0;
      const scale = panelW > 0 && panelH > 0 ? Math.min(1, panelW / width, panelH / height) : 1;
      const key = JSON.stringify(["ai", width, height, scale]);
      if (entry.deviceViewport !== key || !entry.aiViewportEmulated) {
        webContents.enableDeviceEmulation({
          screenPosition: "desktop",
          screenSize: { width, height },
          viewPosition: { x: 0, y: 0 },
          viewSize: { width, height },
          deviceScaleFactor: 1,
          scale,
        });
        entry.deviceViewport = key;
        entry.aiViewportEmulated = true;
      }
      if (!entry.layoutBound && typeof entry.view.setBounds === "function") {
        entry.view.setBounds({ x: curBounds.x || 0, y: curBounds.y || 0, width, height });
      }
    } else if (webContents.debugger && typeof webContents.debugger.sendCommand === "function") {
      try {
        const dbg = browserDebugger(entry);
        void dbg.sendCommand("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          deviceScaleFactor: 1,
          mobile: false,
        }).catch(() => {});
        entry.aiViewportCdpOverride = true;
      } catch { /* fallback to view bounds */ }
      if (typeof entry.view.setBounds === "function") {
        entry.view.setBounds({ x: curBounds.x || 0, y: curBounds.y || 0, width, height });
      }
    } else if (typeof entry.view.setBounds === "function") {
      entry.view.setBounds({ x: curBounds.x || 0, y: curBounds.y || 0, width, height });
    }
    return;
  }

  // Unlock / restore viewport
  if (entry.aiViewportEmulated) {
    entry.aiViewportEmulated = false;
    entry.deviceViewport = null;
    if (typeof webContents.disableDeviceEmulation === "function") {
      try { webContents.disableDeviceEmulation(); } catch { /* ignore */ }
    }
  }
  if (entry.aiViewportCdpOverride) {
    entry.aiViewportCdpOverride = false;
    if (entry.browserDebugger?.debugger && typeof entry.browserDebugger.debugger.sendCommand === "function") {
      void entry.browserDebugger.debugger.sendCommand("Emulation.clearDeviceMetricsOverride", {}).catch(() => {});
    }
  }
  if (entry.lastRequestedBounds) {
    const { payload: savedPayload, bounds: savedBounds, zoomFactor: savedZoom } = entry.lastRequestedBounds;
    applyBoundsAndViewport(entry, savedPayload, savedBounds, savedZoom);
  }
}

function setBrowserUseViewport(payload = {}) {
  const entry = selectEntry(payload.id, conversationIdFrom(payload), payload.window_instance_id);
  const locked = payload.locked !== false;
  if (!locked) {
    entry.aiViewport = null;
    applyBrowserUseViewportToPage(entry);
    emit(entry, "browser-use-viewport", { viewport: null, captureSurface: null });
    return { ok: true, id: entry.id, conversationId: entry.conversationId, viewport: null };
  }
  const width = Math.max(240, Math.min(4096, Math.round(Number(payload.width) || 1280)));
  const height = Math.max(160, Math.min(4096, Math.round(Number(payload.height) || 720)));
  const captureWidth = Math.max(240, Math.min(4096, Math.round(Number(payload.captureWidth) || width)));
  const captureHeight = Math.max(160, Math.min(4096, Math.round(Number(payload.captureHeight) || height)));
  entry.aiViewport = { width, height, locked: true, captureWidth, captureHeight };
  applyBrowserUseViewportToPage(entry);
  emit(entry, "browser-use-viewport", {
    viewport: { width, height, locked: true },
    captureSurface: { width: captureWidth, height: captureHeight },
  });
  return { ok: true, id: entry.id, conversationId: entry.conversationId, viewport: { ...entry.aiViewport } };
}

function pushAgentFramePreviewIfAvailable(entry, dataUrl = "", width = 0, height = 0) {
  if (typeof onAgentFramePreview !== "function" || !entry) return;
  try {
    onAgentFramePreview({
      id: entry.id,
      conversationId: entry.conversationId,
      title: entry.title || entry.url || "Browser",
      dataUrl,
      autoShow: true,
      width: width || entry.aiViewport?.width || entry.view?.getBounds?.()?.width || 1280,
      height: height || entry.aiViewport?.height || entry.view?.getBounds?.()?.height || 720,
      cursor: entry.aiCursor ? { ...entry.aiCursor } : { visible: false, x: 0, y: 0 },
    });
  } catch { /* ignore preview callback errors */ }
}

function releaseAgentControl({ conversation_id, window_instance_id, control }) {
  const conversationId = conversationIdFrom({ conversation_id });
  const controlId = control?.id;
  const controlTurnId = control?.turnId;
  if (controlId) {
    const owner = browserAgentControlOwners.get(browserAgentControlKey(window_instance_id, conversationId, controlId));
    if (owner && (controlTurnId === undefined || owner.turnId === controlTurnId)) owner.active = false;
  }
  let released = 0;
  for (const entry of views.values()) {
    if (entry.windowInstanceId !== window_instance_id || entry.conversationId !== conversationId) continue;
    if (controlId) {
      if (entry.agentControls.get(controlId)?.turnId !== controlTurnId) continue;
      entry.agentControls.delete(controlId);
      if (entry.allowedDownload?.control.id === controlId) entry.allowedDownload = null;
      if (entry.blobDownload?.control.id === controlId) entry.blobDownload = null;
    } else {
      if (entry.agentControls.size === 0 && !entry.aiCursor?.visible && !entry.aiViewport) continue;
      entry.agentControls.clear();
      entry.allowedDownload = null;
      entry.blobDownload = null;
    }
    if (entry.agentControls.size === 0) {
      syncPreviewThrottling(entry);
      entry.manualNavigation = true;
      clearPendingCursorArrivalsForEntry(entry.key);
      if (entry.aiCursor?.visible) {
        publishBrowserUseCursorState(entry, { visible: false, action: null });
      }
      if (entry.aiViewport) {
        entry.aiViewport = null;
        applyBrowserUseViewportToPage(entry);
        emit(entry, "browser-use-viewport", { viewport: null, captureSurface: null });
      }
      closeBrowserDebugger(entry);
      emit(entry, "browser-use-page-released", {
        releasedControlId: controlId || null,
        turnId: controlTurnId ?? null,
      });
    }
    released++;
  }
  return released;
}

async function runDownloadAction({ action, id } = {}) {
  const normalizedAction = String(action || "").trim();
  if (normalizedAction === "open-folder" || normalizedAction === "openFolder") {
    return shell.openPath(getBrowserSettings().downloadDirectory ?? app.getPath("downloads"));
  }
  listDownloads();
  if (normalizedAction === "clear" || normalizedAction === "clearDownloads") {
    const nextRecords = downloadRecords.filter(item => downloadItems.has(item.id));
    saveDownloads(nextRecords);
    downloadRecords = nextRecords;
    pruneDownloadFileExistsCache(nextRecords);
    publishDownloads();
    return "";
  }
  if (normalizedAction === "acknowledge") {
    let changed = false;
    for (const rec of downloadRecords) {
      if ((!id || rec.id === id) && rec.unacknowledged) {
        rec.unacknowledged = false;
        changed = true;
      }
    }
    if (changed) {
      saveDownloads();
      publishDownloads();
    }
    return "";
  }
  const record = downloadRecords.find(item => item.id === id);
  if (!record) throw new Error("Download record no longer exists");
  if (["pause", "resume", "cancel", "pauseDownload", "resumeDownload", "cancelDownload"].includes(normalizedAction)) {
    const method = normalizedAction.replace(/Download$/, "");
    const item = downloadItems.get(id);
    if (!item) throw new Error("Download is no longer active");
    item[method]();
    if (method !== "cancel") {
      const updatedRecord = {
        ...record,
        state: item.isPaused() ? "paused" : item.getState(),
        path: item.getSavePath(),
        filename: path.basename(item.getSavePath()),
        receivedBytes: item.getReceivedBytes(),
        speedBytesPerSec: item.isPaused() ? 0 : record.speedBytesPerSec || 0,
        remainingMs: item.isPaused() ? null : record.remainingMs ?? null,
        updatedAt: Date.now(),
      };
      const nextRecords = downloadRecords.map(entry => (entry.id === id ? updatedRecord : entry));
      saveDownloads(nextRecords);
      Object.assign(record, updatedRecord);
      publishDownloads();
    }
    return "";
  }
  if (normalizedAction === "open") return shell.openPath(record.path);
  if (normalizedAction === "reveal" || normalizedAction === "revealDownload") {
    shell.showItemInFolder(record.path);
    return "";
  }
  if (normalizedAction === "copy-url" || normalizedAction === "copyUrl" || normalizedAction === "copyDownloadUrl") {
    if (clipboard && typeof clipboard.writeText === "function") clipboard.writeText(String(record.url || ""));
    return String(record.url || "");
  }
  if (normalizedAction === "copy-path" || normalizedAction === "copyPath" || normalizedAction === "copyDownloadPath") {
    if (clipboard && typeof clipboard.writeText === "function") clipboard.writeText(String(record.path || ""));
    return String(record.path || "");
  }
  if (normalizedAction === "remove" || normalizedAction === "removeDownload") {
    if (downloadItems.has(id)) throw new Error("Cancel the active download before removing its history");
    const nextRecords = downloadRecords.filter(item => item.id !== id);
    saveDownloads(nextRecords);
    downloadRecords = nextRecords;
    downloadFileExistsCache.delete(record.path);
    publishDownloads();
    return "";
  }
  throw new Error(`Unsupported download action: ${action}`);
}

function init(deps = {}) {
  if (deps.browserPersonalData) browserPersonalData = deps.browserPersonalData;
  if (deps.browserHistory) browserHistory = deps.browserHistory;
  if (typeof deps.getWindowByInstanceId === "function") getWindowByInstanceId = deps.getWindowByInstanceId;
  if (typeof deps.getMainWindows === "function") getMainWindows = deps.getMainWindows;
  if (typeof deps.getLocale === "function") getLocale = deps.getLocale;
  if (typeof deps.getShortcutPreferences === "function") getShortcutPreferences = deps.getShortcutPreferences;
  if (typeof deps.getWindowMenuState === "function") getWindowMenuState = deps.getWindowMenuState;
  if (typeof deps.appendDesktopLog === "function") appendDesktopLog = deps.appendDesktopLog;
  if (typeof deps.onMenuStateChanged === "function") onMenuStateChanged = deps.onMenuStateChanged;
  if (typeof deps.onDeepLink === "function") onDeepLink = deps.onDeepLink;
  if (typeof deps.onOpenLinkInNewWindow === "function") onOpenLinkInNewWindow = deps.onOpenLinkInNewWindow;
  if (typeof deps.onAgentFramePreview === "function") onAgentFramePreview = deps.onAgentFramePreview;
  if (typeof deps.assessBrowserNavigationPolicy === "function") {
    assessBrowserNavigationPolicy = deps.assessBrowserNavigationPolicy;
  }
  if (typeof deps.getBrowserUseRequirements === "function") {
    getBrowserUseRequirements = deps.getBrowserUseRequirements;
  }
  if (typeof deps.getWebMcpLimits === "function") {
    getWebMcpLimits = deps.getWebMcpLimits;
  }
  if (typeof deps.onTabBudgetEvent === "function") {
    onTabBudgetEvent = deps.onTabBudgetEvent;
  }
  if (typeof deps.pageSnapshotsFile === "string") {
    pageSnapshotStore.configure({ filePath: deps.pageSnapshotsFile, logger: (...args) => appendDesktopLog(...args) });
  }
  if (
    Number.isInteger(deps.tabBudget)
    || Number.isFinite(deps.workingSetProtectionMs)
    || typeof deps.now === "function"
  ) {
    tabBudgetController.configure({
      budget: deps.tabBudget,
      workingSetProtectionMs: deps.workingSetProtectionMs,
      now: deps.now,
    });
  }
  if (typeof deps.isOwnedPreviewUrl === "function") isOwnedPreviewUrl = deps.isOwnedPreviewUrl;
  if (typeof deps.lookupHostAddresses === "function") lookupHostAddresses = deps.lookupHostAddresses;
  if (typeof deps.getManagedBlockedHosts === "function") getManagedBlockedHosts = deps.getManagedBlockedHosts;
  if (deps.nativeBrowserProxy !== undefined) nativeBrowserProxy = deps.nativeBrowserProxy || null;
  if (Number.isFinite(deps.draggedImageFetchTimeoutMs) && deps.draggedImageFetchTimeoutMs > 0) {
    draggedImageFetchTimeoutMs = Math.floor(deps.draggedImageFetchTimeoutMs);
  } else if (deps.draggedImageFetchTimeoutMs === null) {
    draggedImageFetchTimeoutMs = DEFAULT_DRAGGED_IMAGE_FETCH_TIMEOUT_MS;
  }
  if (typeof deps.browserSettingsPath === "string" && deps.browserSettingsPath !== browserSettingsPath) {
    cancelUsbChoices();
    browserSettingsPath = deps.browserSettingsPath;
    browserSettingsLoaded = false;
    browserSettings = { ...DEFAULT_BROWSER_SETTINGS };
    if (sitePolicyMetaSaveTimer) {
      clearTimeout(sitePolicyMetaSaveTimer);
      sitePolicyMetaSaveTimer = null;
    }
    sitePolicyMetaLoaded = false;
    sitePolicyMeta = { originUpdatedAt: {}, permissionUpdatedAt: {}, defaultsUpdatedAt: {}, deviceGrantedAt: {}, cookieUpdatedAt: {} };
    downloadRecords = null;
    sessionDeviceGrants.clear();
    invalidateBrowserUsePolicy();
    extensionsRestoredSessions = new WeakSet();
    browserGuestMode = false;
  }
  if (typeof deps.isGuestSession === "function") {
    browserGuestMode = Boolean(deps.isGuestSession());
  } else if (typeof deps.guestMode === "boolean") {
    browserGuestMode = deps.guestMode;
  }
  try {
    if (session && typeof session.fromPartition === "function") {
      const defaultBrowserSession = session.fromPartition(DEFAULT_PARTITION);
      attachCookieChangeTracker(defaultBrowserSession);
      void restoreManagedExtensions(defaultBrowserSession).catch(() => {});
    }
  } catch {}
}

function settingsPath() {
  if (browserSettingsPath) return browserSettingsPath;
  try { return path.join(app.getPath("userData"), "browser-settings.json"); } catch { return ""; }
}

function normalizeOrigin(value) {
  try {
    const parsed = new URL(String(value || ""));
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : "";
  } catch { return ""; }
}

function normalizeBrowserSettings(raw) {
  const sitePermissions = {};
  if (raw?.sitePermissions && typeof raw.sitePermissions === "object") {
    for (const [rawOrigin, rawPermissions] of Object.entries(raw.sitePermissions)) {
      const origin = normalizeOrigin(rawOrigin);
      if (!origin || !Array.isArray(rawPermissions)) continue;
      const permissions = Array.from(new Set(rawPermissions.filter((item) => SITE_PERMISSIONS.has(item)))).sort();
      if (permissions.length) sitePermissions[origin] = permissions;
    }
  }
  const browserUse = permissionDocument(raw);
  if (raw.browserUse == null && raw.downloadPolicy === "block") browserUse.defaultOriginPolicy.downloads = "deny";
  const managedExtensions = Array.isArray(raw.managedExtensions)
    ? raw.managedExtensions
      .filter(item => item && typeof item === "object" && typeof item.id === "string" && item.id.trim() && typeof item.path === "string" && item.path.trim())
      .map(item => ({
        id: item.id.trim(),
        name: typeof item.name === "string" ? item.name.trim() : item.id.trim(),
        version: typeof item.version === "string" ? item.version.trim() : "",
        description: typeof item.description === "string" ? item.description.trim() : "",
        path: item.path.trim(),
        enabled: item.enabled !== false,
        permissions: Array.isArray(item.permissions) ? item.permissions.filter(p => typeof p === "string") : [],
        loadedAt: Number.isFinite(Number(item.loadedAt)) ? Number(item.loadedAt) : 0,
      }))
    : [];
  return { downloadDirectory: raw.downloadDirectory ?? null, promptForDownloadLocation: raw.promptForDownloadLocation ?? raw.downloadPolicy === "ask",
    browserEnabled: raw.browserEnabled ?? true, deviceToolbarAlwaysOnNewTabs: raw.deviceToolbarAlwaysOnNewTabs ?? false,
    ...(typeof raw.extensionsToolbarVisible === "boolean" ? { extensionsToolbarVisible: raw.extensionsToolbarVisible } : {}),
    ...(managedExtensions.length ? { managedExtensions } : {}),
    ...(typeof raw.alwaysOpenPdfExternally === "boolean" ? { alwaysOpenPdfExternally: raw.alwaysOpenPdfExternally } : {}),
    sitePermissions, ...(raw.sitePolicy ? { sitePolicy: raw.sitePolicy } : {}), browserUse };
}

function sitePolicyMetaPath() {
  const file = settingsPath();
  return file ? path.join(path.dirname(file), `${path.basename(file, path.extname(file))}.policy-meta.json`) : "";
}

function cookieMetaKey(cookie) {
  const domain = typeof cookie?.domain === "string" ? cookie.domain.trim().replace(/^\./, "").toLowerCase() : "";
  const name = typeof cookie?.name === "string" ? cookie.name : "";
  if (!domain || !name) return "";
  const cookiePath = typeof cookie?.path === "string" && cookie.path.startsWith("/") ? cookie.path : "/";
  return `${domain}|${cookiePath}|${name}`;
}

function pruneCookieUpdatedAt(map) {
  const entries = Object.entries(map);
  if (entries.length <= MAX_TRACKED_COOKIE_TIMESTAMPS) return;
  entries.sort((a, b) => Number(a[1] || 0) - Number(b[1] || 0));
  const excess = entries.length - MAX_TRACKED_COOKIE_TIMESTAMPS;
  for (let i = 0; i < excess; i += 1) {
    delete map[entries[i][0]];
  }
}

function loadSitePolicyMeta() {
  if (sitePolicyMetaLoaded) return sitePolicyMeta;
  sitePolicyMeta = {
    originUpdatedAt: {},
    permissionUpdatedAt: {},
    defaultsUpdatedAt: {},
    deviceGrantedAt: {},
    cookieUpdatedAt: {},
    originFirstSeenAt: {},
    storageTrackingSince: 0,
  };
  const file = sitePolicyMetaPath();
  if (file && fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object") {
        if (parsed.originUpdatedAt && typeof parsed.originUpdatedAt === "object") {
          for (const [origin, ts] of Object.entries(parsed.originUpdatedAt)) {
            if (normalizeOrigin(origin) === origin && Number.isFinite(Number(ts)) && Number(ts) > 0) {
              sitePolicyMeta.originUpdatedAt[origin] = Number(ts);
            }
          }
        }
        for (const [origin, dates] of Object.entries(parsed.permissionUpdatedAt ?? {})) {
          if (!origin || normalizeOrigin(origin) !== origin || !dates || typeof dates !== "object") continue;
          for (const { id } of SITE_CATEGORIES) {
            if (!Number.isFinite(dates[id]) || dates[id] < 0) continue;
            sitePolicyMeta.permissionUpdatedAt[origin] ??= {};
            sitePolicyMeta.permissionUpdatedAt[origin][id] = dates[id];
          }
        }
        if (parsed.defaultsUpdatedAt && typeof parsed.defaultsUpdatedAt === "object") {
          for (const [category, ts] of Object.entries(parsed.defaultsUpdatedAt)) {
            if (SITE_CATEGORIES.some(item => item.id === category) && Number.isFinite(Number(ts)) && Number(ts) > 0) {
              sitePolicyMeta.defaultsUpdatedAt[category] = Number(ts);
            }
          }
        }
        if (parsed.deviceGrantedAt && typeof parsed.deviceGrantedAt === "object") {
          for (const [id, ts] of Object.entries(parsed.deviceGrantedAt)) {
            if (typeof id === "string" && id && Number.isFinite(Number(ts)) && Number(ts) > 0) {
              sitePolicyMeta.deviceGrantedAt[id] = Number(ts);
            }
          }
        }
        if (parsed.cookieUpdatedAt && typeof parsed.cookieUpdatedAt === "object") {
          for (const [key, ts] of Object.entries(parsed.cookieUpdatedAt)) {
            if (typeof key === "string" && key && Number.isFinite(Number(ts)) && Number(ts) > 0) {
              sitePolicyMeta.cookieUpdatedAt[key] = Number(ts);
            }
          }
          pruneCookieUpdatedAt(sitePolicyMeta.cookieUpdatedAt);
        }
        if (parsed.originFirstSeenAt && typeof parsed.originFirstSeenAt === "object") {
          for (const [origin, ts] of Object.entries(parsed.originFirstSeenAt)) {
            if (normalizeOrigin(origin) === origin && Number.isFinite(Number(ts)) && Number(ts) > 0) {
              sitePolicyMeta.originFirstSeenAt[origin] = Number(ts);
            }
          }
        }
        if (Number.isFinite(Number(parsed.storageTrackingSince)) && Number(parsed.storageTrackingSince) > 0) {
          sitePolicyMeta.storageTrackingSince = Number(parsed.storageTrackingSince);
        }
      }
    } catch {}
  }
  sitePolicyMetaLoaded = true;
  return sitePolicyMeta;
}

function saveSitePolicyMeta(nextMeta) {
  if (sitePolicyMetaSaveTimer) {
    clearTimeout(sitePolicyMetaSaveTimer);
    sitePolicyMetaSaveTimer = null;
  }
  const cookieUpdatedAt = { ...(nextMeta?.cookieUpdatedAt ?? sitePolicyMeta.cookieUpdatedAt ?? {}) };
  pruneCookieUpdatedAt(cookieUpdatedAt);
  const originFirstSeenAt = { ...(nextMeta?.originFirstSeenAt ?? sitePolicyMeta.originFirstSeenAt ?? {}) };
  const rawTrackingSince = nextMeta?.storageTrackingSince ?? sitePolicyMeta.storageTrackingSince ?? 0;
  const storageTrackingSince = Number.isFinite(Number(rawTrackingSince)) && Number(rawTrackingSince) > 0
    ? Number(rawTrackingSince)
    : 0;
  sitePolicyMeta = {
    originUpdatedAt: { ...(nextMeta?.originUpdatedAt || {}) },
    permissionUpdatedAt: { ...(nextMeta?.permissionUpdatedAt || {}) },
    defaultsUpdatedAt: { ...(nextMeta?.defaultsUpdatedAt || {}) },
    deviceGrantedAt: { ...(nextMeta?.deviceGrantedAt || {}) },
    cookieUpdatedAt,
    originFirstSeenAt,
    storageTrackingSince,
  };
  sitePolicyMetaLoaded = true;
  const file = sitePolicyMetaPath();
  if (!file) return;
  try {
    atomicWriteTextSync(file, `${JSON.stringify(sitePolicyMeta, null, 2)}\n`);
  } catch {}
}

function scheduleSitePolicyMetaSave(nextMeta) {
  const cookieUpdatedAt = { ...(nextMeta?.cookieUpdatedAt ?? sitePolicyMeta.cookieUpdatedAt ?? {}) };
  pruneCookieUpdatedAt(cookieUpdatedAt);
  const originFirstSeenAt = { ...(nextMeta?.originFirstSeenAt ?? sitePolicyMeta.originFirstSeenAt ?? {}) };
  const rawTrackingSince = nextMeta?.storageTrackingSince ?? sitePolicyMeta.storageTrackingSince ?? 0;
  const storageTrackingSince = Number.isFinite(Number(rawTrackingSince)) && Number(rawTrackingSince) > 0
    ? Number(rawTrackingSince)
    : 0;
  sitePolicyMeta = {
    originUpdatedAt: { ...(nextMeta?.originUpdatedAt || {}) },
    permissionUpdatedAt: { ...(nextMeta?.permissionUpdatedAt || {}) },
    defaultsUpdatedAt: { ...(nextMeta?.defaultsUpdatedAt || {}) },
    deviceGrantedAt: { ...(nextMeta?.deviceGrantedAt || {}) },
    cookieUpdatedAt,
    originFirstSeenAt,
    storageTrackingSince,
  };
  sitePolicyMetaLoaded = true;
  if (sitePolicyMetaSaveTimer) clearTimeout(sitePolicyMetaSaveTimer);
  sitePolicyMetaSaveTimer = setTimeout(() => {
    sitePolicyMetaSaveTimer = null;
    saveSitePolicyMeta(sitePolicyMeta);
  }, 150);
  sitePolicyMetaSaveTimer.unref?.();
}

function recordOriginFirstSeen(rawUrl, timestamp = Date.now()) {
  const origin = normalizeOrigin(rawUrl);
  if (!origin) return;
  const ts = Number.isFinite(Number(timestamp)) && Number(timestamp) > 0 ? Number(timestamp) : Date.now();
  const meta = effectiveSitePolicyMeta();
  let changed = false;
  if (!meta.storageTrackingSince) {
    meta.storageTrackingSince = ts;
    changed = true;
  }
  if (!(origin in meta.originFirstSeenAt)) {
    meta.originFirstSeenAt[origin] = ts;
    changed = true;
  }
  if (changed) scheduleSitePolicyMetaSave(meta);
}

function flushSitePolicyMeta() {
  if (sitePolicyMetaSaveTimer) {
    clearTimeout(sitePolicyMetaSaveTimer);
    sitePolicyMetaSaveTimer = null;
    saveSitePolicyMeta(sitePolicyMeta);
  }
}

function attachCookieChangeTracker(browserSession) {
  if (!browserSession || cookieTrackedSessions.has(browserSession)) return;
  if (!browserSession.cookies || typeof browserSession.cookies.on !== "function") return;
  cookieTrackedSessions.add(browserSession);
  browserSession.cookies.on("changed", (_event, cookie, _cause, removed) => {
    const key = cookieMetaKey(cookie);
    if (!key) return;
    const meta = effectiveSitePolicyMeta();
    if (removed) {
      if (key in meta.cookieUpdatedAt) {
        delete meta.cookieUpdatedAt[key];
        scheduleSitePolicyMetaSave(meta);
      }
    } else {
      meta.cookieUpdatedAt[key] = Date.now();
      pruneCookieUpdatedAt(meta.cookieUpdatedAt);
      scheduleSitePolicyMetaSave(meta);
    }
  });
}

function effectiveSitePolicyMeta() {
  loadBrowserSettings();
  const meta = loadSitePolicyMeta();
  const originUpdatedAt = { ...meta.originUpdatedAt };
  const permissionUpdatedAt = { ...meta.permissionUpdatedAt };
  const defaultsUpdatedAt = { ...meta.defaultsUpdatedAt };
  const deviceGrantedAt = { ...meta.deviceGrantedAt };
  const cookieUpdatedAt = { ...meta.cookieUpdatedAt };
  const originFirstSeenAt = { ...(meta.originFirstSeenAt || {}) };
  const storageTrackingSince = Number.isFinite(Number(meta.storageTrackingSince)) && Number(meta.storageTrackingSince) > 0
    ? Number(meta.storageTrackingSince)
    : 0;
  const raw = browserSettings.sitePolicy;
  if (raw?.originUpdatedAt && typeof raw.originUpdatedAt === "object") {
    for (const [origin, ts] of Object.entries(raw.originUpdatedAt)) {
      if (originUpdatedAt[origin] === undefined && normalizeOrigin(origin) === origin && Number.isFinite(Number(ts)) && Number(ts) > 0) {
        originUpdatedAt[origin] = Number(ts);
      }
    }
  }
  if (raw?.defaultsUpdatedAt && typeof raw.defaultsUpdatedAt === "object") {
    for (const [category, ts] of Object.entries(raw.defaultsUpdatedAt)) {
      if (defaultsUpdatedAt[category] === undefined && SITE_CATEGORIES.some(item => item.id === category) && Number.isFinite(Number(ts)) && Number(ts) > 0) {
        defaultsUpdatedAt[category] = Number(ts);
      }
    }
  }
  for (const device of raw?.devices || []) {
    if (device?.id && deviceGrantedAt[device.id] === undefined && Number.isFinite(Number(device.grantedAt)) && Number(device.grantedAt) > 0) {
      deviceGrantedAt[device.id] = Number(device.grantedAt);
    }
  }
  return { originUpdatedAt, permissionUpdatedAt, defaultsUpdatedAt, deviceGrantedAt, cookieUpdatedAt, originFirstSeenAt, storageTrackingSince };
}

// Keep the origin timestamp for existing settings and storage diagnostics.
// A second permission on the same site must not reset the first one's age.
function recordSiteDecisionTimes(meta, origin, settings, changedCategories = []) {
  const categories = Object.keys(settings ?? {});
  if (!categories.length) {
    delete meta.permissionUpdatedAt[origin];
    delete meta.originUpdatedAt[origin];
    return;
  }
  const now = Date.now();
  const dates = {};
  for (const category of categories) {
    // A legacy sibling of unknown age predates this edit. Preserve it during
    // bounded clears instead of attributing the new decision's time to it.
    dates[category] = changedCategories.includes(category) ? now
      : meta.permissionUpdatedAt[origin]?.[category] ?? meta.originUpdatedAt[origin] ?? 0;
  }
  meta.permissionUpdatedAt[origin] = dates;
  meta.originUpdatedAt[origin] = Math.max(...Object.values(dates));
}

function grantDocumentPermissions(entry, origin, categories) {
  const granted = entry.documentGrants.get(origin) ?? new Map();
  const now = Date.now();
  for (const category of categories) granted.set(category, now);
  entry.documentGrants.set(origin, granted);
}

function readSitePolicy() {
  loadBrowserSettings();
  const defaults = Object.fromEntries(SITE_CATEGORIES.map(category => [category.id, category.defaultSetting]));
  const origins = {};
  for (const [origin, permissions] of Object.entries(browserSettings.sitePermissions)) {
    origins[origin] = {};
    for (const permission of permissions) for (const category of LEGACY_SITE_CATEGORIES[permission]) origins[origin][category] = "allow";
  }
  const raw = browserSettings.sitePolicy;
  if (raw) {
    for (const [category, setting] of Object.entries(raw.defaults)) { validateSiteDecision(category, setting, true); defaults[category] = setting; }
    for (const [origin, settings] of Object.entries(raw.origins)) {
      if (normalizeOrigin(origin) !== origin) throw new Error("Saved browser site policy has an invalid origin.");
      origins[origin] ??= {};
      for (const [category, setting] of Object.entries(settings)) { validateSiteDecision(category, setting); origins[origin][category] = setting; }
    }
  }
  if (!raw?.defaults?.pdfDocuments && typeof browserSettings.alwaysOpenPdfExternally === "boolean") {
    defaults.pdfDocuments = browserSettings.alwaysOpenPdfExternally ? "download" : "open-in-browser";
  }
  const devices = raw?.devices ?? [];
  if (!Array.isArray(devices) || devices.some(device => !device || typeof device.id !== "string" || normalizeOrigin(device.origin) !== device.origin
    || typeof device.name !== "string" || typeof device.deviceKey !== "string")) throw new Error("Saved browser device permissions are invalid.");
  return { defaults, origins, devices };
}

function validateSiteDecision(category, setting, defaultScope = false) {
  const definition = SITE_CATEGORIES.find(item => item.id === category);
  if (!definition || !definition.allowedSettings.includes(setting)) throw new Error("Unsupported browser site permission setting.");
  if (defaultScope && definition.supportsDefaultChoice === false && setting !== definition.defaultSetting) {
    throw new Error("This browser setting can only be configured for individual websites.");
  }
  if (!defaultScope && definition.supportsSiteExceptions === false) {
    throw new Error("This browser setting does not support per-site exceptions.");
  }
  if (defaultScope && setting === "allow" && definition.allowedSettings.includes("ask")) throw new Error("This browser permission can only be allowed for an individual website.");
}

function effectiveSiteSetting(origin, category, policy = readSitePolicy()) {
  return policy.origins[origin]?.[category] ?? policy.defaults[category];
}

function getSitePolicy() {
  const policy = readSitePolicy();
  return {
    categories: SITE_CATEGORIES.map(({ id, group, allowedSettings, defaultSettings, supportsDefaultChoice, supportsSiteExceptions, prefKey }) => ({
      id, group, allowedSettings, defaultSettings, supportsDefaultChoice, supportsSiteExceptions, ...(prefKey ? { prefKey } : {}),
    })),
    defaults: policy.defaults,
    alwaysOpenPdfExternally: policy.defaults.pdfDocuments === "download",
    guestMode: browserGuestMode,
    sites: Object.entries(policy.origins).filter(([, settings]) => Object.keys(settings).length).map(([origin, settings]) => ({ origin, settings })).sort((left, right) => left.origin.localeCompare(right.origin)),
    devices: [...policy.devices, ...sessionDeviceGrants.values()].map(({ id, origin, name }) => ({ id, origin, name })),
  };
}

function setSitePolicy({ origin: rawOrigin, category, setting }) {
  const definition = SITE_CATEGORIES.find(item => item.id === category);
  if (!definition) throw new Error("Unsupported browser site permission category.");
  if (category === "pdfDocuments" && browserGuestMode) {
    throw new Error("PDF document settings cannot be changed in guest mode.");
  }
  const origin = rawOrigin === undefined ? undefined : normalizeOrigin(rawOrigin);
  if (rawOrigin !== undefined && !origin) throw new Error("Browser site permissions require a valid HTTP or HTTPS origin.");
  if (origin !== undefined && definition.supportsSiteExceptions === false) {
    throw new Error("This browser setting does not support per-site exceptions.");
  }
  if (setting !== "default") validateSiteDecision(category, setting, origin === undefined);
  const policy = readSitePolicy();
  const meta = effectiveSitePolicyMeta();
  const now = Date.now();
  if (origin === undefined) {
    policy.defaults[category] = setting === "default" ? definition.defaultSetting : setting;
    if (setting === "default") delete meta.defaultsUpdatedAt[category];
    else meta.defaultsUpdatedAt[category] = now;
  } else {
    policy.origins[origin] ??= {};
    if (setting === "default") delete policy.origins[origin][category]; else policy.origins[origin][category] = setting;
    if (!Object.keys(policy.origins[origin]).length) delete policy.origins[origin];
    recordSiteDecisionTimes(meta, origin, policy.origins[origin], [category]);
  }
  const legacy = { ...browserSettings.sitePermissions };
  if (origin) {
    // Once an origin is represented by explicit policies, retaining its legacy
    // media grant would re-enable a permission after Reset to default.
    delete legacy[origin];
  }
  saveBrowserSettings({
    ...browserSettings,
    sitePermissions: legacy,
    alwaysOpenPdfExternally: policy.defaults.pdfDocuments === "download",
    sitePolicy: policy,
  });
  saveSitePolicyMeta(meta);
  if (category === "usb") cancelUsbChoices(origin);
  for (const entry of views.values()) {
    if (origin) {
      entry.documentGrants.get(origin)?.delete(category);
    } else if (policy.defaults[category] === "block") {
      for (const [site, granted] of entry.documentGrants) {
        if (effectiveSiteSetting(site, category, policy) === "block") granted.delete(category);
      }
    }
    applyAudioPolicy(entry);
    void presentGuestPermission(entry);
  }
  return getSitePolicy();
}

function removeSiteDevice({ id }) {
  const policy = readSitePolicy();
  const removed = sessionDeviceGrants.get(id) || policy.devices.find(item => item.id === id);
  policy.devices = policy.devices.filter(item => item.id !== id);
  saveBrowserSettings({ ...browserSettings, sitePolicy: policy });
  sessionDeviceGrants.delete(id);
  if (removed) cancelUsbChoices(removed.origin);
  return getSitePolicy();
}

function applyAudioPolicy(entry, tabMuted) {
  const contents = entry.view?.webContents;
  if (!contents || contents.isDestroyed()) return;
  const origin = normalizeOrigin(contents.getURL());
  const blocked = Boolean(origin && effectiveSiteSetting(origin, "sound") === "block");
  // Site sound blocks take precedence, but resetting them must preserve an explicit tab mute.
  const muted = blocked || (tabMuted ?? entry.tabAudioMuted);
  if (tabMuted !== undefined || muted || entry.audioPolicyMuted) {
    const changed = contents.isAudioMuted?.() !== muted;
    if (changed) contents.setAudioMuted(muted);
    if (changed) emit(entry, "updated");
  }
  entry.audioPolicyMuted = blocked;
  if (tabMuted !== undefined) entry.tabAudioMuted = tabMuted;
}

function loadBrowserSettings() {
  if (browserSettingsLoaded) return;
  const file = settingsPath();
  if (file && fs.existsSync(file)) browserSettings = normalizeBrowserSettings(JSON.parse(fs.readFileSync(file, "utf8")));
  browserSettingsLoaded = true;
}

function buildBrowserUseSettingsSnapshot(document, requirements = getBrowserUseRequirements(), managedBlockedHosts = getManagedBlockedHosts()) {
  const base = browserUseState(document, requirements);
  const section = requirements?.browserUse ?? requirements?.browser_use ?? requirements ?? {};
  const allowGlobalPersistentApproval = section.allowGlobalPersistentApproval !== false
    && section.allow_global_persistent_approval !== false;
  const allowFullCdp = section.allowFullCdp !== false
    && section.allow_full_cdp !== false
    && section.allow_full_cdp_access !== false;
  const fullCdpBlockedByPolicy = !allowFullCdp;
  const managedByPolicy = Boolean(
    section.managedByPolicy === true
    || section.managed_by_policy === true
    || !allowGlobalPersistentApproval,
  );
  const blockedHosts = Array.isArray(managedBlockedHosts)
    ? managedBlockedHosts.filter((host) => typeof host === "string" && host.trim())
    : (managedBlockedHosts instanceof Set
      ? Array.from(managedBlockedHosts).filter((host) => typeof host === "string" && host.trim())
      : []);
  const networkBlocked = blockedHosts.length > 0;
  const blockingRules = [];
  if (!allowGlobalPersistentApproval) {
    blockingRules.push({
      reason: "Global persistent Browser Use approvals are disabled by enterprise policy.",
      managed: true,
    });
  }
  if (fullCdpBlockedByPolicy) {
    blockingRules.push({
      resource: "fullCdp",
      reason: "Full CDP access is disabled by enterprise policy.",
      managed: true,
    });
  }
  for (const host of blockedHosts) {
    blockingRules.push({
      origin: host,
      reason: `Blocked by managed network policy (${host}).`,
      managed: true,
      networkBlocked: true,
    });
  }
  const sites = base.sites.map((site) => {
    if (networkBlocked && isManagedBlockedUrl(site.origin, blockedHosts)) {
      return {
        ...site,
        networkBlocked: true,
        blockedReason: "Blocked by managed network policy.",
      };
    }
    return site;
  });
  return {
    ...base,
    sites,
    managedByPolicy,
    fullCdpBlockedByPolicy,
    ...(fullCdpBlockedByPolicy ? { fullCdpBlockedReason: "Full CDP access is disabled by enterprise policy." } : {}),
    blockingRules,
    networkBlocked,
    ...(networkBlocked ? { networkBlockedReason: `Managed network policy blocks ${blockedHosts.join(", ")}.` } : {}),
  };
}

function saveBrowserSettings(settings) {
  atomicWriteTextSync(settingsPath(), `${JSON.stringify(settings, null, 2)}\n`);
  if (browserSettings.browserEnabled !== settings.browserEnabled
    || canonicalJson(permissionDocument(browserSettings)) !== canonicalJson(permissionDocument(settings))) {
    invalidateBrowserUsePolicy();
  }
  browserSettings = settings;
  if (heldDownloads.size) {
    const policy = readSitePolicy();
    for (const held of heldDownloads) {
      if (held.getSavePath() && effectiveSiteSetting(held.origin, "automaticDownloads", policy) === "block") held.cancel();
    }
  }
  const requirements = getBrowserUseRequirements();
  const extensionsEnabled = Boolean(browserSettings.managedExtensions?.some(item => item.enabled !== false));
  for (const window of getMainWindows()) {
    window.webContents.send("minicode:embeddedBrowser:settingsChanged", { ...browserSettings, browserUse: buildBrowserUseSettingsSnapshot(permissionDocument(browserSettings), requirements), extensions: { enabled: extensionsEnabled } });
  }
}

function getChromeHistoryDecision() {
  loadBrowserSettings();
  return browserUseDecision(permissionDocument(browserSettings), "", "chromeHistory", getBrowserUseRequirements());
}

function getBrowserSettings(url = "") {
  loadBrowserSettings();
  const origin = normalizeOrigin(url);
  const policy = readSitePolicy();
  const allowed = origin ? Object.entries(LEGACY_SITE_CATEGORIES).filter(([, categories]) => categories.every(category => effectiveSiteSetting(origin, category, policy) === "allow")).map(([permission]) => permission).sort() : [];
  const extensionsEnabled = Boolean(browserSettings.managedExtensions?.some(item => item.enabled !== false));
  return { downloadDirectory: browserSettings.downloadDirectory, browserEnabled: browserSettings.browserEnabled,
    promptForDownloadLocation: browserSettings.promptForDownloadLocation,
    deviceToolbarAlwaysOnNewTabs: browserSettings.deviceToolbarAlwaysOnNewTabs, browserUse: buildBrowserUseSettingsSnapshot(permissionDocument(browserSettings), getBrowserUseRequirements()), extensions: { enabled: extensionsEnabled }, origin, permissions: allowed };
}

function resolveBrowserExtensionApi(explicitSession = null) {
  let browserSession = explicitSession;
  if (!browserSession) {
    try {
      if (session && typeof session.fromPartition === "function") {
        browserSession = session.fromPartition(DEFAULT_PARTITION);
      }
    } catch {
      browserSession = null;
    }
  }
  if (browserSession?.extensions && typeof browserSession.extensions.loadExtension === "function") {
    return {
      supported: true,
      session: browserSession,
      load: (dirPath, opts) => browserSession.extensions.loadExtension(dirPath, opts),
      remove: (id) => browserSession.extensions.removeExtension?.(id),
      getAll: () => (typeof browserSession.extensions.getAllExtensions === "function" ? browserSession.extensions.getAllExtensions() : []),
    };
  }
  if (browserSession && typeof browserSession.loadExtension === "function") {
    return {
      supported: true,
      session: browserSession,
      load: (dirPath, opts) => browserSession.loadExtension(dirPath, opts),
      remove: (id) => browserSession.removeExtension?.(id),
      getAll: () => (typeof browserSession.getAllExtensions === "function" ? browserSession.getAllExtensions() : []),
    };
  }
  return {
    supported: false,
    session: browserSession,
    load: null,
    remove: null,
    getAll: () => [],
  };
}

function isPathInsideBase(targetPath, baseDir) {
  const isWin = platform === "win32";
  const a = isWin ? targetPath.toLowerCase() : targetPath;
  const b = isWin ? baseDir.toLowerCase() : baseDir;
  const prefix = b.endsWith(path.sep) ? b : `${b}${path.sep}`;
  return a === b || a.startsWith(prefix);
}

function validateExtensionDirectory(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error("Extension directory path is required.");
  }
  const trimmed = rawPath.trim();
  if (trimmed.includes("\0")) {
    throw new Error("Extension directory path contains invalid null characters.");
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes("..")) {
    throw new Error("Extension directory path must not contain path traversal segments.");
  }
  const resolved = path.resolve(trimmed);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`Extension directory does not exist: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new Error("Extension path must point to an unpacked extension directory containing manifest.json.");
  }
  const canonicalPath = fs.realpathSync(resolved);
  const manifestPath = path.join(canonicalPath, "manifest.json");
  let manifestRealPath;
  let manifestStat;
  try {
    manifestRealPath = fs.realpathSync(manifestPath);
    manifestStat = fs.statSync(manifestRealPath);
  } catch {
    throw new Error("Extension directory is missing manifest.json.");
  }
  if (!isPathInsideBase(manifestRealPath, canonicalPath)) {
    throw new Error("Extension manifest.json must resolve inside the extension directory (symlink escape rejected).");
  }
  if (!manifestStat.isFile()) {
    throw new Error("Extension manifest.json must be a regular file.");
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestRealPath, "utf8"));
  } catch {
    throw new Error("Extension manifest.json is not valid JSON.");
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("Extension manifest.json must be a JSON object.");
  }
  const manifestVersion = Number(manifest.manifest_version);
  if (manifestVersion !== 2 && manifestVersion !== 3) {
    throw new Error("Extension manifest_version must be 2 or 3.");
  }
  const name = typeof manifest.name === "string" ? manifest.name.trim() : "";
  if (!name) {
    throw new Error("Extension manifest.json requires a non-empty name.");
  }
  const permissions = Array.isArray(manifest.permissions)
    ? manifest.permissions.filter(item => typeof item === "string")
    : [];
  const hostPermissions = Array.isArray(manifest.host_permissions)
    ? manifest.host_permissions.filter(item => typeof item === "string")
    : [];
  return {
    path: canonicalPath,
    name,
    version: typeof manifest.version === "string" ? manifest.version.trim() : "",
    description: typeof manifest.description === "string" ? manifest.description.trim() : "",
    manifestVersion,
    permissions: Array.from(new Set([...permissions, ...hostPermissions])),
  };
}

async function restoreManagedExtensions(explicitSession = null, { force = false } = {}) {
  loadBrowserSettings();
  const api = resolveBrowserExtensionApi(explicitSession);
  if (!api.supported || typeof api.load !== "function" || !api.session) {
    return { restored: 0, failed: 0 };
  }
  if (!force && extensionsRestoredSessions.has(api.session)) {
    return { restored: 0, failed: 0, skipped: true };
  }
  extensionsRestoredSessions.add(api.session);
  const existing = Array.isArray(browserSettings.managedExtensions) ? browserSettings.managedExtensions : [];
  if (existing.length === 0) return { restored: 0, failed: 0 };

  const liveList = Array.isArray(api.getAll()) ? api.getAll() : [];
  const liveById = new Map();
  const liveByPath = new Map();
  for (const ext of liveList) {
    if (ext?.id) liveById.set(ext.id, ext);
    if (ext?.path) liveByPath.set(ext.path, ext);
  }

  let restored = 0;
  let failed = 0;
  let changed = false;
  const nextExtensions = [];
  for (const record of existing) {
    if (record.enabled === false) {
      nextExtensions.push(record);
      continue;
    }
    try {
      const meta = validateExtensionDirectory(record.path);
      const alreadyLive = liveById.get(record.id) || liveByPath.get(meta.path);
      let nextId = record.id;
      if (alreadyLive) {
        if (typeof alreadyLive.id === "string" && alreadyLive.id.trim() && alreadyLive.id !== record.id) {
          nextId = alreadyLive.id.trim();
          changed = true;
        }
      } else {
        const loaded = await api.load(meta.path, { allowFileAccess: false });
        restored += 1;
        if (typeof loaded?.id === "string" && loaded.id.trim() && loaded.id !== record.id) {
          nextId = loaded.id.trim();
          changed = true;
        }
      }
      nextExtensions.push({
        ...record,
        id: nextId,
        name: meta.name,
        version: meta.version,
        description: meta.description,
        path: meta.path,
        permissions: meta.permissions,
      });
    } catch (error) {
      failed += 1;
      appendDesktopLog(`[desktop] failed to restore managed extension ${record.id || record.path}: ${error?.message || error}`);
      nextExtensions.push(record);
    }
  }
  if (changed) {
    saveBrowserSettings({ ...browserSettings, managedExtensions: nextExtensions });
  }
  if (restored > 0 || changed) {
    publishExtensionsChanged();
  }
  return { restored, failed };
}

function listExtensions() {
  loadBrowserSettings();
  const api = resolveBrowserExtensionApi();
  const liveList = Array.isArray(api.getAll()) ? api.getAll() : [];
  const liveById = new Map();
  for (const ext of liveList) {
    if (ext && typeof ext.id === "string" && ext.id) {
      liveById.set(ext.id, ext);
    }
  }
  const persisted = Array.isArray(browserSettings.managedExtensions) ? browserSettings.managedExtensions : [];
  const items = [];
  const seen = new Set();
  for (const record of persisted) {
    const live = liveById.get(record.id);
    seen.add(record.id);
    items.push({
      ...record,
      name: live?.name || record.name,
      version: live?.version || record.version,
      loaded: Boolean(live),
      managed: true,
    });
  }
  for (const [id, live] of liveById.entries()) {
    if (seen.has(id)) continue;
    items.push({
      id,
      name: live?.name || id,
      version: live?.version || "",
      description: live?.manifest?.description || "",
      path: live?.path || "",
      enabled: true,
      permissions: Array.isArray(live?.manifest?.permissions) ? live.manifest.permissions : [],
      loadedAt: 0,
      loaded: true,
      managed: false,
    });
  }
  return {
    supported: api.supported,
    toolbarVisible: browserSettings.extensionsToolbarVisible !== false,
    extensions: items,
  };
}

function publishExtensionsChanged() {
  const snapshot = listExtensions();
  for (const window of getMainWindows()) {
    if (window && !window.isDestroyed?.()) {
      window.webContents.send("minicode:embeddedBrowser:extensionsChanged", snapshot);
    }
  }
  return snapshot;
}

async function loadExtension(payload = {}) {
  loadBrowserSettings();
  if (payload?.allowFileAccess === true) {
    throw new Error("Enabling file:// access for browser extensions is not permitted.");
  }
  const meta = validateExtensionDirectory(payload.path ?? payload.extensionPath);
  const api = resolveBrowserExtensionApi();
  let extensionId = "";
  let runtimeLoaded = false;
  let loadWarning = "";
  if (api.supported && typeof api.load === "function") {
    // W10DW4-03: Always force allowFileAccess: false to prevent renderer privilege escalation.
    const loaded = await api.load(meta.path, { allowFileAccess: false });
    extensionId = typeof loaded?.id === "string" && loaded.id.trim() ? loaded.id.trim() : "";
    runtimeLoaded = true;
  } else {
    loadWarning = "Electron session.extensions API is unavailable in this runtime; recorded extension metadata locally.";
  }
  if (!extensionId) {
    extensionId = `ext_${createHash("sha256").update(meta.path).digest("hex").slice(0, 16)}`;
  }
  const now = Date.now();
  const existing = Array.isArray(browserSettings.managedExtensions) ? browserSettings.managedExtensions : [];
  const nextRecord = {
    id: extensionId,
    name: meta.name,
    version: meta.version,
    description: meta.description,
    path: meta.path,
    enabled: true,
    permissions: meta.permissions,
    loadedAt: now,
  };
  const nextExtensions = [
    ...existing.filter(item => item.id !== extensionId && item.path !== meta.path),
    nextRecord,
  ];
  saveBrowserSettings({ ...browserSettings, managedExtensions: nextExtensions });
  const snapshot = publishExtensionsChanged();
  return {
    ok: true,
    extension: { ...nextRecord, loaded: runtimeLoaded, managed: true },
    ...(loadWarning ? { warning: loadWarning } : {}),
    ...snapshot,
  };
}

async function removeExtension(payload = {}) {
  loadBrowserSettings();
  const id = typeof payload.id === "string" ? payload.id.trim() : "";
  if (!id) throw new Error("Extension id is required.");
  const api = resolveBrowserExtensionApi();
  if (api.supported && typeof api.remove === "function") {
    try { await api.remove(id); } catch { /* extension may already be unloaded */ }
  }
  const existing = Array.isArray(browserSettings.managedExtensions) ? browserSettings.managedExtensions : [];
  const nextExtensions = existing.filter(item => item.id !== id);
  saveBrowserSettings({ ...browserSettings, managedExtensions: nextExtensions });
  const snapshot = publishExtensionsChanged();
  return { ok: true, id, ...snapshot };
}

async function setExtensionEnabled(payload = {}) {
  loadBrowserSettings();
  const id = typeof payload.id === "string" ? payload.id.trim() : "";
  if (!id) throw new Error("Extension id is required.");
  if (typeof payload.enabled !== "boolean") {
    throw new TypeError("enabled must be a boolean.");
  }
  const existing = Array.isArray(browserSettings.managedExtensions) ? browserSettings.managedExtensions : [];
  const target = existing.find(item => item.id === id);
  if (!target) throw new Error(`Extension not found: ${id}`);
  const api = resolveBrowserExtensionApi();
  let nextId = id;
  let meta = null;
  if (payload.enabled) {
    meta = validateExtensionDirectory(target.path);
    if (api.supported && typeof api.load === "function") {
      const loaded = await api.load(meta.path, { allowFileAccess: false });
      if (typeof loaded?.id === "string" && loaded.id.trim()) {
        nextId = loaded.id.trim();
      }
    }
  } else if (api.supported && typeof api.remove === "function") {
    try { await api.remove(id); } catch { /* ignore if not loaded */ }
  }
  const nextExtensions = existing
    .filter(item => item.id === id || item.id !== nextId)
    .map(item => (item.id === id
      ? {
          ...item,
          id: nextId,
          ...(meta ? { name: meta.name, version: meta.version, description: meta.description, path: meta.path, permissions: meta.permissions } : {}),
          enabled: payload.enabled,
        }
      : item));
  saveBrowserSettings({ ...browserSettings, managedExtensions: nextExtensions });
  const snapshot = publishExtensionsChanged();
  return { ok: true, id: nextId, previousId: id, enabled: payload.enabled, ...snapshot };
}

function setExtensionsToolbarVisible(payload = {}) {
  loadBrowserSettings();
  const visible = typeof payload === "boolean" ? payload : payload?.visible;
  if (typeof visible !== "boolean") {
    throw new TypeError("extensionsToolbarVisible requires a boolean value.");
  }
  saveBrowserSettings({ ...browserSettings, extensionsToolbarVisible: visible });
  const snapshot = publishExtensionsChanged();
  return { ok: true, toolbarVisible: visible, ...snapshot };
}

function setBrowserSettings(payload = {}) {
  loadBrowserSettings();
  const origin = normalizeOrigin(payload.origin);
  const permission = String(payload.permission || "");
  if (payload.origin != null && String(payload.origin).trim() && !origin) {
    throw new Error("Browser site permissions require a valid HTTP or HTTPS origin.");
  }
  if (permission && !origin) throw new Error("Browser site permissions require a valid origin.");
  if (origin && permission) {
    if (!SITE_PERMISSIONS.has(permission)) throw new Error("Unsupported browser site permission.");
  }
  const next = { ...browserSettings, sitePermissions: { ...browserSettings.sitePermissions } };
  for (const key of ["browserEnabled", "deviceToolbarAlwaysOnNewTabs", "promptForDownloadLocation"]) {
    if (payload[key] !== undefined) {
      if (typeof payload[key] !== "boolean") throw new Error(`${key} must be a boolean.`);
      next[key] = payload[key];
    }
  }
  if (payload.downloadDirectory !== undefined) next.downloadDirectory = payload.downloadDirectory;
  if (payload.browserUse !== undefined) next.browserUse = updateBrowserUsePermissions(permissionDocument(browserSettings), payload.browserUse, getBrowserUseRequirements());
  if (origin && permission) {
    const current = new Set(next.sitePermissions[origin] || []);
    if (payload.allowed) current.add(permission); else current.delete(permission);
    if (current.size) next.sitePermissions[origin] = Array.from(current).sort();
    else delete next.sitePermissions[origin];
    const policy = readSitePolicy();
    policy.origins[origin] ??= {};
    for (const category of LEGACY_SITE_CATEGORIES[permission]) policy.origins[origin][category] = payload.allowed ? "allow" : "block";
    next.sitePolicy = policy;
    const meta = effectiveSitePolicyMeta();
    recordSiteDecisionTimes(meta, origin, policy.origins[origin], LEGACY_SITE_CATEGORIES[permission]);
    saveBrowserSettings(next);
    saveSitePolicyMeta(meta);
    for (const entry of views.values()) {
      for (const category of LEGACY_SITE_CATEGORIES[permission]) entry.documentGrants.get(origin)?.delete(category);
      void presentGuestPermission(entry);
    }
    return getBrowserSettings(origin);
  }
  saveBrowserSettings(next);
  return getBrowserSettings(origin);
}

function guestPermissionDecision(entry, origin, categories, policy) {
  let decision = "allow";
  for (const category of categories) {
    const setting = effectiveSiteSetting(origin, category, policy);
    if (setting === "block") return "block";
    if (setting !== "allow" && category !== "usb" && !entry?.documentGrants?.get(origin)?.has(category)) decision = "ask";
  }
  return decision;
}

function guestPermissionContext(contents, permission, requestingOrigin, details = {}) {
  // Electron reports the top-level WebContents for subframes and null for
  // documentless checks. Only an identified document can own one-time grants.
  const entry = contents && entriesByWebContentsId.get(contents.id);
  if (contents && (contents.isDestroyed() || entry?.view?.webContents !== contents)) return null;
  const origin = normalizeOrigin(requestingOrigin || details.requestingUrl || details.securityOrigin
    || (details.isMainFrame === false ? "" : contents?.getURL()));
  const categories = permissionCategories(permission, details);
  if (!origin || !categories.length) return null;
  return { entry, origin, categories, decision: guestPermissionDecision(entry, origin, categories, readSitePolicy()) };
}

function permissionCategories(permission, details) {
  if (permission === "media") {
    const types = details.mediaTypes ?? (details.mediaType && details.mediaType !== "unknown" ? [details.mediaType] : ["video", "audio"]);
    if (!Array.isArray(types) || types.some(type => type !== "video" && type !== "audio")) return [];
    return types.map(type => type === "video" ? "camera" : "microphone");
  }
  return SITE_CATEGORIES.some(item => item.id === permission && !["sound", "images", "javascript", "popups", "cookies", "ads", "backgroundSync", "embeddedContent", "pdfDocuments", "insecureContent", "automaticDownloads"].includes(permission)) ? [permission] : [];
}

const pendingGuestPermissionPrompts = new Map();
const inlinePermissionPromptWindows = new Set();

function setPermissionPromptMode(webContentsId, mode) {
  if (typeof webContentsId !== "number") return { mode: "dialog" };
  const normalized = mode === "inline" ? "inline" : "dialog";
  if (normalized === "inline") inlinePermissionPromptWindows.add(webContentsId);
  else inlinePermissionPromptWindows.delete(webContentsId);
  return { mode: normalized };
}

function respondGuestPermission(request, senderWebContentsId) {
  const requestId = typeof request?.requestId === "string" ? request.requestId.trim() : "";
  const decision = request?.decision;
  if (!requestId || !["allow-once", "allow", "block", "dismiss"].includes(decision)) {
    return { ok: false, handled: false };
  }
  const pending = pendingGuestPermissionPrompts.get(requestId);
  if (!pending || senderWebContentsId !== pending.ownerWebContentsId || !pending.isCurrent()) {
    return { ok: false, handled: false };
  }
  pendingGuestPermissionPrompts.delete(requestId);
  const response = decision === "dismiss" ? -1 : decision === "allow" ? 2 : decision === "allow-once" ? 1 : 0;
  pending.resolve({ response });
  return { ok: true, handled: true };
}

function requestGuestPermission(contents, permission, callback, details) {
  const context = guestPermissionContext(contents, permission, "", details);
  if (!context?.entry) { callback(false); return; }
  const { entry, origin, categories, decision } = context;
  // A standalone popup has no browser-panel owner to present a new prompt.
  if (decision !== "ask" || entry.standaloneWindow) { callback(decision === "allow"); return; }
  entry.permissionRequests.add({ origin, categories, callback, controller: null });
  void presentGuestPermission(entry);
}

// Codex 26.1218.102019 (49173), early-bootstrap-601, eyZ.matches and
// transferPresentation. A prompt belongs to one visible mount. Moving the
// page retires its presentation, while the original Chromium callback waits.
function canPresentGuestPermission(entry) {
  const guest = entry.view?.webContents;
  // WebContentsView yields its pixels to the active permission popover.
  // This exception ends with that exact prompt, even on the same page.
  const coveredByPrompt = entry.permissionPrompt?.promptId && entry.permissionPrompt.promptId === entry.permissionOcclusionId;
  return (entry.presented || coveredByPrompt) && !entry.pendingTeardown && !entry.awaitingHandoff
    && views.get(entry.key) === entry && activeViewIds.get(entry.windowInstanceId) === entry.id
    && guest && !guest.isDestroyed() && entriesByWebContentsId.get(guest.id) === entry
    && getWindowByInstanceId(entry.windowInstanceId) === entry.window
    && !entry.window.isDestroyed() && !entry.window.webContents.isDestroyed?.();
}

function closeInlinePermission(entry, request) {
  const requestId = request.promptId;
  if (!requestId) return;
  request.promptId = null;
  entry.permissionOcclusionId = null;
  pendingGuestPermissionPrompts.delete(requestId);
  if (!entry.window.isDestroyed() && !entry.window.webContents.isDestroyed?.()) {
    emit(entry, "permission-resolved", { requestId });
  }
}

function pauseGuestPermission(entry, request = entry.permissionPrompt) {
  if (!request) return;
  request.controller?.abort();
  closeInlinePermission(entry, request);
}

function settleGuestPermissions(entry) {
  if (!entry.permissionRequests.size) return;
  const policy = readSitePolicy();
  for (const request of entry.permissionRequests) {
    const decision = guestPermissionDecision(entry, request.origin, request.categories, policy);
    if (decision === "ask") continue;
    entry.permissionRequests.delete(request);
    pauseGuestPermission(entry, request);
    request.callback(decision === "allow");
  }
}

function dismissGuestPermissions(entry) {
  entry.usbChooser?.controller.abort();
  for (const request of entry.permissionRequests) {
    entry.permissionRequests.delete(request);
    pauseGuestPermission(entry, request);
    request.callback(false);
  }
}

async function presentGuestPermission(entry) {
  settleGuestPermissions(entry);
  if (entry.permissionPrompt || !entry.permissionRequests.size || !canPresentGuestPermission(entry)) return;
  const request = entry.permissionRequests.values().next().value;
  const { origin, categories } = request;
  const description = categories.map(category => browserText(...PERMISSION_LABELS[category])).join(browserText(", ", "、"));
  // The callback remains owned by this page while its tab is hidden. Native
  // presentation can be cancelled independently of the permission decision.
  const controller = new AbortController();
  request.controller = controller;
  entry.permissionPrompt = request;
  const { window: owner, view, conversationId, mountGeneration, navigationVersion } = entry;
  const ownerWebContentsId = owner.webContents.id;
  const isCurrent = () => !controller.signal.aborted && entry.permissionRequests.has(request)
    && entry.window === owner && entry.view === view && entry.conversationId === conversationId
    && entry.mountGeneration === mountGeneration && entry.navigationVersion === navigationVersion
    && canPresentGuestPermission(entry) && owner.webContents.id === ownerWebContentsId;
  const useInlineBar = typeof ownerWebContentsId === "number" && inlinePermissionPromptWindows.has(ownerWebContentsId);
  try {
    let response = 0;
    if (useInlineBar) {
      const requestId = randomUUID();
      request.promptId = requestId;
      response = (await new Promise((resolve) => {
        const onAbort = () => {
          pendingGuestPermissionPrompts.delete(requestId);
          resolve({ response: 0 });
        };
        if (controller.signal.aborted) {
          resolve({ response: 0 });
          return;
        }
        controller.signal.addEventListener("abort", onAbort, { once: true });
        pendingGuestPermissionPrompts.set(requestId, {
          entry,
          isCurrent,
          ownerWebContentsId,
          resolve: (result) => {
            controller.signal.removeEventListener("abort", onAbort);
            resolve(result);
          },
        });
        emit(entry, "permission-requested", {
          requestId,
          origin,
          embeddingOrigin: normalizeOrigin(view.webContents.getURL()) || origin,
          permission: categories[0],
          categories,
          description,
        });
      })).response;
    } else {
      ({ response } = await dialog.showMessageBox(entry.window, { type: "question", message: browserText(`Allow ${new URL(origin).hostname} to access ${description}?`, `允许 ${new URL(origin).hostname} 访问${description}吗？`),
        buttons: [browserText("Block", "阻止"), browserText("Allow this time", "本次允许"), browserText("Allow", "允许")], defaultId: 0, cancelId: 0, noLink: true,
        signal: controller.signal }));
    }
    if (!isCurrent()) return;
    const setting = categories.map(category => effectiveSiteSetting(origin, category));
    if (![0, 1, 2].includes(response) || setting.includes("block") || request.active?.() === false) {
      entry.permissionRequests.delete(request);
      request.callback(false);
      return;
    }
    if (response === 1) {
      grantDocumentPermissions(entry, origin, categories);
    } else {
      const policy = readSitePolicy();
      policy.origins[origin] ??= {};
      for (const category of categories) policy.origins[origin][category] = response === 2 ? "allow" : "block";
      const legacy = { ...browserSettings.sitePermissions }; delete legacy[origin];
      const meta = effectiveSitePolicyMeta();
      recordSiteDecisionTimes(meta, origin, policy.origins[origin], categories);
      saveBrowserSettings({ ...browserSettings, sitePermissions: legacy, sitePolicy: policy });
      saveSitePolicyMeta(meta);
      for (const peer of views.values()) {
        for (const category of categories) peer.documentGrants.get(origin)?.delete(category);
        if (peer !== entry) settleGuestPermissions(peer);
      }
    }
    entry.permissionRequests.delete(request);
    request.callback(response !== 0);
  } catch (error) {
    if (!controller.signal.aborted && entry.permissionRequests.delete(request)) {
      request.callback(false);
      emit(entry, "error", { error: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    closeInlinePermission(entry, request);
    entry.permissionPrompt = null;
    void presentGuestPermission(entry);
  }
}

function usbIdentity(device) {
  return JSON.stringify([device.vendorId, device.productId, device.serialNumber || device.deviceId]);
}

function usbPermissionAllowed({ deviceType, origin, device }) {
  if (deviceType !== "usb" || effectiveSiteSetting(origin, "usb") === "block") return false;
  return [...readSitePolicy().devices, ...sessionDeviceGrants.values()].some(item => item.origin === origin && item.deviceKey === usbIdentity(device));
}

function cancelUsbChoices(origin) {
  for (const { usbChooser } of views.values()) {
    if (usbChooser && (!origin || usbChooser.origin === origin)) usbChooser.controller.abort();
  }
}

async function selectUsbDevice(event, details, callback) {
  event.preventDefault();
  const frame = details?.frame;
  if (!frame || frame.isDestroyed?.() || frame.detached || !frame.top || !details.deviceList?.length) {
    callback("");
    return;
  }
  const entry = [...views.values()].find(item => item.view && !item.view.webContents.isDestroyed()
    && item.view.webContents.mainFrame === frame.top);
  const origin = normalizeOrigin(frame.url);
  if (!entry || entry.usbChooser || !origin || effectiveSiteSetting(origin, "usb") === "block") { callback(""); return; }
  const contents = entry.view.webContents;
  const ownsView = captureGuestOwner(entry, contents);
  const { navigationVersion, documentVersion } = entry;
  const current = () => ownsView() && views.get(entry.key) === entry
    && entry.navigationVersion === navigationVersion && entry.documentVersion === documentVersion
    && !frame.isDestroyed?.() && !frame.detached && frame.top === contents.mainFrame && normalizeOrigin(frame.url) === origin;
  if (!current()) { callback(""); return; }

  // The prompt belongs to this presentation only. Abort resolves Chromium
  // immediately even if a native dialog posts a late selection after closing.
  const controller = new AbortController();
  const chooser = { controller, origin, frame };
  entry.usbChooser = chooser;
  const finish = id => {
    if (entry.usbChooser !== chooser) return;
    entry.usbChooser = null;
    controller.signal.removeEventListener("abort", cancel);
    callback(id);
  };
  const cancel = () => finish("");
  controller.signal.addEventListener("abort", cancel, { once: true });
  let selected = "";
  try {
    const choices = details.deviceList.map(device => ({
      id: device.deviceId, deviceKey: usbIdentity(device), persistent: Boolean(device.serialNumber),
      name: device.productName || device.manufacturerName || "USB device",
    }));
    const { response } = await dialog.showMessageBox(entry.window, { type: "question", message: `${new URL(origin).hostname} wants to connect to a USB device`,
      buttons: [...choices.map(item => item.name), "Cancel"], defaultId: choices.length, cancelId: choices.length, noLink: true,
      signal: controller.signal });
    if (controller.signal.aborted || !current() || effectiveSiteSetting(origin, "usb") === "block") return;
    const choice = choices[response];
    const device = details.deviceList[response];
    if (!choice?.id || device?.deviceId !== choice.id || usbIdentity(device) !== choice.deviceKey) return;
    const grantedAt = Date.now();
    const grant = { id: randomUUID(), origin, name: choice.name, deviceKey: choice.deviceKey };
    if (choice.persistent) {
      const policy = readSitePolicy();
      policy.devices = [...policy.devices.filter(item => item.origin !== origin || item.deviceKey !== grant.deviceKey), grant];
      saveBrowserSettings({ ...browserSettings, sitePolicy: policy });
      const meta = effectiveSitePolicyMeta();
      meta.deviceGrantedAt[grant.id] = grantedAt;
      saveSitePolicyMeta(meta);
    } else sessionDeviceGrants.set(grant.id, { ...grant, grantedAt });
    selected = choice.id;
  } catch (error) {
    if (!controller.signal.aborted && current()) emit(entry, "error", { error: error instanceof Error ? error.message : String(error) });
  } finally {
    finish(selected);
  }
}

async function handlePasswordSubmission(event, payload) {
  const entry = entriesByWebContentsId.get(event.sender.id);
  const frame = event.senderFrame;
  if (!entry || !browserPersonalData || !frame || frame.detached || frame.isDestroyed?.()) return false;
  const ownsView = captureGuestOwner(entry, event.sender);
  if (!ownsView() || views.get(entry.key) !== entry) return false;
  const pageOrigin = normalizeOrigin(event.sender.getURL?.() || entry.url);
  const origin = normalizeOrigin(frame.url);
  // Allow top-level mainFrame as well as verified same-origin embedded login iframes; never cross-origin or detached/synthetic frames.
  const isSameOriginSubFrame = Boolean(
    frame !== event.sender.mainFrame
    && frame.top === event.sender.mainFrame
    && frame.parent
    && pageOrigin
    && origin === pageOrigin
  );
  const isAllowedFrame = frame === event.sender.mainFrame || isSameOriginSubFrame;
  if (!isAllowedFrame || !origin || payload?.origin !== origin || payload.documentUrl !== frame.url
    || typeof payload.username !== "string" || typeof payload.password !== "string" || !payload.password
    || payload.oldPassword !== undefined && typeof payload.oldPassword !== "string" || entry.passwordSaveOwner?.()) return false;
  entry.passwordSaveOwner = ownsView;
  try {
    const repository = browserPersonalData;
    const prompt = repository.preparePasswordSave(payload);
    if (!prompt) return false;
    const { response } = await dialog.showMessageBox(entry.window, { type: "question", message: prompt.id ? browserText("Update password?", "更新密码？") : browserText("Save password?", "保存密码？"),
      detail: [new URL(origin).hostname, prompt.username].filter(Boolean).join("\n"), buttons: [browserText("Not now", "暂不"), prompt.id ? browserText("Update", "更新") : browserText("Save", "保存")], defaultId: 0, cancelId: 0, noLink: true });
    // A form normally navigates while this confirmation is open. Keep the
    // captured origin, and require the same still-presented conversation view.
    if (response !== 1 || !ownsView() || views.get(entry.key) !== entry || browserPersonalData !== repository) return false;
    return repository.confirmPasswordSave(prompt, payload.password);
  } catch (error) {
    if (!ownsView() || views.get(entry.key) !== entry) return false;
    let message = (error instanceof Error ? error.message : String(error)).replaceAll(payload.password, "[redacted]");
    if (payload.oldPassword) message = message.replaceAll(payload.oldPassword, "[redacted]");
    emit(entry, "error", { error: message });
    return false;
  } finally {
    if (entry.passwordSaveOwner === ownsView) entry.passwordSaveOwner = null;
  }
}

function handleLinkClick(event, payload) {
  const entry = entriesByWebContentsId.get(event.sender.id);
  const frame = event.senderFrame;
  if (!entry || !entry.presented || frame !== event.sender.mainFrame || !frame
    || frame.detached || frame.isDestroyed()
    || views.get(entry.key) !== entry || payload.documentUrl !== frame.url
    || !normalizeOrigin(frame.url) || !normalizeOrigin(payload.url)) return false;
  const { ctrlKey, metaKey, altKey, shiftKey } = payload.modifiers;
  const primary = platform === "darwin" ? metaKey && !ctrlKey : ctrlKey && !metaKey;
  const shortcut = getShortcutPreferences().externalBrowserLinkShortcut;
  const matches = shortcut === "alt" ? altKey && !ctrlKey && !metaKey && !shiftKey
    : (shortcut === "primary" || shortcut === "primaryShift") && primary && !altKey && shiftKey === (shortcut === "primaryShift");
  if (!matches) return false;
  emit(entry, "external-link-request", { requestedUrl: payload.url });
  return true;
}

function ownerWebContentsIdForEntry(entry) {
  const win = getWindowByInstanceId(entry?.windowInstanceId);
  return win && !win.isDestroyed() ? win.webContents?.id ?? null : null;
}

function navigateGuestDirection(entry, direction) {
  const wc = entry?.view?.webContents;
  if (!wc || wc.isDestroyed()) return false;
  const history = wc.navigationHistory;
  if (direction === "back") {
    if (history && typeof history.canGoBack === "function" ? history.canGoBack() : wc.canGoBack?.()) {
      if (history && typeof history.goBack === "function") history.goBack();
      else wc.goBack?.();
      return true;
    }
    return false;
  }
  if (direction === "forward") {
    if (history && typeof history.canGoForward === "function" ? history.canGoForward() : wc.canGoForward?.()) {
      if (history && typeof history.goForward === "function") history.goForward();
      else wc.goForward?.();
      return true;
    }
    return false;
  }
  return false;
}

function handleMouseNavigation(event, payload) {
  const entry = entriesByWebContentsId.get(event.sender.id);
  if (!entry || views.get(entry.key) !== entry) return false;
  const direction = payload?.direction === "forward" ? "forward" : payload?.direction === "back" ? "back" : "";
  if (!direction) return false;
  return navigateGuestDirection(entry, direction);
}

function decodeDataUrlImage(rawUrl) {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(rawUrl || ""));
  if (!match) return null;
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length === 0 || bytes.length > MAX_DRAGGED_IMAGE_BYTES) return null;
  return { type: match[1], bytes: new Uint8Array(bytes) };
}

const DRAGGED_IMAGE_GRACE_MS = 2_000;
let draggedImageSeq = 0;

function scheduleDraggedImageCleanup(ownerId, record) {
  if (!record || record.released) return;
  if (record.cleanupTimer) clearTimeout(record.cleanupTimer);
  record.cleanupTimer = setTimeout(() => {
    record.cleanupTimer = null;
    if (activeDraggedImagesByOwnerWebContentsId.get(ownerId) === record) {
      activeDraggedImagesByOwnerWebContentsId.delete(ownerId);
    }
  }, DRAGGED_IMAGE_GRACE_MS);
  record.cleanupTimer.unref?.();
}

function handleImageDragStarted(event, payload) {
  const entry = entriesByWebContentsId.get(event.sender.id);
  if (!entry || views.get(entry.key) !== entry) return false;
  const url = typeof payload?.url === "string" ? payload.url.trim() : "";
  if (!url || !/^(?:https?|data|blob):/i.test(url)) return false;
  const ownerId = ownerWebContentsIdForEntry(entry);
  if (ownerId == null) return false;
  const previous = activeDraggedImagesByOwnerWebContentsId.get(ownerId);
  if (previous) {
    if (previous.cleanupTimer) {
      clearTimeout(previous.cleanupTimer);
      previous.cleanupTimer = null;
    }
    if (previous.fetchTimeoutTimer) {
      clearTimeout(previous.fetchTimeoutTimer);
      previous.fetchTimeoutTimer = null;
    }
    previous.released = true;
    // W10DW5-05: Abort superseded drag's in-flight network fetch immediately.
    try { previous.abortController?.abort?.(); } catch {}
    previous.abortController = null;
  }
  const inlineDataUrl = typeof payload?.dataUrl === "string" ? payload.dataUrl.trim() : "";
  const dragId = typeof payload?.dragId === "string" && payload.dragId.trim()
    ? payload.dragId.trim()
    : `drag_main_${++draggedImageSeq}_${Date.now()}`;
  const cached = decodeDataUrlImage(inlineDataUrl) ?? decodeDataUrlImage(url);
  const record = {
    dragId,
    url,
    alt: typeof payload?.alt === "string" ? payload.alt : "",
    documentUrl: typeof payload?.documentUrl === "string" ? payload.documentUrl : "",
    startedAt: Date.now(),
    cached,
    fetchSettled: Boolean(cached),
    pendingFetch: null,
    abortController: null,
    fetchTimeoutTimer: null,
    dragEnded: false,
    released: false,
    cleanupTimer: null,
    entry,
  };
  activeDraggedImagesByOwnerWebContentsId.set(ownerId, record);
  const clearFetchTimeout = () => {
    if (record.fetchTimeoutTimer) {
      clearTimeout(record.fetchTimeoutTimer);
      record.fetchTimeoutTimer = null;
    }
  };
  const finalizeFetch = () => {
    clearFetchTimeout();
    record.fetchSettled = true;
    record.pendingFetch = null;
    if (record.dragEnded && !record.released && activeDraggedImagesByOwnerWebContentsId.get(ownerId) === record) {
      scheduleDraggedImageCleanup(ownerId, record);
    }
  };
  const armFetchTimeout = (controller) => {
    clearFetchTimeout();
    const timeoutMs = draggedImageFetchTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
    record.fetchTimeoutTimer = setTimeout(() => {
      record.fetchTimeoutTimer = null;
      if (record.fetchSettled || record.released) return;
      try { controller?.abort?.(); } catch {}
      record.fetchSettled = true;
      record.pendingFetch = null;
      if (record.dragEnded && activeDraggedImagesByOwnerWebContentsId.get(ownerId) === record) {
        scheduleDraggedImageCleanup(ownerId, record);
      }
    }, timeoutMs);
    record.fetchTimeoutTimer.unref?.();
  };
  if (!record.cached && /^https?:/i.test(url) && typeof entry.view?.webContents?.session?.fetch === "function") {
    const decision = assessNavigationTarget(url, entry.conversationId, entry, { manualNavigation: false });
    const sameOriginAsPage = normalizeOrigin(url) && normalizeOrigin(url) === normalizeOrigin(entry.view.webContents.getURL?.() || entry.url);
    if (decision.allowed || (sameOriginAsPage && approvedPrivateOrigin(entry, url))) {
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      record.abortController = controller;
      armFetchTimeout(controller);
      record.pendingFetch = Promise.resolve(
        entry.view.webContents.session.fetch(url, controller ? { signal: controller.signal } : undefined),
      ).then(async (resp) => {
        if (!resp?.ok || record.released) return null;
        const contentType = String(resp.headers?.get?.("content-type") || "image/png").split(";")[0].trim();
        if (!contentType.startsWith("image/")) return null;
        const buf = await readBoundedResponseBytes(resp, MAX_DRAGGED_IMAGE_BYTES, controller);
        if (buf && buf.length > 0 && buf.length <= MAX_DRAGGED_IMAGE_BYTES && !record.released && activeDraggedImagesByOwnerWebContentsId.get(ownerId) === record) {
          record.cached = { type: contentType, bytes: new Uint8Array(buf) };
          return record.cached;
        }
        return null;
      }).catch(() => null).finally(finalizeFetch);
    } else {
      record.fetchSettled = true;
    }
  } else if (!record.cached && /^blob:/i.test(url) && typeof entry.view?.webContents?.executeJavaScript === "function") {
    const readBlobScript = `(async () => {
      const resp = await fetch(${JSON.stringify(url)});
      if (!resp.ok) return null;
      const blob = await resp.blob();
      if (!blob.size || blob.size > ${MAX_DRAGGED_IMAGE_BYTES}) return null;
      const mime = (blob.type && blob.type.startsWith("image/")) ? blob.type : "image/png";
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return "data:" + mime + ";base64," + btoa(binary);
    })()`;
    armFetchTimeout(null);
    record.pendingFetch = Promise.resolve(
      entry.view.webContents.executeJavaScript(readBlobScript, true),
    ).then((dataUrl) => {
      if (record.released) return null;
      const decoded = decodeDataUrlImage(dataUrl);
      if (decoded && activeDraggedImagesByOwnerWebContentsId.get(ownerId) === record) {
        record.cached = decoded;
        return decoded;
      }
      return null;
    }).catch(() => null).finally(finalizeFetch);
  } else {
    record.fetchSettled = true;
  }
  const win = getWindowByInstanceId(entry.windowInstanceId);
  if (win && !win.isDestroyed()) {
    win.webContents.send("minicode:embeddedBrowser:imageDragState", { active: true, dragId, url, alt: record.alt });
  }
  return true;
}

function handleImageDragEnded(event, payload) {
  const entry = entriesByWebContentsId.get(event.sender.id);
  if (!entry) return false;
  const ownerId = ownerWebContentsIdForEntry(entry);
  if (ownerId != null) {
    const record = activeDraggedImagesByOwnerWebContentsId.get(ownerId);
    const endedDragId = typeof payload?.dragId === "string" ? payload.dragId.trim() : "";
    if (record) {
      // Ignore stale dragend from an earlier superseded drag so a newer drag snapshot is never torn down.
      if (endedDragId && record.dragId && endedDragId !== record.dragId) {
        return true;
      }
      record.dragEnded = true;
      // Never interrupt an in-flight async fetch on dragend; defer grace-period cleanup until fetch settles.
      if (record.fetchSettled || !record.pendingFetch) {
        scheduleDraggedImageCleanup(ownerId, record);
      }
    }
    const win = getWindowByInstanceId(entry.windowInstanceId);
    if (win && !win.isDestroyed()) {
      win.webContents.send("minicode:embeddedBrowser:imageDragState", { active: false, dragId: endedDragId || null, url: null, alt: "" });
    }
  }
  return true;
}

function releaseDraggedImageRecord(ownerId, record) {
  if (!record) return;
  record.released = true;
  if (record.cleanupTimer) {
    clearTimeout(record.cleanupTimer);
    record.cleanupTimer = null;
  }
  if (record.fetchTimeoutTimer) {
    clearTimeout(record.fetchTimeoutTimer);
    record.fetchTimeoutTimer = null;
  }
  try { record.abortController?.abort?.(); } catch {}
  record.abortController = null;
  record.pendingFetch = null;
  record.cached = null;
  record.entry = null;
  if (activeDraggedImagesByOwnerWebContentsId.get(ownerId) === record) {
    activeDraggedImagesByOwnerWebContentsId.delete(ownerId);
  }
}

function clearDraggedImagesForEntry(entry) {
  if (!entry) return;
  for (const [ownerId, record] of Array.from(activeDraggedImagesByOwnerWebContentsId.entries())) {
    if (record?.entry === entry) {
      releaseDraggedImageRecord(ownerId, record);
    }
  }
}

function clearDraggedImagesForWindow(windowInstanceId) {
  if (!windowInstanceId) return;
  for (const [ownerId, record] of Array.from(activeDraggedImagesByOwnerWebContentsId.entries())) {
    if (record?.entry?.windowInstanceId === windowInstanceId) {
      releaseDraggedImageRecord(ownerId, record);
    }
  }
}

function clearAllDraggedImages() {
  for (const [ownerId, record] of Array.from(activeDraggedImagesByOwnerWebContentsId.entries())) {
    releaseDraggedImageRecord(ownerId, record);
  }
  activeDraggedImagesByOwnerWebContentsId.clear();
}

function readDraggedImageForOwner(ownerWebContentsId, rawUrl) {
  const record = activeDraggedImagesByOwnerWebContentsId.get(ownerWebContentsId);
  if (!record || record.released) return null;
  if (rawUrl && record.url !== rawUrl) return null;
  return record.cached ?? decodeDataUrlImage(record.url);
}

async function readDraggedImageForOwnerAsync(ownerWebContentsId, rawUrl, options = {}) {
  const record = activeDraggedImagesByOwnerWebContentsId.get(ownerWebContentsId);
  if (!record || record.released) return null;
  if (rawUrl && record.url !== rawUrl) return null;
  if (record.cached) return record.cached;
  if (record.pendingFetch) {
    const rawTimeout = options?.timeoutMs;
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.floor(rawTimeout)
      : draggedImageFetchTimeoutMs;
    let timer = null;
    let timedOut = false;
    try {
      await Promise.race([
        record.pendingFetch,
        new Promise((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            try { record.abortController?.abort?.(); } catch {}
            resolve(null);
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch {
      // Ignore fetch errors; fall through to null
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    if (timedOut) return null;
  }
  if (record.released) return null;
  if (rawUrl && record.url !== rawUrl) return null;
  return record.cached ?? decodeDataUrlImage(record.url);
}

function getAnnotationPolicy(_event, _payload) {
  return {
    enabled: true,
    allowSiteApi: true,
    canUseAnnotationMultiSelect: true,
  };
}

function handleAnnotationEvent(event, payload) {
  if (payload?.type === "annotation-toolbar") return annotationToolbars.receive(event, payload);
  const entry = entriesByWebContentsId.get(event.sender.id);
  if (!entry || views.get(entry.key) !== entry || !payload || typeof payload !== "object") return false;
  if (payload.type === "annotation-picker-state") {
    if (!entry.annotationPicker || !entry.presented || event.sender !== entry.view?.webContents || !event.senderFrame
      || event.senderFrame !== event.sender.mainFrame || !payload.markerContext
      || activeMarkerContext(entry)?.token !== payload.markerContext || typeof payload.suspended !== "boolean") return false;
    annotationToolbars.setSuspended(entry, payload.suspended);
    return true;
  }
  if (payload.type === "annotation-marker-clicked" || payload.type === "browser-sidebar-runtime-open-comment-preview"
    || payload.type === "browser-sidebar-runtime-close-comment-preview") return handleCommentMarker(entry, event, payload);
  emit(entry, "annotation-runtime", { annotationEvent: payload });
  return true;
}

function resolveWebMcpLimits() {
  const dynamic = typeof getWebMcpLimits === "function" ? getWebMcpLimits() : null;
  return normalizeWebMcpLimits(dynamic || browserSettings?.webMcpLimits || {
    maxTools: DEFAULT_WEBMCP_MAX_TOOLS,
    maxTotalDescriptorBytes: DEFAULT_WEBMCP_MAX_TOTAL_DESCRIPTOR_BYTES,
    maxRegistrationChanges: DEFAULT_WEBMCP_MAX_REGISTRATION_CHANGES,
  });
}

function getWebMcpPolicy(_event, _payload) {
  return {
    enabled: true,
    limits: resolveWebMcpLimits(),
  };
}

function handleWebMcpToolChange(event, payload) {
  const entry = entriesByWebContentsId.get(event?.sender?.id);
  if (!entry || views.get(entry.key) !== entry) return false;
  entry.webMcpGeneration += 1;
  entry.webMcpRegistrations.clear();
  emit(entry, "webmcp-tools-changed", {
    generation: entry.webMcpGeneration,
    origin: typeof payload?.origin === "string" ? payload.origin : normalizeOrigin(entry.url) || "",
    documentUrl: typeof payload?.documentUrl === "string" ? payload.documentUrl : entry.url || "",
  });
  return true;
}

function listSitePermissions() {
  return getSitePolicy().sites.map(({ origin }) => ({ origin, permissions: getBrowserSettings(origin).permissions }));
}

function removeSitePermissions({ origin: rawOrigin }) {
  const origin = normalizeOrigin(rawOrigin);
  if (!origin) throw new Error("Browser site permissions require a valid HTTP or HTTPS origin.");
  loadBrowserSettings();
  const next = { ...browserSettings, sitePermissions: { ...browserSettings.sitePermissions } };
  delete next.sitePermissions[origin];
  const policy = readSitePolicy();
  delete policy.origins[origin];
  policy.devices = policy.devices.filter(item => item.origin !== origin);
  next.sitePolicy = policy;
  saveBrowserSettings(next);
  const meta = effectiveSitePolicyMeta();
  delete meta.originUpdatedAt[origin];
  delete meta.permissionUpdatedAt[origin];
  saveSitePolicyMeta(meta);
  for (const [id, device] of sessionDeviceGrants) if (device.origin === origin) sessionDeviceGrants.delete(id);
  cancelUsbChoices(origin);
  for (const entry of views.values()) {
    entry.documentGrants.delete(origin);
    applyAudioPolicy(entry);
    void presentGuestPermission(entry);
  }
}

function availableDownloadPathIn(downloads, filename, activePaths = []) {
  const safeName = path.basename(String(filename || "download"));
  const extension = path.extname(safeName);
  const stem = path.basename(safeName, extension);
  let candidate = path.join(downloads, safeName);
  const reserved = new Set(activePaths.map(value => path.normalize(value)));
  for (let index = 1; fs.existsSync(candidate) || reserved.has(candidate); index += 1) {
    candidate = path.join(downloads, `${stem} (${index})${extension}`);
  }
  return candidate;
}

function availableDownloadPath(filename) {
  return availableDownloadPathIn(browserSettings.downloadDirectory ?? app.getPath("downloads"), filename,
    Array.from(downloadItems.values(), item => item.getSavePath()));
}

function assertViewId(value) {
  const id = typeof value === "string" ? value.trim() : "";
  if (!ID_PATTERN.test(id)) throw new Error("Invalid embedded browser tab id.");
  return id;
}

function requireConversationId(value) {
  const conversationId = typeof value === "string" ? value.trim() : "";
  if (!conversationId) throw new Error("Embedded browser commands require a conversation owner.");
  return conversationId;
}

function conversationIdFrom(payload = {}) {
  return requireConversationId(payload.conversation_id || payload.conversationId);
}

function requireWindow(windowInstanceId) {
  const window = getWindowByInstanceId(windowInstanceId);
  if (!window || window.isDestroyed()) throw new Error("Embedded browser window owner is unavailable.");
  return window;
}

function viewKey(windowInstanceId, id) {
  return JSON.stringify([windowInstanceId, id]);
}

function isAllowedNavigationUrl(value) {
  if (value === "about:blank") return true;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function approvedPrivateOrigin(entry, value) {
  const origin = normalizeOrigin(value);
  return Boolean(origin && entry?.approvedPrivateOrigins instanceof Set && entry.approvedPrivateOrigins.has(origin));
}

// The guest session shares one native proxy. A URL entered in the main
// renderer is a manual destination, not a private-network grant for an agent
// or a grant to every page sharing that session.
function loopbackOrigin(value) {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && isExplicitLoopbackHost(parsed.hostname)
      ? parsed.origin : "";
  } catch { return ""; }
}

function manualLoopbackOrigin(entry) {
  if (!entry || entry.agentControls.size || entry.isSuspended || entry.pendingTeardown) return "";
  const pending = pendingNavigations.get(entry.key);
  if (pending) return pending.manualLoopbackOrigin || "";
  return entry.manualNavigation ? entry.manualLoopbackOrigin || "" : "";
}

function collectApprovedBrowserOrigins() {
  const origins = new Set();
  for (const entry of views.values()) {
    if (entry?.approvedPrivateOrigins instanceof Set) {
      for (const origin of entry.approvedPrivateOrigins) {
        if (origin) origins.add(origin);
      }
    }
    const manual = manualLoopbackOrigin(entry);
    if (manual) origins.add(manual);
    if (entry?.url && ownedPreviewTarget(entry.url, entry.conversationId)) {
      const origin = normalizeOrigin(entry.url);
      if (origin) origins.add(origin);
    }
  }
  return origins;
}

function syncNativeBrowserTargets() {
  if (!nativeBrowserProxy || typeof nativeBrowserProxy.setApprovedOrigins !== "function") {
    return Promise.resolve(false);
  }
  return Promise.resolve(nativeBrowserProxy.setApprovedOrigins(collectApprovedBrowserOrigins())).catch(() => false);
}

async function awaitNativeBrowserProxyReady(session, targetsPromise = null, timeoutMs = NATIVE_PROXY_READY_TIMEOUT_MS) {
  const waiters = [];
  const attachPromise = session ? sessionNativeProxyAttach.get(session) : null;
  if (attachPromise) waiters.push(attachPromise);
  if (targetsPromise) waiters.push(targetsPromise);
  if (waiters.length === 0) return;
  let timer = null;
  try {
    await Promise.race([
      Promise.allSettled(waiters),
      new Promise((resolve) => {
        timer = setTimeout(resolve, Math.max(20, Number(timeoutMs) || NATIVE_PROXY_READY_TIMEOUT_MS));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function ownedPreviewTarget(value, conversationId) {
  try { return Boolean(isOwnedPreviewUrl(value, conversationId)); } catch { return false; }
}

function isManualNavigation(entry, control = {}) {
  return !control.agentControl && !entry?.agentControls?.size
    && (control.manualNavigation === true || entry?.manualNavigation === true);
}

function assessNavigationTarget(value, conversationId = "", entry = null, control = {}) {
  if (value === "about:blank") return { allowed: true, risk: "blank", reason: "" };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { allowed: false, risk: "invalid", reason: "Navigation URL is invalid." };
  }
  const manual = isManualNavigation(entry, control);
  const localFile = parsed.protocol === "file:" && (!parsed.hostname || parsed.hostname === "localhost");
  if (!isAllowedNavigationUrl(value) && !(manual && localFile)) {
    return { allowed: false, risk: "invalid", reason: "Only HTTP and HTTPS pages can be opened in the embedded browser." };
  }
  if (parsed.username || parsed.password) {
    return { allowed: false, risk: "credentials", reason: "Embedded browser URLs must not contain credentials." };
  }
  // Only the authenticated main-renderer IPC supplies this control option.
  // Page navigation keeps that mode until authenticated Agent control claims it.
  if (manual) return { allowed: true, risk: "manual", reason: "" };
  let assessment = null;
  if (typeof assessBrowserNavigationPolicy === "function") {
    try { assessment = assessBrowserNavigationPolicy(value); } catch (error) {
      return { allowed: false, risk: "invalid", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  const localTarget = isLoopbackHost(parsed.hostname);
  const privateTarget = Boolean(assessment?.requiresPrivateNetworkApproval)
    || Boolean(assessment?.requiresPrivateNetwork)
    || isPrivateOrLinkLocalHost(parsed.hostname);
  if (localTarget || privateTarget) {
    if (approvedPrivateOrigin(entry, value) || ownedPreviewTarget(value, conversationId)) {
      return { allowed: true, risk: localTarget ? "local" : "private", reason: "" };
    }
    return {
      allowed: false,
      risk: localTarget ? "local" : "private",
      requiresPrivateNetworkApproval: true,
      reason: "Local and private network navigation requires explicit approval.",
    };
  }
  return { allowed: true, risk: "public", reason: "" };
}

async function hostResolvesToPrivateNetwork(host) {
  const normalized = normalizeNetworkHost(host);
  if (!normalized || net.isIP(normalized) > 0 || normalized.endsWith(".localhost")) return false;
  let timer;
  try {
    const addresses = await Promise.race([
      lookupHostAddresses(normalized),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("DNS lookup timed out.")), 3000);
      }),
    ]);
    return Array.isArray(addresses) && addresses.some((item) => {
      const address = String(item?.address || "");
      return isLoopbackHost(address) || isPrivateOrLinkLocalHost(address);
    });
  } catch {
    // DNS failure is not evidence that a hostname is public.  Return an
    // explicit unknown state so callers require a user decision instead of
    // silently weakening the private-network boundary (for example when
    // Chromium and Node use different proxy/DNS paths).
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function assessNavigationTargetForRequest(value, conversationId = "", entry = null, control = {}) {
  const decision = assessNavigationTarget(value, conversationId, entry, control);
  if (!decision.allowed || decision.risk !== "public") return decision;
  let parsed;
  try { parsed = new URL(value); } catch { return decision; }
  const resolvesPrivate = await hostResolvesToPrivateNetwork(parsed.hostname);
  if (resolvesPrivate === false) return decision;
  if (approvedPrivateOrigin(entry, value) || ownedPreviewTarget(value, conversationId)) {
    return { allowed: true, risk: "private", reason: "" };
  }
  if (resolvesPrivate === null) {
    return {
      allowed: false,
      risk: "unverified",
      requiresPrivateNetworkApproval: true,
      reason: "The hostname could not be verified as a public network target.",
    };
  }
  return {
    allowed: false,
    risk: "private",
    requiresPrivateNetworkApproval: true,
    reason: "This hostname resolves to a local or private network address.",
  };
}

function actualPeerNavigationError(entry, url, peerIp, proxyResolution = "DIRECT") {
  if (isManualNavigation(entry)) return "";
  const peer = String(peerIp || "").trim();
  if (!peer || (!isLoopbackHost(peer) && !isPrivateOrLinkLocalHost(peer))) return "";
  // Chromium reports the proxy server as the connected peer.  A loopback or
  // fake-IP peer is therefore expected when Electron resolved this request
  // through a configured proxy; the DNS preflight above still validates the
  // destination hostname itself.  Keep the connected-peer check fail-closed
  // for DIRECT traffic and whenever proxy resolution cannot be obtained.
  const proxy = String(proxyResolution || "DIRECT").trim().toUpperCase();
  if (proxy && !/^DIRECT(?:\s*;|\s*$)/.test(proxy)) return "";
  if (approvedPrivateOrigin(entry, url) || ownedPreviewTarget(url, entry?.conversationId || "")) return "";
  return `Navigation to ${new URL(url).hostname} connected to a local or private peer (${peer}).`;
}

async function confirmNavigationUrl(value, conversationId = "", entry = null, control = {}) {
  const url = typeof value === "string" ? value.trim() : "";
  await authorizeBrowserOrigin(url, conversationId, entry, control);
  const decision = await assessNavigationTargetForRequest(url, conversationId, entry, control);
  if (decision.allowed) {
    return {
      url,
      privateNetworkApproved: decision.risk === "local" || decision.risk === "private",
    };
  }
  if (!decision.requiresPrivateNetworkApproval) throw new Error(decision.reason);
  const authorization = control.navigationAuthorization;
  if (authorization?.kind === "owned_preview" && authorization.url === url
    && authorization.conversation_id === conversationId) {
    // Backend tool admission already established the live preview's owner.
    // This exact origin grant also covers Chromium redirects/peer checks for
    // that preview; another local/private target still needs its own decision.
    return { url, privateNetworkApproved: true };
  }
  const owner = entry ? entry.window : control.window;
  if (!owner || owner.isDestroyed()) throw new Error("Embedded browser window owner is unavailable.");
  const result = await dialog.showMessageBox(owner && !owner.isDestroyed() ? owner : undefined, {
    type: "warning",
    buttons: ["Cancel", "Open"],
    defaultId: 0,
    cancelId: 0,
    title: decision.risk === "local" ? "Open local browser target?" : "Open private browser target?",
    message: "Embedded browser navigation can access services on this computer or private network.",
    detail: `${new URL(url).hostname} may expose sensitive local services. Continue only if you trust this target.`,
    noLink: true,
  });
  control.signal?.throwIfAborted();
  if (result.response !== 1) throw new Error("Local or private browser navigation was cancelled.");
  return { url, privateNetworkApproved: true };
}

function assertNavigationUrl(value, conversationId = "") {
  const url = typeof value === "string" ? value.trim() : "";
  const assessment = assessNavigationTarget(url, conversationId);
  if (!assessment.allowed) throw new Error(assessment.reason);
  return url;
}

function normalizeViewBounds({ x, y, width, height }, content, zoomFactor = 1) {
  const scale = Math.max(0.25, Number(zoomFactor) || 1);
  const left = Math.max(0, Math.floor((Number(x) || 0) * scale));
  const top = Math.max(0, Math.floor((Number(y) || 0) * scale));
  const requestedWidth = Math.floor((Number(width) || 0) * scale);
  const requestedHeight = Math.floor((Number(height) || 0) * scale);
  return {
    x: left,
    y: top,
    width: Math.max(0, Math.min(requestedWidth, Number(content?.width || 0) - left)),
    height: Math.max(0, Math.min(requestedHeight, Number(content?.height || 0) - top)),
  };
}

function makeNetworkLogEntry(details = {}, error = "") {
  return {
    url: String(details.url || "").slice(0, CONTROL_DEFAULT_MAX_CHARS),
    method: String(details.method || "GET").slice(0, CONTROL_DEFAULT_MAX_CHARS),
    statusCode: Number(details.statusCode) || 0,
    resourceType: String(details.resourceType || "other").slice(0, CONTROL_DEFAULT_MAX_CHARS),
    fromCache: Boolean(details.fromCache),
    error: String(error || details.error || "").slice(0, CONTROL_DEFAULT_MAX_CHARS),
    timestamp: Date.now(),
  };
}

function recordNetworkEvent(details, error = "") {
  const entry = entriesByWebContentsId.get(Number(details?.webContentsId));
  if (!entry) return;
  const started = entry.networkStarted?.get(details.id);
  entry.networkStarted?.delete(details.id);
  entry.networkLogs.push({ ...makeNetworkLogEntry(details, error), durationMs: started == null ? undefined : Math.max(0, Date.now() - started) });
  if (entry.networkLogs.length > 200) entry.networkLogs.splice(0, entry.networkLogs.length - 200);
}

function outermostFrameOrigin(details, owner) {
  const candidates = [];
  try {
    if (details?.frame?.top?.url) candidates.push(details.frame.top.url);
  } catch { /* frame may already be destroyed */ }
  try {
    const wc = owner?.view?.webContents;
    if (wc && !wc.isDestroyed()) {
      candidates.push(wc.getURL(), wc.mainFrame?.url);
    }
  } catch { /* webContents may already be destroyed */ }
  if (owner?.url) candidates.push(owner.url);
  for (const candidate of candidates) {
    const origin = normalizeOrigin(candidate);
    if (origin) return origin;
  }
  return "";
}

function contentPolicyOrigin(details, owner) {
  if (details?.resourceType === "mainFrame") {
    return normalizeOrigin(details.url) || outermostFrameOrigin(details, owner);
  }
  return outermostFrameOrigin(details, owner) || normalizeOrigin(details?.url);
}

function resolveDownloadSavePath(entry, item, grant) {
  if (browserSettings.promptForDownloadLocation && !grant) {
    const options = {
      title: browserText("Save download file", "保存下载文件"),
      defaultPath: availableDownloadPath(item.getFilename()),
    };
    const owner = entry.window;
    if (!owner || owner.isDestroyed()) return null;
    const savePath = dialog.showSaveDialogSync(owner, options);
    if (!savePath) return null;
    return savePath;
  }
  return availableDownloadPath(item.getFilename());
}

function publishLiveDownloadChange() {
  // Chromium has already started or ended the transfer. A history write
  // failure must not leave it without controls or a terminal state. The
  // next successful snapshot persists the in-memory changes as well.
  try { saveDownloads(); }
  catch (error) { appendDesktopLog(`[desktop] download history update failed: ${error.code}`); }
  publishDownloads();
}

function registerDownloadRecord(entry, item, grant) {
  listDownloads();
  const startedAt = Date.now();
  const savePath = item.getSavePath();
  const record = {
    id: randomUUID(),
    filename: path.basename(savePath),
    url: item.getURL(),
    path: savePath,
    mimeType: typeof item.getMimeType === "function" ? String(item.getMimeType() || "") : "",
    conversationId: entry.conversationId,
    windowInstanceId: entry.windowInstanceId,
    tabId: entry.id,
    isUserInitiated: grant === null,
    state: "progressing",
    receivedBytes: 0,
    totalBytes: item.getTotalBytes(),
    speedBytesPerSec: 0,
    remainingMs: null,
    startedAt,
    updatedAt: startedAt,
    completedAt: null,
    unacknowledged: false,
  };
  downloadFileExistsCache.set(savePath, { exists: true, checkedAt: startedAt });
  downloadItems.set(record.id, item);
  downloadRecords.unshift(record);
  downloadRecords = trimDownloadRecords(downloadRecords);

  let lastSampleAt = startedAt;
  let lastSampleBytes = 0;
  let smoothedSpeed = 0;

  item.on("updated", (_event, state) => {
    const now = Date.now();
    const receivedBytes = item.getReceivedBytes();
    const totalBytes = item.getTotalBytes();
    const paused = Boolean(item.isPaused?.());
    const nextState = state === "progressing" && paused ? "paused" : state;
    const elapsedSec = Math.max(0.001, (now - lastSampleAt) / 1000);
    const deltaBytes = Math.max(0, receivedBytes - lastSampleBytes);
    if (nextState === "progressing") {
      const instant = deltaBytes / elapsedSec;
      smoothedSpeed = smoothedSpeed > 0 ? Math.round(smoothedSpeed * 0.6 + instant * 0.4) : Math.round(instant);
    } else {
      smoothedSpeed = 0;
    }
    lastSampleAt = now;
    lastSampleBytes = receivedBytes;
    const remainingMs = nextState === "progressing" && totalBytes > receivedBytes && smoothedSpeed > 0
      ? Math.round(((totalBytes - receivedBytes) / smoothedSpeed) * 1000)
      : null;
    const nextPath = item.getSavePath();
    Object.assign(record, {
      state: nextState,
      path: nextPath,
      filename: path.basename(nextPath),
      receivedBytes,
      totalBytes,
      speedBytesPerSec: smoothedSpeed,
      remainingMs,
      updatedAt: now,
    });
    publishDownloads({ throttled: true });
  });
  item.once("done", (_event, state) => {
    const completedAt = Date.now();
    const finalPath = item.getSavePath();
    Object.assign(record, {
      state,
      path: finalPath,
      filename: path.basename(finalPath),
      receivedBytes: item.getReceivedBytes(),
      totalBytes: item.getTotalBytes?.() ?? record.totalBytes,
      speedBytesPerSec: 0,
      remainingMs: null,
      updatedAt: completedAt,
      completedAt,
      unacknowledged: true,
    });
    downloadItems.delete(record.id);
    downloadFileExistsCache.set(finalPath, { exists: state === "completed", checkedAt: completedAt });
    publishLiveDownloadChange();
    publishDownloadPeek(record);
    void refreshDownloadFileExistsAsync([record]);
  });
  publishLiveDownloadChange();
}

// A response can already be fully buffered when Electron fires will-download.
// Hold the original attachment before Chromium can deliver any bytes to the
// downloads folder. Never synthesize a fresh GET for a paused request.
function repeatedDownload(entry, origin, phase) {
  const now = Date.now();
  const seq = entry.userActivationSeq;
  let burst = entry.downloadBurst;
  if (!burst || burst.origin !== origin || burst.seq !== seq || now - burst.at > 10_000) {
    burst = entry.downloadBurst = { origin, seq, header: false, item: false };
  }
  const repeated = burst.item || (phase === "header" && burst.header);
  burst[phase] = true;
  burst.at = now;
  return repeated;
}

const DOWNLOAD_PERMISSION_TIMEOUT_MS = 60_000;

function requestAutomaticDownloads(entry, origin, respond, networkRequestId) {
  const { view, navigationVersion, documentVersion } = entry;
  const contents = view.webContents;
  const active = () => !contents.isDestroyed() && entry.view === view && view.webContents === contents
    && entriesByWebContentsId.get(contents.id) === entry && entry.navigationVersion === navigationVersion
    && entry.documentVersion === documentVersion && !entry.pendingTeardown && !entry.agentControls.size;
  const request = {
    origin, categories: ["automaticDownloads"], controller: null, networkRequestId, active,
    callback(allowed) {
      clearTimeout(deadline);
      respond(allowed && active(), request);
    },
    cancel() {
      if (!entry.permissionRequests.delete(request)) return;
      pauseGuestPermission(entry, request);
      request.callback(false);
    },
  };
  const deadline = setTimeout(request.cancel, DOWNLOAD_PERMISSION_TIMEOUT_MS);
  deadline.unref?.();
  entry.permissionRequests.add(request);
  void presentGuestPermission(entry);
  return request;
}

function deliverBrowserResponse(entry, details, callback, response) {
  if (!entry || entry.agentControls.size || !["mainFrame", "subFrame", "other"].includes(details.resourceType)
      || details.method === "HEAD" || details.statusCode < 200 || details.statusCode >= 300 || [204, 205].includes(details.statusCode)) {
    callback(response); return;
  }
  const headers = response.responseHeaders ?? details.responseHeaders ?? {};
  const disposition = Object.keys(headers).find(name => name.toLowerCase() === "content-disposition");
  const values = headers[disposition];
  if (!disposition || !/^attachment(?:\s*;|$)/i.test(String(Array.isArray(values) ? values[0] : values).trim())) {
    callback(response); return;
  }
  const origin = normalizeOrigin(entry.view.webContents.getURL() || entry.url);
  if (!origin || !repeatedDownload(entry, origin, "header")) { callback(response); return; }
  const decision = guestPermissionDecision(entry, origin, ["automaticDownloads"], readSitePolicy());
  if (decision === "allow") { callback(response); return; }
  const { view, navigationGeneration } = entry;
  const respond = (allowed, request) => {
    // Cancelling a top-level POST response alone would replace the current
    // page with ERR_BLOCKED_BY_CLIENT. Stop only this pending navigation.
    if (!allowed && !request?.interrupted && details.resourceType === "mainFrame" && entry.view === view
        && entry.navigationGeneration === navigationGeneration && !view.webContents.isDestroyed()
        && view.webContents.isLoadingMainFrame?.()) {
      try { view.webContents.stop(); } catch { /* guest already closing */ }
    }
    callback(allowed ? response : { cancel: true });
  };
  if (decision === "block" || entry.standaloneWindow) { respond(false); return; }
  requestAutomaticDownloads(entry, origin, respond, details.id);
}

// Codex 49173 webview 364208, browser.permission.capability.multiple-downloads.
// Blob/data URLs and downloads without an attachment header can reach only
// will-download. Electron may complete a small item despite pause(), and
// setSavePath is valid only during will-download. Keep that one native item
// in a private directory until the original document receives permission.
const heldDownloads = new Set();

function holdBrowserDownload(item, origin) {
  const filename = item.getFilename();
  const url = item.getURL();
  const mime = item.getMimeType?.() ?? "";
  const directory = fs.mkdtempSync(path.join(app.getPath("temp"), ".mc-pending-download-"));
  const payload = path.join(directory, "payload");
  let destination = "", state = "progressing", received = 0, total = 0;
  let buffered = false, finished = false, copying = null, staging = null;
  const cleanup = () => {
    if (staging) {
      try {
        fs.rmSync(path.join(staging, "payload"), { force: true });
        fs.rmdirSync(staging);
        staging = null;
      } catch (error) {
        // A cancelled stream may still own its descriptor. Retry after close.
        if (!copying) appendDesktopLog(`[desktop] staged download cleanup failed: ${error.code}`);
      }
    }
    try { fs.rmSync(directory, { recursive: true, force: true }); }
    catch (error) {
      if (!copying) appendDesktopLog(`[desktop] temporary download cleanup failed: ${error.code}`);
    }
  };
  const finish = result => {
    if (finished) return;
    finished = true;
    state = result;
    heldDownloads.delete(held);
    copying?.abort();
    cleanup();
    held.emit("done", {}, result);
  };
  const copyToDestinationVolume = async () => {
    // Never stream into the public filename. Cancel, shutdown, a full disk or
    // a newly occupied destination can all race the asynchronous copy.
    let result = "interrupted";
    try {
      staging = fs.mkdtempSync(path.join(path.dirname(destination), ".mc-download-"));
      const stagedFile = path.join(staging, "payload");
      copying = new AbortController();
      await pipeline(fs.createReadStream(payload), fs.createWriteStream(stagedFile, { flags: "wx", mode: 0o600 }),
        { signal: copying.signal });
      if (finished) return;
      // A target without exclusive link support must fail closed. A rename
      // could replace a file created since the user chose this destination.
      fs.linkSync(stagedFile, destination);
      result = "completed";
    } catch (error) {
      if (!finished) appendDesktopLog(`[desktop] download transfer interrupted: ${error.code}`);
    } finally {
      copying = null;
      if (finished) cleanup(); else finish(result);
    }
  };
  const publish = () => {
    try { fs.linkSync(payload, destination); }
    catch (error) {
      if (["EXDEV", "ENOTSUP", "EPERM"].includes(error.code)) void copyToDestinationVolume();
      else finish("interrupted");
      return;
    }
    finish("completed");
  };
  // Expose only the chosen destination to the regular download record, actions
  // and progress events, even if Chromium already released the native item.
  const held = Object.assign(new EventEmitter(), {
    origin,
    getFilename: () => filename,
    getURL: () => url,
    getMimeType: () => mime,
    getSavePath: () => destination,
    getState: () => state,
    getTotalBytes: () => total,
    getReceivedBytes: () => received,
    isPaused: () => !buffered && !finished && item.isPaused(),
    canResume: () => !buffered && !finished && item.canResume(),
    pause() { if (!buffered && !finished) item.pause(); },
    resume() { if (!buffered && !finished) item.resume(); },
    cancel() {
      if (finished) return;
      if (!buffered) { try { item.cancel(); } catch {} }
      finish("cancelled");
    },
    accept(entry, savePath) {
      if (finished || destination) return;
      destination = savePath;
      registerDownloadRecord(entry, held, null);
      if (buffered) publish(); else item.resume();
    },
  });
  heldDownloads.add(held);
  try {
    item.pause();
    item.setSavePath(payload);
    total = item.getTotalBytes();
    item.on("updated", (event, next) => {
      if (finished) return;
      received = item.getReceivedBytes();
      total = item.getTotalBytes();
      state = next;
      if (destination) held.emit("updated", event, next);
    });
    item.once("done", (_event, result) => {
      if (finished) { cleanup(); return; }
      if (result !== "completed") { finish(result); return; }
      received = item.getReceivedBytes();
      total = item.getTotalBytes();
      buffered = true;
      if (destination) publish();
    });
    return held;
  } catch (error) {
    held.cancel();
    throw error;
  }
}

function promptAutomaticDownloads(entry, item, origin) {
  const held = holdBrowserDownload(item, origin);
  let request;
  const retire = () => request?.cancel();
  held.once("done", retire);
  request = requestAutomaticDownloads(entry, origin, (allowed, current) => {
    held.removeListener("done", retire);
    try {
      const target = allowed && resolveDownloadSavePath(entry, held, null);
      if (target && current.active()) { held.accept(entry, target); return; }
    } catch (error) {
      appendDesktopLog(`[desktop] automatic download was not accepted: ${error.code}`);
    }
    held.cancel();
  });
}

function configureGuestSession(session) {
  if (!session || configuredSessions.has(session)) return;
  configuredSessions.add(session);
  markManagedNetworkSession(session);
  try { session.setWebsiteReportingEnabled?.(false); } catch {}
  if (nativeBrowserProxy && typeof nativeBrowserProxy.attachSession === "function") {
    const attachPromise = Promise.resolve(nativeBrowserProxy.attachSession(session)).catch(error => {
      appendDesktopLog(`[desktop] embedded browser native proxy attach failed: ${error?.message || error}`);
      return null;
    });
    sessionNativeProxyAttach.set(session, attachPromise);
  }
  attachCookieChangeTracker(session);
  void restoreManagedExtensions(session).catch(() => {});
  if (ipcMain && typeof ipcMain.on === "function") {
    if (ipcMain.listenerCount("minicode:browserWebMcp:getPolicy") === 0) {
      ipcMain.on("minicode:browserWebMcp:getPolicy", (event, request) => {
        try { event.returnValue = getWebMcpPolicy(event, request); }
        catch { event.returnValue = { enabled: true, limits: { maxTools: DEFAULT_WEBMCP_MAX_TOOLS, maxTotalDescriptorBytes: DEFAULT_WEBMCP_MAX_TOTAL_DESCRIPTOR_BYTES } }; }
      });
    }
    if (ipcMain.listenerCount("minicode:browserWebMcp:toolChange") === 0) {
      ipcMain.on("minicode:browserWebMcp:toolChange", (event, request) => {
        try { handleWebMcpToolChange(event, request); } catch {}
      });
    }
    if (ipcMain.listenerCount("minicode:browserAnnotation:getPolicy") === 0) {
      ipcMain.on("minicode:browserAnnotation:getPolicy", (event, request) => {
        try { event.returnValue = getAnnotationPolicy(event, request); }
        catch { event.returnValue = { enabled: true, allowSiteApi: true, canUseAnnotationMultiSelect: true }; }
      });
    }
  }
  loadBrowserSettings();
  session.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => (
    guestPermissionContext(webContents, permission, requestingOrigin, details)?.decision === "allow"
  ));
  session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    void requestGuestPermission(webContents, permission, callback, details);
  });
  session.setDevicePermissionHandler(usbPermissionAllowed);
  session.on("select-usb-device", (event, details, callback) => { void selectUsbDevice(event, details, callback); });
  session.on("will-download", (event, item, webContents) => {
    const entry = webContents && entriesByWebContentsId.get(webContents.id);
    if (!entry || entry.view?.webContents !== webContents || webContents.isDestroyed()) {
      event.preventDefault(); item.cancel(); return;
    }
    const grant = consumeAllowedDownload(entry, item.getURL());
    if (entry.agentControls.size > 0 && !grant) {
      event.preventDefault(); item.cancel(); return;
    }
    if (grant && browserUseDecision(permissionDocument(browserSettings), entry.view.webContents.getURL() || entry.url, "download", getBrowserUseRequirements()) === "deny") {
      event.preventDefault(); item.cancel(); return;
    }
    if (!grant) {
      // A remote attachment URL does not identify the website requesting it.
      const pageOrigin = normalizeOrigin(webContents.getURL() || entry.url) || normalizeOrigin(item.getInitiatorOrigin?.());
      if (repeatedDownload(entry, pageOrigin, "item")) {
        const decision = pageOrigin ? guestPermissionDecision(entry, pageOrigin, ["automaticDownloads"], readSitePolicy()) : "block";
        if (decision === "block") {
          event.preventDefault(); item.cancel(); return;
        }
        if (decision === "ask") {
          if (entry.standaloneWindow || typeof item.pause !== "function" || typeof item.resume !== "function") {
            event.preventDefault(); item.cancel(); return;
          }
          try {
            promptAutomaticDownloads(entry, item, pageOrigin);
          } catch {
            event.preventDefault();
            try { item.cancel(); } catch {}
          }
          return;
        }
      }
    }
    const savePath = resolveDownloadSavePath(entry, item, grant);
    if (!savePath) {
      event.preventDefault();
      item?.cancel?.();
      return;
    }
    item.setSavePath(savePath);
    registerDownloadRecord(entry, item, grant);
  });
  // Keep a compact, per-tab request history for page diagnostics.  The log is
  // intentionally metadata-only: request/response headers and bodies can
  // contain cookies, authorization values, or user data.
  const webRequest = session.webRequest;
  const navigationFilter = { urls: ["http://*/*", "https://*/*"] };
  const beforeRequestFilter = { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] };
  webRequest.onHeadersReceived(navigationFilter, (details, deliver) => {
    const owner = entriesByWebContentsId.get(Number(details.webContentsId));
    const callback = response => deliverBrowserResponse(owner, details, deliver, response);
    if (!owner || !["mainFrame", "subFrame"].includes(details.resourceType)) { callback({}); return; }
    const origin = contentPolicyOrigin(details, owner);
    const directives = [];
    if (effectiveSiteSetting(origin, "javascript") === "block") directives.push("script-src 'none'");
    if (effectiveSiteSetting(origin, "images") === "block") directives.push("img-src 'none'");
    const headers = details.responseHeaders ?? {};
    const contentTypeKey = Object.keys(headers).find(name => name.toLowerCase() === "content-type");
    const contentTypeRaw = contentTypeKey ? headers[contentTypeKey] : [];
    const contentTypes = Array.isArray(contentTypeRaw) ? contentTypeRaw : [contentTypeRaw];
    const isPdfResponse = contentTypes.some(value => /^application\/pdf(?:\s*;|$)/i.test(String(value || "").trim()));
    const forcePdfDownload = isPdfResponse && effectiveSiteSetting(origin, "pdfDocuments") === "download";
    if (!directives.length && !forcePdfDownload) { callback({}); return; }
    const nextHeaders = { ...headers };
    if (directives.length) {
      const key = Object.keys(nextHeaders).find(name => name.toLowerCase() === "content-security-policy") ?? "Content-Security-Policy";
      nextHeaders[key] = [...(nextHeaders[key] ?? []), directives.join("; ")];
    }
    if (forcePdfDownload) {
      const dispositionKey = Object.keys(nextHeaders).find(name => name.toLowerCase() === "content-disposition") ?? "Content-Disposition";
      const existing = nextHeaders[dispositionKey];
      const existingValues = Array.isArray(existing) ? existing : existing ? [existing] : [];
      const firstValue = String(existingValues[0] || "").trim();
      const paramsMatch = firstValue.match(/^[^;]+(;[\s\S]*)$/);
      nextHeaders[dispositionKey] = [`attachment${paramsMatch ? paramsMatch[1] : ""}`];
    }
    callback({ responseHeaders: nextHeaders });
  });
  if (webRequest?.onBeforeRequest) {
    webRequest.onBeforeRequest(beforeRequestFilter, (details, callback) => {
      if (isManagedBlockedUrl(details.url, getManagedBlockedHosts())) {
        appendDesktopLog(`[desktop] managed network policy blocked embedded browser request: ${String(details.url || "").slice(0, 200)}`);
        callback({ cancel: true });
        return;
      }
      const owner = entriesByWebContentsId.get(Number(details.webContentsId));
      if (owner) {
        owner.networkStarted ??= new Map();
        owner.networkStarted.set(details.id, Date.now());
      }
      // Enforce tab ownership before Chromium can consume a different
      // tab's proxy target, including redirects, iframes and subresources.
      const localOrigin = nativeBrowserProxy && loopbackOrigin(details.url);
      if (details.resourceType !== "mainFrame") {
        const pageOrigin = owner ? (outermostFrameOrigin(details, owner) || contentPolicyOrigin(details, owner)) : "";
        if (localOrigin && !(pageOrigin === localOrigin && manualLoopbackOrigin(owner) === localOrigin)
          && !approvedPrivateOrigin(owner, details.url) && !(owner && ownedPreviewTarget(details.url, owner.conversationId))) {
          callback({ cancel: true });
          return;
        }
        let isMixedContent = false;
        if (pageOrigin.startsWith("https://")) {
          try {
            const subProtocol = new URL(String(details.url || "")).protocol;
            isMixedContent = subProtocol === "http:" || subProtocol === "ws:";
          } catch { /* ignore malformed subresource URL */ }
        }
        const blockedMixed = isMixedContent && effectiveSiteSetting(pageOrigin, "insecureContent") !== "allow";
        const blockedImages = details.resourceType === "image" && owner && effectiveSiteSetting(contentPolicyOrigin(details, owner), "images") === "block";
        callback({ cancel: Boolean(blockedMixed || blockedImages) });
        return;
      }
      const entry = entriesByWebContentsId.get(Number(details.webContentsId));
      if (!entry) {
        callback({ cancel: true });
        return;
      }
      const isRegisteredEntry = (candidate) => (
        candidate?.standaloneWindow
          ? standaloneWindowEntries.get(candidate.key) === candidate
          : views.get(candidate.key) === candidate
      );
      const request = pendingNavigations.get(entry.key);
      const control = request?.control || browserNavigationControl(entry);
      const navigation = confirmNavigationUrl(details.url, entry.conversationId, entry, control)
        .then((navigation) => {
          control.signal?.throwIfAborted();
          control.assertPermissions?.(entry);
          if (!isRegisteredEntry(entry) || entry.view.webContents.isDestroyed()
            || (request && pendingNavigations.get(entry.key) !== request)) {
            throw new Error("Browser navigation was cancelled.");
          }
          if (request?.historyUrl) {
            // The history action can resume only its own main-frame request.
            // Fragments are present in Chromium history but omitted from HTTP.
            if (!request.started || !request.isCurrent() || (request.historyRequestId !== undefined
              ? request.historyRequestId !== details.id
              : request.historyUrl.split("#", 1)[0] !== details.url.split("#", 1)[0])) {
              throw new Error("Browser navigation was cancelled.");
            }
            request.historyRequestId = details.id;
          }
          if (localOrigin && !navigation.privateNetworkApproved && manualLoopbackOrigin(entry) !== localOrigin
            && !approvedPrivateOrigin(entry, navigation.url) && !ownedPreviewTarget(navigation.url, entry.conversationId)) {
            throw new Error("Open the local address directly to navigate to it.");
          }
          if (navigation.privateNetworkApproved) {
            entry.approvedPrivateOrigins.add(normalizeOrigin(navigation.url));
            syncNativeBrowserTargets();
          }
          // Continue the original Chromium request after approval. Replacing it
          // with loadURL would drop POST bodies, referrers and redirect methods.
          callback({ cancel: false });
        })
        .catch((error) => {
          callback({ cancel: true });
          if (control.agentControl) control.navigationErrors.push(error);
          emit(entry, "error", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      if (control.agentControl) {
        control.navigationRequests.add(navigation);
        void navigation.finally(() => control.navigationRequests.delete(navigation));
      }
    });
  }
  if (webRequest?.onResponseStarted) {
    webRequest.onResponseStarted(navigationFilter, (details) => {
      if (details.resourceType !== "mainFrame") return;
      const entry = entriesByWebContentsId.get(Number(details.webContentsId));
      if (!entry) return;
      void Promise.resolve(session.resolveProxy(details.url))
        .catch(() => "DIRECT")
        .then((proxyResolution) => {
          const error = actualPeerNavigationError(entry, details.url, details.ip, proxyResolution);
          if (!error) return;
          try { entry.view.webContents.stop(); } catch { /* renderer may already be gone */ }
          emit(entry, "error", { error });
        });
    });
  }
  if (webRequest?.onCompleted) webRequest.onCompleted({ urls: ["*://*/*"] }, (details) => recordNetworkEvent(details));
  if (webRequest?.onErrorOccurred) webRequest.onErrorOccurred({ urls: ["*://*/*"] }, details => {
    const owner = entriesByWebContentsId.get(Number(details.webContentsId));
    if (owner?.permissionRequests && details.id != null) {
      for (const request of owner.permissionRequests) {
        if (request.networkRequestId !== details.id) continue;
        // Chromium already abandoned this request, possibly for a newer load.
        request.interrupted = true;
        request.cancel();
      }
    }
    recordNetworkEvent(details, details.error);
  });
}

function navigationState(entry, type, extra = {}) {
  const webContents = entry.view?.webContents ?? null;
  const live = Boolean(webContents && !webContents.isDestroyed?.());
  const history = live ? webContents.navigationHistory : null;
  const suspendedSummary = !live && entry.serializedPageState
    ? buildRestoredSnapshotSummary(entry.serializedPageState, { isSuspended: Boolean(entry.isSuspended) })
    : null;
  return {
    id: entry.id,
    conversationId: entry.conversationId,
    conversation_id: entry.conversationId,
    browserStorageId: entry.browserStorageId || null,
    sessionState: entry.sessionState || computeEntrySessionState(entry),
    navigationGeneration: entry.navigationGeneration,
    isSuspended: Boolean(entry.isSuspended),
    type,
    url: (live ? webContents.getURL() : suspendedSummary?.url) || entry.url || "",
    title: (live ? webContents.getTitle() : suspendedSummary?.title) || entry.title || "新标签页",
    faviconUrl: entry.faviconUrl || suspendedSummary?.faviconUrl || "",
    loading: live ? Boolean(webContents.isLoading?.()) : false,
    audioMuted: live && Boolean(webContents.isAudioMuted?.()),
    canGoBack: live ? Boolean(history?.canGoBack?.()) : Boolean(suspendedSummary?.canGoBack),
    canGoForward: live ? Boolean(history?.canGoForward?.()) : Boolean(suspendedSummary?.canGoForward),
    ...(entry.loadError ? { loadError: entry.loadError } : {}),
    ...(entry.unresponsive ? { unresponsive: true } : {}),
    ...(entry.crashed ? { crashed: entry.crashed } : {}),
    ...extra,
  };
}

function isNavigationAbortedError(error) {
  if (!error) return false;
  if (error.errno === -3 || error.code === "ERR_ABORTED") return true;
  return /\bERR_ABORTED\b|\(-3\)/.test(String(error.message || error));
}

function targetState(entry) {
  const state = navigationState(entry, "updated");
  return {
    id: entry.id,
    type: "page",
    title: state.title,
    url: state.url,
    faviconUrl: state.faviconUrl,
    browserStorageId: entry.browserStorageId || null,
    sessionState: state.sessionState,
    navigationGeneration: state.navigationGeneration,
    isSuspended: state.isSuspended,
    active: entry.id === activeViewIds.get(entry.windowInstanceId),
    loading: state.loading,
    audioMuted: state.audioMuted,
    canGoBack: state.canGoBack,
    canGoForward: state.canGoForward,
    ...(entry.loadError ? { loadError: entry.loadError } : {}),
    ...(entry.unresponsive ? { unresponsive: true } : {}),
    ...(entry.crashed ? { crashed: entry.crashed } : {}),
  };
}

function listTargets(conversationId, windowInstanceId) {
  const owner = requireConversationId(conversationId);
  requireWindow(windowInstanceId);
  return Array.from(views.values())
    .filter((entry) => !entry.deepLinkHandoff && entry.conversationId === owner && entry.windowInstanceId === windowInstanceId)
    .map(targetState);
}

function selectEntry(id, conversationId, windowInstanceId, { allowSuspended = false } = {}) {
  const owner = requireConversationId(conversationId);
  requireWindow(windowInstanceId);
  const activeViewId = activeViewIds.get(windowInstanceId);
  const activeEntry = views.get(viewKey(windowInstanceId, activeViewId));
  const requestedId = typeof id === "string" ? id.trim() : "";
  const entry = requestedId
    ? views.get(viewKey(windowInstanceId, assertViewId(requestedId)))
    : (
        activeEntry?.conversationId === owner
          ? activeEntry
          : Array.from(views.values()).find((candidate) => candidate.conversationId === owner && candidate.windowInstanceId === windowInstanceId)
      );
  if (!entry) throw new Error("No embedded browser tab is available. Open the browser panel first.");
  if (entry.conversationId !== owner) throw new Error("Embedded browser tab belongs to another conversation.");
  if (entry.deepLinkHandoff) throw new Error("Embedded browser tab is awaiting transfer.");
  if (allowSuspended && entry.isSuspended) return entry;
  if (!entry.view?.webContents || entry.view.webContents.isDestroyed()) throw new Error("Embedded browser tab is no longer available.");
  return entry;
}

const scriptValue = (value) => JSON.stringify(value ?? null);

async function evaluateInEntry(entry, expression, control = {}) {
  control.signal?.throwIfAborted();
  control.assertOriginalDocument?.();
  control.onSubmitted?.();
  const value = await entry.view.webContents.executeJavaScript(expression, true);
  control.assertAfterDispatch?.();
  return value;
}

function controlMaxChars(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return CONTROL_DEFAULT_MAX_CHARS;
  return Math.min(parsed, CONTROL_MAX_CHARS);
}

function pageStringExpression(expression, maxChars) {
  return `String(${expression}).slice(0, ${controlMaxChars(maxChars)})`;
}

function evaluatedValueExpression(expression, maxChars) {
  const limit = controlMaxChars(maxChars);
  return `(async () => {
    const value = await (${expression});
    if (typeof value === 'string') return value.slice(0, ${limit});
    try {
      const serialized = JSON.stringify(value);
      return typeof serialized === 'string' ? serialized.slice(0, ${limit}) : String(value).slice(0, ${limit});
    } catch {
      return String(value).slice(0, ${limit});
    }
  })()`;
}

function recentLogsWithin(entries, maxChars) {
  const limit = controlMaxChars(maxChars);
  const selected = [];
  let serializedChars = 2;
  for (let index = entries.length - 1; index >= 0 && selected.length < 100; index -= 1) {
    const entry = entries[index];
    const encoded = JSON.stringify(entry);
    const separatorChars = selected.length ? 1 : 0;
    if (serializedChars + separatorChars + encoded.length > limit) continue;
    selected.unshift(entry);
    serializedChars += separatorChars + encoded.length;
  }
  return selected;
}

async function waitForSelector(entry, selector, timeoutMs, control = {}) {
  const timeout = timeoutMs == null ? 5000 : Number(timeoutMs);
  if (!Number.isFinite(timeout)) throw new Error("timeout_ms must be a finite number");
  const deadline = Date.now() + Math.max(0, Math.min(timeout, 30000));
  while (true) {
    if (await evaluateInEntry(entry, `Boolean(document.querySelector(${scriptValue(selector)}))`, control)) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(150, remaining)));
  }
}

function pickerElementSelector(element) {
  const selectorWithinRoot = element => {
    if (element.id) return '#' + CSS.escape(element.id);
    const parts = [];
    let current = element;
    while (current && current.nodeType === 1 && parts.length < 7) {
      let part = current.tagName.toLowerCase();
      const classes = Array.from(current.classList || []).filter(Boolean).slice(0, 2);
      if (classes.length) part += '.' + classes.map((value) => CSS.escape(value)).join('.');
      const parent = current.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((item) => item.tagName === current.tagName);
        if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(current) + 1) + ')';
      }
      parts.unshift(part);
      current = parent;
    }
    return parts.join(' > ');
  };
  const path = [];
  for (let node = element; node; node = node.getRootNode?.()?.host) path.unshift(selectorWithinRoot(node));
  return path.join(" >>> ");
}

// Codex 49173 browser-page-preload.js. Pointer movement starts a drag at
// four CSS pixels. Space temporarily returns control to the underlying page.
// Run in a private isolated world so page code cannot replace the picker or
// provide its own result. Only the originating UI request can dismiss it.
const ANNOTATION_PICKER_WORLD = 1001;
const commentAdjustments = createCommentAdjustments(ANNOTATION_PICKER_WORLD, sanitizeDesignCssValue);
function pickAnnotation(requestId, expectedUrl, selectorFor, remember, targetId) {
  if (location.href !== expectedUrl) return null;
  window.__minicodeAnnotation?.cancel();
  return new Promise(resolve => {
    const layer = document.createElement("div");
    layer.setAttribute("data-minicode-picker", "annotation");
    Object.assign(layer.style, {
      position: "fixed", inset: "0", zIndex: "2147483647", cursor: "crosshair",
      touchAction: "none", userSelect: "none", pointerEvents: "auto",
    });
    const mark = document.createElement("div");
    Object.assign(mark.style, {
      position: "fixed", pointerEvents: "none", display: "none", boxSizing: "border-box",
      border: "2px solid #4f8cff", background: "rgba(79,140,255,.12)", borderRadius: "4px",
    });
    layer.attachShadow({ mode: "closed" }).appendChild(mark);
    document.documentElement.appendChild(layer);
    const subscriptions = new AbortController();
    const observe = (target, type, fn) => target.addEventListener(type, fn, { capture: true, signal: subscriptions.signal });
    let start = null;
    let suspended = false;
    const finish = value => {
      if (subscriptions.signal.aborted) return;
      subscriptions.abort();
      layer.remove();
      delete window.__minicodeAnnotation;
      resolve(value);
    };
    const cancel = () => finish(null);
    window.__minicodeAnnotation = { requestId, cancel };
    const stop = event => { event.preventDefault(); event.stopImmediatePropagation(); };
    const elementAt = event => {
      layer.style.pointerEvents = "none";
      try {
        let target = document.elementFromPoint(event.clientX, event.clientY);
        while (target?.shadowRoot) {
          const child = target.shadowRoot.elementFromPoint(event.clientX, event.clientY);
          if (!child || child === target || child.getRootNode() !== target.shadowRoot) break;
          target = child;
        }
        return target;
      } finally {
        layer.style.pointerEvents = "auto";
      }
    };
    const rectangle = e => ({
      x: Math.min(start.x, e.clientX),
      y: Math.min(start.y, e.clientY),
      width: Math.abs(start.x - e.clientX),
      height: Math.abs(start.y - e.clientY),
    });
    const reset = () => { start = null; mark.style.display = "none"; };
    const show = rect => {
      if (!rect) { reset(); return; }
      Object.assign(mark.style, {
        display: "block", left: rect.x + "px", top: rect.y + "px",
        width: rect.width + "px", height: rect.height + "px",
      });
    };
    const suspend = next => {
      if (suspended === next) return;
      reset();
      suspended = next;
      layer.style.display = next ? "none" : "block";
    };
    const onKey = e => {
      if (!e.isTrusted) return;
      if (e.key === "Escape" && e.type === "keydown") {
        stop(e);
        cancel();
      } else if (e.code === "Space" && (suspended || !(e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey))) {
        if (!suspended && (e.target?.isContentEditable || e.target?.closest?.("input,textarea,select,[role='textbox']"))) return;
        stop(e);
        suspend(e.type === "keydown");
      }
    };
    observe(window, "keydown", onKey);
    observe(window, "keyup", onKey);
    observe(window, "blur", () => { suspend(false); reset(); });
    observe(window, "pagehide", cancel);
    observe(window, "popstate", cancel);
    observe(window, "hashchange", cancel);
    observe(layer, "pointercancel", reset);
    observe(layer, "pointerdown", e => {
      if (!e.isTrusted || e.button !== 0 || !e.isPrimary || suspended) return;
      stop(e);
      start = { x: e.clientX, y: e.clientY, id: e.pointerId };
      layer.setPointerCapture(e.pointerId);
    });
    observe(layer, "pointermove", e => {
      if (!e.isTrusted || !e.isPrimary || suspended) return;
      if (start && (e.buttons & 1) === 0) reset();
      show(start ? rectangle(e) : elementAt(e)?.getBoundingClientRect());
    });
    observe(layer, "pointerup", e => {
      if (!e.isTrusted || e.button !== 0 || start?.id !== e.pointerId || suspended) return;
      stop(e);
      const rect = rectangle(e);
      const viewport = { width: innerWidth, height: innerHeight, devicePixelRatio };
      if (Math.hypot(rect.width, rect.height) >= 4 && rect.width && rect.height) {
        finish({ selector: "", rect, text: "", viewport, pageScroll: { x: scrollX, y: scrollY },
          viewportPoint: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } });
        return;
      }
      const element = elementAt(e);
      if (!element || element === layer) { reset(); return; }
      const { x, y, width, height } = element.getBoundingClientRect();
      remember(element, targetId);
      finish({
        selector: selectorFor(element), rect: { x, y, width, height }, viewport,
        tagName: element.localName, viewportPoint: { x: e.clientX, y: e.clientY },
        text: String(element.innerText || element.textContent || "").trim().slice(0, 240),
      });
    });
  });
}

const ELEMENT_PICKER_SCRIPT = `new Promise((resolve) => {
  if (window.__minicodeElementPickerCancel) window.__minicodeElementPickerCancel();
  const overlay = document.createElement('div');
  overlay.setAttribute('data-minicode-picker', 'true');
  Object.assign(overlay.style, {
    position: 'fixed', zIndex: '2147483647', pointerEvents: 'none',
    border: '2px solid #4f8cff', background: 'rgba(79,140,255,.12)',
    borderRadius: '4px', display: 'none', boxSizing: 'border-box'
  });
  document.documentElement.appendChild(overlay);
  let target = null;
  let timer = 0;
  const selectorFor = ${pickerElementSelector};
  const cleanup = (value) => {
    clearTimeout(timer);
    document.removeEventListener('mousemove', move, true);
    document.removeEventListener('click', choose, true);
    document.removeEventListener('keydown', keydown, true);
    overlay.remove();
    window.__minicodeElementPickerCancel = null;
    resolve(value);
  };
  const move = (event) => {
    const element = document.elementFromPoint(event.clientX, event.clientY);
    if (!element || element === overlay || element.hasAttribute('data-minicode-picker')) return;
    target = element;
    const rect = element.getBoundingClientRect();
    Object.assign(overlay.style, {
      display: 'block', left: rect.left + 'px', top: rect.top + 'px',
      width: rect.width + 'px', height: rect.height + 'px'
    });
  };
  const choose = (event) => {
    if (!target) return;
    event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
    const rect = target.getBoundingClientRect();
    const fiberKey = Object.keys(target).find((key) => key.startsWith('__reactFiber$'));
    let fiber = fiberKey ? target[fiberKey] : null;
    while (fiber && !fiber._debugSource) fiber = fiber.return;
    const source = fiber?._debugSource;
    cleanup({
      selector: selectorFor(target), tagName: target.localName, viewportPoint: { x: event.clientX, y: event.clientY },
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
      text: String(target.innerText || target.textContent || '').trim().slice(0, 240),
      source: source ? { path: source.fileName, line: source.lineNumber, column: source.columnNumber } : undefined
    });
  };
  const keydown = (event) => { if (event.key === 'Escape') cleanup(null); };
  window.__minicodeElementPickerCancel = () => cleanup(null);
  document.addEventListener('mousemove', move, true);
  document.addEventListener('click', choose, true);
  document.addEventListener('keydown', keydown, true);
  timer = setTimeout(() => cleanup(null), 30000);
})`;

const REGION_PICKER_SCRIPT = `new Promise((resolve) => {
  if (window.__minicodeElementPickerCancel) window.__minicodeElementPickerCancel();
  const overlay = document.createElement('div');
  overlay.setAttribute('data-minicode-picker', 'true');
  Object.assign(overlay.style, {
    position: 'fixed', zIndex: '2147483647', pointerEvents: 'none',
    border: '2px solid #4f8cff', background: 'rgba(79,140,255,.12)',
    borderRadius: '4px', display: 'none', boxSizing: 'border-box'
  });
  document.documentElement.appendChild(overlay);
  const previousCursor = document.documentElement.style.cursor;
  document.documentElement.style.cursor = 'crosshair';
  let start = null;
  let timer = 0;
  const cleanup = (value) => {
    clearTimeout(timer);
    document.removeEventListener('mousedown', down, true);
    document.removeEventListener('mousemove', move, true);
    document.removeEventListener('mouseup', up, true);
    document.removeEventListener('keydown', keydown, true);
    document.documentElement.style.cursor = previousCursor;
    overlay.remove();
    window.__minicodeElementPickerCancel = null;
    resolve(value);
  };
  const stop = (event) => {
    event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
  };
  const down = (event) => {
    if (event.button !== 0) return;
    stop(event);
    start = { x: event.clientX, y: event.clientY };
    Object.assign(overlay.style, { display: 'block', left: start.x + 'px', top: start.y + 'px', width: '0px', height: '0px' });
  };
  const move = (event) => {
    if (!start) return;
    stop(event);
    const left = Math.min(start.x, event.clientX);
    const top = Math.min(start.y, event.clientY);
    const width = Math.abs(event.clientX - start.x);
    const height = Math.abs(event.clientY - start.y);
    Object.assign(overlay.style, { left: left + 'px', top: top + 'px', width: width + 'px', height: height + 'px' });
  };
  const up = (event) => {
    if (!start || event.button !== 0) return;
    stop(event);
    const rect = {
      x: Math.min(start.x, event.clientX), y: Math.min(start.y, event.clientY),
      width: Math.abs(event.clientX - start.x), height: Math.abs(event.clientY - start.y)
    };
    cleanup(rect.width >= 4 && rect.height >= 4
      ? { selector: '', rect, viewport: { width: innerWidth, height: innerHeight, devicePixelRatio }, text: '' }
      : null);
  };
  const keydown = (event) => { if (event.key === 'Escape') cleanup(null); };
  window.__minicodeElementPickerCancel = () => cleanup(null);
  document.addEventListener('mousedown', down, true);
  document.addEventListener('mousemove', move, true);
  document.addEventListener('mouseup', up, true);
  document.addEventListener('keydown', keydown, true);
  timer = setTimeout(() => cleanup(null), 30000);
})`;

function emit(entry, type, extra = {}) {
  // Standalone popup windows are independent webpage hosts, not MiniCode renderers.
  if (entry?.standaloneWindow) return;
  // Live callbacks from a disposed tab must not republish it after closure.
  if (views.get(entry.key) !== entry) return;
  const mainWindow = entry.window;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("minicode:embeddedBrowser:event", navigationState(entry, type, extra));
}

function syncWindowPresentation(windowInstanceId) {
  if (!windowInstanceId) return;
  for (const candidate of views.values()) {
    if (candidate.windowInstanceId === windowInstanceId) {
      syncViewPresentation(candidate);
    }
  }
}

function updateEntrySessionState(entry) {
  if (!entry) return;
  entry.sessionState = computeEntrySessionState(entry);
}

function suspendDetachedEntry(windowInstanceId, entry) {
  if (!entry || views.get(entry.key) !== entry) return null;
  if (entry.presented || entry.deepLinkHandoff || entry.isSuspended || !entry.view?.webContents || entry.view.webContents.isDestroyed?.()) {
    return null;
  }
  if (tabBudgetController.isTabProtectedFromSuspension(windowInstanceId, entry)) {
    return null;
  }
  if (entry.pendingTeardown?.reason === "suspended") {
    return {
      requested: true,
      teardownId: entry.pendingTeardown.teardownId,
      mountGeneration: entry.pendingTeardown.mountGeneration,
      browserStorageId: entry.browserStorageId,
    };
  }
  pageSnapshotStore.persistCurrentAndFlush(entry);
  const suspensionId = randomUUID();
  entry.pendingSuspensionId = suspensionId;
  if (tabBudgetController.isTabProtectedFromSuspension(windowInstanceId, entry)) {
    entry.pendingSuspensionId = null;
    tabBudgetController.enforceDetachedPageBudget(windowInstanceId);
    return null;
  }
  const teardownId = randomUUID();
  entry.pendingTeardown = {
    mountGeneration: entry.mountGeneration,
    reason: "suspended",
    teardownId,
  };
  const payload = {
    id: entry.id,
    browserTabId: entry.id,
    conversationId: entry.conversationId,
    browserStorageId: entry.browserStorageId,
    mountGeneration: entry.mountGeneration,
    reason: "suspended",
    teardownId,
  };
  const mainWindow = entry.window;
  if (mainWindow && !mainWindow.isDestroyed?.()) {
    try {
      mainWindow.webContents?.send?.("minicode:embeddedBrowser:teardownRequest", payload);
    } catch {}
  }
  emit(entry, "teardown-requested", payload);
  return {
    requested: true,
    teardownId,
    mountGeneration: entry.mountGeneration,
    browserStorageId: entry.browserStorageId,
  };
}

function acknowledgeTeardown(payload = {}) {
  const windowInstanceId = payload.window_instance_id || payload.windowInstanceId;
  const requestedId = typeof (payload.id ?? payload.browserTabId) === "string"
    ? String(payload.id ?? payload.browserTabId).trim()
    : "";
  const teardownId = typeof payload.teardownId === "string" ? payload.teardownId.trim() : "";
  if (!windowInstanceId || !requestedId || !teardownId) {
    return { finalized: false, reason: "invalid-request" };
  }
  const entry = views.get(viewKey(windowInstanceId, assertViewId(requestedId)));
  if (!entry || entry.pendingTeardown?.teardownId !== teardownId) {
    return { finalized: false, reason: "stale-teardown" };
  }
  const pending = entry.pendingTeardown;
  const reason = pending.reason;
  const ackMountGeneration = payload.mountGeneration;
  if (
    reason === "suspended"
    && (
      entry.presented
      || tabBudgetController.isTabProtectedFromSuspension(windowInstanceId, entry)
      || pending.mountGeneration !== entry.mountGeneration
      || (ackMountGeneration != null && ackMountGeneration !== entry.mountGeneration)
    )
  ) {
    entry.pendingTeardown = null;
    entry.pendingSuspensionId = null;
    updateEntrySessionState(entry);
    tabBudgetController.enforceDetachedPageBudget(windowInstanceId);
    return { finalized: false, cancelled: true, reason: "re-activated-or-protected" };
  }
  if (reason === "suspended") {
    pageSnapshotStore.persistCurrentAndFlush(entry);
    entry.documentGrants.clear();
    dismissGuestPermissions(entry);
    closeBrowserDebugger(entry);
    annotationToolbars.dispose(entry);
    const oldView = entry.view;
    const oldWc = oldView?.webContents ?? null;
    const mainWindow = entry.window;
    if (mainWindow && !mainWindow.isDestroyed?.() && oldView) {
      try { mainWindow.contentView?.removeChildView?.(oldView); } catch {}
    }
    if (oldWc && entriesByWebContentsId.get(oldWc.id) === entry) {
      entriesByWebContentsId.delete(oldWc.id);
    }
    if (oldWc && !oldWc.isDestroyed?.()) {
      try {
        if (typeof oldWc.destroy === "function") oldWc.destroy();
        else oldWc.close?.();
      } catch {}
    }
    entry.view = null;
    // Codex browserHost.syncThreadState reads mute from a live WebContents only.
    // Neither the tab override nor the old view's policy flag belongs to the snapshot.
    entry.tabAudioMuted = false;
    entry.audioPolicyMuted = false;
    entry.presented = false;
    entry.isRestoring = false;
    entry.isSuspended = true;
    entry.pendingTeardown = null;
    entry.pendingSuspensionId = null;
    entry.sessionState = "suspended";
    syncNativeBrowserTargets();
    const summary = buildRestoredSnapshotSummary(entry.serializedPageState, { isSuspended: true });
    emit(entry, "suspended", {
      isSuspended: true,
      browserStorageId: entry.browserStorageId,
      snapshot: summary,
    });
    try {
      onTabBudgetEvent({
        kind: "browser-tab-budget-tab-suspended",
        windowInstanceId,
        entry,
        pressureReason: "count",
      });
    } catch {}
    tabBudgetController.enforceDetachedPageBudget(windowInstanceId);
    return {
      finalized: true,
      suspended: true,
      browserStorageId: entry.browserStorageId,
      snapshot: summary,
    };
  }
  entry.pendingTeardown = null;
  entry.pendingSuspensionId = null;
  closeEntry(entry);
  return { finalized: true, closed: true };
}

function suspendTab(payload = {}) {
  const windowInstanceId = payload.window_instance_id || payload.windowInstanceId;
  const owner = conversationIdFrom(payload);
  const entry = selectEntry(payload.id ?? payload.browserTabId, owner, windowInstanceId);
  return suspendDetachedEntry(windowInstanceId, entry);
}

function restoreEntryHistory(entry, snapshot) {
  const { view, navigationVersion, navigationGeneration } = entry;
  const expectedUrl = snapshot.navigation?.entries?.[snapshot.navigation.currentIndex]?.url;
  return restoreNavigationHistoryToWebContents(view.webContents, snapshot, {
    isSuperseded: () => {
      if (views.get(entry.key) !== entry || entry.view !== view || view.webContents.isDestroyed()) return true;
      // A normal Electron restore starts and commits its own main-frame navigation.
      // Reject a replacement navigation, not the expected history commit itself.
      if (entry.navigationGeneration > navigationGeneration + 1) return true;
      const commits = entry.navigationVersion - navigationVersion;
      return commits > 1 || (commits === 1 && view.webContents.getURL() !== expectedUrl);
    },
  });
}

async function restoreSuspendedEntry(entry, { snapshotOverride = null } = {}) {
  if (!entry || views.get(entry.key) !== entry) {
    throw new Error("Embedded browser tab is no longer available.");
  }
  if (entry.view?.webContents && !entry.view.webContents.isDestroyed?.() && !entry.isSuspended) {
    return { restored: true, alreadyLive: true, target: targetState(entry) };
  }
  const mainWindow = entry.window || requireWindow(entry.windowInstanceId);
  if (!mainWindow || mainWindow.isDestroyed?.()) {
    throw new Error("Embedded browser window owner is unavailable.");
  }
  const storedSnapshot = snapshotOverride
    || entry.serializedPageState
    || pageSnapshotStore.get({ browserStorageId: entry.browserStorageId });
  const restoredUrl = storedSnapshot?.navigation?.entries?.[storedSnapshot.navigation.currentIndex]?.url
    || storedSnapshot?.url || entry.url;
  const localPreview = isLocalPreviewUrl(restoredUrl);
  const view = new WebContentsView({ webPreferences: { ...GUEST_WEB_PREFERENCES, ...(localPreview && { backgroundThrottling: false }) } });
  entry.previewUnthrottled = localPreview;
  entry.previewUrl = restoredUrl;
  entry.mountGeneration = (entry.mountGeneration || 1) + 1;
  entry.view = view;
  entry.isSuspended = false;
  entry.isRestoring = true;
  entry.isColdRestore = true;
  entry.pendingTeardown = null;
  entry.pendingSuspensionId = null;
  entry.serializedPageState = storedSnapshot || entry.serializedPageState;
  entriesByWebContentsId.set(view.webContents.id, entry);
  configureGuestSession(view.webContents.session);
  attachViewEvents(entry);
  mainWindow.contentView.addChildView(view);
  const { width, height } = mainWindow.getContentBounds();
  view.setBounds({ x: 0, y: 0, width, height });
  view.setVisible(false);
  updateEntrySessionState(entry);
  let historyResult = { restored: false, usedNavigationHistory: false };
  try {
    // Suspension removes this tab's manual target from the shared proxy.
    // Restore only its live grant, never derive authority from saved history.
    if (entry.manualLoopbackOrigin && entry.manualLoopbackOrigin !== loopbackOrigin(restoredUrl)) {
      entry.manualLoopbackOrigin = "";
    }
    const manual = manualLoopbackOrigin(entry);
    if (manual && nativeBrowserProxy) {
      await awaitNativeBrowserProxyReady(view.webContents.session, syncNativeBrowserTargets());
      if (views.get(entry.key) !== entry || entry.view !== view || view.webContents.isDestroyed()
        || manualLoopbackOrigin(entry) !== manual) throw new Error("Browser navigation was cancelled.");
    }
    if (storedSnapshot) {
      historyResult = await restoreEntryHistory(entry, storedSnapshot);
    } else if (entry.url) {
      await view.webContents.loadURL(entry.url);
      historyResult = { restored: true, usedNavigationHistory: false };
    }
  } finally {
    if (views.get(entry.key) === entry) {
      entry.isRestoring = false;
      entry.isColdRestore = false;
      updateEntrySessionState(entry);
      if (entry.lastRequestedBounds && entry.view === view) {
        const { payload: boundsPayload, bounds, zoomFactor } = entry.lastRequestedBounds;
        applyBoundsAndViewport(entry, boundsPayload, bounds, zoomFactor);
      } else {
        syncViewPresentation(entry);
      }
      syncNativeBrowserTargets();
      emit(entry, "restored", {
        usedNavigationHistory: Boolean(historyResult.usedNavigationHistory),
        browserStorageId: entry.browserStorageId,
      });
      tabBudgetController.enforceDetachedPageBudget(entry.windowInstanceId);
    }
  }
  return {
    restored: Boolean(historyResult.restored),
    usedNavigationHistory: Boolean(historyResult.usedNavigationHistory),
    ...(historyResult.superseded ? { superseded: true } : {}),
    target: targetState(entry),
  };
}

function getPageRestoreResults(payload = {}) {
  const windowInstanceId = payload.window_instance_id || payload.windowInstanceId || "";
  const requests = Array.isArray(payload.requests) ? payload.requests : [];
  if (!windowInstanceId) {
    return requests.map(() => ({ status: "owned-by-another-window" }));
  }
  if (initialPersistenceWindowInstanceId === null) {
    initialPersistenceWindowInstanceId = windowInstanceId;
  }
  if (initialPersistenceWindowInstanceId !== windowInstanceId) {
    return requests.map(() => ({ status: "owned-by-another-window" }));
  }
  return requests.map((req) => {
    const browserStorageId = typeof req?.browserStorageId === "string" ? req.browserStorageId.trim() : "";
    const browserTabId = typeof (req?.browserTabId ?? req?.id) === "string" ? String(req.browserTabId ?? req.id).trim() : "";
    const conversationId = typeof (req?.conversationId ?? req?.conversation_id) === "string"
      ? String(req.conversationId ?? req.conversation_id).trim()
      : "";
    if (!browserStorageId) {
      return { status: "missing" };
    }
    const owners = Array.from(views.values()).filter(
      (candidate) => candidate.browserStorageId === browserStorageId
        && (candidate.view?.webContents != null && !candidate.view.webContents.isDestroyed?.() || candidate.isSuspended),
    );
    if (owners.some((candidate) => candidate.windowInstanceId !== windowInstanceId)) {
      return { status: "owned-by-another-window" };
    }
    const liveMatch = owners.find(
      (candidate) => candidate.windowInstanceId === windowInstanceId
        && candidate.id === browserTabId
        && candidate.conversationId === conversationId
        && !candidate.isSuspended
        && candidate.view?.webContents != null
        && !candidate.view.webContents.isDestroyed?.(),
    );
    if (liveMatch) {
      return {
        status: "already-live",
        browserStorageId: liveMatch.browserStorageId,
        snapshot: targetState(liveMatch),
      };
    }
    const suspendedMatch = owners.find(
      (candidate) => candidate.windowInstanceId === windowInstanceId
        && candidate.id === browserTabId
        && candidate.conversationId === conversationId
        && candidate.isSuspended,
    );
    if (suspendedMatch) {
      const snap = suspendedMatch.serializedPageState || pageSnapshotStore.get({ browserStorageId });
      if (!snap) return { status: "missing" };
      return {
        status: "snapshot-ready",
        browserStorageId,
        snapshot: buildRestoredSnapshotSummary(snap, { isSuspended: true }),
      };
    }
    if (
      owners.length > 0
      || !pageSnapshotStore.isDurableStorageIdentityOwnedBy({ browserStorageId, browserTabId, conversationId })
    ) {
      return { status: "missing" };
    }
    pageSnapshotStore.enablePersistence({ browserStorageId });
    const stored = pageSnapshotStore.get({ browserStorageId });
    if (!stored) {
      return { status: "missing" };
    }
    return {
      status: "snapshot-ready",
      browserStorageId,
      snapshot: buildRestoredSnapshotSummary(stored, { isSuspended: true }),
    };
  });
}

async function restoreTab(payload = {}) {
  const windowInstanceId = payload.window_instance_id || payload.windowInstanceId;
  const conversationId = conversationIdFrom(payload);
  const mainWindow = requireWindow(windowInstanceId);
  const requestedId = assertViewId(payload.id ?? payload.browserTabId);
  const key = viewKey(windowInstanceId, requestedId);
  let entry = views.get(key);
  if (entry) {
    if (entry.conversationId !== conversationId) {
      throw new Error("Embedded browser tab belongs to another conversation.");
    }
    return restoreSuspendedEntry(entry);
  }
  const browserStorageId = typeof payload.browserStorageId === "string" ? payload.browserStorageId.trim() : "";
  const stored = browserStorageId
    ? pageSnapshotStore.get({ browserStorageId })
    : null;
  if (!stored) {
    throw new Error("No persisted browser tab snapshot is available to restore.");
  }
  if (!pageSnapshotStore.isDurableStorageIdentityOwnedBy({ browserStorageId, browserTabId: requestedId, conversationId })) {
    throw new Error("Persisted browser tab snapshot belongs to another tab or conversation.");
  }
  const restoreUrl = stored.url || stored.navigation?.entries?.[stored.navigation.currentIndex]?.url || "";
  entry = createViewEntry(
    { id: requestedId, conversationId, windowInstanceId, mainWindow, url: restoreUrl },
    {
      browserStorageId,
      serializedPageState: stored,
      isColdRestore: true,
      skipBudgetEnforce: true,
    },
  );
  entry.title = stored.title || entry.title;
  entry.faviconUrl = stored.faviconUrl || "";
  entry.isRestoring = true;
  let historyResult = { restored: false, usedNavigationHistory: false };
  try {
    historyResult = await restoreEntryHistory(entry, stored);
  } finally {
    if (views.get(entry.key) === entry) {
      entry.isRestoring = false;
      entry.isColdRestore = false;
      updateEntrySessionState(entry);
      emit(entry, "restored", {
        usedNavigationHistory: Boolean(historyResult.usedNavigationHistory),
        browserStorageId: entry.browserStorageId,
      });
      tabBudgetController.enforceDetachedPageBudget(windowInstanceId);
    }
  }
  return {
    restored: Boolean(historyResult.restored),
    usedNavigationHistory: Boolean(historyResult.usedNavigationHistory),
    ...(historyResult.superseded ? { superseded: true } : {}),
    target: targetState(entry),
  };
}

function getTabLifecycleState(payload = {}) {
  const windowInstanceId = payload.window_instance_id || payload.windowInstanceId || "";
  const entries = windowInstanceId
    ? Array.from(views.values()).filter(e => e.windowInstanceId === windowInstanceId)
    : Array.from(views.values());
  return {
    budget: tabBudgetController.budget,
    workingSetProtectionMs: tabBudgetController.workingSetProtectionMs,
    liveDetachedCount: entries.filter(e => e.sessionState === "live-detached" && e.view?.webContents && !e.view.webContents.isDestroyed?.()).length,
    suspendedCount: entries.filter(e => e.isSuspended).length,
    tabs: entries.map(e => ({
      id: e.id,
      conversationId: e.conversationId,
      windowInstanceId: e.windowInstanceId,
      browserStorageId: e.browserStorageId,
      sessionState: e.sessionState,
      isSuspended: Boolean(e.isSuspended),
      isRestoring: Boolean(e.isRestoring),
      mountGeneration: e.mountGeneration,
      pendingTeardown: e.pendingTeardown ? { ...e.pendingTeardown } : null,
      candidateRank: tabBudgetController.getCandidateRank(e.windowInstanceId, e),
      protection: tabBudgetController.getProtection(e.windowInstanceId, e),
    })),
  };
}

function persistWindowSnapshots(windowInstanceId = null) {
  for (const entry of views.values()) {
    if (windowInstanceId && entry.windowInstanceId !== windowInstanceId) continue;
    if (entry.pendingTeardown?.reason === "closed") continue;
    pageSnapshotStore.persistCurrent(entry);
  }
  return pageSnapshotStore.flush();
}

function activate(id, conversationId, windowInstanceId) {
  const requestedId = typeof id === "string" ? id.trim() : "";
  if (requestedId) {
    const direct = views.get(viewKey(windowInstanceId, assertViewId(requestedId)));
    if (direct && direct.awaitingHandoff && isAuthorizedHandoffClaim(direct, { windowInstanceId, conversationId })) {
      clearViewHandoffState(direct);
    }
  }
  const entry = selectEntry(id, conversationId, windowInstanceId, { allowSuspended: true });
  if (entry.pendingTeardown?.reason === "suspended") {
    entry.pendingTeardown = null;
    entry.pendingSuspensionId = null;
    entry.mountGeneration = (entry.mountGeneration || 1) + 1;
  }
  activeViewIds.set(windowInstanceId, entry.id);
  tabBudgetController.markTabSelected(windowInstanceId, entry);
  if (entry.isSuspended || !entry.view) {
    void restoreSuspendedEntry(entry).catch((error) => {
      appendDesktopLog(`[desktop] failed to restore suspended browser tab ${entry.id}: ${error?.message || error}`);
    });
  }
  for (const candidate of views.values()) {
    if (candidate.windowInstanceId === windowInstanceId) syncViewPresentation(candidate);
  }
  tabBudgetController.enforceDetachedPageBudget(windowInstanceId);
  return true;
}

// Desktop 49173 bootstrap 53630.Gr → 38988.h and early-bootstrap-601
// eyh. A visible local preview needs compositor frames even when its host
// window is occluded. This affects scheduling only, never navigation policy.
const localPreviewHosts = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "::1"]);
function isLocalPreviewUrl(value) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url) return false;
  if (url.protocol === "http:" || url.protocol === "https:") {
    return localPreviewHosts.has(url.hostname) || url.hostname.endsWith(".localhost");
  }
  if (url.protocol !== "file:" || (url.hostname && url.hostname !== "localhost")) return false;
  const pathname = url.pathname.replaceAll("\\", "/").replace(/^\/{3,}/, "//");
  return !/^\/\/[^/]+\/[^/]+/.test(pathname);
}

function syncPreviewThrottling(entry) {
  const contents = entry.view?.webContents;
  if (!contents?.setBackgroundThrottling || contents.isDestroyed?.()) return;
  if (entry.captureInFlight || (entry.occlusionCapture && !entry.occlusionCapture.hideReleased)) return;
  const active = isLocalPreviewUrl(entry.previewUrl || entry.url)
    && (entry.presented || entry.agentControls.size > 0 || contents.isBeingCaptured?.());
  if (!active && !entry.previewUnthrottled) return;
  const throttle = !active;
  if (contents.getBackgroundThrottling?.() !== throttle) contents.setBackgroundThrottling(throttle);
  entry.previewUnthrottled = !throttle;
}

function occlusionCaptureUnavailableError() {
  return new Error("当前页面暂不可截取遮挡快照。");
}

// A renderer overlay was dismissed or replaced before its frame arrived.
// Reject the internal waiter, but distinguish this from a failed native capture.
function supersededOcclusionError(message = "当前页面暂不可截取遮挡快照。") {
  return Object.assign(new Error(message), { code: "ERR_BROWSER_OCCLUSION_SUPERSEDED" });
}

function navigationOcclusionError() {
  return supersededOcclusionError("浏览器页面正在切换，已放弃过期的遮挡快照。");
}

function failHiddenCaptureWaiters(entry) {
  for (const complete of Array.from(entry.captureWaiters)) {
    if (complete.failWhenHidden) {
      complete(null, complete.hiddenError || new Error("浏览器页面不可见，请重新选择批注位置。"));
    }
  }
}

function settleOcclusionCapture(entry, state, image, error, { flushDeferredHide = true } = {}) {
  if (!state || state.settled) return;
  state.settled = true;
  if (state.timeoutId) {
    clearTimeout(state.timeoutId);
    state.timeoutId = null;
  }
  if (state.retryId) clearTimeout(state.retryId);
  if (entry.occlusionCapture === state) entry.occlusionCapture = null;
  if (!state.hideReleased) releaseOcclusionPresentation(entry, state, flushDeferredHide);
  if (error) state.reject(error);
  else state.resolve(image);
}

function releaseOcclusionPresentation(entry, state, flushDeferredHide) {
  state.hideReleased = true;
  const contents = state.contents;
  if (!contents.isDestroyed?.()) contents.setBackgroundThrottling(state.backgroundThrottling);
  const deferredHide = state.deferredHide;
  state.deferredHide = null;
  if (
    flushDeferredHide
    && deferredHide
    && views.get(entry.key) === entry
    && entry.view?.webContents === contents
    && entry.window
    && !entry.window.isDestroyed()
    && !contents.isDestroyed?.()
  ) {
    applyBoundsAndViewport(entry, deferredHide.payload, deferredHide.bounds, deferredHide.zoomFactor);
  }
  syncPreviewThrottling(entry);
}

function captureOcclusionPage(entry, stillCurrent) {
  const contents = entry.view.webContents;
  if (!entry.presented || contents.isDestroyed?.()) {
    return Promise.reject(occlusionCaptureUnavailableError());
  }
  const previous = entry.occlusionCapture;
  let inheritedHide = null;
  if (previous && !previous.settled) {
    inheritedHide = previous.deferredHide;
    previous.deferredHide = null;
    settleOcclusionCapture(
      entry,
      previous,
      null,
      navigationOcclusionError(),
      { flushDeferredHide: false },
    );
  }
  const backgroundThrottling = contents.getBackgroundThrottling?.() ?? false;
  if (!contents.isDestroyed?.()) contents.setBackgroundThrottling?.(false);
  return new Promise((resolve, reject) => {
    const state = {
      settled: false,
      resolve,
      reject,
      contents,
      backgroundThrottling,
      hideReleased: false,
      deferredHide: inheritedHide,
      retryId: null,
      timeoutId: null,
    };
    entry.occlusionCapture = state;
    const startedAt = Date.now();
    const expire = () => settleOcclusionCapture(entry, state, null, occlusionCaptureUnavailableError());
    state.timeoutId = setTimeout(() => {
      if (state.settled) return;
      if (!state.deferredHide || state.retryId || occlusionReadyContents.has(contents)) return expire();
      // At 250ms always yield to the menu and restore throttling. The first
      // copy was requested while visible. Never re-show or recapture it.
      state.timeoutId = setTimeout(expire, COLD_OCCLUSION_READBACK_GRACE_MS);
      releaseOcclusionPresentation(entry, state, true);
    }, OCCLUSION_CAPTURE_TIMEOUT_MS);
    // Read the presented surface immediately. A cold compositor can reject
    // before painting a single frame. Give only that case one chance to paint
    // inside the same deadline, without running code in the guest.
    const read = async (retryAllowed) => {
      if (state.settled) return;
      if (!entry.presented || !stillCurrent()) {
        settleOcclusionCapture(entry, state, null, supersededOcclusionError());
        return;
      }
      try {
        const image = await contents.capturePage();
        if (state.settled) return;
        const error = !image || image.isEmpty() ? occlusionCaptureUnavailableError() : null;
        settleOcclusionCapture(entry, state, image, error);
      } catch (error) {
        if (state.settled) return;
        if (retryAllowed && error?.message === "UnknownVizError" && !state.hideReleased
          && entry.presented && stillCurrent() && !occlusionReadyContents.has(contents)) {
          // A first frame can still be missing after two display ticks.
          // Split the remaining presentation budget between paint and copy.
          const remaining = OCCLUSION_CAPTURE_TIMEOUT_MS - Math.max(0, Date.now() - startedAt);
          if (remaining > 0) {
            state.retryId = setTimeout(() => {
              state.retryId = null;
              void read(false);
            }, remaining / 2);
            return;
          }
        }
        settleOcclusionCapture(entry, state, null, error);
      }
    };
    void read(true);
  });
}

function syncFrameCapture(entry) {
  const contents = entry.view.webContents;
  if (!entry.presented || entry.captureWaiters.size === 0 || entry.captureInFlight) {
    if (!entry.presented) failHiddenCaptureWaiters(entry);
    return;
  }
  entry.captureInFlight = true;
  const backgroundThrottling = contents.getBackgroundThrottling();
  contents.setBackgroundThrottling(false);
  // Resize and visibility reach Chromium asynchronously. Two actual animation
  // frames let the presented viewport paint before requesting its compositor
  // image; this does not poll or substitute another page's rendering.
  void contents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))")
    .then(async () => {
      if (!entry.presented || entry.captureWaiters.size === 0) {
        if (!entry.presented) failHiddenCaptureWaiters(entry);
        return;
      }
      const image = await contents.capturePage();
      const error = image.isEmpty() ? new Error("Browser compositor returned an empty frame.") : null;
      for (const complete of Array.from(entry.captureWaiters)) complete(image, error);
    })
    .catch((error) => {
      for (const complete of Array.from(entry.captureWaiters)) complete(null, error);
    })
    .finally(() => {
      if (!contents.isDestroyed()) contents.setBackgroundThrottling(backgroundThrottling);
      entry.captureInFlight = false;
      syncPreviewThrottling(entry);
      syncFrameCapture(entry);
    });
}

function syncViewPresentation(entry) {
  if (!entry.view || entry.isSuspended) {
    entry.presented = false;
    updateEntrySessionState(entry);
    return;
  }
  const bounds = entry.view.getBounds();
  const wasPresented = entry.presented;
  entry.presented = entry.layoutBound && activeViewIds.get(entry.windowInstanceId) === entry.id && bounds.width > 0 && bounds.height > 0;
  if (wasPresented && !entry.presented) {
    commentPreviews.dispose(entry);
    entry.presentationVersion = (entry.presentationVersion ?? 0) + 1;
    entry.usbChooser?.controller.abort();
  }
  entry.view.setVisible(entry.presented);
  if (entry.commentEditor || entry.commentMarkerContext?.toolbar) syncAnnotationToolbar(entry);
  syncPreviewThrottling(entry);
  if (entry.presented) {
    if (entry.pendingTeardown?.reason === "suspended") {
      entry.pendingTeardown = null;
      entry.pendingSuspensionId = null;
      entry.mountGeneration = (entry.mountGeneration || 1) + 1;
    }
    void presentGuestPermission(entry);
  } else {
    if (!canPresentGuestPermission(entry)) pauseGuestPermission(entry);
    const pending = entry.occlusionCapture;
    if (pending && (!pending.hideReleased || activeViewIds.get(entry.windowInstanceId) !== entry.id)) {
      settleOcclusionCapture(entry, pending, null, pending.hideReleased
        ? supersededOcclusionError() : occlusionCaptureUnavailableError());
    }
    failHiddenCaptureWaiters(entry);
  }
  updateEntrySessionState(entry);
  if (wasPresented !== entry.presented) {
    onMenuStateChanged(entry.window);
    if (!entry.presented) {
      pageSnapshotStore.persistCurrent(entry);
      tabBudgetController.enforceDetachedPageBudget(entry.windowInstanceId);
    }
  }
  syncFrameCapture(entry);
}

function capturePresentedPage(entry, control) {
  control.signal?.throwIfAborted();
  if (control.failWhenHidden && !entry.presented) {
    return Promise.reject(control.hiddenError || new Error("浏览器页面不可见，请重新选择批注位置。"));
  }
  return new Promise((resolve, reject) => {
    const complete = (image, error) => {
      entry.captureWaiters.delete(complete);
      control.signal?.removeEventListener("abort", cancelled);
      syncFrameCapture(entry);
      if (error) reject(error); else resolve(image);
    };
    complete.failWhenHidden = Boolean(control.failWhenHidden);
    complete.hiddenError = control.hiddenError;
    const cancelled = () => complete(null, control.signal.reason);
    entry.captureWaiters.add(complete);
    control.signal?.addEventListener("abort", cancelled, { once: true });
    syncFrameCapture(entry);
  });
}

function noteUserActivation(entry) {
  entry.lastUserActivationAt = Date.now();
  entry.userActivationRemaining = 1;
  entry.userActivationSeq = (entry.userActivationSeq ?? 0) + 1;
}

function hasRecentUserActivation(entry, windowMs = 5000) {
  return (entry.userActivationRemaining ?? 0) > 0
    && Date.now() - (entry.lastUserActivationAt ?? 0) <= windowMs;
}

function classifyLoadError(errorCode, errorDescription = "", validatedURL = "") {
  const code = Number(errorCode);
  const desc = String(errorDescription || "").trim();
  const upper = desc.toUpperCase();
  let host = "";
  try {
    host = validatedURL ? new URL(validatedURL).hostname : "";
  } catch {
    host = "";
  }

  let category = "generic";
  if (code === -105 || code === -137 || upper.includes("ERR_NAME_NOT_RESOLVED") || upper.includes("ERR_NAME_RESOLUTION_FAILED")) {
    category = "dns";
  } else if (code === -106 || code === -21 || upper.includes("ERR_INTERNET_DISCONNECTED") || upper.includes("ERR_NETWORK_CHANGED")) {
    category = "offline";
  } else if (
    code === -102 || code === -109 || code === -101 || code === -100
    || upper.includes("ERR_CONNECTION_REFUSED")
    || upper.includes("ERR_ADDRESS_UNREACHABLE")
    || upper.includes("ERR_CONNECTION_RESET")
    || upper.includes("ERR_CONNECTION_CLOSED")
  ) {
    category = "refused";
  } else if (code === -7 || code === -118 || upper.includes("ERR_TIMED_OUT") || upper.includes("ERR_CONNECTION_TIMED_OUT")) {
    category = "timeout";
  } else if ((Number.isFinite(code) && code <= -200 && code >= -219) || upper.includes("ERR_CERT_")) {
    category = "certificate";
  } else if (
    code === -107 || code === -113 || code === -126 || code === -148
    || upper.includes("ERR_SSL_") || upper.includes("ERR_TLS_")
  ) {
    category = "ssl";
  }

  const presets = {
    dns: {
      title: browserText("Site can't be reached", "无法访问此网站"),
      message: browserText(
        host ? `The server IP address for ${host} could not be found.` : "The server DNS address could not be resolved.",
        host ? `找不到 ${host} 的服务器 IP 地址。` : "无法解析该网站的 DNS 地址。",
      ),
      suggestions: [
        browserText("Check the URL for typos.", "检查网址拼写是否正确。"),
        browserText("Check your DNS and network connection.", "检查网络连接或 DNS 设置。"),
      ],
    },
    offline: {
      title: browserText("No internet connection", "未连接到互联网"),
      message: browserText("Your device appears to be offline.", "当前设备似乎处于离线状态。"),
      suggestions: [
        browserText("Reconnect to Wi-Fi or Ethernet and try again.", "请检查 Wi-Fi 或有线网络连接后重试。"),
        browserText("Verify proxy or VPN settings.", "检查代理或 VPN 设置。"),
      ],
    },
    refused: {
      title: browserText("Connection refused", "连接被拒绝"),
      message: browserText(
        host ? `${host} refused to connect.` : "The remote server refused the connection.",
        host ? `${host} 拒绝了连接请求。` : "目标服务器拒绝了连接请求。",
      ),
      suggestions: [
        browserText("Verify the local dev server or remote service is running.", "确认本地开发服务或远程服务正在运行。"),
        browserText("Check the port number and firewall settings.", "检查端口号与防火墙规则。"),
      ],
    },
    timeout: {
      title: browserText("Connection timed out", "连接超时"),
      message: browserText(
        host ? `${host} took too long to respond.` : "The server took too long to respond.",
        host ? `${host} 响应时间过长。` : "服务器响应超时。",
      ),
      suggestions: [
        browserText("Retry loading the page.", "尝试重新加载此页面。"),
        browserText("Check network latency, proxy, or firewall.", "检查网络延迟、代理或防火墙设置。"),
      ],
    },
    certificate: {
      title: browserText("Certificate error", "证书无效"),
      message: browserText(
        host ? `The security certificate for ${host} is not trusted.` : "The site's security certificate could not be verified.",
        host ? `${host} 的安全证书不受信任或已过期。` : "无法验证该网站的安全证书。",
      ),
      suggestions: [
        browserText("Check your system date and time.", "检查系统日期和时间是否准确。"),
        browserText("Avoid entering sensitive data on untrusted pages.", "请勿在证书异常的页面输入敏感信息。"),
      ],
    },
    ssl: {
      title: browserText("Secure connection failed", "安全连接失败"),
      message: browserText(
        host ? `Could not establish a secure TLS/SSL connection to ${host}.` : "Could not establish a secure TLS/SSL connection.",
        host ? `无法与 ${host} 建立安全的 TLS/SSL 连接。` : "无法建立安全的 TLS/SSL 连接。",
      ),
      suggestions: [
        browserText("Confirm the server supports modern TLS protocols.", "确认服务器支持受信任的 TLS 协议。"),
        browserText("Check TLS inspection proxy or antivirus HTTPS scanning.", "检查代理或安全软件的 HTTPS 拦截设置。"),
      ],
    },
    generic: {
      title: browserText("Page failed to load", "页面加载失败"),
      message: desc || browserText("The page could not be loaded.", "页面加载失败，请重试。"),
      suggestions: [
        browserText("Reload the page or verify the address.", "请刷新重试或检查地址是否有效。"),
      ],
    },
  };
  const preset = presets[category] || presets.generic;
  return {
    category,
    errorCode: Number.isFinite(code) ? code : 0,
    errorDescription: desc,
    validatedURL: String(validatedURL || ""),
    host,
    title: preset.title,
    message: preset.message,
    suggestions: preset.suggestions,
    retryable: true,
    timestamp: Date.now(),
  };
}

async function readBoundedResponseBytes(resp, maxBytes, abortController = null) {
  const contentLengthHeader = resp.headers?.get?.("content-length");
  if (contentLengthHeader != null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try { await resp.body?.cancel?.(); } catch { /* ignore */ }
      try { abortController?.abort?.(); } catch { /* ignore */ }
      return null;
    }
  }
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          try { abortController?.abort?.(); } catch { /* ignore */ }
          return null;
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
    if (total === 0) return null;
    return Buffer.concat(chunks, total);
  }
  // Fallback only for minimal test mocks lacking a ReadableStream body.
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length === 0 || buf.length > maxBytes) return null;
  return buf;
}

async function fetchImagePayloadForAttach(entry, imageInfo = {}) {
  const url = typeof imageInfo?.url === "string" ? imageInfo.url.trim() : "";
  if (!url || !/^(?:https?|data|blob):/i.test(url)) return null;
  let decoded = decodeDataUrlImage(url);
  if (!decoded && /^https?:/i.test(url) && typeof entry?.view?.webContents?.session?.fetch === "function") {
    // W10DW3-07: Enforce navigation/SSRF policy (block unapproved private-network
    // targets and credentialed URLs) and bound streaming reads to MAX_DRAGGED_IMAGE_BYTES.
    const decision = assessNavigationTarget(url, entry.conversationId, entry, { manualNavigation: false });
    const sameOriginAsPage = normalizeOrigin(url) && normalizeOrigin(url) === normalizeOrigin(entry.view.webContents.getURL?.() || entry.url);
    if (!decision.allowed && !(sameOriginAsPage && approvedPrivateOrigin(entry, url))) {
      appendDesktopLog(`[desktop] blocked unsafe attach-image fetch for ${url}: ${decision.reason || decision.risk || "denied"}`);
      return null;
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const resp = await entry.view.webContents.session.fetch(url, controller ? { signal: controller.signal } : undefined);
    if (resp?.ok) {
      const contentType = String(resp.headers?.get?.("content-type") || "image/png").split(";")[0].trim();
      if (contentType.startsWith("image/")) {
        const buf = await readBoundedResponseBytes(resp, MAX_DRAGGED_IMAGE_BYTES, controller);
        if (buf && buf.length > 0 && buf.length <= MAX_DRAGGED_IMAGE_BYTES) {
          decoded = { type: contentType, bytes: new Uint8Array(buf) };
        }
      }
    }
  } else if (!decoded && /^blob:/i.test(url) && typeof entry?.view?.webContents?.executeJavaScript === "function") {
    const readBlobScript = `(async () => {
      const resp = await fetch(${JSON.stringify(url)});
      if (!resp.ok) return null;
      const blob = await resp.blob();
      if (!blob.size || blob.size > ${MAX_DRAGGED_IMAGE_BYTES}) return null;
      const mime = (blob.type && blob.type.startsWith("image/")) ? blob.type : "image/png";
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return "data:" + mime + ";base64," + btoa(binary);
    })()`;
    const dataUrl = await entry.view.webContents.executeJavaScript(readBlobScript, true);
    decoded = decodeDataUrlImage(dataUrl);
  }
  if (!decoded) return null;
  const dataBase64 = Buffer.from(decoded.bytes).toString("base64");
  return {
    id: entry.id,
    conversationId: entry.conversationId,
    url,
    alt: typeof imageInfo?.alt === "string" ? imageInfo.alt : "",
    mimeType: decoded.type,
    dataBase64,
    dataUrl: `data:${decoded.type};base64,${dataBase64}`,
    byteLength: decoded.bytes.byteLength,
  };
}

function registerStandaloneBrowserWindow(popupWindow, ownerEntry = null, initialUrl = "") {
  const contents = popupWindow?.webContents;
  if (!popupWindow || !contents) return null;
  const wcId = Number(contents.id);
  const existing = Number.isFinite(wcId) ? entriesByWebContentsId.get(wcId) : null;
  if (existing && existing.standaloneWindow && standaloneWindowEntries.get(existing.key) === existing) {
    return existing;
  }
  if (contents.session) {
    configureGuestSession(contents.session);
  }
  const id = `standalone-${randomUUID()}`;
  const key = Number.isFinite(wcId) ? `standalone:${wcId}` : `standalone:${id}`;
  const entry = {
    id,
    key,
    standaloneWindow: true,
    conversationId: ownerEntry?.conversationId || "",
    windowInstanceId: ownerEntry?.windowInstanceId || "",
    window: popupWindow,
    view: { webContents: contents },
    webContentsId: Number.isFinite(wcId) ? wcId : null,
    url: typeof initialUrl === "string" ? initialUrl : "",
    title: "",
    manualNavigation: true,
    agentControls: new Set(),
    activeBrowserRequests: new Map(),
    approvedPrivateOrigins: new Set(ownerEntry?.approvedPrivateOrigins || []),
    networkStarted: new Map(),
    networkEvents: [],
    consoleMessages: [],
  };
  standaloneWindowEntries.set(key, entry);
  if (Number.isFinite(wcId)) {
    entriesByWebContentsId.set(wcId, entry);
  }
  const cleanup = () => {
    if (standaloneWindowEntries.get(key) === entry) {
      standaloneWindowEntries.delete(key);
    }
    if (Number.isFinite(wcId) && entriesByWebContentsId.get(wcId) === entry) {
      entriesByWebContentsId.delete(wcId);
    }
    pendingNavigations.delete(key);
  };
  popupWindow.once?.("closed", cleanup);
  contents.once?.("destroyed", cleanup);
  contents.on?.("did-create-window", (childWin, details) => {
    registerStandaloneBrowserWindow(childWin, entry, details?.url || "");
  });
  contents.on?.("did-navigate", (_event, url) => {
    entry.url = url || entry.url;
  });
  contents.on?.("page-title-updated", (_event, title) => {
    entry.title = title || entry.title;
  });
  return entry;
}

function openContextLinkInNewWindow(entry, linkURL) {
  if (!entry || (views.get(entry.key) !== entry && standaloneWindowEntries.get(entry.key) !== entry)) return false;
  const decision = assessNavigationTarget(linkURL, entry.conversationId, entry, { manualNavigation: true });
  if (!decision.allowed) return false;
  if (typeof onOpenLinkInNewWindow === "function") {
    try {
      void Promise.resolve(onOpenLinkInNewWindow(entry, linkURL)).catch(error => {
        appendDesktopLog(`[desktop] open link in new window handler failed: ${error?.message || error}`);
      });
      return true;
    } catch (error) {
      appendDesktopLog(`[desktop] open link in new window handler threw: ${error?.message || error}`);
    }
  }
  if (typeof BrowserWindow === "function") {
    const popup = new BrowserWindow({
      width: 1120,
      height: 760,
      show: true,
      autoHideMenuBar: true,
      webPreferences: GUEST_WEB_PREFERENCES,
    });
    const registered = registerStandaloneBrowserWindow(popup, entry, linkURL);
    popup.webContents?.setWindowOpenHandler?.((details) => {
      const targetUrl = details?.url || "";
      const targetDecision = assessNavigationTarget(targetUrl, entry.conversationId, { ...entry, manualNavigation: false });
      if (!targetDecision.allowed && !targetDecision.requiresPrivateNetworkApproval) {
        return { action: "deny" };
      }
      const sourceOrigin = normalizeOrigin(popup.webContents.getURL?.() || linkURL);
      if (effectiveSiteSetting(sourceOrigin, "popups") !== "allow" && details?.userGesture !== true) {
        return { action: "deny" };
      }
      return { action: "allow", overrideBrowserWindowOptions: { webPreferences: GUEST_WEB_PREFERENCES } };
    });
    void popup.loadURL(linkURL).catch(error => {
      appendDesktopLog(`[desktop] new browser window navigation failed: ${error?.message || error}`);
    });
    return Boolean(registered || popup);
  }
  return openContextLinkInNewTab(entry, linkURL);
}

function openContextLinkInNewTab(entry, linkURL) {
  if (!entry || views.get(entry.key) !== entry) return false;
  const decision = assessNavigationTarget(linkURL, entry.conversationId, entry, { manualNavigation: true });
  if (!decision.allowed) return false;
  const child = createViewEntry({
    id: randomUUID(),
    conversationId: entry.conversationId,
    windowInstanceId: entry.windowInstanceId,
    mainWindow: entry.window,
    url: linkURL,
  });
  child.manualNavigation = true;
  if (approvedPrivateOrigin(entry, linkURL)) child.approvedPrivateOrigins.add(normalizeOrigin(linkURL));
  emit(child, "page", { active: true, insertToRightOfTabId: entry.id });
  void child.view.webContents.loadURL(linkURL).catch(error => {
    appendDesktopLog(`[desktop] embedded browser context-menu new tab navigation failed: ${error?.message || error}`);
  });
  return true;
}

function primaryMenuAccelerators(key) {
  return [`CommandOrControl+${key}`, platform === "darwin" ? `Command+${key}` : `Control+${key}`,
    platform === "darwin" ? `Cmd+${key}` : `Ctrl+${key}`];
}

function hasMenuAccelerator(menu, aliases) {
  return menu?.items?.some(item => item.enabled &&
    (aliases.includes(item.accelerator) || hasMenuAccelerator(item.submenu, aliases)));
}

function attachViewEvents(entry) {
  const webContents = entry.view.webContents;
  attachGuestAutofill(entry, () => browserPersonalData, {
    Menu,
    dialog,
    clipboard,
    shell,
    text: browserText,
    appendDesktopLog,
    onOpenInNewTab: (ownerEntry, linkURL) => {
      openContextLinkInNewTab(ownerEntry, linkURL);
    },
    onOpenInNewWindow: (ownerEntry, linkURL) => {
      openContextLinkInNewWindow(ownerEntry, linkURL);
    },
    onOpenExternal: (ownerEntry, linkURL) => {
      const decision = assessNavigationTarget(linkURL, ownerEntry.conversationId, ownerEntry, { manualNavigation: true });
      if (!decision.allowed) return;
      void shell.openExternal(linkURL);
    },
    onAttachImage: (ownerEntry, imageInfo) => {
      void fetchImagePayloadForAttach(ownerEntry, imageInfo).then(payload => {
        if (!payload || views.get(ownerEntry.key) !== ownerEntry) return;
        const win = ownerEntry.window;
        if (win && !win.isDestroyed?.()) {
          win.webContents.send("minicode:embeddedBrowser:attachImage", payload);
        }
        emit(ownerEntry, "attach-image", {
          url: payload.url,
          alt: payload.alt,
          mimeType: payload.mimeType,
          byteLength: payload.byteLength,
        });
      }).catch(error => {
        appendDesktopLog(`[desktop] attach image from browser context menu failed: ${error?.message || error}`);
      });
    },
  });
  webContents.on("navigation-history-changed", (_event, details) => {
    if (details?.reason !== "changed") navigationMenus.delete(webContents);
  });
  webContents.on("being-captured-state-changed", () => {
    if (entry.view?.webContents === webContents) syncPreviewThrottling(entry);
  });
  webContents.on("did-start-navigation", details => {
    if (entry.view?.webContents === webContents && entry.usbChooser && (details.isMainFrame || details.frame === entry.usbChooser.frame)) {
      entry.usbChooser.controller.abort();
    }
    if (details.isMainFrame) {
      if (entry.view?.webContents === webContents) {
        entry.previewUrl = details.url || entry.url;
        syncPreviewThrottling(entry);
      }
      navigationMenus.delete(webContents);
      const pending = pendingNavigations.get(entry.key);
      if (pending?.historyUrl) {
        // Only the next browser-initiated navigation can consume this click.
        if (pending.started || !pending.submitted || details.initiator || details.url !== pending.historyUrl) {
          pendingNavigations.delete(entry.key);
          syncNativeBrowserTargets();
        } else pending.started = true;
      }
    }
    entry.webMcpGeneration++;
    entry.webMcpRegistrations.clear();
    if (details.isMainFrame) {
      entry.webMcpState = createWebMcpPageState();
      entry.navigationGeneration++;
      entry.documentVersion++;
      if (!details.isSameDocument) occlusionReadyContents.delete(webContents);
      // The guest can discard the old surface before capturePage resolves,
      // even for a reload at the same URL. Release the menu and its timers
      // now. A late Viz error belongs to the superseded document.
      if (entry.occlusionCapture?.contents === webContents) {
        settleOcclusionCapture(entry, entry.occlusionCapture, null, navigationOcclusionError());
      }
      if (entry.commentEditor || entry.commentMarkerContext) {
        entry.commentEditor = null;
        entry.commentMarkerContext = null;
        syncGuestCommentMarkers(entry);
      }
      entry.fileChoosers.clear();
      entry.pageLoaded = false;
      entry.loadError = null;
      entry.unresponsive = false;
      entry.crashed = null;
      commentAdjustments.clear(entry);
      if (entry.commentOverlaySessions instanceof Map) entry.commentOverlaySessions.clear();
      if (entry.savedComments instanceof Map) entry.savedComments.clear();
      if (entry.designOverlay?.changesets instanceof Map) {
        entry.designOverlay.changesets.clear();
        entry.designOverlay.activeSelector = null;
      }
    }
  });

  webContents.setWindowOpenHandler((details) => {
    const { url, disposition, referrer, postBody } = details;
    const decision = assessNavigationTarget(url, entry.conversationId, entry);
    if (!decision.allowed && !decision.requiresPrivateNetworkApproval) {
      return { action: "deny" };
    }
    const sourceOrigin = normalizeOrigin(webContents.getURL() || entry.url);
    const popupSetting = effectiveSiteSetting(sourceOrigin, "popups");
    if (popupSetting !== "allow") {
      const activated = details.userGesture === true || hasRecentUserActivation(entry, 5000);
      if (!activated) return { action: "deny" };
      if (details.userGesture !== true) {
        entry.userActivationRemaining = Math.max(0, (entry.userActivationRemaining ?? 0) - 1);
      }
    }
    return { action: "allow", outlivesOpener: true, overrideBrowserWindowOptions: { webPreferences: GUEST_WEB_PREFERENCES }, createWindow: options => {
      const child = createViewEntry({ id: randomUUID(), conversationId: entry.conversationId,
        windowInstanceId: entry.windowInstanceId, mainWindow: entry.window, url }, options);
      child.agentControls = new Map(entry.agentControls);
      child.activeBrowserRequests = new Map(entry.activeBrowserRequests);
      child.manualNavigation = entry.manualNavigation;
      if (approvedPrivateOrigin(entry, url)) child.approvedPrivateOrigins.add(normalizeOrigin(url));
      emit(child, "page", { active: disposition !== "background-tab", insertToRightOfTabId: entry.id });
      if (!options.webContents) {
        // OpenURLFromTab supplies the original destination/referrer/body but
        // no guest to adopt. Custom createWindow owns this first navigation.
        void child.view.webContents.loadURL(url, { httpReferrer: referrer,
          ...(postBody && { postData: postBody.data,
            extraHeaders: `content-type: ${postBody.contentType}${postBody.boundary != null ? `; boundary=${postBody.boundary}` : ""}` }),
        }).catch(error => {
          // did-fail-load publishes the native failure to the original page.
          appendDesktopLog(`[desktop] embedded browser child navigation rejected: ${error.message}`);
        });
      }
      return child.view.webContents;
    } };
  });

  // Electron 43.8.6 electron.d.ts:17735 guarantees Event<WebContentsWillNavigateEventParams>
  // (event.url, event.isMainFrame); args 2..6 are @deprecated.
  webContents.on("will-navigate", (event, url) => {
    const mainFrame = Boolean(event?.isMainFrame);
    const targetUrl = typeof event?.url === "string" ? event.url : (typeof url === "string" ? url : "");
    if (mainFrame && isConnectorOAuthCallbackUrl(targetUrl)) {
      event.preventDefault();
      if (typeof onDeepLink === "function") {
        onDeepLink(targetUrl, entry.window);
      }
      return;
    }
    const decision = assessNavigationTarget(targetUrl, entry.conversationId, entry);
    if (!decision.allowed && !decision.requiresPrivateNetworkApproval) {
      event.preventDefault();
      emit(entry, "error", { error: decision.reason || "已阻止不安全的页面跳转。" });
      return;
    }
    if (!mainFrame) return;
    const sourceOrigin = normalizeOrigin(webContents.getURL() || entry.url);
    const targetOrigin = normalizeOrigin(targetUrl);
    if (
      entry.pageLoaded
      && !entry.manualNavigation
      && !pendingNavigations.has(entry.key)
      && sourceOrigin
      && targetOrigin
      && sourceOrigin !== targetOrigin
      && effectiveSiteSetting(sourceOrigin, "popups") !== "allow"
      && Date.now() - (entry.lastUserActivationAt ?? 0) > 1500
    ) {
      event.preventDefault();
      emit(entry, "error", { error: browserText("Blocked automatic cross-site redirect without user activation.", "已阻止未经用户交互的跨站自动重定向。") });
    }
  });
  // Upstream app.asar:.vite/build/early-bootstrap-601-123723b3f74b8be0.js @4454975 (b):
  // Electron 43.8.6 electron.d.ts:17866 guarantees Event<WebContentsWillRedirectEventParams>
  // (event.url, event.isMainFrame); args 2..6 are @deprecated.
  webContents.on("will-redirect", (event, url) => {
    const mainFrame = Boolean(event?.isMainFrame);
    if (!mainFrame) return;
    const targetUrl = typeof event?.url === "string" ? event.url : (typeof url === "string" ? url : "");
    if (isConnectorOAuthCallbackUrl(targetUrl)) {
      event.preventDefault();
      if (typeof onDeepLink === "function") {
        onDeepLink(targetUrl, entry.window);
      }
      return;
    }
    const decision = assessNavigationTarget(targetUrl, entry.conversationId, entry);
    if (decision.allowed || decision.requiresPrivateNetworkApproval) return;
    event.preventDefault();
    emit(entry, "error", { error: decision.reason || "已阻止不安全的重定向。" });
  });
  webContents.on("did-start-loading", () => emit(entry, "loading"));
  webContents.on("before-mouse-event", (event, mouse) => {
    if (mouse?.type === "mouseDown") {
      if (mouse.button === "back" || mouse.button === 3) {
        event.preventDefault();
        navigateGuestDirection(entry, "back");
        return;
      }
      if (mouse.button === "forward" || mouse.button === 4) {
        event.preventDefault();
        navigateGuestDirection(entry, "forward");
        return;
      }
      noteUserActivation(entry);
      if (entry.presented) emit(entry, "pointer-down");
    }
  });
  let ignoringAddressFallback = false;
  const restoreMenuShortcuts = () => {
    if (!ignoringAddressFallback) return;
    ignoringAddressFallback = false;
    if (!webContents.isDestroyed()) webContents.setIgnoreMenuShortcuts(false);
  };
  webContents.on("blur", restoreMenuShortcuts);
  webContents.on("blur", () => annotationToolbars.setSuspended(entry, false));
  webContents.on("before-input-event", (event, input) => {
    restoreMenuShortcuts();
    if (input.type !== "keyDown" || input.isComposing) return;
    if (!["Shift", "Control", "Alt", "Meta"].includes(input.key)) {
      noteUserActivation(entry);
    }
    const mac = platform === "darwin";
    const primary = mac ? input.meta && !input.control && !input.alt : input.control && !input.meta && !input.alt;
    const secondary = mac ? input.control && !input.meta && !input.alt : input.alt && !input.control && !input.meta;
    const state = getWindowMenuState(entry.window);
    if (state?.shortcutRecording) return;
    const bindings = state?.acceleratorBindings;
    if (entry.presented && bindings && views.get(entry.key) === entry && !entry.window.isDestroyed()
      && !entry.window.webContents.isDestroyed?.()) {
      // 49173 early-bootstrap-601 ehs/eha. Keep the native page focused and
      // route through its own window. Page find retains priority.
      if (webContents.isFocused?.() && entry.view?.webContents === webContents && !entry.standaloneWindow
        && !((input.control || input.meta) && input.key.toLowerCase() === "f")) {
        const action = matchesBrowserShortcut(input, bindings.reopenClosedTab, mac) ? "reopen-closed-tab"
          : matchesBrowserShortcut(input, bindings.browserBookmarkPage, mac) ? "bookmark-page"
          : matchesBrowserShortcut(input, bindings.browserToggleAnnotationMode, mac) ? "toggle-annotation-mode" : null;
        if (action) {
          event.preventDefault();
          if (!input.isAutoRepeat) {
            // 49173 early-bootstrap-601 runCommandInOwner focuses the owner
            // before revealing a closed tab, including an empty address field.
            if (action === "reopen-closed-tab") entry.window.webContents.focus?.();
            emit(entry, action);
          }
          return;
        }
      }
      const numberedShortcut = browserNumberShortcut(input, bindings, mac);
      if (numberedShortcut) {
        event.preventDefault();
        entry.window.webContents.focus?.();
        emit(entry, "numbered-shortcut", { numberedShortcut });
        return;
      }
    }
    // Codex 26.1212.21740 (early-bootstrap-916, runCommandInOwner): the address
    // command belongs to the shell. Focusing the window alone leaves the guest typing.
    if (entry.presented && primary && /^[a-z]$/i.test(input.key) && webContents.isFocused?.()
      && views.get(entry.key) === entry && !entry.window.isDestroyed() && !entry.window.webContents.isDestroyed?.()) {
      const menu = Menu.getApplicationMenu();
      const item = menu?.getMenuItemById?.("minicode-shortcut-browserAddress");
      const letter = input.key.toUpperCase();
      const aliases = primaryMenuAccelerators(input.shift ? `Shift+${letter}` : letter);
      if (item?.enabled && aliases.includes(item.accelerator)) {
        event.preventDefault();
        if (!input.isAutoRepeat) {
          entry.window.webContents.focus();
          item.click({ triggeredByAccelerator: true }, entry.window, entry.window.webContents);
        }
        return;
      }
      // AppKit can invoke a shifted letter's menu item after the guest has
      // received the unshifted key. Preserve the page key and any exact binding.
      if (mac && !input.shift && item?.enabled && primaryMenuAccelerators(`Shift+${letter}`).includes(item.accelerator)
        && !hasMenuAccelerator(menu, aliases)) {
        webContents.setIgnoreMenuShortcuts(true);
        ignoringAddressFallback = true;
      }
    }
    // Before the first menu snapshot, only the persisted preset is available.
    // An empty binding in an installed keymap is an explicit removal.
    if (!bindings && entry.presented && /^[1-9]$/.test(input.key) && !input.shift && (primary || secondary)) {
      const aliases = primary ? primaryMenuAccelerators(input.key)
        : mac ? [`Control+${input.key}`, `Ctrl+${input.key}`] : [`Alt+${input.key}`];
      if (hasMenuAccelerator(Menu.getApplicationMenu(), aliases)) return;
      const primaryTarget = getShortcutPreferences().primaryNumberShortcutTarget;
      const target = primary ? primaryTarget : primaryTarget === "tabs" ? "sidebar" : "tabs";
      event.preventDefault();
      emit(entry, "numbered-shortcut", { numberedShortcut: { target, index: Number(input.key) - 1 } });
      return;
    }
    if (!(input.control || input.meta)) return;
    const key = input.key.toLowerCase();
    if (key === "f") { event.preventDefault(); emit(entry, "find-request"); }
    if (key === "p") { event.preventDefault(); emit(entry, "print-request"); }
  });
  webContents.on("found-in-page", (_event, result) => emit(entry, "find-result", { findResult: result }));
  webContents.on("did-stop-loading", () => {
    entry.pageLoaded = true;
    emit(entry, "updated");
  });
  webContents.on("did-finish-load", () => {
    const currentUrl = webContents.getURL?.() || "";
    const finishedGen = entry.navigationGeneration;
    entry.pageLoaded = true;
    // W10DW3-04: Do not wipe a fresh loadError when Chromium's internal error page
    // finishes loading for the same failed navigation generation.
    if (!currentUrl.startsWith("chrome-error://") && entry.lastFailedNavigationGeneration !== finishedGen) {
      entry.loadError = null;
      entry.unresponsive = false;
      entry.crashed = null;
    }
  });
  webContents.on("did-navigate", (_event, url) => {
    if (entry.view?.webContents !== webContents) return;
    dismissGuestPermissions(entry);
    // An attachment may start a provisional main-frame navigation itself.
    // Only a committed new document invalidates the previous page's grant.
    clearAgentDownloadGrants(entry);
    entry.navigationVersion++;
    entry.downloadBurst = null;
    if (entry.manualLoopbackOrigin && entry.manualLoopbackOrigin !== normalizeOrigin(url)) {
      entry.manualLoopbackOrigin = "";
      syncNativeBrowserTargets();
    }
    entry.documentGrants.clear();
    entry.loadError = null;
    entry.unresponsive = false;
    entry.crashed = null;
    // W10DW3-08: Clear document-scoped saved comments & overlay sessions on main-frame
    // cross-document navigation so site A annotations can never leak onto site B.
    entry.commentMarkerContext = null;
    commentAdjustments.clear(entry);
    if (entry.commentOverlaySessions instanceof Map) entry.commentOverlaySessions.clear();
    if (entry.savedComments instanceof Map && entry.savedComments.size > 0) {
      entry.savedComments.clear();
      syncGuestCommentMarkers(entry);
    }
    if (entry.designOverlay?.changesets instanceof Map) {
      entry.designOverlay.changesets.clear();
      entry.designOverlay.activeSelector = null;
    }
    const decision = assessNavigationTarget(url, entry.conversationId, entry);
    if (!decision.allowed) {
      try { webContents.stop(); } catch { /* renderer may already be gone */ }
      emit(entry, "error", { error: decision.reason || "已阻止不安全的页面跳转。" });
      return;
    }
    entry.url = url;
    entry.previewUrl = url;
    syncPreviewThrottling(entry);
    entry.lastNavigatedAt = Date.now();
    recordOriginFirstSeen(url, entry.lastNavigatedAt);
    applyAudioPolicy(entry);
    entry.faviconUrl = "";
    if (browserHistory) entry.historyId = browserHistory.recordVisit(url, entry.title || "", entry.visitSource);
    emit(entry, "updated");
  });
  webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (isMainFrame === false || entry.view?.webContents !== webContents) return;
    dismissGuestPermissions(entry);
    if (entry.blobDownload && normalizeOrigin(url) !== entry.blobDownload.origin) entry.blobDownload = null;
    entry.navigationVersion++;
    entry.annotationPicker?.cancel();
    annotationToolbars.dispose(entry);
    commentAdjustments.navigate(entry, url);
    const decision = assessNavigationTarget(url, entry.conversationId, entry);
    if (!decision.allowed) {
      emit(entry, "error", { error: decision.reason || "已阻止不安全的页面跳转。" });
      return;
    }
    entry.url = url;
    entry.lastNavigatedAt = Date.now();
    recordOriginFirstSeen(url, entry.lastNavigatedAt);
    applyAudioPolicy(entry);
    if (browserHistory) entry.historyId = browserHistory.recordVisit(url, entry.title || "", entry.visitSource);
    pageSnapshotStore.persistCurrent(entry);
    emit(entry, "updated");
  });
  webContents.on("did-stop-loading", () => {
    if (entry.view?.webContents === webContents) {
      entry.previewUrl = webContents.getURL() || entry.url;
      syncPreviewThrottling(entry);
    }
    entry.pageLoaded = true;
    pageSnapshotStore.persistCurrent(entry);
    tabBudgetController.enforceDetachedPageBudget(entry.windowInstanceId);
  });
  webContents.on("page-title-updated", (event, title) => {
    event.preventDefault();
    entry.title = title;
    if (browserHistory) browserHistory.updateTitle(entry.historyId, title);
    pageSnapshotStore.persistCurrent(entry);
    emit(entry, "updated");
  });
  webContents.on("page-favicon-updated", (_event, favicons) => {
    entry.faviconUrl = Array.isArray(favicons)
      ? favicons.find((url) => typeof url === "string" && /^https?:\/\//i.test(url)) || ""
      : "";
    emit(entry, "updated");
  });
  webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    const failedGen = entry.navigationGeneration;
    if (entry.loadError && Number(entry.loadError.navigationGeneration) > failedGen) return;
    const loadError = {
      ...classifyLoadError(errorCode, errorDescription, validatedURL),
      navigationGeneration: failedGen,
    };
    entry.lastFailedNavigationGeneration = failedGen;
    entry.loadError = loadError;
    appendDesktopLog(`[desktop] embedded browser failed to load ${validatedURL || "unknown URL"} (${loadError.category}/${loadError.errorCode}): ${errorDescription}`);
    emit(entry, "error", {
      error: errorDescription || loadError.message || "页面加载失败。",
      loadError,
    });
  });
  webContents.on("unresponsive", () => {
    entry.unresponsive = true;
    appendDesktopLog(`[desktop] embedded browser page became unresponsive: ${webContents.getURL() || entry.url || "unknown URL"}`);
    emit(entry, "unresponsive", {
      unresponsive: true,
      navigationGeneration: entry.navigationGeneration,
    });
  });
  webContents.on("responsive", () => {
    if (!entry.unresponsive) return;
    entry.unresponsive = false;
    emit(entry, "responsive", {
      unresponsive: false,
      navigationGeneration: entry.navigationGeneration,
    });
  });
  webContents.on("render-process-gone", (_event, details) => {
    if (entry.view?.webContents !== webContents) return;
    entry.documentGrants.clear();
    dismissGuestPermissions(entry);
    entry.blobDownload = null;
    manualLoopbackHistory.delete(webContents);
    const reason = details?.reason || "unknown";
    appendDesktopLog(`[desktop] embedded browser renderer exited: ${reason}`);
    if (reason === "clean-exit") return;
    const crashGen = entry.navigationGeneration;
    entry.lastFailedNavigationGeneration = crashGen;
    entry.crashed = {
      reason,
      exitCode: Number.isFinite(Number(details?.exitCode)) ? Number(details.exitCode) : null,
      url: webContents.getURL() || entry.url || "",
      navigationGeneration: crashGen,
      timestamp: Date.now(),
    };
    entry.unresponsive = false;
    // W10DW3-04: Emit type="error" (keeping full compatibility with existing
    // BrowserPanel.tsx crash banner) while carrying structured `crashed` +
    // `errorKind: "render-process-gone"` + `navigationGeneration` for Wave 3 UI.
    emit(entry, "error", {
      errorKind: "render-process-gone",
      crashed: entry.crashed,
      navigationGeneration: crashGen,
      error: "页面进程已退出，请刷新后重试。",
    });
  });
  webContents.on("destroyed", () => {
    if (entry.view?.webContents !== webContents) return;
    entry.documentGrants.clear();
    dismissGuestPermissions(entry);
    closeBrowserDebugger(entry);
  });
  webContents.on("console-message", ({ level, message, lineNumber: line, sourceId }) => {
    entry.consoleLogs.push({
      level,
      message: String(message || "").slice(0, CONTROL_DEFAULT_MAX_CHARS),
      line,
      sourceId: String(sourceId || "").slice(0, CONTROL_DEFAULT_MAX_CHARS),
      timestamp: Date.now(),
    });
    if (entry.consoleLogs.length > 200) entry.consoleLogs.splice(0, entry.consoleLogs.length - 200);
  });
}

function createViewEntry({ id, conversationId, windowInstanceId, mainWindow, url }, options = {}) {
  // Chromium's child already owns its navigation, POST body and opener. The
  // createWindow contract requires adopting and returning that exact contents.
  const localPreview = isLocalPreviewUrl(url);
  const viewOptions = {
    webPreferences: { ...options.webPreferences, ...GUEST_WEB_PREFERENCES, ...(localPreview && { backgroundThrottling: false }) },
  };
  if (options.webContents) viewOptions.webContents = options.webContents;
  const view = new WebContentsView(viewOptions);
  const entry = {
    id, key: viewKey(windowInstanceId, id), windowInstanceId, window: mainWindow,
    conversationId, view, url, title: "新标签页", faviconUrl: "", visitSource: "other",
    previewUnthrottled: localPreview, previewUrl: url,
    consoleLogs: [], networkLogs: [], navigationVersion: 0, navigationGeneration: 0, lastFailedNavigationGeneration: -1, documentVersion: 0, documentGrants: new Map(),
    fileChoosers: new Map(), webMcpGeneration: 0, webMcpRegistrations: new Map(), webMcpState: createWebMcpPageState(),
    permissionRequests: new Set(), permissionPrompt: null, agentControls: new Map(), activeBrowserRequests: new Map(), manualNavigation: false, allowedDownload: null,
    blobDownload: null, browserDebugger: null,
    loadError: null, unresponsive: false, crashed: null,
    aiCursor: { visible: false, x: 0, y: 0, moveSequence: 0, animateMovement: true, action: null, label: "" },
    aiViewport: null,
    commentOverlaySessions: new Map(), savedComments: new Map(),
    designOverlay: { enabled: false, activeSelector: null, changesets: new Map() },
    lastUserActivationAt: 0, userActivationRemaining: 0, userActivationSeq: 0, pageLoaded: false,
    downloadBurst: null,
    approvedPrivateOrigins: new Set(),
    layoutBound: false, presented: false, captureWaiters: new Set(), captureInFlight: false, occlusionCapture: null,
    browserStorageId: typeof options.browserStorageId === "string" && options.browserStorageId.trim()
      ? options.browserStorageId.trim()
      : generateBrowserStorageId(),
    mountGeneration: 1,
    sessionState: "live-detached",
    isSuspended: false,
    isRestoring: false,
    isColdRestore: Boolean(options.isColdRestore),
    isTabCaptureActive: false,
    tabAudioMuted: false,
    isAudible: false,
    isCapturingUserMedia: false,
    pendingTeardown: null,
    pendingSuspensionId: null,
    serializedPageState: options.serializedPageState || null,
    lastTabActivitySequence: 0,
    lastTabActivityTime: 0,
  };
  if (initialPersistenceWindowInstanceId === null && windowInstanceId) {
    initialPersistenceWindowInstanceId = windowInstanceId;
  }
  views.set(entry.key, entry);
  entriesByWebContentsId.set(view.webContents.id, entry);
  configureGuestSession(view.webContents.session);
  attachViewEvents(entry);
  mainWindow.contentView.addChildView(view);
  // Attaching initializes native bounds. Keep a layout viewport for an agent
  // or a native child while its panel has not yet provided presented bounds.
  const { width, height } = mainWindow.getContentBounds();
  view.setBounds({ x: 0, y: 0, width, height });
  view.setVisible(false);
  tabBudgetController.updateTabActivity(entry);
  pageSnapshotStore.enablePersistence({ browserStorageId: entry.browserStorageId });
  updateEntrySessionState(entry);
  if (!options.skipBudgetEnforce) {
    tabBudgetController.enforceDetachedPageBudget(windowInstanceId);
  }
  return entry;
}

function normalizeUrlForHandoffMatch(rawUrl) {
  const text = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!text) return "";
  try {
    const parsed = new URL(text);
    const normalizedPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${normalizedPath}${parsed.search}`;
  } catch {
    return text;
  }
}

function clearViewHandoffState(entry) {
  if (!entry) return;
  if (entry.handoffTimer) {
    clearTimeout(entry.handoffTimer);
    entry.handoffTimer = null;
  }
  entry.awaitingHandoff = false;
  entry.handoffTargetWindowInstanceId = null;
  entry.handoffExpectedConversationId = null;
  entry.handoffExpectedUrl = "";
  entry.deepLinkHandoff = null;
}

function getEffectiveViewUrl(entry) {
  if (!entry) return "";
  const liveUrl = typeof entry.view?.webContents?.getURL === "function" ? entry.view.webContents.getURL() : "";
  if (typeof liveUrl === "string" && liveUrl.trim()) return liveUrl.trim();
  if (typeof entry.handoffExpectedUrl === "string" && entry.handoffExpectedUrl.trim()) return entry.handoffExpectedUrl.trim();
  return typeof entry.url === "string" ? entry.url.trim() : "";
}

function isAuthorizedHandoffClaim(entry, { windowInstanceId, conversationId = null, transferToken } = {}) {
  if (!entry || entry.awaitingHandoff !== true) return false;
  if (entry.deepLinkHandoff?.transferToken !== transferToken) return false;
  if (!windowInstanceId || entry.windowInstanceId !== windowInstanceId) return false;
  if (entry.handoffTargetWindowInstanceId && entry.handoffTargetWindowInstanceId !== windowInstanceId) return false;
  const expectedOwner = entry.handoffExpectedConversationId || entry.conversationId || null;
  const normalizedOwner = typeof conversationId === "string" && conversationId.trim()
    ? requireConversationId(conversationId)
    : null;
  if (expectedOwner) {
    return normalizedOwner === expectedOwner;
  }
  return Boolean(normalizedOwner);
}

function claimTransferredView({ id = null, url = "", windowInstanceId, conversationId = null, transferToken } = {}) {
  if (!windowInstanceId) return null;
  const requestedId = typeof id === "string" && id.trim() ? assertViewId(id) : null;
  const normalizedOwner = typeof conversationId === "string" && conversationId.trim()
    ? requireConversationId(conversationId)
    : null;
  // A renderer handoff is single-use. A same-URL navigation, layout event,
  // stale document or an older handoff of this tab must never claim the page.
  if (transferToken !== undefined) {
    if (!requestedId || !transferToken) return null;
    const entry = views.get(viewKey(windowInstanceId, requestedId));
    if (!isAuthorizedHandoffClaim(entry, { windowInstanceId, conversationId: normalizedOwner, transferToken })) return null;
    const handoff = entry.deepLinkHandoff;
    const guest = entry.view?.webContents;
    if (!handoff || !guest || guest.isDestroyed() || handoff.guest !== guest
      || entry.pendingTeardown || entry.mountGeneration !== handoff.mountGeneration
      || entry.navigationVersion !== handoff.navigationVersion || entry.window !== getWindowByInstanceId(windowInstanceId)
      || entry.handoffExpectedUrl !== url || getEffectiveViewUrl(entry) !== url) return null;
    clearViewHandoffState(entry);
    activeViewIds.set(windowInstanceId, entry.id);
    syncNativeBrowserTargets();
    return entry;
  }
  const targetUrlNorm = normalizeUrlForHandoffMatch(url);
  const candidates = Array.from(views.values()).filter(
    (entry) => isAuthorizedHandoffClaim(entry, { windowInstanceId, conversationId: normalizedOwner })
      && !entry.view?.webContents?.isDestroyed?.(),
  );
  if (candidates.length === 0) return null;

  let matched = null;
  let idMatchRejectedByUrl = false;
  if (requestedId) {
    const byId = candidates.find((entry) => entry.id === requestedId || entry.originalViewId === requestedId) || null;
    if (byId) {
      if (targetUrlNorm) {
        const effectiveNorm = normalizeUrlForHandoffMatch(getEffectiveViewUrl(byId));
        if (effectiveNorm === targetUrlNorm) {
          matched = byId;
        } else {
          // URL differs from live transferred view: do NOT bypass confirmNavigationUrl/loadURL.
          idMatchRejectedByUrl = true;
        }
      } else {
        matched = byId;
      }
    }
  }
  if (!matched && !idMatchRejectedByUrl && targetUrlNorm) {
    matched = candidates.find((entry) => normalizeUrlForHandoffMatch(getEffectiveViewUrl(entry)) === targetUrlNorm) || null;
  }
  if (!matched) return null;

  if (requestedId && matched.id !== requestedId) {
    const nextKey = viewKey(windowInstanceId, requestedId);
    const conflicting = views.get(nextKey);
    if (conflicting && conflicting !== matched) {
      if (conflicting.conversationId && conflicting.conversationId !== normalizedOwner) {
        throw new Error("Embedded browser tab id belongs to another conversation.");
      }
      // Never silently close an existing tab to rename a URL-matched transferred view.
      return null;
    }
    const conflictingPending = pendingNavigations.get(nextKey);
    if (conflictingPending && conflictingPending.conversationId !== normalizedOwner) {
      throw new Error("Embedded browser tab id belongs to another conversation.");
    }
    clearViewHandoffState(matched);
    const prevKey = matched.key;
    const prevId = matched.id;
    views.delete(prevKey);
    const pending = pendingNavigations.get(prevKey);
    if (pending) {
      pendingNavigations.delete(prevKey);
      pendingNavigations.set(nextKey, pending);
    }
    matched.id = requestedId;
    matched.key = nextKey;
    views.set(nextKey, matched);
    if (activeViewIds.get(windowInstanceId) === prevId) {
      activeViewIds.set(windowInstanceId, requestedId);
    }
  } else {
    clearViewHandoffState(matched);
  }
  if (normalizedOwner && !matched.conversationId) {
    matched.conversationId = normalizedOwner;
  }
  activeViewIds.set(windowInstanceId, matched.id);
  syncNativeBrowserTargets();
  return matched;
}

function findTransferableViewForUrl({ windowInstanceId, url, conversationId = null } = {}) {
  if (!windowInstanceId || !url) return null;
  const normalized = normalizeUrlForHandoffMatch(url);
  if (!normalized) return null;
  const normalizedOwner = typeof conversationId === "string" && conversationId.trim()
    ? requireConversationId(conversationId)
    : null;
  const activeId = activeViewIds.get(windowInstanceId);
  const matching = Array.from(views.values()).filter((entry) => {
    if (entry.windowInstanceId !== windowInstanceId) return false;
    if (entry.view?.webContents?.isDestroyed?.()) return false;
    if (normalizedOwner && entry.conversationId !== normalizedOwner) return false;
    const effectiveUrl = getEffectiveViewUrl(entry);
    return normalizeUrlForHandoffMatch(effectiveUrl) === normalized;
  });
  if (matching.length === 0) return null;
  const activeMatch = matching.find((entry) => entry.id === activeId);
  return activeMatch || (matching.length === 1 ? matching[0] : null);
}

function getTransferableViewInfo({ id, windowInstanceId, conversationId = null } = {}) {
  if (!windowInstanceId || typeof id !== "string" || !id.trim()) return null;
  const requestedId = assertViewId(id);
  const entry = views.get(viewKey(windowInstanceId, requestedId));
  if (!entry?.view || entry.isSuspended || entry.pendingTeardown || entry.view.webContents.isDestroyed()) return null;
  const normalizedOwner = typeof conversationId === "string" && conversationId.trim()
    ? requireConversationId(conversationId)
    : null;
  if (normalizedOwner && entry.conversationId && entry.conversationId !== normalizedOwner) {
    throw new Error("Embedded browser tab belongs to another conversation.");
  }
  const liveUrl = getEffectiveViewUrl(entry);
  return {
    id: entry.id,
    conversationId: entry.conversationId || null,
    url: entry.url || "",
    liveUrl,
    awaitingHandoff: Boolean(entry.awaitingHandoff),
  };
}

async function create(payload = {}, control = {}) {
  control.signal?.throwIfAborted();
  control.assertOriginalDocument?.();
  const { id, url } = payload;
  const conversationId = conversationIdFrom(payload);
  const windowInstanceId = payload.window_instance_id;
  const mainWindow = requireWindow(windowInstanceId);
  const requestedId = assertViewId(id);
  const key = viewKey(windowInstanceId, requestedId);
  // W10DW7-01: Enforce cross-conversation ownership BEFORE attempting any transferred-view handoff claim.
  let entry = views.get(key);
  const claimedOwner = entry?.conversationId || pendingNavigations.get(key)?.conversationId;
  if (claimedOwner && claimedOwner !== conversationId) {
    throw new Error("Embedded browser tab id belongs to another conversation.");
  }
  if (control.automaticRestore === true) {
    // Hydration may have raced an explicit open. Never replay a saved URL
    // with a live page's manual grants, supersede it, or claim a handoff.
    if (pendingNavigations.has(key) || payload.transferToken !== undefined || entry?.awaitingHandoff
      || entry?.deepLinkHandoff || entry?.pendingTeardown || entry?.isSuspended || entry?.isRestoring) {
      throw new Error("Browser navigation was cancelled.");
    }
    if (entry) return navigationState(entry, "updated");
    control = { ...control, manualNavigation: false };
  }
  // DESKTOP-03 / W9FDR-05: Losslessly claim a transferred WebContentsView awaiting handoff
  // on this window (matching conversation ownership + live URL) without reloading.
  const claimedTransferred = claimTransferredView({
    id: requestedId,
    url,
    windowInstanceId,
    conversationId,
    transferToken: payload.transferToken,
  });
  if (!claimedTransferred && (entry?.deepLinkHandoff || payload.transferToken !== undefined)) {
    throw new Error("Embedded browser transfer is no longer available.");
  }
  if (claimedTransferred) {
    if (control.manualNavigation === true) claimedTransferred.manualNavigation = true;
    claimAgentControl(claimedTransferred, control);
    return {
      ...navigationState(claimedTransferred, "updated"),
      reusedTransferredView: true,
      ...(claimedTransferred.originalViewId ? { originalViewId: claimedTransferred.originalViewId } : {}),
    };
  }
  control = { ...control, window: mainWindow };
  const request = { conversationId, windowInstanceId, control };
  pendingNavigations.set(key, request);
  const assertCurrent = () => {
    if (pendingNavigations.get(key) !== request || mainWindow.isDestroyed()) throw new Error("Browser navigation was cancelled.");
  };
  try {
    const navigation = await confirmNavigationUrl(url, conversationId, entry, control);
    control.signal?.throwIfAborted();
    assertCurrent();
    control.assertOriginalDocument?.();
    const requestedUrl = navigation.url;
    // Approval/DNS can yield; only this still-owned request may publish a view.
    entry = views.get(key);
    if (control.automaticRestore === true && entry) throw new Error("Browser navigation was cancelled.");
    if (!entry) {
      entry = createViewEntry({
        id: requestedId,
        conversationId: request.conversationId,
        windowInstanceId,
        mainWindow,
        url: requestedUrl,
      }, {
        browserStorageId: payload.browserStorageId,
      });
      control.onTargetCreated?.(entry);
    } else if (entry.isSuspended || !entry.view) {
      await restoreSuspendedEntry(entry);
      assertCurrent();
    } else if (entry.deepLinkHandoff) {
      throw new Error("Embedded browser tab is awaiting transfer.");
    } else if (entry.awaitingHandoff) {
      clearViewHandoffState(entry);
    }
    if (navigation.privateNetworkApproved) {
      entry.approvedPrivateOrigins.add(normalizeOrigin(requestedUrl));
    }
    if (control.manualNavigation === true && !control.agentControl && !entry.agentControls.size) {
      request.manualLoopbackOrigin = loopbackOrigin(requestedUrl);
    }
    const targetsSyncPromise = syncNativeBrowserTargets();
    await awaitNativeBrowserProxyReady(entry.view.webContents.session, targetsSyncPromise);
    assertCurrent();
    if (control.manualNavigation === true) entry.manualNavigation = true;
    claimAgentControl(entry, control);
    control.signal?.throwIfAborted();
    control.onSubmitted?.();
    entry.visitSource = control.onSubmitted && !control.clonedNavigation ? "agent" : "other";
    request.submitted = true;
    try {
      if (control.clonedNavigation) {
        // Only cloneTab supplies this main-process snapshot. The renderer
        // cannot provide Chromium page state or select an arbitrary index.
        const restored = await restoreEntryHistory(entry, { navigation: control.clonedNavigation });
        if (!restored.restored) throw restored.error ?? new Error("Browser history restoration was cancelled.");
      } else {
        await entry.view.webContents.loadURL(requestedUrl);
      }
    } catch (error) {
      // Preserve the original operation's cancellation reason when Chromium
      // reports the resulting navigation abort at the same time. Otherwise,
      // an ERR_ABORTED from the still-current navigation remains a failure.
      if (isNavigationAbortedError(error)) {
        control.signal?.throwIfAborted();
        // A later request for this target replaces the pending owner before
        // Chromium rejects the earlier loadURL promise with ERR_ABORTED.
        assertCurrent();
      }
      throw error;
    }
    assertCurrent();
    entry.manualLoopbackOrigin = request.manualLoopbackOrigin && isManualNavigation(entry)
      && normalizeOrigin(entry.view.webContents.getURL()) === request.manualLoopbackOrigin ? request.manualLoopbackOrigin : "";
    rememberManualLoopback(entry);
    return navigationState(entry, "updated");
  } finally {
    if (pendingNavigations.get(key) === request) {
      pendingNavigations.delete(key);
      if (request.manualLoopbackOrigin || entry?.manualLoopbackOrigin) syncNativeBrowserTargets();
    }
  }
}

function validateViewportPayload(payload) {
  if (!("viewport" in payload) || payload.viewport === null) return;
  const viewport = payload.viewport;
  if (!Number.isInteger(viewport?.width) || !Number.isInteger(viewport?.height)
    || viewport.width < 240 || viewport.width > 4096 || viewport.height < 160 || viewport.height > 4096) {
    throw new Error("预览视口宽度必须在 240–4096 px、高度在 160–4096 px 之间。");
  }
  if (viewport.scale !== undefined && (!Number.isFinite(viewport.scale) || viewport.scale < 0 || viewport.scale > 1)) {
    throw new Error("设备视口显示比例必须在 0–1 之间。");
  }
}

function applyBoundsAndViewport(entry, payload, bounds, zoomFactor) {
  entry.lastRequestedBounds = { payload, bounds, zoomFactor };
  const promptId = payload.permissionPromptId;
  entry.permissionOcclusionId = bounds.width === 0 && bounds.height === 0 && promptId
    && promptId === entry.permissionPrompt?.promptId && pendingGuestPermissionPrompts.get(promptId)?.entry === entry
    ? promptId : null;
  if (entry.aiViewport?.locked) {
    const hiding = bounds.width <= 0 || bounds.height <= 0;
    if (hiding) {
      entry.view.setBounds(bounds);
      entry.layoutBound = false;
    } else if (typeof entry.view.webContents.enableDeviceEmulation === "function") {
      entry.view.setBounds(bounds);
      entry.layoutBound = true;
      applyBrowserUseViewportToPage(entry, bounds);
    } else {
      entry.view.setBounds({ x: bounds.x, y: bounds.y, width: entry.aiViewport.width, height: entry.aiViewport.height });
      entry.layoutBound = true;
    }
    syncViewPresentation(entry);
    return;
  }
  entry.view.setBounds(bounds);
  entry.layoutBound = bounds.width > 0 && bounds.height > 0;
  if ("viewport" in payload) {
    const viewport = payload.viewport;
    if (viewport === null) {
      if (entry.deviceViewport) entry.view.webContents.disableDeviceEmulation();
      entry.deviceViewport = null;
    } else {
      // The renderer supplies the centred visual frame, not the whole stage.
      // Host zoom scales that frame in DIP; it must scale emulation as well.
      // Keep the logical viewport current while its pixels yield to an HTML
      // menu/resize capture. A collapsed stage has no scale to present yet.
      const scale = viewport.scale === undefined
        ? Math.min(bounds.width / viewport.width, bounds.height / viewport.height)
        : viewport.scale * zoomFactor;
      const key = JSON.stringify([viewport.width, viewport.height, viewport.mobile, scale]);
      if (scale > 0 && entry.deviceViewport !== key) {
        entry.view.webContents.enableDeviceEmulation({
          screenPosition: viewport.mobile ? "mobile" : "desktop",
          screenSize: { width: viewport.width, height: viewport.height },
          viewPosition: { x: 0, y: 0 }, viewSize: { width: viewport.width, height: viewport.height },
          deviceScaleFactor: 1, scale,
        });
        entry.deviceViewport = key;
      }
    }
  }
  syncViewPresentation(entry);
}

function setBounds(payload = {}) {
  const { id, x, y, width, height } = payload;
  const owner = conversationIdFrom(payload);
  requireWindow(payload.window_instance_id);
  const requestedId = assertViewId(id);
  const existing = views.get(viewKey(payload.window_instance_id, requestedId));
  // Layout messages can already be queued when the native Close command retires a page.
  if (!existing) return false;
  if (existing.awaitingHandoff && isAuthorizedHandoffClaim(existing, { windowInstanceId: payload.window_instance_id, conversationId: owner })) {
    clearViewHandoffState(existing);
  }
  const entry = selectEntry(id, owner, payload.window_instance_id, { allowSuspended: true });
  const mainWindow = entry.window;
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  validateViewportPayload(payload);
  const content = mainWindow.getContentBounds();
  // getBoundingClientRect() is expressed in renderer CSS pixels. Electron View
  // bounds use unzoomed content coordinates, so compensate for Ctrl +/- zoom
  // or the guest view drifts left and overlaps the chat/composer.
  const zoomFactor = Number(mainWindow.webContents.getZoomFactor?.()) || 1;
  const bounds = normalizeViewBounds({ x, y, width, height }, content, zoomFactor);
  const hiding = bounds.width <= 0 || bounds.height <= 0;
  if (entry.isSuspended || !entry.view) {
    entry.lastRequestedBounds = { payload, bounds, zoomFactor };
    entry.layoutBound = !hiding;
    if (!hiding && activeViewIds.get(entry.windowInstanceId) === entry.id) {
      void restoreSuspendedEntry(entry).catch((error) => {
        appendDesktopLog(`[desktop] failed to restore suspended tab on setBounds: ${error?.message || error}`);
      });
    }
    return true;
  }
  const pendingOcclusion = entry.occlusionCapture;
  if (pendingOcclusion && !pendingOcclusion.settled) {
    if (hiding) {
      if (!pendingOcclusion.hideReleased) pendingOcclusion.deferredHide = { payload, bounds, zoomFactor };
      return true;
    }
    pendingOcclusion.deferredHide = null;
    settleOcclusionCapture(entry, pendingOcclusion, null, supersededOcclusionError(), { flushDeferredHide: false });
  }
  applyBoundsAndViewport(entry, payload, bounds, zoomFactor);
  return true;
}

const navigate = create;

async function clearSiteData(payload = {}) {
  const entry = selectEntry(payload.id, conversationIdFrom(payload), payload.window_instance_id);
  const origin = normalizeOrigin(entry.view.webContents.getURL() || entry.url);
  if (!origin) return false;
  await entry.view.webContents.session.clearStorageData({
    origin,
    storages: ["cookies", "filesystem", "indexdb", "localstorage", "serviceworkers", "cachestorage"],
  });
  removeSitePermissions({ origin });
  if (entry.approvedPrivateOrigins instanceof Set) {
    entry.approvedPrivateOrigins.delete(origin);
    if (entry.manualLoopbackOrigin === origin) entry.manualLoopbackOrigin = "";
    const visited = manualLoopbackHistory.get(entry.view?.webContents);
    for (const [index, url] of visited ?? []) if (loopbackOrigin(url) === origin) visited.delete(index);
    syncNativeBrowserTargets();
  }
  return true;
}

const BROWSING_DATA_TIME_RANGES = {
  lastHour: 3_600_000,
  lastDay: 86_400_000,
  lastWeek: 604_800_000,
  lastMonth: 2_419_200_000,
  allTime: 0,
};
const ALL_BROWSER_DATA_TYPES = ["history", "cookies", "siteData", "cache", "downloads", "formData", "siteSettings"];

function browsingDataCutoff(timeRange = "allTime", now = Date.now()) {
  if (!(timeRange in BROWSING_DATA_TIME_RANGES)) throw new Error("Unsupported browser data time range.");
  const windowMs = BROWSING_DATA_TIME_RANGES[timeRange];
  return windowMs > 0 ? Math.max(0, now - windowMs) : 0;
}

async function getBrowsingDataSummary(timeRange = "lastHour") {
  const cutoff = browsingDataCutoff(timeRange);
  let historyVisits = [];
  if (browserHistory?.search) {
    try { historyVisits = browserHistory.search({ text: "", source: "all" }) || []; } catch { historyVisits = []; }
  }
  const historySites = new Set();
  let firstSite = null;
  for (const visit of historyVisits) {
    if (cutoff > 0 && Number(visit?.visitTime || 0) < cutoff) continue;
    let host = "";
    try { host = new URL(visit.url).hostname || visit.url; } catch { host = String(visit?.url || ""); }
    if (!host) continue;
    if (firstSite === null) firstSite = host;
    historySites.add(host);
  }
  const browserSession = session.fromPartition(DEFAULT_PARTITION);
  attachCookieChangeTracker(browserSession);
  let siteData = null;
  if (browserSession?.cookies?.get) {
    try {
      const cookies = await browserSession.cookies.get({});
      const domains = new Set();
      for (const cookie of cookies || []) {
        const domain = typeof cookie?.domain === "string" ? cookie.domain.replace(/^\./, "") : "";
        if (domain) domains.add(domain);
      }
      siteData = { siteCount: domains.size };
    } catch { siteData = null; }
  }
  let cache = null;
  if (browserSession?.getCacheSize) {
    try {
      const sizeBytes = await browserSession.getCacheSize();
      if (Number.isFinite(sizeBytes)) cache = { sizeBytes };
    } catch { cache = null; }
  }
  const downloadsCount = listDownloads().filter(record =>
    ["completed", "cancelled", "interrupted"].includes(record.state)
    && !downloadItems.has(record.id)
    && (cutoff <= 0 || Number(record.startedAt || 0) >= cutoff)
  ).length;
  return {
    history: { firstSite, siteCount: historySites.size },
    siteData,
    cache,
    downloads: { count: downloadsCount },
    capabilities: {
      history: Boolean(browserHistory),
      siteData: true,
      cache: true,
      downloads: true,
      // Codex 49173 webview 560234, clearBrowsingData.x.y: the form-data
      // option does not depend on the number of saved records.
      formData: Boolean(browserPersonalData?.canClearContacts?.()),
      siteSettings: true,
    },
    boundedStoragePreservesOlderSites: cutoff > 0 && browserSession?.supportsTimeRangeClearData !== true,
  };
}

/**
 * Return ONLY origins provably first created within `[cutoff, now]` (zero prior
 * visits, downloads, policies, cookies, or pre-tracking partition history).
 *
 * Stock Electron's `session.clearData({ origins })` and `session.clearStorageData({ origin })`
 * have no native `timeRange` filter and wipe ALL non-cookie storage/cache for each listed
 * origin. Passing a recently visited pre-existing origin would destroy older localStorage,
 * IndexedDB, CacheStorage, and HTTP cache from before `cutoff` (DESK-017).
 */
function collectExclusivelyRecentStorageOrigins(cutoff, allCookies = null) {
  if (cutoff <= 0) return [];
  const meta = effectiveSitePolicyMeta();
  if (!meta.storageTrackingSince || meta.storageTrackingSince > cutoff) {
    return [];
  }
  const candidates = new Set();
  const excluded = new Set();
  for (const [origin, firstSeen] of Object.entries(meta.originFirstSeenAt || {})) {
    const normalized = normalizeOrigin(origin);
    if (!normalized) continue;
    const ts = Number(firstSeen || 0);
    if (ts >= cutoff) candidates.add(normalized);
    else if (ts > 0) excluded.add(normalized);
  }
  if (candidates.size === 0) return [];

  if (browserHistory?.search) {
    try {
      const visits = browserHistory.search({ text: "", source: "all" }) || [];
      for (const visit of visits) {
        const origin = normalizeOrigin(visit?.url);
        if (!origin) continue;
        if (Number(visit?.visitTime || 0) < cutoff) excluded.add(origin);
      }
    } catch {}
  }
  try {
    for (const record of listDownloads()) {
      const origin = normalizeOrigin(record?.url);
      if (!origin) continue;
      if (Number(record?.startedAt || 0) < cutoff) excluded.add(origin);
    }
  } catch {}
  for (const [origin, ts] of Object.entries(meta.originUpdatedAt || {})) {
    if (Number(ts || 0) < cutoff) excluded.add(origin);
  }
  for (const [origin, dates] of Object.entries(meta.permissionUpdatedAt)) {
    if (Object.values(dates).some(timestamp => timestamp < cutoff)) excluded.add(origin);
  }
  if (Array.isArray(allCookies)) {
    for (const origin of candidates) {
      let host = "";
      try { host = new URL(origin).hostname.toLowerCase(); } catch { host = ""; }
      if (!host) {
        excluded.add(origin);
        continue;
      }
      const hostSet = new Set([host]);
      for (const cookie of allCookies) {
        if (!cookieMatchesHostnames(cookie, hostSet)) continue;
        const key = cookieMetaKey(cookie);
        const trackedTs = key ? Number(meta.cookieUpdatedAt[key] || 0) : 0;
        if (trackedTs > 0 ? trackedTs < cutoff : cookie?.session !== true) {
          excluded.add(origin);
          break;
        }
      }
    }
  }
  return Array.from(candidates).filter(origin => !excluded.has(origin));
}

function collectRecentBrowsingOrigins(cutoff) {
  const origins = new Set();
  if (browserHistory?.search) {
    try {
      const visits = browserHistory.search({ text: "", source: "all" }) || [];
      for (const visit of visits) {
        if (cutoff > 0 && Number(visit?.visitTime || 0) < cutoff) continue;
        const origin = normalizeOrigin(visit?.url);
        if (origin) origins.add(origin);
      }
    } catch {}
  }
  try {
    for (const record of listDownloads()) {
      if (cutoff > 0 && Number(record?.startedAt || 0) < cutoff) continue;
      const origin = normalizeOrigin(record?.url);
      if (origin) origins.add(origin);
    }
  } catch {}
  for (const entry of views.values()) {
    const navAt = Number(entry?.lastNavigatedAt || entry?.lastUserActivationAt || 0);
    if (cutoff > 0 && navAt > 0 && navAt < cutoff) continue;
    if (cutoff > 0 && navAt === 0) continue;
    const origin = normalizeOrigin(entry?.url || entry?.view?.webContents?.getURL?.());
    if (origin) origins.add(origin);
  }
  try {
    const meta = effectiveSitePolicyMeta();
    for (const [origin, ts] of Object.entries(meta.originUpdatedAt || {})) {
      if (cutoff <= 0 || Number(ts || 0) >= cutoff) origins.add(origin);
    }
  } catch {}
  return Array.from(origins);
}

function cookieMatchesHostnames(cookie, hostnames) {
  const rawDomain = typeof cookie?.domain === "string" ? cookie.domain.trim().replace(/^\./, "").toLowerCase() : "";
  if (!rawDomain || !hostnames.size) return false;
  for (const host of hostnames) {
    if (host === rawDomain || host.endsWith(`.${rawDomain}`)) return true;
  }
  return false;
}

function cookieRemovalUrl(cookie) {
  const domain = typeof cookie?.domain === "string" ? cookie.domain.trim().replace(/^\./, "") : "";
  if (!domain) return null;
  const scheme = cookie?.secure ? "https" : "http";
  const cookiePath = typeof cookie?.path === "string" && cookie.path.startsWith("/") ? cookie.path : "/";
  return `${scheme}://${domain}${cookiePath}`;
}

async function clearBrowsingData(request = ["cookies", "siteData", "cache", "downloads", "history"]) {
  const normalized = Array.isArray(request)
    ? { dataTypes: request, timeRange: "allTime" }
    : request && typeof request === "object"
      ? { dataTypes: request.dataTypes, timeRange: request.timeRange ?? "allTime" }
      : null;
  if (!normalized || !Array.isArray(normalized.dataTypes) || normalized.dataTypes.length === 0
    || normalized.dataTypes.some(type => !ALL_BROWSER_DATA_TYPES.includes(type))) {
    throw new Error("Unsupported browser data type.");
  }
  const cutoff = browsingDataCutoff(normalized.timeRange);
  const types = Array.from(new Set(normalized.dataTypes));
  const recentOrigins = cutoff > 0 ? collectRecentBrowsingOrigins(cutoff) : [];
  const recentOriginSet = new Set(recentOrigins);
  const recentHostnames = new Set(recentOrigins.map(origin => {
    try { return new URL(origin).hostname.toLowerCase(); } catch { return ""; }
  }).filter(Boolean));

  const wantsCookies = types.includes("cookies");
  const wantsSiteData = types.includes("siteData");
  const wantsCache = types.includes("cache");
  if (wantsCookies || wantsSiteData || wantsCache) {
    const browserSession = session.fromPartition(DEFAULT_PARTITION);
    attachCookieChangeTracker(browserSession);
    const hasNativeClearData = typeof browserSession?.clearData === "function";
    const supportsNativeTimeRange = hasNativeClearData && browserSession?.supportsTimeRangeClearData === true;
    if (cutoff === 0) {
      if (hasNativeClearData) {
        const clearDataTypes = [];
        if (wantsCookies) clearDataTypes.push("cookies");
        if (wantsSiteData) clearDataTypes.push("fileSystems", "indexedDB", "localStorage", "webSQL", "serviceWorkers");
        if (wantsCache) clearDataTypes.push("cache");
        if (clearDataTypes.length) {
          await browserSession.clearData({ dataTypes: clearDataTypes });
        }
        if (wantsSiteData && typeof browserSession.clearStorageData === "function") {
          await browserSession.clearStorageData({ storages: ["cachestorage"] });
        }
      } else {
        const storages = [];
        if (wantsCookies) storages.push("cookies");
        if (wantsSiteData) storages.push("filesystem", "indexdb", "localstorage", "serviceworkers", "cachestorage");
        if (storages.length) await browserSession.clearStorageData({ storages });
        if (wantsCache) await browserSession.clearCache();
      }
      const meta = effectiveSitePolicyMeta();
      let metaChanged = false;
      if (wantsCookies && Object.keys(meta.cookieUpdatedAt).length > 0) {
        meta.cookieUpdatedAt = {};
        metaChanged = true;
      }
      if (wantsSiteData && wantsCache) {
        meta.originFirstSeenAt = {};
        meta.storageTrackingSince = Date.now();
        metaChanged = true;
      }
      if (metaChanged) saveSitePolicyMeta(meta);
    } else if (supportsNativeTimeRange) {
      // Custom Electron builds with native Chromium BrowsingDataRemover timeRange support
      // (1:1 with Codex `lD`): pass `siteData` directly with `timeRange`.
      const nativeTypes = [];
      if (wantsCookies) nativeTypes.push("cookies");
      if (wantsSiteData) nativeTypes.push("siteData");
      if (wantsCache) nativeTypes.push("cache");
      if (nativeTypes.length > 0) {
        await browserSession.clearData({ dataTypes: nativeTypes, timeRange: normalized.timeRange });
      }
    } else {
      // Strictly honor bounded timeRange on standard Electron without destroying
      // pre-cutoff non-cookie storage or HTTP cache on recently visited origins (DESK-017):
      // 1) Never pass an unsupported `timeRange` property to session.clearData().
      // 2) Remove cookies individually using real sidecar write timestamps captured via
      //    session.cookies.on("changed"), preserving all older persistent cookies.
      // 3) For non-cookie siteData and cache, NEVER wipe pre-existing origins just because
      //    they were recently visited; only clear origins provably first created >= cutoff.
      let allCookies = null;
      if (browserSession?.cookies?.get) {
        try {
          allCookies = await browserSession.cookies.get({});
        } catch {
          allCookies = null;
        }
      }
      const safeBoundedStorageOrigins = (wantsSiteData || wantsCache)
        ? collectExclusivelyRecentStorageOrigins(cutoff, allCookies)
        : [];
      if (wantsCookies && Array.isArray(allCookies) && browserSession?.cookies?.remove) {
        const meta = effectiveSitePolicyMeta();
        let removedAny = false;
        let metaChanged = false;
        for (const cookie of allCookies) {
          const key = cookieMetaKey(cookie);
          const trackedTs = key ? Number(meta.cookieUpdatedAt[key] || 0) : 0;
          const inRange = trackedTs > 0
            ? trackedTs >= cutoff
            : Boolean(cookie?.session === true && cookieMatchesHostnames(cookie, recentHostnames));
          if (!inRange) continue;
          const url = cookieRemovalUrl(cookie);
          if (url && cookie.name) {
            await browserSession.cookies.remove(url, cookie.name);
            removedAny = true;
            if (key && key in meta.cookieUpdatedAt) {
              delete meta.cookieUpdatedAt[key];
              metaChanged = true;
            }
          }
        }
        if (removedAny) await browserSession.cookies.flushStore?.();
        if (metaChanged) saveSitePolicyMeta(meta);
      }

      if (safeBoundedStorageOrigins.length > 0) {
        if (hasNativeClearData) {
          const siteAndCacheTypes = [];
          if (wantsSiteData) siteAndCacheTypes.push("fileSystems", "indexedDB", "localStorage", "webSQL", "serviceWorkers");
          if (wantsCache) siteAndCacheTypes.push("cache");
          if (siteAndCacheTypes.length > 0) {
            await browserSession.clearData({
              dataTypes: siteAndCacheTypes,
              origins: safeBoundedStorageOrigins,
            });
          }
          if (wantsSiteData && typeof browserSession.clearStorageData === "function") {
            for (const origin of safeBoundedStorageOrigins) {
              await browserSession.clearStorageData({ origin, storages: ["cachestorage"] });
            }
          }
        } else if (wantsSiteData && typeof browserSession?.clearStorageData === "function") {
          for (const origin of safeBoundedStorageOrigins) {
            await browserSession.clearStorageData({
              origin,
              storages: ["filesystem", "indexdb", "localstorage", "serviceworkers", "cachestorage"],
            });
          }
        }
        if (wantsSiteData && wantsCache) {
          const meta = effectiveSitePolicyMeta();
          let pruned = false;
          for (const origin of safeBoundedStorageOrigins) {
            if (origin in meta.originFirstSeenAt) {
              delete meta.originFirstSeenAt[origin];
              pruned = true;
            }
          }
          if (pruned) saveSitePolicyMeta(meta);
        }
      }
    }
  }
  if (types.includes("history") && browserHistory) {
    const clearOpts = cutoff > 0 ? { since: cutoff } : undefined;
    if (typeof browserHistory.clearAsync === "function") {
      await browserHistory.clearAsync(clearOpts);
    } else {
      await browserHistory.clear(clearOpts);
    }
  }
  if (types.includes("downloads")) {
    listDownloads();
    const nextRecords = downloadRecords.filter(record =>
      downloadItems.has(record.id) || (cutoff > 0 && Number(record.startedAt || 0) < cutoff)
    );
    saveDownloads(nextRecords);
    downloadRecords = nextRecords;
    publishDownloads();
  }
  if (types.includes("formData")) {
    if (!browserPersonalData || typeof browserPersonalData.clearContacts !== "function") {
      throw new Error("Autofill form data storage is unavailable.");
    }
    browserPersonalData.clearContacts(cutoff > 0 ? { since: cutoff } : undefined);
  }
  if (types.includes("siteSettings")) {
    cancelUsbChoices();
    loadBrowserSettings();
    if (cutoff === 0) {
      const next = {
        ...browserSettings,
        sitePermissions: {},
        alwaysOpenPdfExternally: false,
        sitePolicy: {
          defaults: Object.fromEntries(SITE_CATEGORIES.map(category => [category.id, category.defaultSetting])),
          origins: {},
          devices: [],
        },
      };
      saveBrowserSettings(next);
      saveSitePolicyMeta({ originUpdatedAt: {}, defaultsUpdatedAt: {}, deviceGrantedAt: {} });
      sessionDeviceGrants.clear();
      for (const entry of views.values()) {
        entry.documentGrants.clear();
        applyAudioPolicy(entry);
        void presentGuestPermission(entry);
      }
    } else {
      const policy = readSitePolicy();
      const meta = effectiveSitePolicyMeta();
      const nextDefaults = { ...policy.defaults };
      const nextDefaultsUpdatedAt = { ...meta.defaultsUpdatedAt };
      for (const category of SITE_CATEGORIES) {
        if (Number(nextDefaultsUpdatedAt[category.id] || 0) >= cutoff) {
          nextDefaults[category.id] = category.defaultSetting;
          delete nextDefaultsUpdatedAt[category.id];
        }
      }
      const nextOrigins = { ...policy.origins };
      const nextSitePermissions = { ...browserSettings.sitePermissions };
      for (const [origin, settings] of Object.entries(nextOrigins)) {
        let removed = false;
        for (const category of Object.keys(settings)) {
          const updatedAt = meta.permissionUpdatedAt[origin]?.[category] ?? meta.originUpdatedAt[origin];
          if (updatedAt == null ? recentOriginSet.has(origin) : updatedAt >= cutoff) {
            delete settings[category];
            removed = true;
          }
        }
        if (!removed) continue;
        // readSitePolicy already projected any legacy media permission to
        // explicit categories. Do not reimport its removed half next launch.
        delete nextSitePermissions[origin];
        if (!Object.keys(settings).length) delete nextOrigins[origin];
        recordSiteDecisionTimes(meta, origin, settings);
      }
      const nextDeviceGrantedAt = { ...meta.deviceGrantedAt };
      const nextDevices = policy.devices.filter(device => {
        const grantedAt = Number(nextDeviceGrantedAt[device.id] ?? device?.grantedAt ?? 0);
        const keep = grantedAt > 0 ? grantedAt < cutoff : !recentOriginSet.has(device.origin);
        if (!keep) delete nextDeviceGrantedAt[device.id];
        return keep;
      });
      for (const [id, grant] of sessionDeviceGrants) {
        const grantedAt = Number(grant?.grantedAt || 0);
        if ((grantedAt > 0 && grantedAt >= cutoff) || (grantedAt === 0 && recentOriginSet.has(grant.origin))) {
          sessionDeviceGrants.delete(id);
        }
      }
      saveBrowserSettings({
        ...browserSettings,
        sitePermissions: nextSitePermissions,
        alwaysOpenPdfExternally: nextDefaults.pdfDocuments === "download",
        sitePolicy: {
          defaults: nextDefaults,
          origins: nextOrigins,
          devices: nextDevices,
        },
      });
      saveSitePolicyMeta({
        originUpdatedAt: meta.originUpdatedAt,
        permissionUpdatedAt: meta.permissionUpdatedAt,
        defaultsUpdatedAt: nextDefaultsUpdatedAt,
        deviceGrantedAt: nextDeviceGrantedAt,
      });
      for (const entry of views.values()) {
        for (const [origin, granted] of entry.documentGrants) {
          for (const [category, timestamp] of granted) if (timestamp >= cutoff) granted.delete(category);
          if (!granted.size) entry.documentGrants.delete(origin);
        }
        applyAudioPolicy(entry);
        void presentGuestPermission(entry);
      }
    }
  }
  return true;
}

async function capture(payload) {
  const entry = selectEntry(payload.id, conversationIdFrom(payload), payload.window_instance_id);
  const contents = entry.view.webContents;
  const isOcclusion = payload.purpose === "occlusion";
  // Navigation invalidates the overlay request just like closing its menu.
  // The IPC bridge discards only superseded occlusions, never genuine failures.
  const pageChangedError = () => isOcclusion
    ? navigationOcclusionError()
    : new Error("浏览器页面已经变化，请重新选择批注位置。");
  if (contents.isDestroyed?.() || contents.getURL() !== payload.expectedUrl) throw pageChangedError();
  const initialNavigationVersion = entry.navigationVersion;
  const initialDocumentVersion = entry.documentVersion;
  const initialMount = entry.mountGeneration;
  const initialKey = entry.key;
  const initialWindow = entry.window;
  const stillCurrent = () => !contents.isDestroyed?.()
    && contents.getURL() === payload.expectedUrl
    && entry.navigationVersion === initialNavigationVersion
    && entry.documentVersion === initialDocumentVersion
    && (!isOcclusion || (
      entry.view?.webContents === contents && views.get(initialKey) === entry && entry.key === initialKey
      && entry.window === initialWindow && !initialWindow?.isDestroyed?.() && !entry.pendingTeardown
      && entry.mountGeneration === initialMount && !entry.deepLinkHandoff && !entry.awaitingHandoff
      && entry.conversationId === conversationIdFrom(payload)
      && activeViewIds.get(entry.windowInstanceId) === entry.id
    ));
  let image = isOcclusion
    ? await captureOcclusionPage(entry, stillCurrent)
    : await capturePresentedPage(entry, { failWhenHidden: true, hiddenError: pageChangedError() });
  if (!stillCurrent()) throw pageChangedError();
  if (isOcclusion) occlusionReadyContents.add(contents);
  if (payload.rect) {
    const size = image.getSize();
    const viewport = payload.viewport;
    const x = Math.max(0, Math.floor(payload.rect.x * size.width / viewport.width));
    const y = Math.max(0, Math.floor(payload.rect.y * size.height / viewport.height));
    const right = Math.min(size.width, Math.ceil((payload.rect.x + payload.rect.width) * size.width / viewport.width));
    const bottom = Math.min(size.height, Math.ceil((payload.rect.y + payload.rect.height) * size.height / viewport.height));
    image = image.crop({ x, y, width: right - x, height: bottom - y });
  }
  const { width, height } = image.getSize();
  return { data: image.toPNG().toString("base64"), mimeType: "image/png", width, height, url: contents.getURL() };
}

// Codex 49173 early-bootstrap-601 can relaunch for an in-app browser policy
// change. MiniCode applies it live. A pending approval cannot outlive a
// disable/enable or policy round trip, even if the resulting values match.
function invalidateBrowserUsePolicy() {
  browserUsePolicyRevision++;
  browserUseSessionGrants.clear();
  for (const entry of views.values()) {
    clearAgentDownloadGrants(entry);
    entry.annotationPicker?.cancel();
  }
}

function browserUseGrantKey(capture, subject) {
  return JSON.stringify([capture.windowInstanceId, capture.conversationId, subject.resource,
    subject.resource === "history" ? "history" : new URL(subject.url).origin]);
}

function browserAgentControlKey(windowInstanceId, conversationId, controlId) {
  return JSON.stringify([windowInstanceId, conversationId, controlId]);
}

function browserNavigationControl(entry) {
  if (entry.manualNavigation || entry.agentControls.size === 0) return {};
  const active = [...entry.activeBrowserRequests.values()].filter(control => !control.signal?.aborted);
  if (active.length === 1) return active[0];
  return { agentControl: [...entry.agentControls.values()][0], navigationErrors: [], navigationRequests: new Set() };
}

function waitForBrowserNavigation(entry, control) {
  const contents = entry.view.webContents;
  control.signal?.throwIfAborted();
  if (!contents.isLoading()) return;
  return new Promise((resolve, reject) => {
    const done = error => {
      contents.removeListener("did-stop-loading", stopped);
      contents.removeListener("destroyed", destroyed);
      control.signal?.removeEventListener("abort", cancelled);
      if (error) reject(error); else resolve();
    };
    const stopped = () => done();
    const destroyed = () => done(new Error("The original Browser page closed during navigation."));
    const cancelled = () => done(control.signal.reason);
    contents.once("did-stop-loading", stopped);
    contents.once("destroyed", destroyed);
    control.signal?.addEventListener("abort", cancelled, { once: true });
    if (!contents.isLoading()) stopped();
  });
}

const isBlankNavigationUrl = (value) => value === "about:blank";
const ORIGIN_ONLY_BLANK_SAFE_ACTIONS = new Set([
  "navigate", "create_tab", "close_tab",
  "screenshot", "get_url", "get_text", "get_html", "get_dom", "wait_for_element",
  "get_console_logs", "get_network_logs", "click", "type", "press_key", "scroll", "evaluate",
]);

async function authorizeBrowserOrigin(url, conversationId, entry, control) {
  if (!control.agentControl) return;
  if (isBlankNavigationUrl(url)) return;
  const capture = control.browserCapture || { conversationId, windowInstanceId: entry.windowInstanceId };
  const subject = { url, origin: normalizeOrigin(url), resource: "origin", pageUrl: entry?.view.webContents.getURL() || url };
  for (;;) {
    control.signal?.throwIfAborted();
    loadBrowserSettings();
    if (!browserSettings.browserEnabled) throw new Error("Browser control is disabled in Browser settings.");
    const latest = capturedBrowserDecision(permissionDocument(browserSettings), capture, subject);
    if (latest === "deny") throw new Error(`Browser Use permissions block navigation to ${subject.origin || url}.`);
    if (latest === "allow") return;
    if (!control.requestBrowserApproval) throw new Error("No existing Browser Use permission grants access to this origin, and the original executing approval owner is unavailable.");
    const page = entry ? browserPageSnapshot(entry) : null;
    const accepted = await control.requestBrowserApproval(subject);
    control.signal?.throwIfAborted();
    control.assertPermissions?.(entry);
    if (entry && (views.get(entry.key) !== entry || canonicalJson(browserPageSnapshot(entry)) !== canonicalJson(page))) {
      throw new Error("The original Browser page changed while origin approval was pending.");
    }
    if (capturedBrowserDecision(permissionDocument(browserSettings), capture, subject) === "deny") {
      throw new Error(`Browser Use permissions block navigation to ${subject.origin || url}.`);
    }
    if (!accepted) throw new Error(`Browser Use access to ${subject.origin || url} was declined.`);
    browserUseSessionGrants.set(browserUseGrantKey(capture, subject), true);
  }
}

function clearBrowserOwnerPermissions(windowInstanceId, conversationId) {
  for (const map of [browserUseSessionGrants, browserAgentControlOwners]) for (const key of map.keys()) {
    const owner = JSON.parse(key);
    if ((windowInstanceId == null || owner[0] === windowInstanceId) && (conversationId == null || owner[1] === conversationId)) map.delete(key);
  }
}

function capturedBrowserDecision(document, capture, subject) {
  const decision = browserUseDecision(document, subject.url, subject.resource, getBrowserUseRequirements());
  return decision === "ask" && ["origin", "fullCdp"].includes(subject.resource)
    && browserUseSessionGrants.has(browserUseGrantKey(capture, subject)) ? "allow" : decision;
}

function browserPageSnapshot(entry) {
  return { id: entry.id, webContentsId: entry.view.webContents.id, url: entry.view.webContents.getURL(),
    navigationVersion: entry.navigationVersion, documentVersion: entry.documentVersion,
    ownershipVersion: entry.ownershipVersion ?? 0, frameToken: entry.view.webContents.mainFrame.frameToken };
}

function captureControlRequest(payload, control) {
  loadBrowserSettings();
  const conversationId = conversationIdFrom(payload);
  const windowInstanceId = payload.window_instance_id;
  requireWindow(windowInstanceId);
  const command = publicBrowserCommand(payload);
  const action = command.action;
  if (!browserSettings.browserEnabled && action !== "discover") throw new Error("Browser control is disabled in Browser settings.");
  const document = permissionDocument(browserSettings);
  const ownerKey = browserAgentControlKey(windowInstanceId, conversationId, control.agentControl.id);
  let owner = browserAgentControlOwners.get(ownerKey);
  if (owner && (owner.turnId !== control.agentControl.turnId || !owner.active)) throw new Error("The original Browser control owner has retired.");
  if (!owner) {
    owner = { turnId: control.agentControl.turnId, active: true, generation: ++nextBrowserControlGeneration };
    browserAgentControlOwners.set(ownerKey, owner);
  }
  const capture = { conversationId, windowInstanceId, command, agentControl: { ...control.agentControl },
    policyRevision: browserUsePolicyRevision, ownerGeneration: owner.generation,
    target: null, subjects: [], workspaceNavigation: false, decision: "allow" };
  const addSubject = (url, resource) => {
    const subject = { url, resource, origin: ["history", "chromeHistory"].includes(resource) ? "" : normalizeOrigin(url), pageUrl: capture.target?.url || url };
    subject.decision = capturedBrowserDecision(document, capture, subject);
    capture.subjects.push(subject);
  };
  if (action === "history_search") {
    const requestedSource = String(command.source || "all").trim().toLowerCase();
    if (requestedSource === "chrome" || requestedSource === "external") {
      addSubject("", "chromeHistory");
    } else if (requestedSource === "iab" || requestedSource === "agent") {
      addSubject("", "history");
    } else {
      const requirements = getBrowserUseRequirements();
      const iabDecision = browserUseDecision(document, "", "history", requirements);
      const chromeDecision = browserUseDecision(document, "", "chromeHistory", requirements);
      if (iabDecision === "deny" && chromeDecision === "deny") {
        addSubject("", "history");
        addSubject("", "chromeHistory");
      } else if (iabDecision === "deny") {
        addSubject("", "chromeHistory");
      } else if (chromeDecision === "deny") {
        addSubject("", "history");
      } else {
        addSubject("", "history");
        addSubject("", "chromeHistory");
      }
    }
  }
  else if (action === "create_tab") {
    if (typeof command.target_id === "string" && command.target_id.trim()) {
      throw new Error("create_tab creates a new tab and does not accept target_id.");
    }
    capture.target = { id: `agent_${randomUUID().replaceAll("-", "")}`, newTarget: true };
    const requestedUrl = typeof command.url === "string" ? command.url.trim() : "";
    if (requestedUrl && !isBlankNavigationUrl(requestedUrl)) {
      const url = URL.parse(requestedUrl);
      capture.workspaceNavigation = !url || url.protocol === "file:";
      if (capture.workspaceNavigation) {
        capture.decision = document.defaultOriginPolicy.access === "deny" ? "deny"
          : document.approvalMode === "neverAsk" ? "allow" : "ask";
      } else addSubject(requestedUrl, "origin");
    }
  } else if (action === "close_tab") {
    const requestedId = typeof command.target_id === "string" ? command.target_id.trim() : "";
    if (!requestedId) throw new Error("close_tab requires an explicit target_id.");
    const entry = selectEntry(requestedId, conversationId, windowInstanceId);
    capture.target = browserPageSnapshot(entry);
    if (!isBlankNavigationUrl(capture.target.url)) addSubject(capture.target.url, "origin");
  } else if (!["discover", "list_targets", "list_downloads"].includes(action)) {
    const requestedId = typeof command.target_id === "string" ? command.target_id.trim() : "";
    const hasPage = requestedId || Array.from(views.values()).some(entry => entry.conversationId === conversationId
      && entry.windowInstanceId === windowInstanceId);
    const entry = hasPage ? selectEntry(requestedId, conversationId, windowInstanceId) : null;
    if (!entry && action !== "navigate") throw new Error("No embedded browser tab is available. Open the browser panel first.");
    capture.target = entry ? browserPageSnapshot(entry) : { id: `agent_${randomUUID().replaceAll("-", "")}`, newTarget: true };
    if (action === "navigate") {
      if (!isBlankNavigationUrl(command.url)) {
        const url = URL.parse(command.url);
        capture.workspaceNavigation = !url || url.protocol === "file:";
        if (capture.workspaceNavigation) {
          capture.decision = document.defaultOriginPolicy.access === "deny" ? "deny"
            : document.approvalMode === "neverAsk" ? "allow" : "ask";
        } else addSubject(command.url, "origin");
      }
    } else {
      if (!(isBlankNavigationUrl(capture.target.url) && ORIGIN_ONLY_BLANK_SAFE_ACTIONS.has(action))) {
        addSubject(capture.target.url, "origin");
      }
      if (["allow_download", "set_blob_download_origin"].includes(action)) addSubject(capture.target.url, "download");
      if (action === "upload_files") {
        addSubject(capture.target.url, "upload");
        const chooser = entry.fileChoosers.get(command.file_chooser_id);
        if (!chooser || chooser.navigationVersion !== entry.navigationVersion || chooser.documentVersion !== entry.documentVersion) {
          throw new Error("The original file chooser is no longer available. Call wait_for_file_chooser again.");
        }
        if (!chooser.isMultiple && command.file_paths.length > 1) throw new Error("The original file chooser does not accept multiple files.");
        capture.fileChooser = { id: command.file_chooser_id, ...chooser };
      }
      if (action === "cdp") {
        addSubject(capture.target.url, "fullCdp");
        for (const url of rawCdpSubjectUrls(command.method, command.params)) addSubject(new URL(url, capture.target.url).href, "fullCdp");
      }
      if (["webmcp_list_tools", "webmcp_invoke_tool"].includes(action)) addSubject(capture.target.url, "webMcp");
      if (action === "webmcp_invoke_tool") {
        const registration = entry.webMcpRegistrations.get(command.registration_id);
        if (!registration || registration.generation !== entry.webMcpGeneration || registration.pageUrl !== capture.target.url) {
          throw new Error("The original WebMCP registration changed. Call webmcp_list_tools again.");
        }
        capture.siteTool = { ...registration.descriptor, frameToken: registration.frame.frameToken,
          frameUrl: registration.frameUrl, generation: registration.generation, fingerprint: canonicalJson(registration.descriptor) };
        if (capture.siteTool.origin !== normalizeOrigin(capture.target.url)) addSubject(capture.siteTool.origin, "webMcp");
        capture.strictApproval = true;
      }
    }
  }
  if (capture.subjects.some(subject => subject.decision === "deny")) capture.decision = "deny";
  else if (capture.strictApproval || capture.subjects.some(subject => subject.decision === "ask")) capture.decision = "ask";
  return capture;
}

function admitCapturedBrowserRequest(payload, control) {
  const capture = control.browserCapture;
  if (!capture) throw new Error("Browser agent control requires the original captured request before approval.");
  const ownerKey = browserAgentControlKey(capture.windowInstanceId, capture.conversationId, capture.agentControl.id);
  let createdEntry = null, createdPage = null;
  const selectCapturedEntry = () => {
    if (!capture.target) return null;
    const entry = views.get(viewKey(capture.windowInstanceId, capture.target.id));
    if (capture.target.newTarget && !entry) return null;
    if (capture.target.newTarget && entry !== createdEntry) throw new Error("The original reserved Browser target already exists.");
    if (!entry || entry.windowInstanceId !== capture.windowInstanceId || entry.conversationId !== capture.conversationId
      || entry.view.webContents.isDestroyed() || !capture.target.newTarget && (entry.view.webContents.id !== capture.target.webContentsId
        || (entry.ownershipVersion ?? 0) !== capture.target.ownershipVersion)) {
      throw new Error("The original Browser page is no longer available.");
    }
    return entry;
  };
  const assertPermissions = entry => {
    const owner = browserAgentControlOwners.get(ownerKey);
    if (!owner?.active || owner.turnId !== capture.agentControl.turnId || owner.generation !== capture.ownerGeneration) {
      throw new Error("The original Browser control owner has retired.");
    }
    const page = capture.target?.newTarget ? createdPage : capture.target;
    if (entry && (entry.windowInstanceId !== capture.windowInstanceId || entry.conversationId !== capture.conversationId
      || (page && page.webContentsId === entry.view?.webContents?.id && page.ownershipVersion !== (entry.ownershipVersion ?? 0)))) {
      throw new Error("The original Browser page is no longer available.");
    }
    loadBrowserSettings();
    if (!browserSettings.browserEnabled) throw new Error("Browser control is disabled in Browser settings.");
    requireWindow(capture.windowInstanceId);
    if (capture.decision === "deny") throw new Error("Browser Use permissions block this action.");
    const document = permissionDocument(browserSettings);
    const subjects = capture.workspaceNavigation ? [...capture.subjects, { url: payload.url, resource: "origin", decision: capture.decision }] : capture.subjects;
    let changed = capture.policyRevision !== browserUsePolicyRevision;
    for (const subject of subjects) {
      const latest = capturedBrowserDecision(document, capture, subject);
      if (latest === "deny") throw new Error(`Browser Use permissions block ${subject.resource} for ${subject.url || "browser history"}.`);
      if (subject.decision === "allow" && latest === "ask") changed = true;
    }
    if (changed) {
      throw new Error("Browser Use permissions changed while this request was pending. Submit the action again for approval.");
    }
  };
  const assertOriginalDocument = () => {
    assertPermissions();
    const entry = selectCapturedEntry();
    if (capture.target?.newTarget) {
      if (entry && canonicalJson(browserPageSnapshot(entry)) !== canonicalJson(createdPage)) {
        throw new Error("The original new Browser page changed before navigation was submitted.");
      }
    } else if (entry && canonicalJson(browserPageSnapshot(entry)) !== canonicalJson(capture.target)) {
      throw new Error("The original Browser page changed while this request was pending. Submit the action again.");
    }
    return entry;
  };
  assertOriginalDocument();
  if (capture.workspaceNavigation && (!control.navigationAuthorization || control.navigationAuthorization.url !== payload.url)) {
    throw new Error("Workspace HTML navigation requires the original owned preview authorization.");
  }
  const approvedSubjects = capture.subjects;
  for (const subject of approvedSubjects) if (subject.decision === "ask" && ["origin", "fullCdp"].includes(subject.resource)) {
    browserUseSessionGrants.set(browserUseGrantKey(capture, subject), true);
  }
  const allowsNavigation = ["navigate", "create_tab", "click", "press_key", "evaluate", "cdp", "webmcp_invoke_tool"].includes(payload.action);
  const closesTarget = payload.action === "close_tab";
  return { ...control, assertPermissions, assertOriginalDocument, navigationRequests: new Set(), navigationErrors: [],
    assertAfterDispatch: closesTarget ? assertPermissions : (allowsNavigation ? () => { assertPermissions(); selectCapturedEntry(); } : assertOriginalDocument),
    onTargetCreated(entry) { createdEntry = entry; createdPage = browserPageSnapshot(entry); },
    capturedTargetId: capture.target?.id };
}

async function executeControlCommand(payload = {}, control = {}) {
  if (control.agentControl) control = admitCapturedBrowserRequest(payload, control);
  const registered = new Set();
  const register = entry => {
    if (!entry || !control.agentControl) return;
    entry.activeBrowserRequests.set(payload.operation_id, control);
    registered.add(entry);
  };
  const onTargetCreated = control.onTargetCreated;
  control.onTargetCreated = entry => { onTargetCreated?.(entry); register(entry); };
  if (control.browserCapture?.target && !control.browserCapture.target.newTarget) register(views.get(viewKey(payload.window_instance_id, control.browserCapture.target.id)));
  try {
    const result = await dispatchControlCommand(payload, control);
    if (control.agentControl && ["navigate", "create_tab", "click", "press_key", "evaluate", "cdp", "webmcp_invoke_tool"].includes(payload.action)) {
      const ownedPages = new Set([...registered, ...[...views.values()].filter(entry => entry.activeBrowserRequests.get(payload.operation_id) === control)]);
      await Promise.all([...ownedPages].map(entry => waitForBrowserNavigation(entry, control)));
    }
    if (control.navigationRequests) await Promise.all([...control.navigationRequests]);
    if (control.navigationErrors?.length) throw control.navigationErrors[0];
    control.assertAfterDispatch?.();
    return result;
  } finally {
    for (const entry of [...views.values(), ...registered]) if (entry.activeBrowserRequests.get(payload.operation_id) === control) entry.activeBrowserRequests.delete(payload.operation_id);
  }
}

async function dispatchControlCommand(payload = {}, control = {}) {
  loadBrowserSettings();
  if (!browserSettings.browserEnabled) throw new Error("Browser control is disabled in Browser settings.");
  control.signal?.throwIfAborted();
  const submit = () => { control.signal?.throwIfAborted(); control.onSubmitted?.(); };
  const conversationId = conversationIdFrom(payload);
  const action = String(payload.action || "").trim().toLowerCase();
  const windowInstanceId = payload.window_instance_id;
  requireWindow(windowInstanceId);
  if (action === "discover" || action === "list_targets") {
    return { ok: true, action, browser: "MiniCode Embedded Browser", targets: listTargets(conversationId, windowInstanceId) };
  }
  if (action === "list_downloads") {
    return { ok: true, action, value: listDownloads().filter(record => record.conversationId === conversationId
      && record.windowInstanceId === windowInstanceId && record.isUserInitiated === false) };
  }
  if (action === "history_search") {
    loadBrowserSettings();
    const document = permissionDocument(browserSettings);
    const requirements = getBrowserUseRequirements();
    const includeIab = browserUseDecision(document, "", "history", requirements) !== "deny";
    const includeExternal = browserUseDecision(document, "", "chromeHistory", requirements) !== "deny";
    return {
      ok: true,
      action,
      value: browserHistory.search({
        text: payload.query ?? "",
        source: payload.source ?? "all",
        includeIab,
        includeExternal,
      }),
    };
  }

  if (action === "create_tab") {
    const requestedTargetId = control.capturedTargetId || `agent_${randomUUID().replaceAll("-", "")}`;
    if (views.has(viewKey(windowInstanceId, requestedTargetId))) {
      throw new Error("Embedded browser tab id already exists.");
    }
    const url = typeof payload.url === "string" && payload.url.trim() ? payload.url.trim() : "about:blank";
    await create({ id: requestedTargetId, url, conversation_id: conversationId, window_instance_id: windowInstanceId }, control);
    const entry = selectEntry(requestedTargetId, conversationId, windowInstanceId);
    if (control.requestPresentation) emit(entry, "presentation-requested");
    const waitMs = Math.max(0, Math.min(Number(payload.wait_ms) || 0, 5000));
    if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
    return { ok: true, action, target: targetState(entry) };
  }
  if (action === "close_tab") {
    const requestedTargetId = control.capturedTargetId ?? (typeof payload.target_id === "string" ? payload.target_id.trim() : "");
    if (!requestedTargetId) throw new Error("close_tab requires an explicit target_id.");
    const entry = selectEntry(requestedTargetId, conversationId, windowInstanceId);
    claimAgentControl(entry, control);
    control.assertOriginalDocument?.();
    const target = targetState(entry);
    submit();
    closeEntry(entry);
    return { ok: true, action, target, closed: true };
  }
  if (action === "navigate") {
    const url = typeof payload.url === "string" ? payload.url.trim() : "";
    const requestedTargetId = control.capturedTargetId ?? (typeof payload.target_id === "string" ? payload.target_id.trim() : "");
    const newTarget = control.browserCapture?.target.newTarget || !requestedTargetId
      && !Array.from(views.values()).some(entry => entry.conversationId === conversationId && entry.windowInstanceId === windowInstanceId);
    const targetId = newTarget ? requestedTargetId || `agent_${randomUUID().replaceAll("-", "")}`
      : selectEntry(requestedTargetId, conversationId, windowInstanceId).id;
    await navigate({ id: targetId, url, conversation_id: conversationId, window_instance_id: windowInstanceId }, control);
    const entry = selectEntry(targetId, conversationId, windowInstanceId);
    if (control.requestPresentation) emit(entry, "presentation-requested");
    const waitMs = Math.max(0, Math.min(Number(payload.wait_ms) || 0, 5000));
    if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
    return { ok: true, action, target: targetState(entry) };
  }
  const entry = selectEntry(control.capturedTargetId ?? payload.target_id, conversationId, windowInstanceId);
  claimAgentControl(entry, control);
  const webContents = entry.view.webContents;
  if (action === "wait_for_file_chooser") {
    const debuggerApi = browserDebugger(entry);
    await debuggerApi.sendCommand("Page.enable", {});
    control.signal?.throwIfAborted();
    control.assertOriginalDocument?.();
    let onMessage, onDetach, aborted, timer;
    const chooser = new Promise((resolve, reject) => {
      onMessage = (_event, method, params, sessionId) => {
        if (method !== "Page.fileChooserOpened" || sessionId || !Number.isInteger(params.backendNodeId)) return;
        resolve(params);
      };
      onDetach = () => reject(new Error("The original file chooser debugger detached."));
      aborted = () => reject(control.signal.reason);
      debuggerApi.on("message", onMessage);
      debuggerApi.once("detach", onDetach);
      control.signal?.addEventListener("abort", aborted, { once: true });
      timer = setTimeout(() => reject(new Error("Timed out waiting for the original file chooser.")), payload.timeout_ms ?? 5000);
    });
    const activate = (async () => {
        await debuggerApi.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true });
        control.signal?.throwIfAborted();
        control.assertOriginalDocument?.();
        if (payload.selector) {
          const result = await evaluateInEntry(entry, `(() => { const input = document.querySelector(${scriptValue(payload.selector)}); if (!input) return false; input.click(); return true; })()`, control);
          if (!result) throw new Error(`Element not found: ${payload.selector}`);
        }
      })();
    try {
      const [opened] = await Promise.all([chooser, activate]);
      control.assertOriginalDocument?.();
      const id = randomUUID();
      entry.fileChoosers.set(id, { backendNodeId: opened.backendNodeId, isMultiple: opened.mode === "selectMultiple",
        navigationVersion: entry.navigationVersion, documentVersion: entry.documentVersion });
      return { ok: true, action, target: targetState(entry), value: { file_chooser_id: id, is_multiple: opened.mode === "selectMultiple" } };
    } finally {
      clearTimeout(timer);
      debuggerApi.removeListener("message", onMessage);
      debuggerApi.removeListener("detach", onDetach);
      control.signal?.removeEventListener("abort", aborted);
      try { await activate; }
      finally { if (debuggerApi.isAttached()) await debuggerApi.sendCommand("Page.setInterceptFileChooserDialog", { enabled: false }); }
    }
  }
  if (action === "upload_files") {
    const chooser = entry.fileChoosers.get(payload.file_chooser_id);
    if (!chooser || canonicalJson({ id: payload.file_chooser_id, ...chooser }) !== canonicalJson(control.browserCapture.fileChooser)) {
      throw new Error("The original file chooser changed while approval was pending.");
    }
    control.assertOriginalDocument();
    const debuggerApi = browserDebugger(entry);
    submit();
    await debuggerApi.sendCommand("DOM.setFileInputFiles", { backendNodeId: chooser.backendNodeId, files: payload.controller_file_paths });
    entry.fileChoosers.delete(payload.file_chooser_id);
    return { ok: true, action, target: targetState(entry), value: { uploaded: payload.file_paths.length } };
  }
  if (action === "cdp") {
    const affected = rawCdpSubjectUrls(payload.method, payload.params);
    for (const url of affected) {
      await confirmNavigationUrl(new URL(url, webContents.getURL()).href, conversationId, entry, control);
      control.assertOriginalDocument();
    }
    const debuggerApi = browserDebugger(entry);
    control.assertOriginalDocument();
    submit();
    const value = await debuggerApi.sendCommand(payload.method, payload.params ?? {});
    return { ok: true, action, target: targetState(entry), value };
  }
  if (action === "webmcp_list_tools") {
    const webMcpState = (entry.webMcpState ??= createWebMcpPageState());
    if (webMcpState.disabled) {
      throw createWebMcpDisabledError(webMcpState.disabledReason);
    }
    const generation = entry.webMcpGeneration, pageUrl = webContents.getURL();
    const policy = getWebMcpPolicy();
    const limits = normalizeWebMcpLimits(policy.limits);
    const allCollected = [];
    const deniedOrigins = new Set();
    for (const frame of webContents.mainFrame.framesInSubtree) {
      const frameOrigin = normalizeOrigin(frame.url);
      if (browserUseDecision(permissionDocument(browserSettings), frame.url, "webMcp", getBrowserUseRequirements()) === "deny") {
        if (frameOrigin) deniedOrigins.add(frameOrigin);
        continue;
      }
      const frameUrl = frame.url;
      const tools = await frame.executeJavaScript(webMcpExpression({
        action: "list",
        frameUrl,
        pageUrl,
        generation,
        policy: { enabled: policy.enabled !== false, limits },
      }));
      control.assertOriginalDocument?.();
      if (webMcpState.disabled) {
        throw createWebMcpDisabledError(webMcpState.disabledReason);
      }
      if (frame.isDestroyed() || frame.detached || frame.url !== frameUrl || entry.webMcpGeneration !== generation) {
        throw new Error("The original WebMCP frame changed. Call webmcp_list_tools again.");
      }
      for (const descriptor of (Array.isArray(tools) ? tools : [])) {
        allCollected.push({ descriptor, frame, frameUrl });
      }
    }
    if (allCollected.length > limits.maxTools) {
      webMcpState.disabled = true;
      webMcpState.disabledReason = "tool_count";
      entry.webMcpRegistrations.clear();
      emit(entry, "webmcp-disabled", { reason: "tool_count", toolCount: allCollected.length, limit: limits.maxTools });
      throw createWebMcpDisabledError("tool_count");
    }
    const registrations = new Map();
    const allowedDescriptors = [];
    for (const item of allCollected) {
      const descriptor = item.descriptor;
      const decision = browserUseDecision(permissionDocument(browserSettings), descriptor.origin, "webMcp", getBrowserUseRequirements());
      if (decision === "deny") {
        if (descriptor.origin) deniedOrigins.add(descriptor.origin);
        continue;
      }
      registrations.set(descriptor.registration_id, {
        descriptor,
        frame: item.frame,
        frameUrl: item.frameUrl,
        generation,
        pageUrl,
      });
      allowedDescriptors.push(descriptor);
    }
    const totalDescriptorBytes = computeWebMcpDescriptorBytes(allowedDescriptors);
    if (totalDescriptorBytes > limits.maxTotalDescriptorBytes) {
      webMcpState.disabled = true;
      webMcpState.disabledReason = "descriptor_bytes";
      entry.webMcpRegistrations.clear();
      emit(entry, "webmcp-disabled", {
        reason: "descriptor_bytes",
        descriptorBytes: totalDescriptorBytes,
        limit: limits.maxTotalDescriptorBytes,
      });
      throw createWebMcpDisabledError("descriptor_bytes");
    }
    const prevSnapshot = webMcpState.snapshot;
    if (prevSnapshot != null) {
      const excludedOrigins = new Set([...deniedOrigins, ...(prevSnapshot.deniedOrigins || [])]);
      const prevFingerprint = canonicalWebMcpToolsFingerprint(prevSnapshot.tools, excludedOrigins);
      const nextFingerprint = canonicalWebMcpToolsFingerprint(allowedDescriptors, excludedOrigins);
      if (prevFingerprint !== nextFingerprint) {
        webMcpState.registrationChanges += 1;
        if (webMcpState.registrationChanges > limits.maxRegistrationChanges) {
          webMcpState.disabled = true;
          webMcpState.disabledReason = "registration_changes";
          entry.webMcpRegistrations.clear();
          emit(entry, "webmcp-disabled", {
            reason: "registration_changes",
            registrationChanges: webMcpState.registrationChanges,
            limit: limits.maxRegistrationChanges,
          });
          throw createWebMcpDisabledError("registration_changes");
        }
      }
    }
    webMcpState.snapshot = {
      tools: allowedDescriptors,
      deniedOrigins,
    };
    entry.webMcpRegistrations = registrations;
    return { ok: true, action, target: targetState(entry), value: { tools: allowedDescriptors } };
  }
  if (action === "webmcp_invoke_tool") {
    if (entry.webMcpState?.disabled) {
      throw createWebMcpDisabledError(entry.webMcpState.disabledReason);
    }
    const registration = entry.webMcpRegistrations.get(payload.registration_id), captured = control.browserCapture.siteTool;
    if (!registration || registration.generation !== entry.webMcpGeneration || registration.frame.frameToken !== captured.frameToken
      || canonicalJson(registration.descriptor) !== captured.fingerprint || registration.frame.url !== captured.frameUrl) {
      throw new Error("The original WebMCP registration changed. Call webmcp_list_tools again.");
    }
    control.assertOriginalDocument();
    submit();
    const value = await registration.frame.executeJavaScript(webMcpExpression({ action: "invoke", frameUrl: registration.frameUrl,
      generation: registration.generation, registrationId: payload.registration_id, input: payload.input, timeoutMs: payload.timeout_ms }));
    return { ok: true, action, target: targetState(entry), value };
  }
  if (action === "allow_download") {
    if (!control.agentControl) throw new Error("Download authorization requires the original authenticated agent control.");
    const url = payload.url;
    const parsed = typeof url === "string" ? URL.parse(url) : null;
    if (!parsed || !["http:", "https:", "blob:"].includes(parsed.protocol)) throw new Error("Download authorization requires an exact HTTP, HTTPS or blob URL.");
    const frame = webContents.mainFrame;
    const navigationVersion = entry.navigationVersion;
    if (parsed.protocol === "blob:") {
      if (parsed.origin !== normalizeOrigin(frame.url)) throw new Error("Blob download authorization must belong to the original page origin.");
    } else await confirmNavigationUrl(url, conversationId, entry, control);
    control.signal?.throwIfAborted();
    if (views.get(entry.key) !== entry || entry.navigationVersion !== navigationVersion || webContents.mainFrame !== frame) {
      throw new Error("The original download page changed before authorization completed.");
    }
    control.assertOriginalDocument();
    submit();
    entry.blobDownload = null;
    entry.allowedDownload = { url, grantedAtMs: Date.now(), control: control.agentControl };
    return { ok: true, action, target: targetState(entry), value: url };
  }
  if (action === "set_blob_download_origin") {
    if (!control.agentControl) throw new Error("Blob download authorization requires the original authenticated agent control.");
    const origin = payload.origin;
    if (origin == null) {
      submit();
      if (entry.blobDownload?.control.id === control.agentControl.id) entry.blobDownload = null;
      return { ok: true, action, target: targetState(entry), value: null };
    }
    const url = payload.url ?? null;
    const parsed = url === null ? null : URL.parse(url);
    if (normalizeOrigin(origin) !== origin || url !== null && (parsed?.protocol !== "blob:" || parsed.origin !== origin)) {
      throw new Error("Blob download origin and optional exact URL must describe the original HTTP or HTTPS page.");
    }
    const frame = webContents.mainFrame;
    const navigationVersion = entry.navigationVersion;
    const debuggerApi = browserDebugger(entry);
    await debuggerApi.sendCommand("Page.enable", {});
    const { frameTree } = await debuggerApi.sendCommand("Page.getFrameTree", {});
    control.signal?.throwIfAborted();
    if (views.get(entry.key) !== entry || entry.navigationVersion !== navigationVersion || webContents.mainFrame !== frame
      || typeof frameTree?.frame?.id !== "string" || !frameTree.frame.id
      || normalizeOrigin(frameTree.frame.url) !== origin || normalizeOrigin(frame.url) !== origin) {
      throw new Error("The original browser main frame or blob origin changed before authorization completed.");
    }
    control.assertOriginalDocument();
    submit();
    entry.allowedDownload = null;
    entry.blobDownload = { origin, url, frameId: frameTree.frame.id, control: control.agentControl };
    return { ok: true, action, target: targetState(entry), value: origin };
  }
  if (action === "screenshot") {
    submit();
    if (control.requestPresentation) emit(entry, "presentation-requested");
    const image = await capturePresentedPage(entry, control);
    const size = image.getSize();
    const png = image.toPNG();
    const base64Size = 4 * Math.ceil(png.length / 3);
    if (base64Size > API_IMAGE_MAX_BASE64_SIZE) {
      throw new Error("Embedded browser screenshot exceeds the 5 MiB API image limit.");
    }
    const base64 = png.toString("base64");
    if (control.agentControl) {
      pushAgentFramePreviewIfAvailable(entry, `data:image/png;base64,${base64}`, size.width, size.height);
    }
    return { ok: true, action, target: targetState(entry), mimeType: "image/png", data: base64, width: size.width, height: size.height };
  }
  if (action === "get_url") return { ok: true, action, target: targetState(entry) };
  if (action === "get_text") return { ok: true, action, target: targetState(entry), value: await evaluateInEntry(entry, pageStringExpression("document.body ? document.body.innerText : ''", payload.max_chars), control) };
  if (action === "get_html") return { ok: true, action, target: targetState(entry), value: await evaluateInEntry(entry, pageStringExpression("document.documentElement ? document.documentElement.outerHTML : ''", payload.max_chars), control) };
  if (action === "get_dom") {
    const value = await evaluateInEntry(entry, `(() => Array.from(document.querySelectorAll('body *')).slice(0, 800).map((el) => ({
      tag: el.tagName.toLowerCase(), id: el.id || undefined, role: el.getAttribute('role') || undefined,
      ariaLabel: el.getAttribute('aria-label') || undefined,
      text: (el.childElementCount === 0 ? el.textContent : '').trim().slice(0, 240) || undefined
    })))()`, control);
    return { ok: true, action, target: targetState(entry), value };
  }
  if (action === "wait_for_element") {
    const selector = String(payload.selector || "");
    const found = await waitForSelector(entry, selector, payload.timeout_ms, control);
    return { ok: found, action, target: targetState(entry), value: found, error: found ? undefined : `Timed out waiting for element: ${selector}` };
  }
  if (action === "get_console_logs") return { ok: true, action, target: targetState(entry), value: recentLogsWithin(entry.consoleLogs, payload.max_chars) };
  if (action === "get_network_logs") return { ok: true, action, target: targetState(entry), value: recentLogsWithin(entry.networkLogs, payload.max_chars) };
  if (action === "pick_annotation" || action === "cancel_annotation") {
    const id = control.annotationRequestId;
    if (control.agentControl || typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)
      || !payload.target_id || payload.target_id !== entry.id) {
      throw new Error("An owned browser annotation request is required.");
    }
    const evaluate = code => webContents.executeJavaScriptInIsolatedWorld(ANNOTATION_PICKER_WORLD, [{ code }], false);
    if (action === "cancel_annotation") {
      const value = entry.annotationPicker?.id === id && await entry.annotationPicker.cancel();
      return { ok: true, action, value };
    }
    const page = browserPageSnapshot(entry);
    const active = () => views.get(entry.key) === entry && entry.conversationId === conversationId
      && activeViewIds.get(windowInstanceId) === entry.id && !entry.deepLinkHandoff && !entry.pendingTeardown
      && entry.view?.webContents === webContents && !webContents.isDestroyed()
      && canonicalJson(browserPageSnapshot(entry)) === canonicalJson(page);
    if (!active() || !page.url || page.url !== control.expectedUrl) {
      throw new Error("浏览器页面已经变化，请重新选择批注位置。");
    }
    const picker = {
      id,
      cancel() {
        if (entry.annotationPicker !== picker) return false;
        entry.annotationPicker = null;
        if (webContents.isDestroyed()) return false;
        return evaluate(`(() => {
          const picker = window.__minicodeAnnotation;
          if (picker?.requestId !== ${scriptValue(id)}) return false;
          picker.cancel();
          return true;
        })()`).catch(() => false);
      },
    };
    entry.annotationPicker = picker;
    try {
      // Saved markers remain interactive between batch comments. Hide them
      // while choosing an extra anchor so the same point can be picked.
      if (entry.commentMarkerContext) syncGuestCommentMarkers(entry);
      webContents.focus();
      const targetId = randomUUID();
      const selected = await evaluate(`(${pickAnnotation})(${scriptValue(id)}, ${scriptValue(page.url)}, ${pickerElementSelector}, ${rememberTarget}, ${scriptValue(targetId)})`);
      const value = entry.annotationPicker === picker && active() && browserSettings.browserEnabled ? selected : null;
      if (entry.annotationPicker === picker) commentAdjustments.picked(entry, targetId, value);
      return { ok: true, action, value };
    } finally {
      if (entry.annotationPicker === picker) entry.annotationPicker = null;
      if (!entry.annotationPicker && entry.commentMarkerContext && entry.view?.webContents === webContents) {
        syncGuestCommentMarkers(entry);
      }
    }
  }
  if (action === "pick_element" || action === "pick_region") {
    webContents.focus();
    const value = await evaluateInEntry(entry, action === "pick_element" ? ELEMENT_PICKER_SCRIPT : REGION_PICKER_SCRIPT, control);
    return { ok: true, action, target: targetState(entry), value };
  }
  if (action === "set_viewport" || action === "resize") {
    const res = setBrowserUseViewport({
      id: entry.id,
      conversation_id: conversationId,
      window_instance_id: windowInstanceId,
      width: payload.width,
      height: payload.height,
      captureWidth: payload.capture_width ?? payload.captureWidth,
      captureHeight: payload.capture_height ?? payload.captureHeight,
      locked: payload.locked !== false,
    });
    return { ok: true, action, target: targetState(entry), value: res.viewport };
  }
  if (action === "move_cursor") {
    const cursorState = publishBrowserUseCursorState(entry, {
      visible: payload.visible !== false,
      x: payload.x,
      y: payload.y,
      action: payload.cursor_action ?? payload.cursorAction ?? "move",
      label: typeof payload.label === "string" ? payload.label : "",
      bumpSequence: true,
    });
    let arrival = { arrived: false, reason: "skipped" };
    if (cursorState?.visible && cursorState.animateMovement && payload.wait_for_arrival !== false) {
      arrival = await waitForBrowserUseCursorArrival(entry, cursorState.moveSequence, payload.arrival_timeout_ms ?? 180);
    }
    if (control.agentControl) pushAgentFramePreviewIfAvailable(entry);
    return { ok: true, action, target: targetState(entry), value: { cursor: cursorState, arrival } };
  }
  if (action === "click") {
    const selector = String(payload.selector || "").trim();
    if (selector) {
      // W10DW4-02: First locate target bounds, animate AI cursor & wait for arrival, THEN execute click.
      const located = await evaluateInEntry(entry, `(() => { const el = document.querySelector(${scriptValue(selector)}); if (!el) return { ok: false }; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`, control);
      if (!located?.ok) throw new Error(`Element not found: ${selector}`);
      if (control.agentControl && Number.isFinite(located.x) && Number.isFinite(located.y)) {
        const cursorState = publishBrowserUseCursorState(entry, { visible: true, x: located.x, y: located.y, action: "click", bumpSequence: true });
        if (cursorState?.animateMovement) {
          await waitForBrowserUseCursorArrival(entry, cursorState.moveSequence, 180);
        }
        control.signal?.throwIfAborted();
      }
      submit();
      const clicked = await evaluateInEntry(entry, `(() => { const el = document.querySelector(${scriptValue(selector)}); if (!el) return { ok: false }; el.click(); return { ok: true }; })()`, control);
      if (!clicked?.ok) throw new Error(`Element not found: ${selector}`);
    } else {
      const clickX = Number(payload.x);
      const clickY = Number(payload.y);
      if (control.agentControl && Number.isFinite(clickX) && Number.isFinite(clickY)) {
        const cursorState = publishBrowserUseCursorState(entry, { visible: true, x: clickX, y: clickY, action: "click", bumpSequence: true });
        if (cursorState?.animateMovement) {
          await waitForBrowserUseCursorArrival(entry, cursorState.moveSequence, 180);
        }
        control.signal?.throwIfAborted();
      }
      submit();
      webContents.sendInputEvent({ type: "mouseDown", x: clickX, y: clickY, button: "left", clickCount: 1 });
      webContents.sendInputEvent({ type: "mouseUp", x: clickX, y: clickY, button: "left", clickCount: 1 });
    }
    if (control.agentControl) pushAgentFramePreviewIfAvailable(entry);
    return { ok: true, action, target: targetState(entry), value: selector || `${payload.x},${payload.y}` };
  }
  if (action === "type") {
    const selector = String(payload.selector || "").trim();
    if (selector) {
      const result = await evaluateInEntry(entry, `(() => { const el = document.querySelector(${scriptValue(selector)}); if (!el) return { ok: false }; el.focus(); if (${Boolean(payload.clear)}) { if ('value' in el) el.value = ''; else if (el.isContentEditable) el.textContent = ''; el.dispatchEvent(new Event('input', { bubbles: true })); } return { ok: true }; })()`, control);
      if (!result?.ok) throw new Error(`Element not found: ${selector}`);
    }
    submit();
    await webContents.insertText(String(payload.text || ""));
    return { ok: true, action, target: targetState(entry), value: String(payload.text || "").length };
  }
  if (action === "press_key") {
    submit();
    const key = String(payload.key || "");
    webContents.sendInputEvent({ type: "keyDown", keyCode: key });
    webContents.sendInputEvent({ type: "keyUp", keyCode: key });
    return { ok: true, action, target: targetState(entry), value: key };
  }
  if (action === "scroll") {
    const selector = String(payload.selector || "").trim();
    const deltaX = Number(payload.delta_x) || 0;
    const deltaY = payload.delta_y == null ? 600 : Number(payload.delta_y) || 0;
    const value = await evaluateInEntry(entry, selector
      ? `(() => { const el = document.querySelector(${scriptValue(selector)}); if (!el) return { ok: false }; el.scrollBy(${deltaX}, ${deltaY}); return { ok: true, left: el.scrollLeft, top: el.scrollTop }; })()`
      : `(() => { window.scrollBy(${deltaX}, ${deltaY}); return { ok: true, x: window.scrollX, y: window.scrollY }; })()`, control);
    if (!value?.ok) throw new Error(`Element not found: ${selector}`);
    return { ok: true, action, target: targetState(entry), value };
  }
  if (action === "evaluate") return { ok: true, action, target: targetState(entry), value: await evaluateInEntry(entry, evaluatedValueExpression(String(payload.expression || ""), payload.max_chars), control) };
  throw new Error(`Unsupported embedded browser action: ${action}`);
}

// Codex Desktop 49173, early-bootstrap getNavigationHistory / goToHistoryEntry.
// The renderer gets labels and opaque ids, never indices or serialized page state.
function historyTab(payload) {
  const entry = selectEntry(assertViewId(payload.id), conversationIdFrom(payload), payload.window_instance_id);
  if (entry.pendingTeardown || entry.awaitingHandoff || entry.isSuspended) return null;
  return entry;
}

// 49173 cloneTab uses Owl's WebContents.clone(). Electron exposes the
// equivalent history records through navigationHistory.getAllEntries/restore.
// Route them through the existing tab admission, proxy and ownership checks.
async function cloneTab(payload = {}, control = {}) {
  const source = historyTab(payload);
  if (!source || control.manualNavigation !== true || !isManualNavigation(source, control)
    || pendingNavigations.has(source.key)) return false;
  const offset = payload.navigation === "back" ? -1 : payload.navigation === "forward" ? 1 : null;
  if (offset === null) return false;
  const contents = source.view.webContents;
  const history = contents.navigationHistory;
  const originalIndex = history.getActiveIndex();
  const targetIndex = originalIndex + offset;
  const entries = history.getAllEntries();
  const url = entries[targetIndex]?.url;
  if (!Number.isInteger(originalIndex) || originalIndex < 0 || originalIndex >= entries.length
    || !url || !assessNavigationTarget(url, source.conversationId, source, control).allowed) return false;
  const navigation = sanitizeNavigationEntries(entries, targetIndex);
  if (navigation.entries[navigation.currentIndex]?.url !== url) return false;
  const loopback = loopbackOrigin(url);
  // The copy receives only the clicked document's normal navigation grant.
  // A serialized history record alone never confers access to a different port.
  const mayCopyTarget = () => !loopback || loopback === manualLoopbackOrigin(source)
    || approvedPrivateOrigin(source, url) || ownedPreviewTarget(url, source.conversationId)
    || canReplayManualLoopback(source, url, targetIndex);
  if (!mayCopyTarget()) return false;

  const { key, conversationId, windowInstanceId, navigationVersion } = source;
  const assertCurrent = () => {
    if (views.get(key) !== source || source.key !== key || source.conversationId !== conversationId
      || source.pendingTeardown || source.awaitingHandoff || source.deepLinkHandoff || source.agentControls.size
      || source.view?.webContents !== contents || contents.isDestroyed() || pendingNavigations.has(key)
      || source.navigationVersion !== navigationVersion || history.getActiveIndex() !== originalIndex || !mayCopyTarget()) {
      throw new Error("Browser history source has changed.");
    }
  };
  let child;
  try {
    await create({ id: randomUUID(), conversation_id: conversationId, window_instance_id: windowInstanceId, url }, {
      manualNavigation: true,
      clonedNavigation: navigation,
      assertOriginalDocument: assertCurrent,
      onTargetCreated: entry => { child = entry; },
      onSubmitted() {
        assertCurrent();
        child.title = navigation.entries[navigation.currentIndex].title || url;
        emit(child, "page", { active: payload.active === true, insertToRightOfTabId: source.id });
      },
    });
    // The early page event preserves placement while native loading finishes.
    if (views.get(child.key) === child) emit(child, "updated");
    return true;
  } catch (error) {
    // Keep Chromium's visible error page for retry. Drop only an uncommitted
    // clone that was never adopted by a subsequent request or another owner.
    if (child && views.get(child.key) === child && !pendingNavigations.has(child.key)
      && child.windowInstanceId === windowInstanceId && child.conversationId === conversationId
      && !child.awaitingHandoff && !child.navigationVersion && !child.loadError) closeEntry(child);
    throw error;
  }
}

// Codex 49173 webview 446058.9c86ee8e7d.js, HHDb.I: local file: and
// .htm/.html only. Keep this separate from the general web URL opener.
async function openLocalHtml(payload = {}, control = {}) {
  if (control.manualNavigation !== true || control.agentControl || typeof payload?.url !== "string") return false;
  try {
    const entry = historyTab(payload);
    if (!entry) return false;
    const { key, conversationId, navigationVersion, navigationGeneration } = entry;
    const contents = entry.view.webContents;
    const url = new URL(payload.url);
    if (url.protocol !== "file:" || url.hostname || !/\.html?$/i.test(url.pathname)
      || url.pathname.startsWith("//") || /%2f|%5c/i.test(url.pathname)) return false;
    const current = () => views.get(key) === entry && entry.key === key && entry.conversationId === conversationId
      && entry.view?.webContents === contents && !contents.isDestroyed() && !entry.window.isDestroyed()
      && entry.presented && activeViewIds.get(entry.windowInstanceId) === entry.id && isManualNavigation(entry)
      && !entry.pendingTeardown && !entry.awaitingHandoff && !entry.deepLinkHandoff && !entry.isRestoring
      && !entry.loadError && !entry.crashed && !pendingNavigations.has(key) && !contents.isLoadingMainFrame?.()
      && entry.navigationVersion === navigationVersion && entry.navigationGeneration === navigationGeneration
      && contents.getURL() === url.href;
    if (!current()) return false;
    const filename = fileURLToPath(url);
    if (platform === "win32" && filename.slice(path.parse(filename).root.length).includes(":")) return false;
    const real = await fs.promises.realpath(filename);
    // The displayed name can be a symlink. Admit the final document itself
    // only within a workspace already trusted by the main process.
    const destination = pathToFileURL(real);
    if (destination.hostname || !/\.html?$/i.test(real) || !(await fs.promises.stat(real)).isFile()
      || !isWithinTrustedWorkspace(real) || !current()) return false;
    destination.search = url.search;
    destination.hash = url.hash;
    await shell.openExternal(destination.href);
    return true;
  } catch {
    // The file or its owning page may disappear while the action is pending.
    return false;
  }
}

function currentNavigationMenu(entry, contents, menu) {
  if (!menu || navigationMenus.get(contents) !== menu || views.get(entry.key) !== entry
    || entry.view?.webContents !== contents || contents.isDestroyed() || entry.pendingTeardown
    || entry.awaitingHandoff || entry.deepLinkHandoff || entry.conversationId !== menu.owner
    || entry.key !== menu.key || entry.navigationVersion !== menu.version) return false;
  const history = contents.navigationHistory;
  return history.getActiveIndex() === menu.active && history.length() === menu.length;
}

async function navigationFavicon(contents, url) {
  // Only consult Chromium's own cache when supported by this Electron build.
  // Never give a third-party favicon service the user's history.
  try {
    const icon = await contents.session.faviconService?.getFavicon(url);
    return icon && !icon.isEmpty() ? icon.toDataURL({ scaleFactor: 2 }) : null;
  } catch { return null; }
}

async function getNavigationHistory(payload = {}) {
  const entry = historyTab(payload);
  if (!entry || !["back", "forward"].includes(payload.direction)) return [];
  const contents = entry.view.webContents;
  const history = contents.navigationHistory;
  const active = history.getActiveIndex();
  const length = history.length();
  const step = payload.direction === "back" ? -1 : 1;
  const count = Math.min(12, step < 0 ? active : length - active - 1);
  const menu = { owner: entry.conversationId, key: entry.key, version: entry.navigationVersion, active, length, items: new Map() };
  navigationMenus.set(contents, menu);
  const items = [];
  for (let offset = 1; offset <= count; offset++) {
    const index = active + step * offset;
    const { url, title } = history.getEntryAtIndex(index);
    const id = randomUUID();
    const label = title.trim() || url;
    menu.items.set(id, { index, url });
    items.push(navigationFavicon(contents, url).then(faviconUrl => ({ id, label, faviconUrl })));
  }
  const result = await Promise.all(items);
  return currentNavigationMenu(entry, contents, menu) ? result : [];
}

// Only successful, authenticated manual loads can populate this live tab's
// replay list. Chromium pageState and restored menus supply no authority.
function rememberManualLoopback(entry) {
  const contents = entry.view.webContents;
  if (!entry.manualLoopbackOrigin && !manualLoopbackHistory.has(contents)) return;
  const history = contents.navigationHistory;
  const index = history?.getActiveIndex?.();
  if (!Number.isInteger(index) || index < 0) return;
  const visited = manualLoopbackHistory.get(contents) ?? new Map();
  // A new navigation replaces any forward branch.
  for (const old of visited.keys()) if (old >= index) visited.delete(old);
  const url = contents.getURL();
  if (!entry.manualLoopbackOrigin || history.getEntryAtIndex?.(index)?.url !== url) return;
  visited.set(index, url);
  manualLoopbackHistory.set(contents, visited);
}

function canReplayManualLoopback(entry, url, index, request) {
  const contents = entry.view?.webContents;
  return Boolean(contents && !contents.isDestroyed() && views.get(entry.key) === entry
    && activeViewIds.get(entry.windowInstanceId) === entry.id && !entry.window.isDestroyed() && !entry.pendingTeardown
    && !entry.isSuspended && !entry.isRestoring && !entry.awaitingHandoff && !entry.deepLinkHandoff
    && !entry.agentControls.size && pendingNavigations.get(entry.key) === request
    && url && manualLoopbackHistory.get(contents)?.get(index) === url
    && contents.navigationHistory.getEntryAtIndex(index)?.url === url);
}

async function replayManualHistory(entry, index, url, navigate) {
  const { key, conversationId, windowInstanceId, navigationGeneration, navigationVersion } = entry;
  const contents = entry.view.webContents;
  const history = contents.navigationHistory;
  const active = history.getActiveIndex();
  const request = {
    conversationId, windowInstanceId, control: { manualNavigation: true },
    manualLoopbackOrigin: loopbackOrigin(url), historyUrl: url,
  };
  request.isCurrent = () => entry.key === key && entry.conversationId === conversationId
    && entry.view?.webContents === contents && canReplayManualLoopback(entry, url, index, request);
  pendingNavigations.set(key, request);
  try {
    await awaitNativeBrowserProxyReady(contents.session, syncNativeBrowserTargets());
    if (!request.isCurrent() || entry.navigationVersion !== navigationVersion
      || entry.navigationGeneration !== navigationGeneration || history.getActiveIndex() !== active) return false;
    request.submitted = true;
    navigate();
    await waitForBrowserNavigation(entry, request.control);
    if (!request.isCurrent() || history.getActiveIndex() !== index || contents.getURL() !== url || entry.loadError) return false;
    entry.manualLoopbackOrigin = request.manualLoopbackOrigin;
    return true;
  } finally {
    if (pendingNavigations.get(entry.key) === request) {
      pendingNavigations.delete(entry.key);
      syncNativeBrowserTargets();
    }
  }
}

function navigateHistory(entry, index, control, navigate) {
  const url = entry.view.webContents.navigationHistory.getEntryAtIndex?.(index)?.url;
  const origin = nativeBrowserProxy && url && loopbackOrigin(url);
  if (origin && pendingNavigations.has(entry.key)) return false;
  if (origin && manualLoopbackOrigin(entry) !== origin && !approvedPrivateOrigin(entry, url)
    && !ownedPreviewTarget(url, entry.conversationId)) {
    if (control.manualNavigation !== true || control.agentControl || !canReplayManualLoopback(entry, url, index)) return false;
    return replayManualHistory(entry, index, url, navigate);
  }
  navigate();
  return true;
}

function navigateHistoryDirection(entry, action, control) {
  const history = entry.view.webContents.navigationHistory;
  if (action === "back" && history?.canGoBack?.()) {
    return navigateHistory(entry, history.getActiveIndex?.() - 1, control, () => history.goBack());
  }
  if (action === "forward" && history?.canGoForward?.()) {
    return navigateHistory(entry, history.getActiveIndex?.() + 1, control, () => history.goForward());
  }
  return false;
}

function goToHistoryEntry(payload = {}, control = {}) {
  const entry = historyTab(payload);
  if (!entry) return false;
  const contents = entry.view.webContents;
  const menu = navigationMenus.get(contents);
  const target = menu?.items.get(payload.entryId);
  if (!target || !currentNavigationMenu(entry, contents, menu)) return false;
  const history = contents.navigationHistory;
  if (history.getEntryAtIndex(target.index).url !== target.url) return false;
  navigationMenus.delete(contents);
  if (control.manualNavigation === true && !entry.agentControls.size) entry.manualNavigation = true;
  entry.visitSource = "other";
  return navigateHistory(entry, target.index, control, () => history.goToIndex(target.index));
}

function runNavigationAction(payload = {}, control = {}) {
  const { id, action } = payload;
  if (action === "stop" && typeof id === "string" && id.trim()) {
    const owner = conversationIdFrom(payload);
    requireWindow(payload.window_instance_id);
    const key = viewKey(payload.window_instance_id, assertViewId(id));
    if (!views.has(key) && pendingNavigations.has(key)) {
      const pending = pendingNavigations.get(key);
      if (pending.conversationId !== owner) throw new Error("Embedded browser tab belongs to another conversation.");
      pendingNavigations.delete(key);
      return true;
    }
  }
  const entry = selectEntry(id, conversationIdFrom(payload), payload.window_instance_id);
  const webContents = entry.view.webContents;
  if (action === "focus") {
    if (!entry.presented || !entry.window || entry.window.isDestroyed()) return false;
    if (typeof entry.window.isFocused === "function" && !entry.window.isFocused()) return false;
    if (activeViewIds.get(entry.windowInstanceId) !== entry.id) return false;
    webContents.focus();
    return true;
  }
  if (control.manualNavigation === true && !entry.agentControls.size) entry.manualNavigation = true;
  entry.visitSource = "other";
  if (action === "back" || action === "forward") return navigateHistoryDirection(entry, action, control);
  if (action === "reload" && payload.ignoreCache === true) webContents.reloadIgnoringCache();
  else if (action === "reload") webContents.reload();
  else if (action === "stop") {
    if (pendingNavigations.get(entry.key)?.conversationId === entry.conversationId) {
      pendingNavigations.delete(entry.key);
      syncNativeBrowserTargets();
    }
    webContents.stop();
    if (!webContents.isLoading?.()) emit(entry, "updated");
  }
  else return false;
  return true;
}

function menuTarget(window, focusedContents, activePage = false) {
  const focused = focusedContents && entriesByWebContentsId.get(focusedContents.id);
  if (focused?.window === window && focused.presented) return focused;
  return activePage ? Array.from(views.values()).find(entry => entry.window === window && entry.presented) : undefined;
}

function canReloadVisiblePage(window, focusedContents) {
  return Boolean(menuTarget(window, focusedContents, true));
}

function runMenuCommand(window, focusedContents, action, source = "button") {
  const entry = menuTarget(window, focusedContents, action === "reload" || action === "hard-reload");
  if (!entry) return false;
  const contents = entry.view.webContents;
  if (action === "reload" || action === "hard-reload") {
    entry.manualNavigation = true;
    entry.visitSource = "other";
    if (action === "hard-reload") contents.reloadIgnoringCache(); else contents.reload();
  } else if (action === "close") {
    // Codex Desktop 40556: closeFocusedVisibleBrowserTab → eoa → sendAppShellAction.
    // The owning sidebar confirms pinned tabs before BrowserPanel requests native close.
    window.webContents.send("minicode:menu:close-tab", {
      source, browserTab: { id: entry.id, conversationId: entry.conversationId },
    });
  } else if (action === "undo" || action === "redo") {
    contents[action]();
  } else if (action === "open-find") {
    emit(entry, "find-request");
  } else if (action === "find-next" || action === "find-previous") {
    emit(entry, "find-request", { findDirection: action === "find-next" ? "next" : "previous" });
  } else if (action === "zoom-in" || action === "zoom-out" || action === "reset-zoom") {
    // Installed Source Gr/Za steps through these percentages, including
    // non-standard current values, rather than adding a fixed delta.
    const levels = [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500];
    const current = Math.round(contents.getZoomFactor() * 100);
    const percent = action === "reset-zoom" ? 100
      : action === "zoom-in" ? levels.find(value => value > current) ?? 500
        : levels.findLast(value => value < current) ?? 25;
    contents.setZoomFactor(percent / 100);
    if (entry.commentMarkerContext) syncGuestCommentMarkers(entry);
    emit(entry, "zoom-changed", { zoomFactor: percent / 100, zoomPercent: percent });
  } else if (action === "back" || action === "forward") {
    if (!entry.agentControls.size) entry.manualNavigation = true;
    entry.visitSource = "other";
    const handled = navigateHistoryDirection(entry, action, { manualNavigation: true });
    handled.catch?.(error => appendDesktopLog(`[desktop] browser history navigation failed: ${error.message}`));
  } else if (action === "copy-url") {
    const currentUrl = typeof contents.getURL === "function" ? String(contents.getURL() || entry.url || "") : String(entry.url || "");
    if (!currentUrl) return false;
    clipboard?.writeText?.(currentUrl);
  } else {
    throw new Error(`Unsupported browser menu command: ${action}`);
  }
  return true;
}

const DESIGN_CSS_PROPERTIES = new Set([
  "display",
  "position",
  "top",
  "right",
  "bottom",
  "left",
  "zIndex",
  "flexDirection",
  "justifyContent",
  "alignItems",
  "flexWrap",
  "gridTemplateColumns",
  "gridTemplateRows",
  "width",
  "height",
  "minWidth",
  "maxWidth",
  "minHeight",
  "maxHeight",
  "boxSizing",
  "overflow",
  "overflowX",
  "overflowY",
  "margin",
  "marginTop",
  "marginRight",
  "marginBottom",
  "marginLeft",
  "padding",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "gap",
  "rowGap",
  "columnGap",
  "color",
  "backgroundColor",
  "background",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "lineHeight",
  "letterSpacing",
  "textAlign",
  "textDecoration",
  "textTransform",
  "border",
  "borderWidth",
  "borderStyle",
  "borderColor",
  "borderTop",
  "borderRight",
  "borderBottom",
  "borderLeft",
  "borderRadius",
  "borderTopLeftRadius",
  "borderTopRightRadius",
  "borderBottomRightRadius",
  "borderBottomLeftRadius",
  "boxShadow",
  "opacity",
  "transform",
  "cursor",
]);

function camelToKebabCss(prop) {
  return String(prop || "").replace(/[A-Z]/g, match => `-${match.toLowerCase()}`);
}

function serializeDesignOverlayState(entry) {
  const overlay = entry.designOverlay || { enabled: false, activeSelector: null, changesets: new Map() };
  const changesets = Array.from(overlay.changesets.values()).map(item => ({
    selector: item.selector,
    tagName: item.tagName || "",
    className: item.className || "",
    styles: { ...item.styles },
    updatedAt: item.updatedAt,
  }));
  const cssSummary = changesets
    .filter(item => Object.keys(item.styles).length > 0)
    .map(item => {
      const rules = Object.entries(item.styles)
        .map(([prop, val]) => `  ${camelToKebabCss(prop)}: ${val};`)
        .join("\n");
      return `${item.selector} {\n${rules}\n}`;
    })
    .join("\n\n");
  return {
    enabled: Boolean(overlay.enabled),
    activeSelector: overlay.activeSelector || null,
    changesets,
    count: changesets.length,
    cssSummary,
  };
}

function normalizeAnchorItem(anchor, fallbackIndex = 0) {
  if (!anchor || typeof anchor !== "object") return null;
  const selector = typeof anchor.selector === "string" ? anchor.selector.trim() : "";
  const text = typeof anchor.text === "string" ? anchor.text.trim().slice(0, 500) : "";
  const rect = anchor.rect && typeof anchor.rect === "object"
    ? {
        x: Number(anchor.rect.x) || 0,
        y: Number(anchor.rect.y) || 0,
        width: Math.max(0, Number(anchor.rect.width) || 0),
        height: Math.max(0, Number(anchor.rect.height) || 0),
      }
    : null;
  if (!selector && !rect && !text) return null;
  return {
    id: typeof anchor.id === "string" && anchor.id.trim() ? anchor.id.trim() : `anchor_${fallbackIndex}_${randomUUID().slice(0, 8)}`,
    selector,
    text,
    rect,
    ...(typeof anchor.tagName === "string" ? { tagName: anchor.tagName.slice(0, 64) } : {}),
    ...(Number.isFinite(anchor.pageScroll?.x) && Number.isFinite(anchor.pageScroll?.y)
      ? { pageScroll: { x: anchor.pageScroll.x, y: anchor.pageScroll.y } } : {}),
    ...(Number.isFinite(anchor.viewportPoint?.x) && Number.isFinite(anchor.viewportPoint?.y)
      ? { viewportPoint: { x: anchor.viewportPoint.x, y: anchor.viewportPoint.y } } : {}),
    ...(Number.isFinite(anchor.viewportSize?.width) && Number.isFinite(anchor.viewportSize?.height)
      && anchor.viewportSize.width > 0 && anchor.viewportSize.height > 0
      ? { viewportSize: { width: anchor.viewportSize.width, height: anchor.viewportSize.height } } : {}),
    source: anchor.source && typeof anchor.source === "object" ? { ...anchor.source } : undefined,
  };
}

function serializeCommentSession(sessionRecord) {
  if (!sessionRecord) return null;
  return {
    sessionId: sessionRecord.sessionId,
    ...commentAdjustments.describe(sessionRecord),
    ...(sessionRecord.editCommentId ? { editCommentId: sessionRecord.editCommentId, focusAnchorId: sessionRecord.focusAnchorId } : {}),
    url: sessionRecord.url,
    text: sessionRecord.text,
    primaryAnchor: sessionRecord.primaryAnchor,
    additionalAnchors: [...sessionRecord.additionalAnchors],
    anchors: [sessionRecord.primaryAnchor, ...sessionRecord.additionalAnchors].filter(Boolean),
    previewDataUrl: sessionRecord.previewDataUrl || null,
    previewWidth: sessionRecord.previewWidth || 0,
    previewHeight: sessionRecord.previewHeight || 0,
    createdAt: sessionRecord.createdAt,
    updatedAt: sessionRecord.updatedAt,
  };
}

function activeMarkerContext(entry) {
  const context = entry.commentMarkerContext;
  if (!context || context.ownershipVersion !== entry.ownershipVersion
    || context.navigationGeneration !== entry.navigationGeneration || context.documentVersion !== entry.documentVersion
    || entry.pendingTeardown || entry.deepLinkHandoff || (entry.annotationPicker && entry.commentOverlaySessions.size)
    || context.url !== entry.view.webContents.getURL()) return null;
  return context;
}

function syncAnnotationToolbar(entry) {
  if (entry.commentEditor?.active()) {
    annotationToolbars.sync(entry, entry.commentEditor);
    return;
  }
  entry.commentEditor = null;
  const marker = entry.commentMarkerContext;
  const controls = marker?.toolbar;
  const active = () => Boolean(controls && browserSettings.browserEnabled && views.get(entry.key) === entry
    && entry.commentMarkerContext === marker && activeMarkerContext(entry) === marker
    && !entry.awaitingHandoff && !entry.isSuspended && !entry.window.isDestroyed()
    && !entry.window.webContents.isDestroyed() && getWindowByInstanceId(entry.windowInstanceId) === entry.window
    && activeViewIds.get(entry.windowInstanceId) === entry.id);
  if (!controls || !entry.view?.webContents || entry.view.webContents.isDestroyed() || !active()) {
    annotationToolbars.dispose(entry);
    return;
  }
  const comments = Array.from(entry.savedComments.values()).filter(item =>
    item.annotationFlow === "batch" && item.url === marker.url);
  if (!comments.length) {
    annotationToolbars.dispose(entry);
    return;
  }
  annotationToolbars.sync(entry, {
    requestId: marker.requestId,
    active,
    showOriginal: held => commentAdjustments.showOriginal(entry, held),
    state: {
      count: comments.length,
      hasQueuedTweaks: comments.some(comment => !!comment.designChange),
      labels: controls.labels,
      markersVisible: !controls.hidden,
      canSubmit: controls.canSubmit === true,
      busy: controls.busy === true,
    },
    notify: toolbarAction => {
      if (!active() || !entry.presented || entry.pendingCommentSubmission) return;
      emit(entry, "annotation-toolbar", {
        markerRequestId: marker.requestId, toolbarAction,
        toolbarCommentIds: comments.map(comment => comment.id),
      });
    },
  });
}

// 49173 browser-page-preload.js 5038: each selected target has a marker,
// but a saved comment has one number, irrespective of the number of targets.
// The page receives only geometry and labels. Text and previews stay in the host.
function syncGuestCommentMarkers(entry) {
  commentPreviews.dispose(entry);
  syncAnnotationToolbar(entry);
  const contents = entry?.view?.webContents;
  if (!contents || contents.isDestroyed?.()) return;
  const context = activeMarkerContext(entry);
  const markers = [];
  if (context && !context.toolbar?.hidden) {
    const active = Array.from(entry.commentOverlaySessions.values()).find(item => item.url === context.url);
    let number = 0;
    const add = (item, id, draft) => {
      if (item.url !== context.url) return;
      const index = draft ? null : ++number;
      const label = draft ? context.draftLabel : context.label.replace("{commentNumber}", String(index));
      for (const anchor of [item.primaryAnchor, ...item.additionalAnchors]) {
        if (!anchor?.selector && !anchor?.rect) continue;
        markers.push({
          id, index, label, draft, selected: active?.editCommentId === id,
          anchorId: anchor.id, selector: anchor.selector, rect: anchor.rect,
          viewportPoint: anchor.viewportPoint, viewportSize: anchor.viewportSize, pageScroll: anchor.pageScroll,
        });
      }
    };
    for (const item of entry.savedComments.values()) add(item, item.id, false);
    if (active && !active.editCommentId) add(active, active.sessionId, true);
  }
  contents.send("minicode:browserAnnotation:command", {
    type: "set-state", markersVisible: markers.length > 0, markers, markerContext: context?.token,
    zoom: contents.getZoomFactor?.() || 1,
  });
}

function handleCommentMarker(entry, event, payload) {
  const contents = entry.view?.webContents;
  if (!contents || contents.isDestroyed?.() || contents !== event.sender || !contents.mainFrame
    || event.senderFrame !== contents.mainFrame || !entry.presented || entry.awaitingHandoff || entry.pendingCommentSubmission
    || !entry.window || getWindowByInstanceId(entry.windowInstanceId) !== entry.window
    || entry.window.isDestroyed() || entry.window.webContents.isDestroyed?.()
    || activeViewIds.get(entry.windowInstanceId) !== entry.id) return false;
  const context = activeMarkerContext(entry);
  if (!context || context.toolbar?.hidden || payload.documentUrl !== context.url || payload.markerContext !== context.token) return false;
  const comment = entry.savedComments.get(payload.id);
  const active = Array.from(entry.commentOverlaySessions.values()).find(item => item.url === context.url);
  const source = comment ?? (active?.sessionId === payload.id ? active : null);
  if (!source || source.url !== context.url || ![source.primaryAnchor, ...source.additionalAnchors]
    .some(item => item.id === payload.anchorId && (item.selector || item.rect))) return false;

  if (payload.type === "browser-sidebar-runtime-close-comment-preview") {
    commentPreviews.hide(entry, payload.anchorId);
    return true;
  }
  if (payload.type === "browser-sidebar-runtime-open-comment-preview") {
    if (active || !comment) return false;
    const owner = entry.window, { anchorId, point } = payload;
    void commentPreviews.show(entry, {
      anchorId, point, text: comment.text, dark: context.dark,
      live: () => views.get(entry.key) === entry && entry.window === owner && !owner.isDestroyed()
        && entry.view?.webContents === contents && !contents.isDestroyed() && entry.presented
        && activeViewIds.get(entry.windowInstanceId) === entry.id && getWindowByInstanceId(entry.windowInstanceId) === owner
        && activeMarkerContext(entry) === context && entry.savedComments.get(comment.id) === comment,
    });
    return true;
  }
  commentPreviews.dispose(entry);
  // A click while a draft exists only refocuses it. Start an editor for a
  // saved comment from the host copy, retaining the original until Save.
  const record = active ?? {
    sessionId: comment.id, editCommentId: comment.id, focusAnchorId: payload.anchorId,
    url: comment.url, text: comment.designChange?.comment ?? comment.text, primaryAnchor: comment.primaryAnchor,
    additionalAnchors: [...comment.additionalAnchors],
    previewDataUrl: comment.previewDataUrl, previewWidth: comment.previewWidth, previewHeight: comment.previewHeight,
    createdAt: comment.createdAt, updatedAt: comment.updatedAt,
  };
  if (!active) {
    commentAdjustments.resume(comment, record);
    entry.commentOverlaySessions.set(record.sessionId, record);
    syncGuestCommentMarkers(entry);
  }
  emit(entry, "comment-overlay-opened", {
    fromMarker: true, markerRequestId: context.requestId,
    commentOverlay: serializeCommentSession(record),
  });
  return true;
}

async function captureOverlayPreview(entry, rect, viewport) {
  const contents = entry.view.webContents;
  if (contents.isDestroyed?.()) return { previewDataUrl: null, width: 0, height: 0 };
  try {
    contents.send("minicode:browserAnnotation:command", { type: "prepare-comment-screenshot" });
    let image = await contents.capturePage();
    if (!image || image.isEmpty?.()) return { previewDataUrl: null, width: 0, height: 0 };
    if (rect && Number(rect.width) > 0 && Number(rect.height) > 0) {
      const size = image.getSize();
      // Opening the comment editor shortens the WebContentsView. A CSS pixel
      // still has the same scale on both axes, even if the height recorded at
      // selection time is obsolete or a retake has no viewport argument.
      const emulated = entry.aiViewport?.locked ? entry.aiViewport : entry.lastRequestedBounds?.payload?.viewport;
      const currentWidth = emulated?.width || entry.view.getBounds?.().width;
      const zoom = contents.getZoomFactor?.() || 1;
      const cssWidth = currentWidth > 0 ? currentWidth / zoom : Number(viewport?.width) || size.width;
      const scale = size.width / cssWidth;
      const pad = 12;
      const x = Math.max(0, Math.floor((rect.x - pad) * scale));
      const y = Math.max(0, Math.floor((rect.y - pad) * scale));
      const right = Math.min(size.width, Math.ceil((rect.x + rect.width + pad) * scale));
      const bottom = Math.min(size.height, Math.ceil((rect.y + rect.height + pad) * scale));
      if (!(right > x && bottom > y) || typeof image.crop !== "function") {
        return { previewDataUrl: null, width: 0, height: 0 };
      }
      image = image.crop({ x, y, width: right - x, height: bottom - y });
    }
    const finalSize = image.getSize();
    return {
      previewDataUrl: `data:image/png;base64,${image.toPNG().toString("base64")}`,
      width: finalSize.width,
      height: finalSize.height,
    };
  } finally {
    if (!contents.isDestroyed?.()) {
      contents.send("minicode:browserAnnotation:command", { type: "clear-comment-screenshot" });
    }
  }
}

// 49173 ep8H.F clears page annotations when their attachments are removed.
// A source chip can only release its own saved batch comment. This direction
// never returns another window's snapshots, draft text or capture data.
function removeLinkedComment(payload, ownsDetachedPage) {
  const sourceId = payload.window_instance_id;
  const source = requireWindow(sourceId);
  const owner = conversationIdFrom(payload);
  if (!payload.id || !payload.commentId || !payload.expectedUrl || typeof payload.text !== "string") return;
  const matching = Array.from(views.values()).filter(entry =>
    entry.id === payload.id && entry.conversationId === owner
    && ((entry.windowInstanceId === sourceId && entry.window === source)
      || (entry.transferredFromWindowInstanceId === sourceId && ownsDetachedPage?.(entry.window))));
  if (matching.length !== 1) return;
  const [entry] = matching;
  const contents = entry.view?.webContents;
  const saved = entry.savedComments.get(payload.commentId);
  if (saved?.annotationFlow !== "batch" || saved.url !== payload.expectedUrl || saved.text !== payload.text
    || !contents || contents.isDestroyed() || contents.getURL() !== saved.url
    || entry.deepLinkHandoff || entry.pendingTeardown || entry.pendingCommentSubmission
    || entry.window.isDestroyed() || getWindowByInstanceId(entry.windowInstanceId) !== entry.window) return;
  entry.savedComments.delete(saved.id);
  // Keep an in-progress edit as an unsaved draft. In particular, do not
  // replace a detached editor's more recent text with the removed chip's.
  const editing = entry.commentOverlaySessions.get(saved.id);
  commentAdjustments.unlink(entry, saved, editing);
  if (editing?.editCommentId === saved.id) delete editing.editCommentId;
  syncGuestCommentMarkers(entry);
  emit(entry, "comment-overlay-deleted", { commentId: saved.id, comments: Array.from(entry.savedComments.values()) });
}

async function commentOverlay(payload = {}, sendToSource, ownsDetachedPage) {
  if (payload.action === "remove-linked") {
    removeLinkedComment(payload, ownsDetachedPage);
    return { ok: true };
  }
  const entry = selectEntry(payload.id, conversationIdFrom(payload), payload.window_instance_id);
  const contents = entry.view.webContents;
  if (!contents || contents.isDestroyed?.()) {
    return { ok: false, destroyed: true };
  }
  // The renderer may still be showing the previous document while the
  // navigation or window transfer event is queued. Never create an anchor
  // or return a preview from the page that replaced the selected one.
  const { key, ownershipVersion, navigationGeneration, documentVersion } = entry;
  const stale = () => contents.isDestroyed?.() || views.get(key) !== entry || entry.view?.webContents !== contents
    || entry.ownershipVersion !== ownershipVersion || entry.navigationGeneration !== navigationGeneration
    || entry.documentVersion !== documentVersion || entry.deepLinkHandoff || entry.pendingTeardown
    || (payload.navigationGeneration !== undefined && payload.navigationGeneration !== entry.navigationGeneration)
    || (payload.expectedUrl !== undefined && payload.expectedUrl !== contents.getURL());
  const staleResult = () => ({ ok: false, stale: true, navigationGeneration: entry.navigationGeneration });
  if (stale()) return staleResult();
  const action = String(payload.action || "").trim().toLowerCase();

  if (action === "update-toolbar") {
    const marker = entry.commentMarkerContext;
    if (!marker?.toolbar || marker.requestId !== payload.requestId || marker.url !== payload.expectedUrl) return staleResult();
    const changed = marker.toolbar.hidden !== (payload.hidden === true);
    marker.toolbar.hidden = payload.hidden === true;
    marker.toolbar.canSubmit = payload.canSubmit === true;
    marker.toolbar.busy = payload.busy === true;
    if (changed) syncGuestCommentMarkers(entry);
    else syncAnnotationToolbar(entry);
    return { ok: true };
  }

  if (action === "set-markers") {
    if (!payload.requestId || typeof payload.requestId !== "string") return staleResult();
    if (payload.visible === true) {
      if (payload.expectedUrl !== contents.getURL() || activeViewIds.get(entry.windowInstanceId) !== entry.id) return staleResult();
      entry.commentMarkerContext = {
        url: contents.getURL(), navigationGeneration, ownershipVersion, documentVersion,
        token: randomUUID(), requestId: payload.requestId, dark: payload.theme === "dark",
        label: String(payload.markerLabel || "Browser comment {commentNumber}").slice(0, 128),
        draftLabel: String(payload.draftMarkerLabel || "Focus unsaved browser comment").slice(0, 128),
        toolbar: payload.toolbarLabels ? {
          labels: payload.toolbarLabels, hidden: payload.hidden === true, canSubmit: false, busy: false,
        } : null,
      };
    } else {
      if (entry.commentMarkerContext?.requestId !== payload.requestId) return staleResult();
      entry.commentMarkerContext = null;
    }
    syncGuestCommentMarkers(entry);
    return { ok: true };
  }

  if (action === "list") {
    return {
      sessions: Array.from(entry.commentOverlaySessions.values()).map(serializeCommentSession),
      comments: Array.from(entry.savedComments.values()),
    };
  }

  if (action === "open" || action === "prepare") {
    const primaryAnchor = normalizeAnchorItem(payload.primaryAnchor ?? payload.anchor, 0);
    if (!primaryAnchor) throw new Error("A primary anchor is required to open a comment overlay.");
    const additionalAnchors = Array.isArray(payload.additionalAnchors)
      ? payload.additionalAnchors.map((item, idx) => normalizeAnchorItem(item, idx + 1)).filter(Boolean)
      : [];
    const sessionId = typeof payload.sessionId === "string" && payload.sessionId.trim()
      ? payload.sessionId.trim()
      : `comment_${randomUUID().slice(0, 12)}`;
    const now = Date.now();
    let preview = { previewDataUrl: payload.previewDataUrl || null, width: 0, height: 0 };
    if (payload.capturePreview !== false && !preview.previewDataUrl) {
      preview = await captureOverlayPreview(entry, primaryAnchor.rect, payload.viewport);
    }
    if (stale()) return staleResult();
    const record = {
      sessionId,
      url: contents.getURL() || entry.url || "",
      text: typeof payload.text === "string" ? payload.text : "",
      primaryAnchor,
      additionalAnchors,
      previewDataUrl: preview.previewDataUrl,
      previewWidth: preview.width,
      previewHeight: preview.height,
      createdAt: now,
      updatedAt: now,
    };
    if (entry.savedComments.has(sessionId) || entry.commentOverlaySessions.has(sessionId)) return staleResult();
    commentAdjustments.bind(entry, record);
    entry.commentOverlaySessions.set(sessionId, record);
    if (entry.commentMarkerContext) syncGuestCommentMarkers(entry);
    const serialized = serializeCommentSession(record);
    emit(entry, "comment-overlay-opened", { commentOverlay: serialized });
    return serialized;
  }

  if (action === "hover-anchor") {
    const anchor = payload.anchor ? normalizeAnchorItem(payload.anchor, 0) : null;
    if (anchor) {
      contents.send("minicode:browserAnnotation:command", {
        type: "highlight-anchor",
        selector: anchor.selector,
        rect: anchor.rect,
      });
      return { highlighted: true, selector: anchor.selector };
    }
    contents.send("minicode:browserAnnotation:command", { type: "clear-highlight" });
    return { highlighted: false };
  }

  if (action === "clear-highlight") {
    contents.send("minicode:browserAnnotation:command", { type: "clear-highlight" });
    return { highlighted: false };
  }

  if (entry.pendingCommentSubmission && action !== "cancel" && action !== "close") {
    return { ok: false, pending: true };
  }

  // Only the main process can supply this callback. Retain a detached
  // editor until the originating renderer claims the exact page and note.
  const handoff = async (comment, mode, current) => {
    if (typeof sendToSource !== "function") return { routedToSource: false, comment };
    const pending = {};
    entry.pendingCommentSubmission = pending;
    try {
      const routed = await sendToSource({
        id: entry.id, conversationId: entry.conversationId, comment, mode,
        transferredFrom: entry.transferredFromWindowInstanceId,
        active: () => !stale() && current() && comment.url === contents.getURL(),
      });
      return routed ? { routedToSource: true } : { ok: false, sourceUnavailable: true };
    } finally {
      if (entry.pendingCommentSubmission === pending) delete entry.pendingCommentSubmission;
    }
  };

  if (action === "attach") {
    const comment = entry.savedComments.get(payload.commentId);
    if (!comment || comment.url !== contents.getURL()) return staleResult();
    return handoff(comment, "attach", () => entry.savedComments.get(comment.id) === comment);
  }

  if (action === "delete-comment") {
    const commentId = String(payload.commentId || payload.sessionId || "").trim();
    const saved = entry.savedComments.get(commentId);
    const batch = saved?.annotationFlow === "batch";
    if (payload.requestId && (entry.commentMarkerContext?.requestId !== payload.requestId || !batch)) return staleResult();
    let result;
    if (batch && sendToSource) {
      result = await handoff(saved, "remove", () => entry.savedComments.get(commentId) === saved);
      if (!result.routedToSource) return result;
    }
    const deleted = entry.savedComments.delete(commentId);
    if (deleted) {
      commentAdjustments.release(entry, saved);
      if (entry.commentOverlaySessions.get(commentId)?.editCommentId === commentId) {
        entry.commentOverlaySessions.delete(commentId);
        emit(entry, "comment-overlay-closed", { sessionId: commentId });
      }
      syncGuestCommentMarkers(entry);
      emit(entry, "comment-overlay-deleted", { commentId, comments: Array.from(entry.savedComments.values()) });
    }
    return { deleted, comments: Array.from(entry.savedComments.values()), ...result,
      ...(batch && !sendToSource ? { comment: { ...saved, previewDataUrl: null } } : {}) };
  }

  const sessionId = String(payload.sessionId || "").trim();
  const sessionRecord = entry.commentOverlaySessions.get(sessionId);
  if (action === "update-editor" && payload.visible === false && !sessionRecord) return staleResult();
  if (!sessionRecord) throw new Error(`Comment overlay session not found: ${sessionId || "(empty)"}`);

  if (action === "update-editor") {
    const { requestId, editor } = payload;
    if (!requestId || typeof requestId !== "string" || payload.expectedUrl !== sessionRecord.url
      || payload.navigationGeneration !== navigationGeneration) return staleResult();
    if (payload.visible === false) {
      if (entry.commentEditor?.requestId !== requestId || entry.commentEditor.sessionId !== sessionId) return staleResult();
      entry.commentEditor = null;
      syncAnnotationToolbar(entry);
      return { ok: true };
    }
    // Only an inspected, currently selected element may acquire a live editor.
    // No selector or guest-supplied action is resolved in the local surface.
    const active = () => !stale() && browserSettings.browserEnabled && !entry.isSuspended && !entry.awaitingHandoff
      && !entry.window.isDestroyed() && !entry.window.webContents.isDestroyed()
      && getWindowByInstanceId(entry.windowInstanceId) === entry.window
      && activeViewIds.get(entry.windowInstanceId) === entry.id
      && entry.commentOverlaySessions.get(sessionId) === sessionRecord
      && !sessionRecord.additionalAnchors.length && !!commentAdjustments.describe(sessionRecord).adjustments;
    if (payload.visible !== true || !active() || !Array.isArray(editor?.adjusting?.declarations)
      || !!editor.editing !== !!sessionRecord.editCommentId) return staleResult();
    entry.commentEditor = {
      editor: true, sessionId, requestId, active, state: editor,
      notify: editorControl => {
        if (!active() || entry.commentEditor?.requestId !== requestId) return;
        if (editorControl.action === "unavailable") entry.commentEditor = null;
        emit(entry, "annotation-toolbar", { sessionId, requestId, editorControl });
      },
    };
    syncAnnotationToolbar(entry);
    return { ok: !!entry.commentEditor };
  }

  if (sessionRecord.editCommentId && (action === "submit-direct" || payload.submitDirectly
    || action === "add-anchor" || action === "remove-anchor")) return staleResult();

  if (action === "add-anchor") {
    const anchor = normalizeAnchorItem(payload.anchor, sessionRecord.additionalAnchors.length + 1);
    if (!anchor) throw new Error("Valid anchor is required.");
    const exists = anchor.id === sessionRecord.primaryAnchor?.id
      || sessionRecord.primaryAnchor?.selector && anchor.selector === sessionRecord.primaryAnchor.selector
      || sessionRecord.additionalAnchors.some(item => item.id === anchor.id || (anchor.selector && item.selector === anchor.selector));
    if (!exists) {
      commentAdjustments.release(entry, sessionRecord);
      sessionRecord.additionalAnchors.push(anchor);
      sessionRecord.updatedAt = Date.now();
      if (entry.commentMarkerContext) syncGuestCommentMarkers(entry);
    }
    const serialized = serializeCommentSession(sessionRecord);
    emit(entry, "comment-overlay-updated", { commentOverlay: serialized });
    return serialized;
  }

  if (action === "remove-anchor") {
    const targetId = String(payload.anchorId || "").trim();
    const targetSelector = typeof payload.selector === "string" ? payload.selector.trim() : "";
    const before = sessionRecord.additionalAnchors.length;
    const matches = item => targetId ? item.id === targetId : targetSelector && item.selector === targetSelector;
    if (before && matches(sessionRecord.primaryAnchor)) {
      // The first chip is removable too. A preview of the old primary must
      // not travel with the promoted element, even after saving or reopening.
      sessionRecord.primaryAnchor = sessionRecord.additionalAnchors.shift();
      sessionRecord.previewDataUrl = null;
      sessionRecord.previewWidth = sessionRecord.previewHeight = 0;
    } else {
      sessionRecord.additionalAnchors = sessionRecord.additionalAnchors.filter(item => !matches(item));
    }
    if (sessionRecord.additionalAnchors.length !== before) {
      sessionRecord.updatedAt = Date.now();
      if (entry.commentMarkerContext) syncGuestCommentMarkers(entry);
    }
    const serialized = serializeCommentSession(sessionRecord);
    emit(entry, "comment-overlay-updated", { commentOverlay: serialized });
    return serialized;
  }

  if (action === "update-text") {
    sessionRecord.text = typeof payload.text === "string" ? payload.text : "";
    sessionRecord.updatedAt = Date.now();
    return serializeCommentSession(sessionRecord);
  }

  if (action === "capture-preview") {
    const { primaryAnchor } = sessionRecord;
    const preview = await captureOverlayPreview(entry, payload.rect || primaryAnchor?.rect, payload.viewport);
    if (stale() || entry.commentOverlaySessions.get(sessionId) !== sessionRecord
      || sessionRecord.primaryAnchor !== primaryAnchor) return staleResult();
    sessionRecord.previewDataUrl = preview.previewDataUrl;
    sessionRecord.previewWidth = preview.width;
    sessionRecord.previewHeight = preview.height;
    sessionRecord.updatedAt = Date.now();
    return serializeCommentSession(sessionRecord);
  }

  if (action === "save" || action === "submit" || action === "submit-direct") {
    if (!commentAdjustments.ready(sessionRecord, payload)) return staleResult();
    const nextText = typeof payload.text === "string" ? payload.text : sessionRecord.text;
    sessionRecord.text = nextText;
    sessionRecord.updatedAt = Date.now();
    const submitDirectly = action === "submit-direct" || payload.submitDirectly === true;
    const batch = !submitDirectly && (payload.annotationFlow === "batch"
      || entry.savedComments.get(sessionRecord.editCommentId)?.annotationFlow === "batch");
    const comment = {
      ...(batch ? { annotationFlow: "batch" } : {}),
      id: sessionRecord.sessionId,
      url: sessionRecord.url,
      text: sessionRecord.text,
      ...commentAdjustments.prepare(sessionRecord, nextText),
      primaryAnchor: sessionRecord.primaryAnchor,
      additionalAnchors: [...sessionRecord.additionalAnchors],
      anchors: [sessionRecord.primaryAnchor, ...sessionRecord.additionalAnchors].filter(Boolean),
      previewDataUrl: sessionRecord.previewDataUrl || null,
      previewWidth: sessionRecord.previewWidth || 0,
      previewHeight: sessionRecord.previewHeight || 0,
      createdAt: sessionRecord.createdAt,
      updatedAt: sessionRecord.updatedAt,
      submitDirectly,
    };
    let result;
    if ((submitDirectly || batch) && sendToSource) {
      result = await handoff(comment, batch ? "sync" : "send", () => entry.commentOverlaySessions.get(sessionId) === sessionRecord
        && sessionRecord.text === nextText && commentAdjustments.ready(sessionRecord, payload));
      if (!result.routedToSource) return result;
    }
    if (!contents.isDestroyed?.()) {
      contents.send("minicode:browserAnnotation:command", { type: "clear-highlight" });
    }
    entry.commentOverlaySessions.delete(sessionId);
    commentAdjustments.commit(entry, sessionRecord, submitDirectly ? null : comment);
    if (submitDirectly) {
      if (entry.commentEditor || entry.commentMarkerContext) syncGuestCommentMarkers(entry);
      emit(entry, "comment-overlay-direct-submit", { comment });
      return { submittedDirectly: true, comment, ...result, comments: Array.from(entry.savedComments.values()) };
    }
    entry.savedComments.set(comment.id, comment);
    syncGuestCommentMarkers(entry);
    const comments = Array.from(entry.savedComments.values());
    emit(entry, "comment-overlay-saved", { comment, comments });
    return { saved: true, submittedDirectly: false, comment, comments, ...result };
  }

  if (action === "close" || action === "cancel") {
    if (!contents.isDestroyed?.()) {
      contents.send("minicode:browserAnnotation:command", { type: "clear-highlight" });
    }
    entry.commentOverlaySessions.delete(sessionId);
    commentAdjustments.release(entry, sessionRecord, true);
    if (entry.commentEditor || entry.commentMarkerContext) syncGuestCommentMarkers(entry);
    emit(entry, "comment-overlay-closed", { sessionId });
    return { closed: true, sessionId };
  }

  throw new Error(`Unsupported comment overlay action: ${action}`);
}

async function designOverlay(payload = {}) {
  const entry = selectEntry(payload.id, conversationIdFrom(payload), payload.window_instance_id);
  const contents = entry.view.webContents;
  if (!contents || contents.isDestroyed?.()) {
    return { ok: false, destroyed: true };
  }
  const action = String(payload.action || "").trim().toLowerCase();

  if (action === "inspect-comment" || action === "preview-comment") {
    const { key, ownershipVersion, navigationGeneration, documentVersion, navigationVersion } = entry;
    const session = entry.commentOverlaySessions.get(payload.sessionId);
    const current = () => browserSettings.browserEnabled && views.get(key) === entry
      && entry.ownershipVersion === ownershipVersion && entry.navigationGeneration === navigationGeneration
      && entry.documentVersion === documentVersion && entry.navigationVersion === navigationVersion
      && payload.navigationGeneration === navigationGeneration && !entry.pendingTeardown && !entry.pendingCommentSubmission
      && !entry.deepLinkHandoff && !entry.awaitingHandoff && !entry.isSuspended
      && entry.view?.webContents === contents && !contents.isDestroyed() && contents.getURL() === payload.expectedUrl
      && session?.url === payload.expectedUrl && entry.commentOverlaySessions.get(payload.sessionId) === session
      && !entry.window.isDestroyed() && getWindowByInstanceId(entry.windowInstanceId) === entry.window
      && activeViewIds.get(entry.windowInstanceId) === entry.id;
    if (!session || !current()) return { ok: false, stale: true };
    const adjustments = await commentAdjustments.update(entry, session, payload, current);
    return adjustments ? { ok: true, adjustments } : { ok: false, stale: true };
  }

  if (action === "list" || action === "get-state" || action === "export-css") {
    return serializeDesignOverlayState(entry);
  }

  if (action === "set-enabled") {
    const enabled = Boolean(payload.enabled);
    entry.designOverlay.enabled = enabled;
    if (!contents.isDestroyed?.()) {
      contents.send("minicode:browserAnnotation:command", {
        type: "set-state",
        mode: enabled ? "design" : "idle",
      });
    }
    const state = serializeDesignOverlayState(entry);
    emit(entry, "design-overlay-changed", { designOverlay: state });
    return state;
  }

  if (action === "select" || action === "inspect") {
    const startGen = entry.navigationGeneration;
    const inspected = await runPageCommand({ ...payload, action: "design-inspect" });
    if (contents.isDestroyed?.() || entry.navigationGeneration !== startGen) {
      return { ok: false, stale: true, designOverlay: serializeDesignOverlayState(entry) };
    }
    if (inspected?.found) {
      entry.designOverlay.activeSelector = inspected.selector;
    }
    return {
      inspected,
      designOverlay: serializeDesignOverlayState(entry),
    };
  }

  if (action === "upsert" || action === "apply") {
    const startGen = entry.navigationGeneration;
    const result = await runPageCommand({ ...payload, action: "design-apply" });
    if (contents.isDestroyed?.() || entry.navigationGeneration !== startGen) {
      return { ok: false, stale: true, designOverlay: serializeDesignOverlayState(entry) };
    }
    const state = serializeDesignOverlayState(entry);
    emit(entry, "design-overlay-changed", { designOverlay: state });
    return {
      ...result,
      designOverlay: state,
    };
  }

  if (action === "delete" || action === "reset-selector") {
    const selector = typeof payload.selector === "string" ? payload.selector.trim() : "";
    if (!selector) throw new Error("selector is required");
    const result = await runPageCommand({ ...payload, action: "design-reset", selector });
    entry.designOverlay.changesets.delete(selector);
    if (entry.designOverlay.activeSelector === selector) entry.designOverlay.activeSelector = null;
    const state = serializeDesignOverlayState(entry);
    emit(entry, "design-overlay-changed", { designOverlay: state });
    return { ...result, designOverlay: state };
  }

  if (action === "clear" || action === "reset-all") {
    const result = await runPageCommand({ ...payload, action: "design-reset", selector: "" });
    entry.designOverlay.changesets.clear();
    entry.designOverlay.activeSelector = null;
    const state = serializeDesignOverlayState(entry);
    emit(entry, "design-overlay-changed", { designOverlay: state });
    return { ...result, designOverlay: state };
  }

  throw new Error(`Unsupported design overlay action: ${action}`);
}

async function recover(payload = {}) {
  const entry = selectEntry(payload.id, conversationIdFrom(payload), payload.window_instance_id);
  const contents = entry.view.webContents;
  if (!contents || contents.isDestroyed?.()) {
    return { ok: false, reason: "destroyed" };
  }
  const expectedGen = payload.navigationGeneration !== undefined
    ? Number(payload.navigationGeneration)
    : null;
  if (expectedGen !== null && Number.isFinite(expectedGen) && expectedGen !== entry.navigationGeneration) {
    return { ok: false, reason: "stale_generation", navigationGeneration: entry.navigationGeneration };
  }
  const explicitUrl = typeof payload.url === "string" && payload.url.trim() ? payload.url.trim() : "";
  const failedUrl = entry.loadError?.validatedURL || entry.crashed?.url || "";
  const currentUrl = contents.getURL?.() || "";
  const targetUrl = explicitUrl || failedUrl || currentUrl || entry.url || "";
  const beforeGen = entry.navigationGeneration;
  entry.loadError = null;
  entry.unresponsive = false;
  entry.crashed = null;
  entry.lastFailedNavigationGeneration = -1;
  entry.manualNavigation = true;
  // W10DW3-04: When retrying a failed navigation or crashed URL that differs from
  // the currently displayed page (or when sitting on about:blank / chrome-error://),
  // load the actual failed URL instead of blindly reloading the previous page.
  const mustLoadUrl = Boolean(
    targetUrl
    && targetUrl !== "about:blank"
    && (
      explicitUrl
      || (failedUrl && failedUrl !== currentUrl)
      || !currentUrl
      || currentUrl === "about:blank"
      || currentUrl.startsWith("chrome-error://")
    ),
  );
  if (mustLoadUrl) {
    const decision = assessNavigationTarget(targetUrl, entry.conversationId, entry, { manualNavigation: true });
    if (!decision.allowed) throw new Error(decision.reason || "Blocked unsafe recovery URL.");
    await contents.loadURL(targetUrl);
    if (contents.isDestroyed?.() || views.get(entry.key) !== entry) {
      return { ok: false, reason: "destroyed" };
    }
    // If a newer navigation superseded this recovery while loadURL was in flight,
    // do not emit a stale "recovered" event.
    if (entry.navigationGeneration > beforeGen + 1) {
      return { ok: false, reason: "superseded", navigationGeneration: entry.navigationGeneration };
    }
  } else {
    contents.reload();
  }
  emit(entry, "recovered", { navigationGeneration: entry.navigationGeneration, recoveredUrl: targetUrl });
  return { ok: true, recoveredUrl: targetUrl, target: targetState(entry) };
}

function sanitizeDesignCssValue(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length > 256) return null;
  if (/(?:url\s*\(|expression\s*\(|@import|javascript:|[;{}])/i.test(trimmed)) return null;
  return trimmed;
}

async function runPageCommand(payload = {}) {
  // Codex 26.1209.22210 browserHost.setAudioMuted: address one live page, then sync its native state.
  if (payload.action === "set-audio-muted") {
    const id = assertViewId(payload.id);
    if (typeof payload.muted !== "boolean") throw new Error("muted must be a boolean.");
    const entry = selectEntry(id, conversationIdFrom(payload), payload.window_instance_id);
    applyAudioPolicy(entry, payload.muted);
    return { audioMuted: entry.view.webContents.isAudioMuted() };
  }
  const entry = selectEntry(payload.id, conversationIdFrom(payload), payload.window_instance_id);
  const contents = entry.view.webContents;
  if (payload.action === "find") {
    if (!payload.text) { contents.stopFindInPage("clearSelection"); return { matches: 0 }; }
    return { requestId: contents.findInPage(payload.text, { forward: payload.forward !== false, findNext: Boolean(payload.findNext) }) };
  }
  if (payload.action === "zoom") {
    if (payload.zoomFactor !== undefined) {
      if (!Number.isFinite(payload.zoomFactor) || payload.zoomFactor < .25 || payload.zoomFactor > 5) throw new Error("zoomFactor must be between .25 and 5");
      contents.setZoomFactor(payload.zoomFactor);
      if (entry.commentMarkerContext) syncGuestCommentMarkers(entry);
      const zoomPercent = Math.round(payload.zoomFactor * 100);
      emit(entry, "zoom-changed", { zoomFactor: payload.zoomFactor, zoomPercent, ...(payload.showBanner === false && { showBanner: false }) });
    }
    const zoomFactor = contents.getZoomFactor();
    return { zoomFactor, zoomPercent: Math.round(zoomFactor * 100) };
  }
  if (payload.action === "site-info") {
    const url = new URL(contents.getURL());
    const cookies = await contents.session.cookies.get({ url: url.href });
    return { origin: url.origin, hostname: url.hostname, secure: url.protocol === "https:", cookieCount: cookies.length };
  }
  if (payload.action === "print") {
    return new Promise((resolve, reject) => contents.print({}, (success, reason) => success ? resolve({ success }) : reject(new Error(reason))));
  }
  if (payload.action === "copy-screenshot") {
    try {
      let image = await contents.capturePage();
      if (!image || image.isEmpty?.()) throw new Error("Captured screenshot is empty.");
      if (payload.rect && Number(payload.rect.width) > 0 && Number(payload.rect.height) > 0) {
        const size = image.getSize();
        const vpW = Number(payload.viewport?.width) > 0 ? Number(payload.viewport.width) : size.width;
        const vpH = Number(payload.viewport?.height) > 0 ? Number(payload.viewport.height) : size.height;
        const x = Math.max(0, Math.floor(payload.rect.x * size.width / vpW));
        const y = Math.max(0, Math.floor(payload.rect.y * size.height / vpH));
        const right = Math.min(size.width, Math.ceil((payload.rect.x + payload.rect.width) * size.width / vpW));
        const bottom = Math.min(size.height, Math.ceil((payload.rect.y + payload.rect.height) * size.height / vpH));
        if (right > x && bottom > y && typeof image.crop === "function") {
          image = image.crop({ x, y, width: right - x, height: bottom - y });
        }
      }
      if (!clipboard || typeof clipboard.writeImage !== "function") {
        throw new Error("Clipboard image API is unavailable.");
      }
      clipboard.writeImage(image);
      const { width, height } = image.getSize();
      emit(entry, "screenshot-copied", { width, height, url: contents.getURL() || entry.url || "" });
      return { copied: true, width, height };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit(entry, "screenshot-copy-failed", { error: message });
      return { copied: false, error: message };
    }
  }
  if (payload.action === "recover") {
    return recover(payload);
  }
  if (payload.action === "devtools") {
    const opened = Boolean(contents.isDevToolsOpened());
    if (payload.toggle !== true && typeof payload.open !== "boolean") {
      return { devToolsOpened: opened };
    }
    const shouldOpen = typeof payload.open === "boolean" ? payload.open : !opened;
    if (!shouldOpen) {
      if (opened) contents.closeDevTools();
      return { devToolsOpened: Boolean(contents.isDevToolsOpened()) };
    }
    if (!opened) {
      if (entry.browserDebugger || contents.debugger?.isAttached?.()) {
        throw new Error("The original browser page debugger is owned by another consumer.");
      }
      contents.openDevTools({ mode: "detach" });
    }
    return { devToolsOpened: Boolean(contents.isDevToolsOpened()) };
  }
  if (payload.action === "design-inspect") {
    const selector = typeof payload.selector === "string" ? payload.selector.trim() : "";
    if (!selector) throw new Error("selector is required");
    const propsJson = JSON.stringify(Array.from(DESIGN_CSS_PROPERTIES));
    return evaluateInEntry(entry, `(() => {
      const el = document.querySelector(${scriptValue(selector)});
      if (!el) return { found: false, selector: ${scriptValue(selector)} };
      const props = ${propsJson};
      const cs = window.getComputedStyle(el);
      const computed = {};
      const inline = {};
      for (const prop of props) {
        computed[prop] = cs[prop] ?? "";
        inline[prop] = el.style[prop] ?? "";
      }
      const px = (val) => {
        const n = parseFloat(val);
        return Number.isFinite(n) ? n : 0;
      };
      const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
      const boxModel = {
        margin: { top: px(cs.marginTop), right: px(cs.marginRight), bottom: px(cs.marginBottom), left: px(cs.marginLeft) },
        border: { top: px(cs.borderTopWidth), right: px(cs.borderRightWidth), bottom: px(cs.borderBottomWidth), left: px(cs.borderLeftWidth) },
        padding: { top: px(cs.paddingTop), right: px(cs.paddingRight), bottom: px(cs.paddingBottom), left: px(cs.paddingLeft) },
        content: {
          width: Math.max(0, (rect.width || 0) - px(cs.paddingLeft) - px(cs.paddingRight) - px(cs.borderLeftWidth) - px(cs.borderRightWidth)),
          height: Math.max(0, (rect.height || 0) - px(cs.paddingTop) - px(cs.paddingBottom) - px(cs.borderTopWidth) - px(cs.borderBottomWidth)),
        },
        rect: { x: rect.x || 0, y: rect.y || 0, width: rect.width || 0, height: rect.height || 0 },
      };
      return {
        found: true,
        selector: ${scriptValue(selector)},
        tagName: el.tagName ? el.tagName.toLowerCase() : "",
        className: typeof el.className === "string" ? el.className : "",
        computed,
        inline,
        boxModel,
      };
    })()`);
  }
  if (payload.action === "design-apply") {
    const selector = typeof payload.selector === "string" ? payload.selector.trim() : "";
    if (!selector) throw new Error("selector is required");
    if (!payload.styles || typeof payload.styles !== "object" || Array.isArray(payload.styles)) {
      throw new Error("styles object is required");
    }
    const applied = {};
    for (const [prop, rawVal] of Object.entries(payload.styles)) {
      if (!DESIGN_CSS_PROPERTIES.has(prop)) continue;
      const safeVal = sanitizeDesignCssValue(rawVal);
      if (safeVal === null) continue;
      applied[prop] = safeVal;
    }
    const result = await evaluateInEntry(entry, `(() => {
      const el = document.querySelector(${scriptValue(selector)});
      if (!el) return { found: false, selector: ${scriptValue(selector)}, applied: {} };
      if (el.getAttribute("data-mc-design-orig-style") === null) {
        el.setAttribute("data-mc-design-orig-style", el.getAttribute("style") ?? "");
      }
      const next = ${JSON.stringify(applied)};
      for (const [prop, val] of Object.entries(next)) {
        el.style[prop] = val;
      }
      return {
        found: true,
        selector: ${scriptValue(selector)},
        tagName: el.tagName ? el.tagName.toLowerCase() : "",
        className: typeof el.className === "string" ? el.className : "",
        applied: next,
      };
    })()`);
    if (result?.found && Object.keys(applied).length > 0 && entry.designOverlay?.changesets instanceof Map) {
      const existing = entry.designOverlay.changesets.get(selector);
      entry.designOverlay.changesets.set(selector, {
        selector,
        tagName: result.tagName || existing?.tagName || "",
        className: result.className || existing?.className || "",
        styles: { ...(existing?.styles || {}), ...applied },
        updatedAt: Date.now(),
      });
      entry.designOverlay.activeSelector = selector;
    }
    return result;
  }
  if (payload.action === "design-reset") {
    const selector = typeof payload.selector === "string" ? payload.selector.trim() : "";
    if (selector) {
      const res = await evaluateInEntry(entry, `(() => {
        const el = document.querySelector(${scriptValue(selector)});
        if (!el || el.getAttribute("data-mc-design-orig-style") === null) return { resetCount: 0 };
        const orig = el.getAttribute("data-mc-design-orig-style") || "";
        if (orig) el.setAttribute("style", orig);
        else el.removeAttribute("style");
        el.removeAttribute("data-mc-design-orig-style");
        return { resetCount: 1 };
      })()`);
      entry.designOverlay?.changesets?.delete(selector);
      if (entry.designOverlay?.activeSelector === selector) entry.designOverlay.activeSelector = null;
      return res;
    }
    const res = await evaluateInEntry(entry, `(() => {
      const nodes = Array.from(document.querySelectorAll("[data-mc-design-orig-style]"));
      for (const el of nodes) {
        const orig = el.getAttribute("data-mc-design-orig-style") || "";
        if (orig) el.setAttribute("style", orig);
        else el.removeAttribute("style");
        el.removeAttribute("data-mc-design-orig-style");
      }
      return { resetCount: nodes.length };
    })()`);
    entry.designOverlay?.changesets?.clear();
    if (entry.designOverlay) entry.designOverlay.activeSelector = null;
    return res;
  }
  if (typeof payload.action === "string" && payload.action.startsWith("comment-overlay-")) {
    return commentOverlay({ ...payload, action: payload.action.slice("comment-overlay-".length) });
  }
  if (typeof payload.action === "string" && payload.action.startsWith("design-overlay-")) {
    return designOverlay({ ...payload, action: payload.action.slice("design-overlay-".length) });
  }
  if (payload.action === "annotation-set-state") {
    contents.send("minicode:browserAnnotation:command", {
      type: "set-state",
      ...(payload.mode !== undefined ? { mode: payload.mode } : {}),
      ...(payload.markersVisible !== undefined ? { markersVisible: Boolean(payload.markersVisible) } : {}),
      ...(Array.isArray(payload.markers) ? { markers: payload.markers } : {}),
    });
    return { ok: true };
  }
  if (payload.action === "annotation-prepare-screenshot") {
    contents.send("minicode:browserAnnotation:command", {
      type: "prepare-comment-screenshot",
      requestId: payload.requestId || null,
    });
    return { ok: true };
  }
  if (payload.action === "annotation-clear-screenshot") {
    contents.send("minicode:browserAnnotation:command", { type: "clear-comment-screenshot" });
    return { ok: true };
  }
  if (payload.action === "annotation-capture-selection") {
    contents.send("minicode:browserAnnotation:command", {
      type: "capture-text-selection",
      requestId: payload.requestId || null,
    });
    return { ok: true };
  }
  if (payload.action === "annotation-start-design-scrub") {
    contents.send("minicode:browserAnnotation:command", {
      type: "start-design-scrub",
      selector: payload.selector,
      property: payload.property,
      startX: payload.startX,
      baseNumber: payload.baseNumber,
      unit: payload.unit,
      step: payload.step,
    });
    return { ok: true };
  }
  throw new Error(`Unsupported browser page command: ${payload.action}`);
}

function closeEntry(entry, { deleteSnapshot = true } = {}) {
  annotationToolbars.dispose(entry);
  commentPreviews.dispose(entry);
  const requestedId = entry.id;
  if (deleteSnapshot) {
    pageSnapshotStore.deleteClosedPageAndFlush(entry);
  } else {
    pageSnapshotStore.persistCurrent(entry);
  }
  clearViewHandoffState(entry);
  clearDraggedImagesForEntry(entry);
  clearPendingCursorArrivalsForEntry(entry.key);
  dismissGuestPermissions(entry);
  entry.agentControls.clear();
  entry.allowedDownload = null;
  entry.pendingTeardown = null;
  entry.pendingSuspensionId = null;
  closeBrowserDebugger(entry);
  if (entry.occlusionCapture && !entry.occlusionCapture.settled) {
    settleOcclusionCapture(entry, entry.occlusionCapture, null, new Error("Browser tab closed before screenshot presentation completed."), { flushDeferredHide: false });
  }
  for (const complete of Array.from(entry.captureWaiters)) {
    complete(null, new Error("Browser tab closed before screenshot presentation completed."));
  }
  pendingNavigations.delete(entry.key);
  const mainWindow = entry.window;
  if (mainWindow && !mainWindow.isDestroyed() && entry.view) {
    try { mainWindow.contentView.removeChildView(entry.view); } catch { /* already detached */ }
  }
  views.delete(entry.key);
  syncNativeBrowserTargets();
  if (entry.view?.webContents) entriesByWebContentsId.delete(entry.view.webContents.id);
  if (activeViewIds.get(entry.windowInstanceId) === requestedId) activeViewIds.delete(entry.windowInstanceId);
  if (entry.view?.webContents && !entry.view.webContents.isDestroyed()) entry.view.webContents.close();
  if (entry.presented) onMenuStateChanged(mainWindow);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("minicode:embeddedBrowser:event", {
      id: entry.id,
      conversationId: entry.conversationId,
      conversation_id: entry.conversationId,
      type: "closed",
      url: entry.url || "",
      title: entry.title || "",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    });
  }
  return true;
}

function close(payload = {}) {
  const owner = conversationIdFrom(payload);
  const windowInstanceId = payload.window_instance_id;
  requireWindow(windowInstanceId);
  const id = assertViewId(payload.id);
  const key = viewKey(windowInstanceId, id);
  const pending = pendingNavigations.get(key);
  if (pending && !views.has(key)) {
    if (pending.conversationId !== owner) throw new Error("Embedded browser tab belongs to another conversation.");
    pendingNavigations.delete(key);
    return true;
  }
  const entry = selectEntry(id, owner, windowInstanceId, { allowSuspended: true });
  return closeEntry(entry, { deleteSnapshot: true });
}

function closeConversation(conversationId, windowInstanceId) {
  const owner = requireConversationId(conversationId);
  requireWindow(windowInstanceId);
  clearBrowserOwnerPermissions(windowInstanceId, owner);
  for (const [id, request] of pendingNavigations) {
    if (request.conversationId === owner && request.windowInstanceId === windowInstanceId) pendingNavigations.delete(id);
  }
  let closed = 0;
  for (const entry of Array.from(views.values())) {
    if (entry.conversationId !== owner || entry.windowInstanceId !== windowInstanceId) continue;
    if (closeEntry(entry, { deleteSnapshot: true })) closed += 1;
  }
  pageSnapshotStore.deleteConversationAndFlush(owner);
  return closed;
}

function transferOwner(fromOwner, toOwner, windowInstanceId) {
  const source = requireConversationId(fromOwner);
  const target = requireConversationId(toOwner);
  requireWindow(windowInstanceId);
  if (!source.startsWith("client-draft:") || target.startsWith("client-draft:")) {
    throw new Error("Browser ownership transfer requires a client draft and a materialized conversation.");
  }
  clearBrowserOwnerPermissions(windowInstanceId, source);
  for (const request of pendingNavigations.values()) {
    if (request.windowInstanceId === windowInstanceId && request.conversationId === source) request.conversationId = target;
  }
  let transferred = 0;
  for (const entry of views.values()) {
    if (entry.windowInstanceId !== windowInstanceId || entry.conversationId !== source) continue;
    pauseGuestPermission(entry);
    entry.usbChooser?.controller.abort();
    entry.annotationPicker?.cancel();
    annotationToolbars.dispose(entry);
    commentPreviews.dispose(entry);
    entry.conversationId = target;
    entry.ownershipVersion = (entry.ownershipVersion ?? 0) + 1;
    clearAgentDownloadGrants(entry);
    pageSnapshotStore.reassociateAndFlush(entry);
    transferred++;
  }
  return transferred;
}

const DEFAULT_VIEW_HANDOFF_TTL_MS = 60_000;

function transferViewToWindow({
  id,
  fromWindowInstanceId,
  toWindowInstanceId,
  fromConversationId = null,
  toConversationId = null,
  handoffTtlMs = DEFAULT_VIEW_HANDOFF_TTL_MS,
  deepLinkUrl = null,
} = {}) {
  if (!fromWindowInstanceId || !toWindowInstanceId || fromWindowInstanceId === toWindowInstanceId) {
    return null;
  }
  const requestedId = assertViewId(id);
  const oldKey = viewKey(fromWindowInstanceId, requestedId);
  const entry = views.get(oldKey);
  if (!entry?.view || entry.isSuspended || entry.view.webContents.isDestroyed()) return null;
  if (fromConversationId && entry.conversationId && entry.conversationId !== requireConversationId(fromConversationId)) {
    return null;
  }
  const targetWindow = requireWindow(toWindowInstanceId);
  const sourceWindow = entry.window;
  const expectedConversationId = toConversationId
    ? requireConversationId(toConversationId)
    : (entry.conversationId ? requireConversationId(entry.conversationId) : null);
  const liveUrl = getEffectiveViewUrl(entry);
  if (entry.deepLinkHandoff || entry.pendingTeardown || (deepLinkUrl !== null && (deepLinkUrl !== liveUrl
    || !expectedConversationId || expectedConversationId.startsWith("client-draft:")))) return null;
  if (!sourceWindow || sourceWindow.isDestroyed() || sourceWindow.webContents?.isDestroyed?.()
    || targetWindow.webContents?.isDestroyed?.()) return null;

  // Attach before publishing a new owner. A window can close while another
  // renderer is starting. A failed native attach must not consume the page,
  // its navigation, or a pending permission decision in the source window.
  const view = entry.view;
  const bounds = view.getBounds?.();
  const visible = view.getVisible?.() ?? entry.presented;
  try {
    sourceWindow.contentView.removeChildView(view);
    targetWindow.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    view.setVisible(false);
    if (targetWindow.isDestroyed() || targetWindow.webContents?.isDestroyed?.() || view.webContents.isDestroyed()) {
      throw new Error("Browser window closed while transferring the page.");
    }
  } catch (error) {
    try { targetWindow.contentView.removeChildView(view); } catch { /* never attached */ }
    if (!sourceWindow.isDestroyed() && !view.webContents.isDestroyed()) {
      sourceWindow.contentView.addChildView(view);
      if (bounds) view.setBounds(bounds);
      view.setVisible(Boolean(visible));
    }
    throw error;
  }
  pauseGuestPermission(entry);
  entry.usbChooser?.controller.abort();
  navigationMenus.delete(entry.view?.webContents);
  clearViewHandoffState(entry);
  if (activeViewIds.get(fromWindowInstanceId) === entry.id) {
    activeViewIds.delete(fromWindowInstanceId);
  }
  views.delete(oldKey);
  let targetEntryId = entry.id;
  let nextKey = viewKey(toWindowInstanceId, targetEntryId);
  const existingTarget = views.get(nextKey);
  if (existingTarget && existingTarget !== entry) {
    if (deepLinkUrl !== null || existingTarget.deepLinkHandoff
      || (existingTarget.conversationId && expectedConversationId && existingTarget.conversationId !== expectedConversationId)) {
      // A second transfer can have the same tab id and URL as a waiting guest.
      // Preserve both native pages and give the new arrival its own valid id.
      targetEntryId = randomUUID();
      nextKey = viewKey(toWindowInstanceId, targetEntryId);
    } else {
      closeEntry(existingTarget);
    }
  }
  const pending = pendingNavigations.get(oldKey);
  if (pending) {
    pendingNavigations.delete(oldKey);
    pending.windowInstanceId = toWindowInstanceId;
    if (expectedConversationId) pending.conversationId = expectedConversationId;
    pendingNavigations.set(nextKey, pending);
  }
  entry.annotationPicker?.cancel();
  entry.originalViewId = entry.originalViewId || entry.id;
  entry.id = targetEntryId;
  entry.windowInstanceId = toWindowInstanceId;
  entry.ownershipVersion = (entry.ownershipVersion ?? 0) + 1;
  clearAgentDownloadGrants(entry);
  annotationToolbars.dispose(entry);
  commentPreviews.dispose(entry);
  entry.window = targetWindow;
  entry.key = nextKey;
  entry.transferredFromWindowInstanceId = fromWindowInstanceId;
  entry.transferredAt = Date.now();
  entry.awaitingHandoff = true;
  entry.handoffTargetWindowInstanceId = toWindowInstanceId;
  entry.handoffExpectedConversationId = expectedConversationId;
  entry.handoffExpectedUrl = liveUrl;
  if (deepLinkUrl !== null) {
    entry.deepLinkHandoff = {
      transferToken: randomUUID(), guest: entry.view.webContents,
      mountGeneration: entry.mountGeneration, navigationVersion: entry.navigationVersion,
    };
  }
  if (expectedConversationId) entry.conversationId = expectedConversationId;
  entry.layoutBound = false;
  entry.presented = false;
  views.set(nextKey, entry);
  activeViewIds.set(toWindowInstanceId, entry.id);
  const ttl = Number.isFinite(Number(handoffTtlMs)) ? Math.max(0, Number(handoffTtlMs)) : DEFAULT_VIEW_HANDOFF_TTL_MS;
  if (ttl > 0) {
    entry.handoffTimer = setTimeout(() => {
      entry.handoffTimer = null;
      if (entry.awaitingHandoff && views.get(entry.key) === entry) {
        appendDesktopLog(`[desktop] cleaning up unclaimed transferred browser view ${entry.id} on window ${toWindowInstanceId}`);
        closeEntry(entry);
      }
    }, ttl);
    entry.handoffTimer.unref?.();
  }
  syncNativeBrowserTargets();
  return {
    ...targetState(entry),
    awaitingHandoff: true,
    ...(entry.deepLinkHandoff ? { handoff: {
      transferToken: entry.deepLinkHandoff.transferToken,
      viewId: entry.id,
      conversationId: expectedConversationId,
      url: liveUrl,
      windowInstanceId: toWindowInstanceId,
    } } : {}),
    transferredFromWindowInstanceId: fromWindowInstanceId,
  };
}

function disposeAll() {
  for (const held of heldDownloads) held.cancel();
  if (nativeBrowserProxy && typeof nativeBrowserProxy.release === "function") {
    void Promise.resolve(nativeBrowserProxy.release()).catch(() => {});
  }
  if (downloadBroadcastTimer) {
    clearTimeout(downloadBroadcastTimer);
    downloadBroadcastTimer = null;
  }
  downloadFileExistsCache.clear();
  flushSitePolicyMeta();
  clearAllDraggedImages();
  clearPendingCursorArrivalsForEntry();
  clearBrowserOwnerPermissions();
  pendingGuestPermissionPrompts.clear();
  inlinePermissionPromptWindows.clear();
  pendingNavigations.clear();
  persistWindowSnapshots();
  for (const entry of Array.from(views.values())) closeEntry(entry, { deleteSnapshot: false });
  for (const entry of Array.from(standaloneWindowEntries.values())) {
    standaloneWindowEntries.delete(entry.key);
    if (Number.isFinite(entry.webContentsId) && entriesByWebContentsId.get(entry.webContentsId) === entry) {
      entriesByWebContentsId.delete(entry.webContentsId);
    }
  }
  tabBudgetController.dispose();
  pageSnapshotStore.clearInMemory();
  initialPersistenceWindowInstanceId = null;
  activeViewIds.clear();
}

function releaseWindow(windowInstanceId) {
  persistWindowSnapshots(windowInstanceId);
  tabBudgetController.handleWindowClosed(windowInstanceId);
  clearDraggedImagesForWindow(windowInstanceId);
  clearBrowserOwnerPermissions(windowInstanceId);
  const ownerWin = getWindowByInstanceId(windowInstanceId);
  const ownerWcId = ownerWin && !ownerWin.isDestroyed?.() ? ownerWin.webContents?.id : null;
  if (typeof ownerWcId === "number") inlinePermissionPromptWindows.delete(ownerWcId);
  for (const [reqId, pending] of pendingGuestPermissionPrompts) {
    if (pending.entry?.windowInstanceId === windowInstanceId || (typeof ownerWcId === "number" && pending.ownerWebContentsId === ownerWcId)) {
      pendingGuestPermissionPrompts.delete(reqId);
    }
  }
  for (const [key, request] of pendingNavigations) {
    if (request.windowInstanceId === windowInstanceId) pendingNavigations.delete(key);
  }
  for (const entry of Array.from(views.values())) {
    if (entry.windowInstanceId === windowInstanceId) closeEntry(entry, { deleteSnapshot: false });
  }
  if (initialPersistenceWindowInstanceId === windowInstanceId) {
    initialPersistenceWindowInstanceId = null;
  }
  activeViewIds.delete(windowInstanceId);
}

module.exports = {
  init,
  captureControlRequest,
  create,
  activate,
  setBounds,
  navigate,
  runNavigationAction,
  getNavigationHistory,
  cloneTab,
  goToHistoryEntry,
  openLocalHtml,
  canReloadVisiblePage,
  runMenuCommand,
  runPageCommand,
  commentOverlay,
  designOverlay,
  recover,
  classifyLoadError,
  fetchImagePayloadForAttach,
  registerStandaloneBrowserWindow,
  openContextLinkInNewWindow,
  syncWindowPresentation,
  suspendDetachedEntry,
  suspendTab,
  acknowledgeTeardown,
  restoreSuspendedEntry,
  restoreTab,
  getPageRestoreResults,
  getTabLifecycleState,
  persistWindowSnapshots,
  capturePageSnapshot,
  refreshDownloadFileExistsAsync,
  listDownloads,
  getActiveDownloadIds,
  runDownloadAction,
  releaseAgentControl,
  publishBrowserUseCursorState,
  waitForBrowserUseCursorArrival,
  acknowledgeBrowserUseCursorArrived,
  setBrowserUseCursorState,
  setBrowserUseViewport,
  validateExtensionDirectory,
  restoreManagedExtensions,
  listExtensions,
  loadExtension,
  removeExtension,
  setExtensionEnabled,
  setExtensionsToolbarVisible,
  close,
  closeConversation,
  transferOwner,
  transferViewToWindow,
  claimTransferredView,
  findTransferableViewForUrl,
  getTransferableViewInfo,
  normalizeUrlForHandoffMatch,
  clearSiteData,
  getBrowsingDataSummary,
  clearBrowsingData,
  capture,
  disposeAll,
  releaseWindow,
  assertNavigationUrl,
  isAllowedNavigationUrl,
  isLoopbackHost,
  isAlwaysBlockedNonLoopbackHost,
  isAlwaysBlockedHost,
  isPrivateNetworkHost,
  isPrivateOrLinkLocalHost,
  assessNavigationTarget,
  assessNavigationTargetForRequest,
  actualPeerNavigationError,
  normalizeViewBounds,
  listTargets,
  executeControlCommand,
  getChromeHistoryDecision,
  getBrowserSettings,
  setBrowserSettings,
  getSitePolicy,
  setSitePolicy,
  setPermissionPromptMode,
  respondGuestPermission,
  removeSiteDevice,
  handlePasswordSubmission,
  handleLinkClick,
  handleMouseNavigation,
  handleImageDragStarted,
  handleImageDragEnded,
  readDraggedImageForOwner,
  readDraggedImageForOwnerAsync,
  getAnnotationPolicy,
  handleAnnotationEvent,
  getWebMcpPolicy,
  handleWebMcpToolChange,
  listSitePermissions,
  removeSitePermissions,
  makeNetworkLogEntry,
  normalizeOrigin,
  normalizeBrowserSettings,
  availableDownloadPathIn,
  requireConversationId,
  assertViewId,
  ID_PATTERN,
};
