"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");

function fixture(readGuidedDiagnosticsStatus) {
  const handlers = new Map(), listeners = new Set(), calls = [], deliveries = [];
  const makeWindow = id => {
    const sender = Object.assign(new EventEmitter(), { id, mainFrame: {}, isDestroyed: () => sender.destroyed === true, send: (channel, value) => deliveries.push({ id, channel, value }) });
    return { isDestroyed: () => false, webContents: sender };
  };
  const main = makeWindow(11), other = makeWindow(22);
  const event = window => ({ sender: window.webContents, senderFrame: window.webContents.mainFrame });
  const inputs = { subscribe(callback) { listeners.add(callback); return () => listeners.delete(callback); } };
  for (const method of ["readLocalChatGptAuth", "readAccountInfo", "readAccounts", "readWorkspaceSettings", "publishChatGptRequestProfile", "invalidate", "invalidateWorkspaceSettings", "invalidateQueryCache"]) inputs[method] = async (...args) => { calls.push({ method, args }); return method.startsWith("read") ? { status: "ready", data: null } : method === "publishChatGptRequestProfile" ? true : undefined; };
  const box = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), { module: box, process, console, require: name => name === "electron" ? { ipcMain: { on() {}, handle: (channel, handler) => handlers.set(channel, handler) } } : requireDesktop(name) });
  box.exports.init({ readGuidedDiagnosticsStatus, getWindowForSender: sender => [main, other].find(win => win.webContents === sender) ?? null,
    getRemoteDesktop: () => ({ invokes: () => false }),
    getWindowRecord: win => ({ windowInstanceId: "source-window", remoteHostId: win === other ? "remote" : "" }), getAccessInputs: () => inputs });
  box.exports.registerIpcHandlers();
  let runtime;
  const ipcRenderer = Object.assign(new EventEmitter(), { send() {}, sendSync: () => null, invoke: async (channel, ...args) => handlers.get(channel)(event(main), ...args) });
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), { process: { env: {}, argv: [], platform: process.platform, contextIsolated: true }, console, URL, window: { addEventListener() {}, dispatchEvent() {}, postMessage() {} }, require: name => { assert.equal(name, "electron"); return { contextBridge: { exposeInMainWorld: (_name, value) => { runtime = value; } }, ipcRenderer }; } });
  return { main, other, event, handlers, inputs, listeners, calls, deliveries, desktop: runtime.desktop, api: runtime.desktop.accessInputs, ipcRenderer, dispose: () => box.exports.disposeAccessInputsSubscriptions() };
}

test("actual preload and guarded main IPC carry only the source account-input projection and exact request arguments", async () => {
  const f = fixture();
  try {
    assert.deepEqual(Object.keys(f.api).sort(), ["readLocalChatGptAuth", "readAccountInfo", "readAccounts", "readWorkspaceSettings", "publishChatGptRequestProfile", "invalidate", "invalidateWorkspaceSettings", "invalidateQueryCache", "onEvent", "readBrowserExtensionSettings", "updateBrowserExtensionSettings"].sort());
    await f.api.readLocalChatGptAuth(); await f.api.readAccountInfo(true); await f.api.readAccounts("zh-CN", true);
    await f.api.readWorkspaceSettings({ accountId: "source-account", profile: { kind: "codex", language: "en" } }, true);
    await f.api.publishChatGptRequestProfile({ accountId: "source-account", userId: "source-user", profile: { kind: "chatgpt-browser", language: "en", deviceId: "source-device" } });
    await f.api.invalidate("accounts-check"); await f.api.invalidateWorkspaceSettings("source-account"); await f.api.invalidateQueryCache(["accounts", "settings", "source-account"]);
    assert.deepEqual(f.calls.map(call => call.method), ["readLocalChatGptAuth", "readAccountInfo", "readAccounts", "readWorkspaceSettings", "publishChatGptRequestProfile", "invalidate", "invalidateWorkspaceSettings", "invalidateQueryCache"]);
    assert.deepEqual(f.calls[2].args, ["zh-CN", true]);
    for (const [channel, handler] of f.handlers) if (channel.startsWith("minicode:accessInputs:")) {
      assert.throws(() => handler({ ...f.event(f.main), senderFrame: {} }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
      assert.throws(() => handler({ sender: Object.assign(new EventEmitter(), { mainFrame: {} }), senderFrame: {} }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
    }
  } finally { f.dispose(); }
});

test("browser settings channels reject remote windows and re-check the local renderer after a pending read", async () => {
  const f = fixture();
  try {
    let calls = 0;
    const principal = { accountId: "account", userId: "user" };
    f.inputs.localConnection = {
      getRequestAuthenticatedPrincipal: async () => { calls++; f.main.webContents.mainFrame = {}; return principal; },
    };
    f.inputs.registry = { getMaybeConnection: () => f.inputs.localConnection };
    for (const method of ["readBrowserExtensionSettings", "updateBrowserExtensionSettings"]) {
      const result = await f.handlers.get("minicode:accessInputs:" + method)(f.event(f.other), { language: "zh-CN" });
      assert.deepEqual(result, { status: "unavailable", reason: "connection" });
    }
    assert.equal(calls, 0);
    assert.deepEqual(await f.api.readBrowserExtensionSettings({ language: "zh-CN" }), { status: "unavailable", reason: "identity" });
    assert.equal(calls, 1);
  } finally { f.dispose(); }
});

test("multiple preload listeners share one native subscription and each webContents owns a separately retired listener", async () => {
  const f = fixture(), received = [];
  try {
    const first = f.api.onEvent(value => received.push(["first", value])), second = f.api.onEvent(value => received.push(["second", value]));
    await Promise.resolve(); assert.equal(f.listeners.size, 1);
    await f.handlers.get("minicode:accessInputs:subscribe")(f.event(f.other));
    assert.equal(f.listeners.size, 2);
    for (const listener of f.listeners) listener({ type: "identity" });
    assert.deepEqual(f.deliveries.map(entry => entry.id), [11, 22]);
    f.ipcRenderer.emit("minicode:accessInputs:event", {}, { type: "identity" });
    assert.equal(received.length, 2);
    first(); first(); await Promise.resolve(); assert.equal(f.listeners.size, 2);
    second(); await Promise.resolve(); assert.equal(f.listeners.size, 1);
    f.other.webContents.destroyed = true; f.other.webContents.emit("destroyed");
    assert.equal(f.listeners.size, 0);
    assert.equal(f.other.webContents.listenerCount("destroyed"), 0);
    const final = f.api.onEvent(() => {}); await Promise.resolve(); assert.equal(f.listeners.size, 1);
    f.dispose(); assert.equal(f.listeners.size, 0); final();
  } finally { f.dispose(); }
});

test("guided diagnostics uses only the managed public summary from a trusted main frame", async () => {
  const { createDesktopAccessInputs } = requireDesktop("./source-desktop-access-inputs");
  const url = "https://status.openai.com/api/v2/summary.json";
  const summary = { incidents: [] };
  let blocked = false, fail = false, checks = 0, requests = 0;
  const owner = createDesktopAccessInputs({
    executablePath: "unused", env: {}, spawnProcess() { throw new Error("must not sign in"); },
    applicationNetwork: {
      assertAllowed(target) {
        assert.equal(target, url);
        checks++;
        if (blocked) throw new Error("blocked");
      },
      async fetch(target, options) {
        assert.equal(target, url);
        assert.equal(checks, ++requests);
        assert.ok(options.signal instanceof AbortSignal);
        assert.deepEqual(options, {
          method: "GET", credentials: "omit", redirect: "error", cache: "no-store", signal: options.signal,
        });
        return Response.json(summary, { status: fail ? 503 : 200 });
      },
    },
  });
  const f = fixture(owner.readGuidedDiagnosticsStatus);
  try {
    const handler = f.handlers.get("minicode:diagnostics:status");
    assert.throws(() => handler({ ...f.event(f.main), senderFrame: {} }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
    assert.deepEqual(await f.desktop.readGuidedDiagnosticsStatus("https://example.invalid/"), summary);
    fail = true;
    await assert.rejects(f.desktop.readGuidedDiagnosticsStatus(), /unavailable/);
    blocked = true;
    await assert.rejects(f.desktop.readGuidedDiagnosticsStatus(), /blocked/);
    assert.equal(requests, 2);
  } finally {
    f.dispose();
    await owner.dispose();
  }
});
