"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("the isolated dictation preload carries its real owner and exposes only the setup contract", async () => {
  const handlers = new Map(), listeners = new Map(), calls = [];
  const main = { isDestroyed: () => false, webContents: { id: 11, mainFrame: {}, send: (channel, value) => calls.push([channel, value]) } };
  const setup = { isDestroyed: () => false, webContents: { id: 27, mainFrame: {} } };
  const event = { sender: setup.webContents, senderFrame: setup.webContents.mainFrame };
  const mainEvent = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const record = { windowInstanceId: "retained-main-owner", remoteHostId: "", pendingProviderSettings: false };
  const setupState = { supported: true, holdHotkey: "Fn", microphone: "denied", inputMonitoring: "granted", accessibility: false };
  const hotkeys = { available: true, holdHotkey: "Fn", toggleHotkey: "", listenerStatus: "disabled", error: "" };
  const preferences = { speechEnabled: true, speechProvider: "custom", speechModel: "local-asr", speechLanguage: "zh", microphoneId: "", dictationDictionary: ["完整词组,不拆开"] };
  const localRuntime = { apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000", runtimeToken: "fixture-local", revision: 4 };
  const box = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: box, process, console,
    require: name => name === "electron" ? { ipcMain: { on() {}, handle: (channel, handler) => handlers.set(channel, handler) } } : requireDesktop(name),
  });
  box.exports.init({ getWindowForSender: sender => sender === main.webContents ? main : null, getWindowRecord: () => record,
    getMainWindows: () => [main], getBackendRuntimeConfig: () => localRuntime, focusMainWindow: window => calls.push(["focus", window.webContents.id]),
    desktopPreferences: { getDictationPreferences: () => preferences },
    dictationSetup: { getWindowForSender: sender => sender === setup.webContents ? setup : null, close: sender => calls.push(["close", sender.id]) },
    dictationHotkeys: { get: async () => hotkeys, getSetup: async () => setupState, openSetup: async sender => calls.push(["openSetup", sender]),
      requestPermission: async permission => { calls.push(["permission", permission]); return setupState; }, enable: async () => ({ success: false, reason: "permissions-required" }),
      trialPress: async (sender, value) => calls.push(["trialPress", sender, value]), trialCancel: sender => calls.push(["trialCancel", sender]),
      started: (sender, token) => { calls.push(["started", sender, token]); return true; },
      insert: async (sender, token, text) => { calls.push(["insert", sender, token, text]); return false; }, complete: async (sender, token) => calls.push(["complete", sender, token]),
    },
  });
  box.exports.registerIpcHandlers();
  let runtime, exposedKey;
  const cloneExposedForContextBridge = (value) => {
    const bridged = {};
    for (const key of Object.keys(value)) {
      const entry = value[key];
      // Simulate real Electron contextBridge: getters are eagerly evaluated once and frozen as plain values; functions are proxied.
      bridged[key] = typeof entry === "function" ? (...args) => entry(...args) : entry;
    }
    return bridged;
  };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "dictation-setup-preload.js"), "utf8"), {
    process: { argv: ["--minicode-dictation-locale=zh-CN"] },
    require: name => {
      assert.equal(name, "electron");
      return { contextBridge: { exposeInMainWorld: (key, value) => { exposedKey = key; runtime = cloneExposedForContextBridge(value); } },
        ipcRenderer: { invoke: async (channel, ...args) => handlers.get(channel)(event, ...args), on: (channel, listener) => listeners.set(channel, listener),
          removeListener: (channel, listener) => { assert.equal(listeners.get(channel), listener); listeners.delete(channel); } } };
    },
  });
  assert.equal(exposedKey, "__MINICODE_DICTATION_SETUP__");
  assert.equal(runtime.locale, "zh-CN");
  assert.equal(runtime.getLocale(), "zh-CN");
  assert.deepEqual(Object.keys(runtime).sort(), ["locale", "getLocale", "get", "getSetup", "getPreferences", "getLocalRuntime", "openProviderSettings", "requestPermission", "enable", "trialPress", "trialCancel", "started", "insert", "complete", "close", "onEvent", "onState", "onError", "onLocale", "onLocaleChanged"].sort());
  // Even before any renderer registers onLocale/onLocaleChanged, getLocale() reflects live updates across contextBridge
  listeners.get("minicode:dictation:locale")({}, "ja-JP");
  assert.equal(runtime.getLocale(), "ja-JP");
  assert.equal(runtime.locale, "zh-CN");
  assert.equal(await runtime.get(), hotkeys); assert.equal(await runtime.getSetup(), setupState); assert.equal(await runtime.getPreferences(), preferences);
  assert.deepEqual({ ...await runtime.getLocalRuntime() }, { apiBaseUrl: localRuntime.apiBaseUrl, runtimeToken: localRuntime.runtimeToken, revision: 4 });
  assert.equal(await runtime.requestPermission("microphone"), setupState); assert.deepEqual(await runtime.enable(), { success: false, reason: "permissions-required" });
  await runtime.trialPress(true); await runtime.trialPress(false); await runtime.trialCancel();
  assert.equal(await runtime.started("actual-trial-token"), true); assert.equal(await runtime.insert("actual-trial-token", "retained Notes text"), false);
  await runtime.complete("actual-trial-token"); await runtime.close(); await runtime.openProviderSettings();
  assert.deepEqual(calls.slice(0, 8), [["permission", "microphone"], ["trialPress", 27, true], ["trialPress", 27, false], ["trialCancel", 27], ["started", 27, "actual-trial-token"], ["insert", 27, "actual-trial-token", "retained Notes text"], ["complete", 27, "actual-trial-token"], ["close", 27]]);
  assert.equal(record.pendingProviderSettings, true); assert.deepEqual(calls.at(-1), ["focus", 11]);
  const payloads = [["onEvent", "minicode:dictation:event", { action: "cancel", token: "actual-trial-token", targetKind: "trial" }],
    ["onState", "minicode:dictation:state", hotkeys], ["onError", "minicode:dictation:setup-error", "actual setup error"]];
  for (const [method, channel, payload] of payloads) {
    let delivered; const stop = runtime[method](value => { delivered = value; });
    listeners.get(channel)({}, payload); assert.equal(delivered, payload);
    stop(); assert.equal(listeners.has(channel), false);
  }
  const localeDelivered = [];
  const stopLocale = runtime.onLocale(value => localeDelivered.push(["onLocale", value]));
  const stopLocaleChanged = runtime.onLocaleChanged(value => localeDelivered.push(["onLocaleChanged", value]));
  listeners.get("minicode:dictation:locale")({}, "en-US");
  assert.equal(runtime.getLocale(), "en-US");
  assert.deepEqual(localeDelivered, [["onLocale", "en-US"], ["onLocaleChanged", "en-US"]]);
  stopLocale();
  stopLocaleChanged();
  listeners.get("minicode:dictation:locale")({}, "fr-FR");
  assert.equal(runtime.getLocale(), "fr-FR");
  assert.equal(localeDelivered.length, 2);
  for (const method of ["get", "getSetup", "getPreferences", "getLocalRuntime", "openProviderSettings", "requestPermission", "enable", "trialPress", "trialCancel", "started", "insert", "complete", "closeSetup"]) {
    assert.throws(() => handlers.get("minicode:dictation:" + method)({ ...event, senderFrame: {} }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
    assert.throws(() => handlers.get("minicode:dictation:" + method)({ sender: { mainFrame: {} }, senderFrame: {} }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  }
  for (const method of ["openSetup", "configure", "captureShortcut", "suspend", "migratePreferences", "consumeProviderSettings"]) {
    assert.throws(() => handlers.get("minicode:dictation:" + method)(event), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  }
  for (const method of ["trialPress", "trialCancel", "closeSetup"]) {
    assert.throws(() => handlers.get("minicode:dictation:" + method)(mainEvent), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  }
  await handlers.get("minicode:dictation:openSetup")(mainEvent); assert.deepEqual(calls.at(-1), ["openSetup", 11]);
});

test("dictation setup window hides on normal close but allows close and destroys cleanly on app quit or dispose", async () => {
  const { EventEmitter } = require("node:events");
  const { createDictationSetupWindow } = require("../../dictation-setup-window");
  let quitting = false;
  const created = [];
  class MockBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.destroyed = false;
      this.hidden = false;
      this.webContents = Object.assign(new EventEmitter(), {
        id: 77,
        setWindowOpenHandler() {},
        send() {},
      });
      created.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isFocused() { return false; }
    setBounds() {}
    show() { this.hidden = false; }
    focus() {}
    hide() { this.hidden = true; this.emit("hide"); }
    async loadURL() {}
    close() {
      const event = { prevented: false, preventDefault() { this.prevented = true; } };
      this.emit("close", event);
      if (!event.prevented) this.destroy();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit("closed");
    }
  }
  const setup = createDictationSetupWindow({
    BrowserWindow: MockBrowserWindow,
    screen: {
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
    },
    hotkeys: {
      setSetupWindow() {},
      async setSetupFocused() {},
      releaseWindow() {},
    },
    getFrontendTarget: () => ({ type: "url", value: "http://127.0.0.1:5173/" }),
    getLocale: () => "en-US",
    isAppQuitting: () => quitting,
    onError: () => {},
  });

  await setup.open();
  const win = created[0];
  // Normal user close hides the window instead of destroying
  win.close();
  assert.equal(win.hidden, true);
  assert.equal(win.isDestroyed(), false);

  // When app is quitting, close is NOT prevented and window destroys cleanly
  quitting = true;
  win.close();
  assert.equal(win.isDestroyed(), true);

  // Re-opening after cancelling quit and calling dispose() immediately destroys
  quitting = false;
  await setup.open();
  const win2 = created[1];
  assert.equal(win2.isDestroyed(), false);
  setup.dispose();
  assert.equal(win2.isDestroyed(), true);

  // Verify startup-error.js wraps retry in try/finally so rejected IPC cannot freeze button
  const startupErrorSource = fs.readFileSync(path.join(desktopRoot, "startup-error.js"), "utf8");
  assert.match(startupErrorSource, /try\s*\{[\s\S]*window\.minicodeStartup\.retry\(\)[\s\S]*\}\s*catch[\s\S]*finally\s*\{[\s\S]*setBusy\(false\)/);
});
