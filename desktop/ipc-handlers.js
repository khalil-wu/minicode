"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { Buffer } = require("node:buffer");
const { decodeText, guessEncoding } = require("./text-codec");
const { pathToFileURL } = require("node:url");
const { execFile } = require("node:child_process");
const { Worker } = require("node:worker_threads");
const { ipcMain, dialog, shell, app, Menu, nativeImage } = require("electron");
const { NATIVE_MENU_KEYS, popupImageContextMenu, showContextMenu } = require("./menu-popup");
const { openInTarget, isNativeOpenFileExtension, resolveFileOpenTargetForPath } = require("./open-targets");
const windowAppearance = require("./window-appearance");
const nativeFileExtensions = require("./native-open-file-extensions.json");
const notificationSounds = require("./notification-sounds");
const systemSettings = require("./system-settings");
const systemFonts = require("./system-fonts");
const { countFolderFiles } = require("./folder-file-count");
const { parseOriginPattern } = require("./browser-use-permissions");
const { normalizeRemoteOrLocalFilePath, parseSafeHttpUrl } = require("./deep-link");
const { registerAccessInputsIpc } = require("./source-desktop-access-inputs");
const { registerThreadReadStateIpc } = require("./source-desktop-thread-read-state");

const {
  isHttpUrl,
  isProbablyTextBuffer,
  hashFileContent,
  withFileMutationQueue,
  countDirEntries,
  isSamePath,
} = require("./utils");

const {
  assertIpcCapability,
  assertReadablePath,
  assertTrustedPath,
  assertMutableTrustedPath,
  isSafeWorkspacePath,
  isWithinTrustedWorkspace,
  isReadablePath,
  rememberTrustedWorkspaceRoot,
  rememberTrustedWorkspaceRoots,
  restoreTrustedWorkspaceRoot,
} = require("./security");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let ipcHandlersRegistered = false;
let disposeAccessInputsSubscriptions = () => {};

// Dependencies injected via init()
let ctx = {};
let lastNativePickedWorkspaceRoot = "";

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

function init(deps) {
  ctx = deps || {};
}

// ---------------------------------------------------------------------------
// Workspace search (internal helpers)
// ---------------------------------------------------------------------------

const MAX_WORKSPACE_SEARCH_MS =
  Number(process.env.MINICODE_WORKSPACE_SEARCH_MAX_MS) > 0
    ? Math.floor(Number(process.env.MINICODE_WORKSPACE_SEARCH_MAX_MS))
    : 1_500;

function isAbsoluteSearchQuery(value) {
  const trimmed = String(value || "").trim();
  return (
    trimmed.startsWith("/")
    || trimmed === "~"
    || trimmed.startsWith("~/")
    || trimmed.startsWith("~\\")
    || /^[A-Za-z]:[\\/]/.test(trimmed)
    || trimmed.startsWith("\\\\")
  );
}

function isPathInsideDirectory(targetPath, rootDir) {
  const rel = path.relative(rootDir, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function searchAbsoluteWorkspacePath(workspaceRoot, rawQuery, searchKind) {
  const trimmedQuery = String(rawQuery || "").trim();
  const expandedQuery = trimmedQuery === "~"
    ? os.homedir()
    : /^~[\\/]/.test(trimmedQuery)
      ? path.join(os.homedir(), trimmedQuery.slice(2))
      : trimmedQuery;
  const realRoot = await fs.promises.realpath(workspaceRoot);
  let candidate = path.resolve(expandedQuery);
  if (!isPathInsideDirectory(candidate, realRoot)) {
    let cursor = candidate;
    let rebased = false;
    while (true) {
      try {
        if (isSamePath(await fs.promises.realpath(cursor), realRoot)) {
          const tail = path.relative(cursor, candidate);
          candidate = tail ? path.join(realRoot, tail) : realRoot;
          rebased = true;
          break;
        }
      } catch {
        // Parent may not exist yet; keep walking ancestors.
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    if (!rebased && !isPathInsideDirectory(candidate, workspaceRoot)) {
      return {
        query: String(rawQuery || ""),
        results: [],
        truncated: false,
        visited_entries: 0,
        empty_reason: "outside_workspace",
      };
    }
  }
  let stat;
  try {
    stat = await fs.promises.stat(candidate);
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      return {
        query: String(rawQuery || ""),
        results: [],
        truncated: false,
        visited_entries: 0,
      };
    }
    throw error;
  }
  const realTarget = await fs.promises.realpath(candidate);
  if (!isPathInsideDirectory(realTarget, realRoot) || !isWithinTrustedWorkspace(realTarget)) {
    return {
      query: String(rawQuery || ""),
      results: [],
      truncated: false,
      visited_entries: 0,
      empty_reason: "outside_workspace",
    };
  }
  if (!isReadablePath(realTarget)) {
    throw new Error(`Path is not readable: ${trimmedQuery}`);
  }
  await fs.promises.access(realTarget, fs.constants.R_OK);
  const relativePath = path.relative(realRoot, realTarget).replace(/\\/g, "/");
  if (stat.isDirectory()) {
    if (searchKind === "file" || !relativePath) {
      return {
        query: String(rawQuery || ""),
        results: [],
        truncated: false,
        visited_entries: 0,
        empty_reason: "directory",
      };
    }
    return {
      query: String(rawQuery || ""),
      results: [{
        path: relativePath,
        name: path.basename(realTarget),
        score: 1000,
        matched_indices: [],
        kind: "folder",
      }],
      truncated: false,
      visited_entries: 1,
    };
  }
  if (!stat.isFile() || searchKind === "folder" || !relativePath) {
    return {
      query: String(rawQuery || ""),
      results: [],
      truncated: false,
      visited_entries: 0,
    };
  }
  return {
    query: String(rawQuery || ""),
    results: [{
      path: relativePath,
      name: path.basename(realTarget),
      score: 1000,
      matched_indices: [],
      kind: "file",
    }],
    truncated: false,
    visited_entries: 1,
  };
}

function resolveWorkerScriptPath(workerFilename) {
  const basePath = typeof __dirname === "string"
    ? path.join(__dirname, workerFilename)
    : (typeof require.resolve === "function"
      ? require.resolve(`./${workerFilename}`)
      : path.resolve(process.cwd(), workerFilename));
  const asarSegment = `${path.sep}app.asar${path.sep}`;
  if (basePath.includes(asarSegment)) {
    const unpackedPath = basePath.replace(asarSegment, `${path.sep}app.asar.unpacked${path.sep}`);
    if (fs.existsSync(unpackedPath)) return unpackedPath;
  }
  return basePath;
}

function createResidentSearchWorker(workerFilename, { buildCancelledResult } = {}) {
  let worker = null;
  let seq = 0;
  let consecutiveTimeouts = 0;
  const MAX_CONSECUTIVE_TIMEOUTS = 3;
  const pending = new Map();
  const activeByOwner = new Map();
  const makeCancelled = typeof buildCancelledResult === "function"
    ? buildCancelledResult
    : (query) => ({ query: String(query || ""), results: [], truncated: false, cancelled: true });

  const updateRefState = () => {
    if (!worker) return;
    if (pending.size === 0) worker.unref?.();
    else worker.ref?.();
  };

  const failAllPending = (error) => {
    for (const [reqId, entry] of Array.from(pending.entries())) {
      pending.delete(reqId);
      clearTimeout(entry.timer);
      if (activeByOwner.get(entry.ownerKey) === reqId) {
        activeByOwner.delete(entry.ownerKey);
      }
      entry.reject(error);
    }
    activeByOwner.clear();
  };

  const recycleWorker = (reasonError) => {
    consecutiveTimeouts = 0;
    const stale = worker;
    worker = null;
    if (stale) {
      stale.removeAllListeners();
      void stale.terminate().catch(() => {});
    }
    if (reasonError) failAllPending(reasonError);
  };

  const ensureWorker = () => {
    if (worker) return worker;
    const workerPath = resolveWorkerScriptPath(workerFilename);
    const instance = new Worker(workerPath, { workerData: { resident: true } });
    instance.unref?.();
    instance.on("message", (msg) => {
      if (!msg || typeof msg !== "object" || !msg.requestId) return;
      const entry = pending.get(msg.requestId);
      if (!entry) return;
      if (msg.type === "chunk") {
        if (typeof entry.onChunk === "function" && Array.isArray(msg.items)) {
          try { entry.onChunk(msg.items); } catch { /* ignore chunk listener errors */ }
        }
        return;
      }
      consecutiveTimeouts = 0;
      pending.delete(msg.requestId);
      clearTimeout(entry.timer);
      if (activeByOwner.get(entry.ownerKey) === msg.requestId) {
        activeByOwner.delete(entry.ownerKey);
      }
      updateRefState();
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || `Worker ${workerFilename} failed`));
    });
    instance.on("error", (err) => {
      if (worker === instance) recycleWorker(err);
    });
    instance.on("exit", (code) => {
      if (worker === instance) {
        recycleWorker(new Error(`Worker ${workerFilename} exited with code ${code}`));
      }
    });
    worker = instance;
    return instance;
  };

  const query = (payload, { ownerKey = "default", timeoutMs = 5_000, onChunk = null } = {}) => {
    const instance = ensureWorker();
    const prevId = activeByOwner.get(ownerKey);
    if (prevId && pending.has(prevId)) {
      const prev = pending.get(prevId);
      pending.delete(prevId);
      clearTimeout(prev.timer);
      try {
        instance.postMessage({ type: "cancel", requestId: prevId });
      } catch { /* ignore */ }
      prev.resolve(makeCancelled(prev.query));
    }
    const requestId = `req_${++seq}`;
    activeByOwner.set(ownerKey, requestId);
    return new Promise((resolve, reject) => {
      let timer = null;
      try {
        const scheduleFn = typeof setTimeout === "function" ? setTimeout : globalThis.setTimeout;
        timer = scheduleFn(() => {
          if (!pending.has(requestId)) return;
          pending.delete(requestId);
          if (activeByOwner.get(ownerKey) === requestId) activeByOwner.delete(ownerKey);
          updateRefState();
          const timeoutErr = new Error(`Worker ${workerFilename} timed out after ${timeoutMs}ms`);
          // W10DW4-05: Isolate single-window timeout by cancelling only this requestId rather than
          // terminating the shared worker and killing unrelated windows' active searches.
          // Only recycle the worker if consecutive timeouts indicate a genuinely wedged thread.
          consecutiveTimeouts += 1;
          try {
            if (worker === instance) instance.postMessage({ type: "cancel", requestId });
          } catch { /* ignore */ }
          if (consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS && pending.size === 0) {
            recycleWorker(null);
          }
          reject(timeoutErr);
        }, timeoutMs);
        timer?.unref?.();
        pending.set(requestId, { resolve, reject, timer, ownerKey, query: payload?.query || "", onChunk });
        updateRefState();
        instance.postMessage({ type: "search", requestId, payload });
      } catch (err) {
        pending.delete(requestId);
        if (timer !== null) {
          try { (typeof clearTimeout === "function" ? clearTimeout : globalThis.clearTimeout)(timer); } catch {}
        }
        if (activeByOwner.get(ownerKey) === requestId) activeByOwner.delete(ownerKey);
        recycleWorker(err);
        reject(err);
      }
    });
  };

  const dispose = () => {
    recycleWorker(new Error(`Worker ${workerFilename} disposed`));
  };

  return { query, dispose };
}

const workspaceSearchWorker = createResidentSearchWorker("workspace-search-worker.js", {
  buildCancelledResult: (query) => ({
    query: String(query || ""),
    results: [],
    truncated: false,
    cancelled: true,
    visited_entries: 0,
  }),
});
const chatSearchWorker = createResidentSearchWorker("chat-search-worker.js", {
  buildCancelledResult: (query) => ({
    query: String(query || ""),
    results: [],
    total: 0,
    hasMore: false,
    nextOffset: null,
    cancelled: true,
  }),
});

const linkDragTempDirs = [];
const linkDragCleanupTimers = new Map();
const MAX_LINK_DRAG_TEMP_DIRS = 16;

function removeLinkDragTempDir(dragDir) {
  if (!dragDir) return;
  const timer = linkDragCleanupTimers.get(dragDir);
  if (timer) {
    clearTimeout(timer);
    linkDragCleanupTimers.delete(dragDir);
  }
  const idx = linkDragTempDirs.indexOf(dragDir);
  if (idx >= 0) linkDragTempDirs.splice(idx, 1);
  try {
    fs.rmSync(dragDir, { recursive: true, force: true });
  } catch {
    void fs.promises.rm(dragDir, { recursive: true, force: true }).catch(() => {});
  }
}

function cleanupLinkDragTempDirs() {
  const dirs = linkDragTempDirs.splice(0, linkDragTempDirs.length);
  for (const timer of linkDragCleanupTimers.values()) {
    clearTimeout(timer);
  }
  linkDragCleanupTimers.clear();
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      void fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  return dirs.length;
}

function disposeSearchWorkers() {
  workspaceSearchWorker.dispose();
  chatSearchWorker.dispose();
  cleanupLinkDragTempDirs();
}

async function searchWorkspaceFiles(rootPath, query, limit = 20, kind = "file", ownerKey = "default") {
  const workspaceRoot = assertTrustedPath(rootPath, "Workspace root");
  if (!fs.existsSync(workspaceRoot)) {
    throw new Error(`Directory not found: ${rootPath}`);
  }

  const maxResults = Math.max(1, Math.min(Number(limit) || 20, 100));
  const searchKind = ["file", "folder", "all"].includes(kind) ? kind : "file";
  if (isAbsoluteSearchQuery(query)) {
    return searchAbsoluteWorkspacePath(workspaceRoot, query, searchKind);
  }
  const payload = { workspaceRoot, query: String(query || ""), maxResults, searchKind };
  return workspaceSearchWorker.query(payload, {
    ownerKey,
    timeoutMs: MAX_WORKSPACE_SEARCH_MS + 1_500,
  });
}

// ---------------------------------------------------------------------------
// Environment detection
// ---------------------------------------------------------------------------

function checkCommand(command) {
  return new Promise((resolve) => {
    const executable = typeof command === "string" ? command.trim() : "";
    if (!executable || /[\\/\s]/.test(executable)) {
      resolve(false);
      return;
    }
    execFile(executable, ["--version"], { windowsHide: true }, (error) => {
      resolve(!error);
    });
  });
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

function registerIpcHandlers() {
  if (ipcHandlersRegistered) return;
  ipcHandlersRegistered = true;

  const {
    setupWindowsSandbox,
    popupApplicationMenu,
    setApplicationMenuState,
    executeApplicationMenuAction,
    getWindowForSender,
    getWindowRecord,
    showDesktopNotification,
    hideDesktopNotifications,
    dispatchDeepLink,
    attemptAppStartup,
    getDesktopLogPath,
    appendDesktopLog,
    exportDesktopDiagnostics,
    discoverChromeCdp,
    assessBrowserNavigationPolicy,
    captureChromeTargetScreenshot,
    navigateChromeTarget,
    clickChromeTarget,
    typeIntoChromeTarget,
    ptyManager,
    getLastPickedWorkspaceRoot,
    setLastPickedWorkspaceRoot,
  } = ctx;

  const getWin = (event) => getWindowForSender(event.sender);
  const getWindowInstanceId = (event) => getWindowRecord(getWin(event)).windowInstanceId;
  const browserPayload = (event, payload) => ({
    ...payload,
    window_instance_id: getWindowInstanceId(event),
  });
  const getStartupWin = () => {
    const fn = typeof ctx.getStartupFailureWindow === "function"
      ? ctx.getStartupFailureWindow
      : () => null;
    return fn();
  };

  const senderUrl = (event) => {
    if (event?.senderFrame?.url) {
      return event.senderFrame.url;
    }
    if (event?.sender && typeof event.sender.getURL === "function") {
      return event.sender.getURL();
    }
    return "";
  };

  const assertWindowSender = (event, win, channel) => {
    const webContents = win && !win.isDestroyed() ? win.webContents : null;
    const actualUrl = senderUrl(event);
    // Preload runs before navigation commits, when both URL snapshots can be
    // empty. Authenticate the owned window and its main frame; navigation to
    // other origins is restricted by window-manager, not by comparing a frame
    // URL to another snapshot of that same frame's URL.
    const isTrusted =
      Boolean(webContents) &&
      event?.sender === webContents &&
      event?.senderFrame === webContents.mainFrame;
    if (isTrusted) {
      return;
    }

    if (typeof appendDesktopLog === "function") {
      appendDesktopLog(`[desktop] blocked IPC ${channel} from ${actualUrl || "unknown sender"}`);
    }
    const error = new Error(`Untrusted IPC sender for ${channel}`);
    error.code = "ERR_UNTRUSTED_IPC_SENDER";
    throw error;
  };

  const assertMainSender = (event, channel) => {
    assertWindowSender(event, getWin(event), channel);
  };

  const assertStartupSender = (event, channel) => {
    assertWindowSender(event, getStartupWin(), channel);
  };

  const withMainSender = (channel, handler) => (event, ...args) => {
    assertMainSender(event, channel);
    assertIpcCapability(channel, { logger: appendDesktopLog });
    const record = getWindowRecord(getWin(event));
    if (record.remoteHostId) {
      const remote = ctx.getRemoteDesktop();
      if (channel === "minicode:sandbox:setup") return { ok: false, error: "请在远端 Windows 主机上初始化沙箱。" };
      if (remote.invokes(channel)) return remote.invoke(record, channel, args);
      if (["minicode:embeddedBrowser:create", "minicode:embeddedBrowser:navigate"].includes(channel)) {
        return remote.mapUrl(record, args[0].url).then((url) => handler(event, { ...args[0], url }));
      }
      if (channel.startsWith("minicode:projectSources:") || ["minicode:pickDirectory", "minicode:workspace:pickDirectory"].includes(channel)) {
        throw new Error("Choose a directory on the connected host in the remote folder selector");
      }
    }
    return handler(event, ...args);
  };

  const resolveFallbackValue = (fallbackValue) =>
    typeof fallbackValue === "function" ? fallbackValue() : fallbackValue;

  ipcMain.handle("minicode:diagnostics:status", withMainSender("minicode:diagnostics:status", () => ctx.readGuidedDiagnosticsStatus?.()));
  disposeAccessInputsSubscriptions = registerAccessInputsIpc({ ipcMain, withMainSender, getAccessInputs: () => ctx.getAccessInputs?.(),
    isLocalSender: event => {
      const record = getWindowRecord(getWin(event));
      return Boolean(record && !record.remoteHostId);
    } });
  registerThreadReadStateIpc({ ipcMain, withMainSender, isLocalSender: event => !getWindowRecord(getWin(event))?.remoteHostId,
    getThreadReadState: () => ctx.getThreadReadState?.() });

  const withMainSyncSender = (channel, fallbackValue, handler) => (event, ...args) => {
    try {
      assertMainSender(event, channel);
      assertIpcCapability(channel, { logger: appendDesktopLog });
      const record = getWindowRecord(getWin(event));
      if (record?.remoteHostId) {
        const remote = ctx.getRemoteDesktop?.();
        if (remote?.invokes?.(channel)) {
          event.returnValue = resolveFallbackValue(fallbackValue);
          return;
        }
      }
      handler(event, ...args);
      if (event && typeof event === "object" && !Object.prototype.hasOwnProperty.call(event, "returnValue")) {
        event.returnValue = resolveFallbackValue(fallbackValue);
      }
    } catch (error) {
      if (typeof appendDesktopLog === "function") {
        appendDesktopLog(`[desktop] sync IPC ${channel} rejected/failed: ${error?.message || error}`);
      }
      if (event && typeof event === "object") {
        event.returnValue = resolveFallbackValue(fallbackValue);
      }
    }
  };

  const withMainEventSender = (channel, handler) => (event, ...args) => {
    try {
      assertMainSender(event, channel);
      assertIpcCapability(channel, { logger: appendDesktopLog });
      handler(event, ...args);
    } catch (error) {
      if (typeof appendDesktopLog === "function") {
        appendDesktopLog(`[desktop] IPC event ${channel} rejected/failed: ${error?.message || error}`);
      }
    }
  };

  const withStartupSender = (channel, handler) => (event, ...args) => {
    assertStartupSender(event, channel);
    assertIpcCapability(channel, { logger: appendDesktopLog });
    return handler(event, ...args);
  };

  const getMiniWin = event => ctx.getAuxiliaryWindowForSender(event.sender, "mini-quick-chat");
  const withMiniSender = (channel, handler) => (event, ...args) => {
    assertWindowSender(event, getMiniWin(event), channel);
    assertIpcCapability(channel, { logger: appendDesktopLog });
    return handler(event, ...args);
  };
  const withMiniSyncSender = (channel, fallbackValue, handler) => (event, ...args) => {
    try {
      assertWindowSender(event, getMiniWin(event), channel);
      assertIpcCapability(channel, { logger: appendDesktopLog });
      handler(event, ...args);
      if (event && typeof event === "object" && !Object.prototype.hasOwnProperty.call(event, "returnValue")) {
        event.returnValue = resolveFallbackValue(fallbackValue);
      }
    } catch (error) {
      if (typeof appendDesktopLog === "function") {
        appendDesktopLog(`[desktop] sync IPC ${channel} rejected/failed: ${error?.message || error}`);
      }
      if (event && typeof event === "object") {
        event.returnValue = resolveFallbackValue(fallbackValue);
      }
    }
  };
  ipcMain.handle("minicode:quickChat:open", withMainSender("minicode:quickChat:open", () => ctx.miniQuickChat.open()));
  ipcMain.handle("minicode:quickChat:wake", withMainSender("minicode:quickChat:wake", () => ctx.miniQuickChat.wake()));
  ipcMain.handle("minicode:quickChat:hide", withMainSender("minicode:quickChat:hide", () => ctx.miniQuickChat.hide()));
  ipcMain.handle("minicode:quickChat:toggle", withMainSender("minicode:quickChat:toggle", () => ctx.miniQuickChat.toggleFromHotkey()));
  ipcMain.handle("minicode:quickChat:getHotkeyState", withMainSender("minicode:quickChat:getHotkeyState", () => ctx.miniQuickChat.getHotkeyState()));
  ipcMain.handle("minicode:quickChat:setHotkey", withMainSender("minicode:quickChat:setHotkey", async (_event, hotkey) => {
    const normalized = hotkey === null || hotkey === undefined ? null : String(hotkey).trim();
    ctx.desktopPreferences.setPreferences({ miniQuickChatHotkey: normalized });
    invalidatePreferenceReads();
    const state = await ctx.miniQuickChat.registerGlobalHotkeyAsync(normalized);
    await publishPreferences();
    return state;
  }));
  ipcMain.on("minicode:miniQuickChat:runtime", withMiniSyncSender("minicode:miniQuickChat:runtime", null, event => {
    event.returnValue = ctx.getRuntimeConfig(getMiniWin(event));
  }));
  ipcMain.handle("minicode:miniQuickChat:preferences", withMiniSender("minicode:miniQuickChat:preferences", () => ctx.desktopPreferences.getPreferences()));
  ipcMain.on("minicode:miniQuickChat:unload:capture", withMiniSyncSender("minicode:miniQuickChat:unload:capture", null, event => {
    event.returnValue = ctx.captureUnloadIntent(getMiniWin(event));
  }));
  ipcMain.handle("minicode:miniQuickChat:unload:resume", withMiniSender("minicode:miniQuickChat:unload:resume", (event, id) => ctx.resumeUnload(getMiniWin(event), id)));
  ipcMain.handle("minicode:miniQuickChat:hide", withMiniSender("minicode:miniQuickChat:hide", () => ctx.miniQuickChat.hide()));
  ipcMain.handle("minicode:miniQuickChat:resize", withMiniSender("minicode:miniQuickChat:resize", (_event, bounds) => ctx.miniQuickChat.resize(bounds)));
  ipcMain.handle("minicode:miniQuickChat:markRead", withMiniSender("minicode:miniQuickChat:markRead", async (event, id) => {
    if (typeof id !== "string" || !id.trim()) return false;
    const result = await ctx.getThreadReadState?.()?.set(event.sender, id.trim(), false);
    return result?.status === "ok";
  }));
  ipcMain.handle("minicode:miniQuickChat:openInMain", withMiniSender("minicode:miniQuickChat:openInMain", (_event, request) => {
    const conversationId = request && typeof request === "object" && typeof request.conversationId === "string" ? request.conversationId.trim() : "";
    const target = request && request.target === "right-panel" ? "right-panel" : "tab";
    if (!conversationId) return false;
    const mainWindow = (ctx.getMainWindows?.() || []).find(win => win && !win.isDestroyed?.()
      && !win.webContents?.isDestroyed?.() && !ctx.getWindowRecord?.(win)?.remoteHostId);
    if (!mainWindow) return false;
    try { mainWindow.show(); mainWindow.focus(); } catch { /* ignore focus errors */ }
    mainWindow.webContents.send("minicode:menu:open-thread-in-main", { conversationId, target });
    return true;
  }));
  ipcMain.handle("minicode:miniQuickChat:appshots:get", withMiniSender("minicode:miniQuickChat:appshots:get", () => ctx.appshots.get()));
  ipcMain.handle("minicode:miniQuickChat:appshots:route", withMiniSender("minicode:miniQuickChat:appshots:route", (event, next) => {
    ctx.miniQuickChat.publishRoute(next);
    if (!next.canAccept) ctx.appshots.releaseRoute(event.sender.id);
  }));
  ipcMain.handle("minicode:miniQuickChat:appshots:frontmostWindow", withMiniSender("minicode:miniQuickChat:appshots:frontmostWindow", () => ctx.appshots.frontmostWindow()));
  ipcMain.handle("minicode:miniQuickChat:appshots:capture", withMiniSender("minicode:miniQuickChat:appshots:capture", async (event, request) => {
    try { return { context: await ctx.appshots.capture(getMiniWin(event), request) }; }
    catch (error) { return { error: error.message, abandoned: error.name === "AbortError" }; }
  }));
  ipcMain.handle("minicode:miniQuickChat:appshots:cancelCapture", withMiniSender("minicode:miniQuickChat:appshots:cancelCapture", (event, id) => ctx.appshots.cancelCapture(event.sender.id, id)));

  // -----------------------------------------------------------------------
  // Window controls
  // -----------------------------------------------------------------------

  ipcMain.handle("minicode:appshots:get", withMainSender("minicode:appshots:get", () => ctx.appshots.get()));
  ipcMain.handle("minicode:appshots:setHotkey", withMainSender("minicode:appshots:setHotkey", (_event, hotkey) => ctx.appshots.setHotkey(hotkey)));
  ipcMain.handle("minicode:appshots:acceptIntro", withMainSender("minicode:appshots:acceptIntro", () => ctx.appshots.acceptIntro()));
  ipcMain.handle("minicode:appshots:publishRoute", withMainSender("minicode:appshots:publishRoute", (event, route) => ctx.appshots.publishRoute(getWin(event), route)));
  ipcMain.handle("minicode:appshots:frontmostWindow", withMainSender("minicode:appshots:frontmostWindow", () => ctx.appshots.frontmostWindow()));
  ipcMain.handle("minicode:appshots:capture", withMainSender("minicode:appshots:capture", async (event, request) => {
    try { return { context: await ctx.appshots.capture(getWin(event), request) }; }
    catch (error) { return { error: error.message, abandoned: error.name === "AbortError" }; }
  }));
  ipcMain.handle("minicode:appshots:cancelCapture", withMainSender("minicode:appshots:cancelCapture", (event, id) => ctx.appshots.cancelCapture(event.sender.id, id)));

  ipcMain.handle("minicode:screenshot:getHotkeys", withMainSender("minicode:screenshot:getHotkeys", () => ctx.regionScreenshot?.getHotkeys?.() ?? {
    hotkeys: { screenshotToCurrentChat: "Control+Shift+4", screenshotToNewChat: "Control+Alt+Shift+4" },
    status: {},
    defaults: { screenshotToCurrentChat: "Control+Shift+4", screenshotToNewChat: "Control+Alt+Shift+4" },
    platform: process.platform,
  }));
  ipcMain.handle("minicode:screenshot:setHotkeys", withMainSender("minicode:screenshot:setHotkeys", (_event, patch) => {
    if (!ctx.regionScreenshot) throw new Error("Region screenshot controller is unavailable.");
    return ctx.regionScreenshot.setHotkeys(patch);
  }));
  ipcMain.handle("minicode:screenshot:triggerSelection", withMainSender("minicode:screenshot:triggerSelection", (_event, payload = {}) => {
    if (!ctx.regionScreenshot) throw new Error("Region screenshot controller is unavailable.");
    return ctx.regionScreenshot.triggerSelection(payload?.destination, payload);
  }));
  ipcMain.handle("minicode:regionScreenshot:consumePendingSelection", withMainSender("minicode:regionScreenshot:consumePendingSelection", (event) => {
    return ctx.regionScreenshot?.consumePendingSelection?.(event.sender.id) ?? null;
  }));

  ipcMain.handle("minicode:settings:listHosts", withMainSender("minicode:settings:listHosts", () =>
    ctx.getRemoteDesktop().settingsHosts()));
  ipcMain.handle("minicode:settings:request", withMainSender("minicode:settings:request", async (_event, hostId, action, payload) => {
    // The renderer warms up alongside the sidecar. Join its existing readiness
    // check before reading local settings, without queuing edits or remote calls.
    if (hostId === "local" && typeof action === "string" && action.startsWith("read-")) {
      const launch = ctx.getPendingBackendLaunch();
      if (launch) await launch;
    }
    return ctx.getRemoteDesktop().settingsRequest(hostId, action, payload, ctx.getBackendRuntimeConfig());
  }));
  for (const method of ["getInstalledBrowserFamilies", "getExtensionStatus", "openExtensionSettings", "openUrl"]) {
    const channel = `minicode:chromiumBrowser:${method}`;
    ipcMain.handle(channel, withMainSender(channel, (_event, request) => ctx.chromiumBrowserService[method](request)));
  }

  for (const action of ["claim", "update", "release", "ready", "reply"]) {
    const channel = `minicode:realtimeVoice:${action}`;
    ipcMain.handle(channel, withMainSender(channel, (event, payload) =>
      ctx.realtimeVoiceManager[action](getWindowRecord(getWin(event)), payload)));
  }
  ipcMain.handle("minicode:realtimeVoice:controlActive", withMainSender("minicode:realtimeVoice:controlActive", (_event, command) =>
    ctx.realtimeVoiceManager.controlActive(command)));
  ipcMain.handle("minicode:realtimeVoice:setDictationActive", withMainSender("minicode:realtimeVoice:setDictationActive", (_event, active) =>
    ctx.realtimeVoiceManager.setDictationActive(Boolean(active))));
  ipcMain.handle("minicode:playbackDucking:setActive", withMainSender("minicode:playbackDucking:setActive", async (_event, active) => {
    if (!ctx.dictationPlaybackDucker || typeof ctx.dictationPlaybackDucker.setActive !== "function") return { paused: [] };
    return ctx.dictationPlaybackDucker.setActive(Boolean(active));
  }));
  ipcMain.handle("minicode:realtimeVoice:getState", withMainSender("minicode:realtimeVoice:getState", () =>
    ctx.realtimeVoiceManager.getState()));
  ipcMain.handle("minicode:realtimeVoice:getHotkeyState", withMainSender("minicode:realtimeVoice:getHotkeyState", () =>
    ctx.realtimeVoiceHotkey?.getState?.() ?? { accelerator: null, registered: false, conflict: false, error: "unavailable" }));
  ipcMain.handle("minicode:realtimeVoice:setHotkey", withMainSender("minicode:realtimeVoice:setHotkey", async (_event, payload) => {
    if (!ctx.realtimeVoiceHotkey) throw new Error("Realtime voice hotkey controller is unavailable.");
    const accelerator = payload && typeof payload === "object" ? payload.accelerator : payload;
    const normalized = typeof accelerator === "string" ? accelerator.trim() : "";
    const state = ctx.realtimeVoiceHotkey.registerGlobalHotkey(normalized || null);
    if (normalized && !state.registered) {
      throw new Error(state.error === "conflict" ? "Shortcut is already in use" : (state.error || "Unable to register shortcut"));
    }
    ctx.desktopPreferences.setPreferences({ realtimeVoiceHotkey: normalized || null });
    invalidatePreferenceReads();
    await publishPreferences();
    return state;
  }));

  ipcMain.handle("minicode:help:openAbout", withMainSender("minicode:help:openAbout", () => {
    ctx.aboutWindow?.open?.();
    return true;
  }));
  ipcMain.handle("minicode:help:openTaskManager", withMainSender("minicode:help:openTaskManager", () => {
    ctx.taskManager?.open?.();
    return true;
  }));
  ipcMain.handle("minicode:help:getTaskMetrics", withMainSender("minicode:help:getTaskMetrics", () =>
    ctx.taskManager?.getMetricsSnapshot?.() ?? { capturedAt: new Date().toISOString(), mainPid: process.pid, processes: [] }));
  ipcMain.handle("minicode:help:traceToggle", withMainSender("minicode:help:traceToggle", () =>
    ctx.traceController?.toggle?.() ?? { state: "idle" }));
  ipcMain.handle("minicode:help:traceGetState", withMainSender("minicode:help:traceGetState", () =>
    ctx.traceController?.getState?.() ?? { state: "idle" }));
  ipcMain.handle("minicode:help:restartRecordStartup", withMainSender("minicode:help:restartRecordStartup", () =>
    ctx.traceController?.restartAndRecordStartup?.() ?? { scheduled: false }));

  ipcMain.handle("minicode:pets:getState", withMainSender("minicode:pets:getState", async () => (await ctx.getPetManager()).getState()));
  ipcMain.handle("minicode:pets:refresh", withMainSender("minicode:pets:refresh", () => ctx.refreshPets()));
  ipcMain.handle("minicode:pets:update", withMainSender("minicode:pets:update", async (_event, patch) => {
    const manager = await ctx.getPetManager();
    const state = await manager.update(patch);
    if (patch && typeof patch === "object") {
      const prefSync = {};
      if (Object.hasOwn(patch, "petVisibility")) prefSync.petVisibility = state.petVisibility;
      if (Object.hasOwn(patch, "openAvatarOverlayShortcut")) prefSync.openAvatarOverlayShortcut = state.openAvatarOverlayShortcut;
      if (Object.keys(prefSync).length > 0 && typeof ctx.desktopPreferences?.setPreferences === "function") {
        try {
          ctx.desktopPreferences.setPreferences(prefSync);
          invalidatePreferenceReads();
          await publishPreferences();
        } catch { /* ignore secondary preference sync errors */ }
      }
    }
    return state;
  }));
  ipcMain.handle("minicode:pets:setOpenAvatarOverlayShortcut", withMainSender("minicode:pets:setOpenAvatarOverlayShortcut", async (_event, shortcut) => {
    const manager = await ctx.getPetManager();
    const state = manager.setOpenAvatarOverlayShortcut(shortcut);
    if (typeof ctx.desktopPreferences?.setPreferences === "function") {
      try {
        ctx.desktopPreferences.setPreferences({ openAvatarOverlayShortcut: state.openAvatarOverlayShortcut });
        invalidatePreferenceReads();
        await publishPreferences();
      } catch { /* ignore secondary preference sync errors */ }
    }
    return state;
  }));
  ipcMain.handle("minicode:pets:updateCustomPet", withMainSender("minicode:pets:updateCustomPet", async (_event, request) => (await ctx.getPetManager()).updateCustomPet(request)));
  ipcMain.handle("minicode:pets:toggleMini", withMainSender("minicode:pets:toggleMini", async () => (await ctx.getPetManager()).toggleMini()));
  ipcMain.handle("minicode:pets:setNotificationMuted", withMainSender("minicode:pets:setNotificationMuted", async (_event, request) => {
    const state = await (await ctx.getPetManager()).setNotificationMuted(request);
    if (request && typeof request.conversationId === "string" && request.conversationId.trim() && typeof request.muted === "boolean") {
      try {
        if (request.muted) {
          ctx.desktopPreferences?.muteThread?.(request.conversationId);
          if (typeof hideDesktopNotifications === "function") {
            try { hideDesktopNotifications({ conversationId: request.conversationId.trim() }, null); } catch { /* ignore */ }
          }
        } else {
          ctx.desktopPreferences?.unmuteThread?.(request.conversationId);
        }
        invalidatePreferenceReads();
        const mutedThreadIds = ctx.desktopPreferences?.getMutedThreadIds?.() ?? state.mutedConversationIds ?? [];
        sendToPreferenceWindows("minicode:notifications:mutedThreadsChanged", mutedThreadIds);
        if (typeof ctx.desktopPreferences?.getPreferences === "function") {
          await publishPreferences();
        }
      } catch { /* ignore secondary preference sync errors */ }
    }
    return state;
  }));
  ipcMain.handle("minicode:pets:openFolder", withMainSender("minicode:pets:openFolder", async () => (await ctx.getPetManager()).openFolder()));
  ipcMain.handle("minicode:pets:getSprite", withMainSender("minicode:pets:getSprite", async (_event, id) => (await ctx.getPetManager()).getSprite(id)));
  ipcMain.handle("minicode:pets:publishActivity", withMainSender("minicode:pets:publishActivity", async (event, activity) => {
    const owner = ctx.getWindowRecord(ctx.getWindowForSender(event.sender)).windowInstanceId;
    return (await ctx.getPetManager()).publishActivity(activity, owner);
  }));
  ipcMain.handle("minicode:pets:completeAction", withMainSender("minicode:pets:completeAction", (event, result) => {
    const owner = ctx.getWindowRecord(ctx.getWindowForSender(event.sender)).windowInstanceId;
    return ctx.completePetAction(owner, result);
  }));

  ipcMain.on("minicode:runtime:get", withMainSyncSender("minicode:runtime:get", null, (event) => {
    const win = getWin(event);
    const record = getWindowRecord(win);
    event.returnValue = { ...ctx.getRuntimeConfig(win), initialNavigation: record.initialNavigation };
  }));

  ipcMain.on("minicode:window:initialNavigation:consume", withMainSyncSender("minicode:window:initialNavigation:consume", false, event => {
    getWindowRecord(getWin(event)).initialNavigation = null;
    event.returnValue = true;
  }));

  ipcMain.handle("minicode:window:openConversation", withMainSender("minicode:window:openConversation", async (_event, conversationId) => {
    const source = getWindowRecord(getWin(_event));
    const win = await ctx.createNewWindow({ conversationId,
      ...(source.remoteHostId ? { remoteHostId: source.remoteHostId, runtime: source.runtime } : {}) });
    ctx.focusMainWindow(win);
    const record = getWindowRecord(win);
    return { windowOwnerId: record.windowOwnerId, windowInstanceId: record.windowInstanceId };
  }));

  // Moving a tab requires its live guest. Ordinary deep links may still open
  // a URL without an existing view, including links into a remote workspace.
  const canMoveBrowserView = (info, conversationId, url) => Boolean(
    info && !info.awaitingHandoff && info.liveUrl === url && conversationId
    && !conversationId.startsWith("client-draft:") && info.conversationId === conversationId
    && typeof ctx.dispatchDeepLink === "function" && typeof ctx.embeddedBrowserManager?.transferViewToWindow === "function"
  );

  ipcMain.handle("minicode:window:detachTarget", withMainSender("minicode:window:detachTarget", async (_event, payload) => {
    if (!payload || typeof payload !== "object") {
      throw new Error("Detach target payload is required.");
    }
    const source = getWindowRecord(getWin(_event));
    const kind = payload.kind;
    const requireTransfer = kind === "browser" && payload.requireTransfer === true;
    const workspaceRoot = typeof payload.workspaceRoot === "string" ? payload.workspaceRoot.trim() : "";
    let deepLinkTarget = null;
    let conversationId = null;
    let browserViewId = null;

    if (kind === "file") {
      const rawPath = typeof payload.path === "string" ? payload.path.trim() : "";
      const isRemoteTarget = Boolean(source.remoteHostId || payload.isRemote);
      const remotePlatform = source.runtime?.remoteHost?.platform
        || (typeof payload.remotePlatform === "string" ? payload.remotePlatform : null);
      const normalized = normalizeRemoteOrLocalFilePath(rawPath, {
        isRemote: isRemoteTarget,
        remotePlatform,
      });
      if (!normalized) {
        throw new Error("Detach file target requires an absolute path.");
      }
      deepLinkTarget = {
        kind: "file",
        path: normalized.path,
        ...(normalized.isRemote ? { isRemote: true } : {}),
      };
    } else if (kind === "browser") {
      const rawUrl = typeof payload.url === "string" ? payload.url.trim() : "";
      const safeUrl = parseSafeHttpUrl(rawUrl);
      if (!safeUrl) {
        throw new Error("Detach browser target requires a valid HTTP(S) URL without credentials.");
      }
      if (typeof payload.conversationId === "string" && payload.conversationId.trim()) {
        conversationId = payload.conversationId.trim();
      }
      browserViewId = typeof payload.viewId === "string" && payload.viewId.trim() ? payload.viewId.trim() : null;
      if (requireTransfer) {
        const info = browserViewId && !source.remoteHostId && ctx.embeddedBrowserManager?.getTransferableViewInfo?.({
          id: browserViewId, windowInstanceId: source.windowInstanceId, conversationId,
        });
        if (!canMoveBrowserView(info, conversationId, safeUrl)) throw new Error("Browser tab is no longer available to move.");
      }
      if (
        !browserViewId
        && payload.reuseView !== false
        && !source.remoteHostId
        && typeof ctx.embeddedBrowserManager?.findTransferableViewForUrl === "function"
      ) {
        const matchedView = ctx.embeddedBrowserManager.findTransferableViewForUrl({
          windowInstanceId: source.windowInstanceId,
          url: safeUrl,
          ...(conversationId ? { conversationId } : {}),
        });
        if (matchedView?.id) browserViewId = matchedView.id;
      }
      deepLinkTarget = {
        kind: "browser",
        url: safeUrl,
        ...(browserViewId ? { viewId: browserViewId } : {}),
      };
    } else if (kind === "conversation") {
      conversationId = String(payload.conversationId || "").trim();
      if (!conversationId) {
        throw new Error("Detach conversation target requires conversationId.");
      }
    } else {
      throw new Error(`Unsupported detach target kind: ${String(kind || "")}`);
    }

    const detachedMode = payload.detached !== false;
    const win = await ctx.createNewWindow({
      ...(requireTransfer ? { deferShow: true } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(workspaceRoot ? { initialWorkspaceRoot: workspaceRoot } : {}),
      detached: detachedMode,
      detachedKind: kind,
      sourceWindowInstanceId: source.windowInstanceId,
      ...(deepLinkTarget ? { detachedTarget: deepLinkTarget } : {}),
      ...(source.remoteHostId ? { remoteHostId: source.remoteHostId, runtime: source.runtime } : {}),
    });
    const record = getWindowRecord(win);
    let transferredViewId = null;
    let handoff = null;
    if (
      kind === "browser"
      && browserViewId
      && !source.remoteHostId
      && typeof ctx.embeddedBrowserManager?.transferViewToWindow === "function"
    ) {
      try {
        if (requireTransfer) assertMainSender(_event, "minicode:window:detachTarget");
        const transferred = ctx.embeddedBrowserManager.transferViewToWindow({
          id: browserViewId,
          deepLinkUrl: deepLinkTarget.url,
          fromWindowInstanceId: source.windowInstanceId,
          toWindowInstanceId: record.windowInstanceId,
          ...(conversationId ? { fromConversationId: conversationId } : {}),
          toConversationId: conversationId,
        });
        if (transferred) {
          transferredViewId = transferred.id || browserViewId;
          handoff = transferred.handoff;
          if (deepLinkTarget) deepLinkTarget.viewId = transferredViewId;
        } else if (deepLinkTarget) {
          delete deepLinkTarget.viewId;
        }
      } catch {
        if (deepLinkTarget) delete deepLinkTarget.viewId;
      }
    }
    if (requireTransfer && !transferredViewId) {
      if (!win.isDestroyed()) win.destroy();
      throw new Error("Unable to move the browser tab to a new window.");
    }
    ctx.focusMainWindow(win);
    if (deepLinkTarget && typeof ctx.dispatchDeepLink === "function") {
      ctx.dispatchDeepLink(deepLinkTarget, win, { handoff });
    }
    return {
      windowOwnerId: record.windowOwnerId,
      windowInstanceId: record.windowInstanceId,
      detached: Boolean(record.detached ?? detachedMode),
      sourceWindowInstanceId: source.windowInstanceId,
      ...(transferredViewId ? { viewId: transferredViewId, transferred: true } : {}),
    };
  }));

  ipcMain.handle("minicode:window:focusSource", withMainSender("minicode:window:focusSource", (event) => {
    const win = getWin(event);
    if (typeof ctx.focusSourceWindow === "function") {
      return Boolean(ctx.focusSourceWindow(win));
    }
    const record = getWindowRecord(win);
    if (!record || (!record.detached && !record.sourceWindowInstanceId)) {
      return false;
    }
    const expectedRemoteHostId = record.remoteHostId ?? null;
    const sourceWin = record.sourceWindowInstanceId ? ctx.getWindowByInstanceId?.(record.sourceWindowInstanceId) : null;
    if (sourceWin && !sourceWin.isDestroyed?.() && sourceWin !== win && (getWindowRecord(sourceWin)?.remoteHostId ?? null) === expectedRemoteHostId) {
      ctx.focusMainWindow(sourceWin);
      return true;
    }
    return false;
  }));

  ipcMain.handle("minicode:window:restoreDetachedTarget", withMainSender("minicode:window:restoreDetachedTarget", async (event, payload = {}) => {
    const win = getWin(event);
    const record = getWindowRecord(win);
    if (!record || (!record.detached && !record.sourceWindowInstanceId)) {
      throw new Error("Only a detached window can restore a detached target.");
    }
    const viewId = typeof payload?.viewId === "string" && payload.viewId.trim() ? payload.viewId.trim() : null;
    const rawUrl = typeof payload?.url === "string" ? payload.url.trim() : "";
    const rawPath = typeof payload?.path === "string" ? payload.path.trim() : "";
    const conversationId = typeof payload?.conversationId === "string" && payload.conversationId.trim() ? payload.conversationId.trim() : null;

    const normalizeHandoffUrl = (value) => {
      if (typeof ctx.embeddedBrowserManager?.normalizeUrlForHandoffMatch === "function") {
        return ctx.embeddedBrowserManager.normalizeUrlForHandoffMatch(value);
      }
      try {
        const parsed = new URL(value);
        const normalizedPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;
        return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${normalizedPath}${parsed.search}`;
      } catch {
        return String(value || "").trim();
      }
    };

    // W10DW7-02: Validate target payload & view URL BEFORE transferring views or focusing/creating windows.
    let deepLinkTarget = null;
    let shouldTransferView = false;
    let viewInfo = null;
    if (rawUrl || viewId) {
      let resolvedBrowserUrl = null;
      if (rawUrl) {
        resolvedBrowserUrl = parseSafeHttpUrl(rawUrl);
        if (!resolvedBrowserUrl) {
          throw new Error("Restore detached browser target requires a valid HTTP(S) URL without credentials.");
        }
      }
      if (viewId && !record.remoteHostId) {
        const hasViewInfoApi = typeof ctx.embeddedBrowserManager?.getTransferableViewInfo === "function";
        viewInfo = hasViewInfoApi
          ? ctx.embeddedBrowserManager.getTransferableViewInfo({
            id: viewId,
            windowInstanceId: record.windowInstanceId,
            ...(conversationId ? { conversationId } : {}),
          })
          : null;
        if (hasViewInfoApi) {
          if (viewInfo) {
            const liveSafeUrl = parseSafeHttpUrl(viewInfo.liveUrl || viewInfo.url || "");
            if (resolvedBrowserUrl && liveSafeUrl && normalizeHandoffUrl(resolvedBrowserUrl) !== normalizeHandoffUrl(liveSafeUrl)) {
              throw new Error("Detached browser target URL does not match the active browser view.");
            }
            if (!resolvedBrowserUrl && liveSafeUrl) {
              resolvedBrowserUrl = liveSafeUrl;
            }
            shouldTransferView = Boolean(resolvedBrowserUrl);
          }
        } else {
          shouldTransferView = Boolean(resolvedBrowserUrl);
        }
      }
      if (!resolvedBrowserUrl) {
        throw new Error("Restore detached browser target requires a valid HTTP(S) URL.");
      }
      deepLinkTarget = { kind: "browser", url: resolvedBrowserUrl };
    } else if (rawPath) {
      const isRemoteTarget = Boolean(record.remoteHostId || payload?.isRemote);
      const remotePlatform = record.runtime?.remoteHost?.platform
        || (typeof payload?.remotePlatform === "string" ? payload.remotePlatform : null);
      const normalizedFile = normalizeRemoteOrLocalFilePath(rawPath, {
        isRemote: isRemoteTarget,
        remotePlatform,
      });
      if (!normalizedFile) {
        throw new Error("Restore detached file target requires an absolute path.");
      }
      deepLinkTarget = {
        kind: "file",
        path: normalizedFile.path,
        ...(normalizedFile.isRemote ? { isRemote: true } : {}),
      };
    } else if (conversationId) {
      deepLinkTarget = { kind: "conversation", conversationId };
    } else {
      return { restored: false };
    }

    const requireTransfer = deepLinkTarget.kind === "browser" && payload?.requireTransfer === true;
    if (requireTransfer && !canMoveBrowserView(viewInfo, conversationId, deepLinkTarget.url)) {
      return { restored: false };
    }
    const expectedRemoteHostId = record.remoteHostId ?? null;
    const matchesHost = (candidate) => Boolean(
      candidate
      && candidate !== win
      && !candidate.isDestroyed?.()
      && (getWindowRecord(candidate)?.remoteHostId ?? null) === expectedRemoteHostId,
    );
    let targetWin = record.sourceWindowInstanceId ? ctx.getWindowByInstanceId?.(record.sourceWindowInstanceId) : null;
    if (!matchesHost(targetWin)) {
      targetWin = (ctx.getMainWindows?.() || []).find((candidate) => matchesHost(candidate)) || null;
    }
    const creatingWindow = !targetWin;
    if (creatingWindow && typeof ctx.createNewWindow === "function") {
      targetWin = await ctx.createNewWindow({
        restoreLastConversation: true,
        ...(requireTransfer ? { deferShow: true } : {}),
        ...(record.remoteHostId ? { remoteHostId: record.remoteHostId, runtime: record.runtime } : {}),
      });
    }
    if (!matchesHost(targetWin)) return { restored: false };
    const targetRecord = getWindowRecord(targetWin);

    let transferredViewId = null;
    let handoff = null;
    if (
      shouldTransferView
      && viewId
      && !record.remoteHostId
      && typeof ctx.embeddedBrowserManager?.transferViewToWindow === "function"
    ) {
      let transferred;
      try {
        if (requireTransfer) assertMainSender(event, "minicode:window:restoreDetachedTarget");
        transferred = ctx.embeddedBrowserManager.transferViewToWindow({
          id: viewId,
          deepLinkUrl: deepLinkTarget.url,
          fromWindowInstanceId: record.windowInstanceId,
          toWindowInstanceId: targetRecord.windowInstanceId,
          ...(conversationId ? { fromConversationId: conversationId } : {}),
          toConversationId: conversationId,
        });
      } catch (error) {
        if (!requireTransfer) throw error;
      }
      if (transferred) {
        transferredViewId = transferred.id || viewId;
        handoff = transferred.handoff;
        if (deepLinkTarget.kind === "browser") {
          deepLinkTarget.viewId = transferredViewId;
        }
      }
    }
    if (requireTransfer && !transferredViewId) {
      if (creatingWindow && !targetWin.isDestroyed()) targetWin.destroy();
      return { restored: false };
    }
    ctx.focusMainWindow(targetWin);
    if (deepLinkTarget && typeof ctx.dispatchDeepLink === "function") {
      ctx.dispatchDeepLink(deepLinkTarget, targetWin, { handoff });
    }
    if (payload?.closeWindow === true && !win.isDestroyed?.()) {
      win.close?.();
    }
    return {
      restored: true,
      targetWindowInstanceId: targetRecord.windowInstanceId,
      ...(transferredViewId ? { viewId: transferredViewId, transferred: true } : {}),
    };
  }));

  for (const action of ["list", "discover", "save", "saveMany", "connect", "disconnect", "remove", "open", "logout", "authStatus", "validatePath"]) {
    const channel = `minicode:connections:${action}`;
    ipcMain.handle(channel, withMainSender(channel, async (_event, ...args) => {
      try {
        const value = await ctx.getRemoteDesktop()[action](...args);
        return { ok: true, value: ["connect", "disconnect", "open"].includes(action) ? undefined : value };
      } catch (error) {
        appendDesktopLog(`[desktop] ${channel}: ${error.message}`);
        return {
          ok: false,
          error: error.message,
          ...(error?.code ? { code: error.code } : {}),
          ...(error?.details ? { details: error.details } : {}),
        };
      }
    }));
  }

  ipcMain.on("minicode:window:unload:capture", withMainSyncSender("minicode:window:unload:capture", null, (event) => {
    event.returnValue = ctx.captureUnloadIntent(getWin(event));
  }));
  ipcMain.handle("minicode:window:unload:cancel", withMainSender("minicode:window:unload:cancel", (event, intentId) => {
    return ctx.cancelUnload(getWin(event), intentId);
  }));
  ipcMain.handle("minicode:window:unload:resume", withMainSender("minicode:window:unload:resume", (event, intentId) => {
    return ctx.resumeUnload(getWin(event), intentId);
  }));

  ipcMain.handle("minicode:window:minimize", withMainSender("minicode:window:minimize", (event) => {
    const win = getWin(event);
    if (!win || win.isDestroyed()) return false;
    win.minimize();
    return true;
  }));
  ipcMain.handle("minicode:window:focus", withMainSender("minicode:window:focus", (event) => {
    const win = getWin(event);
    if (!win || win.isDestroyed()) return false;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    if (process.platform === "darwin" && app && typeof app.focus === "function") {
      app.focus({ steal: true });
    }
    win.focus();
    return true;
  }));
  ipcMain.handle("minicode:window:state", withMainSender("minicode:window:state", event => ctx.getWindowState(getWin(event))));
  ipcMain.handle("minicode:window:setTitle", withMainSender("minicode:window:setTitle", (event, title) => {
    const win = getWin(event);
    if (!win || win.isDestroyed()) return "";
    if (typeof ctx.setWindowTitle === "function") {
      return ctx.setWindowTitle(win, title);
    }
    const normalized = typeof title === "string" ? title.replace(/[\r\n\0]+/g, " ").trim().slice(0, 160) : "";
    const nextTitle = normalized || "MiniCode";
    win.setTitle?.(nextTitle);
    return nextTitle;
  }));
  ipcMain.handle("minicode:window:setAlwaysOnTop", withMainSender("minicode:window:setAlwaysOnTop", (event, flag) => {
    const win = getWin(event);
    if (!win || win.isDestroyed()) return false;
    const pinned = Boolean(flag);
    const record = getWindowRecord(win);
    if (record?.popout && pinned) {
      win.setAlwaysOnTop(true, "floating");
    } else {
      win.setAlwaysOnTop(pinned);
    }
    return win.isAlwaysOnTop();
  }));
  ipcMain.handle("minicode:window:returnToMain", withMainSender("minicode:window:returnToMain", async (event, payload) => {
    const win = getWin(event);
    if (!win || win.isDestroyed()) return false;
    const conversationId = typeof payload === "string"
      ? payload.trim()
      : (typeof payload?.conversationId === "string" ? payload.conversationId.trim() : null);
    if (typeof ctx.returnPopoutToMain === "function") {
      return Boolean(await ctx.returnPopoutToMain(win, { conversationId: conversationId || null }));
    }
    const record = getWindowRecord(win);
    if (record?.popout) {
      win.hide?.();
      return true;
    }
    return false;
  }));
  ipcMain.on("minicode:window:initialAppearance", withMainSyncSender("minicode:window:initialAppearance", () => ({
    theme: "dark",
    systemThemeVariant: "dark",
    opaque: false,
    opaqueWindowSurfaceEnabled: false,
    supportsTranslucency: false,
    reducedMotionPreference: false,
    platform: process.platform,
    arch: process.arch || "",
  }), (event) => {
    event.returnValue = windowAppearance.getInitialAppearanceSnapshot(
      getWin(event),
      ctx.desktopPreferences?.getPreferences?.(),
    );
  }));
  ipcMain.handle("minicode:window:appearance:get", withMainSender("minicode:window:appearance:get", event => windowAppearance.get(getWin(event))));
  ipcMain.handle("minicode:window:fontFamilies", withMainSender("minicode:window:fontFamilies", () => systemFonts.listFontFamilies()));
  ipcMain.handle("minicode:window:fonts", withMainSender("minicode:window:fonts", async () => {
    const families = await systemFonts.listFontFamilies();
    return Array.isArray(families) ? families.map(item => item.family) : [];
  }));
  ipcMain.on("minicode:network:online", withMainEventSender("minicode:network:online", () => {
    ctx.getRemoteDesktop?.()?.onNetworkOnline?.();
  }));
  ipcMain.handle("minicode:power:setDisplaySleepBlock", withMainSender("minicode:power:setDisplaySleepBlock", (event, active) => {
    ctx.taskPresence?.setDisplaySleepBlock?.(event.sender, Boolean(active));
    return ctx.taskPresence?.getPowerSaveMode?.() ?? null;
  }));
  ipcMain.on("minicode:sidebar:bootstrap", withMainSyncSender("minicode:sidebar:bootstrap", () => ({ hosts: [], threads: [] }), (event) => {
    const bootstrap = ctx.threadCatalogStore?.getInitialSidebarBootstrap?.() ?? { hosts: [], threads: [] };
    event.returnValue = { ...bootstrap, threads: ctx.getThreadReadState?.()?.projectStartupRows(bootstrap.threads) ?? bootstrap.threads.map(row => ({ ...row, unread: undefined })) };
  }));
  ipcMain.handle("minicode:threadCatalog:upsert", withMainSender("minicode:threadCatalog:upsert", async (event, payload) => {
    const store = ctx.threadCatalogStore;
    if (!store || !payload || typeof payload !== "object") return { upserted: 0 };
    const record = getWindowRecord(getWin(event));
    const hostId = typeof payload.hostId === "string" && payload.hostId.trim()
      ? payload.hostId.trim()
      : (record?.remoteHostId || "local");
    const hostKind = payload.hostKind || (record?.remoteHostId ? (record.runtime?.remoteHost?.kind || "ssh") : "local");
    const displayName = payload.displayName || record?.runtime?.remoteHost?.displayName || (hostId === "local" ? "Local" : hostId);
    const removedThreadIds = Array.isArray(payload.removedThreadIds)
      ? payload.removedThreadIds.map(id => String(id || "").trim()).filter(Boolean)
      : [];
    const authoritativeSnapshot = payload.authoritativeSnapshot === true;
    const upserted = (Array.isArray(payload.threads) || removedThreadIds.length > 0 || authoritativeSnapshot)
      ? await store.upsertThreads(hostId, Array.isArray(payload.threads) ? payload.threads : [], {
        hostKind,
        displayName,
        removedThreadIds,
        authoritativeSnapshot,
      })
      : 0;
    if (Array.isArray(payload.turnSummaries)) {
      for (const summary of payload.turnSummaries) {
        if (summary && typeof summary === "object") {
          await store.upsertTurnSummary({ hostId, ...summary });
        }
      }
    }
    return { upserted };
  }));
  ipcMain.handle("minicode:threadCatalog:remove", withMainSender("minicode:threadCatalog:remove", async (event, payload) => {
    const store = ctx.threadCatalogStore;
    if (!store || !payload || typeof payload !== "object") return { removed: 0 };
    const record = getWindowRecord(getWin(event));
    const hostId = typeof payload.hostId === "string" && payload.hostId.trim()
      ? payload.hostId.trim()
      : (record?.remoteHostId || "local");
    const threadIds = [];
    if (typeof payload.threadId === "string" && payload.threadId.trim()) {
      threadIds.push(payload.threadId.trim());
    }
    if (Array.isArray(payload.threadIds)) {
      for (const raw of payload.threadIds) {
        const clean = String(raw || "").trim();
        if (clean) threadIds.push(clean);
      }
    }
    if (threadIds.length === 0) return { removed: 0 };
    const removed = await store.removeThread({ hostId, threadIds });
    return { removed };
  }));
  ipcMain.handle("minicode:threadCatalog:list", withMainSender("minicode:threadCatalog:list", async (_event, options) => {
    return (await ctx.threadCatalogStore?.listCatalog?.(options || {})) ?? [];
  }));
  ipcMain.handle("minicode:chatSearch:query", withMainSender("minicode:chatSearch:query", async (event, payload) => {
    const store = ctx.threadCatalogStore;
    const dbPath = store?.dbPath;
    if (!dbPath) return { query: String(payload?.query || ""), results: [], total: 0, hasMore: false, nextOffset: null };
    if (typeof store.ready === "function") {
      await store.ready().catch(() => {});
    }
    const streamChunks = Boolean(payload?.streamChunks);
    const searchId = typeof payload?.searchId === "string" && payload.searchId.trim()
      ? payload.searchId.trim().slice(0, 128)
      : null;
    const searchArgs = {
      dbPath,
      query: String(payload?.query || ""),
      hostIds: Array.isArray(payload?.hostIds) ? payload.hostIds : null,
      includeArchived: Boolean(payload?.includeArchived),
      limit: payload?.limit,
      offset: payload?.offset,
      maxScanRows: payload?.maxScanRows,
      ...(streamChunks ? { streamChunks: true, chunkSize: payload?.chunkSize } : {}),
    };
    return chatSearchWorker.query(searchArgs, {
      ownerKey: getWindowInstanceId(event) || "default",
      timeoutMs: 5_000,
      onChunk: streamChunks
        ? (items) => {
            if (!event.sender?.isDestroyed?.()) {
              event.sender.send("minicode:chatSearch:chunk", {
                searchId,
                query: searchArgs.query,
                items,
              });
            }
          }
        : null,
    });
  }));
  ipcMain.handle("minicode:window:appearance:set", withMainSender("minicode:window:appearance:set", (event, options) => windowAppearance.set(getWin(event), options)));

  ipcMain.handle("minicode:window:maximize", withMainSender("minicode:window:maximize", (event) => {
    const win = getWin(event);
    if (!win || win.isDestroyed()) return false;
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
    return true;
  }));

  ipcMain.handle("minicode:window:close", withMainSender("minicode:window:close", (event, source) => {
    const win = getWin(event);
    if (!win || win.isDestroyed()) return false;
    const closeSource = source === "keyboard" ? "keyboard" : "button";
    return ctx.requestCloseWindow(win, closeSource);
  }));

  // -----------------------------------------------------------------------
  // Notifications & deep links
  // -----------------------------------------------------------------------

  ipcMain.handle("minicode:notify", withMainSender("minicode:notify", (_event, payload) => {
    return typeof showDesktopNotification === "function"
      ? showDesktopNotification(payload, getWin(_event))
      : false;
  }));
  ipcMain.handle("minicode:notifications:hide", withMainSender("minicode:notifications:hide", (_event, selector) => {
    return hideDesktopNotifications(selector, getWin(_event));
  }));
  ipcMain.handle("minicode:notifications:getPermissionStatus", withMainSender("minicode:notifications:getPermissionStatus", () => {
    return typeof ctx.getNotificationPermissionStatus === "function"
      ? ctx.getNotificationPermissionStatus()
      : null;
  }));
  ipcMain.handle("minicode:notifications:openSettings", withMainSender("minicode:notifications:openSettings", () => {
    if (typeof ctx.openNotificationSettings !== "function") {
      throw new Error("Notification settings action unavailable");
    }
    return ctx.openNotificationSettings();
  }));
  const syncThreadMuteState = async (conversationId, muted) => {
    const id = typeof conversationId === "string" ? conversationId.trim() : "";
    if (!id) throw new Error("Thread id is required.");
    const mutedThreadIds = muted
      ? (ctx.desktopPreferences?.muteThread?.(id) ?? [id])
      : (ctx.desktopPreferences?.unmuteThread?.(id) ?? []);
    invalidatePreferenceReads();
    if (typeof ctx.getPetManager === "function") {
      try {
        const manager = await ctx.getPetManager();
        manager?.setNotificationMuted?.({ conversationId: id, muted });
      } catch { /* pet manager may not be initialized in headless tests */ }
    }
    if (muted && typeof hideDesktopNotifications === "function") {
      try { hideDesktopNotifications({ conversationId: id }, null); } catch { /* ignore */ }
    }
    sendToPreferenceWindows("minicode:notifications:mutedThreadsChanged", mutedThreadIds);
    if (typeof ctx.desktopPreferences?.getPreferences === "function") {
      await publishPreferences();
    }
    return { conversationId: id, muted, mutedThreadIds };
  };
  ipcMain.handle("minicode:notifications:muteThread", withMainSender("minicode:notifications:muteThread", (_event, conversationId) => syncThreadMuteState(conversationId, true)));
  ipcMain.handle("minicode:notifications:unmuteThread", withMainSender("minicode:notifications:unmuteThread", (_event, conversationId) => syncThreadMuteState(conversationId, false)));
  ipcMain.handle("minicode:notifications:isThreadMuted", withMainSender("minicode:notifications:isThreadMuted", (_event, conversationId) => {
    return Boolean(ctx.desktopPreferences?.isThreadMuted?.(conversationId));
  }));
  ipcMain.handle("minicode:notifications:getMutedThreads", withMainSender("minicode:notifications:getMutedThreads", () => {
    return ctx.desktopPreferences?.getMutedThreadIds?.() ?? [];
  }));
  ipcMain.handle("minicode:shortcuts:checkConflicts", withMainSender("minicode:shortcuts:checkConflicts", (_event, payload = {}) => {
    const keymap = payload?.keymap && typeof payload.keymap === "object"
      ? payload.keymap
      : (ctx.desktopPreferences?.getShortcutKeymap?.() ?? {});
    const extraBindings = payload?.extraBindings && typeof payload.extraBindings === "object" ? payload.extraBindings : {};
    return {
      conflicts: ctx.desktopPreferences?.detectShortcutConflicts?.(keymap, { extraBindings }) ?? [],
      coexistenceGroups: ctx.desktopPreferences?.SHORTCUT_COEXISTENCE_GROUPS ?? [],
    };
  }));
  // Source eip.subscribe's latest async read and live callback guards; see NOTICE.
  let preferenceReadSequence = 0;
  let preferencePublicationSequence = 0;
  let localHistoryCompressionEnabled;
  let localHistoryCompressionLocked;
  const invalidatePreferenceReads = () => {
    preferenceReadSequence++;
    localHistoryCompressionEnabled = undefined;
  };
  const currentPreferencesSnapshot = () => {
    const base = { ...ctx.desktopPreferences.getPreferences(), systemLocale: app.getLocale() };
    if (typeof localHistoryCompressionEnabled === "boolean") {
      base.localHistoryCompression = localHistoryCompressionEnabled;
    }
    if (typeof localHistoryCompressionLocked === "boolean") {
      base.localHistoryCompressionLocked = localHistoryCompressionLocked;
    }
    return base;
  };
  const preferencesSnapshot = async () => {
    const request = ++preferenceReadSequence;
    if (typeof ctx.readLocalHistoryCompressionFeature === "function") {
      try {
        const feature = await ctx.readLocalHistoryCompressionFeature();
        if (request === preferenceReadSequence && feature && typeof feature.enabled === "boolean") {
          ctx.desktopPreferences.syncLocalHistoryCompressionCache?.(feature.enabled);
          localHistoryCompressionEnabled = feature.enabled;
          localHistoryCompressionLocked = feature.locked;
        }
      } catch {
        // Keep the latest committed cache when feature config is temporarily unavailable.
      }
    }
    return currentPreferencesSnapshot();
  };
  const preferenceWindows = () => ctx.getPreferenceWindows?.() || ctx.getMainWindows?.() || [];
  const sendToPreferenceWindows = (channel, snapshot) => {
    for (const window of preferenceWindows()) {
      const contents = window?.webContents;
      if (!contents || window.isDestroyed?.() || contents.isDestroyed?.()) continue;
      if (!preferenceWindows().some(current => current === window && current.webContents === contents)) continue;
      contents.send?.(channel, snapshot);
    }
  };
  const publishPreferences = async () => {
    const request = ++preferencePublicationSequence;
    await preferencesSnapshot();
    const snapshot = currentPreferencesSnapshot();
    // A getter can supersede a feature read without cancelling a saved change.
    if (request === preferencePublicationSequence) {
      sendToPreferenceWindows("minicode:preferences:changed", snapshot);
    }
    return snapshot;
  };
  let discoveringPreferenceTargets;
  const preferenceTargets = () => {
    if (!discoveringPreferenceTargets) {
      discoveringPreferenceTargets = (async () => {
        const installed = await ctx.desktopPreferences.fileOpenTargets();
        const fileOpenTargets = await Promise.all(installed.map(async ({ id, label, icon, iconPath, kind, hidden }) => {
          const nativeIcon = iconPath ? await app.getFileIcon(iconPath, { size: "small" }) : null;
          return { id, label, kind, hidden, icon: nativeIcon && !nativeIcon.isEmpty() ? nativeIcon.toDataURL() : icon };
        }));
        return { fileOpenTargets, terminalShellTargets: ctx.desktopPreferences.terminalShellTargets().map(({ id, label }) => ({ id, label })) };
      })().finally(() => { discoveringPreferenceTargets = undefined; });
    }
    return discoveringPreferenceTargets;
  };
  ipcMain.handle("minicode:preferences:get", withMainSender("minicode:preferences:get", () => preferencesSnapshot()));
  ipcMain.handle("minicode:taskPresence:update", withMainSender("minicode:taskPresence:update", (event, snapshot) => {
    const record = getWindowRecord(getWin(event));
    ctx.taskPresence.update(event.sender, snapshot, record.remoteHostId);
  }));
  ipcMain.handle("minicode:taskPresence:updateThreadTitle", withMainSender("minicode:taskPresence:updateThreadTitle", (event, conversationIdOrPayload, maybeTitle) => {
    const record = getWindowRecord(getWin(event));
    const conversationId = typeof conversationIdOrPayload === "object" && conversationIdOrPayload !== null
      ? conversationIdOrPayload.conversationId
      : conversationIdOrPayload;
    const title = typeof conversationIdOrPayload === "object" && conversationIdOrPayload !== null
      ? conversationIdOrPayload.title
      : maybeTitle;
    return Boolean(ctx.taskPresence.updateThreadTitle(record.remoteHostId ?? null, conversationId, title));
  }));
  ipcMain.handle("minicode:taskPresence:clear", withMainSender("minicode:taskPresence:clear", event => ctx.taskPresence.releaseOwner(event.sender.id)));
  ipcMain.handle("minicode:preferences:getTargets", withMainSender("minicode:preferences:getTargets", () => preferenceTargets()));
  ipcMain.on("minicode:preferences:initializeSidebarWidth", withMainSyncSender("minicode:preferences:initializeSidebarWidth", null, (event, legacyWidth) => {
    const result = ctx.desktopPreferences.initializeSidebarWidth(legacyWidth);
    if (result.error) appendDesktopLog(`[desktop] Sidebar width migration failed: ${result.error}`);
    event.returnValue = result;
  }));
  ipcMain.handle("minicode:preferences:getDockIconPreviews", withMainSender("minicode:preferences:getDockIconPreviews", () => ctx.dockIcon.getPreviews()));
  const withDictationSender = (channel, handler) => (event, ...args) => {
    const setup = ctx.dictationSetup?.getWindowForSender(event.sender);
    if (!setup) return withMainSender(channel, handler)(event, ...args);
    assertWindowSender(event, setup, channel);
    assertIpcCapability(channel, { logger: appendDesktopLog });
    return handler(event, ...args);
  };
  const withDictationSetupSender = (channel, handler) => (event, ...args) => {
    assertWindowSender(event, ctx.dictationSetup?.getWindowForSender(event.sender), channel);
    assertIpcCapability(channel, { logger: appendDesktopLog });
    return handler(event, ...args);
  };
  ipcMain.handle("minicode:dictation:get", withDictationSender("minicode:dictation:get", () => ctx.dictationHotkeys.get()));
  ipcMain.handle("minicode:dictation:getPreferences", withDictationSender("minicode:dictation:getPreferences", () => ctx.desktopPreferences.getDictationPreferences()));
  ipcMain.handle("minicode:dictation:getSetup", withDictationSender("minicode:dictation:getSetup", () => ctx.dictationHotkeys.getSetup()));
  ipcMain.handle("minicode:dictation:openSetup", withMainSender("minicode:dictation:openSetup", event => ctx.dictationHotkeys.openSetup(event.sender.id)));
  ipcMain.handle("minicode:dictation:requestPermission", withDictationSender("minicode:dictation:requestPermission", (_event, permission) => ctx.dictationHotkeys.requestPermission(permission)));
  ipcMain.handle("minicode:dictation:enable", withDictationSender("minicode:dictation:enable", () => ctx.dictationHotkeys.enable()));
  ipcMain.handle("minicode:dictation:trialPress", withDictationSetupSender("minicode:dictation:trialPress", (event, value) => ctx.dictationHotkeys.trialPress(event.sender.id, value)));
  ipcMain.handle("minicode:dictation:trialCancel", withDictationSetupSender("minicode:dictation:trialCancel", event => ctx.dictationHotkeys.trialCancel(event.sender.id)));
  ipcMain.handle("minicode:dictation:closeSetup", withDictationSetupSender("minicode:dictation:closeSetup", event => ctx.dictationSetup.close(event.sender)));
  ipcMain.handle("minicode:dictation:getLocalRuntime", withDictationSender("minicode:dictation:getLocalRuntime", () => {
    const { apiBaseUrl, runtimeToken, revision } = ctx.getBackendRuntimeConfig();
    return { apiBaseUrl, runtimeToken, revision };
  }));
  ipcMain.handle("minicode:dictation:openProviderSettings", withDictationSender("minicode:dictation:openProviderSettings", async event => {
    const source = getWin(event);
    let target = source && !getWindowRecord(source).remoteHostId ? source
      : ctx.getMainWindows().find(window => !getWindowRecord(window).remoteHostId);
    if (target) {
      getWindowRecord(target).pendingProviderSettings = true;
      target.webContents.send("minicode:menu:settings", { tab: "provider" });
    }
    else target = await ctx.createNewWindow({ settingsTab: "provider" });
    ctx.focusMainWindow(target);
    return true;
  }));
  ipcMain.handle("minicode:dictation:consumeProviderSettings", withMainSender("minicode:dictation:consumeProviderSettings", event => {
    const record = getWindowRecord(getWin(event));
    const pending = record.pendingProviderSettings;
    record.pendingProviderSettings = false;
    return pending;
  }));
  ipcMain.handle("minicode:dictation:migratePreferences", withMainSender("minicode:dictation:migratePreferences", async (event, legacy) => {
    const record = getWindowRecord(getWin(event));
    ctx.desktopPreferences.migrateDictationPreferences(record.remoteHostId ? `remote:${record.remoteHostId}` : "local", legacy);
    invalidatePreferenceReads();
    return publishPreferences();
  }));
  ipcMain.handle("minicode:dictation:configure", withMainSender("minicode:dictation:configure", (_event, patch) => {
    if (Object.keys(patch).some(key => !["holdHotkey", "toggleHotkey"].includes(key)) || Object.values(patch).some(value => typeof value !== "string")) throw new Error("Invalid dictation shortcut configuration");
    return ctx.dictationHotkeys.configure(patch);
  }));
  ipcMain.handle("minicode:dictation:suspend", withMainSender("minicode:dictation:suspend", (event, value) => ctx.dictationHotkeys.suspend(event.sender.id, value === true)));
  ipcMain.handle("minicode:dictation:captureShortcut", withMainSender("minicode:dictation:captureShortcut", (event, value) => {
    if (value && (!getWin(event).isFocused() || !event.sender.isFocused())) throw new Error("The shortcut field no longer owns the focused MiniCode window.");
    return ctx.dictationHotkeys.captureShortcut(event.sender.id, value);
  }));
  ipcMain.handle("minicode:dictation:started", withDictationSender("minicode:dictation:started", (event, token) => ctx.dictationHotkeys.started(event.sender.id, token)));
  ipcMain.handle("minicode:dictation:insert", withDictationSender("minicode:dictation:insert", (event, token, text) => ctx.dictationHotkeys.insert(event.sender.id, token, text)));
  ipcMain.handle("minicode:dictation:complete", withDictationSender("minicode:dictation:complete", (event, token) => ctx.dictationHotkeys.complete(event.sender.id, token)));
  ipcMain.handle("minicode:preferences:getStartupStatus", withMainSender("minicode:preferences:getStartupStatus", () => systemSettings.getStartupStatus(app)));
  ipcMain.handle("minicode:preferences:openStartupSettings", withMainSender("minicode:preferences:openStartupSettings", () => systemSettings.openStartupSettings(shell)));
  ipcMain.handle("minicode:preferences:getOpenSourceLicenses", withMainSender("minicode:preferences:getOpenSourceLicenses", async (_event, options) => {
    if (typeof systemSettings.getOpenSourceLicensesAsync === "function") {
      if (options && typeof options === "object") {
        return systemSettings.getOpenSourceLicensesAsync(app, options);
      }
      const res = await systemSettings.getOpenSourceLicensesAsync(app, { full: true });
      return res?.text ?? "";
    }
    return systemSettings.getOpenSourceLicenses(app);
  }));
  ipcMain.handle("minicode:preferences:pickNotificationSound", withMainSender("minicode:preferences:pickNotificationSound", (event, title) => (
    notificationSounds.pickSound(dialog, getWin(event), { title })
  )));
  ipcMain.handle("minicode:preferences:previewNotificationSound", withMainSender("minicode:preferences:previewNotificationSound", (event, sound) => {
    if (!notificationSounds.isNotificationSound(sound)) throw new TypeError("Unsupported notification sound.");
    return notificationSounds.previewSound(sound, app.getPath("userData"), event.sender);
  }));
  ipcMain.handle("minicode:preferences:importNotificationSound", withMainSender("minicode:preferences:importNotificationSound", (_event, payload) => (
    notificationSounds.importSound(payload, app.getPath("userData"))
  )));
  ipcMain.handle("minicode:preferences:set", withMainSender("minicode:preferences:set", async (_event, patch) => {
    const previousPrefs = ctx.desktopPreferences.getPreferences();
    let effectivePatch = patch && typeof patch === "object" ? { ...patch } : {};
    if ("localHistoryCompression" in effectivePatch && typeof ctx.writeLocalHistoryCompressionFeature === "function") {
      invalidatePreferenceReads();
      const requested = Boolean(effectivePatch.localHistoryCompression);
      const written = await ctx.writeLocalHistoryCompressionFeature(requested);
      const confirmed = typeof written === "boolean"
        ? written
        : (typeof written?.enabled === "boolean" ? written.enabled : requested);
      effectivePatch = { ...effectivePatch, localHistoryCompression: confirmed };
    }
    if ("popoutWindowShortcut" in effectivePatch) ctx.popoutWindow.update(effectivePatch);
    else ctx.desktopPreferences.setPreferences(effectivePatch);
    invalidatePreferenceReads();
    if ("dockIconPreference" in effectivePatch) ctx.dockIcon.sync();
    if ("localeOverride" in effectivePatch) ctx.onLocaleChanged();
    if ("macMenuBarEnabled" in effectivePatch || "preventSleepWhileRunning" in effectivePatch) ctx.taskPresence.syncPreferences();
    if ("miniQuickChatEnabled" in effectivePatch) ctx.appshots?.syncFeatureState?.();
    if ("localHistoryCompression" in effectivePatch || "autoArchiveAfterDays" in effectivePatch) {
      ctx.getGeneralMaintenance?.()?.syncPreferences?.(effectivePatch, { deferCompression: true });
    }
    if ("miniQuickChatEnabled" in patch || "miniQuickChatHotkey" in patch) {
      const nextHotkey = ctx.desktopPreferences.getPreferences().miniQuickChatHotkey;
      void ctx.miniQuickChat?.registerGlobalHotkeyAsync(nextHotkey).catch(() => {});
    }
    if (("petVisibility" in patch || "openAvatarOverlayShortcut" in patch) && typeof ctx.getPetManager === "function") {
      const manager = await ctx.getPetManager();
      if (manager) {
        const petPatch = {};
        if ("petVisibility" in patch) petPatch.petVisibility = patch.petVisibility;
        if ("openAvatarOverlayShortcut" in patch) petPatch.openAvatarOverlayShortcut = patch.openAvatarOverlayShortcut;
        try {
          await manager.update(petPatch);
        } catch (error) {
          const rollback = {};
          if ("petVisibility" in patch) rollback.petVisibility = previousPrefs.petVisibility;
          if ("openAvatarOverlayShortcut" in patch) rollback.openAvatarOverlayShortcut = previousPrefs.openAvatarOverlayShortcut;
          try {
            ctx.desktopPreferences.setPreferences(rollback);
            invalidatePreferenceReads();
          } catch { /* ignore rollback error */ }
          throw error;
        }
      }
    }
    if ("mutedThreadIds" in patch) {
      const prevMutedSet = new Set(Array.isArray(previousPrefs.mutedThreadIds) ? previousPrefs.mutedThreadIds : []);
      const nextMutedIds = ctx.desktopPreferences.getMutedThreadIds?.()
        ?? ctx.desktopPreferences.getPreferences().mutedThreadIds
        ?? [];
      const nextMutedSet = new Set(nextMutedIds);
      const addedMuted = nextMutedIds.filter((id) => !prevMutedSet.has(id));
      const removedMuted = [...prevMutedSet].filter((id) => !nextMutedSet.has(id));
      if (addedMuted.length > 0 || removedMuted.length > 0) {
        if (typeof ctx.getPetManager === "function") {
          try {
            const manager = await ctx.getPetManager();
            for (const id of addedMuted) {
              manager?.setNotificationMuted?.({ conversationId: id, muted: true });
            }
            for (const id of removedMuted) {
              manager?.setNotificationMuted?.({ conversationId: id, muted: false });
            }
          } catch { /* pet manager may not be initialized in headless tests */ }
        }
        if (typeof hideDesktopNotifications === "function") {
          for (const id of addedMuted) {
            try { hideDesktopNotifications({ conversationId: id }, null); } catch { /* ignore */ }
          }
        }
        sendToPreferenceWindows("minicode:notifications:mutedThreadsChanged", nextMutedIds);
      }
    }
    if ("shortcutKeymap" in patch && patch.shortcutKeymap && typeof patch.shortcutKeymap === "object") {
      if (typeof ctx.dictationHotkeys?.syncFromKeymap === "function") {
        try {
          await ctx.dictationHotkeys.syncFromKeymap(patch.shortcutKeymap, { replaceAll: true });
        } catch (error) {
          try {
            ctx.desktopPreferences.setPreferences({ shortcutKeymap: previousPrefs.shortcutKeymap });
            invalidatePreferenceReads();
          } catch { /* ignore rollback error */ }
          throw error;
        }
      }
    }
    return publishPreferences();
  }));
  ipcMain.handle("minicode:preferences:chooseTaskDirectory", withMainSender("minicode:preferences:chooseTaskDirectory", async (event) => {
    const result = await dialog.showOpenDialog(getWin(event), { title: "无项目任务文件夹", properties: ["openDirectory", "createDirectory"], defaultPath: ctx.desktopPreferences.getPreferences().defaultTaskDirectory });
    if (result.canceled) return null;
    const selected = fs.realpathSync(result.filePaths[0]);
    ctx.desktopPreferences.setPreferences({ defaultTaskDirectory: selected });
    invalidatePreferenceReads();
    return publishPreferences();
  }));
  ipcMain.handle("minicode:browser:history", withMainSender("minicode:browser:history", (_event, query) => ctx.browserHistory.search(query)));
  ipcMain.handle("minicode:browser:removeHistory", withMainSender("minicode:browser:removeHistory", (_event, ids) => (
    typeof ctx.browserHistory.removeAsync === "function" ? ctx.browserHistory.removeAsync(ids) : ctx.browserHistory.remove(ids)
  )));
  const broadcastBookmarksChanged = () => {
    const items = ctx.browserBookmarks?.list?.() ?? [];
    const library = ctx.browserBookmarks?.getLibrary?.() ?? null;
    for (const window of ctx.getMainWindows?.() || []) {
      if (window && !window.isDestroyed?.()) {
        try {
          window.webContents?.send?.("minicode:browser:bookmarksChanged", items);
          window.webContents?.send?.("minicode:browser:bookmarkLibraryChanged", library);
        } catch {}
      }
    }
  };
  ipcMain.handle("minicode:browser:bookmarkLibrary", withMainSender("minicode:browser:bookmarkLibrary", () => ctx.browserBookmarks?.getLibrary?.() ?? null));
  ipcMain.handle("minicode:browser:bookmarkAction", withMainSender("minicode:browser:bookmarkAction", async (_event, action) => {
    const result = await ctx.browserBookmarks?.action?.(action) ?? { ok: false, reason: "storage-unavailable" };
    if (result.ok) broadcastBookmarksChanged();
    return result;
  }));
  ipcMain.handle("minicode:browser:bookmarks", withMainSender("minicode:browser:bookmarks", (_event, query) => ctx.browserBookmarks?.list?.(query) ?? []));
  ipcMain.handle("minicode:browser:addBookmark", withMainSender("minicode:browser:addBookmark", (_event, item) => {
    const added = ctx.browserBookmarks?.add?.(item) ?? null;
    if (added) broadcastBookmarksChanged();
    return added;
  }));
  ipcMain.handle("minicode:browser:updateBookmark", withMainSender("minicode:browser:updateBookmark", (_event, idOrPatch, patch) => {
    const updated = ctx.browserBookmarks?.update?.(idOrPatch, patch) ?? null;
    if (updated) broadcastBookmarksChanged();
    return updated;
  }));
  ipcMain.handle("minicode:browser:removeBookmarks", withMainSender("minicode:browser:removeBookmarks", (_event, ids) => {
    const removed = ctx.browserBookmarks?.remove?.(ids) ?? false;
    if (removed) broadcastBookmarksChanged();
    return removed;
  }));
  ipcMain.handle("minicode:browser:importBookmarks", withMainSender("minicode:browser:importBookmarks", (_event, itemsOrPayload, options) => {
    const result = ctx.browserBookmarks?.importBookmarks?.(itemsOrPayload, options) ?? {
      imported: 0,
      skippedExisting: 0,
      skippedInvalid: 0,
      total: 0,
      bookmarks: [],
    };
    if (result && result.imported > 0) broadcastBookmarksChanged();
    return result;
  }));
  ipcMain.handle("minicode:browser:clearBookmarks", withMainSender("minicode:browser:clearBookmarks", () => {
    const cleared = ctx.browserBookmarks?.clear?.() ?? false;
    if (cleared) broadcastBookmarksChanged();
    return cleared;
  }));
  ipcMain.handle("minicode:browserProfileImport:list", withMainSender("minicode:browserProfileImport:list", () => {
    if (ctx.browserProfileImport?.isImportAllowed?.() === false) return [];
    return ctx.browserProfileImport.listImportableBrowserProfiles();
  }));
  ipcMain.handle("minicode:browserProfileImport:import", withMainSender("minicode:browserProfileImport:import", async (_event, request) => {
    if (ctx.browserProfileImport?.isImportAllowed?.() === false) {
      throw new Error("External browser settings import is disabled by policy");
    }
    const result = await ctx.browserProfileImport.importBrowserProfile(request);
    if (result?.bookmarks?.imported > 0) broadcastBookmarksChanged();
    return result;
  }));
  ipcMain.handle("minicode:browserProfileImport:isAllowed", withMainSender("minicode:browserProfileImport:isAllowed", () => ctx.browserProfileImport?.isImportAllowed?.() ?? true));
  for (const method of ["listPasswords", "getPassword", "savePassword", "removePassword", "undoRemovePassword", "listContacts", "saveContact", "removeContact", "setAutofillSettings"]) {
    const channel = `minicode:browserPersonalData:${method}`;
    ipcMain.handle(channel, withMainSender(channel, (_event, request) => ctx.browserPersonalData[method](request)));
  }
  ipcMain.handle("minicode:embeddedBrowser:listSitePermissions", withMainSender("minicode:embeddedBrowser:listSitePermissions", () => ctx.embeddedBrowserManager.listSitePermissions()));
  ipcMain.handle("minicode:embeddedBrowser:getSitePolicy", withMainSender("minicode:embeddedBrowser:getSitePolicy", () => ctx.embeddedBrowserManager.getSitePolicy()));
  ipcMain.handle("minicode:embeddedBrowser:setSitePolicy", withMainSender("minicode:embeddedBrowser:setSitePolicy", (_event, request) => ctx.embeddedBrowserManager.setSitePolicy(request)));
  ipcMain.handle("minicode:embeddedBrowser:setPermissionPromptMode", withMainSender("minicode:embeddedBrowser:setPermissionPromptMode", (event, mode) => ctx.embeddedBrowserManager.setPermissionPromptMode(event.sender.id, mode)));
  ipcMain.handle("minicode:embeddedBrowser:respondPermission", withMainSender("minicode:embeddedBrowser:respondPermission", (event, request) => ctx.embeddedBrowserManager.respondGuestPermission(request, event.sender.id)));
  ipcMain.handle("minicode:embeddedBrowser:removeSiteDevice", withMainSender("minicode:embeddedBrowser:removeSiteDevice", (_event, request) => ctx.embeddedBrowserManager.removeSiteDevice(request)));
  ipcMain.on("minicode:browserPassword:submitted", (event, request) => {
    try { void ctx.embeddedBrowserManager?.handlePasswordSubmission?.(event, request); } catch {}
  });
  ipcMain.on("minicode:browserLink:click", (event, request) => {
    try { event.returnValue = Boolean(ctx.embeddedBrowserManager?.handleLinkClick?.(event, request)); }
    catch { event.returnValue = false; }
  });
  ipcMain.on("minicode:browserNav:mouseNavigation", (event, request) => {
    try { ctx.embeddedBrowserManager?.handleMouseNavigation?.(event, request); } catch {}
  });
  ipcMain.on("minicode:browserImageDrag:started", (event, request) => {
    try { ctx.embeddedBrowserManager?.handleImageDragStarted?.(event, request); } catch {}
  });
  ipcMain.on("minicode:browserImageDrag:ended", (event, request) => {
    try { ctx.embeddedBrowserManager?.handleImageDragEnded?.(event, request); } catch {}
  });
  if (typeof ipcMain.removeAllListeners === "function") {
    ipcMain.removeAllListeners("minicode:browserAnnotation:getPolicy");
    ipcMain.removeAllListeners("minicode:browserWebMcp:getPolicy");
    ipcMain.removeAllListeners("minicode:browserWebMcp:toolChange");
  }
  ipcMain.on("minicode:browserAnnotation:getPolicy", (event, request) => {
    try {
      event.returnValue = ctx.embeddedBrowserManager?.getAnnotationPolicy?.(event, request)
        ?? { enabled: true, allowSiteApi: true, canUseAnnotationMultiSelect: true };
    } catch {
      event.returnValue = { enabled: true, allowSiteApi: true, canUseAnnotationMultiSelect: true };
    }
  });
  ipcMain.on("minicode:browserAnnotation:event", (event, request) => {
    try { ctx.embeddedBrowserManager?.handleAnnotationEvent?.(event, request); } catch {}
  });
  ipcMain.on("minicode:browserWebMcp:getPolicy", (event, request) => {
    try {
      event.returnValue = ctx.embeddedBrowserManager?.getWebMcpPolicy?.(event, request)
        ?? { enabled: true, limits: { maxTools: 64, maxTotalDescriptorBytes: 262144 } };
    } catch {
      event.returnValue = { enabled: true, limits: { maxTools: 64, maxTotalDescriptorBytes: 262144 } };
    }
  });
  ipcMain.on("minicode:browserWebMcp:toolChange", (event, request) => {
    try { ctx.embeddedBrowserManager?.handleWebMcpToolChange?.(event, request); } catch {}
  });
  ipcMain.handle("minicode:embeddedBrowser:removeSitePermissions", withMainSender("minicode:embeddedBrowser:removeSitePermissions", (_event, request) => ctx.embeddedBrowserManager.removeSitePermissions(request)));
  ipcMain.handle("minicode:mcpApp:prepare", withMainSender("minicode:mcpApp:prepare", (event, frameUrl, options) => {
    const apiBaseUrl = ctx.getRuntimeConfig(getWin(event)).apiBaseUrl;
    return options === undefined
      ? ctx.getMcpAppSandbox().prepare(event.sender.id, frameUrl, apiBaseUrl)
      : ctx.getMcpAppSandbox().prepare(event.sender.id, frameUrl, apiBaseUrl, options);
  }));
  ipcMain.handle("minicode:mcpApp:release", withMainSender("minicode:mcpApp:release", (event, id) => ctx.getMcpAppSandbox().release(event.sender.id, id)));
  ipcMain.handle("minicode:mcpApp:clearData", withMainSender("minicode:mcpApp:clearData", () => ctx.getMcpAppSandbox().clearData()));
  ipcMain.handle("minicode:mcpApp:setPermissionDeclarations", withMainSender("minicode:mcpApp:setPermissionDeclarations", (event, id, declarations) => {
    return ctx.getMcpAppSandbox().setPermissionDeclarations?.(event.sender.id, id, declarations) ?? false;
  }));
  ipcMain.handle("minicode:mcpApp:setAnnotationState", withMainSender("minicode:mcpApp:setAnnotationState", (event, id, state) => {
    return ctx.getMcpAppSandbox().setAnnotationState?.(event.sender.id, id, state) ?? false;
  }));
  ipcMain.handle("minicode:mcpApp:getDiagnostics", withMainSender("minicode:mcpApp:getDiagnostics", (event, id) => {
    return ctx.getMcpAppSandbox().getDiagnostics?.(event.sender.id, id) ?? [];
  }));
  ipcMain.handle("minicode:mcpApp:copyDashboardChart", withMainSender("minicode:mcpApp:copyDashboardChart", (event, identity, bytes) => {
    return ctx.getMcpAppSandbox().copyDashboardChart?.(event.sender.id, identity, bytes) ?? false;
  }));
  ipcMain.handle("minicode:visualization:registration", withMainSender("minicode:visualization:registration", () => ctx.getVisualizationSandbox().registration()));
  ipcMain.handle("minicode:visualization:prepare", withMainSender("minicode:visualization:prepare", (event, request) => ctx.getVisualizationSandbox().prepare(event.sender.id, request)));
  ipcMain.handle("minicode:visualization:release", withMainSender("minicode:visualization:release", (event, id) => ctx.getVisualizationSandbox().release(event.sender.id, id)));
  ipcMain.handle("minicode:visualization:consume-user-gesture", withMainSender("minicode:visualization:consume-user-gesture", (event, request) => ctx.getVisualizationSandbox().consumeUserGesture(event.sender.id, request)));
  ipcMain.handle("minicode:visualization:getDiagnostics", withMainSender("minicode:visualization:getDiagnostics", (event, id) => {
    return ctx.getVisualizationSandbox().getDiagnostics?.(event.sender.id, id) ?? [];
  }));
  ipcMain.handle("minicode:visualization:setNetworkPolicy", withMainSender("minicode:visualization:setNetworkPolicy", (event, id, policy) => {
    return ctx.getVisualizationSandbox().setNetworkPolicy?.(event.sender.id, id, policy) ?? false;
  }));
  ipcMain.handle("minicode:visualization:setLifecycle", withMainSender("minicode:visualization:setLifecycle", (event, id, state) => {
    return ctx.getVisualizationSandbox().setGuestLifecycle?.(event.sender.id, id, state) ?? { ok: false, reason: "unsupported" };
  }));
  ipcMain.handle("minicode:visualization:find", withMainSender("minicode:visualization:find", (event, id, text, options) => {
    return ctx.getVisualizationSandbox().findInPage?.(event.sender.id, id, text, options) ?? { ok: false, requestId: null };
  }));
  ipcMain.handle("minicode:visualization:stopFind", withMainSender("minicode:visualization:stopFind", (event, id, action) => {
    return ctx.getVisualizationSandbox().stopFindInPage?.(event.sender.id, id, action) ?? false;
  }));
  ipcMain.handle("minicode:embeddedBrowser:getBrowsingDataSummary", withMainSender("minicode:embeddedBrowser:getBrowsingDataSummary", (_event, timeRange) => ctx.embeddedBrowserManager.getBrowsingDataSummary(timeRange)));
  ipcMain.handle("minicode:embeddedBrowser:clearBrowsingData", withMainSender("minicode:embeddedBrowser:clearBrowsingData", (_event, request) => ctx.embeddedBrowserManager.clearBrowsingData(request)));
  ipcMain.handle("minicode:embeddedBrowser:capture", withMainSender("minicode:embeddedBrowser:capture", async (event, payload) => {
    try {
      return await ctx.embeddedBrowserManager.capture(browserPayload(event, payload));
    } catch (error) {
      // An already dismissed menu no longer needs a frame. Use the renderer's
      // empty image result, without suppressing capture or authorization errors.
      if (payload?.purpose === "occlusion" && error?.code === "ERR_BROWSER_OCCLUSION_SUPERSEDED") {
        return { data: "", mimeType: "image/png", width: 0, height: 0, url: "" };
      }
      throw error;
    }
  }));
  ipcMain.handle("minicode:openPreferredPath", withMainSender("minicode:openPreferredPath", async (_event, target, line, options = {}) => {
    const resolved = assertReadablePath(target, "File open target");
    const workspaceRoot = options.workspaceRoot ? assertReadablePath(options.workspaceRoot, "File open workspace") : undefined;
    let targetId = options.targetId ?? ctx.desktopPreferences.preferredFileOpenTarget(workspaceRoot);
    const shouldPersistPreferredTarget = options.persistPreferredTargetPath
      && (options.targetId != null || ctx.desktopPreferences.preferredFileOpenTarget(options.persistPreferredTargetPath) == null);
    const persistPreferredTarget = async () => {
      const preferredPath = assertReadablePath(options.persistPreferredTargetPath, "Preferred file open workspace");
      ctx.desktopPreferences.setPreferredFileOpenTarget(preferredPath, targetId);
      invalidatePreferenceReads();
      await publishPreferences();
    };
    if (targetId === "minicode") {
      if (shouldPersistPreferredTarget) await persistPreferredTarget();
      return { openInEditor: true, path: resolved };
    }
    let nativePathTarget = null;
    if (options.targetId == null) {
      if (fs.statSync(resolved).isDirectory()) targetId = "fileManager";
      else if (
        typeof isNativeOpenFileExtension === "function"
          ? isNativeOpenFileExtension(resolved)
          : nativeFileExtensions.includes(path.extname(resolved).slice(1).toLowerCase())
      ) {
        targetId = "system";
        if (typeof resolveFileOpenTargetForPath === "function") {
          nativePathTarget = await resolveFileOpenTargetForPath(resolved).catch(() => null);
        }
      }
    }
    const opener = await ctx.desktopPreferences.fileOpenTarget(targetId);
    if (!opener) throw new Error("The selected file application is no longer installed.");
    if (shouldPersistPreferredTarget) await persistPreferredTarget();
    await openInTarget(opener, resolved, line, options.column);
    return {
      openInEditor: false,
      path: resolved,
      ...(nativePathTarget?.recommendedTargetId ? {
        recommendedTarget: {
          id: nativePathTarget.recommendedTargetId,
          bundleId: nativePathTarget.bundleId || null,
          label: nativePathTarget.label,
          appPath: nativePathTarget.appPath || null,
        },
      } : {}),
    };
  }));

  ipcMain.handle("minicode:saveFile", withMainSender("minicode:saveFile", async (event, filename, bytes) => {
    if (typeof filename !== "string" || !filename.trim() || !(bytes instanceof Uint8Array)) {
      throw new Error("Saving a file requires a filename and its original bytes.");
    }
    const result = await dialog.showSaveDialog(getWin(event), {
      defaultPath: path.join(app.getPath("downloads"), path.basename(filename)),
    });
    if (result.canceled) return false;
    await fs.promises.writeFile(result.filePath, bytes);
    return true;
  }));

  ipcMain.handle("minicode:feedback:pickSavePath", withMainSender("minicode:feedback:pickSavePath", async (event, defaultName) => {
    const name = typeof defaultName === "string" && defaultName.trim() ? path.basename(defaultName.trim()) : "minicode-feedback.zip";
    const result = await dialog.showSaveDialog(getWin(event), {
      title: "保存诊断信息",
      defaultPath: path.join(app.getPath("downloads"), name),
      filters: [{ name: "ZIP", extensions: ["zip"] }],
    });
    if (result.canceled || !result.filePath) return "";
    return path.resolve(result.filePath);
  }));

  ipcMain.handle("minicode:pickDirectory", withMainSender("minicode:pickDirectory", async (event) => {
    const owner = getWin(event);
    const result = await dialog.showOpenDialog(owner, {
      properties: ["openDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return "";
    }
    return path.resolve(result.filePaths[0]);
  }));

  // Code's original simplified dialog supplies a directory, never a desktop
  // grant. Only the requesting window can confirm that exact folder once.
  const promptedCodeRequests = new WeakSet();
  function codeFolderSelection(owner, selection) {
    const record = getWindowRecord(owner), host = ctx.vscodeWorkbenchHost;
    const root = selection?.workspaceRoot;
    if (!host || record.remoteHostId || typeof root !== "string" || !path.isAbsolute(root) || !isSafeWorkspacePath(root)) return;
    const current = () => {
      if (owner.isDestroyed() || getWindowRecord(owner) !== record || record.remoteHostId) return;
      const source = host.getWorkspaceFolderSelectionOwner(owner, selection.requestId);
      if (!source) return;
      if (selection.requestId && !selection.initialDraft) {
        if (source.windowKey === record.windowOwnerId && source.workspaceRoot === root) return source;
      } else if (selection.initialDraft && selection.requestId === undefined) {
        const initial = record.initialSavedWorkspace;
        if (initial?.root === root && initial.file === null && initial.draft === source
          && selection.initialDraft.session_id === source.session_id && selection.initialDraft.draft_id === source.draft_id) return initial;
      }
    };
    const request = current(), presentation = host.getState(owner).presentationId;
    if (!request || !presentation || promptedCodeRequests.has(request)) return;
    promptedCodeRequests.add(request);
    return () => current() === request && host.getState(owner).presentationId === presentation;
  }

  // Desktop 49173 #iV / eOH. Picking is separate from consent, and does
  // not change the last single-folder choice used by Code.
  const pendingSources = new WeakMap();
  const projectSources = (method, handler) => {
    const channel = "minicode:projectSources:" + method;
    ipcMain.handle(channel, withMainSender(channel, handler));
  };
  const selectSources = async (event, dropped, allowMultiple = true) => {
    const frame = event.senderFrame;
    const owner = getWin(event);
    const pending = pendingSources.get(frame) || new Set();
    pendingSources.set(frame, pending);
    const selection = dropped ?? await dialog.showOpenDialog(owner, {
      title: "Select Project Root",
      properties: allowMultiple ? ["openDirectory", "createDirectory", "multiSelections"] : ["openDirectory", "createDirectory"],
    });
    if (selection.canceled || (!allowMultiple && selection.filePaths.length !== 1) || owner.isDestroyed() || owner.webContents.mainFrame !== frame
        || pendingSources.get(frame) !== pending || getWindowRecord(owner)?.remoteHostId) return [];
    const selected = new Set();
    for (const candidate of selection.filePaths) {
      if (typeof candidate !== "string" || !path.isAbsolute(candidate)) continue;
      try {
        const folder = fs.realpathSync.native(candidate);
        if (!isSafeWorkspacePath(folder) || !fs.statSync(folder).isDirectory()) continue;
        selected.add(folder);
        pending.add(folder);
      } catch { /* Folder was removed before selection completed. */ }
    }
    return [...selected];
  };
  projectSources("pick", (event, options) => selectSources(event, undefined, options?.allowMultiple !== false));
  projectSources("dropped", (event, files) => Array.isArray(files) ? selectSources(event, { filePaths: files }) : []);
  projectSources("clear", event => { pendingSources.delete(event.senderFrame); });
  projectSources("confirm", (event, folders) => {
    const pending = pendingSources.get(event.senderFrame);
    if (!pending || !Array.isArray(folders) || !folders.length || folders.some(folder => !pending.has(folder))) return false;
    if (rememberTrustedWorkspaceRoots(folders, true).length !== folders.length) return false;
    for (const folder of folders) pending.delete(folder);
    return true;
  });

  ipcMain.handle("minicode:workspace:pickDirectory", withMainSender("minicode:workspace:pickDirectory", async (event, selection) => {
    const owner = getWin(event);
    const current = selection === undefined ? undefined : codeFolderSelection(owner, selection);
    if (selection !== undefined && !current) return "";
    const frame = event.senderFrame;
    const result = await dialog.showOpenDialog(owner, {
      title: current ? "选择项目文件夹" : "新建或选择项目文件夹",
      buttonLabel: current ? "选择文件夹" : "选择项目",
      ...(current ? { defaultPath: selection.workspaceRoot } : {}),
      properties: ["openDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return current ? null : "";
    }
    const selected = path.resolve(result.filePaths[0]);
    if (current) {
      if (!current() || owner.webContents.mainFrame !== frame || result.filePaths.length !== 1) return "";
      try {
        if (!isSamePath(fs.realpathSync.native(selected), selection.workspaceRoot)) return "";
      } catch { return ""; }
      // The caller already showed the ProjectFolderConsentDialog and confirmed trust.
      return rememberTrustedWorkspaceRoot(selection.workspaceRoot);
    }
    lastNativePickedWorkspaceRoot = selected;
    if (typeof setLastPickedWorkspaceRoot === "function") {
      setLastPickedWorkspaceRoot(selected);
    }
    // Codex picks the folder first and asks for consent in ProjectFolderConsentDialog;
    // a native picker selection alone never grants workspace trust.
    return selected;
  }));

  ipcMain.handle("minicode:workspace:directoryEntries", withMainSender("minicode:workspace:directoryEntries", () => {
    throw new Error("Directory browsing requires a connected remote host");
  }));

  ipcMain.handle("minicode:attachments:importRemoteFile", withMainSender("minicode:attachments:importRemoteFile", () => {
    throw new Error("Remote attachments require a connected remote host");
  }));

  const pickedAttachmentFolders = new Set();
  const MAX_PICKED_ATTACHMENT_FOLDERS = 128;

  function rememberPickedAttachmentFolder(resolvedFolder) {
    if (!resolvedFolder) return;
    pickedAttachmentFolders.delete(resolvedFolder);
    pickedAttachmentFolders.add(resolvedFolder);
    if (pickedAttachmentFolders.size > MAX_PICKED_ATTACHMENT_FOLDERS) {
      const oldest = pickedAttachmentFolders.values().next().value;
      if (oldest !== undefined) pickedAttachmentFolders.delete(oldest);
    }
  }

  function resolvePickedAttachmentFolder(targetPath) {
    if (!pickedAttachmentFolders.size) return null;
    let candidate;
    try {
      candidate = fs.realpathSync.native(path.resolve(targetPath));
    } catch {
      candidate = path.resolve(targetPath);
    }
    for (const root of pickedAttachmentFolders) {
      if (isSamePath(candidate, root) || isPathInsideDirectory(candidate, root)) {
        return candidate;
      }
    }
    return null;
  }

  ipcMain.handle("minicode:attachments:countFolderFiles", withMainSender("minicode:attachments:countFolderFiles", (event, folderPath) => {
    const record = getWindowRecord(getWin(event));
    if (record?.remoteHostId) {
      throw new Error("Remote folder counting requires a connected remote host");
    }
    if (typeof folderPath !== "string" || !folderPath.trim() || !path.isAbsolute(folderPath)) {
      throw new TypeError("An absolute attachment folder path is required.");
    }
    const resolvedFolder = resolvePickedAttachmentFolder(folderPath)
      ?? assertReadablePath(folderPath, "Attachment folder");
    return countFolderFiles(resolvedFolder);
  }));

  ipcMain.handle("minicode:attachments:pickFiles", withMainSender("minicode:attachments:pickFiles", async (event, pickerTitle) => {
    const properties = ["openFile"];
    if (process.platform === "darwin") properties.push("openDirectory");
    properties.push("multiSelections");
    const result = await dialog.showOpenDialog(getWin(event), { title: pickerTitle, properties });
    if (result.canceled || result.filePaths.length === 0) return [];
    const picked = (await Promise.all(result.filePaths.map(async selected => {
      const resolved = path.resolve(selected);
      let stat;
      try {
        stat = await fs.promises.stat(resolved);
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw error;
      }
      const name = path.basename(resolved);
      if (stat.isDirectory()) {
        try { rememberPickedAttachmentFolder(fs.realpathSync.native(resolved)); }
        catch { rememberPickedAttachmentFolder(resolved); }
        return { kind: "folder", name, path: `${resolved}${path.sep}` };
      }
      return { kind: "file", name, path: resolved, bytes: await fs.promises.readFile(resolved), lastModified: stat.mtimeMs };
    }))).filter(item => item !== null);
    if (picked.length === 0) throw new Error("No selected paths exist");
    return picked;
  }));

  ipcMain.handle("minicode:workspace:trust", withMainSender("minicode:workspace:trust", (_event, targetPath, options) => {
    if (typeof targetPath !== "string" || !targetPath.trim()) {
      return "";
    }
    const resolved = path.resolve(targetPath);
    const lastPicked = typeof getLastPickedWorkspaceRoot === "function" ? getLastPickedWorkspaceRoot() : lastNativePickedWorkspaceRoot;
    const cameFromNativePicker = isSamePath(resolved, lastPicked);
    const alreadyInsideTrustedRoot = isWithinTrustedWorkspace(resolved);
    // Granting trust to a freshly picked folder requires the renderer's
    // ProjectFolderConsentDialog confirmation flag; without it only already
    // persisted roots are restored.
    const consentConfirmed = options?.consent === true;
    if (alreadyInsideTrustedRoot) return rememberTrustedWorkspaceRoot(resolved);
    if (cameFromNativePicker && consentConfirmed) return rememberTrustedWorkspaceRoot(resolved);
    return restoreTrustedWorkspaceRoot(resolved);
  }));

  ipcMain.handle("minicode:openExternal", withMainSender("minicode:openExternal", async (_event, target) => {
    if (typeof target !== "string" || !target.trim() || !isHttpUrl(target)) {
      return false;
    }
    await shell.openExternal(target.trim());
    return true;
  }));

  ipcMain.handle("minicode:openPath", withMainSender("minicode:openPath", async (_event, target) => {
    if (typeof target !== "string" || !target.trim()) {
      return false;
    }
    try {
      const resolved = path.resolve(target);
      if (!isReadablePath(resolved)) {
        throw new Error("Path is outside trusted or approved user-output locations.");
      }
      const error = await shell.openPath(resolved);
      if (error) throw new Error(error);
      return true;
    } catch (error) {
      if (typeof appendDesktopLog === "function") {
        appendDesktopLog(`[desktop] openPath denied: ${error.message}`);
      }
      return false;
    }
  }));

  ipcMain.handle("minicode:revealPath", withMainSender("minicode:revealPath", (_event, target) => {
    if (typeof target !== "string" || !target.trim()) {
      return false;
    }
    try {
      const resolved = path.resolve(target);
      shell.showItemInFolder(resolved);
      return true;
    } catch (error) {
      if (typeof appendDesktopLog === "function") {
        appendDesktopLog(`[desktop] revealPath denied: ${error.message}`);
      }
      return false;
    }
  }));

  ipcMain.handle("minicode:settings:openTarget", withMainSender("minicode:settings:openTarget", async (event, request) => {
    if (!request || !["config", "hook", "data", "import-item", "workspace"].includes(request.kind)
      || (request.workspaceRoot !== undefined && !(request.kind === "config" && request.workspaceRoot === null) && typeof request.workspaceRoot !== "string")
      || (request.hostId !== undefined && (!["config", "hook"].includes(request.kind) || typeof request.hostId !== "string"))
      || (request.editorWorkspaceRoot !== undefined && (!["config", "hook"].includes(request.kind) || typeof request.editorWorkspaceRoot !== "string"))
      || (request.scopeId !== undefined && (request.kind !== "config" || typeof request.scopeId !== "string"))
      || (request.sessionId !== undefined && typeof request.sessionId !== "string")
      || (request.conversationId !== undefined && typeof request.conversationId !== "string")
      || (request.kind === "import-item" && (typeof request.importId !== "string" || typeof request.itemId !== "string"))
      || (request.kind === "hook" && typeof request.hookKey !== "string")) {
      throw new TypeError("A registered settings action is required.");
    }
    const window = getWin(event);
    const record = getWindowRecord(window);
    const isHostScopedKind = request.kind === "config" || request.kind === "hook";
    if (!isHostScopedKind && record.remoteHostId) {
      throw new Error("Remote settings paths cannot be opened by the local file manager.");
    }
    const hostId = isHostScopedKind ? request.hostId ?? record.remoteHostId ?? "local" : "local";
    const sameHost = hostId === (record.remoteHostId ?? "local");
    if (request.kind === "hook" && hostId !== "local" && sameHost && !request.editorWorkspaceRoot) {
      throw new Error("Remote settings paths cannot be opened by the local file manager.");
    }
    const runtime = request.kind === "config" || (request.kind === "hook" && (!sameHost || hostId !== "local"))
      ? ctx.getRemoteDesktop().settingsRuntime(hostId, ctx.getBackendRuntimeConfig())
      : ctx.getRuntimeConfig(window);
    const url = new URL("/api/settings/open-target", runtime.apiBaseUrl);
    url.searchParams.set("kind", request.kind);
    if (request.kind !== "config" || request.workspaceRoot != null) url.searchParams.set("workspace_root", request.workspaceRoot ?? "");
    if (request.kind === "config") {
      url.searchParams.set("scope_id", request.scopeId ?? "user");
      if (sameHost && request.editorWorkspaceRoot !== undefined) url.searchParams.set("editor_workspace_root", request.editorWorkspaceRoot);
    }
    if (request.kind === "import-item") {
      url.searchParams.set("import_id", request.importId);
      url.searchParams.set("item_id", request.itemId);
    }
    const attachHookEditorOwner = request.kind === "hook" && sameHost && Boolean(request.editorWorkspaceRoot);
    if (["config", "import-item"].includes(request.kind) && sameHost && request.sessionId !== undefined) url.searchParams.set("session_id", request.sessionId);
    if (["config", "import-item"].includes(request.kind) && sameHost && request.conversationId !== undefined) url.searchParams.set("conversation_id", request.conversationId);
    if (request.kind === "hook") {
      url.searchParams.set("hook_key", request.hookKey);
      if (attachHookEditorOwner) {
        url.searchParams.set("editor_workspace_root", request.editorWorkspaceRoot);
        if (request.sessionId !== undefined) url.searchParams.set("session_id", request.sessionId);
        if (request.conversationId !== undefined) url.searchParams.set("conversation_id", request.conversationId);
      }
    }
    const response = await fetch(url, { headers: { "X-MiniCode-Token": runtime.runtimeToken }, cache: "no-store" });
    if (!response.ok) throw new Error((await response.json()).detail);
    const target = await response.json();
    const hostPath = (runtime.remoteHost?.platform ?? process.platform) === "win32" ? path.win32 : path.posix;
    if (typeof target.path !== "string" || !hostPath.isAbsolute(target.path)) {
      throw new Error("The settings service did not return an absolute registered path.");
    }
    if (["config", "import-item", "hook"].includes(request.kind) && target.workspace_root !== undefined) {
      const targetId = hostId === "local" && sameHost
        ? ctx.desktopPreferences.preferredFileOpenTarget(target.workspace_root || undefined)
        : "minicode";
      if (targetId === "minicode") {
        if (sameHost) {
          if ((request.kind === "config" && request.editorWorkspaceRoot === undefined) || (request.kind === "hook" && !request.editorWorkspaceRoot)) {
            throw new Error("An editor workspace owner is required.");
          }
          return { openInEditor: true, path: target.path, workspaceRoot: ["config", "hook"].includes(request.kind) ? request.editorWorkspaceRoot : target.workspace_root };
        }
        const targetWindow = await ctx.createNewWindow({
          remoteHostId: hostId === "local" ? null : hostId,
          runtime: hostId === "local" ? null : runtime,
          initialSettingsTarget: request.kind === "hook"
            ? {
              kind: "hook",
              hookKey: request.hookKey,
              ...(request.workspaceRoot ? { workspaceRoot: request.workspaceRoot } : {}),
            }
            : { scopeId: request.scopeId ?? "user" },
        });
        ctx.focusMainWindow(targetWindow);
        return true;
      }
      if (hostId !== "local" || record.remoteHostId) {
        throw new Error("Remote settings paths cannot be opened by the local file manager.");
      }
      const opener = await ctx.desktopPreferences.fileOpenTarget(targetId);
      if (!opener) throw new Error("The selected file application is no longer installed.");
      await openInTarget(opener, target.path);
      return true;
    }
    if (hostId !== "local" || record.remoteHostId) {
      throw new Error("Remote settings paths cannot be opened by the local file manager.");
    }
    const error = await shell.openPath(target.path);
    if (error) throw new Error(error);
    return true;
  }));

  ipcMain.handle("minicode:skills:reveal", withMainSender("minicode:skills:reveal", async (event, request) => {
    if (!request || typeof request.path !== "string" || !path.isAbsolute(request.path)
      || typeof request.workspaceRoot !== "string") {
      throw new TypeError("A Skill path and its workspace owner are required.");
    }
    const window = getWin(event);
    if (getWindowRecord(window).remoteHostId) {
      throw new Error("Skill files on a remote host cannot be revealed in the local file manager.");
    }
    const runtime = ctx.getRuntimeConfig(window);
    const url = new URL("/api/skills/detail", runtime.apiBaseUrl);
    url.searchParams.set("skill_path", request.path);
    url.searchParams.set("workspace_root", request.workspaceRoot);
    const response = await fetch(url, { headers: { "X-MiniCode-Token": runtime.runtimeToken }, cache: "no-store" });
    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.detail);
    }
    const skill = await response.json();
    if (typeof skill.path !== "string" || !path.isAbsolute(skill.path) || !isSamePath(skill.path, request.path)) {
      throw new Error("The Skill catalog did not return the requested file.");
    }
    shell.showItemInFolder(skill.path);
    return true;
  }));

  ipcMain.handle("minicode:deepLink:open", withMainSender("minicode:deepLink:open", (_event, target) => {
    if (typeof target !== "string" || !target.trim()) {
      return false;
    }
    return typeof dispatchDeepLink === "function" ? dispatchDeepLink(target, getWin(_event)) : false;
  }));

  // -----------------------------------------------------------------------
  // Startup / diagnostics
  // -----------------------------------------------------------------------

  ipcMain.handle("minicode:startup:getState", withStartupSender("minicode:startup:getState", () => ctx.startupFailureState || {}));
  ipcMain.handle("minicode:startup:retry", withStartupSender("minicode:startup:retry", async () => {
    return typeof attemptAppStartup === "function" ? attemptAppStartup("startup-retry") : false;
  }));
  ipcMain.handle("minicode:startup:quit", withStartupSender("minicode:startup:quit", () => {
    if (typeof ctx.forceQuitFromRecovery === "function") {
      ctx.forceQuitFromRecovery();
    } else {
      app.quit();
    }
    return true;
  }));
  ipcMain.handle("minicode:startup:openLogs", withStartupSender("minicode:startup:openLogs", () => {
    const logPath = typeof getDesktopLogPath === "function" ? getDesktopLogPath() : "";
    if (typeof appendDesktopLog === "function") {
      appendDesktopLog("[desktop] open logs requested from startup failure surface");
    }
    shell.showItemInFolder(logPath);
    return true;
  }));
  ipcMain.handle("minicode:startup:dismissed", withMainSender("minicode:startup:dismissed", (event) => {
    ctx.onStartupScreenDismissed?.(getWin(event));
    return true;
  }));
  ipcMain.handle("minicode:diagnostics:export", withMainSender("minicode:diagnostics:export", (event, options) => {
    return typeof exportDesktopDiagnostics === "function" ? exportDesktopDiagnostics(options, getWin(event)) : {};
  }));
  ipcMain.handle("minicode:diagnostics:reveal", withMainSender("minicode:diagnostics:reveal", (_event, archivePath) => {
    if (typeof ctx.revealDiagnosticArchive !== "function") {
      throw new Error("Reveal diagnostic archive action unavailable.");
    }
    return ctx.revealDiagnosticArchive(archivePath);
  }));

  // -----------------------------------------------------------------------
  // Browser / CDP
  // -----------------------------------------------------------------------

  const sourceMigrationStates = new Set(["reserved", "owned", "saved", "reverted", "unregistered", "cancelled-before-apply"]);
  function sourceMigrationOwnerCurrent(win, workspaceRoot, owner) {
    const state = ctx.getWindowMenuState?.(win);
    if (!state || !owner?.session_id || !owner.conversation_id || owner.environment_id || owner.path_uri
      || state.newProjectEnabled === false
      || state.sessionId !== owner.session_id || state.activeConversationId !== owner.conversation_id
      || typeof state.workspaceRoot !== "string" || !state.workspaceRoot) return false;
    try { return fs.realpathSync(assertTrustedPath(state.workspaceRoot, "Code workspace")) === workspaceRoot; }
    catch { return false; }
  }
  function admitSourceMigration(win, migration, workspaceRoot) {
    if (!migration || migration.ownerId !== getWindowRecord(win).windowOwnerId || !workspaceRoot
      || !sourceMigrationOwnerCurrent(win, workspaceRoot, migration.requestOwner) || !Array.isArray(migration.candidates)) {
      throw new Error("The Code draft migration task owner is no longer active.");
    }
    const paths = new Set();
    const candidates = migration.candidates.map(candidate => {
      if (!candidate || typeof candidate.path !== "string" || candidate.path !== candidate.legacyPath || !candidate.path.trim()
        || typeof candidate.attemptId !== "string" || !candidate.attemptId || candidate.attemptId.length > 256
        || candidate.attemptId.trim() !== candidate.attemptId || !/^[a-f0-9]{64}$/.test(candidate.fingerprint)
        || typeof candidate.allowFirstApply !== "boolean" || !sourceMigrationStates.has(candidate.receiptState)
        || candidate.allowFirstApply && candidate.receiptState !== "reserved") throw new TypeError("Invalid Code draft migration identity.");
      const joined = path.isAbsolute(candidate.path) ? candidate.path : path.join(workspaceRoot, candidate.path);
      const admitted = fs.realpathSync(assertTrustedPath(joined, "Code draft"));
      assertTrustedPath(admitted, "Code draft");
      const relative = path.relative(workspaceRoot, admitted);
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
        || !fs.statSync(admitted).isFile() || paths.has(admitted)) throw new TypeError("Code draft must identify one file within its current workspace.");
      paths.add(admitted);
      // Preserve the immutable legacy path; only the source resource uses the
      // main consumer's canonical file. No legacy snapshot is rewritten.
      return { path: admitted, legacyPath: candidate.legacyPath, attemptId: candidate.attemptId, fingerprint: candidate.fingerprint,
        allowFirstApply: candidate.allowFirstApply, receiptState: candidate.receiptState };
    });
    return { ownerId: migration.ownerId, requestOwner: { session_id: migration.requestOwner.session_id,
      conversation_id: migration.requestOwner.conversation_id }, candidates };
  }
  function sourceFolderNavigation(win, record, workspaceRoot) {
    const state = ctx.getWindowMenuState?.(win);
    const windowKey = record.windowOwnerId;
    const requestOwner = state?.sessionId && state.activeConversationId
      ? { session_id: state.sessionId, conversation_id: state.activeConversationId } : undefined;
    const draftOwner = workspaceRoot === "" && state?.sessionId && state.activeConversationId === null && state.activeConversationDraftId
      ? { session_id: state.sessionId, draft_id: state.activeConversationDraftId } : undefined;
    // Empty WorkspaceProvider windows have no source files to admit. Retain
    // only the existing task or composer draft identity; the chosen target still goes through
    // workspace.set and its normal trust dialog before any source can read it.
    const isCurrent = () => {
      const currentRecord = getWindowRecord(win);
      if (currentRecord?.windowOwnerId !== windowKey || currentRecord.remoteHostId) return false;
      if (workspaceRoot !== "") return sourceMigrationOwnerCurrent(win, workspaceRoot, requestOwner);
      const current = ctx.getWindowMenuState?.(win);
      return current?.newProjectEnabled !== false && current?.workspaceRoot === "" && (requestOwner
        ? current.sessionId === requestOwner.session_id && current.activeConversationId === requestOwner.conversation_id
        : !!draftOwner && current.newProjectEnabled === true && current.sessionId === draftOwner.session_id && current.activeConversationId === null
          && current.activeConversationDraftId === draftOwner.draft_id);
    };
    if ((!requestOwner && !draftOwner) || !isCurrent()) return undefined;
    const ordinary = () => ctx.getWindowMenuState?.(win)?.activeConversationEphemeral === false;
    const openWindow = async (target, file) => {
      if (!isCurrent() || file && (!workspaceRoot || target !== workspaceRoot)) return false;
      // No task, draft or directory grant is transferred. The new renderer
      // uses its own connected session for workspace.set and trust decisions.
      const presentationId = ordinary() ? ctx.vscodeWorkbenchHost.getState?.(win)?.presentationId : undefined;
      const opened = await ctx.createNewWindow({ initialCodeWorkspace: target, ...(file ? { initialCodeWorkspaceFile: file } : {}),
        ...(presentationId ? { initialCodeOpener: { instanceId: record.windowInstanceId, presentationId, file } } : {}) });
      return ctx.focusMainWindow(opened);
    };
    // New Window gets one chance to consult the originating workbench's
    // current history. Neither window's identity enters the other's renderer.
    let source = record.initialCodeOpener;
    if (source) {
      // The projectless draft can precede workspace.set and its trust dialog.
      // A cancelled or still-pending request cannot publish a recent folder.
      if (!ordinary() || source.draft && (source.draft.session_id !== state.sessionId
        || draftOwner && source.draft.draft_id !== draftOwner.draft_id)) delete record.initialCodeOpener;
      else if (source.root && draftOwner) {
        source.draft = draftOwner;
        source = undefined;
      } else if (source.root !== workspaceRoot || !(source.root ? requestOwner : draftOwner)) delete record.initialCodeOpener;
    }
    const takeHistoryOpener = file => {
      if (!source || record.initialCodeOpener !== source) return;
      delete record.initialCodeOpener;
      if (!isCurrent() || !ordinary()) return;
      // A removed descriptor can fall back to its folder. That is a different
      // target and must not publish a workspace on behalf of this request.
      if (source.file !== file && (!source.file || !file || path.relative(source.file, file))) return;
      const opener = ctx.getWindowByInstanceId?.(source.instanceId);
      if (opener && opener !== win && ctx.getWindowMenuState?.(opener)?.activeConversationEphemeral === false
        && ctx.vscodeWorkbenchHost.getState(opener).presentationId === source.presentationId) return opener;
    };
    // A restored conversation reconnects with a new session id. Match its
    // persistent id and canonical admitted root, then use the live session
    // checks for every subsequent source change.
    const rememberWorkspace = file => {
      if (!isCurrent()) return;
      if (initialWorkspaceFile === null) delete record.initialSavedWorkspace;
      // Only a folder admitted through its own new-window request gets a
      // folder slot. Keep it on subsequent shows for that same conversation.
      const folder = initialWorkspaceFile === null || (record.codeWorkspace?.file === null
        && record.codeWorkspace.root === workspaceRoot && record.codeWorkspace.conversationId === requestOwner?.conversation_id);
      if ((file || folder) && workspaceRoot && requestOwner && ordinary()) {
        record.codeWorkspace = { root: workspaceRoot, file: file ?? null, conversationId: requestOwner.conversation_id };
      } else if (file && draftOwner && ordinary()) {
        record.codeWorkspace = { root: "", file, draftId: draftOwner.draft_id };
      } else delete record.codeWorkspace;
    };
    const pending = record.initialSavedWorkspace;
    let initialWorkspaceFile;
    if (pending?.conversationId || pending?.draftId) {
      delete record.initialSavedWorkspace;
      if (ordinary() && workspaceRoot === pending.root && (pending.draftId
        ? draftOwner?.draft_id === pending.draftId : requestOwner?.conversation_id === pending.conversationId)) {
        initialWorkspaceFile = pending.file;
      }
    } else if (pending) {
      // Only a new window passes through an initial projectless draft.
      if (draftOwner && (!pending.draft || pending.draft.session_id === draftOwner.session_id && pending.draft.draft_id === draftOwner.draft_id)) {
        pending.draft = draftOwner;
      } else {
        delete record.initialSavedWorkspace;
        if (workspaceRoot === pending.root && (!pending.draft || pending.draft.session_id === requestOwner?.session_id)) {
          initialWorkspaceFile = pending.file;
        }
      }
    }
    // A folder has no descriptor for the host to retain while starting.
    // Carry admission through repeated shows of this conversation until the
    // original workbench reports its ready page via rememberWorkspace.
    if (initialWorkspaceFile === null && requestOwner && ordinary()) {
      record.initialSavedWorkspace = { root: workspaceRoot, file: null, conversationId: requestOwner.conversation_id };
    }
    return { ownerId: windowKey, ...(requestOwner ? { requestOwner } : { draftOwner }), isCurrent, openWindow, rememberWorkspace,
      isOrdinary: ordinary, focusWindow: () => ctx.focusMainWindow(win), ...(source ? { takeHistoryOpener } : {}),
      ...(initialWorkspaceFile ? { initialWorkspaceFile } : {}) };
  }

  ipcMain.handle("minicode:vscodeWorkbench:show", withMainSender("minicode:vscodeWorkbench:show", async (event, payload = {}) => {
    const win = getWin(event);
    const record = getWindowRecord(win);
    if (record.remoteHostId) throw new Error("The source VS Code workbench is not prepared for this connected host.");
    if (typeof payload.workspaceRoot !== "string" || payload.workspaceRoot !== "" && !path.isAbsolute(payload.workspaceRoot)) {
      throw new TypeError("Code workspace must be an absolute directory.");
    }
    if (!ctx.vscodeWorkbenchHost) throw new Error("The prepared Code OSS source runtime is unavailable.");
    // Original WorkspaceProvider accepts ew=true for an empty workbench. No
    // workspace is read or admitted until an actual folder is supplied.
    if (payload.workspaceRoot === "") {
      return ctx.vscodeWorkbenchHost.show(win, { workspaceRoot: "", bounds: payload.bounds, windowKey: record.windowOwnerId,
        folderNavigation: sourceFolderNavigation(win, record, "") });
    }
    // Match the existing first-file-read consumer: a previously approved root
    // is admitted from the main-process ledger without minting new trust.
    restoreTrustedWorkspaceRoot(payload.workspaceRoot);
    const workspaceRoot = fs.realpathSync(assertTrustedPath(payload.workspaceRoot, "Code workspace"));
    // Resolve symlinks before applying the existing workspace admission boundary.
    assertTrustedPath(workspaceRoot, "Code workspace");
    if (!fs.statSync(workspaceRoot).isDirectory()) throw new TypeError("Code workspace must be a directory.");
    const migration = payload.migration ? admitSourceMigration(win, payload.migration, workspaceRoot) : undefined;
    return ctx.vscodeWorkbenchHost.show(win, { workspaceRoot, bounds: payload.bounds, windowKey: record.windowOwnerId,
      folderNavigation: sourceFolderNavigation(win, record, workspaceRoot),
      ...(migration ? { migration, admissionCurrent: () => sourceMigrationOwnerCurrent(win, workspaceRoot, migration.requestOwner) } : {}) });
  }));
  ipcMain.handle("minicode:vscodeWorkbench:claimWorkspaceFolderRequest", withMainSender("minicode:vscodeWorkbench:claimWorkspaceFolderRequest", (event, requestId) => {
    const win = getWin(event), record = getWindowRecord(win);
    if (record.remoteHostId || typeof requestId !== "string" || requestId.length > 256) return null;
    return ctx.vscodeWorkbenchHost?.claimWorkspaceFolderRequest?.(win, requestId) ?? null;
  }));
  ipcMain.handle("minicode:vscodeWorkbench:finishWorkspaceFolderRequest", withMainSender("minicode:vscodeWorkbench:finishWorkspaceFolderRequest", (event, requestId) => {
    const win = getWin(event), record = getWindowRecord(win);
    if (record.remoteHostId || typeof requestId !== "string" || requestId.length > 256) return false;
    return ctx.vscodeWorkbenchHost?.finishWorkspaceFolderRequest?.(win, requestId) ?? false;
  }));
  ipcMain.handle("minicode:vscodeWorkbench:updateMigrationScope", withMainSender("minicode:vscodeWorkbench:updateMigrationScope", async (event, payload = {}) => {
    const win = getWin(event), host = ctx.vscodeWorkbenchHost;
    if (getWindowRecord(win).remoteHostId || !host) throw new Error("The source Code draft consumer is unavailable for this host.");
    if (typeof payload.workspaceRoot !== "string" || !path.isAbsolute(payload.workspaceRoot)) throw new TypeError("Code draft workspace must be absolute.");
    const workspaceRoot = fs.realpathSync(assertTrustedPath(payload.workspaceRoot, "Code workspace"));
    const migration = admitSourceMigration(win, payload.migration, workspaceRoot);
    return host.updateMigrationScope(win, { workspaceRoot, migration,
      admissionCurrent: () => sourceMigrationOwnerCurrent(win, workspaceRoot, migration.requestOwner) });
  }));
  ipcMain.handle("minicode:vscodeWorkbench:restoreLegacyDraft", withMainSender("minicode:vscodeWorkbench:restoreLegacyDraft", async (event, payload = {}) => {
    const win = getWin(event), record = getWindowRecord(win), host = ctx.vscodeWorkbenchHost;
    if (record.remoteHostId || !host) throw new Error("The source Code draft consumer is unavailable for this host.");
    const scope = host.getState(win).migrationScope;
    if (!scope || payload.ownerId !== record.windowOwnerId || payload.workspaceRoot !== scope.workspaceRoot || payload.epoch !== scope.epoch
      || !sourceMigrationOwnerCurrent(win, scope.workspaceRoot, payload.requestOwner)
      || scope.requestOwner.session_id !== payload.requestOwner.session_id || scope.requestOwner.conversation_id !== payload.requestOwner.conversation_id) {
      throw new Error("The Code draft migration task owner is no longer active.");
    }
    const candidate = scope.candidates.find(item => item.path === payload.path && item.attemptId === payload.attemptId && item.fingerprint === payload.fingerprint);
    if (!candidate || typeof payload.snapshotJson !== "string"
      || crypto.createHash("sha256").update(payload.snapshotJson).digest("hex") !== candidate.fingerprint) throw new Error("The Code draft immutable snapshot changed.");
    let snapshot;
    try { snapshot = JSON.parse(payload.snapshotJson); } catch { throw new TypeError("Invalid Code draft snapshot."); }
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot) || snapshot.path !== candidate.legacyPath
      || typeof snapshot.content !== "string" || typeof snapshot.original !== "string"
      || snapshot.workspaceOwner && !sourceMigrationOwnerCurrent(win, scope.workspaceRoot, snapshot.workspaceOwner)) {
      throw new Error("The Code draft immutable owner changed.");
    }
    const joined = path.isAbsolute(snapshot.path) ? snapshot.path : path.join(scope.workspaceRoot, snapshot.path);
    const admitted = fs.realpathSync(assertTrustedPath(joined, "Code draft"));
    assertTrustedPath(admitted, "Code draft");
    if (admitted !== candidate.path || !fs.statSync(admitted).isFile()) throw new Error("The Code draft canonical file changed.");
    return host.restoreLegacyDraft(win, { workspaceRoot: scope.workspaceRoot, epoch: scope.epoch, path: admitted,
      attemptId: candidate.attemptId, fingerprint: candidate.fingerprint, snapshotJson: payload.snapshotJson });
  }));
  ipcMain.handle("minicode:vscodeWorkbench:ackMigrationEvents", withMainSender("minicode:vscodeWorkbench:ackMigrationEvents", (event, events) => {
    const win = getWin(event), host = ctx.vscodeWorkbenchHost, record = getWindowRecord(win);
    if (record.remoteHostId || !host || !Array.isArray(events) || events.some(item => item?.windowKey !== record.windowOwnerId)) {
      throw new Error("The Code draft event owner changed.");
    }
    return host.ackMigrationEvents(win, events);
  }));
  ipcMain.handle("minicode:vscodeWorkbench:openFile", withMainSender("minicode:vscodeWorkbench:openFile", async (event, payload = {}) => {
    const win = getWin(event);
    if (getWindowRecord(win).remoteHostId) throw new Error("The source VS Code workbench is not prepared for this connected host.");
    const host = ctx.vscodeWorkbenchHost;
    if (!host) throw new Error("The prepared Code OSS source runtime is unavailable.");
    if (!payload || typeof payload.path !== "string" || !payload.path.trim() || typeof payload.workspaceRoot !== "string") {
      throw new TypeError("Code file intent requires a path and workspace root.");
    }
    for (const key of ["line", "column", "endLine", "endColumn"]) {
      if (payload[key] !== undefined && (!Number.isSafeInteger(payload[key]) || payload[key] < 1)) {
        throw new TypeError("Code file selection must use positive integer positions.");
      }
    }
    for (const key of ["preview", "preserveFocus", "revealInExplorer"]) {
      if (payload[key] !== undefined && typeof payload[key] !== "boolean") throw new TypeError("Invalid Code file option.");
    }
    const state = host.getState(win);
    const requestedRoot = payload.workspaceRoot === "" ? "" : fs.realpathSync(assertTrustedPath(payload.workspaceRoot, "Code workspace"));
    if (state.status !== "ready" || !state.visible || state.workspaceRoot !== requestedRoot) {
      throw new Error("The Code file intent no longer belongs to the visible workspace.");
    }
    if (!requestedRoot && !path.isAbsolute(payload.path)) throw new TypeError("Code file path must be absolute without a workspace.");
    const candidate = path.isAbsolute(payload.path) ? payload.path : path.join(requestedRoot, payload.path);
    const filePath = fs.realpathSync(assertTrustedPath(candidate, "Code file"));
    assertTrustedPath(filePath, "Code file");
    const stat = fs.statSync(filePath);
    if (payload.revealInExplorer === true) {
      // A separately trusted root is not part of this source Explorer.
      const relative = path.relative(requestedRoot, filePath);
      if (!requestedRoot || path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) {
        throw new Error("Cannot reveal a path outside the Code workspace.");
      }
      if (!stat.isFile() && !stat.isDirectory()) throw new TypeError("Code reveal must identify a file or directory.");
      return host.openFile(win, { workspaceRoot: requestedRoot, path: filePath, revealInExplorer: true,
        ...(payload.preserveFocus === true && { preserveFocus: true }) });
    }
    if (!stat.isFile()) throw new TypeError("Code file intent must identify a file.");
    // Pass only the original editor's file/selection options. The source
    // embedder command and its editorService remain the actual consumer.
    return host.openFile(win, { workspaceRoot: requestedRoot, path: filePath,
      ...Object.fromEntries(["line", "column", "endLine", "endColumn", "preview", "preserveFocus"]
        .filter(key => payload[key] !== undefined).map(key => [key, payload[key]])) });
  }));
  for (const action of ["hide", "resize", "getState", "setInputSurface", "setShellState"]) {
    const channel = `minicode:vscodeWorkbench:${action}`;
    ipcMain.handle(channel, withMainSender(channel, (event, bounds) => {
      const win = getWin(event);
      if (!ctx.vscodeWorkbenchHost) throw new Error("The prepared Code OSS source runtime is unavailable.");
      if (action === "hide") ctx.vscodeWorkbenchHost.hide(win);
      if (action === "resize") {
        const resized = ctx.vscodeWorkbenchHost.resize(win, bounds);
        if (resized && typeof resized.then === "function") return resized.then(state => state ?? ctx.vscodeWorkbenchHost.getState(win));
      }
      if (action === "setInputSurface") {
        if (bounds !== "chat" && bounds !== "workbench") throw new TypeError("Invalid Code input surface.");
        ctx.vscodeWorkbenchHost.setInputSurface(win, bounds);
      }
      if (action === "setShellState") {
        if (!bounds || typeof bounds.chatOpen !== "boolean" || !bounds.labels
          || typeof bounds.labels.mode !== "string" || typeof bounds.labels.chat !== "string"
          || bounds.labels.mode.length > 128 || bounds.labels.chat.length > 128) throw new TypeError("Invalid Code shell presentation.");
        return ctx.vscodeWorkbenchHost.setShellState(win, { chatOpen: bounds.chatOpen,
          labels: { mode: bounds.labels.mode, chat: bounds.labels.chat } });
      }
      const state = ctx.vscodeWorkbenchHost.getState(win);
      if (action === "getState" && ctx.vscodeWorkbenchHost.getMigrationState) {
        return Promise.resolve(ctx.vscodeWorkbenchHost.getMigrationState(win))
          .then(async migrationEvents => {
            const before = ctx.vscodeWorkbenchHost.getState(win);
            const shell = await ctx.vscodeWorkbenchHost.getShellState?.(win);
            const current = ctx.vscodeWorkbenchHost.getState(win);
            const same = ["workspaceRoot", "serverPid", "presentationId", "status", "visible"]
              .every(key => current[key] === before[key]);
            return { ...current, migrationEvents, ...(same ? shell : {}) };
          });
      }
      return state;
    }));
  }

  ipcMain.handle("minicode:browser:discover", withMainSender("minicode:browser:discover", async (_event, endpoint) => {
    return typeof discoverChromeCdp === "function" ? discoverChromeCdp(endpoint) : { status: "error" };
  }));
  ipcMain.handle("minicode:browser:captureScreenshot", withMainSender("minicode:browser:captureScreenshot", async (_event, endpoint, targetId) => {
    return typeof captureChromeTargetScreenshot === "function" ? captureChromeTargetScreenshot(endpoint, targetId) : null;
  }));
  ipcMain.handle("minicode:browser:navigate", withMainSender("minicode:browser:navigate", async (event, endpoint, targetId, url) => {
    if (typeof navigateChromeTarget !== "function") {
      return null;
    }

    let targetUrl = url;
    let allowPrivateNetwork = false;
    if (typeof assessBrowserNavigationPolicy === "function") {
      const assessment = assessBrowserNavigationPolicy(url);
      targetUrl = assessment.url;
      if (assessment.requiresPrivateNetworkApproval) {
        const owner = getWin(event);
        const result = await dialog.showMessageBox(owner, {
          type: "warning",
          buttons: ["Cancel", "Open"],
          defaultId: 0,
          cancelId: 0,
          title: "Open local browser target?",
          message: "Chrome navigation is targeting a local or private network address.",
          detail: `${assessment.host} can expose services on this computer or private network. Continue only if you trust this target.`,
          noLink: true,
        });
        if (result.response !== 1) {
          throw new Error("Local or private browser navigation was cancelled.");
        }
        allowPrivateNetwork = true;
      }
    }

    return navigateChromeTarget(endpoint, targetId, targetUrl, { allowPrivateNetwork });
  }));
  ipcMain.handle("minicode:browser:click", withMainSender("minicode:browser:click", async (_event, endpoint, targetId, selector) => {
    return typeof clickChromeTarget === "function" ? clickChromeTarget(endpoint, targetId, selector) : null;
  }));
  ipcMain.handle("minicode:browser:type", withMainSender("minicode:browser:type", async (_event, endpoint, targetId, selector, text) => {
    return typeof typeIntoChromeTarget === "function" ? typeIntoChromeTarget(endpoint, targetId, selector, text) : null;
  }));

  const embeddedBrowser = ctx.embeddedBrowserManager;
  ipcMain.handle("minicode:embeddedBrowser:fileUrl", withMainSender("minicode:embeddedBrowser:fileUrl", (_event, filePath) => pathToFileURL(filePath).href));
  ipcMain.handle("minicode:embeddedBrowser:create", withMainSender("minicode:embeddedBrowser:create", async (_event, payload) => {
    return embeddedBrowser?.create(browserPayload(_event, payload), { manualNavigation: true });
  }));
  ipcMain.handle("minicode:embeddedBrowser:list", withMainSender("minicode:embeddedBrowser:list", (_event, payload) => {
    return embeddedBrowser?.listTargets(payload?.conversationId || payload?.conversation_id, getWindowInstanceId(_event)) ?? [];
  }));
  ipcMain.handle("minicode:embeddedBrowser:transferOwner", withMainSender("minicode:embeddedBrowser:transferOwner", (event, payload) =>
    embeddedBrowser.transferOwner(payload.fromOwner, payload.toOwner, getWindowInstanceId(event))));
  ipcMain.handle("minicode:embeddedBrowser:activate", withMainSender("minicode:embeddedBrowser:activate", (_event, payload) => {
    return embeddedBrowser?.activate(payload?.id, payload?.conversationId || payload?.conversation_id, getWindowInstanceId(_event)) ?? false;
  }));
  ipcMain.handle("minicode:embeddedBrowser:setBounds", withMainSender("minicode:embeddedBrowser:setBounds", (_event, payload) => {
    return embeddedBrowser?.setBounds(browserPayload(_event, payload)) ?? false;
  }));
  ipcMain.handle("minicode:embeddedBrowser:navigate", withMainSender("minicode:embeddedBrowser:navigate", async (_event, payload) => {
    if (payload?.automaticRestore !== undefined && typeof payload.automaticRestore !== "boolean") {
      throw new Error("Invalid browser restore mode.");
    }
    // A persisted address is not a user gesture. Only the normal, explicit
    // renderer navigation path may use the manual address-bar policy.
    const control = payload?.automaticRestore === true
      ? { automaticRestore: true, manualNavigation: false }
      : { manualNavigation: true };
    return embeddedBrowser?.navigate(browserPayload(_event, payload), control);
  }));
  ipcMain.handle("minicode:embeddedBrowser:cloneTab", withMainSender("minicode:embeddedBrowser:cloneTab", (event, payload) =>
    embeddedBrowser.cloneTab(browserPayload(event, payload), { manualNavigation: true })));
  ipcMain.handle("minicode:embeddedBrowser:openLocalHtml", withMainSender("minicode:embeddedBrowser:openLocalHtml", (event, payload) =>
    embeddedBrowser.openLocalHtml(browserPayload(event, payload), { manualNavigation: true })));
  ipcMain.handle("minicode:embeddedBrowser:getNavigationHistory", withMainSender("minicode:embeddedBrowser:getNavigationHistory", (event, payload) =>
    embeddedBrowser.getNavigationHistory(browserPayload(event, payload))));
  ipcMain.handle("minicode:embeddedBrowser:goToHistoryEntry", withMainSender("minicode:embeddedBrowser:goToHistoryEntry", (event, payload) =>
    embeddedBrowser.goToHistoryEntry(browserPayload(event, payload), { manualNavigation: true })));
  ipcMain.handle("minicode:embeddedBrowser:runAction", withMainSender("minicode:embeddedBrowser:runAction", (_event, payload) => {
    return embeddedBrowser?.runNavigationAction(browserPayload(_event, payload), { manualNavigation: true }) ?? false;
  }));
  ipcMain.handle("minicode:embeddedBrowser:pageCommand", withMainSender("minicode:embeddedBrowser:pageCommand", (event, payload) => embeddedBrowser.runPageCommand(browserPayload(event, payload))));
  // 49173 lleC.A waits up to 5s for the original browser-comment
  // consumer. Never substitute the last focused or another same-host window.
  const commentTransfers = new Map();
  const handOffComment = (win, record, { id, conversationId, transferredFrom, comment, mode, active }) => {
    const sourceId = record.sourceWindowInstanceId;
    const source = sourceId && ctx.getWindowByInstanceId?.(sourceId);
    const available = () => {
      if (!source || source === win || source.isDestroyed() || win.isDestroyed()
          || source.webContents.isDestroyed?.() || source.webContents.isLoadingMainFrame?.()
          || source.webContents.isCrashed?.() || transferredFrom !== sourceId) return false;
      const owner = getWindowRecord(source);
      return owner?.windowInstanceId === sourceId && owner.detachedKind !== "browser"
        && (owner.remoteHostId ?? null) === (record.remoteHostId ?? null)
        && !owner.unloadIntent && !owner.closeDialogPending && active();
    };
    if (!available()) return false;
    return new Promise(resolve => {
      const transferId = crypto.randomUUID();
      const finish = accepted => {
        clearTimeout(timeout);
        commentTransfers.delete(transferId);
        win.off("closed", cancel);
        source.off("closed", cancel);
        resolve(accepted);
      };
      const cancel = () => finish(false);
      const timeout = setTimeout(cancel, 5000);
      win.once("closed", cancel);
      source.once("closed", cancel);
      commentTransfers.set(transferId, (target, request) => {
        if (target !== source || id !== request.id || conversationId !== request.conversationId
            || request.expectedUrl !== comment.url) return { ok: false };
        if (request.decline || !available()) {
          cancel();
          return { ok: false };
        }
        finish(true);
        // The source only needs text and anchors, never a guest screenshot.
        return { ok: true, comment: { ...comment, previewDataUrl: null }, mode };
      });
      try {
        // Batch edits update the source draft in the background. Never move
        // keyboard focus away from an editor for a passive snapshot change.
        if (mode === "send" || mode === "attach") ctx.focusMainWindow(source);
        source.webContents.send("minicode:embeddedBrowser:event", {
          id, conversationId, type: "comment-overlay-direct-submit", commentTransferId: transferId,
          url: comment.url, title: "", loading: false, canGoBack: false, canGoForward: false,
        });
      } catch {
        cancel();
      }
    });
  };
  ipcMain.handle("minicode:embeddedBrowser:commentOverlay", withMainSender("minicode:embeddedBrowser:commentOverlay", (event, payload) => {
    const win = getWin(event);
    const record = getWindowRecord(win);
    if (payload?.action === "claim-submission") {
      return commentTransfers.get(payload.transferId)?.(win, payload) ?? { ok: false };
    }
    const forward = record.detached && record.detachedKind === "browser"
      ? request => handOffComment(win, record, request) : undefined;
    const ownsDetachedPage = target => {
      if (!target || target === win || target.isDestroyed() || record.detachedKind === "browser"
        || record.unloadIntent || record.closeDialogPending) return false;
      const child = getWindowRecord(target);
      return child?.detached && child.detachedKind === "browser" && !child.unloadIntent && !child.closeDialogPending
        && child.sourceWindowInstanceId === record.windowInstanceId
        && (child.remoteHostId ?? null) === (record.remoteHostId ?? null);
    };
    return embeddedBrowser.commentOverlay(browserPayload(event, payload), forward, ownsDetachedPage);
  }));
  ipcMain.handle("minicode:embeddedBrowser:designOverlay", withMainSender("minicode:embeddedBrowser:designOverlay", (event, payload) => embeddedBrowser.designOverlay(browserPayload(event, payload))));
  ipcMain.handle("minicode:embeddedBrowser:recover", withMainSender("minicode:embeddedBrowser:recover", (event, payload) => embeddedBrowser.recover(browserPayload(event, payload))));
  ipcMain.handle("minicode:embeddedBrowser:downloads", withMainSender("minicode:embeddedBrowser:downloads", () => embeddedBrowser.listDownloads()));
  ipcMain.handle("minicode:embeddedBrowser:downloadAction", withMainSender("minicode:embeddedBrowser:downloadAction", (_event, payload) => embeddedBrowser.runDownloadAction(payload)));
  ipcMain.handle("minicode:embeddedBrowser:inspect", withMainSender("minicode:embeddedBrowser:inspect", async (_event, payload) => {
    let action = "get_console_logs";
    switch (payload?.kind) {
      case "network": action = "get_network_logs"; break;
      case "element": action = "pick_element"; break;
      case "region": action = "pick_region"; break;
      case "annotation": action = "pick_annotation"; break;
      case "cancel-annotation": action = "cancel_annotation"; break;
    }
    return embeddedBrowser?.executeControlCommand({
      action,
      target_id: payload?.id,
      conversation_id: payload?.conversationId || payload?.conversation_id,
      window_instance_id: getWindowInstanceId(_event),
    }, {
      annotationRequestId: payload?.annotation?.requestId,
      expectedUrl: payload?.annotation?.expectedUrl,
    }) ?? { ok: false, value: [] };
  }));
  ipcMain.handle("minicode:embeddedBrowser:getSettings", withMainSender("minicode:embeddedBrowser:getSettings", (_event, payload) => {
    return embeddedBrowser.getBrowserSettings(payload.url);
  }));
  ipcMain.handle("minicode:embeddedBrowser:setSettings", withMainSender("minicode:embeddedBrowser:setSettings", (_event, payload) => {
    return embeddedBrowser.setBrowserSettings(payload);
  }));
  ipcMain.handle("minicode:embeddedBrowser:validateBrowserUseOrigin", withMainSender("minicode:embeddedBrowser:validateBrowserUseOrigin", (_event, origin) => {
    return parseOriginPattern(origin)?.canonicalPattern ?? null;
  }));
  ipcMain.handle("minicode:embeddedBrowser:clearSiteData", withMainSender("minicode:embeddedBrowser:clearSiteData", async (_event, payload) => {
    return embeddedBrowser?.clearSiteData(browserPayload(_event, payload)) ?? false;
  }));
  ipcMain.handle("minicode:embeddedBrowser:close", withMainSender("minicode:embeddedBrowser:close", (_event, payload) => {
    return embeddedBrowser?.close(browserPayload(_event, payload)) ?? false;
  }));
  ipcMain.handle("minicode:embeddedBrowser:closeConversation", withMainSender("minicode:embeddedBrowser:closeConversation", (_event, conversationId) => {
    return embeddedBrowser?.closeConversation(conversationId, getWindowInstanceId(_event)) ?? 0;
  }));
  ipcMain.handle("minicode:embeddedBrowser:getPageRestoreResults", withMainSender("minicode:embeddedBrowser:getPageRestoreResults", (event, payload) => {
    const req = Array.isArray(payload) ? { requests: payload } : (payload && typeof payload === "object" ? payload : {});
    return embeddedBrowser?.getPageRestoreResults?.(browserPayload(event, req)) ?? [];
  }));
  ipcMain.handle("minicode:embeddedBrowser:acknowledgeTeardown", withMainSender("minicode:embeddedBrowser:acknowledgeTeardown", (event, payload) => {
    return embeddedBrowser?.acknowledgeTeardown?.(browserPayload(event, payload)) ?? { finalized: false };
  }));
  ipcMain.handle("minicode:embeddedBrowser:suspendTab", withMainSender("minicode:embeddedBrowser:suspendTab", (event, payload) => {
    return embeddedBrowser?.suspendTab?.(browserPayload(event, payload)) ?? null;
  }));
  ipcMain.handle("minicode:embeddedBrowser:restoreTab", withMainSender("minicode:embeddedBrowser:restoreTab", (event, payload) => {
    return embeddedBrowser?.restoreTab?.(browserPayload(event, payload)) ?? { restored: false };
  }));
  ipcMain.handle("minicode:embeddedBrowser:getLifecycleState", withMainSender("minicode:embeddedBrowser:getLifecycleState", (event, payload) => {
    return embeddedBrowser?.getTabLifecycleState?.(browserPayload(event, payload)) ?? null;
  }));
  ipcMain.handle("minicode:embeddedBrowser:cursorArrived", withMainSender("minicode:embeddedBrowser:cursorArrived", (event, payload) => {
    return embeddedBrowser?.acknowledgeBrowserUseCursorArrived?.(browserPayload(event, payload)) ?? { ok: false };
  }));
  ipcMain.handle("minicode:embeddedBrowser:setCursorState", withMainSender("minicode:embeddedBrowser:setCursorState", (event, payload) => {
    return embeddedBrowser?.setBrowserUseCursorState?.(browserPayload(event, payload)) ?? { ok: false };
  }));
  ipcMain.handle("minicode:embeddedBrowser:setViewport", withMainSender("minicode:embeddedBrowser:setViewport", (event, payload) => {
    return embeddedBrowser?.setBrowserUseViewport?.(browserPayload(event, payload)) ?? { ok: false };
  }));
  ipcMain.handle("minicode:embeddedBrowser:releaseAgentControl", withMainSender("minicode:embeddedBrowser:releaseAgentControl", (event, payload) => {
    return embeddedBrowser?.releaseAgentControl?.(browserPayload(event, payload)) ?? 0;
  }));
  ipcMain.handle("minicode:embeddedBrowser:listExtensions", withMainSender("minicode:embeddedBrowser:listExtensions", () => {
    return embeddedBrowser?.listExtensions?.() ?? { supported: false, toolbarVisible: true, extensions: [] };
  }));
  ipcMain.handle("minicode:embeddedBrowser:loadExtension", withMainSender("minicode:embeddedBrowser:loadExtension", (_event, payload) => {
    if (payload?.allowFileAccess === true) {
      throw new Error("Enabling file:// access for browser extensions is not permitted.");
    }
    return embeddedBrowser?.loadExtension?.({ path: payload?.path ?? payload?.extensionPath });
  }));
  ipcMain.handle("minicode:embeddedBrowser:removeExtension", withMainSender("minicode:embeddedBrowser:removeExtension", (_event, payload) => {
    return embeddedBrowser?.removeExtension?.(payload);
  }));
  ipcMain.handle("minicode:embeddedBrowser:setExtensionEnabled", withMainSender("minicode:embeddedBrowser:setExtensionEnabled", (_event, payload) => {
    return embeddedBrowser?.setExtensionEnabled?.(payload);
  }));
  ipcMain.handle("minicode:embeddedBrowser:setExtensionsToolbarVisible", withMainSender("minicode:embeddedBrowser:setExtensionsToolbarVisible", (_event, payload) => {
    return embeddedBrowser?.setExtensionsToolbarVisible?.(payload);
  }));

  // -----------------------------------------------------------------------
  // CUA / Browser automation Picture-in-Picture floating monitor
  // -----------------------------------------------------------------------

  ipcMain.handle("minicode:cuaPip:show", withMainSender("minicode:cuaPip:show", (_event, payload) => {
    return ctx.cuaPipWindow?.show?.(payload) ?? { visible: false };
  }));
  ipcMain.handle("minicode:cuaPip:hide", withMainSender("minicode:cuaPip:hide", () => {
    return ctx.cuaPipWindow?.hide?.() ?? { visible: false };
  }));
  ipcMain.handle("minicode:cuaPip:pushFrame", withMainSender("minicode:cuaPip:pushFrame", (_event, frame) => {
    return ctx.cuaPipWindow?.pushFrame?.(frame) ?? { delivered: false };
  }));
  ipcMain.handle("minicode:cuaPip:getState", withMainSender("minicode:cuaPip:getState", () => {
    return ctx.cuaPipWindow?.getState?.() ?? { visible: false };
  }));
  ipcMain.handle("minicode:cuaPip:setHiddenGlobally", withMainSender("minicode:cuaPip:setHiddenGlobally", (_event, hidden) => {
    return ctx.cuaPipWindow?.setHiddenGlobally?.(Boolean(hidden)) ?? { visible: false };
  }));
  ipcMain.handle("minicode:cuaPip:setHiddenForChat", withMainSender("minicode:cuaPip:setHiddenForChat", (_event, payload) => {
    return ctx.cuaPipWindow?.setHiddenForChat?.(payload?.conversationId, payload?.hidden !== false) ?? { visible: false };
  }));
  ipcMain.handle("minicode:cuaPip:togglePosition", withMainSender("minicode:cuaPip:togglePosition", () => {
    return ctx.cuaPipWindow?.togglePosition?.() ?? { visible: false };
  }));

  // -----------------------------------------------------------------------
  // Filesystem
  // -----------------------------------------------------------------------

  ipcMain.handle("minicode:fs:listTree", withMainSender("minicode:fs:listTree", async (_event, targetPath) => {
    let rootPath;
    try {
      rootPath = assertTrustedPath(targetPath, "Directory");
    } catch (error) {
      // A restored backend conversation can rebind the renderer to a previous
      // workspace before the main process has seen a native picker event. Only
      // allow this narrow recovery for an existing directory requested as a
      // tree root; child reads and every write still require an established
      // trusted root.
      rootPath = restoreTrustedWorkspaceRoot(targetPath);
      if (!rootPath) throw error;
      if (typeof appendDesktopLog === "function") {
        appendDesktopLog(`[desktop] restored trusted workspace root: ${rootPath}`);
      }
    }
    if (!fs.existsSync(rootPath)) {
      throw new Error(`Directory not found: ${targetPath}`);
    }
    const stat = await fs.promises.stat(rootPath);
    if (!stat.isDirectory()) {
      throw new Error(`Path is not a directory: ${targetPath}`);
    }

    const dirents = await fs.promises.readdir(rootPath, { withFileTypes: true });
    const entries = [];
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;
      const fullPath = path.join(rootPath, dirent.name);
      try {
        const childStat = await fs.promises.lstat(fullPath);
        if (childStat.isSymbolicLink()) continue;
        entries.push({
          name: dirent.name,
          path: fullPath,
          is_dir: dirent.isDirectory(),
          size_bytes: dirent.isFile() ? childStat.size : null,
          modified_at: childStat.mtime.toISOString(),
        });
      } catch (e) {
        // Skip inaccessible files
      }
    }

    entries.sort((a, b) => {
      if (a.is_dir === b.is_dir) return a.name.localeCompare(b.name);
      return a.is_dir ? -1 : 1;
    });

    return {
      workspace_root: rootPath,
      requested_path: rootPath,
      entries: entries,
    };
  }));

  ipcMain.handle("minicode:fs:searchFiles", withMainSender("minicode:fs:searchFiles", async (event, rootPath, query, limit, kind) => {
    return searchWorkspaceFiles(rootPath, query, limit, kind, getWindowInstanceId(event) || "default");
  }));

  const DRAG_ICON_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const FALLBACK_DRAG_ICON_PATH = typeof __dirname === "string" ? path.join(__dirname, "build", "icon.png") : "";
  const dragIconCache = new Map();
  const MAX_DRAG_ICON_CACHE = 64;
  let cachedFallbackDragIcon = null;

  function getFallbackDragIcon() {
    if (cachedFallbackDragIcon) return cachedFallbackDragIcon;
    try {
      if (typeof nativeImage.createFromPath === "function" && fs.existsSync(FALLBACK_DRAG_ICON_PATH)) {
        const loaded = nativeImage.createFromPath(FALLBACK_DRAG_ICON_PATH);
        if (loaded && (typeof loaded.isEmpty !== "function" || !loaded.isEmpty())) {
          cachedFallbackDragIcon = typeof loaded.resize === "function"
            ? loaded.resize({ width: 32, height: 32 })
            : loaded;
          return cachedFallbackDragIcon;
        }
      }
    } catch {}
    cachedFallbackDragIcon = nativeImage.createFromDataURL(DRAG_ICON_DATA_URL);
    return cachedFallbackDragIcon;
  }

  function cacheDragIcon(resolvedPath, icon) {
    if (!icon || (typeof icon.isEmpty === "function" && icon.isEmpty())) return;
    if (dragIconCache.has(resolvedPath)) dragIconCache.delete(resolvedPath);
    dragIconCache.set(resolvedPath, icon);
    if (dragIconCache.size > MAX_DRAG_ICON_CACHE) {
      const oldestKey = dragIconCache.keys().next().value;
      if (oldestKey !== undefined) dragIconCache.delete(oldestKey);
    }
  }

  async function warmDragIcon(resolvedPath) {
    if (typeof app.getFileIcon !== "function") return null;
    try {
      const icon = await app.getFileIcon(resolvedPath, { size: "normal" });
      cacheDragIcon(resolvedPath, icon);
      return icon;
    } catch {
      return null;
    }
  }

  function resolveLocalDraggableFile(event, payload) {
    if (payload?.hostId !== undefined && payload.hostId !== null && payload.hostId !== "" && payload.hostId !== "local") {
      return null;
    }
    const win = getWin(event);
    const record = win ? getWindowRecord(win) : null;
    if (record?.remoteHostId) return null;
    const rawPath = typeof payload?.path === "string" ? payload.path.trim() : "";
    if (!rawPath || !path.isAbsolute(rawPath)) return null;
    const resolvedPath = assertReadablePath(rawPath, "File");
    const stat = fs.statSync(resolvedPath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) return null;
    return resolvedPath;
  }

  ipcMain.handle("minicode:fs:prepareDrag", withMainSender("minicode:fs:prepareDrag", async (event, payload) => {
    try {
      const resolvedPath = resolveLocalDraggableFile(event, payload);
      if (!resolvedPath) return false;
      const icon = await warmDragIcon(resolvedPath);
      return Boolean(icon);
    } catch {
      return false;
    }
  }));

  function escapeXmlText(value) {
    return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function sanitizeLinkDragFilename(rawTitle, fallbackHost) {
    const base = String(rawTitle || "")
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^\.+|\.+$/g, "")
      .slice(0, 80);
    const candidate = base || String(fallbackHost || "link").replace(/[^A-Za-z0-9._-]/g, "_") || "link";
    if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(candidate)) {
      return `link-${candidate}`;
    }
    return candidate;
  }

  function createTemporaryLinkDragFile(parsedUrl, title) {
    const href = parsedUrl.href;
    if (/[\r\n\0]/.test(href)) {
      throw new Error("Invalid URL characters for link drag");
    }
    const baseDir = path.join(os.tmpdir(), "minicode-link-drag");
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    const dragDir = fs.mkdtempSync(path.join(baseDir, "drag-"));
    const safeName = sanitizeLinkDragFilename(title, parsedUrl.hostname);
    let filePath;
    let content;
    if (process.platform === "darwin") {
      filePath = path.join(dragDir, `${safeName}.webloc`);
      content = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        "<dict>",
        "  <key>URL</key>",
        `  <string>${escapeXmlText(href)}</string>`,
        "</dict>",
        "</plist>",
        "",
      ].join("\n");
    } else if (process.platform === "win32") {
      filePath = path.join(dragDir, `${safeName}.url`);
      content = `[InternetShortcut]\r\nURL=${href}\r\n`;
    } else {
      filePath = path.join(dragDir, `${safeName}.desktop`);
      const safeDesktopTitle = safeName.replace(/[\r\n]/g, " ");
      content = `[Desktop Entry]\nType=Link\nName=${safeDesktopTitle}\nURL=${href}\n`;
    }
    fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
    linkDragTempDirs.push(dragDir);
    while (linkDragTempDirs.length > MAX_LINK_DRAG_TEMP_DIRS) {
      const oldest = linkDragTempDirs.shift();
      if (oldest) removeLinkDragTempDir(oldest);
    }
    const cleanupTimer = setTimeout(() => {
      removeLinkDragTempDir(dragDir);
    }, 5 * 60_000);
    cleanupTimer.unref?.();
    linkDragCleanupTimers.set(dragDir, cleanupTimer);
    return { dragDir, filePath };
  }

  ipcMain.on("minicode:fs:startDrag", withMainSyncSender("minicode:fs:startDrag", false, (event, payload) => {
    const resolvedPath = resolveLocalDraggableFile(event, payload);
    if (!resolvedPath || typeof event.sender?.startDrag !== "function") {
      event.returnValue = false;
      return;
    }
    let icon = dragIconCache.get(resolvedPath);
    if (!icon) {
      void warmDragIcon(resolvedPath);
      icon = getFallbackDragIcon();
    }
    event.sender.startDrag({ file: resolvedPath, icon });
    event.returnValue = true;
  }));

  ipcMain.on("minicode:fs:startLinkDrag", withMainSyncSender("minicode:fs:startLinkDrag", false, (event, payload) => {
    const rawUrl = typeof payload?.url === "string" ? payload.url.trim() : "";
    if (!rawUrl || typeof event.sender?.startDrag !== "function") {
      event.returnValue = false;
      return;
    }
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      event.returnValue = false;
      return;
    }
    const title = typeof payload?.title === "string" && payload.title.trim() ? payload.title.trim() : parsed.hostname || parsed.href;
    const icon = getFallbackDragIcon();
    const { dragDir, filePath } = createTemporaryLinkDragFile(parsed, title);
    try {
      event.sender.startDrag({ file: filePath, icon });
      event.returnValue = true;
    } catch (error) {
      removeLinkDragTempDir(dragDir);
      throw error;
    }
  }));

  ipcMain.on("minicode:fs:readDraggedImage", withMainSyncSender("minicode:fs:readDraggedImage", null, (event, rawUrl) => {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) {
      event.returnValue = null;
      return;
    }
    const image = ctx.embeddedBrowserManager?.readDraggedImageForOwner?.(event.sender.id, rawUrl.trim()) ?? null;
    event.returnValue = image;
  }));

  ipcMain.handle("minicode:fs:readDraggedImageAsync", withMainSender("minicode:fs:readDraggedImageAsync", async (event, rawUrl) => {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
    if (typeof ctx.embeddedBrowserManager?.readDraggedImageForOwnerAsync === "function") {
      return ctx.embeddedBrowserManager.readDraggedImageForOwnerAsync(event.sender.id, rawUrl.trim());
    }
    return ctx.embeddedBrowserManager?.readDraggedImageForOwner?.(event.sender.id, rawUrl.trim()) ?? null;
  }));

  ipcMain.handle("minicode:fs:readFile", withMainSender("minicode:fs:readFile", async (_event, targetPath, options) => {
    const fullPath = assertReadablePath(targetPath, "File");
    const stat = await fs.promises.stat(fullPath);
    const MAX_READ_SIZE = 2 * 1024 * 1024; // Keep desktop editor reads aligned with the backend workspace API.
    if (stat.size > MAX_READ_SIZE) {
      throw new Error(`File too large (${(stat.size / 1024 / 1024).toFixed(1)}MB). Max ${MAX_READ_SIZE / 1024 / 1024}MB.`);
    }
    const raw = await fs.promises.readFile(fullPath);
    const decoded = decodeText(raw, options?.encoding);
    if (!isProbablyTextBuffer(Buffer.from(decoded.content, "utf8"), fullPath)) {
      throw new Error("Only UTF-8 text files are supported.");
    }
    const content = decoded.content;
    return {
      workspace_root: path.dirname(fullPath),
      path: fullPath,
      name: path.basename(fullPath),
      content,
      content_hash: hashFileContent(content),
      size_bytes: stat.size,
      encoding: decoded.encoding,
      byte_hash: decoded.byte_hash,
      ...(options?.autoGuessEncoding ? { guessed_encoding: guessEncoding(raw) } : {}),
      modified_at: stat.mtime.toISOString(),
      language_hint: path.extname(fullPath).slice(1) || "text",
      read_only: !isWithinTrustedWorkspace(fullPath),
    };
  }));

  ipcMain.handle("minicode:fs:deletePath", withMainSender("minicode:fs:deletePath", async (_event, targetPath, recursive, confirm) => {
    const fullPath = assertMutableTrustedPath(targetPath, "Path");
    return withFileMutationQueue(fullPath, async () => {
    const stat = await fs.promises.stat(fullPath);
    const isDir = stat.isDirectory();

    if (isDir && recursive && !confirm) {
      const count = await countDirEntries(fullPath, 51);
      if (count > 50) {
        return { needsConfirmation: true, path: fullPath, entryCount: count };
      }
    }

    await shell.trashItem(fullPath);

    return {
      workspace_root: path.dirname(fullPath),
      path: fullPath,
      deleted: true,
      is_dir: isDir,
    };
    });
  }));

  // -----------------------------------------------------------------------
  // PTY
  // -----------------------------------------------------------------------

  ipcMain.handle("minicode:pty:spawn", withMainSender("minicode:pty:spawn", (_event, cwd, conversationId, options) => {
    const record = getWindowRecord(getWin(_event));
    const hostId = record?.remoteHostId || "local";
    const normalizedOptions = typeof options === "string"
      ? { shellProfile: options, hostId }
      : (options && typeof options === "object" && !Array.isArray(options)
        ? { hostId, ...options }
        : { hostId });
    return ptyManager.spawnSession(cwd, conversationId, getWindowInstanceId(_event), normalizedOptions);
  }));

  ipcMain.handle("minicode:pty:write", withMainSender("minicode:pty:write", (_event, sessionId, data, conversationId) => {
    return ptyManager.writeToSession(sessionId, data, conversationId, getWindowInstanceId(_event));
  }));

  ipcMain.handle("minicode:pty:resize", withMainSender("minicode:pty:resize", (_event, sessionId, cols, rows, conversationId) => {
    ptyManager.resizeSession(sessionId, cols, rows, conversationId, getWindowInstanceId(_event));
  }));

  ipcMain.handle("minicode:pty:kill", withMainSender("minicode:pty:kill", (_event, sessionId, conversationId) => {
    return ptyManager.killSession(sessionId, conversationId, getWindowInstanceId(_event));
  }));

  ipcMain.handle("minicode:pty:restart", withMainSender("minicode:pty:restart", (_event, sessionId, conversationId, options) => {
    const record = getWindowRecord(getWin(_event));
    const hostId = record?.remoteHostId || "local";
    const normalizedOptions = typeof options === "string"
      ? { cwd: options, hostId }
      : (options && typeof options === "object" && !Array.isArray(options)
        ? { hostId, ...options }
        : { hostId });
    return ptyManager.restartSession(sessionId, conversationId, getWindowInstanceId(_event), normalizedOptions);
  }));

  ipcMain.handle("minicode:pty:killConversation", withMainSender("minicode:pty:killConversation", (_event, conversationId, preserveHistory) => {
    return ptyManager.killConversation(conversationId, preserveHistory === true, getWindowInstanceId(_event));
  }));

  ipcMain.handle("minicode:pty:list", withMainSender("minicode:pty:list", (_event, conversationId) => {
    return ptyManager.listSessions(conversationId, undefined, getWindowInstanceId(_event));
  }));

  ipcMain.handle("minicode:pty:snapshot", withMainSender("minicode:pty:snapshot", (_event, sessionId, maxChars, conversationId) => {
    return ptyManager.snapshotSession(sessionId, maxChars, conversationId, getWindowInstanceId(_event));
  }));

  ipcMain.handle("minicode:pty:clear", withMainSender("minicode:pty:clear", (_event, sessionId, conversationId) => {
    return ptyManager.clearSession(sessionId, conversationId, getWindowInstanceId(_event));
  }));

  ipcMain.handle("minicode:deepLink:pending", withMainSender("minicode:deepLink:pending", (event) => {
    const win = getWin(event);
    if (typeof ctx.getPendingDeepLinks === "function") {
      return ctx.getPendingDeepLinks(win);
    }
    return ctx.getPendingDeepLink(win);
  }));

  ipcMain.handle("minicode:deepLink:ack", withMainSender("minicode:deepLink:ack", (_event, id) => {
    return typeof ctx.acknowledgeDeepLink === "function" ? ctx.acknowledgeDeepLink(id, getWin(_event)) : false;
  }));

  ipcMain.handle("minicode:update:check", withMainSender("minicode:update:check", () => ctx.updater?.check?.() ?? false));
  ipcMain.handle("minicode:update:download", withMainSender("minicode:update:download", () => ctx.updater?.download?.() ?? false));
  ipcMain.handle("minicode:update:activity", withMainSender("minicode:update:activity", (_event, payload) => ctx.updater?.updateActivity?.(getWindowInstanceId(_event), payload) ?? { accepted: false, revision: 0 }));
  ipcMain.handle("minicode:update:preflight", withMainSender("minicode:update:preflight", (_event, payload) => ctx.updater?.preflight?.(payload) ?? { allowed: false, checks: [], fingerprint: "", version: "" }));
  ipcMain.handle("minicode:update:install", withMainSender("minicode:update:install", (event, payload) => (
    typeof ctx.installUpdateWithConfirmation === "function"
      ? ctx.installUpdateWithConfirmation(getWin(event), payload)
      : (ctx.updater?.install?.(payload) ?? { installed: false, reason: "unavailable" })
  )));
  ipcMain.handle("minicode:update:status:get", withMainSender("minicode:update:status:get", () => ctx.updater?.getStatus?.() ?? { status: "idle" }));

  ipcMain.handle("minicode:pty:ackExit", withMainSender("minicode:pty:ackExit", (_event, sessionId, conversationId) => {
    return ptyManager.acknowledgeExitedSession(sessionId, conversationId, getWindowInstanceId(_event));
  }));

  ipcMain.handle("minicode:pty:ackOutput", withMainSender("minicode:pty:ackOutput", (_event, sessionId, ack, conversationId) => {
    return ptyManager.ackOutput(sessionId, ack, conversationId, getWindowInstanceId(_event));
  }));

  // -----------------------------------------------------------------------
  // Environment detection
  // -----------------------------------------------------------------------

  ipcMain.handle("minicode:env:detect", withMainSender("minicode:env:detect", async () => {
    const [hasGit, hasPython, hasNode, hasDocker, hasOllama] = await Promise.all([
      checkCommand("git"),
      checkCommand("python"),
      checkCommand("node"),
      checkCommand("docker"),
      checkCommand("ollama"),
    ]);
    return {
      git: hasGit,
      python: hasPython,
      node: hasNode,
      docker: hasDocker,
      ollama: hasOllama,
      home: require("node:os").homedir(),
    };
  }));
  ipcMain.handle("minicode:sandbox:setup", withMainSender("minicode:sandbox:setup", () => setupWindowsSandbox()));
  ipcMain.handle("minicode:menu:popup", withMainSender("minicode:menu:popup", (_event, key) => {
    if (!NATIVE_MENU_KEYS.has(key)) throw new TypeError("请选择文件、编辑、视图或帮助菜单。");
    return popupApplicationMenu(key, getWin(_event));
  }));
  ipcMain.handle("minicode:image:contextMenu", withMainSender("minicode:image:contextMenu", (event, items, position) => {
    return popupImageContextMenu(Menu, items, position, getWin(event));
  }));
  ipcMain.handle("minicode:menu:showContextMenu", withMainSender("minicode:menu:showContextMenu", (event, items, position) => {
    return showContextMenu(Menu, items, position, getWin(event), process.platform === "darwin" ? nativeImage : undefined);
  }));
  ipcMain.handle("minicode:host:tabDragPreview", withMainSender("minicode:host:tabDragPreview", (event, payload) => {
    const owner = getWin(event);
    if (!owner || owner.isDestroyed() || owner.webContents !== event.sender) return { visible: false };
    return ctx.updateTabDragPreview?.(payload, owner) ?? { visible: false };
  }));
  ipcMain.handle("minicode:host:getKeyboardLayout", withMainSender("minicode:host:getKeyboardLayout", () => {
    return ctx.getKeyboardLayoutInfo?.() ?? { platform: process.platform, locale: app.getLocale?.() || "en-US", layout: "default", revision: 0 };
  }));
  ipcMain.handle("minicode:host:openConfigToml", withMainSender("minicode:host:openConfigToml", async (event) => {
    const win = getWin(event);
    const record = win ? getWindowRecord(win) : null;
    if (record?.remoteHostId) {
      throw new Error("Opening local config.toml is only supported on local windows.");
    }
    const configRoot = process.env.MINICODE_CONFIG_DIR || path.join(app.getPath("home"), ".minicode");
    const configPath = path.join(configRoot, "config.toml");
    fs.mkdirSync(configRoot, { recursive: true });
    if (!fs.existsSync(configPath)) {
      fs.writeFileSync(configPath, "# MiniCode configuration\n", { encoding: "utf8", mode: 0o600 });
    }
    const openedError = await shell.openPath(configPath);
    if (openedError) {
      throw new Error(openedError);
    }
    return { ok: true, path: configPath };
  }));
  ipcMain.handle("minicode:host:setUnsentReviewComments", withMainSender("minicode:host:setUnsentReviewComments", (event, payload) => {
    return ctx.setUnsentReviewComments?.(getWin(event), payload) ?? { count: 0, conversationId: "", summary: "" };
  }));
  ipcMain.handle("minicode:menu:setState", withMainSender("minicode:menu:setState", (event, state) => {
    const requiredBoolKeys = ["terminalEnabled", "bottomPanelToggleEnabled", "newProjectEnabled", "editorFocused", "imagePreviewOpen"];
    const optionalBoolKeys = ["terminalFocused", "editableFocused", "textInputFocused", "activeConversationEphemeral", "temporaryChatEnabled"];
    const allowedKeys = new Set([
      ...requiredBoolKeys,
      ...optionalBoolKeys,
      "shortcutRecording",
      "workspaceRoot",
      "accelerators",
      "acceleratorBindings",
      "shortcutOverrides",
      "activeConversationId",
      "activeConversationDraftId",
      "sessionId",
    ]);
    const isValidOptionalSessionId = (value) => (
      value === null
      || (typeof value === "string" && value.length <= 256 && !/[\0-\x1f\x7f]/.test(value))
    );
    const stateKeys = state && typeof state === "object" && !Array.isArray(state) ? Object.keys(state) : null;
    if (
      !stateKeys
      || stateKeys.some(key => !allowedKeys.has(key))
      || requiredBoolKeys.some(key => typeof state[key] !== "boolean")
      || optionalBoolKeys.some(key => key in state && typeof state[key] !== "boolean")
      || typeof state.shortcutRecording !== "boolean"
      || typeof state.workspaceRoot !== "string"
      || ("activeConversationId" in state && !isValidOptionalSessionId(state.activeConversationId))
      || ("activeConversationDraftId" in state && !isValidOptionalSessionId(state.activeConversationDraftId))
      || ("sessionId" in state && !isValidOptionalSessionId(state.sessionId))
      || !state.accelerators || typeof state.accelerators !== "object" || Array.isArray(state.accelerators)
      || Object.values(state.accelerators).some(value => value !== null && typeof value !== "string")
      || !state.acceleratorBindings || typeof state.acceleratorBindings !== "object" || Array.isArray(state.acceleratorBindings)
      || Object.values(state.acceleratorBindings).some(value => !Array.isArray(value) || value.some(chord => typeof chord !== "string"))
      || !Array.isArray(state.shortcutOverrides) || state.shortcutOverrides.some(value => typeof value !== "string")
    ) {
      throw new TypeError("Native menu state requires capability fields, the current accelerator map and its recording state.");
    }
    const win = getWin(event), result = setApplicationMenuState(win, state);
    if (state.activeConversationEphemeral === true) {
      const record = getWindowRecord(win);
      const matches = target => state.activeConversationId ? target?.conversationId === state.activeConversationId
        : state.activeConversationDraftId && target?.draftId === state.activeConversationDraftId;
      if (matches(record.codeWorkspace)) delete record.codeWorkspace;
      if (matches(record.initialSavedWorkspace)) delete record.initialSavedWorkspace;
    }
    // Reuse the original main menu/task consumer. Invalidate the retained
    // source epoch when its real session/conversation/workspace owner changes.
    ctx.vscodeWorkbenchHost?.setMigrationOwner?.(win, state);
    return result;
  }));
  ipcMain.handle("minicode:menu:execute", withMainSender("minicode:menu:execute", (event, action) => {
    if (typeof action !== "string") throw new TypeError("Native menu command must be an action id.");
    return executeApplicationMenuAction(getWin(event), action);
  }));

  // -----------------------------------------------------------------------
  // Artifact Session CRDT Host & Presentation Slideshow (W11SET-03)
  // -----------------------------------------------------------------------
  const requireArtifactHost = () => {
    if (!ctx.artifactSessionHost) {
      throw new Error("Artifact session host is unavailable.");
    }
    return ctx.artifactSessionHost;
  };
  ipcMain.handle("minicode:artifactSession:ensureHost", withMainSender("minicode:artifactSession:ensureHost", async () => {
    const host = requireArtifactHost();
    await host.start();
    // Never expose adminToken or mcpToken to renderer — only viewerToken + socketPath + generation.
    return host.getViewerBootstrap();
  }));
  ipcMain.handle("minicode:artifactSession:create", withMainSender("minicode:artifactSession:create", async (_event, payload = {}) => {
    const host = requireArtifactHost();
    await host.start();
    return host.createSession(payload);
  }));
  ipcMain.handle("minicode:artifactSession:get", withMainSender("minicode:artifactSession:get", (_event, sessionId) => {
    return requireArtifactHost().getSession(sessionId);
  }));
  ipcMain.handle("minicode:artifactSession:list", withMainSender("minicode:artifactSession:list", () => {
    return requireArtifactHost().listSessions();
  }));
  ipcMain.handle("minicode:artifactSession:applyOps", withMainSender("minicode:artifactSession:applyOps", (_event, payload = {}) => {
    const host = requireArtifactHost();
    return host.applyOps({ ...payload, actorId: payload?.actorId || "viewer:renderer" });
  }));
  ipcMain.handle("minicode:artifactSession:export", withMainSender("minicode:artifactSession:export", (_event, payload = {}) => {
    return requireArtifactHost().exportSession(payload);
  }));
  ipcMain.handle("minicode:artifactSession:markSaved", withMainSender("minicode:artifactSession:markSaved", (_event, sessionId, expectedRevision) => {
    return requireArtifactHost().markSaved({ sessionId, expectedRevision });
  }));
  ipcMain.handle("minicode:artifactSession:retrySync", withMainSender("minicode:artifactSession:retrySync", (_event, sessionId) => {
    return requireArtifactHost().retrySync({ sessionId });
  }));
  ipcMain.handle("minicode:artifactSession:close", withMainSender("minicode:artifactSession:close", (_event, sessionId) => {
    ctx.closePresentationSlideshow?.(sessionId);
    return requireArtifactHost().destroySession({ sessionId });
  }));
  ipcMain.handle("minicode:artifactSession:openSlideshow", withMainSender("minicode:artifactSession:openSlideshow", (event, payload = {}) => {
    if (typeof ctx.openPresentationSlideshowWindow !== "function") {
      throw new Error("Presentation slideshow window action is unavailable.");
    }
    const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
    let slides = Array.isArray(payload?.slides) ? payload.slides : null;
    let title = typeof payload?.title === "string" ? payload.title : "";
    if ((!slides || !title) && sessionId && ctx.artifactSessionHost) {
      try {
        const session = ctx.artifactSessionHost.getSession(sessionId);
        if (!slides && Array.isArray(session?.state?.slides)) slides = session.state.slides;
        if (!title && session?.title) title = session.title;
      } catch { /* allow direct payload slides */ }
    }
    return ctx.openPresentationSlideshowWindow({
      ...payload,
      sessionId,
      title: title || "Presentation",
      slides: slides || [],
      ownerWindow: getWin(event),
    });
  }));
  ipcMain.handle("minicode:artifactSession:syncSlideshow", withMainSender("minicode:artifactSession:syncSlideshow", (_event, payload = {}) => {
    if (typeof ctx.syncPresentationSlideshow !== "function") {
      throw new Error("Presentation slideshow sync action is unavailable.");
    }
    return ctx.syncPresentationSlideshow(payload?.sessionId, payload);
  }));
  ipcMain.handle("minicode:artifactSession:closeSlideshow", withMainSender("minicode:artifactSession:closeSlideshow", (_event, sessionId) => {
    if (typeof ctx.closePresentationSlideshow !== "function") {
      return { closed: false, sessionId: String(sessionId || "") };
    }
    return ctx.closePresentationSlideshow(sessionId);
  }));

  // -----------------------------------------------------------------------
  // codex_app Native Pipe Relay (W10APP-01)
  // -----------------------------------------------------------------------
  ipcMain.handle("minicode:appTools:response", withMainSender("minicode:appTools:response", (event, payload = {}) => {
    if (!ctx.codexAppPipe || typeof ctx.codexAppPipe.handleRendererResponse !== "function") {
      return false;
    }
    return ctx.codexAppPipe.handleRendererResponse(event.sender.id, payload);
  }));
  ipcMain.handle("minicode:appTools:getStatus", withMainSender("minicode:appTools:getStatus", () => {
    if (!ctx.codexAppPipe || typeof ctx.codexAppPipe.getPublicStatus !== "function") {
      return { running: false, toolCount: 0, relaySupported: false, pendingRelays: 0 };
    }
    // Never leak auth token or pipe path to renderer.
    return ctx.codexAppPipe.getPublicStatus();
  }));
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  init,
  registerIpcHandlers,
  disposeAccessInputsSubscriptions: () => disposeAccessInputsSubscriptions(),
  disposeSearchWorkers,
  cleanupLinkDragTempDirs,
};
