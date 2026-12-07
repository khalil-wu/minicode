"use strict";

// Audit only: pure in-memory execution of real production modules for DESK-024.
// Cross-review: capture standalone routing and per-window listeners, then exercise
// the shared session guard and the reference restriction owner. Electron inherited
// security preferences and native navigation outcomes are not simulated by this fixture.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const assert = require("node:assert/strict");

const root = "/Volumes/D/MiniCode";
const mainPath = path.join(root, "desktop/main.js");
const lifecyclePath = path.join(root, "desktop/browser-tab-lifecycle.js");
const managerPath = path.join(root, "desktop/embedded-browser-manager.js");

const mainSource = fs.readFileSync(mainPath, "utf8");
const lifecycleSource = fs.readFileSync(lifecyclePath, "utf8");
const managerSource = fs.readFileSync(managerPath, "utf8");
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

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

(async () => {
  const refBytes = asarRead(
    "/Applications/ChatGPT.app/Contents/Resources/app.asar",
    ".vite/build/early-bootstrap-916-3539fd2a37f1bebe.js",
  );
  const refText = refBytes.toString("utf8");
  const refContextMenuOpenInBrowserOffset = refText.indexOf("onOpenInBrowser:(e,t)=>{u({type:\"open-browser-tab\"");
  const refWindowOpenHandlerOffset = refText.indexOf("n.setWindowOpenHandler(({disposition:t,features:i,referrer:s,url:a})=>");
  assert.ok(refContextMenuOpenInBrowserOffset > 0 && refWindowOpenHandlerOffset > 0);

  const restrictionStart = refText.indexOf("class lP{");
  const restrictionEnd = refText.indexOf("let l_=", restrictionStart);
  assert.ok(restrictionStart>0 && restrictionEnd>restrictionStart);
  const Restriction = vm.runInNewContext(`(${refText.slice(restrictionStart,restrictionEnd)})`, {
    URL, td:{V$E(){throw Error("Inactive browser-use restriction must not inspect URL predicate");}}, lx:false,
  });
  const manualPage = {threadState:{isBrowserUseNavigationRestrictionActive:false}};
  const restriction = new Restriction({findPageStateForWebContentsId:()=>manualPage});
  const referenceInactiveRestriction = {
    loopback:restriction.isRestrictedForWebContentsId(1,"http://127.0.0.1:8080/secret"),
    localFile:restriction.isRestrictedForWebContentsId(1,"file:///controlled-example.txt"),
    rangeUTF16:[restrictionStart,restrictionEnd],
  };
  assert.equal(referenceInactiveRestriction.loopback,false);
  assert.equal(referenceInactiveRestriction.localFile,false);

  // Extract real `onOpenLinkInNewWindow` callback from desktop/main.js
  const cbStart = mainSource.indexOf("onOpenLinkInNewWindow: (ownerEntry, linkURL) => {");
  const cbEnd = mainSource.indexOf("onMenuStateChanged:", cbStart);
  assert.ok(cbStart > 0 && cbEnd > cbStart, "Expected onOpenLinkInNewWindow in desktop/main.js");
  const callbackSnippet = mainSource.slice(cbStart, cbEnd).trim().replace(/,\s*$/, "");

  let nextWcId = 200;
  const dialogCalls = [];
  const createdPopups = [];

  let sharedBeforeRequest = null;
  const memorySession = {
    webRequest: {
      onBeforeRequest(_filter, callback) {sharedBeforeRequest=callback;},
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
      this.session = memorySession;
      this.windowOpenHandler = null;
      this.navigationHistory = {
        canGoBack: () => false,
        canGoForward: () => false,
        getActiveIndex: () => 0,
        getAllEntries: () => [{ url: this._url, title: "" }],
      };
    }
    isDestroyed() { return this._destroyed; }
    destroy() { this._destroyed = true; this.emit("destroyed"); }
    getURL() { return this._url; }
    getTitle() { return this._url; }
    isLoading() { return false; }
    isLoadingMainFrame() { return false; }
    isWaitingForResponse() { return false; }
    isCurrentlyAudible() { return false; }
    isAudioMuted() { return false; }
    getZoomFactor() { return 1; }
    setWindowOpenHandler(fn) { this.windowOpenHandler = fn; }
    async loadURL(url) {
      this._url = url;
      this.emit("did-navigate", {}, url);
    }
  }

  class FakeBrowserWindow extends EventEmitter {
    constructor(options = {}) {
      super();
      this.options = options;
      this.webContents = new FakeWebContents();
      this.loadedUrls = [];
      createdPopups.push(this);
    }
    isDestroyed() { return false; }
    async loadURL(url) {
      this.loadedUrls.push(url);
      await this.webContents.loadURL(url);
    }
  }

  class FakeWebContentsView {
    constructor(options = {}) {
      this.options = options;
      this.webContents = new FakeWebContents();
    }
    setBounds() {}
    setVisible() {}
  }

  const mainWin = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    contentView: { addChildView() {}, removeChildView() {} },
    webContents: { id: 1, isDestroyed: () => false, getZoomFactor: () => 1, send() {} },
  });

  const lifecycleMod = { exports: {} };
  vm.runInNewContext(lifecycleSource, {
    module: lifecycleMod,
    exports: lifecycleMod.exports,
    require(name) {
      if (name === "node:fs") return { existsSync: () => false, mkdirSync() {}, writeFileSync() {}, renameSync() {} };
      if (name === "node:path") return path;
      if (name === "node:crypto") return crypto;
      if (name === "./utils") {
        return {
          atomicWriteTextSync: () => {},
          readJsonFileWithRecovery: (_p, fb) => fb,
        };
      }
      throw new Error(`Unexpected lifecycle import: ${name}`);
    },
    URL,
    Buffer,
    Date,
    setTimeout: (fn) => { fn(); return { unref() {} }; },
    clearTimeout: () => {},
  }, { filename: lifecyclePath });

  const managerMod = { exports: {} };
  vm.runInNewContext(
    `${managerSource}\nmodule.exports.__auditGetViewEntry = (winId, id) => views.get(viewKey(winId, id));` +
    `\nmodule.exports.__auditOpenNewTab = (entry, url) => openContextLinkInNewTab(entry, url);`,
    {
      module: managerMod,
      exports: managerMod.exports,
      __dirname: path.dirname(managerPath),
      require(name) {
        if (name === "electron") {
          return {
            app: { getPath: () => "/mem-userdata", getLocale: () => "en-US" },
            BrowserWindow: FakeBrowserWindow,
            WebContentsView: FakeWebContentsView,
            Menu: { buildFromTemplate: () => ({ popup() {} }) },
            clipboard: {},
            dialog: {
              showMessageBox: async (_win, opts) => {
                dialogCalls.push(opts);
                return { response: 1 };
              },
            },
            ipcMain: Object.assign(new EventEmitter(), { handle() {} }),
            nativeImage: { createEmpty: () => ({}) },
            session: { fromPartition: () => memorySession },
            shell: { openExternal: async () => {} },
          };
        }
        if (name === "node:fs") return { existsSync: () => false, mkdirSync() {}, writeFileSync() {}, renameSync() {} };
        if (name === "node:path") return path;
        if (name === "node:crypto") return crypto;
        if (name === "node:net") {
          return {
            isIP: (h) => (/^\d+\.\d+\.\d+\.\d+$/.test(h) ? 4 : 0),
          };
        }
        if (name === "node:dns") {
          return {
            promises: {
              lookup: async (host) => (
                host === "rebind-private.example"
                  ? [{ address: "127.0.0.1", family: 4 }]
                  : [{ address: "93.184.216.34", family: 4 }]
              ),
            },
          };
        }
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
            atomicWriteTextSync: () => {},
            readJsonFileWithRecovery: (_p, fb) => fb,
          };
        }
        if (name.startsWith("./")) return {};
        throw new Error(`Unexpected require: ${name}`);
      },
      URL,
      Buffer,
      Date,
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
      setTimeout: (fn) => { fn(); return { unref() {} }; },
      clearTimeout: () => {},
    },
    { filename: managerPath },
  );

  const manager = managerMod.exports;
  const mainCallbackObj = vm.runInNewContext(
    `({ ${callbackSnippet} })`,
    {
      BrowserWindow: FakeBrowserWindow,
      path,
      __dirname: path.dirname(mainPath),
      embeddedBrowserManager: manager,
      appendDesktopLog: () => {},
    },
  );

  manager.init({
    appendDesktopLog: () => {},
    getLocale: () => "en-US",
    getShortcutPreferences: () => ({}),
    getWindowByInstanceId: (id) => (id === "win-1" ? mainWin : null),
    getMainWindows: () => [mainWin],
    getManagedBlockedHosts: () => new Set(),
    assessBrowserNavigationPolicy: () => ({ allowed: true }),
    browserHistory: { recordVisit() {}, addVisit() {}, search: () => [] },
    browserPersonalData: {},
    onOpenLinkInNewWindow: mainCallbackObj.onOpenLinkInNewWindow,
  });

  await manager.create({
    id: "tab-main",
    url: "https://docs.example/index",
    conversation_id: "conv-1",
    window_instance_id: "win-1",
  });
  const managedEntry = manager.__auditGetViewEntry("win-1", "tab-main");
  const managedWillNavigateCount = managedEntry.view.webContents.listenerCount("will-navigate");
  const managedWillRedirectCount = managedEntry.view.webContents.listenerCount("will-redirect");

  // Case A: Right-clicking a `file:///etc/passwd` or `http://127.0.0.1:3000/local-dev` link on a public webpage
  // and choosing "Open Link in New Window" passes `{ manualNavigation: true }` into `assessNavigationTarget`,
  // which allows BOTH local `file://` URLs and private loopback URLs directly into an address-bar-less popup
  // with ZERO confirmation dialogs!
  const openedLocalFileInPopup = manager.openContextLinkInNewWindow(managedEntry, "file:///etc/passwd");
  const openedLoopbackInPopup = manager.openContextLinkInNewWindow(managedEntry, "http://127.0.0.1:3000/local-dev");
  assert.equal(openedLocalFileInPopup, true);
  assert.equal(openedLoopbackInPopup, true);
  assert.equal(dialogCalls.length, 0);
  assert.equal(createdPopups.length, 2);
  assert.deepEqual(createdPopups[0].loadedUrls, ["file:///etc/passwd"]);
  assert.deepEqual(createdPopups[1].loadedUrls, ["http://127.0.0.1:3000/local-dev"]);

  // Create a clean public tab and open a normal HTTPS link in a new window to inspect popup & grandchild guards
  await manager.create({
    id: "tab-public",
    url: "https://portal.example/start",
    conversation_id: "conv-1",
    window_instance_id: "win-1",
  });
  const publicEntry = manager.__auditGetViewEntry("win-1", "tab-public");

  const openedPublicPopup = manager.openContextLinkInNewWindow(publicEntry, "https://public.example/jump");
  assert.equal(openedPublicPopup, true);
  assert.equal(createdPopups.length, 3);
  const popup = createdPopups[2];

  const popupWillNavigateCount = popup.webContents.listenerCount("will-navigate");
  const popupWillRedirectCount = popup.webContents.listenerCount("will-redirect");
  assert.equal(popupWillNavigateCount, 0);
  assert.equal(popupWillRedirectCount, 0);

  // Simulate 302 redirect inside popup to `http://127.0.0.1:8080/secret` and `file:///etc/passwd`
  let redirectPrevented = false;
  popup.webContents.emit(
    "will-redirect",
    { preventDefault() { redirectPrevented = true; } },
    "http://127.0.0.1:8080/secret",
    true,
    true,
  );
  assert.equal(redirectPrevented, false);

  // Exercise the shared production request guard, which the original probe omitted.
  assert.equal(typeof sharedBeforeRequest,"function");
  const sharedRequestDecision = await new Promise(resolve => sharedBeforeRequest({
    id:77,webContentsId:popup.webContents.id,resourceType:"mainFrame",url:"http://127.0.0.1:8080/secret"
  },resolve));
  assert.equal(sharedRequestDecision.cancel,false);

  // Inspect popup windowOpenHandler and grandchild window registration
  const childDecision = popup.webContents.windowOpenHandler({ url: "https://child-popup.example/next" });
  const normalizedChildDecision = JSON.parse(JSON.stringify(childDecision));
  assert.deepEqual(normalizedChildDecision, { action: "allow" });
  assert.equal("overrideBrowserWindowOptions" in normalizedChildDecision, false);

  const grandchildWin = new FakeBrowserWindow({});
  popup.webContents.emit("did-create-window", grandchildWin, { url: "https://child-popup.example/next" });
  assert.equal(grandchildWin.webContents.windowOpenHandler, null);
  assert.equal(grandchildWin.webContents.listenerCount("will-navigate"), 0);
  assert.equal(grandchildWin.webContents.listenerCount("will-redirect"), 0);

  const output = {
    issueId: "AUDIT261205-DESK-024",
    reopens: "AUDIT261205-DESK-003",
    files: {
      "desktop/main.js": sha256(mainSource),
      "desktop/embedded-browser-manager.js": sha256(managerSource),
      "reference:26.1201.41126:early-bootstrap-916-3539fd2a37f1bebe.js": sha256(refBytes),
    },
    referenceInactiveRestriction,
    independentSharedGuardCheck: {guardPresent: true, requestDecision: sharedRequestDecision, note:"The actual shared guard runs and grants this manual-navigation request; no-listener does not mean no guard."},
    referenceOffsets: {
      contextMenuOpenInBrowser: refContextMenuOpenInBrowserOffset,
      managedWindowOpenHandler: refWindowOpenHandlerOffset,
    },
    unconfirmedFileAndLoopbackPopupLoads: {
      openedLocalFileInPopup,
      filePopupLoadedUrls: createdPopups[0].loadedUrls,
      openedLoopbackInPopup,
      loopbackPopupLoadedUrls: createdPopups[1].loadedUrls,
      confirmationDialogsShown: dialogCalls.length,
    },
    standalonePopupSecurityGaps: {
      managedViewListenerCounts: {
        willNavigate: managedWillNavigateCount,
        willRedirect: managedWillRedirectCount,
      },
      standalonePopupListenerCounts: {
        willNavigate: popupWillNavigateCount,
        willRedirect: popupWillRedirectCount,
      },
      publicPopupLoadedUrls: popup.loadedUrls,
      redirectToLoopbackPrevented: redirectPrevented,
      popupWindowOpenDecision: normalizedChildDecision,
      popupWindowOpenHasOverrideBrowserWindowOptions: "overrideBrowserWindowOptions" in normalizedChildDecision,
      grandchildHasWindowOpenHandler: grandchildWin.webContents.windowOpenHandler !== null,
      grandchildWillRedirectListeners: grandchildWin.webContents.listenerCount("will-redirect"),
    },
  };

  const outPath = path.join(__dirname, "desk024-cross-review-result.json");
  fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log("DESK-024 memory probe passed ->", outPath);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
