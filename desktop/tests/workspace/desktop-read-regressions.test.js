"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const http = require("node:http");
const { EventEmitter } = require("node:events");

function loadProduction(file, electron) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, file), "utf8"), {
    module, exports: module.exports, __dirname: desktopRoot, Buffer, URL, console, process,
    setTimeout, clearTimeout,
    require(name) { return name === "electron" ? electron : requireDesktop(name); },
  }, { filename: file });
  return module.exports;
}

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

test("native window state preload reads the current snapshot and unsubscribes only its own event listener", async () => {
  const ipc = new EventEmitter();
  let state = { isMaximized: false };
  const invokes = [];
  ipc.sendSync = () => ({ apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000" });
  ipc.invoke = (channel) => { invokes.push(channel); return Promise.resolve(state); };
  let runtime;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({ ipcRenderer: ipc, contextBridge: { exposeInMainWorld(_key, value) { runtime = value; } } }),
    process: { env: {}, argv: [], contextIsolated: true, platform: process.platform, arch: process.arch },
    window: {}, console,
  });
  const controls = runtime.desktop.windowControls;
  assert.equal((await controls.getState()).isMaximized, false);
  const first = [], second = [];
  const unsubscribeFirst = controls.onStateChanged(value => first.push(value));
  const unsubscribeSecond = controls.onStateChanged(value => second.push(value));
  assert.equal(ipc.listenerCount("minicode:window:state"), 2);
  state = { isMaximized: true };
  ipc.emit("minicode:window:state", { sender: "native-ipc-event" }, state);
  assert.equal(first[0], state);
  assert.equal(second[0], state);
  assert.equal((await controls.getState()).isMaximized, true);
  assert.deepEqual(invokes, ["minicode:window:state", "minicode:window:state"]);
  unsubscribeFirst();
  assert.equal(ipc.listenerCount("minicode:window:state"), 1);
  state = { isMaximized: false };
  ipc.emit("minicode:window:state", {}, state);
  assert.deepEqual(first.map(value => value.isMaximized), [true]);
  assert.deepEqual(second.map(value => value.isMaximized), [true, false]);
  unsubscribeSecond();
  assert.equal(ipc.listenerCount("minicode:window:state"), 0);
});

function browserFixture() {
  const children = [];
  let id = 1;
  class Contents extends EventEmitter {
    constructor() {
      super(); this.id = id++; this.url = ""; this.dead = false;
      this.session = { on() {}, setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, setDevicePermissionHandler() {}, webRequest: { onHeadersReceived() {} } };
    }
    setWindowOpenHandler() {}
    getURL() { return this.url; }
    getTitle() { return "fixture"; }
    isLoading() { return false; }
    isDestroyed() { return this.dead; }
    async loadURL(url) { this.url = url; }
    close() { this.dead = true; }
  }
  class View {
    constructor() { this.webContents = new Contents(); }
    getBounds() { return { width: 10, height: 10 }; }
    setBounds() {}
    setVisible() {}
  }
  const browser = loadProduction("embedded-browser-manager.js", {
    WebContentsView: View,
    app: { getPath() { throw new Error("No fixture settings path"); } },
    dialog: {},
  });
  browser.init({
    getBrowserUseRequirements: () => ({}),
    getManagedBlockedHosts: () => ["restricted.example"],
    getWindowByInstanceId: () => ({
      isDestroyed: () => false, webContents: { send() {} },
      getContentBounds: () => ({ width: 800, height: 600 }),
      contentView: {
        addChildView(view) { children.push(view); },
        removeChildView(view) { children.splice(children.indexOf(view), 1); },
      },
    }),
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  return { browser, children };
}

test("rejected browser settings leave download save preference and authorization unchanged", () => {
  const { browser } = browserFixture();
  const before = browser.getBrowserSettings();
  assert.equal(before.browserUse.networkBlocked, true);
  assert.ok(before.browserUse.blockingRules.some(rule => rule.origin === "restricted.example"));
  for (const [invalid, reason] of [
    [{ origin: "invalid" }, /valid HTTP or HTTPS origin/],
    [{ origin: "https://example.com", permission: "unknown" }, /Unsupported browser site permission/],
    [{ permission: "notifications" }, /require a valid origin/],
  ]) {
    assert.throws(() => browser.setBrowserSettings({ promptForDownloadLocation: true, ...invalid }), reason);
    assert.deepEqual(browser.getBrowserSettings(), before);
  }
});

test("concurrent tab creation cannot overwrite another owner's live view", async () => {
  const { browser, children } = browserFixture();
  const outcomes = await Promise.allSettled(["A", "B"].map((owner) => browser.create({
    id: "same", url: "https://example.com", conversation_id: owner, window_instance_id: "fixture-window" })));
  assert.equal(outcomes[0].status, "fulfilled");
  assert.equal(outcomes[1].status, "rejected");
  assert.match(outcomes[1].reason.message, /another conversation/);
  assert.equal(children.length, 1);
  assert.equal(browser.closeConversation("A", "fixture-window"), 1);
  assert.equal(children.length, 0);
  browser.disposeAll();
});

test("latest same-owner creation supersedes the old request and keeps one registered view", async () => {
  const { browser, children } = browserFixture();
  const outcomes = await Promise.allSettled([1, 2].map(() => browser.create({ id: "same", url: "https://example.com", conversation_id: "A", window_instance_id: "fixture-window" })));
  assert.equal(outcomes[0].status, "rejected");
  assert.match(outcomes[0].reason.message, /navigation was cancelled/);
  assert.equal(outcomes[1].status, "fulfilled");
  assert.equal(children.length, 1);
  assert.equal(browser.listTargets("A", "fixture-window").length, 1);
  const contents = children[0].webContents;
  browser.disposeAll();
  assert.equal(children.length, 0);
  assert.equal(contents.isDestroyed(), true);
});

test("IPv6 discovery retains valid URL brackets", async () => {
  const cdp = require("../../cdp-bridge");
  const original = global.fetch;
  const urls = [];
  global.fetch = async (url) => {
    urls.push(new URL(url).hostname);
    return { ok: true, json: async () => url.endsWith("version") ? { Browser: "fixture" } : [] };
  };
  try {
    const result = await cdp.discoverChromeCdp("http://[::1]:9222");
    assert.equal(result.status, "connected");
    assert.equal(result.endpoint, "http://[::1]:9222");
    assert.deepEqual(urls, ["[::1]", "[::1]"]);
  } finally { global.fetch = original; }
});

test("discovery does not send redirected requests outside its endpoint", async () => {
  const cdp = require("../../cdp-bridge");
  let hits = 0;
  const sink = http.createServer((_request, response) => { hits++; response.end("{}"); });
  await new Promise((resolve) => sink.listen(0, "127.0.0.1", resolve));
  const sinkEndpoint = `http://127.0.0.1:${sink.address().port}`;
  const source = http.createServer((request, response) => {
    response.writeHead(302, { Location: `${sinkEndpoint}${request.url}` });
    response.end();
  });
  await new Promise((resolve) => source.listen(0, "127.0.0.1", resolve));
  try {
    const result = await cdp.discoverChromeCdp(`http://127.0.0.1:${source.address().port}`);
    assert.equal(result.status, "error");
    assert.equal(hits, 0);
  } finally {
    await Promise.all([new Promise((resolve) => source.close(resolve)), new Promise((resolve) => sink.close(resolve))]);
  }
});

test("Page.navigate errorText rejects before metadata or screenshot", async () => {
  const cdp = require("../../cdp-bridge");
  const originalFetch = global.fetch;
  const originalSocket = global.WebSocket;
  const calls = [];
  class Socket extends EventTarget {
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event("open"))); }
    send(data) {
      const message = JSON.parse(data); calls.push(message.method);
      queueMicrotask(() => {
        const event = new Event("message");
        event.data = JSON.stringify({ id: message.id, result: message.method === "Page.navigate" ? { errorText: "net::ERR_NAME_NOT_RESOLVED" } : {} });
        this.dispatchEvent(event);
      });
    }
    close() { this.dispatchEvent(new Event("close")); }
  }
  global.WebSocket = Socket;
  global.fetch = async (url) => ({ ok: true, json: async () => url.endsWith("version") ? {} : [{ id: "target", type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9222/page" }] });
  try {
    await assert.rejects(cdp.navigateChromeTarget("http://127.0.0.1:9222", "target", "https://missing.invalid"), /ERR_NAME_NOT_RESOLVED/);
    assert.equal(calls.includes("Page.captureScreenshot"), false);
    assert.equal(calls.includes("Runtime.evaluate"), false);
  } finally { global.fetch = originalFetch; global.WebSocket = originalSocket; }
});

test("minicode:window:close forwards validated keyboard close source instead of forcing button", async () => {
  const vm = require("node:vm");
  const handlers = new Map();
  const requests = [];
  const mainFrame = { url: "file:///minicode/index.html" };
  const webContents = { mainFrame, getURL: () => mainFrame.url };
  const win = { isDestroyed: () => false, webContents };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox,
    __dirname: desktopRoot,
    process,
    console,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          ipcMain: { on() {}, handle(channel, handler) { handlers.set(channel, handler); } },
          dialog: {},
          shell: {},
          app: { getPath: () => "/tmp", isPackaged: false, getVersion: () => "0.0.0" },
        };
      }
      return requireDesktop(name);
    },
  });
  moduleBox.exports.init({
    getWindowForSender: (sender) => (sender === webContents ? win : null),
    getWindowRecord: () => ({ windowInstanceId: "fixture-window" }),
    requestCloseWindow: (target, source) => { requests.push([target, source]); return true; },
  });
  moduleBox.exports.registerIpcHandlers();
  const closeHandler = handlers.get("minicode:window:close");
  assert.equal(typeof closeHandler, "function");
  const event = { sender: webContents, senderFrame: mainFrame };
  assert.equal(await closeHandler(event, "keyboard"), true);
  assert.equal(await closeHandler(event), true);
  assert.equal(await closeHandler(event, "unexpected"), true);
  assert.deepEqual(requests, [
    [win, "keyboard"],
    [win, "button"],
    [win, "button"],
  ]);
});

test("minicode:fs:searchFiles resolves trusted in-workspace absolute paths while blocking outside and symlink escapes", async () => {
  const vm = require("node:vm");
  const os = require("node:os");
  const handlers = new Map();
  const mainFrame = { url: "file:///minicode/index.html" };
  const webContents = { mainFrame, getURL: () => mainFrame.url };
  const win = { isDestroyed: () => false, webContents };
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-search-abs-"));
  const workspace = path.join(tempRoot, "workspace");
  const outside = path.join(tempRoot, "outside");
  const deepDir = path.join(workspace, "src", "中文 目录");
  fs.mkdirSync(deepDir, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const targetFile = path.join(deepDir, "exact file.ts");
  const outsideFile = path.join(outside, "secret.ts");
  fs.writeFileSync(targetFile, "export const x = 1;\n", "utf8");
  fs.writeFileSync(outsideFile, "secret\n", "utf8");
  const escapeLink = path.join(workspace, "escape.ts");
  try {
    fs.symlinkSync(outsideFile, escapeLink);
  } catch {
    // Ignore on platforms where symlinks are unavailable.
  }

  const security = require("../../security");
  security.init({
    initialRoots: [workspace],
    readOnlyRoots: [],
    userOutputRoots: [],
    trustedRootsFile: path.join(tempRoot, "trusted-roots.json"),
  });

  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox,
    __dirname: desktopRoot,
    process,
    console,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          ipcMain: { on() {}, handle(channel, handler) { handlers.set(channel, handler); } },
          dialog: {},
          shell: {},
          app: { getPath: () => tempRoot, isPackaged: false, getVersion: () => "0.0.0" },
        };
      }
      if (name === "./security") return security;
      return requireDesktop(name);
    },
  });
  moduleBox.exports.init({
    getWindowForSender: (sender) => (sender === webContents ? win : null),
    getWindowRecord: () => ({ windowInstanceId: "fixture-window" }),
  });
  moduleBox.exports.registerIpcHandlers();
  const searchHandler = handlers.get("minicode:fs:searchFiles");
  assert.equal(typeof searchHandler, "function");
  const event = { sender: webContents, senderFrame: mainFrame };

  try {
    const exact = await searchHandler(event, workspace, `  ${targetFile}  `, 20, "file");
    assert.equal(exact.results.length, 1);
    assert.equal(exact.results[0].path, "src/中文 目录/exact file.ts");
    assert.equal(exact.results[0].name, "exact file.ts");

    const dir = await searchHandler(event, workspace, deepDir, 20, "file");
    assert.equal(dir.results.length, 0);
    assert.equal(dir.empty_reason, "directory");

    const missing = await searchHandler(event, workspace, path.join(deepDir, "missing.ts"), 20, "file");
    assert.equal(missing.results.length, 0);
    assert.equal(missing.empty_reason, undefined);

    const out = await searchHandler(event, workspace, outsideFile, 20, "file");
    assert.equal(out.results.length, 0);
    assert.equal(out.empty_reason, "outside_workspace");

    if (fs.existsSync(escapeLink)) {
      const escaped = await searchHandler(event, workspace, escapeLink, 20, "file");
      assert.equal(escaped.results.length, 0);
      assert.equal(escaped.empty_reason, "outside_workspace");
    }

    const fuzzy = await searchHandler(event, workspace, "exact file", 20, "file");
    assert.equal(fuzzy.results[0].path, "src/中文 目录/exact file.ts");
  } finally {
    moduleBox.exports.disposeSearchWorkers?.();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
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
