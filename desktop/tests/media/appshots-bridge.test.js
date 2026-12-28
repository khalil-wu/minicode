"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("Appshots IPC and preload keep the native owner, system cancellation, and real capture events", async () => {
  const handlers = new Map(), subscriptions = new Map(), calls = [];
  const contents = { id: 17, mainFrame: {} }, window = { webContents: contents, isDestroyed: () => false };
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const state = { supported: true, quickChatEnabled: false, configuredHotkey: "DoubleCommand", isActive: true, hasAcceptedIntro: true, error: "" };
  const context = { processId: 101, windowNumber: 22, appName: "Browser", bundleIdentifier: "fixture.browser", windowTitle: "Original",
    axTree: "Real captured text", imageName: "capture.png", imageDataUrl: "data:image/png;base64,AA==" };
  let failure = null;
  const api = { get: () => state, setHotkey: hotkey => ({ success: true, state: { ...state, configuredHotkey: hotkey } }),
    acceptIntro: () => state, frontmostWindow: () => context,
    publishRoute: (owner, route) => calls.push(["route", owner, route]),
    capture: async (owner, request) => { calls.push(["capture", owner, request]); if (failure) throw failure; return context; },
    cancelCapture: (sender, id) => calls.push(["cancel", sender, id]) };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console,
    require: name => name === "electron" ? { ipcMain: { on() {}, handle: (channel, handler) => handlers.set(channel, handler) } } : requireDesktop(name),
  });
  moduleBox.exports.init({ appshots: api, getWindowForSender: sender => sender === contents ? window : null,
    getWindowRecord: () => ({ windowInstanceId: "original-owner" }) });
  moduleBox.exports.registerIpcHandlers();
  let runtime;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({ ipcRenderer: { sendSync: () => ({}), on: (channel, listener) => subscriptions.set(channel, listener),
      removeListener: channel => subscriptions.delete(channel), invoke: async (channel, ...args) => handlers.get(channel)(event, ...args) },
      contextBridge: { exposeInMainWorld: (_name, value) => { runtime = value; } } }),
    process: { env: {}, argv: [], contextIsolated: true, platform: "darwin", arch: "arm64" }, window: {}, console,
  });
  const native = runtime.desktop.appshots;
  assert.equal(await native.get(), state);
  assert.equal((await native.setHotkey("DoubleOption")).state.configuredHotkey, "DoubleOption");
  assert.equal(await native.acceptIntro(), state); assert.equal(await native.frontmostWindow(), context);
  const route = { allowed: true, canAccept: true, isNewChatRoute: false, workspaceRoot: "/original" };
  await native.publishRoute(route);
  const request = { id: "capture-owner", target: context, workspaceRoot: "/original" };
  assert.equal(await native.capture(request), context);
  await native.cancelCapture(request.id);
  assert.deepEqual(calls, [["route", window, route], ["capture", window, request], ["cancel", 17, "capture-owner"]]);
  failure = Object.assign(new Error("Capture cancelled by its original owner"), { name: "AbortError" });
  await assert.rejects(native.capture(request), { name: "AbortError", message: "Capture cancelled by its original owner" });
  failure = new Error("Actual native screenshot error");
  await assert.rejects(native.capture(request), /Actual native screenshot error/);
  for (const suffix of ["get", "setHotkey", "acceptIntro", "publishRoute", "frontmostWindow", "capture", "cancelCapture"]) {
    assert.throws(() => handlers.get(`minicode:appshots:${suffix}`)({ ...event, senderFrame: {} }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  }
  let delivered;
  const stop = native.onCaptureEvent(value => { delivered = value; });
  const payload = { id: "capture-owner", phase: "permissionRequired", accessibility: false, screenCapture: true };
  subscriptions.get("minicode:appshots:captureEvent")({}, payload); assert.equal(delivered, payload);
  stop(); assert.equal(subscriptions.has("minicode:appshots:captureEvent"), false);
});

test("W10FW4-07 & W11DESK-15: minicode:regionScreenshot:consumePendingSelection consumes cold-start queued screenshot via preload and rejects foreign senders", async () => {
  const handlers = new Map();
  const contents = { id: 91, mainFrame: {} };
  const win = { webContents: contents, isDestroyed: () => false };
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const consumedSenderIds = [];
  let queued = { destination: "current-chat", imageDataUrl: "data:image/png;base64,AA==", width: 100, height: 80 };

  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, __dirname: desktopRoot, process, console, setTimeout, clearTimeout,
    require: name => name === "electron"
      ? { ipcMain: { on() {}, handle: (channel, handler) => handlers.set(channel, handler) } }
      : requireDesktop(name),
  });
  moduleBox.exports.init({
    regionScreenshot: {
      consumePendingSelection: (senderId) => {
        consumedSenderIds.push(senderId);
        const value = queued;
        queued = null;
        return value;
      },
    },
    getWindowForSender: sender => sender === contents ? win : null,
    getWindowRecord: () => ({ windowInstanceId: "region-owner" }),
  });
  moduleBox.exports.registerIpcHandlers();

  let runtime;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({
      ipcRenderer: {
        sendSync: () => ({}),
        on() {},
        removeListener() {},
        invoke: async (channel, ...args) => handlers.get(channel)(event, ...args),
      },
      contextBridge: { exposeInMainWorld: (_name, value) => { runtime = value; } },
    }),
    process: { env: {}, argv: [], contextIsolated: true, platform: "darwin", arch: "arm64" },
    window: {},
    console,
  });

  // First call consumes pending selection for event.sender.id; second call returns null
  const first = await runtime.desktop.regionScreenshot.consumePendingSelection();
  assert.equal(first?.destination, "current-chat");
  assert.equal(first?.imageDataUrl, "data:image/png;base64,AA==");
  assert.equal(await runtime.desktop.regionScreenshot.consumePendingSelection(), null);
  assert.deepEqual(consumedSenderIds, [91, 91]);

  // Untrusted frame is rejected and channel is registered in IPC_CAPABILITIES
  assert.throws(
    () => handlers.get("minicode:regionScreenshot:consumePendingSelection")({ ...event, senderFrame: {} }),
    { code: "ERR_UNTRUSTED_IPC_SENDER" },
  );
  assert.equal(
    require("../../security").assertIpcCapability("minicode:regionScreenshot:consumePendingSelection"),
    "minicode:regionScreenshot:consumePendingSelection",
  );

  // W10DW5-02: Real createRegionScreenshotController emits identical non-empty id & positive capturedAt on live push and consumePendingSelection
  const { createRegionScreenshotController } = require("../../appshots");
  const pushed = [];
  const fakeWin = {
    isDestroyed: () => false,
    webContents: {
      id: 707,
      isDestroyed: () => false,
      isLoading: () => false,
      send: (ch, p) => pushed.push({ ch, payload: p }),
    },
  };
  const controller = createRegionScreenshotController({
    globalShortcut: { register: () => true, unregister() {} },
    getPreferences: () => ({}),
    setPreferences: () => ({}),
    getMainWindows: () => [fakeWin],
    getFocusedMainWindow: () => fakeWin,
    focusMainWindow: () => {},
    captureRegionImage: async () => ({
      cancelled: false,
      captureMode: "native",
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      mimeType: "image/png",
      width: 320,
      height: 180,
    }),
    logger: () => {},
    platform: "darwin",
  });
  const triggered = await controller.triggerSelection("current");
  assert.equal(triggered.ok, true);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].ch, "minicode:screenshot:selectionShortcut");
  const livePayload = pushed[0].payload;
  assert.equal(typeof livePayload.id, "string");
  assert.ok(livePayload.id.length >= 8);
  assert.ok(Number.isInteger(livePayload.capturedAt) && livePayload.capturedAt > 0);
  const consumedPayload = controller.consumePendingSelection(707);
  assert.equal(consumedPayload?.id, livePayload.id);
  assert.equal(consumedPayload?.capturedAt, livePayload.capturedAt);
  assert.equal(controller.consumePendingSelection(707), null);
  controller.dispose();
});
