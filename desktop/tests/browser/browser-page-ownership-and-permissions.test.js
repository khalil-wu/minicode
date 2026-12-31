const { desktopRoot, requireDesktop } = require("../support/desktop");
const { personalDataFixture } = require("../support/browser-personal-data");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const bridge = require("../../embedded-browser-bridge");
const { browserUseSettings, captureBridgeCommand } = require("../support/browser-use-fixtures");
const testDirectories = [];
function makeTestDirectory(prefix) {
  const directory = fs.mkdtempSync(prefix);
  testDirectories.push(directory);
  return directory;
}
test.after(() => { for (const directory of testDirectories) fs.rmSync(directory, { recursive: true, force: true }); });
bridge.init({ getWindowRecordByInstanceId: (instance) => instance === "fixture-window" ? {
  windowInstanceId: instance, windowOwnerId: "primary", windowBindingToken: "fixture-binding", window: { isDestroyed: () => false },
} : null });

function browserHarness(dialog = {}, options = {}) {
  let id = 0;
  let finishDns;
  let startDns;
  const dnsStarted = new Promise((resolve) => { startDns = resolve; });
  const views = [];
  const events = [];
  const logs = [];
  let responseStarted;
  let beforeRequest;
  let headersReceived;
  const session = {
    setPermissionCheckHandler(handler) { this.permissionCheck = handler; }, setPermissionRequestHandler(handler) { this.permissionRequest = handler; },
    setDevicePermissionHandler(handler) { this.devicePermission = handler; },
    listeners: new Map(), on(name, listener) { this.listeners.set(name, listener); },
    cookies: { async get() { return [{ name: "session" }, { name: "theme" }]; } },
    clearedOrigins: [], clearedStorage: [], clearCacheCalls: 0,
    async clearStorageData(options) { this.clearedOrigins.push(options?.origin ?? "all"); this.clearedStorage.push(options); },
    async clearCache() { this.clearCacheCalls++; },
    async resolveProxy() { return "DIRECT"; },
    webRequest: { onErrorOccurred(_filter, callback) { this.errorOccurred = callback; }, onResponseStarted(_filter, callback) { responseStarted = callback; }, onBeforeRequest(_filter, callback) { beforeRequest = callback; }, onHeadersReceived(_filter, callback) { headersReceived = callback; } },
  };
  function createNativeContents() {
    const contents = Object.assign(new EventEmitter(), {
      id: ++id, session, url: "", dead: false, navigationHistory: options.navigationHistory?.() ?? {},
      pickerCalls: [], stopCalls: 0,
      captureCalls: 0, zoomFactor: 1, findRequests: [], findStopped: false, loadCalls: [], loadOptions: [],
      findInPage(text, options) { this.findRequests.push({ text, options }); return this.findRequests.length; },
      stopFindInPage(action) { this.findStopped = action; },
      getZoomFactor() { return this.zoomFactor; }, setZoomFactor(value) { this.zoomFactor = value; },
      setAudioMuted(value) { this.audioMuted = value; },
      print(_options, callback) { callback(true); },
      enableDeviceEmulation(value) { this.emulation = value; }, disableDeviceEmulation() { this.emulation = null; },
      backgroundThrottling: true,
      getBackgroundThrottling() { return this.backgroundThrottling; },
      setBackgroundThrottling(value) { this.backgroundThrottling = value; },
      async capturePage() {
        this.captureCalls++;
        return { isEmpty: () => false, getSize: () => ({ width: 500, height: 600 }), toPNG: () => Buffer.from("actual-frame") };
      },
      stop() { this.stopCalls++; },
      focus() { this.pickerCalls.push("focus"); },
      async executeJavaScript(expression) { this.pickerCalls.push(expression); return null; },
      setWindowOpenHandler(handler) { this.windowOpenHandler = handler; }, getURL() { return this.url; }, getTitle: () => "", isLoading: () => false,
      isDestroyed() { return this.dead; }, close() { this.dead = true; },
      async loadURL(url, loadOptions) {
        this.loadCalls.push(url); this.loadOptions.push(loadOptions);
        if (options.loadURL) await options.loadURL(this, url, loadOptions);
        this.url = url; this.mainFrame.url = url;
      },
    });
    contents.mainFrame = { url: "", frameToken: `fixture-frame-${contents.id}`, detached: false, isDestroyed: () => false }; contents.mainFrame.top = contents.mainFrame;
    return contents;
  }
  class View {
    constructor(options) {
      assert.ok(!("webContents" in options) || options.webContents, "Electron's optional webContents must be omitted when no guest exists");
      const { webContents, webPreferences } = options;
      this.webPreferences = webPreferences;
      this.bounds = { x: 0, y: 0, width: 0, height: 0 };
      this.visible = false;
      this.webContents = webContents ?? createNativeContents();
      views.push(this);
    }
    getBounds() { return this.bounds; }
    setBounds(value) { this.bounds = value; }
    setVisible(value) { this.visible = value; }
  }
  const ownerWindow = {
    isDestroyed: () => false, webContents: { send(_channel, event) { events.push(event); }, getZoomFactor: () => 1 },
    getContentBounds: () => ({ width: 1000, height: 800 }),
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const moduleValue = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "embedded-browser-manager.js"), "utf8"), {
    module: moduleValue, exports: moduleValue.exports, __dirname: desktopRoot, URL, Buffer, AbortController, Date: options.Date ?? Date, setTimeout, clearTimeout,
    require(name) {
      if (name === "node:process") return { platform: options.platform ?? process.platform };
      return name === "electron" ? { WebContentsView: View, app: { getPath: () => require("node:os").tmpdir(), getLocale: () => "en-US" }, dialog,
        Menu: { getApplicationMenu: () => options.menu ?? null }, shell: { openPath: async value => value, showItemInFolder() {}, openExternal: options.openExternal }, session: { fromPartition: () => session } } : requireDesktop(name);
    },
  });
  const manager = moduleValue.exports;
  manager.init({
    getWindowByInstanceId: () => ownerWindow,
    getMainWindows: () => [ownerWindow],
    appendDesktopLog: message => logs.push(message),
    browserSettingsPath: path.join(makeTestDirectory(path.join(require("node:os").tmpdir(), "minicode-browser-audit-")), "settings.json"),
    lookupHostAddresses: () => new Promise((resolve) => { finishDns = resolve; startDns(); }),
  });
  const executeCaptured = async (payload, control) => manager.executeControlCommand(payload, { ...control,
    browserCapture: manager.captureControlRequest(payload, control) });
  return { manager, views, events, logs, session, ownerWindow, createNativeContents, executeCaptured, dnsStarted,
    beforeRequest: (details, callback) => beforeRequest(details, callback),
    headersReceived: (details, callback) => headersReceived(details, callback),
    responseStarted: (details) => responseStarted(details),
    resolveDns: () => finishDns([{ address: "93.184.216.34", family: 4 }]),
  };
}

function browserSettingsRenderer() {
  const ipcRenderer = new EventEmitter();
  ipcRenderer.sendSync = () => ({ apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000" });
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    process: { env: {}, argv: [], contextIsolated: false }, window,
    require: () => ({ ipcRenderer, contextBridge: {} }),
  });
  return { browser: window.__MINICODE_RUNTIME__.desktop.embeddedBrowser,
    hostWindow: { webContents: { send: (channel, payload) => ipcRenderer.emit(channel, {}, structuredClone(payload)) } } };
}

test("materializing a draft transfers its real native pages only within their owning window", async () => {
  const h = browserHarness();
  const source = "client-draft:primary:local";
  await h.manager.create({ id: "local-page", conversation_id: source, window_instance_id: "fixture-window", url: "about:blank" });
  await h.manager.create({ id: "other-page", conversation_id: source, window_instance_id: "other-window", url: "about:blank" });
  const original = h.views[0].webContents;
  h.manager.activate("local-page", source, "fixture-window");
  assert.equal(h.manager.transferOwner(source, "real-owner", "fixture-window"), 1);
  assert.equal(h.manager.listTargets(source, "fixture-window").length, 0);
  assert.equal(h.manager.listTargets(source, "other-window").length, 1);
  const target = h.manager.listTargets("real-owner", "fixture-window")[0];
  assert.equal(target.id, "local-page"); assert.equal(target.active, true);
  assert.equal(h.views[0].webContents, original); assert.equal(h.views.length, 2);
  assert.throws(() => h.manager.activate("local-page", source, "fixture-window"), /another conversation/);
  assert.equal(h.manager.activate("local-page", "real-owner", "fixture-window"), true);
  assert.throws(() => h.manager.transferOwner("real-owner", "another", "fixture-window"), /client draft/);
  h.manager.disposeAll();
});

test("a navigation waiting for DNS publishes under the draft's materialized native owner", async () => {
  const h = browserHarness();
  const source = "client-draft:primary:pending";
  const pending = h.manager.create({ id: "pending-page", conversation_id: source, window_instance_id: "fixture-window", url: "https://example.com/" });
  await h.dnsStarted;
  h.manager.transferOwner(source, "real-owner", "fixture-window");
  h.resolveDns();
  const target = await pending;
  assert.equal(target.conversationId, "real-owner");
  assert.equal(h.manager.listTargets(source, "fixture-window").length, 0);
  assert.equal(h.manager.listTargets("real-owner", "fixture-window")[0].id, "pending-page");
  assert.equal(h.views.length, 1);
  h.manager.disposeAll();
});

test("authenticated manual navigation and its native redirects, children and history do not add DNS approval", async () => {
  let prompts = 0, lookups = 0;
  const h = browserHarness({ async showMessageBox() { prompts++; return { response: 0 }; } });
  h.manager.init({ lookupHostAddresses: async () => { lookups++; throw new Error("Node DNS unavailable"); } });
  const owner = { id: "manual-page", conversation_id: "client-draft:primary:manual", window_instance_id: "fixture-window" };
  await h.manager.create({ ...owner, url: "https://example.com/" }, { manualNavigation: true });
  const contents = h.views[0].webContents;
  let cancelled;
  h.beforeRequest({ id: 600, webContentsId: contents.id, resourceType: "mainFrame", url: "http://192.168.1.20/redirect" }, value => { cancelled = value.cancel; });
  await new Promise(setImmediate);
  assert.equal(cancelled, false);
  let prevented = false;
  contents.emit("will-redirect", { url: "http://192.168.1.20/redirect", isMainFrame: true, preventDefault() { prevented = true; } });
  contents.url = "http://192.168.1.20/redirect";
  contents.emit("did-navigate", {}, contents.url);
  assert.equal(prevented, false); assert.equal(contents.stopCalls, 0);
  h.responseStarted({ webContentsId: contents.id, resourceType: "mainFrame", url: contents.url, ip: "192.168.1.20" });
  await new Promise(setImmediate);
  assert.equal(contents.stopCalls, 0);
  const nativeChild = h.createNativeContents();
  contents.emit("before-mouse-event", {}, { type: "mouseDown" });
  const opened = contents.windowOpenHandler({ url: "http://localhost:3000/", disposition: "foreground-tab" });
  assert.equal(opened.action, "allow");
  assert.equal(opened.createWindow({ webContents: nativeChild, webPreferences: {} }), nativeChild);
  h.beforeRequest({ id: 601, webContentsId: nativeChild.id, resourceType: "mainFrame", url: "http://localhost:3000/" }, value => { cancelled = value.cancel; });
  await new Promise(setImmediate);
  assert.equal(cancelled, false);
  let wentBack = false;
  contents.navigationHistory = { canGoBack: () => true, goBack() { wentBack = true; } };
  assert.equal(h.manager.runNavigationAction({ ...owner, action: "back" }, { manualNavigation: true }), true);
  assert.equal(wentBack, true);
  assert.equal(lookups, 0); assert.equal(prompts, 0);
  assert.deepEqual(contents.loadCalls, ["https://example.com/"]);
  h.manager.disposeAll();
});

test("snapshot capping and filtering preserve the exact selected document and its neighbors", () => {
  const { sanitizeNavigationEntries, MAX_SNAPSHOT_NAVIGATION_ENTRIES: limit } = require("../../browser-tab-lifecycle");
  const entries = Array.from({ length: limit + 23 }, (_, i) => ({
    url: "https://example.org/" + i, title: String(i), pageState: "opaque-" + i,
  }));
  for (const index of [0, 1, limit - 1, limit, limit + 20, entries.length - 1]) {
    const result = sanitizeNavigationEntries(entries, index);
    assert.equal(result.entries.length, limit);
    assert.deepEqual(result.entries[result.currentIndex], entries[index]);
    if (index) assert.deepEqual(result.entries[result.currentIndex - 1], entries[index - 1]);
    if (entries[index + 1]) assert.deepEqual(result.entries[result.currentIndex + 1], entries[index + 1]);
  }
  const filtered = sanitizeNavigationEntries([entries[0], {}, { url: "data:text/html,err" }, entries[1], entries[2]], 3);
  assert.equal(filtered.currentIndex, 1);
  assert.deepEqual(filtered.entries, entries.slice(0, 3));
});

test("modified navigation clones native history into an adjacent tab and keeps its source and session private", async () => {
  let active = 1;
  const entries = ["one", "two", "three"].map(title => ({ title, url: "https://example.org/" + title, pageState: "private-" + title }));
  const restored = [];
  let fail = false;
  const h = browserHarness({}, { navigationHistory: () => ({
    getAllEntries: () => entries, getActiveIndex: () => active,
    async restore(state) {
      if (fail) throw new Error("Failed to restore history");
      restored.push(structuredClone(state));
      const guest = h.views.at(-1).webContents;
      guest.url = state.entries[state.index].url;
    },
  }) });
  const owner = { id: "origin", conversation_id: "owner", window_instance_id: "fixture-window" };
  const typed = { manualNavigation: true };
  try {
    await h.manager.create({ ...owner, url: entries[active].url }, typed);
    const clone = (navigation, extra) => h.manager.cloneTab({ ...owner, navigation, ...extra }, typed);
    await assert.rejects(clone("back", { conversation_id: "other" }), /another conversation/);
    await assert.rejects(clone("back", { window_instance_id: "other-window" }), /No embedded browser/);
    assert.equal(await clone("other"), false);
    assert.equal(await h.manager.cloneTab({ ...owner, navigation: "back", manualNavigation: true }), false);
    active = 0;
    assert.equal(await clone("back"), false);
    active = 2;
    assert.equal(await clone("forward"), false);
    active = 1;
    assert.equal(h.views.length, 1);
    assert.equal(await clone("back", { url: "https://other.example/", index: 2, pageState: "forged" }), true);
    assert.equal(await clone("forward", { active: true }), true);
    assert.deepEqual(restored, [{ index: 0, entries }, { index: 2, entries }]);
    assert.equal(h.views.length, 3);
    assert.equal(h.views[0].webContents.url, entries[1].url);
    assert.equal(h.views[1].webContents.url, entries[0].url);
    assert.equal(h.views[2].webContents.url, entries[2].url);
    const created = h.events.filter(e => e.type === "page" && e.insertToRightOfTabId === owner.id);
    assert.deepEqual(created.map(e => e.active), [false, true]);
    assert.equal(new Set(created.map(e => e.id)).size, 2);
    assert.equal(new Set(created.map(e => e.browserStorageId)).size, 2);
    assert.doesNotMatch(JSON.stringify(h.events), /private-|forged|other\.example/);

    const pending = clone("back");
    active = 0;
    await assert.rejects(pending, /source has changed/);
    assert.equal(h.views.length, 3);
    active = 1;
    fail = true;
    await assert.rejects(clone("back"), /Failed to restore history/);
    assert.equal(h.views.at(-1).webContents.dead, true);
    assert.equal(h.views[0].webContents.dead, false);
  } finally {
    h.manager.disposeAll();
  }
});

test("navigation menus walk up to twelve nearest entries and native jumps use only current tab handles", async () => {
  const h = browserHarness();
  const owner = { id: "tab", conversation_id: "owner", window_instance_id: "fixture-window" };
  const typed = { manualNavigation: true };
  try {
    for (const id of [owner.id, "other-tab"]) {
      await h.manager.create({ ...owner, id, url: "https://example.com/13" }, typed);
    }
    const contents = h.views[0].webContents;
    const entries = Array.from({ length: 16 }, (_, i) => ({ url: "https://example.com/" + i, title: i === 11 ? "   " : " Page " + i + " ", pageState: "private" }));
    const jumps = [];
    let active = 13;
    contents.navigationHistory = {
      getActiveIndex: () => active, length: () => entries.length,
      getEntryAtIndex: index => entries[index], goToIndex: index => jumps.push(index),
    };
    const list = direction => h.manager.getNavigationHistory({ ...owner, direction });
    const go = (entryId, props) => h.manager.goToHistoryEntry({ ...owner, entryId, ...props }, typed);
    assert.equal((await list("other")).length, 0);
    await assert.rejects(h.manager.getNavigationHistory({ ...owner, id: "", direction: "back" }), /Invalid/);
    const back = await list("back");
    assert.equal(back.length, 12);
    assert.deepEqual(Array.from(back, item => item.label), entries.slice(1, 13).reverse().map(item => item.title.trim() || item.url));
    assert.deepEqual(Object.keys(back[0]).sort(), ["faviconUrl", "id", "label"]);
    assert.equal(back[0].faviconUrl, null);
    assert.equal(new Set(Array.from(back, item => item.id)).size, 12);
    assert.equal(go(12), false);
    assert.equal(go(back[0].id, { id: "other-tab" }), false);
    assert.throws(() => go(back[0].id, { conversation_id: "other" }), /another conversation/);
    assert.throws(() => go(back[0].id, { window_instance_id: "other-window" }), /No embedded browser/);
    const forward = await list("forward");
    assert.deepEqual(Array.from(forward, item => item.label), ["Page 14", "Page 15"]);
    assert.equal(go(back[1].id), false);
    contents.emit("navigation-history-changed", {}, { reason: "changed" });
    assert.equal(go(forward[1].id), true);
    assert.equal(go(forward[1].id), false);
    for (const mutate of [
      () => contents.emit("navigation-history-changed", {}, { reason: "committed" }),
      () => { active--; },
      () => { entries[active - 1].url += "#new"; },
      () => contents.emit("did-navigate-in-page", {}, contents.url + "#new"),
    ]) {
      const [previous] = await list("back");
      mutate();
      assert.equal(go(previous.id), false);
    }
    assert.deepEqual(jumps, [15]);
    let release;
    h.session.faviconService = { getFavicon() { return new Promise(resolve => { release = resolve; }); } };
    active = 1;
    const stale = list("back");
    h.session.faviconService = { async getFavicon() {
      return { isEmpty: () => false, toDataURL: ({ scaleFactor }) => "data:image/png;base64,scale" + scaleFactor };
    } };
    const [latest] = await list("back");
    release(null);
    assert.equal((await stale).length, 0);
    assert.equal(latest.faviconUrl, "data:image/png;base64,scale2");
    assert.equal(go(latest.id), true);
    assert.deepEqual(jumps, [15, 0]);
    const reloads = [];
    contents.reload = () => reloads.push("ordinary");
    contents.reloadIgnoringCache = () => reloads.push("fresh");
    for (const ignoreCache of [undefined, "true", true]) {
      assert.equal(h.manager.runNavigationAction({ ...owner, action: "reload", ignoreCache }, typed), true);
    }
    assert.deepEqual(reloads, ["ordinary", "ordinary", "fresh"]);
  } finally { h.manager.disposeAll(); }
});

test("manual loopback reaches the native proxy before loading and never grants a peer tab or agent access", async () => {
  const h = browserHarness({ async showMessageBox() { return { response: 0 }; } });
  const targets = [];
  h.manager.init({ nativeBrowserProxy: {
    async attachSession() {},
    async setApprovedOrigins(origins) {
      targets.push({ origins: Array.from(origins), loaded: h.views[0]?.webContents.loadCalls.length });
    },
  } });
  const owner = { id: "typed", conversation_id: "owner", window_instance_id: "fixture-window" };
  const origin = "http://127.0.0.1:54398";
  const typed = { manualNavigation: true };
  try {
    await h.manager.create({ ...owner, url: origin + "/page" }, typed);
    assert.deepEqual(targets[0], { origins: [origin], loaded: 0 });
    await h.manager.create({ ...owner, id: "peer", url: "https://example.com/" }, typed);
    const [tab, peer] = h.views;
    const cancelled = (view, url, resourceType = "script", top) => new Promise(resolve => {
      h.beforeRequest({ id: 609, webContentsId: view.webContents.id, resourceType, url, frame: { top: { url: top } } },
        decision => resolve(decision.cancel));
    });
    assert.equal(await cancelled(tab, origin + "/bundle.js"), false);
    assert.equal(await cancelled(tab, origin + "/bundle.js", "script", "https://example.com/"), true);
    assert.equal(await cancelled(tab, "http://127.0.0.1:54399/"), true);
    assert.equal(await cancelled(peer, origin + "/bundle.js"), true);
    assert.equal(await cancelled(peer, origin + "/", "mainFrame"), true);
    assert.equal(await cancelled(tab, origin + "/next", "mainFrame"), false);
    const agentControl = { id: "actual-control", turnId: "actual-turn" };
    await h.executeCaptured({ ...owner, target_id: owner.id, action: "get_url" }, { agentControl });
    assert.deepEqual(targets.at(-1).origins, []);
    assert.equal(await cancelled(tab, origin + "/bundle.js"), true);
    await assert.rejects(h.manager.navigate({ ...owner, url: origin + "/", manualNavigation: true }, typed), /cancelled/);
    assert.equal(h.manager.releaseAgentControl({ ...owner, control: agentControl }), 1);
    assert.equal(await cancelled(tab, origin + "/bundle.js"), true);
    await h.manager.navigate({ ...owner, url: origin + "/again" }, typed);
    assert.deepEqual(targets.at(-1).origins, [origin]);
    for (const url of ["https://example.com/", "http://0.0.0.0:54398/", "http://[::]:54398/", "http://192.168.1.20/"]) {
      await h.manager.navigate({ ...owner, url }, typed);
      assert.deepEqual(targets.at(-1).origins, []);
    }
    const failing = h.views[0].webContents;
    failing.loadURL = async () => { throw new Error("cancelled"); };
    await assert.rejects(h.manager.navigate({ ...owner, url: origin + "/" }, typed), /cancelled/);
    assert.deepEqual(targets.at(-1).origins, []);
  } finally { h.manager.disposeAll(); }
});

async function loopbackHistoryFixture(t) {
  const owner = { id: "local", conversation_id: "owner", window_instance_id: "fixture-window" };
  const typed = { manualNavigation: true };
  const origins = ["http://127.0.0.1:54397", "http://127.0.0.1:54398"];
  const urls = origins.map(origin => origin + "/page");
  const targets = [];
  const entries = [];
  let active = -1;
  let hold;
  let release;
  let loading = false;
  const moves = [];
  const h = browserHarness({}, { async loadURL(contents, url) {
    if (contents !== h.views[0].webContents) return;
    active++;
    entries.splice(active, entries.length, { url, title: url });
    const move = index => {
      loading = true;
      const { url } = entries[index];
      moves.push(index);
      contents.emit("did-start-navigation", { isMainFrame: true, url });
    };
    contents.isLoading = () => loading;
    contents.navigationHistory = {
      length: () => entries.length, getActiveIndex: () => active, getEntryAtIndex: index => entries[index], getAllEntries: () => entries,
      canGoBack: () => active > 0, canGoForward: () => active < entries.length - 1,
      goBack: () => move(active - 1), goForward: () => move(active + 1), goToIndex: move,
    };
  } });
  t.after(() => { release?.(); h.manager.disposeAll(); });
  h.manager.init({ nativeBrowserProxy: {
    async attachSession() {},
    async setApprovedOrigins(origins) {
      targets.push(Array.from(origins));
      if (hold) { hold = false; await new Promise(resolve => { release = resolve; }); }
    },
  } });
  await h.manager.create({ ...owner, url: urls[0] }, typed);
  await h.manager.navigate({ ...owner, url: urls[1] }, typed);
  h.manager.activate(owner.id, owner.conversation_id, owner.window_instance_id);
  const contents = h.views[0].webContents;
  const cancelled = (id, url) => new Promise(resolve => {
    h.beforeRequest({ id, webContentsId: contents.id, resourceType: "mainFrame", url }, result => resolve(result.cancel));
  });
  function stop() {
    loading = false;
    contents.emit("did-stop-loading");
  }
  function commit(index) {
    active = index;
    contents.url = contents.mainFrame.url = entries[index].url;
    contents.emit("did-navigate", {}, entries[index].url);
    stop();
  }
  const back = () => h.manager.runNavigationAction({ ...owner, action: "back" }, typed);
  return { ...h, owner, typed, contents, targets, entries, moves, origins, urls, cancelled, commit, back, stop,
    hold: () => { hold = true; }, release: () => release() };
}

test("a modified history click can copy an exact live cross-origin entry without trusting imported or changed URLs", async t => {
  const h = await loopbackHistoryFixture(t);
  const { owner, typed, entries, urls } = h;
  const clone = () => h.manager.cloneTab({ ...owner, navigation: "back" }, typed);
  const original = entries[0];
  entries[0] = { url: original.url + "?changed", title: "Imported" };
  assert.equal(await clone(), false);
  entries[0] = original;
  assert.equal(await clone(), true);
  assert.equal(h.views.length, 2);
  assert.deepEqual(h.views[1].webContents.loadCalls, [urls[0]]);
  assert.equal(h.contents.getURL(), urls[1]);
  assert.deepEqual(h.moves, []);
});

test("manual loopback history grants only the clicked live tab's exact entry and original main-frame request", async t => {
  const h = await loopbackHistoryFixture(t);
  const { owner, targets, moves, urls, origins, typed } = h;
  const action = { ...owner, action: "back", manualNavigation: true };
  const [item] = await h.manager.getNavigationHistory({ ...owner, direction: "back" });
  assert.equal(await h.cancelled(1, urls[0]), true);
  assert.equal(h.manager.runNavigationAction(action), false);
  assert.equal(h.manager.goToHistoryEntry({ ...owner, entryId: item.id, manualNavigation: true }), false);
  assert.deepEqual(targets.at(-1), [origins[1]]);
  assert.deepEqual(moves, []);
  h.hold();
  const result = h.back();
  assert.equal(h.back(), false);
  assert.deepEqual(targets.at(-1), [origins[0]]);
  assert.equal(await h.cancelled(2, urls[0]), true);
  assert.deepEqual(moves, []);
  h.release();
  await new Promise(setImmediate);
  assert.deepEqual(moves, [0]);
  assert.equal(await h.cancelled(3, urls[0] + "/unrelated"), true);
  assert.equal(await h.cancelled(4, urls[0]), false);
  assert.equal(await h.cancelled(5, urls[0]), true);
  h.commit(0);
  assert.equal(await result, true);
  assert.deepEqual(targets.at(-1), [origins[0]]);
  const [next] = await h.manager.getNavigationHistory({ ...owner, direction: "forward" });
  const forward = h.manager.goToHistoryEntry({ ...owner, entryId: next.id }, typed);
  await new Promise(setImmediate);
  assert.deepEqual(moves, [0, 1]);
  assert.equal(await h.cancelled(6, urls[1]), false);
  h.commit(1);
  assert.equal(await forward, true);
  assert.deepEqual(targets.at(-1), [origins[1]]);
  assert.equal(await h.cancelled(7, urls[0]), true);
});

test("manual loopback history disarms abandoned, failed and replaced navigations", async t => {
  const h = await loopbackHistoryFixture(t);
  const { owner, contents, targets, urls, origins } = h;
  const failed = h.back();
  await new Promise(setImmediate);
  contents.emit("did-fail-load", {}, -106, "ERR_INTERNET_DISCONNECTED", urls[0], true);
  h.stop();
  assert.equal(await failed, false);
  assert.deepEqual(targets.at(-1), [origins[1]]);
  const replaced = h.back();
  await new Promise(setImmediate);
  contents.emit("did-start-navigation", { isMainFrame: true, url: urls[0], initiator: contents.mainFrame });
  assert.equal(await h.cancelled(1, urls[0]), true);
  h.stop();
  assert.equal(await replaced, false);
  assert.deepEqual(targets.at(-1), [origins[1]]);
  h.manager.setBounds({ ...owner, x: 0, y: 0, width: 400, height: 400 });
  assert.equal(h.manager.runMenuCommand(h.ownerWindow, contents, "back"), true);
  await new Promise(setImmediate);
  assert.equal(await h.cancelled(2, urls[0]), false);
  h.commit(0);
  await new Promise(setImmediate);
  assert.deepEqual(targets.at(-1), [origins[0]]);
  await h.manager.clearSiteData(owner);
  assert.deepEqual(targets.at(-1), []);
  const next = h.manager.runNavigationAction({ ...owner, action: "forward" }, h.typed);
  await new Promise(setImmediate);
  h.commit(1);
  assert.equal(await next, true);
  assert.equal(h.back(), false);
  assert.deepEqual(targets.at(-1), [origins[1]]);
});

test("manual loopback history cannot derive destinations from restored entries or another tab", async t => {
  const h = await loopbackHistoryFixture(t);
  const { owner, origins, urls, typed, targets, entries } = h;
  const other = { ...owner, id: "other" };
  await h.manager.create({ ...other, url: "https://example.com/" }, typed);
  h.manager.activate(other.id, other.conversation_id, other.window_instance_id);
  h.views[1].webContents.navigationHistory = h.contents.navigationHistory;
  assert.equal(h.manager.runNavigationAction({ ...other, action: "back" }, typed), false);
  assert.equal(h.back(), false);
  h.manager.activate(owner.id, owner.conversation_id, owner.window_instance_id);
  for (const url of [urls[0] + "?changed", "http://127.0.0.1:54000/app"]) {
    entries[0] = { url, title: "Restored", pageState: "serialized state" };
    assert.equal(h.back(), false);
    const [item] = await h.manager.getNavigationHistory({ ...owner, direction: "back" });
    assert.equal(h.manager.goToHistoryEntry({ ...owner, entryId: item.id }, typed), false);
  }
  assert.deepEqual(h.moves, []);
  assert.deepEqual(targets.at(-1), [origins[1]]);
});

test("manual loopback history cancels stale, stopped and agent-owned destinations while the proxy is pending", async t => {
  const h = await loopbackHistoryFixture(t);
  const { owner, targets, urls, origins, typed } = h;
  h.hold();
  const stale = h.back();
  h.entries[0].url += "#changed";
  h.release();
  assert.equal(await stale, false);
  assert.deepEqual(targets.at(-1), [origins[1]]);
  h.entries[0].url = urls[0];
  h.hold();
  const stopped = h.back();
  assert.equal(h.manager.runNavigationAction({ ...owner, action: "stop" }, typed), true);
  h.release();
  assert.equal(await stopped, false);
  assert.deepEqual(targets.at(-1), [origins[1]]);
  h.hold();
  const abandoned = h.back();
  const agentControl = { id: "actual-control", turnId: "actual-turn" };
  await h.executeCaptured({ ...owner, target_id: owner.id, action: "get_url" }, { agentControl });
  assert.deepEqual(targets.at(-1), []);
  assert.equal(h.manager.releaseAgentControl({ ...owner, control: agentControl }), 1);
  h.release();
  assert.equal(await abandoned, false);
  assert.equal(h.back(), false);
  assert.deepEqual(h.moves, []);
  assert.deepEqual(targets.at(-1), []);
});

test("restoring a suspended manual page waits for its own loopback target before the first load", async t => {
  const origin = "http://127.0.0.1:54398";
  const owner = { id: "local", conversation_id: "owner", window_instance_id: "fixture-window" };
  const sibling = { ...owner, id: "sibling" };
  const typed = { manualNavigation: true };
  let targets = [];
  let restoring = false;
  let release;
  const loads = [];
  const h = browserHarness({}, { async loadURL(_contents, url) { loads.push({ url, targets }); } });
  t.after(() => { release?.(); h.manager.disposeAll(); });
  h.manager.init({ nativeBrowserProxy: {
    async attachSession() {},
    async setApprovedOrigins(origins) {
      targets = Array.from(origins);
      if (restoring && targets.includes(origin) && !release) {
        await new Promise(resolve => { release = resolve; });
      }
    },
  } });
  await h.manager.create({ ...owner, url: origin + "/app" }, typed);
  await h.manager.create({ ...sibling, url: "https://example.com/" }, typed);
  h.manager.activate(sibling.id, sibling.conversation_id, sibling.window_instance_id);
  const request = h.manager.suspendTab(owner);
  assert.equal(h.manager.acknowledgeTeardown({ ...owner, ...request }).suspended, true);
  assert.deepEqual(targets, []);
  loads.length = 0;
  restoring = true;
  const restored = h.manager.restoreTab(owner);
  await new Promise(setImmediate);
  assert.equal(typeof release, "function");
  assert.deepEqual(loads, []);
  release();
  assert.equal((await restored).restored, true);
  assert.deepEqual(loads, [{ url: origin + "/app", targets: [origin] }]);
  const next = h.manager.suspendTab(owner);
  assert.equal(h.manager.acknowledgeTeardown({ ...owner, ...next }).suspended, true);
  release = undefined;
  const stale = h.manager.restoreTab(owner);
  await new Promise(setImmediate);
  assert.equal(typeof release, "function");
  h.manager.close(owner);
  assert.deepEqual(targets, []);
  release();
  await assert.rejects(stale, /cancelled/);
  assert.deepEqual(targets, []);
  assert.equal(loads.length, 1);
});

for (const stage of ["proxy", "loading"]) test(`taking control retires an in-flight manual loopback target during ${stage}`, async t => {
  const origin = "http://localhost:54398";
  const owner = { id: "typed", conversation_id: "owner", window_instance_id: "fixture-window" };
  const typed = { manualNavigation: true };
  const agentControl = { id: "control", turnId: "turn" };
  let release;
  let targets = [];
  const h = browserHarness({}, { async loadURL(_contents, url) {
    if (stage === "loading" && url === origin + "/pending") await new Promise(resolve => { release = resolve; });
  } });
  t.after(() => { release?.(); h.manager.disposeAll(); });
  h.manager.init({ nativeBrowserProxy: {
    async attachSession() {},
    async setApprovedOrigins(origins) {
      targets = Array.from(origins);
      if (stage === "proxy" && targets.includes(origin) && !release) await new Promise(resolve => { release = resolve; });
    },
  } });
  await h.manager.create({ ...owner, url: "https://example.com/" }, typed);
  const navigation = h.manager.navigate({ ...owner, url: origin + "/pending" }, typed);
  t.after(() => navigation.catch(() => {}));
  await new Promise(setImmediate);
  assert.equal(typeof release, "function");
  assert.deepEqual(targets, [origin]);
  await h.executeCaptured({ ...owner, target_id: owner.id, action: "get_url" }, { agentControl });
  assert.deepEqual(targets, []);
  assert.equal(h.manager.releaseAgentControl({ ...owner, control: agentControl }), 1);
  release();
  await assert.rejects(navigation, /cancelled/);
  assert.equal(h.views[0].webContents.stopCalls, stage === "loading" ? 1 : 0);
  assert.equal(h.views[0].webContents.loadCalls.includes(origin + "/pending"), stage === "loading");
  assert.deepEqual(targets, []);
  await h.manager.navigate({ ...owner, url: origin + "/typed-again" }, typed);
  assert.deepEqual(targets, [origin]);
});

test("local HTML opens only the true active document in a previously trusted workspace", async t => {
  const { pathToFileURL } = require("node:url");
  const security = require("../../security");
  const root = makeTestDirectory(path.join(os.tmpdir(), "mc-local-html-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const page = path.join(workspace, "示例 #100%.HTML");
  const other = path.join(workspace, "another.htm");
  const text = path.join(workspace, "notes.txt");
  const folder = path.join(workspace, "folder.html");
  const outside = path.join(root, "other.html");
  fs.mkdirSync(folder);
  for (const file of [page, other, text, outside]) fs.writeFileSync(file, "fixture");
  const previous = security.getTrustedWorkspaceRoots();
  security.init({ initialRoots: [workspace] });
  const opened = [];
  const h = browserHarness({}, { openExternal: async url => { opened.push(url); } });
  t.after(() => { h.manager.disposeAll(); security.init({ initialRoots: previous }); });
  const owner = { id: "doc", conversation_id: "owner", window_instance_id: "fixture-window" };
  const url = pathToFileURL(page).href + "?display=1#section";
  const typed = { manualNavigation: true };
  const open = (target = url, overrides = {}) => h.manager.openLocalHtml({ ...owner, url: target, ...overrides }, typed);
  await h.manager.create({ ...owner, url }, typed);
  assert.equal(await open(), false);
  h.manager.activate(owner.id, owner.conversation_id, owner.window_instance_id);
  h.manager.setBounds({ ...owner, x: 0, y: 0, width: 400, height: 400 });
  const contents = h.views[0].webContents;
  assert.equal(await h.manager.openLocalHtml({ ...owner, url, manualNavigation: true }), false);
  assert.equal(await h.manager.openLocalHtml({ ...owner, url }, { ...typed, agentControl: {} }), false);
  for (const overrides of [{ id: "other" }, { conversation_id: "other" }, { window_instance_id: "other" }]) {
    assert.equal(await open(url, overrides), false);
  }
  assert.equal(await open(pathToFileURL(other).href), false);
  assert.equal(await open(url + "-other"), false);
  assert.equal(await open(), true);
  assert.deepEqual(opened, [url]);
  const stale = open();
  contents.emit("did-start-navigation", { isMainFrame: true, url: pathToFileURL(other).href });
  assert.equal(await stale, false);
  await h.manager.navigate({ ...owner, url: pathToFileURL(other).href }, typed);
  assert.equal(await open(pathToFileURL(other).href), true);
  const rejected = [text, folder, outside, path.join(workspace, "missing.html")];
  if (process.platform !== "win32") {
    for (const file of [outside, text]) {
      const alias = path.join(workspace, path.basename(file) + ".html");
      fs.symlinkSync(file, alias);
      rejected.push(alias);
    }
  }
  for (const file of rejected) {
    const target = pathToFileURL(file).href;
    await h.manager.navigate({ ...owner, url: target }, typed);
    assert.equal(await open(target), false);
  }
  for (const target of ["file://other-host/docs/page.html", "file:////server/share/page.html", "https://example.org/",
    "file:///invalid%2Fsegment.htm", "about:blank", "not a URL"]) {
    contents.url = target;
    assert.equal(await open(target), false);
  }
  assert.deepEqual(opened, [url, pathToFileURL(other).href]);
});

test("manual mode preserves URL, owner and window admission instead of trusting payload authority", async () => {
  let prompts = 0;
  const h = browserHarness({ async showMessageBox() { prompts++; return { response: 0 }; } });
  h.manager.init({ lookupHostAddresses: async () => { throw new Error("DNS unavailable"); } });
  const owner = { id: "manual-admission", conversation_id: "owner", window_instance_id: "fixture-window" };
  for (const url of ["file://remote-share/private/page.html", "javascript:alert(1)", "https://user:password@example.com/"]) {
    await assert.rejects(h.manager.create({ ...owner, url }, { manualNavigation: true }), /HTTP|credentials/);
  }
  await assert.rejects(h.manager.create({ ...owner, url: "https://example.com/", manualNavigation: true, source: "manual" }), /cancelled/);
  assert.equal(prompts, 1); assert.equal(h.views.length, 0);
  const localFile = "file:///Volumes/D/AI%E6%B5%8B%E8%AF%95/genghis-xiongnu.html";
  await h.manager.create({ ...owner, url: localFile }, { manualNavigation: true });
  assert.equal(h.views[0].webContents.url, localFile);
  assert.equal(h.manager.assessNavigationTarget(localFile, owner.conversation_id).allowed, false);
  assert.equal(h.manager.assessNavigationTarget(localFile, owner.conversation_id, null, { manualNavigation: true }).allowed, true);
  assert.equal(h.manager.assessNavigationTarget(localFile, owner.conversation_id, null, { manualNavigation: true, agentControl: { id: "actual-agent", turnId: "actual-turn" } }).allowed, false);
  assert.equal(prompts, 1);
  await h.manager.create({ ...owner, url: "http://localhost:3000/" }, { manualNavigation: true });
  await assert.rejects(h.manager.create({ ...owner, conversation_id: "another", url: "https://example.com/" }, { manualNavigation: true }), /another conversation/);
  assert.throws(() => h.manager.runNavigationAction({ ...owner, window_instance_id: "other-window", action: "focus" }, { manualNavigation: true }), /No embedded browser tab/);
  h.manager.disposeAll();
});

test("Agent control retains its network policy until the last original control is released", async () => {
  let prompts = 0;
  const h = browserHarness({ async showMessageBox() { prompts++; return { response: 0 }; } });
  h.manager.init({ lookupHostAddresses: async () => [{ address: "198.18.0.2", family: 4 }] });
  const owner = { id: "shared-page", conversation_id: "real-owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...owner, url: "https://example.com/" }, { manualNavigation: true });
  const original = { id: "actual-control", turnId: "actual-turn" }, parallel = { id: "parallel-control", turnId: "parallel-turn" };
  for (const agentControl of [original, parallel]) {
    await h.executeCaptured({ ...owner, target_id: owner.id, action: "get_url", manualNavigation: true, source: "manual" }, { agentControl });
  }
  const contents = h.views[0].webContents;
  let cancelled;
  const navigate = async id => {
    h.beforeRequest({ id, webContentsId: contents.id, resourceType: "mainFrame", url: "https://example.com/private" }, value => { cancelled = value.cancel; });
    await new Promise(setImmediate);
  };
  await navigate(610); assert.equal(cancelled, true); assert.equal(prompts, 1);
  assert.equal(h.manager.releaseAgentControl({ ...owner, control: { ...original, turnId: "wrong-turn" } }), 0);
  assert.equal(h.manager.releaseAgentControl({ ...owner, control: original }), 1);
  await navigate(611); assert.equal(cancelled, true); assert.equal(prompts, 2);
  await assert.rejects(h.manager.navigate({ ...owner, url: "http://192.168.1.20/", manualNavigation: true }, { manualNavigation: true }), /cancelled/);
  assert.equal(prompts, 3);
  assert.equal(h.manager.releaseAgentControl({ ...owner, control: parallel }), 1);
  await navigate(612); assert.equal(cancelled, false); assert.equal(prompts, 3);
  h.responseStarted({ webContentsId: contents.id, resourceType: "mainFrame", url: "https://example.com/", ip: "198.18.0.2" });
  await new Promise(setImmediate);
  assert.equal(contents.stopCalls, 0);
  h.manager.disposeAll();
});

test("site management persists permission edits and reset changes the native permission callbacks", async () => {
  const { manager, views, session } = browserHarness();
  manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  await manager.create({ id: "permissions", conversation_id: "permission-owner", window_instance_id: "fixture-window", url: "https://example.com/" });
  const contents = views[0].webContents;
  manager.setBrowserSettings({ origin: "https://example.com/path", permission: "notifications", allowed: true });
  manager.setBrowserSettings({ origin: "https://example.com", permission: "geolocation", allowed: true });
  assert.deepEqual(structuredClone(manager.listSitePermissions()), [{ origin: "https://example.com", permissions: ["geolocation", "notifications"] }]);
  assert.equal(session.permissionCheck(contents, "notifications", "https://example.com"), true);
  assert.equal(session.permissionCheck(contents, "notifications", "https://other.example.com"), false);
  let granted;
  session.permissionRequest(contents, "geolocation", value => { granted = value; }, { requestingUrl: "https://example.com/" });
  assert.equal(granted, true);
  manager.setBrowserSettings({ origin: "https://example.com", permission: "notifications", allowed: false });
  assert.equal(session.permissionCheck(contents, "notifications", "https://example.com"), false);
  manager.removeSitePermissions({ origin: "https://example.com" });
  assert.deepEqual(structuredClone(manager.listSitePermissions()), []);
  granted = undefined;
  session.permissionRequest(contents, "geolocation", value => { granted = value; }, { requestingUrl: "https://example.com/" });
  assert.equal(granted, undefined);
  manager.close({ id: "permissions", conversation_id: "permission-owner", window_instance_id: "fixture-window" });
  assert.equal(granted, false);
  assert.throws(() => manager.removeSitePermissions({ origin: "file:///local" }), /valid HTTP or HTTPS origin/);
});

function permissionDialog() {
  const prompts = [];
  return { prompts, showMessageBox(_window, options) {
    return new Promise(resolve => {
      prompts.push({ options, respond: resolve });
      options.signal.addEventListener("abort", () => resolve({ response: 0 }), { once: true });
    });
  } };
}

function permissionWindows(dialog = {}) {
  const h = browserHarness(dialog);
  const targetEvents = [];
  h.ownerWindow.webContents.id = 101;
  const receiver = { ...h.ownerWindow, webContents: {
    id: 202, send(_channel, event) { targetEvents.push(event); }, getZoomFactor: () => 1,
  } };
  h.manager.init({
    getWindowByInstanceId: instance => instance === "receiver" ? receiver : h.ownerWindow,
    getMainWindows: () => [h.ownerWindow, receiver],
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  h.manager.setPermissionPromptMode(202, "inline");
  const source = { id: "page", window_instance_id: "fixture-window", conversation_id: "client-draft:local" };
  const target = { ...source, window_instance_id: "receiver" };
  const move = () => h.manager.transferViewToWindow({
    id: source.id, fromWindowInstanceId: source.window_instance_id, toWindowInstanceId: target.window_instance_id,
    fromConversationId: source.conversation_id, toConversationId: target.conversation_id,
  });
  const show = page => {
    h.manager.activate(page.id, page.conversation_id, page.window_instance_id);
    h.manager.setBounds({ ...page, x: 0, y: 0, width: 400, height: 400 });
  };
  return { ...h, targetEvents, source, target, move, show };
}

test("an inline permission follows the live page to its new owner and retires the old presentation once", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  h.manager.setPermissionPromptMode(101, "inline");
  await h.manager.create({ ...h.source, url: "https://example.com/" });
  h.show(h.source);
  const contents = h.views[0].webContents;
  const results = [];
  h.session.permissionRequest(contents, "geolocation", granted => results.push(granted), { requestingUrl: contents.url });
  const first = h.events.find(event => event.type === "permission-requested");
  const respond = (requestId, sender) => h.manager.respondGuestPermission({ requestId, decision: "allow-once" }, sender).handled;
  assert.equal(respond(first.requestId, undefined), false);
  assert.equal(h.move().awaitingHandoff, true);
  assert.equal(respond(first.requestId, 101), false);
  assert.equal(respond(first.requestId, 202), false);
  assert.deepEqual(h.events.filter(event => event.type === "permission-resolved").map(event => event.requestId), [first.requestId]);
  h.manager.releaseWindow(h.source.window_instance_id);
  await new Promise(setImmediate);
  assert.deepEqual(results, []);
  assert.equal(h.targetEvents.some(event => event.type === "permission-requested"), false);
  const claimed = { ...h.target, id: "claimed-tab" };
  assert.equal((await h.manager.create({ ...claimed, url: contents.url })).reusedTransferredView, true);
  h.show(claimed);
  const next = h.targetEvents.find(event => event.type === "permission-requested");
  assert.equal(next.id, claimed.id);
  assert.notEqual(next.requestId, first.requestId);
  assert.equal(respond(next.requestId, 101), false);
  assert.equal(respond(next.requestId, 202), true);
  assert.equal(respond(next.requestId, 202), false);
  await new Promise(setImmediate);
  assert.deepEqual(results, [true]);
  assert.equal(h.session.permissionCheck(contents, "geolocation", "https://example.com"), true);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
  assert.deepEqual(h.targetEvents.filter(event => event.type === "permission-resolved").map(event => event.requestId), [next.requestId]);
});

test("the renderer handoff accepts the waiting document in its own window once, never another navigation to the same URL", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  h.manager.setPermissionPromptMode(101, "inline");
  const source = { ...h.source, conversation_id: "owner", url: "https://example.com/site" };
  const target = { ...source, window_instance_id: h.target.window_instance_id };
  await h.manager.create(source);
  h.show(source);
  const guest = h.views[0].webContents;
  const results = [];
  h.session.permissionRequest(guest, "geolocation", result => results.push(result), { requestingUrl: source.url });
  const move = {
    id: source.id, fromWindowInstanceId: source.window_instance_id, toWindowInstanceId: target.window_instance_id,
    fromConversationId: source.conversation_id, toConversationId: target.conversation_id, deepLinkUrl: source.url,
  };
  assert.equal(h.manager.transferViewToWindow({ ...move, deepLinkUrl: source.url + "/other" }), null);
  assert.equal(h.manager.transferViewToWindow({ ...move, fromConversationId: "unrelated" }), null);
  const { handoff } = h.manager.transferViewToWindow(move);
  const claim = { ...target, transferToken: handoff.transferToken };
  assert.equal(handoff.conversationId, "owner");
  assert.equal(handoff.windowInstanceId, target.window_instance_id);
  assert.ok(handoff.transferToken);
  await new Promise(setImmediate);
  assert.throws(() => h.show(target), /awaiting transfer/);
  assert.throws(() => h.manager.setBounds({ ...target, x: 0, y: 0, width: 320, height: 280 }), /awaiting transfer/);
  await assert.rejects(h.manager.navigate(target), /transfer is no longer available/);
  await assert.rejects(h.manager.navigate({ ...claim, id: "other-tab" }), /transfer is no longer available/);
  await assert.rejects(h.manager.navigate({ ...claim, window_instance_id: source.window_instance_id }), /transfer is no longer available/);
  await assert.rejects(h.manager.navigate({ ...claim, conversation_id: "unrelated" }), /another conversation/);
  await assert.rejects(h.manager.navigate({ ...claim, url: target.url + "#other" }), /transfer is no longer available/);
  const separate = { ...target, id: "separate" };
  assert.equal((await h.manager.navigate(separate)).reusedTransferredView, undefined);
  h.show(separate);
  assert.equal(h.targetEvents.some(event => event.type === "permission-requested"), false);
  assert.deepEqual(results, []);
  const claimed = await h.manager.navigate(claim);
  assert.equal(claimed.reusedTransferredView, true);
  await assert.rejects(h.manager.navigate(claim), /transfer is no longer available/);
  h.show(target);
  const prompt = h.targetEvents.find(event => event.type === "permission-requested");
  assert.equal(prompt.id, target.id);
  assert.equal(h.manager.respondGuestPermission({ requestId: prompt.requestId, decision: "block" }, 202).handled, true);
  await new Promise(setImmediate);
  assert.deepEqual(results, [false]);
  assert.deepEqual(guest.loadCalls, [source.url]);
});

test("two matching tab ids and URLs arriving at the same window retain separate handoffs", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  const source = { ...h.source, id: "t".repeat(96), conversation_id: "owner", url: "https://example.com/" };
  const send = async () => {
    await h.manager.create(source);
    return h.manager.transferViewToWindow({
      id: source.id, fromWindowInstanceId: source.window_instance_id, toWindowInstanceId: h.target.window_instance_id,
      deepLinkUrl: source.url,
    }).handoff;
  };
  const first = await send();
  const second = await send();
  assert.notEqual(first.viewId, second.viewId);
  const claim = handoff => h.manager.navigate({
    ...source, id: handoff.viewId, transferToken: handoff.transferToken, window_instance_id: handoff.windowInstanceId,
  });
  await assert.rejects(claim({ ...first, transferToken: second.transferToken }), /transfer is no longer available/);
  assert.equal((await claim(second)).reusedTransferredView, true);
  assert.equal((await claim(first)).reusedTransferredView, true);
  assert.equal(h.manager.listTargets("owner", h.target.window_instance_id).length, 2);
});

test("a transfer becomes stale when the guest reloads the same URL or the destination window closes", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  const source = { ...h.source, conversation_id: "owner", url: "https://example.com/site" };
  await h.manager.create(source);
  h.show(source);
  const guest = h.views[0].webContents;
  const results = [];
  h.session.permissionRequest(guest, "geolocation", granted => results.push(granted), { requestingUrl: source.url });
  const { handoff } = h.manager.transferViewToWindow({
    id: source.id, fromWindowInstanceId: source.window_instance_id, toWindowInstanceId: h.target.window_instance_id,
    deepLinkUrl: source.url,
  });
  const claim = { ...source, window_instance_id: h.target.window_instance_id, transferToken: handoff.transferToken };
  guest.emit("did-navigate", {}, source.url);
  await assert.rejects(h.manager.navigate(claim), /transfer is no longer available/);
  assert.deepEqual(results, [false]);
  h.manager.releaseWindow(h.target.window_instance_id);
  await assert.rejects(h.manager.navigate(claim), /transfer is no longer available/);
  assert.equal(h.targetEvents.some(event => event.type === "permission-requested"), false);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
});

test("abandoned and failed browser handoffs release the waiting guest and its callback on expiry", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  h.manager.setPermissionPromptMode(101, "inline");
  const source = { ...h.source, conversation_id: "owner", url: "https://example.com/" };
  await h.manager.create(source);
  h.show(source);
  const guest = h.views[0].webContents;
  const results = [];
  h.session.permissionRequest(guest, "notifications", value => results.push(value), { requestingUrl: source.url });
  const { handoff } = h.manager.transferViewToWindow({
    id: source.id, fromWindowInstanceId: source.window_instance_id, toWindowInstanceId: h.target.window_instance_id,
    deepLinkUrl: source.url, handoffTtlMs: 20,
  });
  const claim = { ...source, window_instance_id: handoff.windowInstanceId, transferToken: handoff.transferToken };
  await assert.rejects(h.manager.navigate({ ...claim, conversation_id: "unrelated" }), /another conversation/);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(guest.isDestroyed(), true);
  assert.deepEqual(results, [false]);
  assert.equal(h.manager.getTransferableViewInfo({ id: source.id, windowInstanceId: handoff.windowInstanceId }), null);
  await assert.rejects(h.manager.navigate(claim), /transfer is no longer available/);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
});

test("only the active guest's own permission dialog can cover the native view while awaiting a decision", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  h.manager.setPermissionPromptMode(101, "inline");
  const source = { ...h.source, url: "https://example.com/" };
  await h.manager.create(source);
  h.show(source);
  const guest = h.views[0].webContents;
  const results = [];
  const ask = () => {
    h.session.permissionRequest(guest, "media", granted => results.push(granted), {
      requestingUrl: "https://embedded.example/call", mediaTypes: ["video", "audio"],
    });
    return h.events.filter(event => event.type === "permission-requested").at(-1);
  };
  const cover = permissionPromptId => h.manager.setBounds({ ...source, x: 0, y: 0, width: 0, height: 0, permissionPromptId });
  const respond = (requestId, decision) => h.manager.respondGuestPermission({ requestId, decision }, 101).handled;
  const first = ask();
  assert.equal(first.embeddingOrigin, "https://example.com");
  assert.deepEqual([...first.categories], ["camera", "microphone"]);
  cover(first.requestId);
  assert.equal(h.views[0].visible, false);
  assert.equal(respond(first.requestId, "dismiss"), true);
  await new Promise(setImmediate);
  assert.deepEqual(results, [false]);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
  h.show(source);
  const second = ask();
  cover(first.requestId);
  assert.equal(respond(second.requestId, "allow"), false);
  await new Promise(setImmediate);
  h.show(source);
  const current = h.events.filter(event => event.type === "permission-requested").at(-1);
  assert.notEqual(current.requestId, second.requestId);
  cover(current.requestId);
  assert.equal(respond(current.requestId, "allow-once"), true);
  await new Promise(setImmediate);
  assert.deepEqual(results, [false, true]);
  assert.equal(h.session.permissionCheck(guest, "media", "https://embedded.example", { mediaTypes: ["video", "audio"] }), true);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
});

test("an in-flight native permission decision cannot outlive its presentation during window transfer", async t => {
  const dialog = permissionDialog();
  const h = permissionWindows(dialog);
  t.after(() => h.manager.disposeAll());
  await h.manager.create({ ...h.source, url: "https://example.com/" });
  h.show(h.source);
  const contents = h.views[0].webContents;
  const results = [];
  h.session.permissionRequest(contents, "notifications", granted => results.push(granted), { requestingUrl: contents.url });
  dialog.prompts[0].respond({ response: 2 });
  h.move();
  assert.equal(dialog.prompts[0].options.signal.aborted, true);
  h.show(h.target);
  await new Promise(setImmediate);
  assert.deepEqual(results, []);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
  const next = h.targetEvents.find(event => event.type === "permission-requested");
  assert.equal(h.manager.respondGuestPermission({ requestId: next.requestId, decision: "block" }, 202).handled, true);
  await new Promise(setImmediate);
  assert.deepEqual(results, [false]);
  assert.equal(h.manager.getSitePolicy().sites[0].settings.notifications, "block");
});

test("draft materialization rotates inline permission IDs and navigation closes the prompt exactly once", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  h.manager.setPermissionPromptMode(101, "inline");
  await h.manager.create({ ...h.source, url: "https://example.com/" });
  h.show(h.source);
  const contents = h.views[0].webContents;
  const results = [];
  h.session.permissionRequest(contents, "media", granted => results.push(granted), { requestingUrl: contents.url, mediaTypes: ["video"] });
  const first = h.events.find(event => event.type === "permission-requested");
  h.manager.transferOwner(h.source.conversation_id, "real-owner", h.source.window_instance_id);
  assert.equal(h.manager.respondGuestPermission({ requestId: first.requestId, decision: "allow" }, 101).handled, false);
  await new Promise(setImmediate);
  const next = h.events.filter(event => event.type === "permission-requested").at(-1);
  assert.equal(next.conversationId, "real-owner");
  assert.notEqual(next.requestId, first.requestId);
  contents.emit("did-navigate", {}, "https://example.com/new");
  await new Promise(setImmediate);
  assert.equal(h.manager.respondGuestPermission({ requestId: next.requestId, decision: "allow" }, 101).handled, false);
  assert.deepEqual(results, [false]);
  assert.deepEqual(h.events.filter(event => event.type === "permission-resolved").map(event => event.requestId), [first.requestId, next.requestId]);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
});

test("one-time grants end with their document on renderer exit or tab suspension", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  h.manager.setPermissionPromptMode(101, "inline");
  const origin = "https://example.com";
  await h.manager.create({ ...h.source, url: origin + "/" });
  h.show(h.source);
  const old = h.views[0].webContents;
  const once = async contents => {
    const answers = [];
    h.session.permissionRequest(contents, "geolocation", value => answers.push(value), { requestingUrl: contents.url });
    const { requestId } = h.events.filter(event => event.type === "permission-requested").at(-1);
    assert.equal(h.manager.respondGuestPermission({ requestId, decision: "allow-once" }, 101).handled, true);
    await new Promise(setImmediate);
    assert.deepEqual(answers, [true]);
    assert.equal(h.session.permissionCheck(contents, "geolocation", origin), true);
  };
  h.manager.setSitePolicy({ origin, category: "notifications", setting: "allow" });
  await once(old);
  old.emit("did-navigate-in-page", {}, origin + "/#section");
  assert.equal(h.session.permissionCheck(old, "geolocation", origin), true);
  old.emit("render-process-gone", {}, { reason: "crashed" });
  assert.equal(h.session.permissionCheck(old, "geolocation", origin), false);
  old.emit("did-navigate", {}, old.url);
  await once(old);
  const sibling = { ...h.source, id: "sibling" };
  await h.manager.create({ ...sibling, url: origin + "/sibling" });
  h.show(sibling);
  const request = h.manager.suspendTab(h.source);
  assert.equal(h.manager.acknowledgeTeardown({ ...h.source, ...request }).suspended, true);
  assert.equal((await h.manager.restoreTab(h.source)).restored, true);
  h.show(h.source);
  const fresh = h.views.at(-1).webContents;
  assert.notEqual(fresh, old);
  assert.equal(h.session.permissionCheck(fresh, "notifications", origin), true);
  assert.equal(h.session.permissionCheck(fresh, "geolocation", origin), false);
  const answers = [];
  h.session.permissionRequest(fresh, "geolocation", value => answers.push(value), { requestingUrl: fresh.url });
  old.emit("destroyed");
  old.emit("render-process-gone", {}, { reason: "clean-exit" });
  assert.deepEqual(answers, []);
  const { requestId } = h.events.filter(event => event.type === "permission-requested").at(-1);
  assert.equal(h.manager.respondGuestPermission({ requestId, decision: "allow-once" }, 101).handled, true);
  await new Promise(setImmediate);
  assert.deepEqual(answers, [true]);
  assert.equal(h.session.permissionCheck(fresh, "geolocation", origin), true);
});

test("standalone popups use saved policy without inventing a tab prompt or inheriting one-time decisions", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  const origin = "https://example.com";
  await h.manager.create({ ...h.source, url: origin + "/" });
  h.show(h.source);
  const popup = Object.assign(new EventEmitter(), { webContents: h.createNativeContents(), isDestroyed: () => false });
  await popup.webContents.loadURL(origin + "/popup");
  h.manager.registerStandaloneBrowserWindow(popup, h.source, popup.webContents.url);
  const results = [];
  const ask = () => h.session.permissionRequest(popup.webContents, "notifications", value => results.push(value), { requestingUrl: popup.webContents.url });
  assert.equal(h.session.permissionCheck(popup.webContents, "notifications", origin), false);
  ask();
  h.manager.setSitePolicy({ origin, category: "notifications", setting: "allow" });
  ask();
  assert.equal(h.session.permissionCheck(popup.webContents, "notifications", origin), true);
  assert.equal(h.session.permissionCheck(null, "notifications", origin), true);
  popup.emit("closed");
  ask();
  assert.equal(h.session.permissionCheck(popup.webContents, "notifications", origin), false);
  assert.deepEqual(results, [false, true, false]);
  assert.equal(h.events.some(event => event.type === "permission-requested"), false);
});

test("an unresolved subframe request never takes its top-level document's grant", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  const origin = "https://example.com";
  await h.manager.create({ ...h.source, url: origin + "/" });
  h.manager.setSitePolicy({ origin, category: "microphone", setting: "allow" });
  const contents = h.views[0].webContents;
  const frame = { isMainFrame: false, mediaType: "audio" };
  assert.equal(h.session.permissionCheck(contents, "media", "", frame), false);
  assert.equal(h.session.permissionCheck(contents, "media", "", { ...frame, securityOrigin: "https://other.example" }), false);
  assert.equal(h.session.permissionCheck(contents, "media", "", { ...frame, requestingUrl: origin + "/frame" }), true);
  assert.equal(h.session.permissionCheck(contents, "media", origin, { mediaTypes: ["unrecognized"] }), false);
  const results = [];
  h.session.permissionRequest(contents, "media", value => results.push(value), frame);
  h.session.permissionRequest(contents, "media", value => results.push(value), { ...frame, requestingUrl: origin + "/frame" });
  assert.deepEqual(results, [false, true]);
});

test("hidden guest permission requests keep their callback and resume the original prompt when its page is presented", async () => {
  const dialog = permissionDialog(); const h = browserHarness(dialog);
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "pending-permission", conversation_id: "owner", window_instance_id: "fixture-window" };
  const other = { ...target, id: "other-page" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  await h.manager.create({ ...other, url: "https://other.example/" });
  h.manager.setBounds({ ...target, x: 0, y: 0, width: 400, height: 400 });
  h.manager.setBounds({ ...other, x: 0, y: 0, width: 400, height: 400 });
  const contents = h.views[0].webContents; const results = [];
  h.session.permissionRequest(contents, "geolocation", granted => results.push(granted), { requestingUrl: contents.url });
  assert.deepEqual(results, []); assert.equal(dialog.prompts.length, 0);
  h.manager.activate(target.id, "owner", "fixture-window");
  assert.equal(dialog.prompts.length, 1);
  h.manager.activate(other.id, "owner", "fixture-window");
  assert.equal(dialog.prompts[0].options.signal.aborted, true);
  await new Promise(setImmediate);
  assert.deepEqual(results, []); assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
  h.manager.activate(target.id, "owner", "fixture-window");
  assert.equal(dialog.prompts.length, 2);
  dialog.prompts[1].respond({ response: 1 }); await new Promise(setImmediate);
  assert.deepEqual(results, [true]);
  assert.equal(h.session.permissionCheck(contents, "geolocation", "https://example.com", {}), true);
  assert.equal(h.session.permissionCheck(h.views[1].webContents, "geolocation", "https://other.example", {}), false);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
  h.manager.disposeAll();
});

test("guest permission prompts serialize and preserve an explicit policy changed while the native dialog is open", async () => {
  const dialog = permissionDialog(); const h = browserHarness(dialog);
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "serial-permissions", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  h.manager.setBounds({ ...target, x: 0, y: 0, width: 400, height: 400 }); h.manager.activate(target.id, "owner", "fixture-window");
  const contents = h.views[0].webContents; const results = [];
  h.session.permissionRequest(contents, "geolocation", granted => results.push(["location", granted]), { requestingUrl: contents.url });
  h.session.permissionRequest(contents, "media", granted => results.push(["camera", granted]), { requestingUrl: contents.url, mediaTypes: ["video"] });
  assert.equal(dialog.prompts.length, 1);
  dialog.prompts[0].respond({ response: 1 }); await new Promise(setImmediate);
  assert.equal(dialog.prompts.length, 2); assert.deepEqual(results, [["location", true]]);
  h.manager.setSitePolicy({ origin: "https://example.com", category: "camera", setting: "block" });
  assert.equal(dialog.prompts[1].options.signal.aborted, true);
  assert.deepEqual(results, [["location", true], ["camera", false]]);
  dialog.prompts[1].respond({ response: 2 }); await new Promise(setImmediate);
  assert.deepEqual(results, [["location", true], ["camera", false]]);
  assert.equal(h.manager.getSitePolicy().sites[0].settings.camera, "block");
  h.manager.disposeAll();
});

test("one original permission choice settles duplicate queued requests without another prompt", async () => {
  for (const response of [0, 1, 2]) {
    const dialog = permissionDialog(); const h = browserHarness(dialog);
    h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
    const target = { id: "duplicate-permissions", conversation_id: "owner", window_instance_id: "fixture-window" };
    await h.manager.create({ ...target, url: "https://example.com/" });
    h.manager.setBounds({ ...target, x: 0, y: 0, width: 400, height: 400 }); h.manager.activate(target.id, "owner", "fixture-window");
    const contents = h.views[0].webContents; const results = [];
    for (const name of ["first", "second"]) h.session.permissionRequest(contents, "notifications", allowed => results.push([name, allowed]), { requestingUrl: contents.url });
    assert.equal(dialog.prompts.length, 1);
    dialog.prompts[0].respond({ response }); await new Promise(setImmediate);
    assert.deepEqual(results, [["first", response !== 0], ["second", response !== 0]]);
    assert.equal(dialog.prompts.length, 1);
    assert.equal(h.session.permissionCheck(contents, "notifications", "https://example.com", {}), response !== 0);
    if (response === 1) assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
    else assert.equal(h.manager.getSitePolicy().sites[0].settings.notifications, response === 2 ? "allow" : "block");
    h.manager.disposeAll();
    assert.equal(results.length, 2);
  }
});

test("bounded site settings cleanup timestamps prompt choices independently of older categories across restart", async t => {
  const dir = makeTestDirectory(path.join(os.tmpdir(), "mc-site-time-"));
  const browserSettingsPath = path.join(dir, "settings.json");
  const origin = "https://site.example";
  const owner = { id: "doc", conversation_id: "owner", window_instance_id: "fixture-window" };
  let now = Date.now() - 7_200_000;
  const clock = { Date: class extends Date { static now() { return now; } } };
  const h = browserHarness({ async showMessageBox() { return { response: 2 }; } }, clock);
  h.manager.init({ browserSettingsPath });
  t.after(() => h.manager.disposeAll());
  h.manager.setSitePolicy({ origin, category: "camera", setting: "block" });
  h.manager.setBrowserSettings({ origin, permission: "geolocation", allowed: true });
  await h.manager.create({ ...owner, url: origin + "/" }, { manualNavigation: true });
  h.manager.activate(owner.id, owner.conversation_id, owner.window_instance_id);
  h.manager.setBounds({ ...owner, x: 0, y: 0, width: 400, height: 400 });
  now += 7_200_000;
  const contents = h.views[0].webContents;
  assert.equal(await new Promise(resolve => h.session.permissionRequest(contents, "notifications", resolve, { requestingUrl: contents.url })), true);
  const reopened = browserHarness({}, clock);
  reopened.manager.init({ browserSettingsPath });
  t.after(() => reopened.manager.disposeAll());
  assert.deepEqual(structuredClone(reopened.manager.getSitePolicy().sites), [
    { origin, settings: { camera: "block", geolocation: "allow", notifications: "allow" } },
  ]);
  await reopened.manager.clearBrowsingData({ dataTypes: ["siteSettings"], timeRange: "lastHour" });
  assert.deepEqual(structuredClone(reopened.manager.getSitePolicy().sites), [
    { origin, settings: { camera: "block", geolocation: "allow" } },
  ]);
  await reopened.manager.clearBrowsingData({ dataTypes: ["siteSettings"], timeRange: "lastDay" });
  assert.deepEqual(structuredClone(reopened.manager.getSitePolicy().sites), []);
});

test("bounded site settings cleanup revokes only recent document grants even with no persisted site", async t => {
  let now = Date.now() - 7_200_000;
  const h = browserHarness({ async showMessageBox() { return { response: 1 }; } },
    { Date: class extends Date { static now() { return now; } } });
  t.after(() => h.manager.disposeAll());
  const owner = { id: "doc", conversation_id: "owner", window_instance_id: "fixture-window" };
  const origin = "https://site.example";
  await h.manager.create({ ...owner, url: origin + "/" }, { manualNavigation: true });
  h.manager.activate(owner.id, owner.conversation_id, owner.window_instance_id);
  h.manager.setBounds({ ...owner, x: 0, y: 0, width: 400, height: 400 });
  const contents = h.views[0].webContents;
  const allowed = permission => h.session.permissionCheck(contents, permission, origin, {});
  const ask = permission => new Promise(resolve => h.session.permissionRequest(contents, permission, resolve, { requestingUrl: contents.url }));
  assert.equal(await ask("geolocation"), true);
  now += 7_200_000;
  assert.equal(await ask("notifications"), true);
  assert.equal(allowed("geolocation"), true);
  assert.equal(allowed("notifications"), true);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
  await h.manager.clearBrowsingData({ dataTypes: ["siteSettings"], timeRange: "lastHour" });
  assert.equal(allowed("notifications"), false);
  assert.equal(allowed("geolocation"), true);
  await h.manager.clearBrowsingData({ dataTypes: ["siteSettings"], timeRange: "lastDay" });
  assert.equal(allowed("geolocation"), false);
  assert.equal(await ask("notifications"), true);
  h.manager.setSitePolicy({ category: "notifications", setting: "block" });
  h.manager.setSitePolicy({ category: "notifications", setting: "default" });
  assert.equal(allowed("notifications"), false, "resetting the default must not revive an earlier document grant");
});

test("durable site choices settle duplicate prompts across windows and leave other one-time choices alone", async t => {
  for (const decision of ["allow", "block", "allow-once", "dismiss"]) {
    const h = permissionWindows();
    t.after(() => h.manager.disposeAll());
    h.manager.setPermissionPromptMode(101, "inline");
    const results = [];
    for (const page of [h.source, h.target]) {
      await h.manager.create({ ...page, url: "https://example.com/" });
      h.show(page);
      const guest = h.views.at(-1).webContents;
      h.session.permissionRequest(guest, "notifications", value => results.push([page.window_instance_id, value]), { requestingUrl: guest.url });
    }
    const one = h.events.find(event => event.type === "permission-requested");
    const two = h.targetEvents.find(event => event.type === "permission-requested");
    assert.equal(h.manager.respondGuestPermission({ requestId: one.requestId, decision }, 101).handled, true);
    await new Promise(setImmediate);
    const durable = decision === "allow" || decision === "block";
    assert.equal(results.length, durable ? 2 : 1);
    assert.equal(h.manager.respondGuestPermission({ requestId: two.requestId, decision: "dismiss" }, 202).handled, !durable);
    await new Promise(setImmediate);
    assert.deepEqual(results.sort(), [["fixture-window", decision === "allow" || decision === "allow-once"], ["receiver", decision === "allow"]]);
    assert.equal(h.targetEvents.filter(event => event.type === "permission-resolved").length, 1);
  }
});

test("a global site block settles visible and hidden original callbacks and cancels stale presentation", async () => {
  const dialog = permissionDialog(); const h = browserHarness(dialog);
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const first = { id: "visible-policy", conversation_id: "first-owner", window_instance_id: "fixture-window" };
  const second = { id: "hidden-policy", conversation_id: "second-owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...first, url: "https://first.example/" });
  await h.manager.create({ ...second, url: "https://second.example/" });
  h.manager.setBounds({ ...first, x: 0, y: 0, width: 400, height: 400 }); h.manager.activate(first.id, first.conversation_id, "fixture-window");
  const results = [];
  for (const [index, view] of h.views.entries()) h.session.permissionRequest(view.webContents, "notifications", value => results.push([index, value]), { requestingUrl: view.webContents.url });
  assert.equal(dialog.prompts.length, 1);
  h.manager.setSitePolicy({ category: "notifications", setting: "block" });
  assert.deepEqual(results, [[0, false], [1, false]]);
  assert.equal(dialog.prompts[0].options.signal.aborted, true);
  dialog.prompts[0].respond({ response: 2 }); await new Promise(setImmediate);
  assert.deepEqual(results, [[0, false], [1, false]]);
  assert.equal(h.manager.getSitePolicy().defaults.notifications, "block");
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
  h.manager.activate(second.id, second.conversation_id, "fixture-window");
  assert.equal(dialog.prompts.length, 1);
  h.manager.disposeAll();
});

test("saved site grants resolve hidden pending requests for only their original origin", async () => {
  const dialog = permissionDialog(); const h = browserHarness(dialog);
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  for (const [id, origin] of [["first", "https://first.example"], ["second", "https://second.example"]])
    await h.manager.create({ id, conversation_id: id, window_instance_id: "fixture-window", url: origin });
  const results = [];
  for (const [index, view] of h.views.entries()) h.session.permissionRequest(view.webContents, "geolocation", value => results.push([index, value]), { requestingUrl: view.webContents.url });
  h.manager.setBrowserSettings({ origin: "https://first.example", permission: "geolocation", allowed: true });
  assert.deepEqual(results, [[0, true]]);
  assert.equal(dialog.prompts.length, 0);
  h.manager.disposeAll();
  assert.deepEqual(results, [[0, true], [1, false]]);
});

test("mixed media requests retain the original combined decision until all grants or one block exist", async () => {
  const dialog = permissionDialog(); const h = browserHarness(dialog);
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "mixed-media", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  const contents = h.views[0].webContents; const results = [];
  h.session.permissionRequest(contents, "media", value => results.push(value), { requestingUrl: contents.url, mediaTypes: ["video", "audio"] });
  h.manager.setSitePolicy({ origin: "https://example.com", category: "camera", setting: "allow" });
  assert.deepEqual(results, []);
  h.manager.setSitePolicy({ origin: "https://example.com", category: "microphone", setting: "block" });
  assert.deepEqual(results, [false]);
  assert.equal(dialog.prompts.length, 0);
  h.manager.disposeAll();
  assert.deepEqual(results, [false]);
});

test("resetting one site category and the whole site revokes actual temporary document grants", async () => {
  const dialog = permissionDialog(); const h = browserHarness(dialog);
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "reset-one-time", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  h.manager.setBounds({ ...target, x: 0, y: 0, width: 400, height: 400 }); h.manager.activate(target.id, "owner", "fixture-window");
  const contents = h.views[0].webContents;
  const first = new Promise(resolve => h.session.permissionRequest(contents, "media", resolve, { requestingUrl: contents.url, mediaTypes: ["video", "audio"] }));
  dialog.prompts[0].respond({ response: 1 }); assert.equal(await first, true); await new Promise(setImmediate);
  h.manager.setSitePolicy({ origin: "https://example.com", category: "camera", setting: "default" });
  assert.equal(h.session.permissionCheck(contents, "media", "https://example.com", { mediaType: "video" }), false);
  assert.equal(h.session.permissionCheck(contents, "media", "https://example.com", { mediaType: "audio" }), true);
  h.manager.removeSitePermissions({ origin: "https://example.com" });
  assert.equal(h.session.permissionCheck(contents, "media", "https://example.com", { mediaType: "audio" }), false);
  const next = new Promise(resolve => h.session.permissionRequest(contents, "media", resolve, { requestingUrl: contents.url, mediaTypes: ["audio"] }));
  assert.equal(dialog.prompts.length, 2);
  dialog.prompts[1].respond({ response: 0 }); assert.equal(await next, false);
  h.manager.disposeAll();
});

test("navigation, close and renderer exit settle only their original guest permission callbacks exactly once", async () => {
  for (const lifecycle of ["navigation", "close", "renderer-exit"]) {
    const dialog = permissionDialog(); const h = browserHarness(dialog);
    h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
    const target = { id: "retired-permission", conversation_id: "owner", window_instance_id: "fixture-window" };
    await h.manager.create({ ...target, url: "https://example.com/" });
    const contents = h.views[0].webContents; const results = [];
    h.session.permissionRequest(contents, "geolocation", granted => results.push(granted), { requestingUrl: contents.url });
    if (lifecycle === "navigation") contents.emit("did-navigate", {}, "https://example.com/next");
    else if (lifecycle === "close") h.manager.close(target);
    else contents.emit("render-process-gone", {}, { reason: "crashed" });
    assert.deepEqual(results, [false]); assert.equal(dialog.prompts.length, 0);
    h.manager.disposeAll(); await new Promise(setImmediate);
    assert.deepEqual(results, [false]); assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
  }
});

test("native child windows adopt Chromium's original contents without replaying the destination or crossing owners", async () => {
  const h = browserHarness(); h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "opener", conversation_id: "original-owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  const contents = h.views[0].webContents;
  const postBody = { contentType: "application/x-www-form-urlencoded", data: [{ type: "rawData", bytes: Buffer.from("form=original") }] };
  contents.emit("before-mouse-event", {}, { type: "mouseDown" });
  const result = contents.windowOpenHandler({ url: "https://destination.example/submit", postBody });
  assert.equal(result.action, "allow"); assert.equal(typeof result.createWindow, "function");
  assert.equal(result.outlivesOpener, true);
  const preferences = result.overrideBrowserWindowOptions.webPreferences;
  assert.equal(preferences.preload, path.join(desktopRoot, "browser-password-preload.js"));
  assert.equal(preferences.nodeIntegration, false); assert.equal(preferences.contextIsolation, true);
  assert.equal(preferences.sandbox, true); assert.equal(preferences.partition, "persist:minicode-browser");
  const originalChild = h.createNativeContents();
  const child = result.createWindow({ webContents: originalChild, webPreferences: { openerId: contents.id, nodeIntegration: true, contextIsolation: false } });
  assert.equal(child, originalChild); assert.equal(child, h.views[1].webContents); assert.equal(child.loadCalls.length, 0);
  assert.equal(h.views[1].webPreferences.openerId, contents.id);
  assert.equal(h.views[1].webPreferences.nodeIntegration, false); assert.equal(h.views[1].webPreferences.contextIsolation, true);
  assert.equal(h.views[1].webPreferences.sandbox, true);
  assert.equal(h.manager.listTargets("original-owner", "fixture-window").length, 2);
  assert.equal(h.manager.listTargets("another-owner", "fixture-window").length, 0);
  const published = h.events.at(-1);
  assert.equal(published.conversationId, "original-owner"); assert.equal(published.type, "page");
  assert.equal(published.url, "https://destination.example/submit");
  assert.equal(published.active, true); assert.equal(published.insertToRightOfTabId, target.id);
  assert.equal(JSON.stringify(h.events).includes("form=original"), false);
  assert.equal(contents.windowOpenHandler({ url: "file:///C:/private" }).action, "deny");
  h.manager.disposeAll();
});

test("OpenURLFromTab starts a missing guest exactly once with its original referrer, POST bytes and multipart boundary", async () => {
  const h = browserHarness(); h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "native-source", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://source.example/original" });
  h.manager.activate(target.id, "owner", "fixture-window");
  const source = h.views[0].webContents;
  const referrer = { url: source.getURL(), policy: "strict-origin-when-cross-origin" };
  for (const postBody of [undefined,
    { contentType: "application/x-www-form-urlencoded", data: [{ type: "rawData", bytes: Buffer.from("original=native+value") }] },
    { contentType: "multipart/form-data", boundary: "----OriginalBoundary", data: [
      { type: "rawData", bytes: Buffer.from("------OriginalBoundary\r\nContent-Disposition: form-data; name=original\r\n\r\nnative value\r\n") },
      { type: "file", filePath: "original-upload.txt", offset: 3, length: 11, modificationTime: 17 },
    ] },
  ]) {
    const destination = "https://destination.example/original";
    source.emit("before-mouse-event", {}, { type: "mouseDown" });
    const result = source.windowOpenHandler({ url: destination, disposition: "background-tab", referrer, postBody });
    assert.equal(result.outlivesOpener, true);
    const child = result.createWindow({ webContents: undefined, webPreferences: result.overrideBrowserWindowOptions.webPreferences });
    assert.deepEqual(child.loadCalls, [destination]);
    assert.equal(child.loadOptions.length, 1); assert.equal(child.loadOptions[0].httpReferrer, referrer);
    if (postBody) {
      assert.equal(child.loadOptions[0].postData, postBody.data);
      assert.equal(child.loadOptions[0].extraHeaders, `content-type: ${postBody.contentType}${postBody.boundary ? `; boundary=${postBody.boundary}` : ""}`);
    } else {
      assert.equal("postData" in child.loadOptions[0], false); assert.equal("extraHeaders" in child.loadOptions[0], false);
    }
    assert.equal("openerId" in h.views.at(-1).webPreferences, false, "the browser-created page does not invent an opener");
    const published = h.events.at(-1);
    assert.equal(published.active, false); assert.equal(published.insertToRightOfTabId, target.id);
    assert.equal(h.manager.listTargets("owner", "fixture-window").find(page => page.active).id, target.id);
  }
  assert.equal(JSON.stringify(h.events).includes("original=native+value"), false);
  h.manager.disposeAll();
});

test("a browser-created child keeps native navigation failure observable and closing its source preserves the child", async () => {
  const failure = new Error("ERR_NAME_NOT_RESOLVED: original browser-created destination");
  const h = browserHarness({}, { loadURL: contents => { if (contents.id > 1) throw failure; } });
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "source", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://source.example/" });
  h.views[0].webContents.emit("before-mouse-event", {}, { type: "mouseDown" });
  const child = h.views[0].webContents.windowOpenHandler({ url: "https://destination.example/", disposition: "background-tab",
    referrer: { url: "https://source.example/", policy: "default" } }).createWindow({ webContents: undefined, webPreferences: {} });
  child.emit("did-fail-load", {}, -105, failure.message, "https://destination.example/", true);
  await new Promise(setImmediate);
  assert.equal(h.events.at(-1).type, "error"); assert.equal(h.events.at(-1).error, failure.message);
  assert.ok(h.logs.some(line => line.includes(failure.message)));
  h.manager.close(target);
  assert.equal(child.isDestroyed(), false);
  assert.equal(h.manager.listTargets("owner", "fixture-window").length, 1);
  h.manager.disposeAll();
});

test("an adopted native child continues its original POST with its exact inherited private origin grant", async () => {
  let respond;
  const h = browserHarness({ showMessageBox: () => new Promise(resolve => { respond = resolve; }) });
  const url = "http://127.0.0.1:3031/";
  await h.manager.create({ id: "private-opener", conversation_id: "owner", window_instance_id: "fixture-window", url }, {
    navigationAuthorization: { kind: "owned_preview", url, conversation_id: "owner" },
  });
  const parent = h.views[0].webContents;
  const originalChild = h.createNativeContents();
  parent.emit("before-mouse-event", {}, { type: "mouseDown" });
  const child = parent.windowOpenHandler({ url: new URL("/submit", url).href }).createWindow({ webContents: originalChild, webPreferences: {} });
  const results = [];
  h.beforeRequest({ id: 21, webContentsId: originalChild.id, resourceType: "mainFrame", method: "POST", url: new URL("/submit", url).href }, result => results.push(result));
  await new Promise(setImmediate);
  assert.equal(child, originalChild);
  assert.deepEqual(structuredClone(results), [{ cancel: false }]);
  assert.equal(respond, undefined, "the already approved exact origin does not ask again");
  assert.deepEqual(child.loadCalls, []);
  h.beforeRequest({ id: 22, webContentsId: originalChild.id, resourceType: "mainFrame", method: "POST", url: "http://127.0.0.1:3032/submit" }, result => results.push(result));
  await new Promise(setImmediate);
  assert.equal(typeof respond, "function"); assert.equal(results.length, 1);
  respond({ response: 1 }); await new Promise(setImmediate);
  assert.deepEqual(structuredClone(results), [{ cancel: false }, { cancel: false }]);
  assert.deepEqual(child.loadCalls, []);
  h.manager.disposeAll();
});

test("private-network approval continues the original main-frame transaction and rejects a closed owner", async () => {
  for (const finish of ["allow", "cancel", "close"]) {
    let respond; const h = browserHarness({ showMessageBox: () => new Promise(resolve => { respond = resolve; }) });
    h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
    const target = { id: "private-form", conversation_id: "owner", window_instance_id: "fixture-window" };
    await h.manager.create({ ...target, url: "https://example.com/" });
    const contents = h.views[0].webContents;
    let blocked = false;
    contents.emit("will-navigate", { url: "http://127.0.0.1/submit", isMainFrame: true, preventDefault() { blocked = true; } });
    assert.equal(blocked, false);
    const results = [];
    h.beforeRequest({ id: 19, webContentsId: contents.id, resourceType: "mainFrame", method: "POST", url: "http://127.0.0.1/submit" }, decision => results.push(decision));
    await new Promise(setImmediate); assert.equal(typeof respond, "function"); assert.deepEqual(results, []);
    if (finish === "close") h.manager.close(target);
    respond({ response: finish === "cancel" ? 0 : 1 }); await new Promise(setImmediate);
    assert.deepEqual(structuredClone(results), [{ cancel: finish !== "allow" }]);
    assert.deepEqual(contents.loadCalls, ["https://example.com/"]);
    h.manager.disposeAll();
  }
});

test("legacy media grants migrate to independent camera and microphone consumers without losing the user's grant", async () => {
  const h = browserHarness(); h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  await h.manager.create({ id: "media", conversation_id: "owner", window_instance_id: "fixture-window", url: "https://example.com/" });
  const contents = h.views[0].webContents;
  h.manager.setBrowserSettings({ origin: "https://example.com", permission: "media", allowed: true });
  assert.equal(h.session.permissionCheck(contents, "media", "https://example.com", { mediaType: "video" }), true);
  assert.equal(h.session.permissionCheck(contents, "media", "https://example.com", { mediaType: "audio" }), true);
  h.manager.setSitePolicy({ origin: "https://example.com", category: "microphone", setting: "block" });
  assert.equal(h.session.permissionCheck(contents, "media", "https://example.com", { mediaType: "video" }), true);
  assert.equal(h.session.permissionCheck(contents, "media", "https://example.com", { mediaTypes: ["audio", "video"] }), false);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites[0].settings), { camera: "allow", microphone: "block" });
  assert.throws(() => h.manager.setSitePolicy({ category: "camera", setting: "allow" }), /individual website/);
  assert.throws(() => h.manager.setSitePolicy({ category: "unknownCategory", setting: "block" }), /Unsupported/);
});

test("content policies change the actual image request, audio and protected-content consumers", async () => {
  const h = browserHarness(); h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  await h.manager.create({ id: "content", conversation_id: "owner", window_instance_id: "fixture-window", url: "https://example.com/" });
  const contents = h.views[0].webContents;
  h.manager.setSitePolicy({ category: "images", setting: "block" });
  let result;
  h.beforeRequest({ webContentsId: contents.id, resourceType: "image", url: "https://images.example.net/picture.png" }, value => { result = value; });
  assert.equal(result.cancel, true);
  h.manager.setSitePolicy({ origin: "https://example.com", category: "images", setting: "allow" });
  h.beforeRequest({ webContentsId: contents.id, resourceType: "image", url: "https://images.example.net/picture.png" }, value => { result = value; });
  assert.equal(result.cancel, false);
  h.manager.setSitePolicy({ origin: "https://example.com", category: "sound", setting: "block" }); assert.equal(contents.audioMuted, true);
  h.manager.setSitePolicy({ origin: "https://example.com", category: "sound", setting: "default" }); assert.equal(contents.audioMuted, false);
  h.manager.setSitePolicy({ category: "mediaKeySystem", setting: "block" });
  assert.equal(h.session.permissionCheck(contents, "mediaKeySystem", "https://example.com", {}), false);
  h.manager.setSitePolicy({ origin: "https://example.com", category: "javascript", setting: "block" });
  h.headersReceived({ webContentsId: contents.id, resourceType: "mainFrame", url: "https://example.com/", responseHeaders: { "Content-Security-Policy": ["default-src https:"] } }, value => { result = value; });
  assert.deepEqual([...result.responseHeaders["Content-Security-Policy"]], ["default-src https:", "script-src 'none'"]);
});

test("content policies scope subFrame CSP and image blocking to the outermost mainFrame across origins and redirects", async () => {
  const h = browserHarness();
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const originA = "http://site-a.example:8101";
  const originB = "http://site-b.example:8102";
  await h.manager.create({ id: "frame-scope", conversation_id: "owner", window_instance_id: "fixture-window", url: `${originA}/parent` });
  const contents = h.views[0].webContents;

  // Direction 1: A blocks javascript & images while B is explicitly allowed.
  h.manager.setSitePolicy({ origin: originA, category: "javascript", setting: "block" });
  h.manager.setSitePolicy({ origin: originA, category: "images", setting: "block" });
  h.manager.setSitePolicy({ origin: originB, category: "javascript", setting: "allow" });
  h.manager.setSitePolicy({ origin: originB, category: "images", setting: "allow" });

  let result;
  h.headersReceived({
    webContentsId: contents.id,
    resourceType: "mainFrame",
    url: `${originA}/parent`,
    responseHeaders: { "Content-Security-Policy": ["object-src 'none'"] },
  }, (value) => { result = value; });
  assert.deepEqual([...result.responseHeaders["Content-Security-Policy"]], ["object-src 'none'", "script-src 'none'; img-src 'none'"]);

  // Direct subFrame B (with outermost frame token pointing at A) AND 302-redirected subFrame B (without details.frame) must follow A.
  h.headersReceived({
    webContentsId: contents.id,
    resourceType: "subFrame",
    url: `${originB}/child`,
    frame: { top: { url: `${originA}/parent` } },
    responseHeaders: { "content-security-policy": ["frame-ancestors *"] },
  }, (value) => { result = value; });
  assert.deepEqual([...result.responseHeaders["content-security-policy"]], ["frame-ancestors *", "script-src 'none'; img-src 'none'"]);

  h.headersReceived({
    webContentsId: contents.id,
    resourceType: "subFrame",
    url: `${originB}/child-after-302`,
    responseHeaders: {},
  }, (value) => { result = value; });
  assert.deepEqual([...result.responseHeaders["Content-Security-Policy"]], ["script-src 'none'; img-src 'none'"]);

  // HTTP image inside subFrame B must also be blocked when A blocks images.
  h.beforeRequest({
    webContentsId: contents.id,
    resourceType: "image",
    url: `${originB}/pixel.png`,
    frame: { top: { url: `${originA}/parent` } },
  }, (value) => { result = value; });
  assert.equal(result.cancel, true);

  // Top-level 302 redirect from A (blocked) to B (allowed): mainFrame B resolves to B's own allowed origin.
  h.headersReceived({
    webContentsId: contents.id,
    resourceType: "mainFrame",
    url: `${originB}/landed`,
    responseHeaders: { "Content-Security-Policy": ["default-src 'self'"] },
  }, (value) => { result = value; });
  assert.deepEqual(structuredClone(result), {});

  // Direction 2: Top-level B (allowed) embeds subFrame A (blocked) -> B's outermost scope governs subFrame A.
  await contents.loadURL(`${originB}/host`);
  h.headersReceived({
    webContentsId: contents.id,
    resourceType: "subFrame",
    url: `${originA}/embedded`,
    frame: { top: { url: `${originB}/host` } },
    responseHeaders: { "Content-Security-Policy": ["default-src 'self'"] },
  }, (value) => { result = value; });
  assert.deepEqual(structuredClone(result), {});

  h.beforeRequest({
    webContentsId: contents.id,
    resourceType: "image",
    url: `${originA}/banner.png`,
    frame: { top: { url: `${originB}/host` } },
  }, (value) => { result = value; });
  assert.equal(result.cancel, false);
});

test("one-time permissions remain document-scoped and a stale prompt cannot persist a grant after navigation", async () => {
  let respond;
  const h = browserHarness({ showMessageBox: async () => new Promise(resolve => { respond = resolve; }) });
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "permission-prompt", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  h.manager.setBounds({ ...target, x: 0, y: 0, width: 400, height: 400 }); h.manager.activate(target.id, "owner", "fixture-window");
  const contents = h.views[0].webContents;
  const requested = new Promise(resolve => h.session.permissionRequest(contents, "geolocation", resolve, { requestingUrl: contents.url }));
  respond({ response: 1 }); assert.equal(await requested, true);
  assert.equal(h.session.permissionCheck(contents, "geolocation", "https://example.com", {}), true);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
  contents.emit("did-navigate", {}, "https://example.com/next");
  assert.equal(h.session.permissionCheck(contents, "geolocation", "https://example.com", {}), false);
  const stale = new Promise(resolve => h.session.permissionRequest(contents, "geolocation", resolve, { requestingUrl: contents.url }));
  contents.emit("did-navigate", {}, "https://example.com/later"); respond({ response: 2 });
  assert.equal(await stale, false);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
});

test("USB chooser grants only the selected real device and removal revokes future permission checks", async () => {
  const h = browserHarness({ showMessageBox: async () => ({ response: 0 }) });
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "usb", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  h.manager.setBounds({ ...target, x: 0, y: 0, width: 400, height: 400 }); h.manager.activate(target.id, "owner", "fixture-window");
  const contents = h.views[0].webContents;
  const device = { deviceId: "native-device", vendorId: 123, productId: 456, serialNumber: "fixture-serial", productName: "Fixture device" };
  const selected = await new Promise(resolve => h.session.listeners.get("select-usb-device")({ preventDefault() {} }, { frame: contents.mainFrame, deviceList: [device] }, resolve));
  assert.equal(selected, "native-device");
  assert.equal(h.session.devicePermission({ deviceType: "usb", origin: "https://example.com", device }), true);
  assert.equal(h.session.devicePermission({ deviceType: "usb", origin: "https://other.example.com", device }), false);
  const metadata = h.manager.getSitePolicy().devices[0];
  assert.deepEqual(Object.keys(metadata).sort(), ["id", "name", "origin"]);
  h.manager.removeSiteDevice({ id: metadata.id });
  assert.equal(h.session.devicePermission({ deviceType: "usb", origin: "https://example.com", device }), false);
});

function simulateUsbSelection(h, frame, deviceList) {
  const results = [];
  let prevented = false;
  const choose = h.session.listeners.get("select-usb-device");
  choose({ preventDefault() { prevented = true; } }, { frame, deviceList }, id => results.push(id));
  assert.equal(prevented, true);
  return results;
}

test("USB choices expire once when a view, frame, or site decision changes", async t => {
  const origin = "https://example.com";
  const device = { deviceId: "fixture-device", vendorId: 123, productId: 456, serialNumber: "fixture-serial" };
  for (const change of ["hidden", "transfer", "owner", "main-frame", "subframe", "block", "reset", "clear", "profile", "close"]) {
    let answer, signal;
    const h = permissionWindows({ showMessageBox: (_owner, options) => new Promise(resolve => {
      signal = options.signal;
      answer = resolve;
    }) });
    t.after(() => h.manager.disposeAll());
    await h.manager.create({ ...h.source, url: origin + "/" });
    h.show(h.source);
    const contents = h.views[0].webContents;
    const frame = change === "subframe" ? { ...contents.mainFrame, parent: contents.mainFrame } : contents.mainFrame;
    const results = simulateUsbSelection(h, frame, [device]);
    assert.equal(typeof answer, "function", change);
    assert.deepEqual(results, []);
    switch (change) {
      case "hidden":
        h.manager.setBounds({ ...h.source, x: 0, y: 0, width: 0, height: 0 });
        h.show(h.source);
        break;
      case "transfer": h.move(); break;
      case "owner": h.manager.transferOwner(h.source.conversation_id, "created", h.source.window_instance_id); break;
      case "main-frame":
      case "subframe": contents.emit("did-start-navigation", { frame, url: frame.url, isMainFrame: change === "main-frame" }); break;
      case "block":
        h.manager.setSitePolicy({ category: "usb", origin, setting: "block" });
        h.manager.setSitePolicy({ category: "usb", origin, setting: "default" });
        break;
      case "reset": h.manager.removeSitePermissions({ origin }); break;
      case "clear": await h.manager.clearBrowsingData({ dataTypes: ["siteSettings"], timeRange: "allTime" }); break;
      case "profile":
        h.manager.init({ browserSettingsPath: path.join(makeTestDirectory(path.join(os.tmpdir(), "mc-device-profile-")), "settings.json") });
        break;
      case "close": h.manager.close(h.source); break;
    }
    assert.equal(signal?.aborted, true, change);
    assert.deepEqual(results, [""], change);
    answer({ response: 0 });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(results, [""], change);
    assert.equal(h.session.devicePermission({ deviceType: "usb", origin, device }), false);
    assert.equal(h.manager.getSitePolicy().devices.length, 0);
  }
});

test("USB chooser refuses empty, detached, replaced and cancelled selections and permits a fresh session choice", async t => {
  let answer;
  const h = permissionWindows({ showMessageBox: () => new Promise(resolve => { answer = resolve; }) });
  t.after(() => h.manager.disposeAll());
  const origin = "https://example.com";
  await h.manager.create({ ...h.source, url: origin + "/" });
  h.show(h.source);
  const frame = h.views[0].webContents.mainFrame;
  const device = { deviceId: "fixture-device", vendorId: 123, productId: 456, productName: "Synthetic device" };
  assert.deepEqual(simulateUsbSelection(h, frame, []), [""]);
  assert.deepEqual(simulateUsbSelection(h, { ...frame, detached: true }, [device]), [""]);
  assert.equal(answer, undefined);
  const list = [device];
  const changed = simulateUsbSelection(h, frame, list);
  list[0] = { ...device, deviceId: "replacement" };
  answer({ response: 0 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(changed, [""]);
  const cancelled = simulateUsbSelection(h, frame, [device]);
  assert.deepEqual(simulateUsbSelection(h, frame, [device]), [""]);
  answer({ response: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cancelled, [""]);
  assert.equal(h.manager.getSitePolicy().devices.length, 0);

  const granted = simulateUsbSelection(h, frame, [device]);
  h.manager.setSitePolicy({ origin: "https://other.example.com", category: "usb", setting: "block" });
  answer({ response: 0 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(granted, [device.deviceId]);
  assert.equal(h.session.devicePermission({ deviceType: "usb", origin, device }), true);
  const removed = simulateUsbSelection(h, frame, [device]);
  h.manager.removeSiteDevice({ id: h.manager.getSitePolicy().devices[0].id });
  answer({ response: 0 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(removed, [""]);
  assert.equal(h.session.devicePermission({ deviceType: "usb", origin, device }), false);
});

test("opening clear data and cancelling a first password save never unlock an empty browser profile", async t => {
  const dir = makeTestDirectory(path.join(os.tmpdir(), "mc-no-keychain-"));
  const filePath = path.join(dir, "personal.enc");
  let probes = 0, prompts = 0, response = 0;
  const personal = require("../../browser-personal-data").createBrowserPersonalData({
    filePath, safeStorage: {
      isEncryptionAvailable() { probes++; return false; },
      encryptString() { assert.fail("access denied"); },
      decryptString() { assert.fail("there is no store to decrypt"); },
    },
  });
  const h = browserHarness({ async showMessageBox() { prompts++; return { response }; } });
  t.after(() => h.manager.disposeAll());
  h.manager.init({ browserPersonalData: personal, lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  assert.equal((await h.manager.getBrowsingDataSummary("lastHour")).capabilities.formData, true);
  await h.manager.clearBrowsingData({ dataTypes: ["formData"], timeRange: "allTime" });
  assert.equal(probes, 0);
  const target = { id: "login", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/login" });
  h.manager.setBounds({ ...target, x: 0, y: 0, width: 400, height: 400 });
  h.manager.activate(target.id, target.conversation_id, target.window_instance_id);
  const contents = h.views[0].webContents;
  const submit = () => h.manager.handlePasswordSubmission({ sender: contents, senderFrame: contents.mainFrame }, {
    origin: "https://example.com", documentUrl: contents.url, username: "fixture", password: "fixture-only",
  });
  assert.equal(await submit(), false);
  assert.equal(prompts, 1);
  assert.equal(probes, 0);
  response = 1;
  assert.equal(await submit(), false, "explicit Save still needs authorization from the system");
  assert.equal(prompts, 2);
  assert.equal((await h.manager.getBrowsingDataSummary("lastHour")).capabilities.formData, false);
  assert.equal(probes, 1);
  assert.equal(fs.existsSync(filePath), false);
});

test("a late password confirmation belongs only to the original visible tab and window", async t => {
  let probes = 0;
  const prompts = [];
  const { store } = personalDataFixture(t, { isEncryptionAvailable() { probes++; return true; } });
  const h = permissionWindows({ showMessageBox: (owner, options) => new Promise(resolve => {
    prompts.push({ owner: owner.webContents.id, options, respond: resolve });
  }) });
  t.after(() => h.manager.disposeAll());
  h.manager.init({ browserPersonalData: store });
  await h.manager.create({ ...h.source, url: "https://example.com/login" });
  h.show(h.source);
  const contents = h.views[0].webContents;
  const payload = { origin: "https://example.com", documentUrl: contents.url, username: "fixture", password: "old-owner-value" };
  const submit = password => h.manager.handlePasswordSubmission({ sender: contents, senderFrame: contents.mainFrame }, { ...payload, password });
  contents.mainFrame.detached = true;
  assert.equal(await submit(payload.password), false);
  contents.mainFrame.detached = false;
  assert.equal(await h.manager.handlePasswordSubmission({ sender: { id: contents.id }, senderFrame: contents.mainFrame }, payload), false);
  assert.equal(prompts.length, 0);
  const hidden = submit(payload.password);
  assert.equal(await submit("duplicate"), false);
  assert.equal(prompts.length, 1);
  h.manager.setBounds({ ...h.source, x: 0, y: 0, width: 0, height: 0 });
  h.show(h.source);
  prompts[0].respond({ response: 1 });
  assert.equal(await hidden, false);
  const moving = submit(payload.password);
  assert.equal(h.move().awaitingHandoff, true);
  assert.equal((await h.manager.create({ ...h.target, url: contents.url })).reusedTransferredView, true);
  h.show(h.target);
  const current = submit("current-owner-value");
  assert.deepEqual(prompts.map(item => item.owner), [101, 101, 202]);
  prompts[1].respond({ response: 1 });
  assert.equal(await moving, false);
  assert.equal(await submit("duplicate"), false);
  assert.equal(probes, 0);
  prompts[2].respond({ response: 1 });
  assert.equal(await current, true);
  assert.equal(probes, 1);
  const { items } = store.listPasswords();
  assert.equal(items.length, 1);
  assert.equal(store.getPassword(items[0]).password, "current-owner-value");
});

test("trusted guest password submissions require an owner Save or Update and never expose password values in the prompt", async t => {
  const prompts = []; let response = 0;
  const h = browserHarness({ showMessageBox: async (_owner, options) => { prompts.push(options); return { response }; } });
  t.after(() => h.manager.disposeAll());
  const { store: repository } = personalDataFixture(t);
  const saved = () => repository.listPasswords().items.map(item => repository.getPassword(item));
  h.manager.init({ browserPersonalData: repository, lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "login", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/login" });
  h.manager.setBounds({ ...target, x: 0, y: 0, width: 400, height: 400 }); h.manager.activate(target.id, "owner", "fixture-window");
  const contents = h.views[0].webContents; const event = { sender: contents, senderFrame: contents.mainFrame };
  const submission = { origin: "https://example.com", documentUrl: "https://example.com/login", username: "fixture-user", password: "first-secret" };
  assert.equal(await h.manager.handlePasswordSubmission({ ...event, senderFrame: { url: contents.url } }, submission), false);
  assert.equal(await h.manager.handlePasswordSubmission(event, submission), false); assert.equal(saved().length, 0);
  response = 1;
  assert.equal(await h.manager.handlePasswordSubmission(event, submission), true);
  assert.equal(prompts.at(-1).message, "Save password?"); assert.equal(JSON.stringify(prompts).includes(submission.password), false);
  assert.equal(await h.manager.handlePasswordSubmission(event, submission), false); assert.equal(prompts.length, 2);
  assert.equal(await h.manager.handlePasswordSubmission(event, { ...submission, password: "updated-secret" }), true);
  assert.equal(prompts.at(-1).message, "Update password?"); assert.equal(saved()[0].password, "updated-secret");
  assert.equal(await h.manager.handlePasswordSubmission(event, { ...submission, username: "", oldPassword: "updated-secret", password: "replacement-secret" }), true);
  assert.equal(saved()[0].username, "fixture-user"); assert.equal(saved()[0].password, "replacement-secret");
  assert.equal(JSON.stringify(prompts).includes("updated-secret"), false);
});

test("page menu commands preserve native target ownership, find results and keyboard requests", async () => {
  const { manager, views, events } = browserHarness();
  manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "page-actions", conversation_id: "page-owner", window_instance_id: "fixture-window" };
  await manager.create({ ...target, url: "https://example.com/" });
  const contents = views[0].webContents;
  assert.equal((await manager.runPageCommand({ ...target, action: "zoom", zoomFactor: 1.25 })).zoomFactor, 1.25);
  assert.equal(events.at(-1).showBanner, undefined);
  await manager.runPageCommand({ ...target, action: "zoom", zoomFactor: 3.75, showBanner: false });
  assert.equal(events.at(-1).type, "zoom-changed");
  assert.equal(events.at(-1).zoomPercent, 375);
  assert.equal(events.at(-1).showBanner, false);
  const found = await manager.runPageCommand({ ...target, action: "find", text: "example", forward: false, findNext: true });
  assert.equal(found.requestId, 1);
  assert.deepEqual(structuredClone(contents.findRequests[0]), { text: "example", options: { forward: false, findNext: true } });
  contents.emit("found-in-page", {}, { requestId: 1, matches: 3, activeMatchOrdinal: 2, finalUpdate: true });
  assert.equal(events.at(-1).type, "find-result");
  assert.equal(events.at(-1).conversationId, "page-owner");
  assert.equal(events.at(-1).findResult.matches, 3);
  await manager.runPageCommand({ ...target, action: "find", text: "" });
  assert.equal(contents.findStopped, "clearSelection");
  let prevented = 0;
  contents.emit("before-input-event", { preventDefault() { prevented++; } }, { key: "f", type: "keyDown", control: true });
  assert.equal(events.at(-1).type, "find-request");
  contents.emit("before-input-event", { preventDefault() { prevented++; } }, { key: "p", type: "keyDown", control: true });
  assert.equal(events.at(-1).type, "print-request");
  assert.equal(prevented, 2);
  assert.equal((await manager.runPageCommand({ ...target, action: "print" })).success, true);
  await assert.rejects(manager.runPageCommand({ ...target, conversation_id: "other-owner", action: "zoom" }), /another conversation/);
  const site = await manager.runPageCommand({ ...target, action: "site-info" });
  assert.equal(site.origin, "https://example.com"); assert.equal(site.secure, true); assert.equal(site.cookieCount, 2);
});

test("application-menu page commands require the presented owner and use Source zoom and reload semantics", async () => {
  const { manager, views, events, ownerWindow } = browserHarness();
  const changed = [];
  manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }], onMenuStateChanged: window => changed.push(window) });
  const target = { id: "menu-page", conversation_id: "menu-owner", window_instance_id: "fixture-window" };
  await manager.create({ ...target, url: "https://example.com/" });
  const contents = views[0].webContents;
  manager.activate(target.id, target.conversation_id, target.window_instance_id);
  assert.equal(manager.canReloadVisiblePage(ownerWindow, contents), false);
  assert.equal(manager.runMenuCommand(ownerWindow, contents, "open-find"), false);
  const countBeforeBounds = events.filter(event => event.type === "pointer-down").length;
  contents.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(events.filter(event => event.type === "pointer-down").length, countBeforeBounds);
  manager.setBounds({ ...target, x: 50, y: 100, width: 800, height: 600 });
  contents.emit("before-mouse-event", {}, { type: "mouseUp" });
  assert.equal(events.filter(event => event.type === "pointer-down").length, countBeforeBounds);
  contents.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(events.at(-1).type, "pointer-down");
  assert.equal(events.at(-1).id, target.id);
  assert.equal(events.at(-1).conversationId, target.conversation_id);
  assert.equal(manager.canReloadVisiblePage(ownerWindow, contents), true);
  assert.equal(manager.canReloadVisiblePage({}, contents), false);
  assert.equal(changed.length, 1);
  manager.setBounds({ ...target, x: 50, y: 100, width: 700, height: 600 });
  assert.equal(changed.length, 1);
  assert.equal(manager.runMenuCommand({}, contents, "open-find"), false);
  assert.equal(manager.runMenuCommand(ownerWindow, { id: 7000 }, "open-find"), false);
  manager.runMenuCommand(ownerWindow, contents, "open-find");
  assert.equal(events.at(-1).type, "find-request");
  manager.runMenuCommand(ownerWindow, contents, "find-next");
  assert.equal(events.at(-1).findDirection, "next");
  manager.runMenuCommand(ownerWindow, contents, "find-previous");
  assert.equal(events.at(-1).findDirection, "previous");
  assert.equal(events.at(-1).conversationId, target.conversation_id);
  contents.zoomFactor = 1.17;
  manager.runMenuCommand(ownerWindow, contents, "zoom-in");
  assert.equal(contents.zoomFactor, 1.25);
  assert.equal(events.at(-1).zoomFactor, 1.25);
  manager.runMenuCommand(ownerWindow, contents, "zoom-out");
  assert.equal(contents.zoomFactor, 1.1);
  manager.runMenuCommand(ownerWindow, contents, "zoom-out");
  assert.equal(contents.zoomFactor, 1);
  let reloads = 0, hardReloads = 0;
  contents.reload = () => { reloads++; };
  contents.reloadIgnoringCache = () => { hardReloads++; };
  manager.runMenuCommand(ownerWindow, { id: 7000 }, "reload");
  manager.runMenuCommand(ownerWindow, contents, "hard-reload");
  assert.equal(reloads, 1); assert.equal(hardReloads, 1);
  manager.setBounds({ ...target, x: 0, y: 0, width: 0, height: 0 });
  assert.equal(manager.runMenuCommand(ownerWindow, contents, "reload"), false);
  assert.equal(manager.runMenuCommand(ownerWindow, contents, "close"), false);
  manager.setBounds({ ...target, x: 50, y: 100, width: 700, height: 600 });
  const sent = [];
  const publish = ownerWindow.webContents.send;
  ownerWindow.webContents.send = (channel, detail) => {
    sent.push([channel, structuredClone(detail)]);
    publish(channel, detail);
  };
  assert.equal(manager.runMenuCommand({}, contents, "close"), false);
  assert.equal(manager.runMenuCommand(ownerWindow, { id: 7000 }, "close"), false);
  assert.equal(manager.runMenuCommand(ownerWindow, contents, "close", "keyboard"), true);
  const browserTab = { id: target.id, conversationId: target.conversation_id };
  assert.deepEqual(sent, [["minicode:menu:close-tab", { source: "keyboard", browserTab }]]);
  // Cancelling the renderer confirmation leaves the original native entry live.
  assert.equal(manager.listTargets(target.conversation_id, target.window_instance_id).length, 1);
  assert.equal(manager.runMenuCommand(ownerWindow, contents, "close"), true);
  assert.deepEqual(sent.at(-1), ["minicode:menu:close-tab", { source: "button", browserTab }]);
  assert.equal(manager.listTargets(target.conversation_id, target.window_instance_id).length, 1);
  assert.equal(manager.close(target), true);
  assert.equal(events.at(-1).type, "closed");
  assert.equal(manager.listTargets(target.conversation_id, target.window_instance_id).length, 0);
  assert.equal(changed.length, 4);
});

test("native text history stays on the presented browser document and rejects another window", async () => {
  const { manager, views, ownerWindow } = browserHarness();
  manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "menu-undo", conversation_id: "menu-undo-owner", window_instance_id: "fixture-window" };
  await manager.create({ ...target, url: "https://example.com/" });
  const contents = views[0].webContents;
  const calls = [];
  contents.undo = () => calls.push("undo"); contents.redo = () => calls.push("redo");
  manager.activate(target.id, target.conversation_id, target.window_instance_id);
  assert.equal(manager.runMenuCommand(ownerWindow, contents, "undo"), false);
  manager.setBounds({ ...target, x: 50, y: 100, width: 800, height: 600 });
  assert.equal(manager.runMenuCommand({}, contents, "undo"), false);
  assert.equal(manager.runMenuCommand(ownerWindow, contents, "undo"), true);
  assert.equal(manager.runMenuCommand(ownerWindow, contents, "redo"), true);
  assert.deepEqual(calls, ["undo", "redo"]);
});

test("queued layout after native close retires without accepting a different conversation owner", async () => {
  const { manager, views } = browserHarness();
  manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "closing-page", conversation_id: "closing-owner", window_instance_id: "fixture-window" };
  const bounds = { x: 50, y: 100, width: 700, height: 600 };
  await manager.create({ ...target, url: "https://example.com/" });
  manager.setBounds({ ...target, ...bounds });
  assert.throws(() => manager.setBounds({ ...target, ...bounds, conversation_id: "other-owner" }), /another conversation/);
  manager.close(target);
  assert.equal(views[0].webContents.isDestroyed(), true);
  assert.equal(manager.setBounds({ ...target, ...bounds }), false);
  assert.equal(manager.listTargets(target.conversation_id, target.window_instance_id).length, 0);
});

test("browser control preference survives reload and disables the agent while retaining manual browsing", async () => {
  const { manager } = browserHarness();
  const settingsFile = path.join(makeTestDirectory(path.join(require("node:os").tmpdir(), "minicode-browser-control-")), "settings.json");
  manager.init({ browserSettingsPath: settingsFile, lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const saved = manager.setBrowserSettings({ browserEnabled: false, deviceToolbarAlwaysOnNewTabs: true });
  assert.equal(saved.browserEnabled, false); assert.equal(saved.deviceToolbarAlwaysOnNewTabs, true);
  manager.init({ browserSettingsPath: `${settingsFile}.other` }); manager.init({ browserSettingsPath: settingsFile });
  assert.equal(manager.getBrowserSettings("").browserEnabled, false);
  assert.equal(manager.getBrowserSettings("").deviceToolbarAlwaysOnNewTabs, true);
  const target = { id: "manual", conversation_id: "manual-owner", window_instance_id: "fixture-window" };
  await manager.create({ ...target, url: "https://example.com/" });
  await assert.rejects(manager.executeControlCommand({ ...target, action: "discover" }), /disabled in Browser settings/);
  manager.setBrowserSettings({ browserEnabled: true });
  const result = await manager.executeControlCommand({ ...target, action: "discover" });
  assert.equal(result.ok, true);
});

test("native download lifecycle publishes the admitted file and removes only its history entry", async () => {
  const { manager, views, session, events } = browserHarness();
  manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  await manager.create({ id: "downloads", conversation_id: "download-owner", window_instance_id: "fixture-window", url: "https://example.com/" });
  let savePath = ""; let received = 0;
  const item = Object.assign(new EventEmitter(), { getFilename: () => "report.txt", getURL: () => "https://example.com/report.txt", getTotalBytes: () => 8,
    getReceivedBytes: () => received, getSavePath: () => savePath, setSavePath(value) { savePath = value; }, isPaused: () => false, canResume: () => false });
  session.listeners.get("will-download")({ preventDefault() { assert.fail("default manual browser downloads must be admitted"); } }, item, views[0].webContents);
  const record = manager.listDownloads()[0];
  assert.equal(record.filename, path.basename(record.path)); assert.match(record.filename, /^report(?: \(\d+\))?\.txt$/); assert.equal(record.state, "progressing");
  assert.equal(events.at(-1)[0].id, record.id);
  received = 8; item.emit("updated", {}, "progressing"); item.emit("done", {}, "completed");
  assert.equal(manager.listDownloads()[0].receivedBytes, 8); assert.equal(manager.listDownloads()[0].state, "completed");
  fs.writeFileSync(savePath, "download");
  await manager.runDownloadAction({ action: "remove", id: record.id });
  assert.equal(manager.listDownloads().length, 0); assert.equal(fs.readFileSync(savePath, "utf8"), "download");
  fs.unlinkSync(savePath);
});

function attemptDownload(harness, contents, url) {
  let saved = "", cancelled = 0, prevented = false;
  const item = Object.assign(new EventEmitter(), { getFilename: () => "actor-owned.txt", getURL: () => url,
    getTotalBytes: () => 12, getReceivedBytes: () => 0, getSavePath: () => saved, setSavePath(value) { saved = value; },
    getState: () => "progressing", isPaused: () => false, canResume: () => false,
    hasUserGesture() { assert.fail("download admission cannot guess its actor from a gesture"); },
    cancel() { cancelled++; },
  });
  harness.session.listeners.get("will-download")({ preventDefault() { prevented = true; } }, item, contents);
  return { item, prevented, cancelled, saved };
}

test("authenticated agent downloads consume only an exact one-time URL and expose only the original owner's actual download", async () => {
  const h = browserHarness({ showSaveDialogSync() { assert.fail("an explicitly allowed agent download must not invoke the manual save-location prompt"); } });
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "download-actor", conversation_id: "download-owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  const contents = h.views[0].webContents;
  const manual = attemptDownload(h, contents, "https://example.com/manual.txt");
  assert.equal(manual.prevented, false); assert.equal(h.manager.listDownloads()[0].isUserInitiated, true);
  h.manager.setBrowserSettings({ promptForDownloadLocation: true });
  bridge.init({ token: "download-backend-token", manager: h.manager });
  const endpoint = await bridge.start();
  const owner = { target_id: target.id, conversation_id: target.conversation_id, window_instance_id: "fixture-window",
    window_binding_token: "fixture-binding", agent_control_id: "actual-browser-turn", agent_turn_id: "original-turn" };
  const command = async payload => {
    const captured = await captureBridgeCommand(endpoint, { ...owner, ...payload }, "download-backend-token");
    const response = await fetch(`${endpoint}/v1/command`, { method: "POST", headers: { authorization: "Bearer download-backend-token" }, body: JSON.stringify(captured) });
    const body = await response.json(); assert.equal(response.status, 200, JSON.stringify(body)); return body;
  };
  try {
    await command({ action: "get_url" });
    const unapproved = attemptDownload(h, contents, "https://example.com/requested.txt");
    assert.equal(unapproved.prevented, true); assert.equal(unapproved.cancelled, 1);
    const originalUrl = "https://example.com/requested.txt?literal=1";
    assert.equal((await command({ action: "allow_download", url: originalUrl })).value, originalUrl);
    assert.equal(attemptDownload(h, contents, "https://example.com/requested.txt?literal=2").prevented, true);
    const admitted = attemptDownload(h, contents, originalUrl);
    assert.equal(admitted.prevented, false); assert.equal(admitted.cancelled, 0);
    assert.equal(attemptDownload(h, contents, originalUrl).prevented, true);
    const record = (await command({ action: "list_downloads" })).value[0];
    assert.equal(record.url, originalUrl); assert.equal(record.path, admitted.saved);
    assert.equal(record.conversationId, "download-owner"); assert.equal(record.tabId, target.id); assert.equal(record.isUserInitiated, false);
    assert.equal((await command({ action: "list_downloads", conversation_id: "another-owner" })).value.length, 0);
    const unowned = attemptDownload(h, { id: 99999 }, originalUrl);
    assert.equal(unowned.prevented, true); assert.equal(unowned.cancelled, 1);
  } finally { await bridge.stop(); h.manager.disposeAll(); }
});

test("agent download grants expire at the Source boundary and an old release cannot clear another live owner", async () => {
  let now = 1000;
  class Clock extends Date { static now() { return now; } }
  const h = browserHarness({}, { Date: Clock }); h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "download-ttl", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  const contents = h.views[0].webContents;
  const first = { agentControl: { id: "first-resource-owner", turnId: "turn-first" } }, second = { agentControl: { id: "second-resource-owner", turnId: "turn-second" } };
  const grant = (url, control = first) => h.executeCaptured({ ...target, target_id: target.id, action: "allow_download", url }, control);
  const url = "https://example.com/exact.txt";
  await grant(url); now += 10000;
  assert.equal(attemptDownload(h, contents, url).prevented, false);
  await grant(url); now += 10001;
  assert.equal(attemptDownload(h, contents, url).prevented, true);
  await grant(url, second);
  assert.equal(h.manager.releaseAgentControl({ ...target, control: { ...first.agentControl, turnId: "forged-turn" } }), 0);
  assert.equal(h.manager.releaseAgentControl({ ...target, control: first.agentControl }), 1);
  assert.equal(h.manager.releaseAgentControl({ ...target, control: first.agentControl }), 0);
  assert.equal(attemptDownload(h, contents, "https://example.com/not-granted.txt").prevented, true);
  assert.equal(attemptDownload(h, contents, url).prevented, false);
  assert.equal(h.manager.releaseAgentControl({ ...target, control: second.agentControl }), 1);
  assert.equal(attemptDownload(h, contents, "https://example.com/manual-again.txt").prevented, false);
  h.manager.disposeAll();
});

test("known blob download grants stay exact and native child pages inherit control without borrowing a parent's allowance", async () => {
  const h = browserHarness(); h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "blob-owner", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  const control = { agentControl: { id: "blob-resource-owner", turnId: "blob-turn" } };
  const url = "blob:https://example.com/exact-object-url";
  await h.executeCaptured({ ...target, target_id: target.id, action: "allow_download", url }, control);
  const parent = h.views[0].webContents;
  const originalChild = h.createNativeContents();
  parent.emit("before-mouse-event", {}, { type: "mouseDown" });
  const child = parent.windowOpenHandler({ url: "https://example.com/child" }).createWindow({ webContents: originalChild, webPreferences: {} });
  assert.equal(child, originalChild);
  assert.equal(attemptDownload(h, child, url).prevented, true);
  assert.equal(attemptDownload(h, parent, "blob:https://example.com/another-object").prevented, true);
  assert.equal(attemptDownload(h, parent, url).prevented, false);
  await assert.rejects(h.executeCaptured({ ...target, target_id: target.id, action: "allow_download", url: "blob:https://other.example/object" }, control), /original page origin/);
  await assert.rejects(h.manager.executeControlCommand({ ...target, target_id: target.id, action: "allow_download", url }, {}), /authenticated agent control/);
  h.manager.disposeAll();
});

function blobDebugger(contents) {
  const debuggerApi = Object.assign(new EventEmitter(), { attached: false, attachCalls: 0, detachCalls: 0, methods: [],
    isAttached() { return this.attached; }, attach() { this.attached = true; this.attachCalls++; },
    detach() { this.attached = false; this.detachCalls++; this.emit("detach", {}, "detached"); },
    async sendCommand(method) { this.methods.push(method); return method === "Page.getFrameTree" ? { frameTree: { frame: { id: "actual-main-frame", url: contents.getURL() } } } : {}; },
  });
  contents.debugger = debuggerApi;
  contents.isDevToolsOpened = () => false;
  return debuggerApi;
}

for (const change of ["disable", "policy", "conversation", "window", "document"]) {
  test(`unconsumed agent download grants expire on a ${change} change`, async t => {
    for (const kind of ["exact", "pending-blob", "resolved-blob"]) {
      const h = permissionWindows();
      t.after(() => h.manager.disposeAll());
      await h.manager.create({ ...h.source, url: "https://site.example/page" });
      h.show(h.source);
      const contents = h.views[0].webContents;
      const debuggerApi = blobDebugger(contents);
      const url = kind === "exact" ? "https://site.example/file.txt" : "blob:https://site.example/object";
      const begin = () => debuggerApi.emit("message", {}, "Page.downloadWillBegin", { frameId: "actual-main-frame", url });
      const grant = page => h.executeCaptured({ ...page, target_id: page.id, url,
        action: kind === "exact" ? "allow_download" : "set_blob_download_origin", origin: "https://site.example",
      }, { agentControl: { id: "download", turnId: "turn" } });
      await grant(h.source);
      if (kind === "resolved-blob") begin();
      let page = h.source;
      if (change === "disable") {
        h.manager.setBrowserSettings({ browserEnabled: false });
        h.manager.setBrowserSettings({ browserEnabled: true });
      } else if (change === "policy") {
        const set = value => h.manager.setBrowserSettings({ browserUse: { operation: "default", resource: "download", value } });
        set("block");
        set("ask");
      } else if (change === "conversation") {
        page = { ...h.source, conversation_id: "materialized" };
        h.manager.transferOwner(h.source.conversation_id, page.conversation_id, page.window_instance_id);
      } else if (change === "window") {
        assert.ok(h.move());
        page = h.target;
        h.show(page);
      } else contents.emit("did-navigate", {}, contents.url);
      if (kind === "pending-blob") begin();
      const stale = attemptDownload(h, contents, url);
      assert.equal(stale.prevented, true, kind);
      assert.equal(stale.cancelled, 1, kind);
      assert.equal(h.manager.listDownloads().length, 0);
      await grant(page);
      if (kind !== "exact") begin();
      assert.equal(attemptDownload(h, contents, url).prevented, false, kind);
      assert.equal(attemptDownload(h, contents, url).prevented, true, kind);
    }
  });
}

test("a late blob frame response cannot recreate a revoked agent download grant", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  await h.manager.create({ ...h.source, url: "https://site.example/page" });
  const contents = h.views[0].webContents;
  const debuggerApi = blobDebugger(contents);
  const send = debuggerApi.sendCommand.bind(debuggerApi);
  debuggerApi.sendCommand = async method => {
    if (method === "Page.getFrameTree") {
      h.manager.setBrowserSettings({ browserEnabled: false });
      h.manager.setBrowserSettings({ browserEnabled: true });
    }
    return send(method);
  };
  await assert.rejects(h.executeCaptured({ ...h.source, action: "set_blob_download_origin", origin: "https://site.example" },
    { agentControl: { id: "late", turnId: "turn" } }), /permissions changed/);
  const url = "blob:https://site.example/late";
  debuggerApi.emit("message", {}, "Page.downloadWillBegin", { frameId: "actual-main-frame", url });
  assert.equal(attemptDownload(h, contents, url).prevented, true);
});

test("an agent download cannot be reauthorized by a stale preflight, but a fresh attachment may start loading", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  await h.manager.create({ ...h.source, url: "https://site.example/page" });
  const contents = h.views[0].webContents;
  let revoke = true;
  h.manager.init({ lookupHostAddresses: async () => {
    if (revoke) {
      revoke = false;
      h.manager.setBrowserSettings({ browserEnabled: false });
      h.manager.setBrowserSettings({ browserEnabled: true });
    }
    return [{ address: "93.184.216.34", family: 4 }];
  } });
  const url = "https://site.example/file.txt";
  const grant = () => h.executeCaptured({ ...h.source, action: "allow_download", url },
    { agentControl: { id: "late", turnId: "turn" } });
  await assert.rejects(grant(), /permissions changed/);
  assert.equal(attemptDownload(h, contents, url).prevented, true);
  await grant();
  contents.emit("did-start-navigation", { isMainFrame: true, url });
  assert.equal(attemptDownload(h, contents, url).prevented, false);
  assert.equal(attemptDownload(h, contents, url).prevented, true);
});

test("unknown blob downloads require the actual original main-frame event before one exact allowance is produced", async () => {
  const h = browserHarness(); h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "unknown-blob", target_id: "unknown-blob", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  const contents = h.views[0].webContents, debuggerApi = blobDebugger(contents);
  const control = { agentControl: { id: "blob-main-frame-owner", turnId: "blob-turn" } };
  const register = extra => h.executeCaptured({ ...target, action: "set_blob_download_origin", origin: "https://example.com", ...extra }, control);
  const event = (url, frameId = "actual-main-frame", sessionId) => debuggerApi.emit("message", {}, "Page.downloadWillBegin", { url, frameId }, sessionId);
  await register({});
  assert.deepEqual(debuggerApi.methods, ["Page.enable", "Page.getFrameTree"]);
  const url = "blob:https://example.com/dynamic-object-url";
  event(url, "iframe"); assert.equal(attemptDownload(h, contents, url).prevented, true);
  event("blob:https://other.example/object"); assert.equal(attemptDownload(h, contents, "blob:https://other.example/object").prevented, true);
  event(url, "actual-main-frame", "nested-session"); assert.equal(attemptDownload(h, contents, url).prevented, true);
  event(url, "actual-main-frame", ""); assert.equal(attemptDownload(h, contents, url).prevented, false);
  assert.equal(attemptDownload(h, contents, url).prevented, true);
  const exact = "blob:https://example.com/expected-object";
  await register({ url: exact });
  event(url); assert.equal(attemptDownload(h, contents, url).prevented, true);
  event(exact); assert.equal(attemptDownload(h, contents, exact).prevented, false);
  assert.equal(debuggerApi.attachCalls, 1, "the second request uses the existing entry-owned debugger");
  await register({});
  await h.executeCaptured({ ...target, action: "allow_download", url: "https://example.com/exact.txt" }, control);
  event(url); assert.equal(attemptDownload(h, contents, url).prevented, true);
  assert.equal(attemptDownload(h, contents, "https://example.com/exact.txt").prevented, false);
  assert.equal(h.manager.releaseAgentControl({ ...target, control: control.agentControl }), 1);
  assert.equal(debuggerApi.detachCalls, 1); assert.equal(debuggerApi.listenerCount("message"), 0);
  h.manager.disposeAll();
});

test("blob origin authorization never takes another debugger and follows only its current entry owner through navigation and close", async () => {
  const h = browserHarness(); h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "blob-lifecycle", target_id: "blob-lifecycle", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  const contents = h.views[0].webContents, debuggerApi = blobDebugger(contents);
  const first = { agentControl: { id: "first-blob-owner", turnId: "first-turn" } }, second = { agentControl: { id: "second-blob-owner", turnId: "second-turn" } };
  const command = (control, origin = "https://example.com") => h.executeCaptured({ ...target, action: "set_blob_download_origin", origin }, control);
  contents.isDevToolsOpened = () => true;
  await assert.rejects(command(first), /owned by another consumer/);
  contents.isDevToolsOpened = () => false; debuggerApi.attached = true;
  await assert.rejects(command(first), /owned by another consumer/);
  assert.equal(debuggerApi.attachCalls, 0); assert.equal(debuggerApi.detachCalls, 0);
  debuggerApi.attached = false;
  await command(first);
  await command(second);
  assert.equal(h.manager.releaseAgentControl({ ...target, control: first.agentControl }), 1);
  assert.equal(debuggerApi.detachCalls, 0);
  const url = "blob:https://example.com/second";
  debuggerApi.emit("message", {}, "Page.downloadWillBegin", { frameId: "actual-main-frame", url });
  assert.equal(attemptDownload(h, contents, url).prevented, false);
  await command(second);
  contents.url = "https://other.example/"; contents.mainFrame.url = contents.url;
  contents.emit("did-navigate", {}, "https://other.example/");
  debuggerApi.emit("message", {}, "Page.downloadWillBegin", { frameId: "actual-main-frame", url });
  assert.equal(attemptDownload(h, contents, url).prevented, true);
  await command(second, "https://other.example");
  await command(second, null);
  const clearedUrl = "blob:https://other.example/after-clear";
  debuggerApi.emit("message", {}, "Page.downloadWillBegin", { frameId: "actual-main-frame", url: clearedUrl });
  assert.equal(attemptDownload(h, contents, clearedUrl).prevented, true);
  h.manager.close(target);
  assert.equal(debuggerApi.detachCalls, 1); assert.equal(debuggerApi.listenerCount("message"), 0); assert.equal(debuggerApi.listenerCount("detach"), 0);
});

test("missing original frame facts cannot authorize a blob and a late debugger reply cannot attach permission to a changed document", async () => {
  const h = browserHarness(); h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "blob-frame-facts", target_id: "blob-frame-facts", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  const contents = h.views[0].webContents, debuggerApi = blobDebugger(contents);
  const control = { agentControl: { id: "original-blob-owner", turnId: "original-turn" } };
  debuggerApi.sendCommand = async () => ({});
  await assert.rejects(h.executeCaptured({ ...target, action: "set_blob_download_origin", origin: "https://example.com" }, control), /original browser main frame/);
  let respond;
  debuggerApi.sendCommand = async method => method === "Page.getFrameTree" ? new Promise(resolve => { respond = resolve; }) : {};
  const pending = h.executeCaptured({ ...target, action: "set_blob_download_origin", origin: "https://example.com" }, control);
  await new Promise(setImmediate);
  contents.emit("did-navigate", {}, "https://example.com/later");
  respond({ frameTree: { frame: { id: "actual-main-frame", url: "https://example.com/" } } });
  await assert.rejects(pending, /original browser main frame/);
  assert.equal(attemptDownload(h, contents, "blob:https://example.com/no-facts").prevented, true);
  h.manager.disposeAll(); assert.equal(debuggerApi.detachCalls, 1);
});

test("download location persists and drives automatic saves, save prompts, folder opening, and reset", async () => {
  const directory = makeTestDirectory(path.join(require("node:os").tmpdir(), "minicode-download-location-"));
  const settingsFile = path.join(directory, "settings.json");
  let promptedPath;
  const { manager, views, session } = browserHarness({ showSaveDialogSync(_owner, options) { promptedPath = options.defaultPath; return path.join(directory, "chosen.txt"); } });
  manager.init({ browserSettingsPath: settingsFile, lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  manager.setBrowserSettings({ downloadDirectory: directory });
  manager.init({ browserSettingsPath: `${settingsFile}.other` });
  manager.init({ browserSettingsPath: settingsFile });
  assert.equal(manager.getBrowserSettings().downloadDirectory, directory);
  assert.equal(await manager.runDownloadAction({ action: "open-folder" }), directory);
  await manager.create({ id: "location", conversation_id: "download-owner", window_instance_id: "fixture-window", url: "https://example.com/" });
  const items = [];
  const download = () => {
    let savedPath;
    const item = Object.assign(new EventEmitter(), { getFilename: () => "report.txt", getURL: () => "https://example.com/report.txt", getTotalBytes: () => 8,
      getReceivedBytes: () => 0, getSavePath: () => savedPath, setSavePath(value) { savedPath = value; }, isPaused: () => false, canResume: () => false });
    views[0].webContents.emit("before-mouse-event", {}, { type: "mouseDown" });
    session.listeners.get("will-download")({ preventDefault() { assert.fail("download was unexpectedly blocked"); } }, item, views[0].webContents);
    items.push(item);
    return savedPath;
  };
  assert.equal(download(), path.join(directory, "report.txt"));
  manager.setBrowserSettings({ promptForDownloadLocation: true });
  assert.equal(download(), path.join(directory, "chosen.txt"));
  assert.equal(manager.listDownloads()[0].filename, "chosen.txt");
  assert.equal(promptedPath, path.join(directory, "report (1).txt"));
  items.at(-1).setSavePath(path.join(directory, "actual final name.txt"));
  items.at(-1).emit("updated", {}, "progressing");
  assert.equal(manager.listDownloads()[0].filename, "actual final name.txt");
  items.at(-1).emit("done", {}, "completed");
  assert.equal(manager.listDownloads()[0].filename, "actual final name.txt");
  manager.setBrowserSettings({ downloadDirectory: null, promptForDownloadLocation: false });
  assert.equal(manager.getBrowserSettings().downloadDirectory, null);
  assert.equal(await manager.runDownloadAction({ action: "open-folder" }), require("node:os").tmpdir());
});

test("live DownloadItem actions publish real state and clearing history retains the active owner", async () => {
  const { manager, views, session, events } = browserHarness();
  manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  await manager.create({ id: "download-controls", conversation_id: "download-owner", window_instance_id: "fixture-window", url: "https://example.com/" });
  let paused = false; let savePath = ""; let nativeState = "progressing";
  const item = Object.assign(new EventEmitter(), {
    getFilename: () => "live.txt", getURL: () => "https://example.com/live.txt", getTotalBytes: () => 800,
    getReceivedBytes: () => 40, getSavePath: () => savePath, setSavePath(value) { savePath = value; },
    getState: () => nativeState, isPaused: () => paused, canResume: () => paused,
    pause() { paused = true; }, resume() { paused = false; }, cancel() { nativeState = "cancelled"; this.emit("done", {}, nativeState); },
  });
  session.listeners.get("will-download")({ preventDefault() { assert.fail("download was unexpectedly blocked"); } }, item, views[0].webContents);
  const id = manager.listDownloads()[0].id;
  assert.deepEqual(Array.from(manager.getActiveDownloadIds()), [id]);
  assert.equal(manager.listDownloads()[0].canPause, true);
  await assert.rejects(manager.runDownloadAction({ action: "remove", id }), /Cancel the active download/);
  await manager.runDownloadAction({ action: "pause", id });
  assert.equal(paused, true); assert.equal(manager.listDownloads()[0].state, "paused");
  assert.equal(manager.listDownloads()[0].canResume, true); assert.equal(events.at(-1)[0].state, "paused");
  assert.deepEqual(Array.from(manager.getActiveDownloadIds()), [id]);
  item.emit("updated", {}, "progressing");
  assert.equal(manager.listDownloads()[0].state, "paused");
  await manager.clearBrowsingData(["downloads"]);
  assert.equal(manager.listDownloads()[0].id, id);
  await manager.runDownloadAction({ action: "resume", id });
  assert.equal(paused, false); assert.equal(manager.listDownloads()[0].state, "progressing");
  await manager.runDownloadAction({ action: "cancel", id });
  assert.equal(manager.listDownloads()[0].state, "cancelled"); assert.equal(manager.listDownloads()[0].canCancel, false);
  assert.equal(manager.getActiveDownloadIds().length, 0);
  await assert.rejects(manager.runDownloadAction({ action: "resume", id }), /no longer active/);
  await manager.clearBrowsingData(["downloads"]);
  assert.equal(manager.listDownloads().length, 0);
});

test("persisted unfinished downloads have no fictitious live owner after app restart", () => {
  const directory = makeTestDirectory(path.join(require("node:os").tmpdir(), "minicode-download-restart-"));
  const settingsFile = path.join(directory, "browser-settings.json");
  const downloadsFile = path.join(directory, "browser-downloads.json");
  fs.writeFileSync(downloadsFile, JSON.stringify([{ id: "stopped", filename: "old.txt", path: path.join(directory, "old.txt"), state: "paused" }]));
  const { manager } = browserHarness();
  manager.init({ browserSettingsPath: settingsFile });
  assert.equal(manager.listDownloads()[0].state, "interrupted");
  assert.equal(manager.listDownloads()[0].canCancel, false); assert.equal(manager.listDownloads()[0].canResume, false);
  assert.equal(manager.getActiveDownloadIds().length, 0);
  fs.unlinkSync(downloadsFile); fs.rmdirSync(directory);
});

test("same-name downloads reserve live paths before disk creation and release them on the actual done event", async (t) => {
  const directory = makeTestDirectory(path.join(require("node:os").tmpdir(), "minicode-download-reservations-"));
  t.after(() => {
    for (const name of ["settings.json", "browser-downloads.json", "report.txt"]) fs.unlinkSync(path.join(directory, name));
    fs.rmdirSync(directory);
  });
  fs.writeFileSync(path.join(directory, "report.txt"), "pre-existing file");
  const { manager, views, session } = browserHarness();
  manager.init({ browserSettingsPath: path.join(directory, "settings.json"), lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  manager.setBrowserSettings({ downloadDirectory: directory });
  await manager.create({ id: "reserve", conversation_id: "owner", window_instance_id: "fixture-window", url: "https://example.com/" });
  const admit = () => {
    let savePath = "";
    const item = Object.assign(new EventEmitter(), { getFilename: () => "report.txt", getURL: () => "https://example.com/report.txt", getTotalBytes: () => 8,
      getReceivedBytes: () => 0, getSavePath: () => savePath, setSavePath(value) { savePath = value; }, isPaused: () => false, canResume: () => false });
    views[0].webContents.emit("before-mouse-event", {}, { type: "mouseDown" });
    session.listeners.get("will-download")({ preventDefault() { assert.fail("download unexpectedly blocked"); } }, item, views[0].webContents);
    return item;
  };
  const first = admit(), second = admit();
  assert.equal(first.getSavePath(), path.join(directory, "report (1).txt"));
  assert.equal(second.getSavePath(), path.join(directory, "report (2).txt"));
  assert.equal(fs.existsSync(first.getSavePath()), false);
  assert.equal(manager.getActiveDownloadIds().length, 2);
  first.emit("done", {}, "completed");
  const third = admit();
  assert.equal(third.getSavePath(), first.getSavePath());
  assert.equal(manager.listDownloads()[0].filename, "report (1).txt");
  assert.equal(fs.readFileSync(path.join(directory, "report.txt"), "utf8"), "pre-existing file");
  second.emit("done", {}, "cancelled"); third.emit("done", {}, "cancelled");
  assert.equal(manager.getActiveDownloadIds().length, 0);
});

test("browser locale reaches Save and Update without rejecting a normal post-submit navigation", async t => {
  const prompts = [];
  let response, locale = "zh-CN";
  const h = browserHarness({ showMessageBox: async (_window, options) => { prompts.push(options); return new Promise(resolve => { response = resolve; }); } });
  t.after(() => h.manager.disposeAll());
  const { store: repository } = personalDataFixture(t);
  const saved = () => repository.listPasswords().items.map(item => repository.getPassword(item));
  h.manager.init({ getLocale: () => locale, browserPersonalData: repository, lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "locale-login", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/login" });
  h.manager.setBounds({ ...target, x: 0, y: 0, width: 400, height: 400 }); h.manager.activate(target.id, "owner", "fixture-window");
  const contents = h.views[0].webContents;
  const submission = { origin: "https://example.com", documentUrl: contents.mainFrame.url, username: "fixture-user", password: "secret-one" };
  const pending = h.manager.handlePasswordSubmission({ sender: contents, senderFrame: contents.mainFrame }, submission);
  assert.equal(prompts[0].message, "保存密码？"); assert.deepEqual(Array.from(prompts[0].buttons), ["暂不", "保存"]);
  contents.url = contents.mainFrame.url = "https://example.com/post-login";
  contents.emit("did-navigate", {}, contents.url);
  response({ response: 1 });
  assert.equal(await pending, true); assert.equal(saved()[0].origin, "https://example.com");
  locale = "en-US";
  const update = h.manager.handlePasswordSubmission({ sender: contents, senderFrame: contents.mainFrame }, { ...submission, documentUrl: contents.url, password: "secret-two" });
  assert.equal(prompts[1].message, "Update password?"); response({ response: 1 });
  assert.equal(await update, true); assert.equal(saved()[0].password, "secret-two");
  assert.equal(JSON.stringify(prompts).includes("secret-one"), false); assert.equal(JSON.stringify(prompts).includes("secret-two"), false);
});

test("individual browsing data actions clear their native category without resetting website permissions", async () => {
  const { manager, session } = browserHarness();
  let historyClears = 0;
  manager.init({ browserHistory: { clear() { historyClears++; } } });
  manager.setBrowserSettings({ origin: "https://example.com", permission: "notifications", allowed: true });
  await manager.clearBrowsingData(["cookies"]);
  assert.deepEqual([...session.clearedStorage[0].storages], ["cookies"]);
  assert.equal(session.clearCacheCalls, 0); assert.equal(historyClears, 0);
  await manager.clearBrowsingData(["siteData", "cache", "history"]);
  assert.equal(session.clearedStorage[1].storages.includes("cookies"), false);
  assert.equal(session.clearCacheCalls, 1); assert.equal(historyClears, 1);
  assert.deepEqual([...manager.getBrowserSettings("https://example.com").permissions], ["notifications"]);
});

test("committed browser settings cross the actual preload subscription in both windows and clear per-origin permissions", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-browser-settings-sync-"));
  const first = browserSettingsRenderer();
  const second = browserSettingsRenderer();
  const firstChanges = []; const secondChanges = [];
  const stop = first.browser.onSettingsChanged(value => firstChanges.push(value));
  second.browser.onSettingsChanged(value => secondChanges.push(value));
  const { manager, session } = browserHarness();
  manager.init({ browserSettingsPath: path.join(root, "settings.json"),
    getMainWindows: () => [first.hostWindow, second.hostWindow],
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
    browserHistory: { clear() {} } });
  manager.setBrowserSettings({ promptForDownloadLocation: false });
  manager.setBrowserSettings({ origin: "https://a.example/one", permission: "notifications", allowed: true });
  manager.setBrowserSettings({ origin: "https://b.example/two", permission: "geolocation", allowed: true });
  assert.deepEqual(firstChanges, secondChanges);
  const policyDefaults = { camera: "ask", microphone: "ask", geolocation: "ask", notifications: "ask", "clipboard-read": "ask", localNetwork: "ask", loopbackNetwork: "ask", automaticDownloads: "ask", mediaKeySystem: "allow", sound: "allow", images: "allow", javascript: "allow", popups: "block", cookies: "block", ads: "block", backgroundSync: "allow", embeddedContent: "allow", handlers: "ask", pdfDocuments: "open-in-browser", insecureContent: "block", usb: "ask" };
  assert.deepEqual(firstChanges.at(-1), { browserEnabled: true, deviceToolbarAlwaysOnNewTabs: false, promptForDownloadLocation: false, downloadDirectory: null, browserUse: browserUseSettings(), extensions: { enabled: false },
    sitePermissions: { "https://a.example": ["notifications"], "https://b.example": ["geolocation"] },
    sitePolicy: { defaults: policyDefaults, devices: [], origins: { "https://a.example": { notifications: "allow" }, "https://b.example": { geolocation: "allow" } } } });
  const stored = JSON.parse(fs.readFileSync(path.join(root, "settings.json"), "utf8"));
  assert.deepEqual(firstChanges.at(-1), { ...stored, browserUse: browserUseSettings(), extensions: { enabled: false } });
  await manager.create({ id: "clear-a", url: "https://a.example/one", conversation_id: "settings-owner", window_instance_id: "fixture-window" });
  await manager.clearSiteData({ id: "clear-a", conversation_id: "settings-owner", window_instance_id: "fixture-window" });
  assert.equal(session.clearedOrigins[0], "https://a.example");
  const remaining = { browserEnabled: true, deviceToolbarAlwaysOnNewTabs: false, promptForDownloadLocation: false, downloadDirectory: null, browserUse: browserUseSettings(), extensions: { enabled: false },
    sitePermissions: { "https://b.example": ["geolocation"] }, sitePolicy: { defaults: policyDefaults, devices: [], origins: { "https://b.example": { geolocation: "allow" } } } };
  assert.deepEqual(secondChanges.at(-1), remaining);
  stop();
  const firstCount = firstChanges.length;
  await manager.clearBrowsingData();
  assert.equal(firstChanges.length, firstCount);
  assert.equal(session.clearedOrigins.at(-1), "all");
  assert.equal(session.clearCacheCalls, 1);
  assert.deepEqual(secondChanges.at(-1), remaining);
});

test("a failed browser settings commit cannot emit a new selection to another window", (t) => {
  const os = require("node:os");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-browser-settings-publish-"));
  const renderer = browserSettingsRenderer();
  const changes = [];
  renderer.browser.onSettingsChanged(value => changes.push(value));
  const { manager } = browserHarness();
  manager.init({ browserSettingsPath: path.join(root, "settings.json"), getMainWindows: () => [renderer.hostWindow] });
  manager.setBrowserSettings({ promptForDownloadLocation: true });
  t.mock.method(fs, "renameSync", () => { throw new Error("settings commit failed"); });
  assert.throws(() => manager.setBrowserSettings({ promptForDownloadLocation: false }), /settings commit failed/);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].promptForDownloadLocation, true);
  assert.equal(manager.getBrowserSettings("").promptForDownloadLocation, true);
});

test("authenticated backend owned-preview navigation skips host approval while manual payload claims do not", async () => {
  let prompts = 0;
  const { manager, views, events, responseStarted, beforeRequest } = browserHarness({
    async showMessageBox() { prompts++; return { response: 0 }; },
  });
  const owner = "preview-owner";
  const url = "http://127.0.0.1:5173/preview-token/index.html";
  const authorization = {
    kind: "owned_preview", url, preview_url: url, preview_id: "preview-runtime-id",
    session_id: "session", conversation_id: owner, permission_mode: "bypass", operation_id: "owned-navigation",
  };
  bridge.init({ token: "backend-only-token", manager });
  const endpoint = await bridge.start();
  try {
    const payload = { action: "navigate", url, conversation_id: owner, window_instance_id: "fixture-window", window_binding_token: "fixture-binding",
      operation_id: "owned-navigation", navigation_authorization: authorization };
    const rendererRequest = await fetch(`${endpoint}/v1/command`, {
      method: "POST", headers: { authorization: "Bearer renderer-api-token" }, body: JSON.stringify(payload),
    });
    assert.equal(rendererRequest.status, 401);
    assert.equal(views.length, 0);
    const captured = await captureBridgeCommand(endpoint, payload, "backend-only-token");
    const response = await fetch(`${endpoint}/v1/command`, {
      method: "POST", headers: { authorization: "Bearer backend-only-token" }, body: JSON.stringify(captured),
    });
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.target.url, url);
    assert.equal(result.cleanup_receipt.completed, true);
    assert.equal(result.cleanup_receipt.conversation_id, owner);
    assert.equal(prompts, 0);
    assert.equal(views.length, 1);
    const contents = views[0].webContents;
    const event = { url: "http://127.0.0.1:5173/preview-token/next.html", isMainFrame: true, prevented: false, preventDefault() { this.prevented = true; } };
    contents.emit("will-redirect", event);
    assert.equal(event.prevented, false);
    responseStarted({ webContentsId: contents.id, resourceType: "mainFrame", url, ip: "127.0.0.1" });
    await new Promise(setImmediate);
    assert.equal(contents.stopCalls, 0);
    const other = "http://127.0.0.1:8000/admin";
    const otherEvent = { url: other, isMainFrame: true, prevented: false, preventDefault() { this.prevented = true; } };
    contents.emit("will-redirect", otherEvent);
    assert.equal(otherEvent.prevented, false);
    let redirectDecision;
    beforeRequest({ id: 73, webContentsId: contents.id, resourceType: "mainFrame", url: other }, value => { redirectDecision = value; });
    await new Promise(setImmediate);
    assert.deepEqual(structuredClone(redirectDecision), { cancel: true });
    assert.equal(prompts, 0);
    assert.match(events.at(-1).error, /original executing approval owner is unavailable/);
    assert.equal(contents.getURL(), url);
    responseStarted({ webContentsId: contents.id, resourceType: "mainFrame", url: other, ip: "127.0.0.1" });
    await new Promise(setImmediate);
    assert.equal(contents.stopCalls, 1);
    assert.match(events.at(-1).error, /private peer/);
    await assert.rejects(manager.create({ id: "forged-manual", conversation_id: "manual-owner", url,
      navigation_authorization: { ...authorization, conversation_id: "manual-owner" }, window_instance_id: "fixture-window" }), /cancelled/);
    assert.equal(prompts, 1);
    await assert.rejects(manager.create({ id: "other-private", conversation_id: owner, url: "http://192.168.1.20/admin", window_instance_id: "fixture-window" }), /cancelled/);
    assert.equal(prompts, 2);
    assert.equal(views.length, 1);
  } finally { await bridge.stop(); manager.disposeAll(); }
});

for (const interrupt of ["timeout", "cancelled"]) test(`late host confirmation cannot resume a ${interrupt} backend navigation`, async () => {
  let confirm;
  let dialogStarted;
  const started = new Promise((resolve) => { dialogStarted = resolve; });
  const dialog = new Promise((resolve) => { confirm = resolve; });
  const { manager, views } = browserHarness({ showMessageBox() { dialogStarted(); return dialog; } });
  bridge.init({ token: "backend-only-token", manager });
  const endpoint = await bridge.start();
  const owner = { operation_id: `late-${interrupt}`, conversation_id: "owner" };
  const post = async (payload, suffix = "command") => {
    const owned = { window_instance_id: "fixture-window", window_binding_token: "fixture-binding", ...payload };
    return fetch(`${endpoint}/v1/${suffix}`, {
      method: "POST", headers: { authorization: "Bearer backend-only-token" },
      body: JSON.stringify(suffix === "command" ? await captureBridgeCommand(endpoint, owned, "backend-only-token") : owned),
    }).then((response) => response.json());
  };
  try {
    const navigation = post({ ...owner, action: "navigate", url: "http://127.0.0.1:5173/",
      operation_timeout_ms: interrupt === "timeout" ? 20 : 30000 });
    await started;
    if (interrupt === "cancelled") await post({ ...owner, action: "cancel" }, "operation");
    const interrupted = await navigation;
    assert.equal(interrupted.status, interrupt);
    assert.equal(interrupted.cleanup_receipt.pending, 1);
    assert.equal(interrupted.cleanup_receipt.submitted, false);
    confirm({ response: 1 });
    const settled = await post({ ...owner, action: "wait" }, "operation");
    assert.equal(settled.cleanup_receipt.completed, true);
    assert.equal(settled.cleanup_receipt.execution_outcome, interrupt);
    assert.equal(views.length, 0);
    assert.equal(manager.listTargets("owner", "fixture-window").length, 0);
    assert.equal((await post({ ...owner, action: "navigate", url: "https://example.com" })).ok, false);
  } finally { confirm({ response: 0 }); await bridge.stop(); manager.disposeAll(); }
});

for (const terminal of ["cancelled", "load-failed"]) test(`late redirect confirmation cannot revive a ${terminal} navigation`, async () => {
  let confirm;
  let dialogStarted;
  let finishLoad;
  const started = new Promise((resolve) => { dialogStarted = resolve; });
  const dialog = new Promise((resolve) => { confirm = resolve; });
  const { manager, views, events, beforeRequest } = browserHarness({ showMessageBox() { dialogStarted(); return dialog; } });
  await manager.create({ id: "redirect", conversation_id: "owner", url: "about:blank", window_instance_id: "fixture-window" });
  const contents = views[0].webContents;
  const loads = [];
  const redirectDecisions = [];
  contents.loadURL = (url) => {
    loads.push(url);
    contents.emit("will-redirect", { url: "http://127.0.0.1:8000/admin", isMainFrame: true, preventDefault() {} });
    beforeRequest({ id: 81, webContentsId: contents.id, resourceType: "mainFrame", url: "http://127.0.0.1:8000/admin" }, value => redirectDecisions.push(value));
    return new Promise((_resolve, reject) => { finishLoad = reject; });
  };
  const controller = new AbortController();
  const navigation = manager.executeControlCommand({ action: "navigate", target_id: "redirect",
    conversation_id: "owner", url: "https://93.184.216.34/", window_instance_id: "fixture-window" }, { signal: controller.signal });
  const failed = terminal === "cancelled"
    ? assert.rejects(navigation, /Browser operation cancelled/)
    : assert.rejects(navigation, /ERR_ABORTED/);
  try {
    await started;
    if (terminal === "cancelled") controller.abort(new Error("Browser operation cancelled."));
    finishLoad(Object.assign(new Error("ERR_ABORTED (-3)"), { code: "ERR_ABORTED", errno: -3 }));
    await failed;
    confirm({ response: 1 });
    await new Promise(setImmediate);
    assert.deepEqual(loads, ["https://93.184.216.34/"]);
    assert.deepEqual(structuredClone(redirectDecisions), [{ cancel: true }]);
    assert.match(events.at(-1).error, /cancelled/);
  } finally { confirm({ response: 0 }); manager.disposeAll(); }
});

test("a superseded navigation reports cancellation when Chromium aborts its loadURL", async () => {
  const { manager, views } = browserHarness();
  await manager.create({ id: "superseded", conversation_id: "owner", url: "about:blank", window_instance_id: "fixture-window" });
  const contents = views[0].webContents;
  let rejectFirstLoad;
  let firstLoadStarted;
  let secondLoadStarted;
  const firstStarted = new Promise(resolve => { firstLoadStarted = resolve; });
  const secondStarted = new Promise(resolve => { secondLoadStarted = resolve; });
  let loads = 0;
  contents.loadURL = () => {
    loads += 1;
    if (loads === 1) {
      firstLoadStarted();
      return new Promise((_resolve, reject) => { rejectFirstLoad = reject; });
    }
    secondLoadStarted();
    return Promise.resolve();
  };
  try {
    const first = manager.executeControlCommand({ action: "navigate", target_id: "superseded",
      conversation_id: "owner", url: "about:blank", window_instance_id: "fixture-window" });
    const cancelled = assert.rejects(first, /Browser navigation was cancelled/);
    await firstStarted;
    await manager.executeControlCommand({ action: "navigate", target_id: "superseded",
      conversation_id: "owner", url: "about:blank", window_instance_id: "fixture-window" });
    await secondStarted;
    rejectFirstLoad(new Error("ERR_ABORTED"));
    await cancelled;
  } finally { manager.disposeAll(); }
});

test("agent page has an initial viewport but waits for the presented panel's actual frame", async () => {
  const { manager, views, events } = browserHarness();
  await manager.executeControlCommand({ action: "navigate", conversation_id: "owner", url: "about:blank", window_instance_id: "fixture-window" }, { requestPresentation: true });
  const target = manager.listTargets("owner", "fixture-window")[0];
  const view = views[0];
  assert.deepEqual({ ...view.getBounds() }, { x: 0, y: 0, width: 1000, height: 800 });
  assert.equal(view.visible, false);
  assert.equal(events.at(-1).type, "presentation-requested");
  manager.activate(target.id, "owner", "fixture-window");
  assert.equal(view.visible, false, "activation cannot expose the initial full-window viewport over chat");
  const capture = manager.executeControlCommand({ action: "screenshot", target_id: target.id, conversation_id: "owner", window_instance_id: "fixture-window" });
  assert.equal(view.webContents.captureCalls, 0);
  manager.setBounds({ id: target.id, conversation_id: "owner", x: 200, y: 80, width: 500, height: 600, window_instance_id: "fixture-window" });
  assert.equal(view.visible, true);
  const result = await capture;
  assert.equal(result.width, 500);
  assert.equal(result.height, 600);
  assert.equal(Buffer.from(result.data, "base64").toString(), "actual-frame");
  assert.equal(view.webContents.captureCalls, 1);
  manager.disposeAll();
});

test("device emulation follows the centred visual frame through host zoom, hidden resizing and exit", async () => {
  const { manager, views, ownerWindow } = browserHarness();
  ownerWindow.webContents.getZoomFactor = () => 1.3;
  ownerWindow.getContentBounds = () => ({ width: 2000, height: 1600 });
  const target = { id: "device-page", conversation_id: "device-owner", window_instance_id: "fixture-window" };
  await manager.create({ ...target, url: "about:blank" });
  manager.activate(target.id, target.conversation_id, target.window_instance_id);
  manager.setBounds({ ...target, x: 100, y: 80, width: 390, height: 600, viewport: { width: 390, height: 600, mobile: false, scale: 1 } });
  const view = views[0];
  assert.deepEqual({ ...view.bounds }, { x: 130, y: 104, width: 507, height: 780 });
  assert.equal(view.visible, true);
  assert.equal(view.webContents.emulation.scale, 1.3);
  assert.deepEqual({ ...view.webContents.emulation.viewSize }, { width: 390, height: 600 });
  manager.setBounds({ ...target, x: 100, y: 80, width: 0, height: 0, viewport: { width: 500, height: 800, mobile: false, scale: 0.75 } });
  assert.equal(view.visible, false);
  assert.equal(view.webContents.emulation.scale, 0.75 * 1.3);
  assert.deepEqual({ ...view.webContents.emulation.viewSize }, { width: 500, height: 800 });
  manager.setBounds({ ...target, x: 100, y: 80, width: 375, height: 600, viewport: { width: 500, height: 800, mobile: false, scale: 0.75 } });
  assert.equal(view.visible, true);
  assert.deepEqual({ ...view.bounds }, { x: 130, y: 104, width: 487, height: 780 });
  manager.setBounds({ ...target, x: 100, y: 80, width: 0, height: 0, viewport: null });
  assert.equal(view.webContents.emulation, null);
  manager.setBounds({ ...target, x: 0, y: 0, width: 600, height: 500, viewport: null });
  assert.equal(view.visible, true);
  assert.deepEqual({ ...view.bounds }, { x: 0, y: 0, width: 780, height: 650 });
  manager.disposeAll();
});

for (const terminal of ["cancelled", "closed"]) test(`screenshot presentation wait is released when ${terminal}`, async () => {
  const { manager, views } = browserHarness();
  await manager.create({ id: "capture", conversation_id: "owner", url: "about:blank", window_instance_id: "fixture-window" });
  const controller = new AbortController();
  const capture = manager.executeControlCommand({ action: "screenshot", target_id: "capture", conversation_id: "owner", window_instance_id: "fixture-window" }, { signal: controller.signal });
  const failed = assert.rejects(capture, /cancelled|closed/);
  if (terminal === "cancelled") controller.abort(new Error("capture cancelled"));
  else manager.close({ id: "capture", conversation_id: "owner", window_instance_id: "fixture-window" });
  await failed;
  assert.equal(views[0].webContents.captureCalls, 0);
  manager.disposeAll();
});

test("background navigation preserves the selected owner's visible browser", async () => {
  const { manager, views } = browserHarness();
  await manager.create({ id: "a", conversation_id: "A", url: "about:blank", window_instance_id: "fixture-window" });
  await manager.create({ id: "b", conversation_id: "B", url: "about:blank", window_instance_id: "fixture-window" });
  manager.activate("b", "B", "fixture-window");
  manager.setBounds({ id: "b", conversation_id: "B", x: 0, y: 0, width: 600, height: 400, window_instance_id: "fixture-window" });
  await manager.executeControlCommand({ action: "navigate", target_id: "a", conversation_id: "A", url: "about:blank", window_instance_id: "fixture-window" });
  assert.equal(views[0].visible, false);
  assert.equal(views[1].visible, true);
  await manager.executeControlCommand({ action: "navigate", target_id: "b", conversation_id: "B", url: "about:blank", window_instance_id: "fixture-window" });
  assert.equal(views[1].visible, true);
});

for (const scope of ["tab", "conversation", "all"]) test(`closing ${scope} cancels an unpublished navigation`, async () => {
  const { manager, views, resolveDns, dnsStarted } = browserHarness();
  const pending = manager.create({ id: "pending", conversation_id: "A", url: "https://pending.example/", window_instance_id: "fixture-window" });
  const cancelled = assert.rejects(pending, /cancelled/);
  await dnsStarted;
  if (scope === "tab") manager.close({ id: "pending", conversation_id: "A", window_instance_id: "fixture-window" });
  else if (scope === "conversation") manager.closeConversation("A", "fixture-window");
  else manager.disposeAll();
  resolveDns();
  await cancelled;
  assert.equal(views.length, 0);
  assert.equal(manager.listTargets("A", "fixture-window").length, 0);
});

for (const action of ["pick_element", "pick_region"]) test(`${action} gives Escape to the selected native page before starting selection`, async () => {
  const { manager, views } = browserHarness();
  await manager.create({ id: "design", conversation_id: "A", url: "about:blank", window_instance_id: "fixture-window" });
  const result = await manager.executeControlCommand({ action, target_id: "design", conversation_id: "A", window_instance_id: "fixture-window" });
  assert.equal(views[0].webContents.pickerCalls[0], "focus");
  assert.match(views[0].webContents.pickerCalls[1], /Escape/);
  assert.equal(result.ok, true);
  assert.equal(result.value, null);
});

test("annotation requests require the active UI owner, use an isolated world and reject a superseded page", async () => {
  const { manager, views } = browserHarness();
  const target = { id: "annotation", conversation_id: "A", window_instance_id: "fixture-window", url: "about:blank" };
  await manager.create(target);
  const command = { action: "pick_annotation", target_id: target.id, conversation_id: "A", window_instance_id: "fixture-window" };
  const control = () => ({ annotationRequestId: "picker-1", expectedUrl: target.url });
  const contents = views[0].webContents;
  const scripts = [];
  let selected;
  contents.executeJavaScriptInIsolatedWorld = (id, [{ code }], userGesture) => {
    scripts.push({ id, code, userGesture });
    return new Promise(resolve => { selected = resolve; });
  };
  await assert.rejects(manager.executeControlCommand(command), /owned browser annotation/);
  await assert.rejects(manager.executeControlCommand({ ...command, conversation_id: "B" }, control()), /another conversation/);
  await assert.rejects(manager.executeControlCommand({ ...command, window_instance_id: "other-window" }, control()), /No embedded browser tab/);
  await assert.rejects(manager.executeControlCommand(command, { ...control(), expectedUrl: "https://unowned.example" }), /页面已经变化/);
  assert.deepEqual(scripts, []);
  manager.setBounds({ ...target, x: 0, y: 0, width: 400, height: 320 });
  manager.activate(target.id, target.conversation_id, target.window_instance_id);
  const pending = manager.executeControlCommand(command, control());
  assert.deepEqual(contents.pickerCalls, ["focus"]);
  assert.equal(scripts[0].id, 1001);
  assert.equal(scripts[0].userGesture, false);
  assert.match(scripts[0].code, /picker-1/);
  assert.match(scripts[0].code, /isTrusted/);
  contents.mainFrame.frameToken += "-replacement";
  selected({ selector: "#old" });
  assert.equal((await pending).value, null);
  const restart = manager.executeControlCommand(command, control());
  const lateSelection = selected;
  const dismiss = { ...command, action: "cancel_annotation" };
  assert.equal((await manager.executeControlCommand(dismiss, { ...control(), annotationRequestId: "old" })).value, false);
  assert.equal(scripts.length, 2);
  const cancel = manager.executeControlCommand(dismiss, control());
  assert.deepEqual(contents.pickerCalls, ["focus", "focus"]);
  assert.equal(scripts[2].id, scripts[0].id);
  assert.match(scripts[2].code, /requestId !== "picker-1"/);
  selected(true);
  lateSelection({ selector: "#too-late" });
  assert.equal((await cancel).value, true);
  assert.equal((await restart).value, null);
});

test("native guest address shortcut returns keyboard focus to its owner before invoking the registered menu command", async () => {
  for (const platform of ["darwin", "win32", "linux"]) {
    const calls = [];
    const item = { enabled: true, accelerator: "CommandOrControl+L", click: () => calls.push("command") };
    const menu = { getMenuItemById: id => id === "minicode-shortcut-browserAddress" ? item : null };
    const h = browserHarness({}, { platform, menu });
    const target = { id: "address", conversation_id: "owner", window_instance_id: "fixture-window", url: "about:blank" };
    await h.manager.create(target);
    h.ownerWindow.webContents.focus = () => calls.push("owner");
    const guest = h.views[0].webContents;
    guest.isFocused = () => true;
    const press = (change = {}) => guest.emit("before-input-event", { preventDefault: () => calls.push("prevent") }, {
      type: "keyDown", key: "l", code: "KeyL", meta: platform === "darwin", control: platform !== "darwin", ...change,
    });
    press();
    h.manager.setBounds({ ...target, x: 0, y: 0, width: 600, height: 400 });
    h.manager.activate(target.id, target.conversation_id, target.window_instance_id);
    press({ isComposing: true });
    press({ type: "keyUp" });
    press({ shift: true });
    press({ key: "ArrowLeft", code: "ArrowLeft" });
    item.enabled = false;
    press();
    item.enabled = true;
    item.accelerator = "CommandOrControl+K";
    press();
    item.accelerator = "CommandOrControl+L";
    guest.isFocused = () => false;
    press();
    assert.deepEqual(calls, []);
    guest.isFocused = () => true;
    press();
    assert.deepEqual(calls, ["prevent", "owner", "command"]);
    calls.length = 0;
    item.accelerator = "CommandOrControl+Shift+K";
    press();
    press({ key: "K", code: "KeyK", shift: true, isAutoRepeat: true });
    press({ key: "K", code: "KeyK", shift: true });
    assert.deepEqual(calls, ["prevent", "prevent", "owner", "command"]);
    calls.length = 0;
    h.ownerWindow.isDestroyed = () => true;
    press({ key: "K", code: "KeyK", shift: true });
    assert.deepEqual(calls, []);
  }
});

test("a shifted address binding leaves the old macOS chord with the guest without disabling the next menu accelerator", async () => {
  const item = { enabled: true, accelerator: "CommandOrControl+Shift+L", click: () => assert.fail("unexpected address command") };
  const other = { enabled: false, accelerator: "Command+L" };
  const menu = {
    items: [{ enabled: true, submenu: { items: [item, other] } }],
    getMenuItemById: id => id === "minicode-shortcut-browserAddress" ? item : null,
  };
  const h = browserHarness({}, { platform: "darwin", menu });
  const target = { id: "rebind", conversation_id: "owner", window_instance_id: "fixture-window", url: "about:blank" };
  await h.manager.create(target);
  h.manager.setBounds({ ...target, x: 0, y: 0, width: 600, height: 400 });
  h.manager.activate(target.id, target.conversation_id, target.window_instance_id);
  const guest = h.views[0].webContents;
  guest.isFocused = () => true;
  let ignoreMenu = false;
  guest.setIgnoreMenuShortcuts = value => { ignoreMenu = value; };
  const press = (key, code) => guest.emit("before-input-event", { preventDefault: () => assert.fail("guest key was consumed") }, {
    type: "keyDown", key, code, meta: true, shift: false,
  });
  press("l", "KeyL");
  assert.equal(ignoreMenu, true);
  press("ArrowLeft", "ArrowLeft");
  assert.equal(ignoreMenu, false);
  other.enabled = true;
  press("l", "KeyL");
  assert.equal(ignoreMenu, false, "the unshifted command was reassigned");
  other.enabled = false;
  item.accelerator = "CommandOrControl+Shift+K";
  press("l", "KeyL");
  assert.equal(ignoreMenu, false);
  press("k", "KeyK");
  assert.equal(ignoreMenu, true);
  guest.emit("blur");
  assert.equal(ignoreMenu, false);
});

test("a presented page resolves tab positions from its owner even when the command also has a menu item", async () => {
  const menu = { items: [{ id: "minicode-shortcut-focusTab1", enabled: true, accelerator: "CommandOrControl+1" }] };
  const h = browserHarness({}, { platform: "darwin", menu });
  const state = { shortcutRecording: false, acceleratorBindings: { focusTab1: ["CommandOrControl+1"], thread1: ["Ctrl+1"] } };
  h.manager.init({ getWindowMenuState: win => { assert.equal(win, h.ownerWindow); return state; } });
  const target = { id: "owned-keymap", conversation_id: "source-owner", window_instance_id: "fixture-window", url: "about:blank" };
  await h.manager.create(target);
  h.manager.setBounds({ ...target, x: 0, y: 0, width: 600, height: 400 });
  h.manager.activate(target.id, target.conversation_id, target.window_instance_id);
  const guest = h.views[0].webContents;
  const press = (key, modifiers) => {
    let prevented = false;
    guest.emit("before-input-event", { preventDefault() { prevented = true; } }, { type: "keyDown", key, ...modifiers });
    return prevented;
  };
  assert.equal(press("1", { meta: true }), true);
  state.acceleratorBindings.focusTab1 = ["CommandOrControl+Shift+8", "Ctrl+Alt+P"];
  state.acceleratorBindings.thread1 = [];
  menu.items[0].accelerator = "CommandOrControl+Shift+8";
  assert.equal(press("1", { meta: true }), false);
  assert.equal(press("1", { control: true }), false);
  assert.equal(press("*", { code: "Digit8", meta: true, shift: true }), true);
  assert.equal(press("π", { code: "KeyP", control: true, alt: true }), true);
  assert.equal(press("*", { code: "Digit8", meta: true, shift: true, isAutoRepeat: true }), false);
  state.acceleratorBindings.focusTab1 = [];
  state.acceleratorBindings.thread9 = ["Alt+1"];
  assert.equal(press("*", { code: "Digit8", meta: true, shift: true }), false);
  assert.equal(press("¡", { code: "Digit1", alt: true }), true);
  state.shortcutRecording = true;
  assert.equal(press("¡", { code: "Digit1", alt: true }), false);
  state.shortcutRecording = false;
  state.acceleratorBindings.focusTab1 = ["P", "Shift+P", "CommandOrControl+K CommandOrControl+P"];
  assert.equal(press("p", {}), false);
  assert.equal(press("P", { shift: true }), false);
  assert.equal(press("k", { meta: true }), false);
  const routed = h.events.filter(e => e.type === "numbered-shortcut");
  assert.deepEqual(routed.map(e => structuredClone(e.numberedShortcut)), [
    { target: "tabs", index: 0 }, { target: "tabs", index: 0 }, { target: "tabs", index: 0 }, { target: "sidebar", index: 8 },
  ]);
  assert.ok(routed.every(e => e.conversationId === target.conversation_id && e.id === target.id));
});

test("native guest navigation shortcuts use the saved primary target and the actual original owner on Windows", async () => {
  const h = browserHarness({}, { platform: "win32" });
  let primaryNumberShortcutTarget = "tabs";
  h.manager.init({ getShortcutPreferences: () => ({ primaryNumberShortcutTarget }) });
  const target = { id: "numbers", conversation_id: "source-owner", window_instance_id: "fixture-window", url: "about:blank" };
  await h.manager.create(target);
  h.manager.setBounds({ ...target, x: 0, y: 0, width: 600, height: 400 });
  h.manager.activate(target.id, target.conversation_id, target.window_instance_id);
  const contents = h.views[0].webContents;
  let prevented = 0;
  const key = (change) => contents.emit("before-input-event", { preventDefault() { prevented++; } }, { key: "2", type: "keyDown", control: false, meta: false, alt: false, shift: false, ...change });
  key({ control: true }); key({ alt: true });
  primaryNumberShortcutTarget = "sidebar";
  key({ control: true }); key({ alt: true });
  assert.deepEqual(h.events.filter(event => event.type === "numbered-shortcut").map(event => ({ id: event.id, owner: event.conversationId, ...structuredClone(event.numberedShortcut) })), [
    { id: "numbers", owner: "source-owner", target: "tabs", index: 1 },
    { id: "numbers", owner: "source-owner", target: "sidebar", index: 1 },
    { id: "numbers", owner: "source-owner", target: "sidebar", index: 1 },
    { id: "numbers", owner: "source-owner", target: "tabs", index: 1 },
  ]);
  for (const input of [{ control: true, shift: true }, { control: true, alt: true }, { control: true, meta: true }, { key: "0", control: true }, { type: "keyUp", control: true }, { control: true, isComposing: true }, {}]) key(input);
  h.manager.setBounds({ ...target, x: 0, y: 0, width: 0, height: 0 });
  key({ control: true });
  assert.equal(prevented, 4);
  assert.equal(h.events.filter(event => event.type === "numbered-shortcut").length, 4);
});

test("native guest navigation shortcuts use Command and Control as opposite targets on macOS", async () => {
  const h = browserHarness({}, { platform: "darwin" });
  h.manager.init({ getShortcutPreferences: () => ({ primaryNumberShortcutTarget: "tabs" }) });
  const target = { id: "mac-numbers", conversation_id: "mac-owner", window_instance_id: "fixture-window", url: "about:blank" };
  await h.manager.create(target); h.manager.setBounds({ ...target, x: 0, y: 0, width: 600, height: 400 }); h.manager.activate(target.id, target.conversation_id, target.window_instance_id);
  let prevented = 0;
  for (const modifiers of [{ meta: true }, { control: true }, { alt: true }, { control: true, meta: true }]) {
    h.views[0].webContents.emit("before-input-event", { preventDefault() { prevented++; } }, { type: "keyDown", key: "9", ...modifiers });
  }
  assert.deepEqual(h.events.filter(event => event.type === "numbered-shortcut").map(event => structuredClone(event.numberedShortcut)), [{ target: "tabs", index: 8 }, { target: "sidebar", index: 8 }]);
  assert.equal(prevented, 2);
});

test("native guest navigation shortcuts give an installed application accelerator its original priority", async () => {
  const menu = { items: [{ enabled: true, submenu: { items: [{ enabled: true, accelerator: "CommandOrControl+2" }] } }] };
  const h = browserHarness({}, { platform: "win32", menu });
  h.manager.init({ getShortcutPreferences: () => ({ primaryNumberShortcutTarget: "tabs" }) });
  const target = { id: "bound-numbers", conversation_id: "source-owner", window_instance_id: "fixture-window", url: "about:blank" };
  await h.manager.create(target); h.manager.setBounds({ ...target, x: 0, y: 0, width: 600, height: 400 }); h.manager.activate(target.id, target.conversation_id, target.window_instance_id);
  let prevented = 0;
  h.views[0].webContents.emit("before-input-event", { preventDefault() { prevented++; } }, { type: "keyDown", key: "2", control: true });
  assert.equal(prevented, 0);
  assert.equal(h.events.some(event => event.type === "numbered-shortcut"), false);
  menu.items[0].submenu.items[0].enabled = false;
  h.views[0].webContents.emit("before-input-event", { preventDefault() { prevented++; } }, { type: "keyDown", key: "2", control: true });
  assert.equal(prevented, 1);
});

test("native guest external link clicks consume only the exact saved modifier gesture", async () => {
  const h = browserHarness({}, { platform: "win32" });
  let externalBrowserLinkShortcut = "primary";
  h.manager.init({ getShortcutPreferences: () => ({ externalBrowserLinkShortcut }), lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "link-page", conversation_id: "original-owner", window_instance_id: "fixture-window", url: "https://example.com/source" };
  await h.manager.create(target); h.manager.setBounds({ ...target, x: 0, y: 0, width: 600, height: 400 }); h.manager.activate(target.id, target.conversation_id, target.window_instance_id);
  const contents = h.views[0].webContents;
  const click = (modifiers) => h.manager.handleLinkClick({ sender: contents, senderFrame: contents.mainFrame }, { documentUrl: contents.url, url: "https://destination.example/exact-link", modifiers: { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...modifiers } });
  assert.equal(click({ ctrlKey: true }), true);
  for (const modifiers of [{ ctrlKey: true, shiftKey: true }, { ctrlKey: true, altKey: true }, { metaKey: true }, {}]) assert.equal(click(modifiers), false);
  externalBrowserLinkShortcut = "alt";
  assert.equal(click({ altKey: true }), true); assert.equal(click({ altKey: true, shiftKey: true }), false);
  externalBrowserLinkShortcut = "primaryShift";
  assert.equal(click({ ctrlKey: true, shiftKey: true }), true); assert.equal(click({ ctrlKey: true }), false);
  externalBrowserLinkShortcut = "unassigned";
  assert.equal(click({ ctrlKey: true }), false);
  assert.deepEqual(h.events.filter(event => event.type === "external-link-request").map(event => ({ id: event.id, owner: event.conversationId, url: event.requestedUrl })), Array.from({ length: 3 }, () => ({ id: "link-page", owner: "original-owner", url: "https://destination.example/exact-link" })));
});

test("native guest external link clicks reject old documents, other frames, hidden owners and unsupported targets", async () => {
  const h = browserHarness({}, { platform: "win32" });
  h.manager.init({ getShortcutPreferences: () => ({ externalBrowserLinkShortcut: "primary" }), lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "scoped-link", conversation_id: "original-owner", window_instance_id: "fixture-window", url: "https://example.com/source" };
  await h.manager.create(target); h.manager.setBounds({ ...target, x: 0, y: 0, width: 600, height: 400 }); h.manager.activate(target.id, target.conversation_id, target.window_instance_id);
  const contents = h.views[0].webContents;
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const request = { documentUrl: contents.url, url: "https://destination.example/clicked", modifiers: { ctrlKey: true, metaKey: false, altKey: false, shiftKey: false } };
  assert.equal(h.manager.handleLinkClick({ ...event, sender: { id: 999 } }, request), false);
  assert.equal(h.manager.handleLinkClick({ ...event, senderFrame: { url: contents.url } }, request), false);
  assert.equal(h.manager.handleLinkClick(event, { ...request, documentUrl: "https://example.com/previous" }), false);
  for (const url of ["file:///C:/secret.txt", "javascript:alert(1)", "mailto:someone@example.com", "about:blank"]) assert.equal(h.manager.handleLinkClick(event, { ...request, url }), false);
  contents.mainFrame.detached = true;
  assert.equal(h.manager.handleLinkClick(event, request), false); contents.mainFrame.detached = false;
  contents.mainFrame.url = "https://example.com/replaced";
  assert.equal(h.manager.handleLinkClick(event, request), false); contents.mainFrame.url = contents.url;
  const other = { id: "other-owner-page", conversation_id: "other-owner", window_instance_id: "fixture-window", url: "about:blank" };
  await h.manager.create(other); h.manager.setBounds({ ...other, x: 0, y: 0, width: 600, height: 400 }); h.manager.activate(other.id, other.conversation_id, other.window_instance_id);
  assert.equal(h.manager.handleLinkClick(event, request), false);
  h.manager.close(target);
  assert.equal(h.manager.handleLinkClick(event, request), false);
  assert.equal(h.events.some(event => event.type === "external-link-request"), false);
});

test("native guest external link clicks match Command on macOS without substituting Control", async () => {
  const h = browserHarness({}, { platform: "darwin" });
  h.manager.init({ getShortcutPreferences: () => ({ externalBrowserLinkShortcut: "primary" }), lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "mac-links", conversation_id: "original-owner", window_instance_id: "fixture-window", url: "https://example.com/source" };
  await h.manager.create(target); h.manager.setBounds({ ...target, x: 0, y: 0, width: 600, height: 400 }); h.manager.activate(target.id, target.conversation_id, target.window_instance_id);
  const contents = h.views[0].webContents;
  const request = { documentUrl: contents.url, url: "https://destination.example/clicked", modifiers: { ctrlKey: false, metaKey: true, altKey: false, shiftKey: false } };
  assert.equal(h.manager.handleLinkClick({ sender: contents, senderFrame: contents.mainFrame }, request), true);
  assert.equal(h.manager.handleLinkClick({ sender: contents, senderFrame: contents.mainFrame }, { ...request, modifiers: { ...request.modifiers, ctrlKey: true, metaKey: false } }), false);
});

function captureParentHarness(script, withholdTermination = false) {
  const os = require("node:os");
  const { spawn } = require("node:child_process");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-capture-parent-audit-"));
  const signals = [];
  let run, options, profile, child, kill, closed, resolveReady;
  let stdout = "", stderr = "";
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const write = (channel, chunk) => {
    if (channel === "stdout") stdout += chunk; else stderr += chunk;
    if (stdout.includes("[capture] controlled child ready") && stderr.includes("controlled child diagnostic")) resolveReady();
  };
  const captureTest = require.resolve("../e2e/browser-capture.test.js");
  vm.runInNewContext(fs.readFileSync(captureTest, "utf8"), {
    __dirname: path.dirname(captureTest), __filename: captureTest, setTimeout, clearTimeout,
    process: { env: {}, platform: process.platform, stdout: { write: chunk => write("stdout", chunk) }, stderr: { write: chunk => write("stderr", chunk) } },
    require(name) {
      if (name === "node:test") return { test(_name, value, callback) { options = value; run = callback; } };
      if (name === "electron") return "unused-electron-fixture";
      if (name === "node:os") return { ...os, tmpdir: () => root };
      if (name === "node:fs") return { ...fs, mkdtempSync(prefix) { profile = makeTestDirectory(prefix); return profile; } };
      if (name === "node:child_process") return { spawn() {
        child = spawn(process.execPath, ["-e", script], { cwd: desktopRoot, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        kill = child.kill.bind(child);
        child.kill = signal => { signals.push(signal); return withholdTermination && signal === "SIGTERM" ? true : kill(signal); };
        closed = require("node:events").once(child, "close");
        return child;
      } };
      return require(name);
    },
  }, { filename: "browser-capture.test.js" });
  return { run: () => run(), ready, signals, get options() { return options; }, get child() { return child; },
    get profile() { return profile; }, get stdout() { return stdout; }, get stderr() { return stderr; },
    async cleanup() {
      if (child && child.exitCode === null && child.signalCode === null) kill("SIGKILL");
      if (closed) await closed;
      assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
      assert.ok(path.basename(root).startsWith("minicode-capture-parent-audit-"));
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

const captureChildOutput = "process.stdout.write('[capture] controlled child ready\\n'); process.stderr.write('controlled child diagnostic\\n'); ";

test("capture fixture forwards its real child diagnostics live and waits for successful stdio close", async () => {
  const h = captureParentHarness(captureChildOutput + "setTimeout(() => process.exit(0), 100);");
  try {
    const running = h.run();
    await h.ready;
    assert.match(h.stdout, /controlled child ready/);
    assert.match(h.stderr, /controlled child diagnostic/);
    assert.equal(h.child.exitCode, null);
    await running;
    assert.equal(h.options.timeout, 25000);
    assert.equal(fs.existsSync(h.profile), false);
    assert.deepEqual(h.signals, []);
  } finally { await h.cleanup(); }
});

test("capture fixture preserves the original failure and profile after the owned child closes", async () => {
  const h = captureParentHarness(captureChildOutput + "process.stderr.write('native fixture failure\\n'); process.exit(1);");
  try {
    await assert.rejects(h.run(), /native fixture failure/);
    assert.equal(fs.existsSync(h.profile), true);
    assert.ok(h.stderr.includes(`[capture] failed profile retained: ${h.profile}`));
    assert.deepEqual(h.signals, []);
  } finally { await h.cleanup(); }
});

test("capture fixture deadline reaps its original child when termination produces no close", { timeout: 25000 }, async () => {
  const h = captureParentHarness(captureChildOutput + "setInterval(() => {}, 1000);", true);
  try {
    const running = h.run();
    await h.ready;
    await assert.rejects(running, /Electron browser capture timed out after 20000ms/);
    assert.deepEqual(h.signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(h.child.signalCode, "SIGKILL");
    assert.equal(h.child.stdout.closed, true);
    assert.equal(h.child.stderr.closed, true);
    assert.equal(fs.existsSync(h.profile), true);
    assert.ok(h.stderr.includes(`[capture] failed profile retained: ${h.profile}`));
  } finally { await h.cleanup(); }
});


for (const change of ["document", "permission", "retired-owner"]) test(`captured Browser admission rejects the original ${change} change before page execution`, async () => {
  const h = browserHarness();
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "captured-admission", target_id: "captured-admission", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  const contents = h.views[0].webContents;
  const control = { agentControl: { id: "captured-admission-owner", turnId: "original-turn" } };
  const payload = { ...target, action: "evaluate", expression: "document.title" };
  h.manager.setBrowserSettings({ browserUse: { operation: "default", resource: "origin", value: "allow" } });
  const capture = h.manager.captureControlRequest(payload, control);
  if (change === "document") contents.emit("did-navigate", {}, "https://example.com/next");
  else if (change === "permission") h.manager.setBrowserSettings({ browserUse: { operation: "default", resource: "origin", value: "ask" } });
  else h.manager.releaseAgentControl({ ...target, control: control.agentControl });
  try {
    await assert.rejects(h.manager.executeControlCommand(payload, { ...control, browserCapture: capture }),
      change === "retired-owner" ? /original Browser control owner has retired/ : /original Browser page changed|permissions changed/);
    assert.equal(contents.pickerCalls.length, 0);
  } finally { h.manager.disposeAll(); }
});

test("Browser Use session grants are scoped to one window and conversation and expire when disabled", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  const source = { ...h.source, conversation_id: "owner" };
  const other = { ...source, id: "other-page", conversation_id: "other" };
  const receiver = { ...source, window_instance_id: h.target.window_instance_id };
  for (const page of [source, other, receiver]) await h.manager.create({ ...page, url: "https://site.example/page" });
  h.manager.setBrowserSettings({ browserUse: { operation: "preferences", fullCdpAccessEnabled: true } });
  const control = { agentControl: { id: "control", turnId: "turn" } };
  const payload = page => ({ ...page, target_id: page.id, action: "cdp", method: "Page.getLayoutMetrics", params: {} });
  const decisions = page => Array.from(h.manager.captureControlRequest(payload(page), control).subjects, s => s.decision);
  blobDebugger(h.views[0].webContents);
  assert.deepEqual(decisions(source), ["ask", "ask"]);
  await h.executeCaptured(payload(source), control);
  h.manager.setBrowserSettings({ promptForDownloadLocation: true });
  h.manager.setSitePolicy({ category: "notifications", origin: "https://site.example", setting: "block" });
  assert.deepEqual(decisions(source), ["allow", "allow"]);
  assert.deepEqual(decisions(other), ["ask", "ask"]);
  assert.deepEqual(decisions(receiver), ["ask", "ask"]);
  h.manager.setBrowserSettings({ browserEnabled: false });
  assert.throws(() => decisions(source), /disabled/);
  h.manager.setBrowserSettings({ browserEnabled: true });
  assert.deepEqual(decisions(source), ["ask", "ask"]);
});

for (const change of ["disable", "policy", "session", "window", "profile"]) {
  test(`Browser Use rejects a late approval after a ${change} change even when identifiers are reused`, async t => {
    const h = permissionWindows();
    t.after(() => h.manager.disposeAll());
    const { conversation_id, window_instance_id } = h.source;
    const control = { agentControl: { id: "pending", turnId: "original" } };
    const payload = { conversation_id, window_instance_id, action: "create_tab", url: "https://site.example/request" };
    const capture = () => h.manager.captureControlRequest(payload, control);
    const pending = structuredClone(capture());
    assert.equal(pending.decision, "ask");
    if (change === "disable") {
      h.manager.setBrowserSettings({ browserEnabled: false });
      h.manager.setBrowserSettings({ browserEnabled: true });
    } else if (change === "policy") {
      const setting = value => h.manager.setBrowserSettings({ browserUse: { operation: "default", resource: "origin", value } });
      setting("block");
      assert.equal(capture().decision, "deny");
      setting("ask");
    } else if (change === "session") h.manager.closeConversation(conversation_id, window_instance_id);
    else if (change === "window") h.manager.releaseWindow(window_instance_id);
    else h.manager.init({ browserSettingsPath: path.join(makeTestDirectory(path.join(os.tmpdir(), "mc-profile-")), "settings.json") });
    assert.equal(capture().decision, "ask");
    await assert.rejects(h.manager.executeControlCommand(payload, { ...control, browserCapture: pending }),
      /permissions changed|control owner has retired/);
    assert.equal(h.views.length, 0);
    assert.equal(capture().decision, "ask");
    assert.equal((await h.executeCaptured(payload, control)).ok, true);
    assert.equal(capture().decision, "allow");
  });
}

for (const step of ["approve", "decline", "disable", "retire", "reassign", "move", "return"]) {
  test(`Browser Use redirect approval remains bound to its original owner (${step})`, async t => {
    const h = permissionWindows();
    t.after(() => h.manager.disposeAll());
    await h.manager.create({ ...h.source, url: "https://site.example/" });
    h.show(h.source);
    const contents = h.views[0].webContents;
    const url = "https://next.example/page";
    const callbacks = [];
    contents.executeJavaScript = async () => {
      h.beforeRequest({ id: 41, resourceType: "mainFrame", url, webContentsId: contents.id },
        result => callbacks.push(result.cancel));
      return null;
    };
    let respond;
    const control = {
      agentControl: { id: "redirect", turnId: "turn" },
      requestBrowserApproval(subject) {
        assert.equal(subject.origin, "https://next.example");
        return new Promise(resolve => { respond = resolve; });
      },
    };
    const running = h.executeCaptured({ ...h.source, target_id: h.source.id, action: "evaluate",
      operation_id: "redirect-operation", expression: "document.title" }, control);
    await new Promise(setImmediate);
    assert.equal(typeof respond, "function");
    assert.deepEqual(callbacks, []);
    if (step === "disable") {
      h.manager.setBrowserSettings({ browserEnabled: false });
      h.manager.setBrowserSettings({ browserEnabled: true });
    }
    if (step === "retire") h.manager.releaseAgentControl({ ...h.source, control: control.agentControl });
    if (step === "reassign") h.manager.transferOwner(h.source.conversation_id, "materialized", h.source.window_instance_id);
    if (step === "move" || step === "return") assert.ok(h.move());
    if (step === "return") {
      h.show(h.target);
      assert.ok(h.manager.transferViewToWindow({ id: h.target.id,
        fromWindowInstanceId: h.target.window_instance_id, toWindowInstanceId: h.source.window_instance_id,
        fromConversationId: h.target.conversation_id, toConversationId: h.source.conversation_id }));
      h.show(h.source);
    }
    respond(step !== "decline");
    if (step === "approve") assert.equal((await running).ok, true);
    else await assert.rejects(running, /declined|permissions changed|control owner has retired|original Browser page/);
    assert.deepEqual(callbacks, [step !== "approve"]);
    const decision = page => h.manager.captureControlRequest({
      conversation_id: page.conversation_id, window_instance_id: page.window_instance_id, action: "create_tab", url,
    }, { agentControl: { id: "fresh", turnId: "next" } }).decision;
    assert.equal(decision(h.source), step === "approve" ? "allow" : "ask");
    assert.equal(decision(h.target), "ask");
    assert.equal(decision({ ...h.source, conversation_id: "materialized" }), "ask");
  });
}

test("Browser Use bridge rejects a pre-disable approval and accepts a freshly captured command", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  await h.manager.create({ ...h.source, url: "https://site.example/page" });
  bridge.init({ token: "bridge-test-token", manager: h.manager });
  const endpoint = await bridge.start();
  try {
    const payload = { action: "evaluate", expression: "document.title", target_id: h.source.id,
      conversation_id: h.source.conversation_id, window_instance_id: h.source.window_instance_id, window_binding_token: "fixture-binding" };
    const capture = operation_id => captureBridgeCommand(endpoint, { ...payload, operation_id });
    const submit = async captured => {
      const response = await fetch(`${endpoint}/v1/command`, { method: "POST",
        headers: { authorization: "Bearer bridge-test-token" }, body: JSON.stringify(captured) });
      return response.json();
    };
    const stale = await capture("pre-disable");
    h.manager.setBrowserSettings({ browserEnabled: false });
    h.manager.setBrowserSettings({ browserEnabled: true });
    const rejected = await submit(stale);
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /permissions changed/);
    assert.equal(h.views[0].webContents.pickerCalls.length, 0);
    const accepted = await submit(await capture("post-enable"));
    assert.equal(accepted.ok, true);
    assert.equal(h.views[0].webContents.pickerCalls.length, 1);
  } finally { await bridge.stop(); }
});

test("raw CDP captures every affected origin and a real destination decline prevents native dispatch", async () => {
  const h = browserHarness();
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "raw-cdp", target_id: "raw-cdp", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  const contents = h.views[0].webContents, debuggerApi = blobDebugger(contents);
  const approvals = [];
  const control = { agentControl: { id: "raw-cdp-owner", turnId: "original-turn" },
    async requestBrowserApproval(subject) { approvals.push(subject); return false; } };
  h.manager.setBrowserSettings({ browserUse: { operation: "preferences", fullCdpAccessEnabled: true } });
  const payload = { ...target, action: "cdp", method: "Network.setCookie", params: { name: "original", value: "value", url: "https://other.example/" } };
  const capture = h.manager.captureControlRequest(payload, control);
  assert.deepEqual(structuredClone(capture.subjects).map(subject => [subject.resource, subject.url]), [
    ["origin", "https://example.com/"], ["fullCdp", "https://example.com/"], ["fullCdp", "https://other.example/"],
  ]);
  try {
    await assert.rejects(h.manager.executeControlCommand(payload, { ...control, browserCapture: capture }), /access to https:\/\/other.example was declined/);
    assert.equal(approvals.length, 1); assert.equal(approvals[0].resource, "origin");
    assert.deepEqual(debuggerApi.methods, []);
    assert.throws(() => h.manager.captureControlRequest({ ...payload, method: "DOM.setFileInputFiles", params: {} }, control), /Use upload_files/);
  } finally { h.manager.disposeAll(); }
});

test("the actual file chooser binds its original native node and upload consumes that same captured chooser", async () => {
  const h = browserHarness();
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const target = { id: "original-upload", target_id: "original-upload", conversation_id: "owner", window_instance_id: "fixture-window" };
  await h.manager.create({ ...target, url: "https://example.com/" });
  const contents = h.views[0].webContents, debuggerApi = blobDebugger(contents);
  const nativeUploads = [];
  debuggerApi.sendCommand = async (method, params) => {
    debuggerApi.methods.push(method);
    if (method === "Page.setInterceptFileChooserDialog" && params.enabled) {
      debuggerApi.emit("message", {}, "Page.fileChooserOpened", { backendNodeId: 777, mode: "selectMultiple" }, "child-session");
      debuggerApi.emit("message", {}, "Page.fileChooserOpened", { backendNodeId: 42, mode: "selectSingle" }, "");
    }
    if (method === "DOM.setFileInputFiles") nativeUploads.push(params);
    return {};
  };
  const control = { agentControl: { id: "original-upload-owner", turnId: "original-turn" } };
  try {
    const opened = await h.executeCaptured({ ...target, action: "wait_for_file_chooser", timeout_ms: 200 }, control);
    assert.equal(opened.value.is_multiple, false);
    assert.equal(debuggerApi.listenerCount("message"), 1, "only the original debugger owner remains after the chooser wait");
    const payload = { ...target, action: "upload_files", file_chooser_id: opened.value.file_chooser_id,
      file_paths: ["original.txt"], controller_file_paths: ["/original/workspace/original.txt"] };
    const capture = h.manager.captureControlRequest(payload, control);
    assert.equal(capture.fileChooser.backendNodeId, 42);
    assert.equal(capture.subjects.at(-1).resource, "upload");
    const result = await h.manager.executeControlCommand(payload, { ...control, browserCapture: capture });
    assert.equal(result.value.uploaded, 1);
    assert.deepEqual(structuredClone(nativeUploads), [{ backendNodeId: 42, files: ["/original/workspace/original.txt"] }]);
    assert.throws(() => h.manager.captureControlRequest(payload, control), /original file chooser is no longer available/);
  } finally { h.manager.disposeAll(); }
});

test("runNavigationAction('focus') only focuses an active presented page in a focused window without marking manualNavigation", async () => {
  const h = browserHarness();
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  let windowFocused = true;
  h.ownerWindow.isFocused = () => windowFocused;
  const pageA = { id: "focus-a", conversation_id: "owner", window_instance_id: "fixture-window" };
  const pageB = { id: "focus-b", conversation_id: "owner", window_instance_id: "fixture-window" };
  try {
    await h.manager.create({ ...pageA, url: "https://a.example/" });
    await h.manager.create({ ...pageB, url: "https://b.example/" });
    const viewA = h.views[0];
    const contentsA = viewA.webContents;

    // Not presented yet (no bounds / not active)
    assert.equal(h.manager.runNavigationAction({ ...pageA, action: "focus" }, { manualNavigation: true }), false);
    assert.equal(contentsA.pickerCalls.length, 0);

    h.manager.setBounds({ ...pageA, x: 0, y: 0, width: 400, height: 400 });
    h.manager.setBounds({ ...pageB, x: 0, y: 0, width: 400, height: 400 });
    h.manager.activate(pageA.id, "owner", "fixture-window");
    assert.equal(h.manager.runNavigationAction({ ...pageA, action: "focus" }, { manualNavigation: true }), true);
    assert.deepEqual(contentsA.pickerCalls, ["focus"]);
    assert.equal(h.manager.assessNavigationTarget("http://192.168.1.20/", "owner", { manualNavigation: false }).allowed, false);

    // Unfocused host window refuses focus
    windowFocused = false;
    assert.equal(h.manager.runNavigationAction({ ...pageA, action: "focus" }, { manualNavigation: true }), false);
    assert.deepEqual(contentsA.pickerCalls, ["focus"]);

    // Switching active tab to pageB refuses focusing hidden pageA
    windowFocused = true;
    h.manager.activate(pageB.id, "owner", "fixture-window");
    assert.equal(h.manager.runNavigationAction({ ...pageA, action: "focus" }, { manualNavigation: true }), false);
    assert.deepEqual(contentsA.pickerCalls, ["focus"]);

    // Different owner and closed page reject cleanly
    assert.throws(() => h.manager.runNavigationAction({ ...pageA, conversation_id: "other", action: "focus" }), /another conversation/);
    h.manager.close(pageB);
    assert.throws(() => h.manager.runNavigationAction({ ...pageB, action: "focus" }), /No embedded browser tab/);
  } finally {
    h.manager.disposeAll();
  }
});

test("runNavigationAction('stop') cancels pending provisional navigation, stops webContents, and emits committed URL", async () => {
  let releasePending;
  const h = browserHarness({
    async showMessageBox() { return { response: 1 }; },
  }, {
    async loadURL(contents, url) {
      if (url.includes("/slow")) {
        await new Promise((resolve) => { releasePending = resolve; });
      } else {
        contents.url = url;
        contents.mainFrame.url = url;
      }
    },
  });
  const target = { id: "stop-tab", conversation_id: "owner", window_instance_id: "fixture-window" };
  try {
    // Pending initial creation waiting on DNS can be cancelled cleanly by stop
    const firstPending = h.manager.create({ ...target, url: "https://first.example/" });
    await h.dnsStarted;
    assert.equal(h.manager.runNavigationAction({ ...target, action: "stop" }, { manualNavigation: true }), true);
    h.resolveDns();
    await assert.rejects(firstPending, /cancelled/);

    // Existing page A navigates to provisional B; stop emits A with loading=false and blocks late DNS completion
    h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
    await h.manager.create({ ...target, url: "https://a.example/page" });
    const contents = h.views[0].webContents;
    let dnsGateResolve;
    h.manager.init({ lookupHostAddresses: () => new Promise((resolve) => { dnsGateResolve = resolve; }) });
    const navB = h.manager.navigate({ ...target, url: "https://b.example/slow-dns" });
    await new Promise(setImmediate);
    h.events.length = 0;
    assert.equal(h.manager.runNavigationAction({ ...target, action: "stop" }, { manualNavigation: true }), true);
    assert.equal(contents.stopCalls, 1);
    assert.equal(h.events.at(-1)?.type, "updated");
    assert.equal(h.events.at(-1)?.url, "https://a.example/page");
    assert.equal(h.events.at(-1)?.loading, false);
    dnsGateResolve([{ address: "93.184.216.34", family: 4 }]);
    await assert.rejects(navB, /cancelled/);
    assert.equal(contents.getURL(), "https://a.example/page");

    // In-flight loadURL can be stopped cleanly too
    h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
    const navSlow = h.manager.navigate({ ...target, url: "https://b.example/slow" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(h.manager.runNavigationAction({ ...target, action: "stop" }, { manualNavigation: true }), true);
    releasePending?.();
    await assert.rejects(navSlow, /cancelled/);
  } finally {
    h.manager.disposeAll();
  }
});

test("site policy exposes popups, automaticDownloads, pdfDocuments, insecureContent with non-uniform contracts and persists across reload", () => {
  const dir = makeTestDirectory(path.join(os.tmpdir(), "minicode-site-policy-categories-"));
  const settingsFile = path.join(dir, "settings.json");
  const h1 = browserHarness();
  h1.manager.init({ browserSettingsPath: settingsFile });
  const initial = h1.manager.getSitePolicy();
  assert.equal(initial.categories[0].id, "camera");
  assert.deepEqual(
    structuredClone(initial.categories.find(item => item.id === "popups")),
    { id: "popups", group: "content", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  );
  assert.deepEqual(
    structuredClone(initial.categories.find(item => item.id === "automaticDownloads")),
    { id: "automaticDownloads", group: "additionalPermissions", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  );
  assert.deepEqual(
    structuredClone(initial.categories.find(item => item.id === "pdfDocuments")),
    { id: "pdfDocuments", group: "additionalContent", allowedSettings: ["open-in-browser", "download"], defaultSettings: ["open-in-browser", "download"], supportsDefaultChoice: true, supportsSiteExceptions: false, prefKey: "plugins.always_open_pdf_externally" },
  );
  assert.deepEqual(
    structuredClone(initial.categories.find(item => item.id === "insecureContent")),
    { id: "insecureContent", group: "additionalContent", allowedSettings: ["allow", "block"], defaultSettings: ["block"], supportsDefaultChoice: false, supportsSiteExceptions: true },
  );
  assert.equal(initial.alwaysOpenPdfExternally, false);
  assert.equal(initial.guestMode, false);

  assert.throws(() => h1.manager.setSitePolicy({ category: "insecureContent", setting: "allow" }), /individual websites/);
  assert.throws(() => h1.manager.setSitePolicy({ origin: "https://site.example", category: "pdfDocuments", setting: "download" }), /per-site exceptions/);
  assert.throws(() => h1.manager.setSitePolicy({ category: "automaticDownloads", setting: "allow" }), /individual website/);

  h1.manager.setSitePolicy({ category: "popups", setting: "allow" });
  h1.manager.setSitePolicy({ category: "pdfDocuments", setting: "download" });
  h1.manager.setSitePolicy({ origin: "https://site.example", category: "insecureContent", setting: "allow" });
  h1.manager.setSitePolicy({ origin: "https://site.example", category: "automaticDownloads", setting: "block" });

  const h2 = browserHarness();
  h2.manager.init({ browserSettingsPath: settingsFile });
  const reloaded = h2.manager.getSitePolicy();
  assert.equal(reloaded.defaults.popups, "allow");
  assert.equal(reloaded.defaults.pdfDocuments, "download");
  assert.equal(reloaded.alwaysOpenPdfExternally, true);
  assert.equal(reloaded.sites.find(s => s.origin === "https://site.example")?.settings.insecureContent, "allow");
  assert.equal(reloaded.sites.find(s => s.origin === "https://site.example")?.settings.automaticDownloads, "block");

  h2.manager.init({ browserSettingsPath: settingsFile, guestMode: true });
  assert.equal(h2.manager.getSitePolicy().guestMode, true);
  assert.throws(() => h2.manager.setSitePolicy({ category: "pdfDocuments", setting: "open-in-browser" }), /guest mode/);
});

function browserDownload(h, contents, name) {
  let savePath = "";
  let paused = false;
  let cancelled = false;
  const item = Object.assign(new EventEmitter(), {
    getFilename: () => name,
    getURL: () => `https://site.example/${name}`,
    getTotalBytes: () => 16,
    getReceivedBytes: () => 0,
    getSavePath: () => savePath,
    setSavePath(value) { savePath = value; },
    isPaused: () => paused,
    canResume: () => paused,
    pause() { paused = true; },
    resume() { paused = false; },
    cancel() { cancelled = true; },
  });
  let prevented = false;
  h.session.listeners.get("will-download")({ preventDefault() { prevented = true; } }, item, contents);
  return { item, get prevented() { return prevented; }, get cancelled() { return cancelled; }, get paused() { return paused; } };
}

test("live downloads remain cancellable when the history file cannot be updated", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  const directory = makeTestDirectory(path.join(os.tmpdir(), "mc-history-"));
  h.manager.init({ browserSettingsPath: path.join(directory, "settings.json") });
  h.manager.setBrowserSettings({ downloadDirectory: directory });
  await h.manager.create({ ...h.source, url: "https://site.example/app" });
  h.show(h.source);
  const contents = h.views[0].webContents;
  const history = path.join(directory, "browser-downloads.json");
  const rename = fs.renameSync;
  let full = true;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (full && to === history) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    return rename(from, to);
  });
  const download = browserDownload(h, contents, "first.txt");
  const { id } = h.manager.listDownloads()[0];
  assert.equal(h.manager.listDownloads()[0].canCancel, true);
  await h.manager.runDownloadAction({ action: "cancel", id });
  assert.equal(download.cancelled, true);
  download.item.emit("done", {}, "cancelled");
  assert.equal(h.manager.listDownloads()[0].state, "cancelled");
  assert.equal(h.manager.listDownloads()[0].canCancel, false);
  assert.equal(h.manager.getActiveDownloadIds().length, 0);
  assert.equal(fs.existsSync(history), false);
  assert.equal(h.logs.filter(line => line.includes("ENOSPC")).length, 2);

  full = false;
  contents.emit("before-mouse-event", {}, { type: "mouseDown" });
  browserDownload(h, contents, "next.txt").item.emit("done", {}, "completed");
  const records = JSON.parse(fs.readFileSync(history, "utf8"));
  assert.equal(records.find(record => record.id === id).state, "cancelled");
  assert.equal(records[0].state, "completed");
});

test("automatic downloads wait on the original POST response and cancel an interrupted or expired request once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  h.manager.setPermissionPromptMode(101, "inline");
  await h.manager.create({ ...h.source, url: "https://site.example/app" });
  h.show(h.source);
  const contents = h.views[0].webContents;
  const responses = [];
  const details = { webContentsId: contents.id, method: "POST", resourceType: "other", statusCode: 200,
    url: "https://site.example/file", responseHeaders: { "Content-Disposition": ["attachment; filename=sample.txt"] } };
  const send = (id, change) => h.headersReceived({ ...details, id, ...change }, value => responses.push([id, Boolean(value.cancel)]));
  const prompt = () => h.events.filter(event => event.type === "permission-requested").at(-1)?.requestId;
  const approve = requestId => h.manager.respondGuestPermission({ requestId, decision: "allow-once" }, 101).handled;
  send(1, { responseHeaders: { "Content-Type": ["text/html"] }, resourceType: "mainFrame" });
  send(2, { resourceType: "xhr" });
  send(3, { method: "HEAD" });
  send(4, { statusCode: 302 });
  send(5);
  assert.deepEqual(responses, [[1, false], [2, false], [3, false], [4, false], [5, false]]);
  assert.equal(prompt(), undefined);
  send(6);
  const first = prompt();
  assert.ok(first);
  assert.equal(responses.length, 5);
  h.session.webRequest.errorOccurred({ ...details, id: 5, error: "aborted" });
  assert.equal(responses.length, 5);
  h.session.webRequest.errorOccurred({ ...details, id: 6, error: "aborted" });
  await new Promise(setImmediate);
  assert.equal(approve(first), false);
  send(7);
  const expired = prompt();
  assert.notEqual(expired, first);
  t.mock.timers.tick(60_001);
  await new Promise(setImmediate);
  assert.equal(approve(expired), false);
  send(8);
  assert.equal(approve(prompt()), true);
  await new Promise(setImmediate);
  assert.deepEqual(responses.slice(5), [[6, true], [7, true], [8, false]]);
  assert.equal(h.manager.listDownloads().length, 0);
});

test("automatic downloads clean buffered items on timeout or close and preserve colliding files", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  const directory = makeTestDirectory(path.join(os.tmpdir(), "mc-destination-"));
  h.manager.setBrowserSettings({ downloadDirectory: directory });
  h.manager.setPermissionPromptMode(101, "inline");
  await h.manager.create({ ...h.source, url: "https://site.example/app" });
  h.show(h.source);
  const contents = h.views[0].webContents;
  const burst = name => {
    contents.emit("before-mouse-event", {}, { type: "mouseDown" });
    browserDownload(h, contents, "first-" + name);
    const second = browserDownload(h, contents, name);
    const temporary = second.item.getSavePath();
    assert.notEqual(path.dirname(temporary), directory);
    fs.writeFileSync(temporary, "approved content");
    second.item.emit("done", {}, "completed");
    const { requestId } = h.events.filter(event => event.type === "permission-requested").at(-1);
    return { folder: path.dirname(temporary),
      approve: () => h.manager.respondGuestPermission({ requestId, decision: "allow-once" }, 101).handled };
  };
  const timeout = burst("timeout.txt");
  t.mock.timers.tick(60_001);
  await new Promise(setImmediate);
  assert.equal(timeout.approve(), false);
  assert.equal(fs.existsSync(timeout.folder), false);
  assert.deepEqual(fs.readdirSync(directory), []);

  const duplicate = burst("same.txt");
  fs.writeFileSync(path.join(directory, "same.txt"), "original");
  assert.equal(duplicate.approve(), true);
  await new Promise(setImmediate);
  assert.equal(fs.readFileSync(path.join(directory, "same.txt"), "utf8"), "original");
  assert.equal(fs.readFileSync(path.join(directory, "same (1).txt"), "utf8"), "approved content");
  assert.equal(fs.existsSync(duplicate.folder), false);
  assert.equal(h.manager.listDownloads()[0].path, path.join(directory, "same (1).txt"));
  contents.emit("did-navigate", {}, contents.url);
  const closed = burst("closed.txt");
  h.manager.releaseWindow(h.source.window_instance_id);
  await new Promise(setImmediate);
  assert.equal(closed.approve(), false);
  assert.equal(fs.existsSync(closed.folder), false);
  assert.equal(fs.existsSync(path.join(directory, "closed.txt")), false);
});

for (const outcome of ["complete", "cancel", "revoke", "quit", "collision", "disk-full", "link-denied"]) {
  test(`automatic downloads stage cross-volume copies until final publication (${outcome})`, async t => {
    const h = permissionWindows();
    t.after(() => h.manager.disposeAll());
    const directory = makeTestDirectory(path.join(os.tmpdir(), "mc-publish-"));
    const target = path.join(directory, "report.txt");
    h.manager.setBrowserSettings({ downloadDirectory: directory });
    h.manager.setPermissionPromptMode(101, "inline");
    await h.manager.create({ ...h.source, url: "https://site.example/app" });
    h.show(h.source);
    const contents = h.views[0].webContents;
    browserDownload(h, contents, "first.txt");
    const { item } = browserDownload(h, contents, "report.txt");
    const payload = item.getSavePath();
    fs.writeFileSync(payload, "approved content");
    item.emit("done", {}, "completed");

    // Simulate a second volume without writing outside the isolated test root.
    // Hold the source stream open to exercise revocation and output races.
    const { PassThrough } = require("node:stream");
    const { createReadStream, createWriteStream, linkSync } = fs;
    const input = new PassThrough();
    let output;
    t.mock.method(fs, "linkSync", (from, to) => {
      if (from === payload) throw Object.assign(new Error("other volume"), { code: "EXDEV" });
      if (outcome === "link-denied") throw Object.assign(new Error("links disabled"), { code: "ENOTSUP" });
      return linkSync(from, to);
    });
    t.mock.method(fs, "createReadStream", (file, options) => file === payload ? input : createReadStream(file, options));
    t.mock.method(fs, "createWriteStream", (...args) => (output = createWriteStream(...args)));
    const { requestId } = h.events.filter(event => event.type === "permission-requested").at(-1);
    assert.equal(h.manager.respondGuestPermission({ requestId, decision: "allow-once" }, 101).handled, true);
    await new Promise(setImmediate);
    assert.ok(output, "a cancellable transfer must be used for another volume");
    const closed = new Promise(resolve => output.once("close", () => setImmediate(resolve)));
    if (output.pending) await require("node:events").once(output, "open");
    input.write("approved ");
    assert.equal(path.dirname(path.dirname(output.path)), directory);
    assert.equal(fs.existsSync(target), false, "the final filename must remain absent during the copy");
    const { id } = h.manager.listDownloads()[0];
    if (outcome === "collision") fs.writeFileSync(target, "original", { flag: "wx" });
    if (outcome === "cancel") await h.manager.runDownloadAction({ action: "cancel", id });
    if (outcome === "quit") h.manager.disposeAll();
    if (outcome === "revoke") {
      h.manager.setSitePolicy({ origin: "https://other.example", category: "automaticDownloads", setting: "block" });
      assert.equal(input.destroyed, false);
      h.manager.setSitePolicy({ origin: "https://site.example", category: "automaticDownloads", setting: "block" });
    }
    if (outcome === "disk-full") output.destroy(Object.assign(new Error("disk full"), { code: "ENOSPC" }));
    const cancelled = ["quit", "cancel", "revoke"].includes(outcome);
    if (cancelled) assert.equal(input.destroyed, true);
    if (!input.destroyed) input.end("content");
    await closed;
    const saved = outcome === "complete" || outcome === "collision";
    assert.deepEqual(fs.readdirSync(directory), saved ? ["report.txt"] : []);
    if (saved) assert.equal(fs.readFileSync(target, "utf8"), outcome === "complete" ? "approved content" : "original");
    assert.equal(fs.existsSync(path.dirname(payload)), false);
    if (outcome !== "quit") assert.equal(h.manager.listDownloads().find(record => record.id === id).state,
      cancelled ? "cancelled" : outcome === "complete" ? "completed" : "interrupted");
  });
}

test("automatic downloads follow the exact page through a handoff and settle a paused burst only once", async t => {
  const h = permissionWindows();
  t.after(() => h.manager.disposeAll());
  h.manager.setPermissionPromptMode(101, "inline");
  await h.manager.create({ ...h.source, url: "https://site.example/app" });
  h.show(h.source);
  const contents = h.views[0].webContents;
  const download = name => browserDownload(h, contents, name);
  const prompts = events => events.filter(event => event.type === "permission-requested");
  const respond = (requestId, sender) => h.manager.respondGuestPermission({ requestId, decision: "allow-once" }, sender).handled;
  assert.equal(download("one.txt").prevented, false);
  const second = download("two.txt"), third = download("three.txt");
  assert.equal(second.paused && third.paused, true);
  assert.equal(h.manager.listDownloads().length, 1);
  assert.equal(prompts(h.events).length, 1);
  const [original] = prompts(h.events);
  assert.equal(original.permission, "automaticDownloads");
  assert.equal(original.origin, "https://site.example");
  assert.equal(h.move().awaitingHandoff, true);
  assert.equal(respond(original.requestId, 101), false);
  h.manager.releaseWindow(h.source.window_instance_id);
  await new Promise(setImmediate);
  assert.equal(second.paused && third.paused, true);
  const target = { ...h.target, id: "transferred-tab" };
  assert.equal((await h.manager.create({ ...target, url: contents.url })).reusedTransferredView, true);
  h.show(target);
  const [current] = prompts(h.targetEvents);
  assert.notEqual(current.requestId, original.requestId);
  assert.equal(respond(current.requestId, 101), false);
  assert.equal(respond(current.requestId, 202), true);
  assert.equal(respond(current.requestId, 202), false);
  await new Promise(setImmediate);
  for (const pending of [second, third]) {
    assert.equal(pending.paused, false);
    assert.equal(pending.cancelled, false);
  }
  assert.equal(prompts(h.targetEvents).length, 1);
  assert.equal(h.manager.listDownloads().length, 3);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);
  assert.equal(download("four.txt").paused, false);
  assert.equal(h.manager.listDownloads().length, 4);
});

test("automatic downloads stop on navigation, a late block, or an interrupted item without stale grants", async t => {
  const releases = [];
  const h = permissionWindows({ showMessageBox() { return new Promise(resolve => releases.push(resolve)); } });
  t.after(() => h.manager.disposeAll());
  const origin = "https://site.example";
  await h.manager.create({ ...h.source, url: origin + "/app" });
  h.show(h.source);
  const contents = h.views[0].webContents;
  const burst = name => {
    contents.emit("before-mouse-event", {}, { type: "mouseDown" });
    assert.equal(browserDownload(h, contents, name + "-first.txt").prevented, false);
    const pending = browserDownload(h, contents, name + "-second.txt");
    assert.equal(pending.paused, true);
    assert.equal(releases.length, 1);
    return pending;
  };
  const moved = burst("moved");
  contents.emit("did-navigate", {}, contents.url);
  releases.shift()({ response: 2 });
  await new Promise(setImmediate);
  assert.equal(moved.cancelled, true);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);

  const interrupted = burst("interrupted");
  interrupted.item.emit("done", {}, "interrupted");
  releases.shift()({ response: 2 });
  await new Promise(setImmediate);
  assert.equal(interrupted.paused, true);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);

  const invalid = burst("invalid");
  releases.shift()({ response: 50 });
  await new Promise(setImmediate);
  assert.equal(invalid.cancelled, true);
  assert.deepEqual(structuredClone(h.manager.getSitePolicy().sites), []);

  const blocked = burst("blocked");
  h.manager.setSitePolicy({ origin, category: "automaticDownloads", setting: "block" });
  releases.shift()({ response: 2 });
  await new Promise(setImmediate);
  assert.equal(blocked.cancelled, true);
  assert.equal(h.manager.getSitePolicy().sites[0].settings.automaticDownloads, "block");
  assert.equal(h.manager.listDownloads().length, 4, "record only the first download of each burst");
});

test("enforces popups (with redirects), multi-file automaticDownloads bursts, pdfDocuments headers, and HTTPS insecureContent mixed subresources", async () => {
  const dir = makeTestDirectory(path.join(os.tmpdir(), "minicode-site-policy-enforce-"));
  const settingsFile = path.join(dir, "settings.json");
  let promptCalls = 0;
  let nextPromptResponse = 2; // Allow permanently
  const h = browserHarness({
    async showMessageBox() {
      promptCalls += 1;
      return { response: nextPromptResponse };
    },
  });
  h.manager.init({ browserSettingsPath: settingsFile, lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  h.manager.setBrowserSettings({ downloadDirectory: dir });
  try {
    const page = { id: "policy-tab", conversation_id: "policy-owner", window_instance_id: "fixture-window" };
    await h.manager.create({ ...page, url: "https://site.example/app" });
    h.manager.activate(page.id, page.conversation_id, page.window_instance_id);
    h.manager.setBounds({ ...page, x: 0, y: 0, width: 400, height: 400 });
    const contents = h.views[0].webContents;
    contents.emit("did-stop-loading");

    // 1. Popups & redirects: blocked by default without activation; single click allows once then blocks second unactivated popup
    assert.equal(contents.windowOpenHandler({ url: "https://other.example/popup-1" }).action, "deny");
    contents.emit("before-mouse-event", {}, { type: "mouseDown" });
    assert.equal(contents.windowOpenHandler({ url: "https://other.example/popup-once" }).action, "allow");
    assert.equal(contents.windowOpenHandler({ url: "https://other.example/popup-burst" }).action, "deny");

    // Unactivated cross-origin navigation on loaded page is blocked under popups=block; allowed once popups=allow
    const nowAfterIdle = Date.now() + 3000;
    const hIdle = browserHarness({}, { Date: { now: () => nowAfterIdle } });
    hIdle.manager.init({ browserSettingsPath: settingsFile, lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
    await hIdle.manager.create({ id: "redirect-tab", conversation_id: "policy-owner", window_instance_id: "fixture-window", url: "https://site.example/app" });
    const idleContents = hIdle.views[0].webContents;
    idleContents.emit("did-finish-load");
    let blockedRedirect = false;
    idleContents.emit("will-navigate", { url: "https://other.example/redirected", isMainFrame: true, preventDefault() { blockedRedirect = true; } });
    assert.equal(blockedRedirect, true);
    hIdle.manager.setSitePolicy({ origin: "https://site.example", category: "popups", setting: "allow" });
    assert.equal(idleContents.windowOpenHandler({ url: "https://other.example/popup-allowed" }).action, "allow");
    let allowedRedirect = false;
    idleContents.emit("will-navigate", { url: "https://other.example/redirected", isMainFrame: true, preventDefault() { allowedRedirect = true; } });
    assert.equal(allowedRedirect, false);

    // 2. Automatic downloads burst: 1st admitted, 2nd triggers ask prompt -> user cancels (no history leak); new click -> user approves permanently
    const makeDownload = name => browserDownload(h, contents, name);
    contents.emit("before-mouse-event", {}, { type: "mouseDown" });
    const first = makeDownload("one.txt");
    assert.equal(first.prevented, false);
    nextPromptResponse = 0; // Block on burst prompt
    const blockedSecond = makeDownload("two.txt");
    await new Promise(setImmediate);
    assert.equal(promptCalls, 1);
    assert.equal(blockedSecond.cancelled, true);
    assert.equal(h.manager.listDownloads().length, 1);

    // Explicitly set block -> subsequent burst cancels immediately with no dialog prompt
    h.manager.setSitePolicy({ origin: "https://site.example", category: "automaticDownloads", setting: "ask" });
    contents.emit("before-mouse-event", {}, { type: "mouseDown" });
    assert.equal(makeDownload("three.txt").prevented, false);
    nextPromptResponse = 2; // Always allow
    const allowedFourth = makeDownload("four.txt");
    await new Promise(setImmediate);
    assert.equal(promptCalls, 2);
    assert.equal(allowedFourth.cancelled, false);
    assert.equal(allowedFourth.paused, false);
    assert.equal(h.manager.getSitePolicy().sites.find(s => s.origin === "https://site.example")?.settings.automaticDownloads, "allow");
    const fifth = makeDownload("five.txt");
    assert.equal(fifth.prevented, false);
    assert.equal(promptCalls, 2);

    // 3. PDF documents: default leaves headers untouched; download rewrites inline PDF to attachment preserving filename
    let headerResult;
    h.headersReceived({
      webContentsId: contents.id,
      resourceType: "mainFrame",
      url: "https://site.example/manual.pdf",
      responseHeaders: { "Content-Type": ["application/pdf; charset=utf-8"], "Content-Disposition": ["inline; filename=\"manual.pdf\""] },
    }, value => { headerResult = value; });
    assert.deepEqual(structuredClone(headerResult), {});
    h.manager.setSitePolicy({ category: "pdfDocuments", setting: "download" });
    h.headersReceived({
      webContentsId: contents.id,
      resourceType: "mainFrame",
      url: "https://site.example/manual.pdf",
      responseHeaders: { "Content-Type": ["application/pdf; charset=utf-8"], "Content-Disposition": ["inline; filename=\"manual.pdf\""] },
    }, value => { headerResult = value; });
    assert.deepEqual(structuredClone(headerResult.responseHeaders["Content-Disposition"]), ["attachment; filename=\"manual.pdf\""]);

    // 4. Insecure content: HTTPS page blocks HTTP subresource unless site origin is allowed
    let blockedMixed;
    h.beforeRequest({ id: 901, webContentsId: contents.id, resourceType: "script", url: "http://insecure.example/widget.js" }, v => { blockedMixed = v; });
    assert.deepEqual(structuredClone(blockedMixed), { cancel: true });
    h.manager.setSitePolicy({ origin: "https://site.example", category: "insecureContent", setting: "allow" });
    let allowedMixed;
    h.beforeRequest({ id: 902, webContentsId: contents.id, resourceType: "script", url: "http://insecure.example/widget.js" }, v => { allowedMixed = v; });
    assert.deepEqual(structuredClone(allowedMixed), { cancel: false });

    // Other HTTPS origin stays blocked
    await h.manager.create({ id: "other-https", conversation_id: "policy-owner", window_instance_id: "fixture-window", url: "https://other.example/page" });
    let stillBlocked;
    h.beforeRequest({ id: 903, webContentsId: h.views[1].webContents.id, resourceType: "script", url: "http://insecure.example/widget.js" }, v => { stillBlocked = v; });
    assert.deepEqual(structuredClone(stillBlocked), { cancel: true });
  } finally {
    h.manager.disposeAll();
  }
});

test("actualPeerNavigationError, responseStarted, and assessNavigationTarget handle zero-padded IPv4-mapped IPv6, raw 2001:0db8::1, and malformed IPv4 peers", async () => {
  const promptTargets = [];
  const h = browserHarness({
    async showMessageBox(_owner, options) {
      promptTargets.push(options.detail || options.message || "");
      return { response: 1 };
    },
  });
  h.manager.init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
  const entry = { conversationId: "peer-audit", approvedPrivateOrigins: new Set() };
  const targetUrl = "https://example.com/";

  try {
    // 1. Direct actualPeerNavigationError checks (DIRECT blocks, proxy exempts)
    for (const peerIp of [
      "0000:0000:0000:0000:0000:ffff:127.0.0.1",
      "[0000:0000:0000:0000:0000:ffff:127.0.0.1]",
      "00:0:000:0000:0:FFFF:7f00:0001",
      "0000:0000:0000:0000:0000:ffff:0.0.0.0",
      "0000:0000:0000:0000:0000:ffff:10.0.0.1",
      "0000:0000:0000:0000:0000:ffff:0a00:0001",
      "00:0:000:0000:0:FFFF:192.168.1.1",
      "0000:0000:0000:0000:0000:ffff:169.254.169.254",
      "0000:0000:0000:0000:0000:ffff:198.18.0.1",
      "0000:0000:0000:0000:0000:FFFF:c612:0001",
      "0::ffff:10.0.0.1",
      "::0:ffff:127.0.0.1",
      "[::0:ffff:127.0.0.1]",
      "0:0::ffff:192.168.1.1",
      "0:0:0::ffff:7f00:1",
      "0000::ffff:a9fe:a9fe",
      "0::0:0:ffff:198.18.0.1",
      "0:0:0:0::ffff:100.64.0.1",
      "0::ffff:ffff:ffff",
      "0:0:0:0:0:ffff::",
      "[0:0:0:0:0:ffff::]",
      "0:0:0:0:0:ffff::0",
      "0:0:0:0:0:ffff::1",
      "0:0:0:0:0:ffff::7f00",
      "0:0:0:0:0:ffff:7f00::",
      "0:0:0:0:0:ffff:0::",
      "0000:0000:0000:0000:0000:ffff::a9fe",
      "0000:0000:0000:0000:0000:FFFF::c612",
      "2001:0db8::1",
      "[2001:0db8:0000:0000:0000:0000:0000:0001]",
      "64:ff9b:1::1",
      "0064:ff9b:0001::1",
      "::10.0.0.1",
      "::127.0.0.1",
      "::192.168.1.1",
      "0:0:0:0:0:0:ffff::",
    ]) {
      const err = h.manager.actualPeerNavigationError(entry, targetUrl, peerIp, "DIRECT");
      assert.match(err, /local or private peer/, `expected DIRECT peer block for ${peerIp}`);
      assert.equal(h.manager.actualPeerNavigationError(entry, targetUrl, peerIp, "PROXY 127.0.0.1:7890"), "");
    }

    // 1b. Post-ffff zero-compressed mapped IPv6 host helper + assessNavigationTarget checks
    for (const postFfffHost of [
      "0:0:0:0:0:ffff::",
      "0:0:0:0:0:ffff::0",
      "0:0:0:0:0:ffff::1",
      "0:0:0:0:0:ffff::7f00",
      "0:0:0:0:0:ffff:7f00::",
      "0:0:0:0:0:ffff:0::",
      "0000:0000:0000:0000:0000:ffff::a9fe",
      "0000:0000:0000:0000:0000:FFFF::c612",
    ]) {
      assert.equal(h.manager.isLoopbackHost(postFfffHost), true, `expected isLoopbackHost true for ${postFfffHost}`);
      assert.equal(h.manager.isAlwaysBlockedNonLoopbackHost(postFfffHost), false);
      assert.equal(h.manager.isAlwaysBlockedHost(postFfffHost), true);
      assert.equal(h.manager.isPrivateNetworkHost(postFfffHost), false);
      assert.equal(h.manager.isPrivateOrLinkLocalHost(postFfffHost), false);
      const nav = h.manager.assessNavigationTarget(`http://[${postFfffHost}]/`, "peer-audit", entry);
      assert.equal(nav.allowed, false);
      assert.equal(nav.risk, "local");
      assert.equal(nav.requiresPrivateNetworkApproval, true);
    }

    // 1c. RFC 8215 NAT64 64:ff9b:1::/48 and deprecated IPv4-compatible ::/96 (excl. :: and ::1)
    for (const blockedV6 of [
      "64:ff9b:1::1",
      "0064:ff9b:0001::1",
      "::10.0.0.1",
      "::127.0.0.1",
      "::192.168.1.1",
      "0:0:0:0:0:0:ffff::",
    ]) {
      assert.equal(h.manager.isLoopbackHost(blockedV6), false, `expected isLoopbackHost false for ${blockedV6}`);
      assert.equal(h.manager.isAlwaysBlockedNonLoopbackHost(blockedV6), true, `expected isAlwaysBlockedNonLoopbackHost true for ${blockedV6}`);
      assert.equal(h.manager.isAlwaysBlockedHost(blockedV6), true);
      assert.equal(h.manager.isPrivateNetworkHost(blockedV6), false);
      assert.equal(h.manager.isPrivateOrLinkLocalHost(blockedV6), true);
      const nav = h.manager.assessNavigationTarget(`http://[${blockedV6}]/`, "peer-audit", entry);
      assert.equal(nav.allowed, false);
      assert.equal(nav.risk, "private");
      assert.equal(nav.requiresPrivateNetworkApproval, true);
    }

    // 2. Public IPv6, public mapped IPv6, and malformed IPv4/IPv6 rejected by RFC 4291 / net.isIP are allowed.
    for (const peerIp of [
      "0000:0000:0000:0000:0000:ffff:93.184.216.34",
      "0000:0000:0000:0000:0000:FFFF:5db8:d822",
      "0000:0000:0000:0000:0000:ffff:192.0.1.1",
      "0::ffff:93.184.216.34",
      "::0:ffff:5db8:d822",
      "1::ffff:10.0.0.1",
      "64:ff9b::1",
      "64:ff9b:2::1",
      "::1:0:0:0",
      "0:0:0:0:0:1::",
      "0:0:0:0:0:0:ffff:10.0.0.1",
      "0:0:0:0:0::ffff:10.0.0.1",
      "::0:0:0:0:0:ffff:10.0.0.1",
      "0::0::ffff:10.0.0.1",
      ":::ffff:10.0.0.1",
      "::ffff::",
      "0::ffff::",
      "0:0:0:0:0:ffff::1:2",
      "0:0:0:0:ffff::1",
      "0:0:0:0:0:ffff::127.0.0.1",
      "0:0:0:0:0:ffff:127.0.0.1::",
      "0:0:0:0:0:ffff:127.0.0.1:0",
      "0:0::0:ffff::",
      "127.0.0.01",
      "10.0.0.01",
      "127.0.0.",
      "10..0.1",
      "192.168.1.+1",
      "198.18.0.+1",
    ]) {
      assert.equal(h.manager.actualPeerNavigationError(entry, targetUrl, peerIp, "DIRECT"), "", `expected allow for ${peerIp}`);
    }

    // 3. Real responseStarted -> actualPeerNavigationError -> stop() + emit("error") on public tab with zero-padded & compressed mapped peers
    await h.manager.create({ id: "peer-tab", conversation_id: "peer-audit", window_instance_id: "fixture-window", url: targetUrl });
    const publicContents = h.views[0].webContents;
    h.responseStarted({
      webContentsId: publicContents.id,
      resourceType: "mainFrame",
      url: targetUrl,
      ip: "0000:0000:0000:0000:0000:ffff:127.0.0.1",
    });
    await new Promise(setImmediate);
    assert.equal(publicContents.stopCalls, 1, "responseStarted must stop navigation for zero-padded mapped loopback peer");
    assert.ok(h.events.some(ev => ev?.type === "error" && /local or private peer/.test(String(ev.error || ""))), "expected peer error event");
    const errCountAfterFirst = h.events.filter(ev => ev?.type === "error").length;
    h.responseStarted({
      webContentsId: publicContents.id,
      resourceType: "mainFrame",
      url: targetUrl,
      ip: "::0:ffff:127.0.0.1",
    });
    await new Promise(setImmediate);
    assert.equal(publicContents.stopCalls, 2, "responseStarted must stop navigation for compressed mapped loopback peer ::0:ffff:127.0.0.1");
    assert.equal(h.events.filter(ev => ev?.type === "error").length, errCountAfterFirst + 1);
    h.responseStarted({
      webContentsId: publicContents.id,
      resourceType: "mainFrame",
      url: targetUrl,
      ip: "0::ffff:10.0.0.1",
    });
    await new Promise(setImmediate);
    assert.equal(publicContents.stopCalls, 3, "responseStarted must stop navigation for compressed mapped private peer 0::ffff:10.0.0.1");
    assert.equal(h.events.filter(ev => ev?.type === "error").length, errCountAfterFirst + 2);
    h.responseStarted({
      webContentsId: publicContents.id,
      resourceType: "mainFrame",
      url: targetUrl,
      ip: "0000::ffff:a9fe:a9fe",
    });
    await new Promise(setImmediate);
    assert.equal(publicContents.stopCalls, 4, "responseStarted must stop navigation for compressed mapped metadata peer 0000::ffff:a9fe:a9fe");
    assert.equal(h.events.filter(ev => ev?.type === "error").length, errCountAfterFirst + 3);
    h.responseStarted({
      webContentsId: publicContents.id,
      resourceType: "mainFrame",
      url: targetUrl,
      ip: "0:0:0:0:0:ffff::",
    });
    await new Promise(setImmediate);
    assert.equal(publicContents.stopCalls, 5, "responseStarted must stop navigation for post-ffff compressed mapped loopback peer 0:0:0:0:0:ffff::");
    assert.equal(h.events.filter(ev => ev?.type === "error").length, errCountAfterFirst + 4);
    h.responseStarted({
      webContentsId: publicContents.id,
      resourceType: "mainFrame",
      url: targetUrl,
      ip: "0000:0000:0000:0000:0000:ffff::a9fe",
    });
    await new Promise(setImmediate);
    assert.equal(publicContents.stopCalls, 6, "responseStarted must stop navigation for post-ffff compressed mapped loopback peer 0000:0000:0000:0000:0000:ffff::a9fe");
    assert.equal(h.events.filter(ev => ev?.type === "error").length, errCountAfterFirst + 5);
    h.responseStarted({
      webContentsId: publicContents.id,
      resourceType: "mainFrame",
      url: targetUrl,
      ip: "0:0:0:0:0:ffff:7f00::",
    });
    await new Promise(setImmediate);
    assert.equal(publicContents.stopCalls, 7, "responseStarted must stop navigation for RFC 4291 mapped loopback peer 0:0:0:0:0:ffff:7f00::");
    assert.equal(h.events.filter(ev => ev?.type === "error").length, errCountAfterFirst + 6);
    h.responseStarted({
      webContentsId: publicContents.id,
      resourceType: "mainFrame",
      url: targetUrl,
      ip: "64:ff9b:1::1",
    });
    await new Promise(setImmediate);
    assert.equal(publicContents.stopCalls, 8, "responseStarted must stop navigation for RFC 8215 NAT64 peer 64:ff9b:1::1");
    assert.equal(h.events.filter(ev => ev?.type === "error").length, errCountAfterFirst + 7);
    h.responseStarted({
      webContentsId: publicContents.id,
      resourceType: "mainFrame",
      url: targetUrl,
      ip: "::10.0.0.1",
    });
    await new Promise(setImmediate);
    assert.equal(publicContents.stopCalls, 9, "responseStarted must stop navigation for deprecated IPv4-compatible peer ::10.0.0.1");
    assert.equal(h.events.filter(ev => ev?.type === "error").length, errCountAfterFirst + 8);

    // 4. Contract check: non-loopback always-blocked targets remain approvable private targets in embedded browser navigation
    for (const [idx, navUrl] of ["http://169.254.169.254/", "http://198.18.0.1/", "http://[ff00::1]/", "http://[2001:0db8::1]/"].entries()) {
      const blocked = h.manager.assessNavigationTarget(navUrl, "peer-audit", entry);
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.risk, "private");
      assert.equal(blocked.requiresPrivateNetworkApproval, true);
      const beforePrompts = promptTargets.length;
      await h.manager.create({ id: `approved-${idx}`, conversation_id: "peer-audit", window_instance_id: "fixture-window", url: navUrl });
      assert.equal(promptTargets.length, beforePrompts + 1, `expected private-network approval prompt for ${navUrl}`);
      const approvedContents = h.views[idx + 1].webContents;
      const beforeErrors = h.events.filter(ev => ev?.type === "error").length;
      h.responseStarted({
        webContentsId: approvedContents.id,
        resourceType: "mainFrame",
        url: navUrl,
        ip: "0000:0000:0000:0000:0000:ffff:198.18.0.1",
      });
      await new Promise(setImmediate);
      assert.equal(approvedContents.stopCalls, 0, `approved private origin ${navUrl} must allow mapped peer`);
      assert.equal(h.events.filter(ev => ev?.type === "error").length, beforeErrors);
    }
    // 5. Batch 31: colon check before .endsWith(".localhost") and matched-bracket trimming
    assert.equal(h.manager.isLoopbackHost(" [::1] "), true);
    assert.equal(h.manager.isLoopbackHost(" [::ffff:127.0.0.1] "), true);
    for (const badHost of [
      "::ffff:sub.localhost",
      "::ffff:localhost",
      "::1.localhost",
      "foo:bar.localhost",
      "[::1",
      "::1]",
      "[[::1]]",
    ]) {
      assert.equal(h.manager.isLoopbackHost(badHost), false, `expected isLoopbackHost false for ${badHost}`);
      assert.equal(h.manager.actualPeerNavigationError(entry, targetUrl, badHost, "DIRECT"), "");
    }
    // 6. Batch 32: colon check before .local / .internal / .lan / .home.arpa in isPrivateNetworkHost
    for (const colonLocalSpoof of ["::ffff:foo.local", "::1.internal", "foo:bar.lan", "foo:bar.home.arpa"]) {
      assert.equal(h.manager.isPrivateNetworkHost(colonLocalSpoof), false, `expected isPrivateNetworkHost false for ${colonLocalSpoof}`);
    }
    for (const validLocalHost of ["printer.local", "api.internal", "nas.lan", "router.home.arpa"]) {
      assert.equal(h.manager.isPrivateNetworkHost(validLocalHost), true, `expected isPrivateNetworkHost true for ${validLocalHost}`);
    }
  } finally {
    h.manager.disposeAll();
  }
});

test("guest bookmarks and annotation use the active window keymap without refocusing the shell", async () => {
  const h = browserHarness({}, { platform: "darwin" });
  const state = { shortcutRecording: false, acceleratorBindings: {
    browserBookmarkPage: ["CommandOrControl+D"], browserToggleAnnotationMode: ["CommandOrControl+Shift+."],
  } };
  h.manager.init({ getWindowMenuState: win => { assert.equal(win, h.ownerWindow); return state; } });
  const target = { id: "guest-page", conversation_id: "source-owner", window_instance_id: "fixture-window", url: "about:blank" };
  await h.manager.create(target);
  h.manager.setBounds({ ...target, x: 0, y: 0, width: 600, height: 400 });
  h.manager.activate(target.id, target.conversation_id, target.window_instance_id);
  const guest = h.views[0].webContents;
  h.ownerWindow.webContents.focus = () => assert.fail("stole focus from guest");
  let focused = true;
  guest.isFocused = () => focused;
  const keydown = (key, modifiers = {}) => {
    let prevented = false;
    guest.emit("before-input-event", { preventDefault() { prevented = true; } }, { type: "keyDown", key, ...modifiers });
    return prevented;
  };
  assert.equal(keydown("d", { meta: true }), true);
  assert.equal(keydown(">", { meta: true, shift: true, code: "Period" }), true);
  assert.equal(keydown(">", { meta: true, shift: true, isAutoRepeat: true }), true);
  assert.equal(keydown("d", { meta: true, isComposing: true }), false);
  state.shortcutRecording = true;
  assert.equal(keydown("d", { meta: true }), false);
  state.shortcutRecording = false;
  state.acceleratorBindings.browserBookmarkPage = [];
  assert.equal(keydown("d", { meta: true }), false);
  state.acceleratorBindings.browserToggleAnnotationMode = ["F7", "CommandOrControl+F"];
  assert.equal(keydown("F7"), true);
  assert.equal(keydown("f", { meta: true }), true);
  focused = false;
  assert.equal(keydown("F7"), false);
  focused = true;
  h.manager.setBounds({ ...target, x: 0, y: 0, width: 0, height: 0 });
  assert.equal(keydown("F7"), false);
  const actions = h.events.filter(e => ["bookmark-page", "toggle-annotation-mode", "find-request"].includes(e.type));
  assert.deepEqual(actions.map(e => e.type), ["bookmark-page", "toggle-annotation-mode", "toggle-annotation-mode", "find-request"]);
  assert.ok(actions.every(e => e.id === target.id && e.conversationId === target.conversation_id));
});
