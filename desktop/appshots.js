"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { atomicWriteTextSync, readJsonFileWithRecovery } = require("./utils");

const MACOS_HOTKEYS = Object.freeze(["DoubleCommand", "DoubleOption", "DoubleShift"]);
const WINDOWS_HOTKEYS = Object.freeze(["DoubleAlt", "DoubleShift"]);
const HOTKEYS = Object.freeze(["DoubleCommand", "DoubleOption", "DoubleAlt", "DoubleShift"]);

function getSupportedAppshotHotkeys(platform = process.platform) {
  if (platform === "darwin") return [...MACOS_HOTKEYS];
  if (platform === "win32") return [...WINDOWS_HOTKEYS];
  return [...WINDOWS_HOTKEYS];
}

function getRecommendedAppshotHotkeyCatalog(platform = process.platform) {
  if (platform === "darwin") {
    return [
      {
        id: "DoubleCommand",
        label: "⌘ + ⌘",
        descriptionKey: "settings.appshotHotkey.option.doubleCommand",
        description: "Press both ⌘ keys simultaneously",
        recommended: true,
      },
      {
        id: "DoubleOption",
        label: "⌥ + ⌥",
        descriptionKey: "settings.appshotHotkey.option.doubleOption",
        description: "Press both ⌥ keys simultaneously",
        recommended: false,
      },
      {
        id: "DoubleShift",
        label: "⇧ + ⇧",
        descriptionKey: "settings.appshotHotkey.option.doubleShift",
        description: "Press both ⇧ keys simultaneously",
        recommended: false,
      },
    ];
  }
  return [
    {
      id: "DoubleAlt",
      label: "Alt + Alt",
      descriptionKey: "settings.appshotHotkey.option.windowsAlt",
      description: "Press both Alt keys simultaneously",
      recommended: true,
    },
    {
      id: "DoubleShift",
      label: "Shift + Shift",
      descriptionKey: "settings.appshotHotkey.option.windowsShift",
      description: "Press both Shift keys simultaneously",
      recommended: false,
    },
  ];
}

function normalizeAppshotHotkeyForPlatform(hotkey, platform = process.platform) {
  if (hotkey === null || hotkey === undefined || hotkey === "") return null;
  const supported = getSupportedAppshotHotkeys(platform);
  return supported.includes(hotkey) ? hotkey : null;
}

function appshotDestination(route, destination, lastFocusedAt, now = Date.now()) {
  if (!route?.canAccept) return "new";
  if (destination === "last-chat") return "current";
  if (destination === "new-chat") return route.isNewChatRoute ? "current" : "new";
  return now - lastFocusedAt <= 60_000 ? "current" : "new";
}

function createAppshots({ app, getMainWindows, getFocusedMainWindow, focusMainWindow,
  readRequirements, handleQuickChatAppshotShortcut = null, getQuickChatEnabled = () => false, getPreferences, onError, logger, platform = process.platform,
  spawnNative = spawn, helperPath, windowsCaptureBridge = null, restartDelayMs = 1_000, maxRestartAttempts = 5 }) {
  let worker = null;
  let workerReady = null;
  let disposed = false;
  let initializedOnce = false;
  let restartAttempts = 0;
  let restartTimer = null;
  let restarting = null;
  let preferencesFile = "";
  const supportedHotkeys = getSupportedAppshotHotkeys(platform);
  const hotkeyCatalog = getRecommendedAppshotHotkeyCatalog(platform);
  const recommendedHotkey = hotkeyCatalog.find(item => item.recommended)?.id ?? null;
  let saved = { configuredHotkey: platform === "darwin" ? "DoubleCommand" : null, hasAcceptedIntro: false };
  let snapshot = {
    supported: false,
    platform,
    supportedHotkeys,
    recommendedHotkey,
    hotkeyCatalog,
    configuredHotkey: saved.configuredHotkey,
    isActive: false,
    hasAcceptedIntro: false,
    quickChatEnabled: getQuickChatEnabled(),
    error: "",
  };
  const routes = new Map();
  const lastActiveAt = new Map();
  let lastActiveSenderId = null;
  const pending = new Map();
  const captures = new Map();
  const stateListeners = new Set();
  const publish = patch => {
    snapshot = {
      ...snapshot,
      ...patch,
      platform,
      supportedHotkeys,
      recommendedHotkey,
      hotkeyCatalog,
      configuredHotkey: saved.configuredHotkey,
      hasAcceptedIntro: saved.hasAcceptedIntro,
      quickChatEnabled: getQuickChatEnabled(),
    };
    for (const listener of stateListeners) listener(snapshot);
    for (const window of getMainWindows()) window.webContents.send("minicode:appshots:stateChanged", snapshot);
    return snapshot;
  };
  const persist = next => {
    atomicWriteTextSync(preferencesFile, `${JSON.stringify(next, null, 2)}\n`);
    saved = next;
  };
  const clearRestartTimer = () => {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  };
  const writeToChild = (child, payload) => new Promise((resolve, reject) => {
    if (!child || child.killed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      reject(new Error("The Appshot native helper stdin is closed."));
      return;
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`, error => (error ? reject(error) : resolve()));
  });
  const request = (method, payload = {}, id = randomUUID()) => new Promise((resolve, reject) => {
    if (!worker || !workerReady) { reject(new Error(snapshot.error || "The Appshot native helper is unavailable.")); return; }
    const child = worker;
    const timeout = method === "capture" ? 120_000 : method === "frontmostWindow" ? 10_000 : null;
    const timer = timeout === null ? null : setTimeout(() => {
      pending.delete(id);
      const error = new Error(method === "capture" ? "Appshot capture timed out." : "The frontmost application window did not respond.");
      captures.get(id)?.send({ id, phase: "failed", error: error.message });
      if (method === "capture" && child && !child.killed && child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(`${JSON.stringify({ id, method: "cancelCapture" })}\n`, failure => { if (failure) nativeFailure(failure, child); });
      }
      reject(error);
    }, timeout);
    timer?.unref?.();
    pending.set(id, { resolve, reject, timer });
    if (!child || child.killed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      pending.delete(id);
      clearTimeout(timer);
      reject(new Error(snapshot.error || "The Appshot native helper is unavailable."));
      return;
    }
    child.stdin.write(`${JSON.stringify({ id, method, ...payload })}\n`, error => {
      if (error) nativeFailure(error, child);
    });
  });
  const recoverWorker = async () => {
    if (disposed || platform !== "darwin") return false;
    if (worker && workerReady) return true;
    if (restarting) return restarting;
    restarting = (async () => {
      clearRestartTimer();
      try {
        await startWorker();
        const native = await request("configure", { hotkey: saved.configuredHotkey });
        restartAttempts = 0;
        publish({ supported: true, isActive: native.isActive, error: "" });
        logger("[appshots] Native helper recovered automatically.");
        return true;
      } catch (error) {
        logger(`[appshots] Native helper recovery failed: ${error?.message || error}`);
        return false;
      } finally {
        restarting = null;
      }
    })();
    return restarting;
  };
  const scheduleRestart = () => {
    if (disposed || platform !== "darwin" || !initializedOnce || restartTimer) return;
    if (restartAttempts >= maxRestartAttempts) {
      logger(`[appshots] Exhausted ${maxRestartAttempts} automatic restart attempts.`);
      return;
    }
    const attempt = restartAttempts++;
    const delay = Math.min(30_000, Math.max(10, restartDelayMs) * (2 ** attempt));
    logger(`[appshots] Scheduling native helper restart attempt ${attempt + 1}/${maxRestartAttempts} in ${delay}ms.`);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      void recoverWorker();
    }, delay);
    restartTimer.unref?.();
  };
  const nativeFailure = (error, child) => {
    if (worker !== child) return;
    logger(`[appshots] ${error.message}`);
    for (const receipt of pending.values()) { clearTimeout(receipt.timer); receipt.reject(error); }
    pending.clear();
    for (const [id, capture] of captures) capture.send({ id, phase: "failed", error: error.message });
    captures.clear();
    worker = null; workerReady = null;
    publish({ supported: false, isActive: false, error: error.message });
    scheduleRestart();
  };
  const startWorker = async () => {
    const executable = helperPath ?? (app.isPackaged
      ? path.join(process.resourcesPath, "appshots", "appshot-macos")
      : path.join(__dirname, "appshot-runtime", "appshot-macos"));
    await fs.promises.access(executable, fs.constants.X_OK);
    worker = spawnNative(executable, [], { stdio: ["pipe", "pipe", "pipe"] });
    const child = worker;
    workerReady = new Promise((resolve, reject) => {
      let nativeError = "";
      const fail = error => {
        clearTimeout(timer);
        reject(error);
        nativeFailure(error, child);
        child.kill();
      };
      const timer = setTimeout(() => fail(new Error("The Appshot native helper did not become ready.")), 10_000);
      const lines = readline.createInterface({ input: child.stdout });
      lines.on("line", line => {
        let event;
        try { event = JSON.parse(line); }
        catch (error) { fail(error); return; }
        if (event.type === "ready") { clearTimeout(timer); resolve(); return; }
        if (event.type === "response") {
          const receipt = pending.get(event.id);
          if (!receipt) return;
          pending.delete(event.id);
          clearTimeout(receipt.timer);
          if (event.error) {
            const error = new Error(event.error);
            if (event.abandoned) error.name = "AbortError";
            receipt.reject(error);
          } else receipt.resolve(event.result);
        } else if (event.type === "hotkeyState") {
          if (event.state.error) logger(`[appshots] ${event.state.error}`);
          publish({ supported: event.state.supported, isActive: event.state.isActive, error: event.state.error ?? "" });
        }
        else if (event.type === "captureEvent") captures.get(event.id)?.send(event);
        else if (event.type === "shortcutPressed") void routeShortcut().catch(onError);
      });
      child.stderr.on("data", bytes => { nativeError += bytes.toString(); logger(`[appshots:native] ${bytes.toString().trim()}`); });
      child.once("error", fail);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        if (worker !== child) return;
        const error = new Error(nativeError.trim() || `The Appshot native helper exited (${signal ?? code}).`);
        reject(error); nativeFailure(error, child);
      });
    });
    await workerReady;
    const native = await request("initialize", { ownerProcessId: process.pid });
    publish({ supported: native.supported, isActive: native.isActive, error: "" });
  };
  const primaryWindow = () => {
    const windows = getMainWindows();
    const focused = getFocusedMainWindow();
    if (focused?.isFocused()) lastActiveSenderId = focused.webContents.id;
    let owner = windows.find(window => window.webContents.id === lastActiveSenderId);
    if (!owner) {
      owner = windows.at(-1) ?? null;
      let latest = -1;
      for (const window of windows) {
        const activeAt = lastActiveAt.get(window.webContents.id) ?? -1;
        if (activeAt > latest) { owner = window; latest = activeAt; }
      }
    }
    lastActiveSenderId = owner?.webContents.id ?? null;
    return owner;
  };
  const routeShortcut = async () => {
    const window = primaryWindow();
    const route = window && routes.get(window.webContents.id);
    if (!route?.allowed) { logger("[appshots] Shortcut skipped: no available task window."); return; }
    const preferences = getPreferences();
    const now = Date.now();
    const destination = appshotDestination(route, preferences.appshotDestination,
      window.isFocused() ? now : lastActiveAt.get(window.webContents.id) ?? 0, now);
    const target = await request("frontmostWindow");
    if (!target) { logger("[appshots] Shortcut skipped: no frontmost application window."); return; }
    const dispatchPrimary = () => {
      if (window.isDestroyed()) { logger("[appshots] Shortcut skipped: its task window was closed."); return; }
      window.webContents.send("minicode:appshots:shortcut", { destination, target, threadTarget: null });
      focusMainWindow(window);
    };
    if (saved.hasAcceptedIntro && handleQuickChatAppshotShortcut
      && (preferences.appshotAlwaysSendToMini || preferences.appshotDestination === "automatic" && (destination === "new" || route.isNewChatRoute))
      && await handleQuickChatAppshotShortcut(null, { preferVisibleMini: preferences.appshotAlwaysSendToMini,
        target, onUnavailable: dispatchPrimary })) return;
    dispatchPrimary();
  };
  const service = {
    get: () => ({ ...snapshot, quickChatEnabled: getQuickChatEnabled() }),
    syncFeatureState: () => publish({}),
    onStateChanged(listener) { stateListeners.add(listener); return () => stateListeners.delete(listener); },
    async initialize() {
      preferencesFile = path.join(app.getPath("userData"), "appshots-state.json");
      try {
        if (fs.existsSync(preferencesFile)) {
          const { value: loaded } = readJsonFileWithRecovery(preferencesFile, {
            fallback: () => ({}),
            validate: parsed => Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed)),
            logger,
          });
          saved = {
            ...saved,
            ...loaded,
            configuredHotkey: normalizeAppshotHotkeyForPlatform(
              Object.hasOwn(loaded, "configuredHotkey") ? loaded.configuredHotkey : saved.configuredHotkey,
              platform,
            ),
          };
        }
        publish({});
        if (platform === "win32" && windowsCaptureBridge) {
          initializedOnce = true;
          const status = typeof windowsCaptureBridge.initialize === "function"
            ? await windowsCaptureBridge.initialize({ configuredHotkey: saved.configuredHotkey })
            : { supported: true, isActive: Boolean(saved.configuredHotkey) };
          publish({
            supported: status?.supported !== false,
            isActive: Boolean(saved.configuredHotkey && status?.isActive !== false),
            error: status?.error || "",
          });
          return snapshot;
        }
        if (platform !== "darwin") return snapshot;
        initializedOnce = true;
        if (!worker) await startWorker();
        restartAttempts = 0;
        try {
          const native = await request("configure", { hotkey: saved.configuredHotkey });
          publish({ isActive: native.isActive, error: "" });
        } catch (error) { publish({ isActive: false, error: error.message }); logger(`[appshots] ${error.message}`); }
      } catch (error) { publish({ supported: false, isActive: false, error: error.message }); logger(`[appshots] ${error.message}`); }
      return snapshot;
    },
    async setHotkey(hotkey) {
      if (hotkey !== null && !supportedHotkeys.includes(hotkey)) {
        throw new Error(`Unsupported Appshot shortcut for platform ${platform}: ${String(hotkey)}`);
      }
      const previous = saved.configuredHotkey;
      if (platform === "win32" && windowsCaptureBridge) {
        try {
          let active = Boolean(hotkey);
          if (typeof windowsCaptureBridge.configure === "function") {
            const bridgeResult = await windowsCaptureBridge.configure({ hotkey });
            if (bridgeResult && bridgeResult.success === false) {
              const message = bridgeResult.error || "Failed to register Windows Appshot shortcut.";
              return { ...publish({ error: message }), success: false, error: message, state: snapshot };
            }
            active = Boolean(hotkey && bridgeResult?.isActive !== false);
          }
          try {
            persist({ ...saved, configuredHotkey: hotkey });
          } catch (error) {
            if (typeof windowsCaptureBridge.configure === "function") {
              try { await windowsCaptureBridge.configure({ hotkey: previous }); } catch { /* ignore */ }
            }
            throw error;
          }
          const nextState = publish({ supported: true, isActive: active, error: "" });
          return { ...nextState, success: true, state: nextState };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const nextState = publish({ error: message });
          return { ...nextState, success: false, error: message, state: nextState };
        }
      }
      try {
        if (!worker && platform === "darwin" && !disposed) await recoverWorker();
        const native = await request("configure", { hotkey });
        try { persist({ ...saved, configuredHotkey: hotkey }); }
        catch (error) {
          try { await request("configure", { hotkey: previous }); }
          catch (rollbackError) { throw new AggregateError([error, rollbackError], `${error.message}\nShortcut restoration failed: ${rollbackError.message}`); }
          throw error;
        }
        return { success: true, state: publish({ isActive: native.isActive, error: "" }) };
      } catch (error) { return { success: false, error: error.message, state: publish({ error: error.message }) }; }
    },
    acceptIntro() { persist({ ...saved, hasAcceptedIntro: true }); return publish({}); },
    publishRoute(window, route) { routes.set(window.webContents.id, route); },
    noteFocusedWindow(window) {
      lastActiveSenderId = window.webContents.id;
      lastActiveAt.set(lastActiveSenderId, Date.now());
    },
    noteBlurredWindow(window) { lastActiveAt.set(window.webContents.id, Date.now()); },
    releaseRoute(senderId) {
      routes.delete(senderId);
      for (const [id, capture] of captures) if (capture.senderId === senderId) {
        void service.cancelCapture(senderId, id).catch(onError);
        captures.delete(id);
      }
    },
    releaseWindow(senderId) {
      service.releaseRoute(senderId); lastActiveAt.delete(senderId);
      if (lastActiveSenderId === senderId) lastActiveSenderId = null;
    },
    async frontmostWindow() {
      if (platform === "win32" && windowsCaptureBridge && typeof windowsCaptureBridge.frontmostWindow === "function") {
        return windowsCaptureBridge.frontmostWindow();
      }
      if (!worker && platform === "darwin" && !disposed) await recoverWorker();
      return request("frontmostWindow");
    },
    async capture(window, { id, target, workspaceRoot }) {
      const controller = new AbortController();
      const capture = { senderId: window.webContents.id, controller, started: false,
        send: event => window.webContents.send("minicode:appshots:captureEvent", event) };
      captures.set(id, capture);
      try {
        const requirements = await readRequirements(window, workspaceRoot, controller.signal);
        controller.signal.throwIfAborted();
        if (requirements.allow_appshots === false) throw new Error("Appshots are disabled by administrator requirements.");
        if (platform === "win32" && windowsCaptureBridge && typeof windowsCaptureBridge.capture === "function") {
          capture.started = true;
          return await windowsCaptureBridge.capture({
            id,
            target,
            signal: controller.signal,
            soundEnabled: getPreferences().appshotSoundEnabled,
            emit: event => capture.send(event),
          });
        }
        if (!worker && platform === "darwin" && !disposed) await recoverWorker();
        capture.started = true;
        return await request("capture", { target, soundEnabled: getPreferences().appshotSoundEnabled }, id);
      }
      finally { captures.delete(id); }
    },
    async cancelCapture(senderId, id) {
      const capture = captures.get(id);
      if (capture?.senderId !== senderId) return;
      capture.controller.abort();
      if (!capture.started) return;
      if (platform === "win32" && windowsCaptureBridge?.cancelCapture) {
        await windowsCaptureBridge.cancelCapture(id);
        return;
      }
      const child = worker;
      if (!child || child.killed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
      await writeToChild(child, { id, method: "cancelCapture" });
    },
    async dispose() {
      disposed = true;
      clearRestartTimer();
      routes.clear(); lastActiveAt.clear(); lastActiveSenderId = null;
      for (const capture of captures.values()) capture.controller.abort();
      if (platform === "win32" && windowsCaptureBridge?.dispose) {
        await windowsCaptureBridge.dispose();
        captures.clear();
        return;
      }
      if (!worker) return;
      const child = worker;
      await request("dispose");
      const cancelled = new Error("Appshot capture was cancelled because its native helper was stopped.");
      cancelled.name = "AbortError";
      for (const receipt of pending.values()) { clearTimeout(receipt.timer); receipt.reject(cancelled); }
      pending.clear(); captures.clear();
      child.stdin.end(); worker = null; workerReady = null;
    },
  };
  return service;
}

const DEFAULT_REGION_SCREENSHOT_HOTKEYS = Object.freeze({
  screenshotToCurrentChat: "Control+Shift+4",
  screenshotToNewChat: "Control+Alt+Shift+4",
});

function normalizeAcceleratorTokens(accelerator) {
  return String(accelerator || "")
    .split("+")
    .map(part => part.trim().toLowerCase())
    .filter(Boolean);
}

function isMacReservedScreenshotHotkey(accelerator) {
  const tokens = normalizeAcceleratorTokens(accelerator);
  if (tokens.length !== 3) return false;
  const hasCmd = tokens.includes("command") || tokens.includes("cmd")
    || tokens.includes("commandorcontrol") || tokens.includes("cmdorctrl")
    || tokens.includes("super") || tokens.includes("meta");
  const hasShift = tokens.includes("shift");
  const hasDigit = tokens.includes("3") || tokens.includes("4") || tokens.includes("5");
  return hasCmd && hasShift && hasDigit;
}

function validateRegionScreenshotHotkey(accelerator, platform = process.platform) {
  if (accelerator === null || accelerator === undefined || accelerator === "") return null;
  if (typeof accelerator !== "string") {
    throw new TypeError("Region screenshot shortcut must be a string or null.");
  }
  const trimmed = accelerator.trim();
  if (!trimmed) return null;
  const tokens = normalizeAcceleratorTokens(trimmed);
  if (tokens.length < 2) {
    throw new Error("Region screenshot shortcut must include at least one modifier and a key.");
  }
  if (platform === "darwin" && isMacReservedScreenshotHotkey(trimmed)) {
    throw new Error("Cannot bind macOS system screenshot shortcut (Cmd+Shift+3/4/5). Use Control+Shift+4 instead.");
  }
  return trimmed;
}

function createRegionScreenshotController({
  app = null,
  globalShortcut = null,
  nativeImage = null,
  getMainWindows = () => [],
  getFocusedMainWindow = () => null,
  createPrimaryWindow = null,
  focusMainWindow = () => {},
  spawnCapture = spawn,
  captureRegionImage = null,
  logger = () => {},
  platform = process.platform,
  preferencesPath = "",
  tempDir = os.tmpdir(),
} = {}) {
  let disposed = false;
  let captureInFlight = false;
  let saved = { ...DEFAULT_REGION_SCREENSHOT_HOTKEYS };
  const registeredAccelerators = new Map();
  const pendingSelections = new Map();
  const status = {
    screenshotToCurrentChat: { accelerator: saved.screenshotToCurrentChat, registered: false, error: "" },
    screenshotToNewChat: { accelerator: saved.screenshotToNewChat, registered: false, error: "" },
  };

  const resolveFile = () => {
    if (preferencesPath) return preferencesPath;
    if (typeof app?.getPath === "function") {
      return path.join(app.getPath("userData"), "region-screenshot-hotkeys.json");
    }
    return "";
  };

  const persist = (next) => {
    const file = resolveFile();
    if (file) {
      atomicWriteTextSync(file, `${JSON.stringify(next, null, 2)}\n`);
    }
    saved = { ...next };
  };

  const unregisterAll = () => {
    if (globalShortcut && typeof globalShortcut.unregister === "function") {
      for (const acc of registeredAccelerators.values()) {
        try { globalShortcut.unregister(acc); } catch { /* ignore */ }
      }
    }
    registeredAccelerators.clear();
  };

  const registerOne = (key, destination) => {
    const accelerator = saved[key];
    if (!accelerator) {
      status[key] = { accelerator: null, registered: false, error: "" };
      return;
    }
    if (!globalShortcut || typeof globalShortcut.register !== "function") {
      status[key] = { accelerator, registered: false, error: "globalShortcut API is unavailable." };
      return;
    }
    try {
      const ok = Boolean(globalShortcut.register(accelerator, () => {
        void triggerSelection(destination).catch(error => {
          logger(`[region-screenshot] shortcut trigger failed: ${error?.message || error}`);
        });
      }));
      if (ok) {
        registeredAccelerators.set(key, accelerator);
        status[key] = { accelerator, registered: true, error: "" };
      } else {
        status[key] = { accelerator, registered: false, error: `Shortcut ${accelerator} could not be registered (in use by another app).` };
      }
    } catch (error) {
      status[key] = { accelerator, registered: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  const registerAll = () => {
    unregisterAll();
    if (disposed) return;
    registerOne("screenshotToCurrentChat", "current");
    registerOne("screenshotToNewChat", "new");
  };

  const getHotkeys = () => ({
    hotkeys: { ...saved },
    status: {
      screenshotToCurrentChat: { ...status.screenshotToCurrentChat },
      screenshotToNewChat: { ...status.screenshotToNewChat },
    },
    defaults: { ...DEFAULT_REGION_SCREENSHOT_HOTKEYS },
    platform,
  });

  const broadcastHotkeys = () => {
    const snapshot = getHotkeys();
    for (const win of getMainWindows()) {
      if (win && !win.isDestroyed?.()) {
        win.webContents?.send?.("minicode:screenshot:hotkeysChanged", snapshot);
      }
    }
    return snapshot;
  };

  const readPngDimensions = (png) => {
    if (nativeImage && typeof nativeImage.createFromBuffer === "function") {
      try {
        const img = nativeImage.createFromBuffer(png);
        if (img && !img.isEmpty?.() && typeof img.getSize === "function") {
          const size = img.getSize();
          if (size && Number(size.width) > 0 && Number(size.height) > 0) {
            return { width: Number(size.width), height: Number(size.height) };
          }
        }
      } catch { /* fall back to PNG header parse */ }
    }
    if (
      Buffer.isBuffer(png)
      && png.length >= 24
      && png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47
    ) {
      return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    }
    return { width: 0, height: 0 };
  };

  const captureMacRegionToTempFile = async () => {
    if (platform !== "darwin") {
      return { cancelled: false, captureMode: "overlay" };
    }
    // W10DW4-01: Write interactive region capture to a unique temp PNG in os.tmpdir()
    // instead of touching the user's system clipboard; async-read & unlink in finally.
    const tempFile = path.join(tempDir || os.tmpdir(), `minicode-shot-${process.pid}-${randomUUID()}.png`);
    try {
      const exitCode = await new Promise((resolve) => {
        let settled = false;
        const done = (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(code);
        };
        let child;
        try {
          child = spawnCapture("screencapture", ["-i", "-x", tempFile], { stdio: "ignore" });
        } catch {
          done(-1);
          return;
        }
        const timer = setTimeout(() => {
          try { child.kill(); } catch { /* ignore */ }
          done(-1);
        }, 120_000);
        timer.unref?.();
        child.once("error", () => done(-1));
        child.once("exit", (code) => done(code ?? -1));
      });
      if (exitCode !== 0) {
        return { cancelled: true, captureMode: "native-region" };
      }
      let png = null;
      try {
        png = await fs.promises.readFile(tempFile);
      } catch {
        png = null;
      }
      if (!png || png.length === 0) {
        return { cancelled: true, captureMode: "native-region" };
      }
      const size = readPngDimensions(png);
      return {
        cancelled: false,
        captureMode: "native-region",
        mimeType: "image/png",
        dataUrl: `data:image/png;base64,${png.toString("base64")}`,
        width: size.width,
        height: size.height,
      };
    } finally {
      await fs.promises.unlink(tempFile).catch(() => {});
    }
  };

  const waitForWindowReady = (win, { waitIfLoading = true, timeoutMs = 15_000 } = {}) => {
    const wc = win?.webContents;
    if (!wc || win.isDestroyed?.() || wc.isDestroyed?.()) return Promise.resolve(false);
    const isLoading = Boolean(
      (typeof wc.isLoadingMainFrame === "function" && wc.isLoadingMainFrame())
      || (typeof wc.isLoading === "function" && wc.isLoading()),
    );
    if (!waitIfLoading || !isLoading || typeof wc.once !== "function") {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ready) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        wc.removeListener?.("did-finish-load", onLoaded);
        wc.removeListener?.("destroyed", onDestroyed);
        win.removeListener?.("closed", onDestroyed);
        resolve(ready);
      };
      const onLoaded = () => finish(true);
      const onDestroyed = () => finish(false);
      const timer = setTimeout(() => finish(!win.isDestroyed?.() && !wc.isDestroyed?.()), timeoutMs);
      timer.unref?.();
      wc.once("did-finish-load", onLoaded);
      wc.once("destroyed", onDestroyed);
      win.once?.("closed", onDestroyed);
    });
  };

  const rememberPendingSelection = (senderId, payload) => {
    if (senderId === undefined || senderId === null) return;
    const prev = pendingSelections.get(senderId);
    if (prev?.timer) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      if (pendingSelections.get(senderId)?.payload === payload) {
        pendingSelections.delete(senderId);
      }
    }, 30_000);
    timer.unref?.();
    pendingSelections.set(senderId, { payload, timer });
  };

  const consumePendingSelection = (senderId) => {
    const entry = pendingSelections.get(senderId);
    if (!entry) return null;
    clearTimeout(entry.timer);
    pendingSelections.delete(senderId);
    return entry.payload;
  };

  const triggerSelection = async (destination = "current", options = {}) => {
    if (disposed) return { ok: false, cancelled: true, reason: "disposed" };
    const normalizedDest = destination === "new" ? "new" : "current";
    if (captureInFlight) {
      return { ok: false, cancelled: true, reason: "in_flight", destination: normalizedDest };
    }
    captureInFlight = true;
    try {
      // W10DW4-01: Execute capture BEFORE creating/revealing any primary window so
      // cancelling (Esc) never spawns or leaks a hidden BrowserWindow.
      let captureResult = { cancelled: false, captureMode: "overlay" };
      if (typeof captureRegionImage === "function" && options.skipNativeCapture !== true) {
        captureResult = await captureRegionImage({ destination: normalizedDest, platform });
      } else if (options.skipNativeCapture !== true && platform === "darwin") {
        captureResult = await captureMacRegionToTempFile();
      }
      if (captureResult?.cancelled) {
        return { ok: true, cancelled: true, destination: normalizedDest, createdHiddenWindow: false };
      }

      let targetWindow = getFocusedMainWindow?.() || getMainWindows()[0] || null;
      let createdHiddenWindow = false;
      if (!targetWindow && typeof createPrimaryWindow === "function") {
        targetWindow = await createPrimaryWindow({ deferShow: true, show: false });
        createdHiddenWindow = Boolean(targetWindow);
      }
      if (!targetWindow || targetWindow.isDestroyed?.()) {
        logger("[region-screenshot] skipped: no target main window available.");
        return { ok: false, cancelled: true, reason: "no_window", destination: normalizedDest };
      }

      const ready = await waitForWindowReady(targetWindow, { waitIfLoading: true });
      if (!ready || targetWindow.isDestroyed?.() || targetWindow.webContents?.isDestroyed?.()) {
        return { ok: false, cancelled: true, reason: "window_closed", destination: normalizedDest };
      }

      const payload = {
        id: randomUUID(),
        capturedAt: Date.now(),
        type: "screenshot-selection-shortcut",
        destination: normalizedDest,
        createdHiddenWindow,
        captureMode: captureResult?.captureMode || "overlay",
        ...(captureResult?.dataUrl
          ? {
              imageDataUrl: captureResult.dataUrl,
              mimeType: captureResult.mimeType || "image/png",
              width: Number(captureResult.width) || 0,
              height: Number(captureResult.height) || 0,
            }
          : {}),
      };
      rememberPendingSelection(targetWindow.webContents?.id, payload);
      targetWindow.webContents?.send?.("minicode:screenshot:selectionShortcut", payload);
      focusMainWindow?.(targetWindow);
      return {
        ok: true,
        cancelled: false,
        delivered: true,
        id: payload.id,
        capturedAt: payload.capturedAt,
        destination: normalizedDest,
        createdHiddenWindow,
        captureMode: payload.captureMode,
        hasImage: Boolean(payload.imageDataUrl),
      };
    } finally {
      captureInFlight = false;
    }
  };

  const initialize = () => {
    const file = resolveFile();
    if (file && fs.existsSync(file)) {
      const { value: loaded } = readJsonFileWithRecovery(file, {
        fallback: () => ({}),
        validate: parsed => Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed)),
        logger,
      });
      for (const key of ["screenshotToCurrentChat", "screenshotToNewChat"]) {
        if (key in loaded) {
          try {
            saved[key] = validateRegionScreenshotHotkey(loaded[key], platform);
          } catch {
            saved[key] = DEFAULT_REGION_SCREENSHOT_HOTKEYS[key];
          }
        }
      }
    }
    registerAll();
    return getHotkeys();
  };

  const setHotkeys = (patch = {}) => {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new TypeError("Region screenshot hotkeys patch must be an object.");
    }
    const allowedKeys = new Set(["screenshotToCurrentChat", "screenshotToNewChat"]);
    for (const key of Object.keys(patch)) {
      if (!allowedKeys.has(key)) {
        throw new Error(`Unsupported region screenshot hotkey field: ${key}`);
      }
    }
    const next = { ...saved };
    for (const key of Object.keys(patch)) {
      next[key] = validateRegionScreenshotHotkey(patch[key], platform);
    }
    if (
      next.screenshotToCurrentChat
      && next.screenshotToNewChat
      && normalizeAcceleratorTokens(next.screenshotToCurrentChat).sort().join("+")
        === normalizeAcceleratorTokens(next.screenshotToNewChat).sort().join("+")
    ) {
      throw new Error("screenshotToCurrentChat and screenshotToNewChat cannot use the same shortcut.");
    }
    persist(next);
    registerAll();
    return broadcastHotkeys();
  };

  const dispose = () => {
    disposed = true;
    for (const entry of pendingSelections.values()) clearTimeout(entry.timer);
    pendingSelections.clear();
    unregisterAll();
  };

  return {
    initialize,
    getHotkeys,
    setHotkeys,
    triggerSelection,
    consumePendingSelection,
    dispose,
  };
}

function createWindowsAppshotBridge({
  desktopCapturer,
  excludeTitles = ["MiniCode"],
} = {}) {
  if (!desktopCapturer || typeof desktopCapturer.getSources !== "function") {
    return null;
  }
  const excluded = new Set(excludeTitles.map(t => String(t || "").toLowerCase()));
  const selectSource = async (target = null) => {
    const sources = await desktopCapturer.getSources({
      types: ["window"],
      thumbnailSize: { width: 1920, height: 1080 },
      fetchWindowIcons: true,
    });
    if (!Array.isArray(sources) || sources.length === 0) return null;
    if (target?.windowId) {
      const byId = sources.find(s => s.id === target.windowId);
      if (byId) return byId;
    }
    if (target?.windowTitle) {
      const byTitle = sources.find(s => s.name === target.windowTitle);
      if (byTitle) return byTitle;
    }
    return sources.find(s => {
      const name = String(s.name || "").trim();
      return name && !excluded.has(name.toLowerCase());
    }) || sources[0];
  };
  return {
    capabilities: ["windows_appshots_v1"],
    async initialize({ configuredHotkey = null } = {}) {
      return { supported: true, isActive: Boolean(configuredHotkey), error: "" };
    },
    async frontmostWindow() {
      const source = await selectSource(null);
      if (!source) return null;
      const numericId = Number(String(source.id || "").split(":")[1]) || 0;
      return {
        processId: 0,
        windowNumber: numericId,
        windowId: source.id,
        appName: source.name || "Window",
        bundleIdentifier: source.id || "windows.window",
        windowTitle: source.name || null,
      };
    },
    async capture({ id, target = null, signal = null, emit = () => {} } = {}) {
      if (signal?.aborted) {
        const err = new Error("Appshot capture was cancelled.");
        err.name = "AbortError";
        throw err;
      }
      const source = await selectSource(target);
      if (signal?.aborted) {
        const err = new Error("Appshot capture was cancelled.");
        err.name = "AbortError";
        throw err;
      }
      if (!source) {
        throw new Error("There is no capturable application window available on Windows.");
      }
      const numericId = Number(String(source.id || "").split(":")[1]) || 0;
      const context = {
        processId: target?.processId || 0,
        windowNumber: target?.windowNumber || numericId,
        windowId: source.id,
        appName: target?.appName || source.name || "Window",
        bundleIdentifier: target?.bundleIdentifier || source.id || "windows.window",
        windowTitle: source.name || target?.windowTitle || null,
        permissionGrantState: "screen_recording_granted",
        axTree: null,
        accessibilityUnavailable: true,
      };
      emit({ type: "captureEvent", id, phase: "metadata", context: { ...context } });
      emit({ type: "captureEvent", id, phase: "accessibility", context: { ...context } });
      const pngBuffer = source.thumbnail?.toPNG?.();
      if (!pngBuffer || pngBuffer.length === 0) {
        throw new Error("Windows could not encode the captured window image.");
      }
      context.imageName = `${context.appName}-${id}.png`;
      context.imageDataUrl = `data:image/png;base64,${pngBuffer.toString("base64")}`;
      const iconPng = source.appIcon?.toPNG?.();
      if (iconPng && iconPng.length > 0) {
        context.appIconDataUrl = `data:image/png;base64,${iconPng.toString("base64")}`;
      }
      emit({ type: "captureEvent", id, phase: "screenshot", context: { ...context } });
      return context;
    },
    async configure({ hotkey } = {}) {
      if (hotkey !== null && hotkey !== undefined && !WINDOWS_HOTKEYS.includes(hotkey)) {
        return { success: false, isActive: false, error: `Unsupported Windows Appshot shortcut: ${String(hotkey)}` };
      }
      return { success: true, isActive: Boolean(hotkey), error: "" };
    },
    async cancelCapture() {},
    async dispose() {},
  };
}

module.exports = {
  createAppshots,
  createWindowsAppshotBridge,
  appshotDestination,
  HOTKEYS,
  MACOS_HOTKEYS,
  WINDOWS_HOTKEYS,
  getSupportedAppshotHotkeys,
  getRecommendedAppshotHotkeyCatalog,
  normalizeAppshotHotkeyForPlatform,
  DEFAULT_REGION_SCREENSHOT_HOTKEYS,
  validateRegionScreenshotHotkey,
  createRegionScreenshotController,
};
