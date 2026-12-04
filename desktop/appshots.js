"use strict";

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { atomicWriteTextSync, readJsonFileWithRecovery } = require("./utils");

const HOTKEYS = ["DoubleCommand", "DoubleOption", "DoubleShift"];

function appshotDestination(route, destination, lastFocusedAt, now = Date.now()) {
  if (!route?.canAccept) return "new";
  if (destination === "last-chat") return "current";
  if (destination === "new-chat") return route.isNewChatRoute ? "current" : "new";
  return now - lastFocusedAt <= 60_000 ? "current" : "new";
}

function createAppshots({ app, getMainWindows, getFocusedMainWindow, focusMainWindow,
  readRequirements, handleQuickChatAppshotShortcut = null, getQuickChatEnabled = () => false, getPreferences, onError, logger, platform = process.platform,
  spawnNative = spawn, helperPath, restartDelayMs = 1_000, maxRestartAttempts = 5 }) {
  let worker = null;
  let workerReady = null;
  let disposed = false;
  let initializedOnce = false;
  let restartAttempts = 0;
  let restartTimer = null;
  let restarting = null;
  let preferencesFile = "";
  let saved = { configuredHotkey: platform === "darwin" ? "DoubleCommand" : null, hasAcceptedIntro: false };
  let snapshot = { supported: false, configuredHotkey: saved.configuredHotkey, isActive: false, hasAcceptedIntro: false,
    quickChatEnabled: getQuickChatEnabled(), error: "" };
  const routes = new Map();
  const lastActiveAt = new Map();
  let lastActiveSenderId = null;
  const pending = new Map();
  const captures = new Map();
  const stateListeners = new Set();
  const publish = patch => {
    snapshot = { ...snapshot, ...patch, configuredHotkey: saved.configuredHotkey, hasAcceptedIntro: saved.hasAcceptedIntro,
      quickChatEnabled: getQuickChatEnabled() };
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
          saved = { ...saved, ...loaded };
        }
        publish({});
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
      if (hotkey !== null && !HOTKEYS.includes(hotkey)) throw new Error("Unsupported Appshot shortcut.");
      const previous = saved.configuredHotkey;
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
      const child = worker;
      if (!child || child.killed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
      await writeToChild(child, { id, method: "cancelCapture" });
    },
    async dispose() {
      disposed = true;
      clearRestartTimer();
      routes.clear(); lastActiveAt.clear(); lastActiveSenderId = null;
      for (const capture of captures.values()) capture.controller.abort();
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

module.exports = { createAppshots, appshotDestination };
