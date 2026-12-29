"use strict";
const { desktopRoot } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");

test("deep link subscription precedes pending pull, deduplicates and respects cleanup", async () => {
  const ipc = new EventEmitter();
  const pulls = [];
  const record = { id: "cold", target: { kind: "conversation", conversationId: "A" } };
  let pending = record;
  ipc.sendSync = () => ({ apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000" });
  ipc.invoke = (channel, id) => {
    if (channel === "minicode:deepLink:pending") {
      assert.equal(ipc.listenerCount("minicode:deep-link"), 1);
      return new Promise((resolve) => pulls.push(resolve));
    }
    assert.equal(channel, "minicode:deepLink:ack");
    const accepted = pending?.id === id;
    if (accepted) pending = null;
    return Promise.resolve(accepted);
  };
  let runtime;
  const code = fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8");
  vm.runInNewContext(code, {
    require: () => ({ ipcRenderer: ipc, contextBridge: { exposeInMainWorld(_key, value) { runtime = value; } } }),
    process: { env: {}, argv: [], contextIsolated: true, platform: process.platform, arch: process.arch },
    window: {}, console,
  });
  const deliveries = [];
  const cancelEarly = runtime.desktop.onDeepLink((value) => deliveries.push(value.id));
  cancelEarly();
  pulls[0](record);
  await Promise.resolve();
  assert.deepEqual(deliveries, []);
  const cancel = runtime.desktop.onDeepLink((value) => deliveries.push(value.id));
  ipc.emit("minicode:deep-link", {}, record);
  pulls[1](record);
  await Promise.resolve();
  assert.deepEqual(deliveries, ["cold"]);
  assert.equal(await runtime.desktop.ackDeepLink("wrong"), false);
  assert.equal(await runtime.desktop.ackDeepLink("cold"), true);
  assert.equal(await runtime.desktop.ackDeepLink("cold"), false);
  cancel();
  assert.equal(ipc.listenerCount("minicode:deep-link"), 0);
});

test("only a native handoff adds the owner and transfer token to its destination browser route", () => {
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const code = source.slice(source.indexOf("function normalizeDeepLinkTarget(target)"), source.indexOf("function sendWorkbenchMenuEvent("));
  const { normalizeDeepLinkTarget: parseDeepLinkTarget } = require("../../deep-link");
  const pendingDeepLinksByWindow = new Map();
  const sandbox = {
    crypto: require("node:crypto"), parseDeepLinkTarget, pendingDeepLinksByWindow,
    windowManager: { getWindowRecord: win => win, focusMainWindow() {} },
  };
  const dispatch = vm.runInNewContext(code + "\ndispatchDeepLink", sandbox);
  const win = { windowInstanceId: "receiver", isDestroyed: () => false };
  const target = { kind: "browser", url: "https://example.com/", viewId: "page" };
  const handoff = { ...target, conversationId: "owner", transferToken: "single-use", windowInstanceId: win.windowInstanceId };
  const route = options => {
    assert.equal(dispatch({ ...target, conversationId: "input", transferToken: "input" }, win, options), true);
    return { ...pendingDeepLinksByWindow.get(win.windowInstanceId).at(-1).target };
  };
  assert.deepEqual(route(), target);
  assert.deepEqual(route({ handoff: { ...handoff, windowInstanceId: "other" } }), target);
  assert.deepEqual(route({ handoff: { ...handoff, viewId: "other" } }), target);
  assert.deepEqual(route({ handoff: { ...handoff, url: target.url + "other" } }), target);
  assert.deepEqual(route({ handoff }), { ...target, conversationId: "owner", transferToken: "single-use" });
});

test("cold-start multiple queued deep links pump sequentially on ack with zero stranding", async () => {
  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const startIdx = mainSource.indexOf("function normalizeDeepLinkTarget(target)");
  const endIdx = mainSource.indexOf("function sendWorkbenchMenuEvent(");
  const deepLinkCode = mainSource.slice(startIdx, endIdx);
  const { normalizeDeepLinkTarget: parseDeepLinkTarget } = require("../../deep-link");
  const ipc = new EventEmitter();
  const sent = [];
  const winRecord = { windowInstanceId: "cold-pump-win" };
  const win = {
    isDestroyed: () => false,
    webContents: {
      send: (ch, payload) => {
        sent.push({ ch, payload });
        ipc.emit(ch, {}, payload);
      },
    },
  };
  const pendingDeepLinksByWindow = new Map();
  const unassignedPendingDeepLinks = [];
  const sandbox = {
    module: { exports: {} },
    crypto: require("node:crypto"),
    fs,
    path,
    process,
    parseDeepLinkTarget,
    pendingDeepLinksByWindow,
    unassignedPendingDeepLinks,
    windowManager: {
      getFocusedMainWindow: () => null,
      getWindowRecord: (w) => (w === win ? winRecord : null),
      focusMainWindow() {},
    },
  };
  vm.runInNewContext(`${deepLinkCode}\nmodule.exports = { dispatchDeepLink, getPendingDeepLink, acknowledgeDeepLink };`, sandbox);
  const { dispatchDeepLink, getPendingDeepLink, acknowledgeDeepLink } = sandbox.module.exports;

  // Enqueue 3 cold-start deep links before any window exists
  assert.equal(dispatchDeepLink("minicode://conversation/first", null), true);
  assert.equal(dispatchDeepLink("minicode://conversation/second", null), true);
  assert.equal(dispatchDeepLink("minicode://conversation/third", null), true);
  assert.equal(unassignedPendingDeepLinks.length, 3);

  ipc.sendSync = () => ({ apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000" });
  ipc.invoke = async (channel, id) => {
    if (channel === "minicode:deepLink:pending") return getPendingDeepLink(win);
    if (channel === "minicode:deepLink:ack") return acknowledgeDeepLink(id, win);
    return null;
  };
  let runtime;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({ ipcRenderer: ipc, contextBridge: { exposeInMainWorld(_k, v) { runtime = v; } } }),
    process: { env: {}, argv: [], contextIsolated: true, platform: process.platform, arch: process.arch },
    window: {}, console,
  });

  const received = [];
  let done;
  const allConsumed = new Promise(resolve => { done = resolve; });
  const off = runtime.desktop.onDeepLink(async (payload) => {
    received.push(payload.target.conversationId);
    const acked = await runtime.desktop.ackDeepLink(payload.id);
    assert.equal(acked, true);
    if (received.length === 3) done();
  });
  await allConsumed;
  assert.deepEqual(received, ["first", "second", "third"]);
  assert.equal(unassignedPendingDeepLinks.length, 0);
  assert.equal(pendingDeepLinksByWindow.size, 0);
  assert.equal(getPendingDeepLink(win), null);
  off();
});

test("W9FDR-06: cold-start pending pull drains all concurrently queued deep links in a single pull without stranding subsequent entries", async () => {
  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const startIdx = mainSource.indexOf("function normalizeDeepLinkTarget(target)");
  const endIdx = mainSource.indexOf("function sendWorkbenchMenuEvent(");
  const deepLinkCode = mainSource.slice(startIdx, endIdx);
  const { normalizeDeepLinkTarget: parseDeepLinkTarget } = require("../../deep-link");
  const ipc = new EventEmitter();
  const winRecord = { windowInstanceId: "cold-drain-all-win" };
  const win = {
    isDestroyed: () => false,
    webContents: { send: () => {} },
  };
  const pendingDeepLinksByWindow = new Map();
  const unassignedPendingDeepLinks = [];
  const sandbox = {
    module: { exports: {} },
    crypto: require("node:crypto"),
    fs,
    path,
    process,
    parseDeepLinkTarget,
    pendingDeepLinksByWindow,
    unassignedPendingDeepLinks,
    windowManager: {
      getFocusedMainWindow: () => null,
      getWindowRecord: (w) => (w === win ? winRecord : null),
      focusMainWindow() {},
    },
  };
  vm.runInNewContext(`${deepLinkCode}\nmodule.exports = { dispatchDeepLink, getPendingDeepLinks, acknowledgeDeepLink };`, sandbox);
  const { dispatchDeepLink, getPendingDeepLinks, acknowledgeDeepLink } = sandbox.module.exports;

  assert.equal(dispatchDeepLink("minicode://conversation/batch-1", null), true);
  assert.equal(dispatchDeepLink("minicode://conversation/batch-2", null), true);
  assert.equal(dispatchDeepLink("minicode://conversation/batch-3", null), true);

  ipc.sendSync = () => ({ apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000" });
  ipc.invoke = async (channel, id) => {
    if (channel === "minicode:deepLink:pending") return getPendingDeepLinks(win);
    if (channel === "minicode:deepLink:ack") return acknowledgeDeepLink(id, win);
    return null;
  };
  let runtime;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({ ipcRenderer: ipc, contextBridge: { exposeInMainWorld(_k, v) { runtime = v; } } }),
    process: { env: {}, argv: [], contextIsolated: true, platform: process.platform, arch: process.arch },
    window: {}, console,
  });

  // Deliberately do NOT ack inside callback: all 3 queued cold-start links must still be delivered in one pull
  const received = [];
  const off = runtime.desktop.onDeepLink((payload) => {
    received.push({ id: payload.id, conv: payload.target.conversationId });
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(received.map((r) => r.conv), ["batch-1", "batch-2", "batch-3"]);
  assert.equal(unassignedPendingDeepLinks.length, 0);
  for (const item of received) {
    assert.equal(await runtime.desktop.ackDeepLink(item.id), true);
  }
  assert.equal(getPendingDeepLinks(win).length, 0);
  off();
});
