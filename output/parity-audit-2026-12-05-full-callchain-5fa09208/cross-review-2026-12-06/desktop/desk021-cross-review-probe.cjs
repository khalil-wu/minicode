"use strict";

// Audit only: pure in-memory execution of real production modules for DESK-021.
// No Electron windows, Chromium processes, temporary disk files, network sockets,
// or user preference files are touched.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const assert = require("node:assert/strict");

const root = "/Volumes/D/MiniCode";
const ts = require(path.join(root, "frontend/node_modules/typescript"));

const managerPath = path.join(root, "desktop/embedded-browser-manager.js");
const lifecyclePath = path.join(root, "desktop/browser-tab-lifecycle.js");
const workbenchPath = path.join(root, "frontend/src.v2/stores/browser-workbench.ts");
const browserPanelPath = path.join(root, "frontend/src.v2/panels/BrowserPanel.tsx");
const runtimePath = path.join(root, "frontend/src.v2/desktop/runtime.ts");

const managerSource = fs.readFileSync(managerPath, "utf8");
const lifecycleSource = fs.readFileSync(lifecyclePath, "utf8");
const workbenchSource = fs.readFileSync(workbenchPath, "utf8");
const browserPanelSource = fs.readFileSync(browserPanelPath, "utf8");
const runtimeSource = fs.readFileSync(runtimePath, "utf8");

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

function asarRead(archive, internal) {
  const fd = fs.openSync(archive, "r");
  try {
    const header = Buffer.alloc(16);
    fs.readSync(fd, header, 0, 16, 0);
    const json = Buffer.alloc(header.readUInt32LE(12));
    fs.readSync(fd, json, 0, json.length, 16);
    let entry = JSON.parse(json.toString("utf8"));
    for (const part of internal.split("/")) entry = entry.files[part];
    const bytes = Buffer.alloc(entry.size);
    fs.readSync(fd, bytes, 0, bytes.length, 8 + header.readUInt32LE(4) + Number(entry.offset));
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function scanFrontendProductionCallers() {
  const srcRoot = path.join(root, "frontend/src.v2");
  const files = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(ent.name) && !/\.(test|spec)\.(ts|tsx)$/.test(ent.name)) {
        files.push(full);
      }
    }
  }
  walk(srcRoot);
  const symbols = [
    "reconcilePersistedBrowserWorkbench",
    "restoreBrowserWorkbenchTab",
    "handleHostBrowserTeardownRequest",
    "onTeardownRequest",
    "acknowledgeTeardown",
    "getPageRestoreResults",
    "restoreTab",
  ];
  const callersOutsideDefinitions = {};
  for (const sym of symbols) callersOutsideDefinitions[sym] = [];
  for (const file of files) {
    const rel = path.relative(root, file).replace(/\\/g, "/");
    if (rel === "frontend/src.v2/stores/browser-workbench.ts" || rel === "frontend/src.v2/desktop/runtime.ts") {
      continue;
    }
    const content = fs.readFileSync(file, "utf8");
    for (const sym of symbols) {
      if (content.includes(sym)) callersOutsideDefinitions[sym].push(rel);
    }
  }
  return callersOutsideDefinitions;
}

function runWorkbenchOverwriteCase() {
  const transpiledWorkbench = ts.transpileModule(workbenchSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  const storageMap = new Map();
  const fakeWindow = {
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => { storageMap.set(k, String(v)); },
      removeItem: (k) => { storageMap.delete(k); },
    },
  };

  const wbModule = { exports: {} };
  vm.runInNewContext(transpiledWorkbench, {
    module: wbModule,
    exports: wbModule.exports,
    require(specifier) {
      if (specifier === "./draft-window-owner") {
        return {
          draftWindowOwnerId: () => "win-owner-1",
          windowStorageKey: (prefix, id) => `${prefix}:${id}`,
        };
      }
      if (specifier === "./shared-helpers") {
        return {
          readLS: (key) => (storageMap.has(key) ? storageMap.get(key) : null),
          writeLS: (key, value) => {
            storageMap.set(key, String(value));
          },
        };
      }
      if (specifier === "../lib/safe-parse") {
        return {
          safeJsonParse: (raw, fallback) => {
            if (typeof raw !== "string") return fallback;
            try { return JSON.parse(raw); } catch { return fallback; }
          },
        };
      }
      if (specifier.includes("runtime")) {
        return {};
      }
      return {};
    },
    window: fakeWindow,
    crypto,
    URL,
    Date,
    Math,
    JSON,
  }, { filename: workbenchPath });

  const { readBrowserWorkbench, writeBrowserWorkbench } = wbModule.exports;
  const conversationId = "conv-desk021";

  // Seed persisted workbench with full snapshot fields produced by lifecycle helpers.
  writeBrowserWorkbench(conversationId, {
    activeId: "tab-1",
    tabs: [
      {
        id: "tab-1",
        title: "Step 2 Page",
        url: "https://docs.example/step-2",
        draftUrl: "https://docs.example/step-2",
        faviconUrl: "https://docs.example/favicon.ico",
        browserStorageId: "bstorage-durable-001",
        isSuspended: true,
        sessionState: "suspended",
        canGoBack: true,
        canGoForward: true,
        committedUrl: "https://docs.example/step-2",
        navigation: {
          currentIndex: 1,
          entries: [
            { url: "https://docs.example/step-1", title: "Step 1 Page" },
            { url: "https://docs.example/step-2", title: "Step 2 Page" },
            { url: "https://docs.example/step-3", title: "Step 3 Page" },
          ],
        },
      },
    ],
  });

  const beforeHydration = readBrowserWorkbench(conversationId);
  assert.equal(beforeHydration.tabs[0].browserStorageId, "bstorage-durable-001");
  assert.equal(beforeHydration.tabs[0].isSuspended, true);
  assert.equal(beforeHydration.tabs[0].navigation.entries.length, 3);

  // Extract the exact persistence effect projection from BrowserPanel.tsx:1050-1051
  const match = browserPanelSource.match(
    /writeBrowserWorkbench\(conversationId,\s*\{\s*activeId,\s*tabs:\s*tabs\.map\((\([^)]+\)\s*=>\s*\(\{[^}]+\}\))\)/s,
  );
  assert.ok(match, "Expected BrowserPanel.tsx writeBrowserWorkbench projection");
  const panelMapFn = vm.runInNewContext(`(${match[1]})`, {});

  const hydratedTabs = beforeHydration.tabs.map((tab) => ({ ...tab }));
  writeBrowserWorkbench(conversationId, {
    activeId: beforeHydration.activeId,
    tabs: hydratedTabs.map(panelMapFn),
    layout: null,
  });

  const afterPanelPersist = readBrowserWorkbench(conversationId);
  const savedTab = afterPanelPersist.tabs[0];
  assert.equal(savedTab.browserStorageId, undefined);
  assert.equal(savedTab.isSuspended, undefined);
  assert.equal(savedTab.sessionState, undefined);
  assert.equal(savedTab.canGoBack, undefined);
  assert.equal(savedTab.canGoForward, undefined);
  assert.equal(savedTab.navigation, undefined);

  return {
    projectionSnippet: match[1].replace(/\s+/g, " ").trim(),
    beforeHydrationTab: beforeHydration.tabs[0],
    afterPanelPersistTab: savedTab,
  };
}

async function runHostLifecycleAndSuspendedControlCase() {
  const memFiles = new Map();
  const sentEvents = [];
  let nextWcId = 100;
  let liveViews = 0;
  let bridgeTeardown = null;
  let bridgeEvent = null;

  const memorySession = {
    webRequest: {
      onBeforeRequest() {},
      onBeforeSendHeaders() {},
      onHeadersReceived() {},
      onCompleted() {},
      onErrorOccurred() {},
      onResponseStarted() {},
    },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    setDisplayMediaRequestHandler() {},
    cookies: { on() {}, get: async () => [] },
    protocol: { handle() {} },
    on() {},
  };

  class FakeWebContents extends EventEmitter {
    constructor() {
      super();
      this.id = ++nextWcId;
      this._destroyed = false;
      this._url = "about:blank";
      this._title = "";
      this._history = { entries: [], activeIndex: -1 };
      this.session = memorySession;
      this.mainFrame = { framesInSubtree: [] };
      this.navigationHistory = {
        canGoBack: () => this._history.activeIndex > 0,
        canGoForward: () => this._history.activeIndex >= 0 && this._history.activeIndex < this._history.entries.length - 1,
        getActiveIndex: () => this._history.activeIndex,
        getAllEntries: () => this._history.entries.slice(),
        restore: async ({ entries, index }) => {
          this._history.entries = entries.map((e) => ({ url: e.url, title: e.title || "" }));
          this._history.activeIndex = index;
          this._url = entries[index]?.url || "about:blank";
          this._title = entries[index]?.title || "";
        },
      };
      this.debugger = Object.assign(new EventEmitter(), {
        isAttached: () => false,
        attach() {},
        detach() {},
        sendCommand: async () => ({}),
      });
    }
    isDestroyed() { return this._destroyed; }
    destroy() {
      if (!this._destroyed) {
        this._destroyed = true;
        liveViews -= 1;
        this.emit("destroyed");
      }
    }
    close() { this.destroy(); }
    getURL() { return this._url; }
    getTitle() { return this._title || this._url; }
    isLoading() { return false; }
    isLoadingMainFrame() { return false; }
    isWaitingForResponse() { return false; }
    isCurrentlyAudible() { return false; }
    isAudioMuted() { return false; }
    setAudioMuted() {}
    getZoomFactor() { return 1; }
    setZoomFactor() {}
    setWindowOpenHandler() {}
    async loadURL(url) {
      this._url = url;
      this._title = `Title:${url}`;
      this._history.entries.push({ url, title: this._title });
      this._history.activeIndex = this._history.entries.length - 1;
      this.emit("did-navigate", {}, url);
    }
    async executeJavaScript() { return "page text body"; }
  }

  class FakeWebContentsView {
    constructor() {
      liveViews += 1;
      this.webContents = new FakeWebContents();
      this.bounds = { x: 0, y: 0, width: 0, height: 0 };
      this.visible = true;
    }
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    setVisible(v) { this.visible = Boolean(v); }
  }

  const mainWindow = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    contentView: {
      children: [],
      addChildView(v) { if (!this.children.includes(v)) this.children.push(v); },
      removeChildView(v) { this.children = this.children.filter((x) => x !== v); },
    },
    webContents: {
      id: 1,
      isDestroyed: () => false,
      getZoomFactor: () => 1,
      send(channel, payload) { sentEvents.push({ channel, payload });
        if(channel === "minicode:embeddedBrowser:teardownRequest") bridgeTeardown?.(payload);
        if(channel === "minicode:embeddedBrowser:event") bridgeEvent?.(payload);
      },
    },
  });

  const memFs = {
    existsSync: (p) => memFiles.has(p),
    readFileSync: (p) => {
      if (!memFiles.has(p)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return memFiles.get(p);
    },
    writeFileSync: (p, data) => { memFiles.set(p, String(data)); },
    mkdirSync: () => {},
    renameSync: (from, to) => {
      memFiles.set(to, memFiles.get(from));
      memFiles.delete(from);
    },
    unlinkSync: (p) => { memFiles.delete(p); },
  };

  let fakeNow = 1807000000000;
  class FakeDate extends Date {
    static now() { return fakeNow; }
  }

  const lifecycleMod = { exports: {} };
  vm.runInNewContext(lifecycleSource, {
    module: lifecycleMod,
    exports: lifecycleMod.exports,
    require(name) {
      if (name === "node:fs") return memFs;
      if (name === "node:path") return path;
      if (name === "node:crypto") return crypto;
      if (name === "./utils") {
        return {
          atomicWriteTextSync: (p, txt) => memFs.writeFileSync(p, txt),
          readJsonFileWithRecovery: (p, fb) => (memFs.existsSync(p) ? JSON.parse(memFs.readFileSync(p)) : fb),
        };
      }
      throw new Error(`Unexpected lifecycle require: ${name}`);
    },
    URL,
    Buffer,
    Date: FakeDate,
    setTimeout: () => ({ unref() {} }),
    clearTimeout: () => {},
  }, { filename: lifecyclePath });

  const managerMod = { exports: {} };
  vm.runInNewContext(managerSource, {
    module: managerMod,
    exports: managerMod.exports,
    __dirname: path.dirname(managerPath),
    require(name) {
      if (name === "electron") {
        return {
          app: { getPath: () => "/mem-userdata", getLocale: () => "en-US" },
          BrowserWindow: class {},
          WebContentsView: FakeWebContentsView,
          Menu: { buildFromTemplate: () => ({ popup() {} }) },
          clipboard: {},
          dialog: { showMessageBox: async () => ({ response: 1 }) },
          ipcMain: Object.assign(new EventEmitter(), { handle() {} }),
          nativeImage: { createEmpty: () => ({}) },
          session: { fromPartition: () => memorySession },
          shell: { openExternal: async () => {} },
        };
      }
      if (name === "node:fs") return memFs;
      if (name === "node:path") return path;
      if (name === "node:crypto") return crypto;
      if (name === "node:net") return { isIP: () => 0 };
      if (name === "node:dns") return { promises: { lookup: async () => [{ address: "93.184.216.34", family: 4 }] } };
      if (name === "node:process") return { platform: "darwin" };
      if (name === "./browser-tab-lifecycle") return lifecycleMod.exports;
      if (name === "./browser-autofill") return { attachGuestAutofill: () => ({ dispose() {} }) };
      if (name === "./browser-use-permissions") return require(path.join(root, "desktop/browser-use-permissions.js"));
      if (name === "./browser-cdp-policy") return require(path.join(root, "desktop/browser-cdp-policy.js"));
      if (name === "./browser-webmcp") return require(path.join(root, "desktop/browser-webmcp.js"));
      if (name === "./browser-command-capture") return require(path.join(root, "desktop/browser-command-capture.js"));
      if (name === "./deep-link") return require(path.join(root, "desktop/deep-link.js"));
      if (name === "./managed-network-policy") {
        return { isManagedBlockedUrl: () => false, readManagedBlockedHosts: () => new Set(), markManagedNetworkSession() {} };
      }
      if (name === "./utils") {
        return {
          atomicWriteTextSync: (p, txt) => memFs.writeFileSync(p, txt),
          readJsonFileWithRecovery: (p, fb) => (memFs.existsSync(p) ? JSON.parse(memFs.readFileSync(p)) : fb),
        };
      }
      if (name.startsWith("./")) return {};
      throw new Error(`Unexpected manager require: ${name}`);
    },
    URL,
    Buffer,
    Date: FakeDate,
    Promise,
    Set,
    Map,
    WeakMap,
    WeakSet,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    Error,
    TypeError,
    setTimeout: () => ({ unref() {} }),
    clearTimeout: () => {},
  }, { filename: managerPath });

  const manager = managerMod.exports;
  manager.init({
    appendDesktopLog: () => {},
    pageSnapshotsFile: "/mem-userdata/browser-page-snapshots.json",
    getLocale: () => "en-US",
    getShortcutPreferences: () => ({}),
    getWindowByInstanceId: (id) => (id === "win-1" ? mainWindow : null),
    getMainWindows: () => [mainWindow],
    getManagedBlockedHosts: () => new Set(),
    assessBrowserNavigationPolicy: () => ({ allowed: true }),
    browserHistory: { recordVisit() {}, addVisit() {}, search: () => [] },
    browserPersonalData: {},
  });
  manager.setBrowserSettings({
    browserEnabled: true,
    approvalMode: "neverAsk",
    defaultOriginPolicy: { access: "allow" },
  });

  // Open 34 tabs across inactive threads so >32 become live-detached once tab-34 is active.
  for (let i = 1; i <= 34; i += 1) {
    fakeNow += 60_000;
    const convId = i === 34 ? "conv-active" : `conv-old-${i}`;
    await manager.create({
      id: `tab-${i}`,
      url: `https://page-${i}.example/article`,
      conversation_id: convId,
      window_instance_id: "win-1",
    });
  }
  fakeNow += 40 * 60_000; // Advance >30min past inactive-selected protection window.
  await manager.activate("tab-34", "conv-active", "win-1");
  await manager.setBounds({
    id: "tab-34",
    conversation_id: "conv-active",
    window_instance_id: "win-1",
    x: 10,
    y: 10,
    width: 800,
    height: 600,
  });

  const teardownEvents = sentEvents.filter((e) => e.channel === "minicode:embeddedBrowser:teardownRequest");
  const liveViewsWithoutFrontendAck = liveViews;

  // Open 35th tab while first teardown request remains unacknowledged (deliberately omitting the real global bridge for a negative control).
  fakeNow += 60_000;
  await manager.create({
    id: "tab-35",
    url: "https://page-35.example/article",
    conversation_id: "conv-old-35",
    window_instance_id: "win-1",
  });
  await manager.activate("tab-34", "conv-active", "win-1");
  const teardownEventsAfter35 = sentEvents.filter((e) => e.channel === "minicode:embeddedBrowser:teardownRequest");
  const liveViewsAfter35WithoutAck = liveViews;

  // Now install the real global ACK bridge, putting target tabs into suspended state,
  // then test Agent/CUA control commands (`get_text` and `close_tab`) against that suspended tab.
  assert.equal(teardownEvents.length, 1);
  const req = teardownEvents[0].payload;
  // Independent positive control: install the real production bridge called by DeferredDesktopEffects.
  const bridgeStorage = new Map();
  const bridgeModule = {exports:{}};
  const bridgeApi = {
    onTeardownRequest(callback) {bridgeTeardown=callback;return ()=>{bridgeTeardown=null;};},
    onEvent(callback) {bridgeEvent=callback;return ()=>{bridgeEvent=null;};},
    acknowledgeTeardown(payload) { return Promise.resolve().then(()=>manager.acknowledgeTeardown({...payload,windowInstanceId:"win-1"})); }
  };
  vm.runInNewContext(ts.transpileModule(workbenchSource,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText, {
    module:bridgeModule,exports:bridgeModule.exports,
    require(name){
      if(name==="./draft-window-owner")return {draftWindowOwnerId:()=>"win-1"};
      if(name==="./shared-helpers")return {readLS:k=>bridgeStorage.get(k)??null,writeLS:(k,v)=>bridgeStorage.set(k,v)};
      if(name==="../lib/safe-parse")return {safeJsonParse:(s,f)=>{try{return JSON.parse(s)}catch{return f}}};
      if(name==="../desktop/runtime")return {desktop:()=>({embeddedBrowser:bridgeApi})};
      throw Error("Unexpected bridge import:"+name);
    },console,Map,Set,Date,JSON
  },{filename:workbenchPath});
  const bridgeCleanup=bridgeModule.exports.startBrowserTabLifecycleBridge();
  assert.equal(typeof bridgeTeardown,"function");
  bridgeTeardown(req);
  await new Promise(resolve=>setImmediate(resolve));
  const liveViewsAfterProductionBridge=liveViews;
  assert.equal(liveViewsAfterProductionBridge,33,"Real bridge must release to 32 detached plus 1 presented");
  assert.ok(Array.from(bridgeStorage.values()).some(v=>JSON.parse(v).tabs.some(t=>t.isSuspended)));
  const windowLifecycle = manager.getTabLifecycleState({ windowInstanceId: "win-1" });
  const suspendedLifecycle = windowLifecycle.tabs.find((t) => t.id === req.id);
  assert.equal(suspendedLifecycle?.isSuspended, true);

  let getTextError = null;
  try {
    await manager.executeControlCommand({
      action: "get_text",
      target_id: req.id,
      conversation_id: req.conversationId,
      window_instance_id: "win-1",
    });
  } catch (err) {
    getTextError = err.message;
  }

  let closeTabError = null;
  try {
    await manager.executeControlCommand({
      action: "close_tab",
      target_id: req.id,
      conversation_id: req.conversationId,
      window_instance_id: "win-1",
    });
  } catch (err) {
    closeTabError = err.message;
  }

  assert.equal(getTextError, "Embedded browser tab is no longer available.");
  assert.equal(closeTabError, "Embedded browser tab is no longer available.");

  return {
    bridgeReachedViaDeferredDesktopEffects: true,
    liveViewsAfterProductionBridge,
    claimedZeroAckProductionPathIsFalse: true,
    teardownRequestsEmittedAt34Tabs: teardownEvents.length,
    liveWebContentsAt34TabsWithoutFrontendAck: liveViewsWithoutFrontendAck,
    teardownRequestsEmittedAt35TabsWithoutAck: teardownEventsAfter35.length,
    liveWebContentsAt35TabsWithoutFrontendAck: liveViewsAfter35WithoutAck,
    afterProductionBridgeAck: {
      tabId: req.id,
      conversationId: req.conversationId,
      isSuspended: suspendedLifecycle.isSuspended,
      sessionState: suspendedLifecycle.sessionState,
      getTextOnSuspendedTabError: getTextError,
      closeTabOnSuspendedTabError: closeTabError,
    },
  };
}

(async () => {
  const refBytes = asarRead(
    "/Applications/ChatGPT.app/Contents/Resources/app.asar",
    ".vite/build/early-bootstrap-916-3539fd2a37f1bebe.js",
  );
  const refText = refBytes.toString("utf8");
  const refOffsets = {
    getPageRestoreResults: refText.indexOf("getPageRestoreResults(e,t){"),
    snapshotReady: refText.indexOf('status:"snapshot-ready"'),
    navigationHistoryRestore: refText.indexOf("r.navigationHistory.restore({entries:i.entries,index:s})"),
    suspendDetachedThread: refText.indexOf("suspendDetachedThread(e,t){"),
  };
  for (const [k, v] of Object.entries(refOffsets)) {
    assert.ok(v > 0, `Expected reference offset for ${k}`);
  }

  const productionCallerScan = scanFrontendProductionCallers();
  const effectsSource = fs.readFileSync(path.join(root,"frontend/src.v2/desktop/DeferredDesktopEffects.tsx"),"utf8");
  const appSource = fs.readFileSync(path.join(root,"frontend/src.v2/App.tsx"),"utf8");
  assert.ok(effectsSource.includes("useEffect(() => startBrowserTabLifecycleBridge(), [])"));
  assert.ok(appSource.includes("<DeferredDesktopEffectsHost />"));
  for (const [sym, hits] of Object.entries(productionCallerScan)) {
    assert.deepEqual(hits, [], `Expected zero production callers for ${sym}`);
  }

  const workbenchOverwrite = runWorkbenchOverwriteCase();
  const hostAndSuspendedControl = await runHostLifecycleAndSuspendedControlCase();

  assert.equal(hostAndSuspendedControl.liveWebContentsAt34TabsWithoutFrontendAck, 34);
  assert.equal(hostAndSuspendedControl.liveWebContentsAt35TabsWithoutAck ?? hostAndSuspendedControl.liveWebContentsAt35TabsWithoutFrontendAck, 35);
  assert.equal(hostAndSuspendedControl.teardownRequestsEmittedAt35TabsWithoutAck, 1);

  const output = {
    issueId: "AUDIT261205-DESK-021",
    reopens: "AUDIT261205-DESK-001",
    files: {
      "desktop/embedded-browser-manager.js": sha256(managerSource),
      "desktop/browser-tab-lifecycle.js": sha256(lifecycleSource),
      "frontend/src.v2/stores/browser-workbench.ts": sha256(workbenchSource),
      "frontend/src.v2/panels/BrowserPanel.tsx": sha256(browserPanelSource),
      "frontend/src.v2/desktop/runtime.ts": sha256(runtimeSource),
      "reference:26.1201.41126:early-bootstrap-916-3539fd2a37f1bebe.js": sha256(refBytes),
    },
    referenceOffsets: refOffsets,
    productionCallerScan,
    scanWarning:"This excludes the real bridge definition file; zero matches cannot establish missing ACK production wiring.",
    workbenchOverwrite,
    hostAndSuspendedControl,
  };

  const outPath = path.join(__dirname, "desk021-cross-review-result.json");
  fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log("DESK-021 memory probe passed ->", outPath);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
