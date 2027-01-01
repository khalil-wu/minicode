"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

test("Mini preload authenticates its exact auxiliary main frame and exposes only its composer capabilities", async () => {
  const handles = new Map(), sync = new Map(), subscriptions = new Map(), calls = [];
  const contents = { id: 100, mainFrame: {} }, window = { webContents: contents, isDestroyed: () => false };
  const mainContents = { id: 17, mainFrame: {} }, mainWindow = { webContents: mainContents, isDestroyed: () => false };
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const runtime = { windowOwnerId: "mini-quick-chat", windowInstanceId: "actual-mini-instance", windowBindingToken: "actual-binding", revision: 1 };
  const state = { quickChatEnabled: false, hasAcceptedIntro: true };
  const capture = { appName: "Browser", imageDataUrl: "data:image/png;base64,AA==", axTree: "Actual accessible content" };
  const preferences = { appshotDestination: "automatic", appshotAlwaysSendToMini: false };
  let failure;
  const api = {
    get: () => state, frontmostWindow: () => capture,
    capture: async (owner, request) => { calls.push(["capture", owner, request]); if (failure) throw failure; return capture; },
    cancelCapture: (senderId, id) => calls.push(["cancel", senderId, id]),
    releaseRoute: senderId => calls.push(["release", senderId]),
  };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console,
    require: name => name === "electron" ? { ipcMain: { on: (channel, handler) => sync.set(channel, handler),
      handle: (channel, handler) => handles.set(channel, handler) } } : requireDesktop(name),
  });
  moduleBox.exports.init({
    getThreadReadState: () => ({ set: (sender, id, unread) => {
      assert.equal(sender, contents); assert.equal(id, "selected"); assert.equal(unread, false);
      return { status: "ok" };
    } }),
    getMainWindows: () => [mainWindow],
    appshots: api, getWindowForSender: sender => sender === mainContents ? mainWindow : null,
    getAuxiliaryWindowForSender: (sender, kind) => sender === contents && kind === "mini-quick-chat" ? window : null,
    getWindowRecord: () => ({ windowInstanceId: "main-instance" }), getRuntimeConfig: owner => {
      assert.equal(owner, window); return runtime;
    },
    desktopPreferences: { getPreferences: () => preferences },
    captureUnloadIntent: owner => { assert.equal(owner, window); return { id: "mini-unload", action: "reload" }; },
    resumeUnload: (owner, id) => { assert.equal(owner, window); calls.push(["resume", id]); return id === "mini-unload"; },
    miniQuickChat: { hide: () => { calls.push(["hide"]); return true; },
      wake: () => { calls.push(["wake"]); return true; }, resize: bounds => calls.push(["resize", bounds]),
      publishRoute: route => calls.push(["route", route]), open: () => false },
  });
  moduleBox.exports.registerIpcHandlers();
  let exposed, reloads = 0;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "mini-quick-chat-preload.js"), "utf8"), {
    process: { platform: "darwin", arch: "arm64" }, window: { location: { reload: () => reloads++ } },
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { exposed = value; } },
      ipcRenderer: {
        sendSync: (channel, ...args) => { const e = { ...event }; sync.get(channel)(e, ...args); return e.returnValue; },
        invoke: async (channel, ...args) => handles.get(channel)(event, ...args),
        on: (channel, listener) => subscriptions.set(channel, listener),
        removeListener: channel => subscriptions.delete(channel),
      },
    }),
  });
  assert.equal(exposed.windowKind, "mini-quick-chat"); assert.equal(exposed.windowOwnerId, runtime.windowOwnerId);
  const native = exposed.desktop;
  assert.deepEqual(Object.keys(native).sort(), ["appshots", "miniQuickChat", "platformInfo", "preferences", "windowControls"]);
  assert.deepEqual(Object.keys(native.preferences).sort(), ["get", "onChanged"]);
  const mainIpc = new (require("node:events").EventEmitter)();
  mainIpc.sendSync = () => ({ apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000" });
  const mainEvent = { sender: mainContents, senderFrame: mainContents.mainFrame };
  mainIpc.invoke = async (channel, ...args) => handles.get(channel)(mainEvent, ...args);
  let mainQuickChat;
  const deliveredEvents = [];
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({ ipcRenderer: mainIpc, contextBridge: { exposeInMainWorld(name, value) {
      if (name === "__MINICODE_RUNTIME__") mainQuickChat = value.desktop.quickChat;
    } } }),
    process: { env: {}, argv: [], contextIsolated: true, platform: process.platform, arch: process.arch },
    window: { dispatchEvent: event => deliveredEvents.push(event) }, console, Event,
  });
  mainWindow.show = mainWindow.focus = () => {};
  mainContents.send = (channel, payload) => mainIpc.emit(channel, {}, payload);
  for (const target of ["right-panel", "tab"]) {
    assert.equal(await native.miniQuickChat.openInMain({ conversationId: "selected", target }), true);
    const delivered = deliveredEvents.shift();
    assert.equal(delivered.type, "open-thread-in-main");
    assert.equal(delivered.detail.conversationId, "selected");
    assert.equal(delivered.detail.target, target);
  }
  assert.equal(await native.miniQuickChat.openInMain({ conversationId: " " }), false);
  assert.equal(await native.miniQuickChat.markRead("selected"), true);
  assert.equal(await native.miniQuickChat.markRead("   "), false);
  assert.equal(native.appshots.setHotkey, undefined); assert.equal(native.appshots.acceptIntro, undefined);
  assert.equal(native.fs, undefined); assert.equal(native.settings, undefined); assert.equal(native.pets, undefined);
  assert.equal(await native.preferences.get(), preferences); assert.equal(await native.appshots.get(), state);
  assert.equal(await native.appshots.frontmostWindow(), capture);
  const request = { id: "capture-owned-mini", target: capture, workspaceRoot: "" };
  assert.equal(await native.appshots.capture(request), capture); await native.appshots.cancelCapture(request.id);
  assert.equal(calls[0][1], window); assert.deepEqual(calls[1], ["cancel", contents.id, request.id]);
  failure = Object.assign(new Error("The original capture was cancelled"), { name: "AbortError" });
  await assert.rejects(native.appshots.capture(request), { name: "AbortError", message: "The original capture was cancelled" });
  failure = new Error("Actual permission denial");
  await assert.rejects(native.appshots.capture(request), /Actual permission denial/);
  const intent = native.windowControls.captureUnloadIntent();
  assert.equal(await native.windowControls.resumeUnload(intent.id), true);
  await native.miniQuickChat.hide(); await native.miniQuickChat.resize({ width: 362.25, height: 148.5 });
  await native.appshots.publishRoute({ canAccept: false });
  assert.equal(calls.at(-1)[0], "release"); assert.equal(calls.at(-1)[1], contents.id);
  for (const action of ["hide", "wake"]) {
    const handler = handles.get("minicode:quickChat:" + action);
    assert.equal(await mainQuickChat[action](), true);
    assert.deepEqual(calls.at(-1), [action]);
    assert.throws(() => handler(event), { code: "ERR_UNTRUSTED_IPC_SENDER" });
    assert.throws(() => handler({ ...mainEvent, senderFrame: {} }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  }
  for (const [channel, handler] of [...handles].filter(([name]) => name.startsWith("minicode:miniQuickChat:"))) {
    assert.throws(() => handler({ ...event, senderFrame: {} }), { code: "ERR_UNTRUSTED_IPC_SENDER" }, channel);
    assert.throws(() => handler({ sender: mainContents, senderFrame: mainContents.mainFrame }), { code: "ERR_UNTRUSTED_IPC_SENDER" }, channel);
  }
  for (const [channel, handler] of [...sync].filter(([name]) => name.startsWith("minicode:miniQuickChat:"))) {
    const foreignFrame = { ...event, senderFrame: {} };
    assert.doesNotThrow(() => handler(foreignFrame), channel);
    assert.equal(foreignFrame.returnValue, null, channel);
    const foreignWindow = { sender: mainContents, senderFrame: mainContents.mainFrame };
    assert.doesNotThrow(() => handler(foreignWindow), channel);
    assert.equal(foreignWindow.returnValue, null, channel);
  }
  for (const channel of ["minicode:appshots:setHotkey", "minicode:preferences:set", "minicode:fs:readFile",
    "minicode:quickChat:open", "minicode:mcpApp:prepare"]) {
    assert.throws(() => handles.get(channel)(event), { code: "ERR_UNTRUSTED_IPC_SENDER" }, channel);
  }
  let received;
  const stop = native.appshots.onShortcut(value => { received = value; });
  const shortcut = { destination: "current", target: capture, threadTarget: { hostId: "local", conversationId: "actual-task" } };
  subscriptions.get("minicode:appshots:shortcut")({}, shortcut); assert.equal(received, shortcut);
  stop(); assert.equal(subscriptions.has("minicode:appshots:shortcut"), false);
  subscriptions.get("minicode:runtime:changed")({}, { revision: 1 }); assert.equal(reloads, 0);
  subscriptions.get("minicode:runtime:changed")({}, { revision: 2 }); assert.equal(reloads, 1);
});

test("the real HTTP binding contract admits the Mini session identity without granting browser or voice operations", async () => {
  const bridge = require("../../embedded-browser-bridge");
  let alive = true;
  const record = { kind: "mini-quick-chat", windowOwnerId: "mini-quick-chat", windowInstanceId: crypto.randomUUID(),
    windowBindingToken: crypto.randomBytes(32).toString("hex"), remoteHostId: null,
    window: { isDestroyed: () => !alive } };
  bridge.init({ token: "mini-native-authority", getWindowRecordByInstanceId: () => null,
    getMiniQuickChatWindowRecordByInstanceId: id => alive && id === record.windowInstanceId ? record : null,
    manager: { executeControlCommand() { assert.fail("Mini identity cannot execute a browser action"); } },
    voiceManager: { executeControl() { assert.fail("Mini identity cannot execute a voice action"); } },
  });
  const endpoint = await bridge.start();
  const owner = { window_instance_id: record.windowInstanceId, window_owner_id: record.windowOwnerId,
    window_binding_token: record.windowBindingToken };
  const post = (route, payload) => fetch(`${endpoint}/v1/${route}`, { method: "POST",
    headers: { authorization: "Bearer mini-native-authority", "content-type": "application/json" }, body: JSON.stringify(payload) });
  try {
    const verified = await post("window-binding", owner);
    assert.equal(verified.status, 200);
    assert.deepEqual(await verified.json(), { ok: true, window_instance_id: record.windowInstanceId, window_owner_id: record.windowOwnerId });
    for (const patch of [{ window_owner_id: "primary" }, { window_binding_token: "another-window" }, { window_instance_id: "unregistered-mini" }]) {
      assert.equal((await post("window-binding", { ...owner, ...patch })).status, 403);
    }
    for (const route of ["capture", "command", "operation", "session-control", "voice-control"]) {
      const rejected = await post(route, { ...owner, conversation_id: "actual-task", action: "release", operation_id: "uncreated-operation" });
      assert.equal(rejected.status, 403, route);
      assert.match((await rejected.json()).error, /window binding is invalid/);
    }
    alive = false;
    assert.equal((await post("window-binding", owner)).status, 403);
  } finally {
    await bridge.stop();
    bridge.init({ getMiniQuickChatWindowRecordByInstanceId: () => null });
  }
});
