"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const test = require("node:test");
const { EventEmitter } = require("node:events");

const { DEFAULT_WINDOW_STATE, isTrustedRendererUrl } = require("../../window-manager");

test("renderer navigation stays on the configured development origin", () => {
  const target = { type: "url", value: "http://127.0.0.1:5173/" };

  assert.equal(isTrustedRendererUrl(target, "http://127.0.0.1:5173/settings"), true);
  assert.equal(isTrustedRendererUrl(target, "http://127.0.0.1:8000/"), false);
  assert.equal(isTrustedRendererUrl(target, "https://example.com/"), false);
});

test("packaged renderer navigation stays on the exact local entry file", () => {
  const entry = path.resolve("frontend", "dist", "index.html");
  const entryUrl = pathToFileURL(entry).href;
  const otherUrl = pathToFileURL(path.resolve("other.html")).href;

  assert.equal(isTrustedRendererUrl({ type: "file", value: entry }, entryUrl), true);
  assert.equal(isTrustedRendererUrl({ type: "file", value: entry }, otherUrl), false);
});

test("local entry navigation uses Electron file URLs and rejects other files or remote hosts", async (t) => {
  const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mc-win-navigation-"));
  const electronId = require.resolve("electron");
  const windowManagerId = require.resolve("../../window-manager");
  const originalElectron = require.cache[electronId];
  class FakeBrowserWindow extends EventEmitter {
    constructor() {
      super();
      this.loadedFiles = [];
      this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {} });
    }
    loadFile(file) { this.loadedFiles.push(file); return Promise.resolve(); }
    isDestroyed() { return false; }
  }
  require.cache[electronId] = { id: electronId, filename: electronId, loaded: true, exports: {
    app: { isPackaged: false, getPath: () => probeRoot },
    BrowserWindow: FakeBrowserWindow,
    shell: {}, dialog: {},
    screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] },
  } };
  t.after(() => {
    delete require.cache[windowManagerId];
    if (originalElectron) require.cache[electronId] = originalElectron;
    else delete require.cache[electronId];
    fs.rmSync(probeRoot, { recursive: true, force: true });
  });
  for (const directory of ["ordinary", "测试 空格#问号?"]) {
    await t.test(directory, async () => {
      delete require.cache[windowManagerId];
      const manager = require("../../window-manager");
      const appRoot = path.join(probeRoot, directory);
      const entry = path.join(appRoot, "frontend", "dist", "index.html");
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.writeFileSync(entry, "<html></html>");
      manager.init({ getAppRoot: () => appRoot, preloadFile: path.join(appRoot, "preload.js") });
      const window = await manager.createNewWindow({ windowOwnerId: "navigation-probe" });
      assert.deepEqual(window.loadedFiles, [entry]);
      const entryUrl = pathToFileURL(window.loadedFiles[0]);
      const remoteFileUrl = new URL(entryUrl);
      remoteFileUrl.host = "remote.invalid";
      const cases = [
        [entryUrl.href, false],
        [`${entryUrl.href}?workspace=%2Ftmp#settings`, false],
        [pathToFileURL(path.join(appRoot, "other.html")).href, true],
        [remoteFileUrl.href, true],
        ["https://example.com/", true],
        ["http://127.0.0.1:5173/", true],
      ];
      for (const [url, expectedPrevented] of cases) {
        let prevented = false;
        window.webContents.emit("will-navigate", { preventDefault() { prevented = true; } }, url);
        assert.equal(prevented, expectedPrevented, url);
      }
    });
  }
});

test("default and minimum bounds of a standard main window align with Codex Desktop (1280x820 / min 480x600)", async () => {
  assert.equal(DEFAULT_WINDOW_STATE.width, 1280);
  assert.equal(DEFAULT_WINDOW_STATE.height, 820);
  assert.equal(DEFAULT_WINDOW_STATE.minWidth, 480);
  assert.equal(DEFAULT_WINDOW_STATE.minHeight, 600);

  const createdOptions = [];
  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), "mc-win-bounds-"));
  class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      createdOptions.push(options);
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = () => {};
    }
    loadFile() { return Promise.resolve(); }
    loadURL() { return Promise.resolve(); }
    isDestroyed() { return false; }
    isMaximized() { return false; }
    getNormalBounds() { return { x: 0, y: 0, width: DEFAULT_WINDOW_STATE.width, height: DEFAULT_WINDOW_STATE.height }; }
    getBounds() { return { x: 0, y: 0, width: DEFAULT_WINDOW_STATE.width, height: DEFAULT_WINDOW_STATE.height }; }
    once(event, handler) { return super.once(event, handler); }
  }
  const fakeElectron = {
    app: { isPackaged: false, getPath: () => tmpUserData },
    BrowserWindow: FakeBrowserWindow,
    shell: {},
    dialog: {},
    screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] },
  };
  const electronId = require.resolve("electron");
  const windowManagerId = require.resolve("../../window-manager");
  const originalElectron = require.cache[electronId];
  require.cache[electronId] = { id: electronId, filename: electronId, loaded: true, exports: fakeElectron };
  delete require.cache[windowManagerId];
  try {
    const fresh = require("../../window-manager");
    const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mc-app-root-"));
    const distFile = path.join(appRoot, "frontend", "dist", "index.html");
    fs.mkdirSync(path.dirname(distFile), { recursive: true });
    fs.writeFileSync(distFile, "<html></html>");
    fresh.init({ getAppRoot: () => appRoot, preloadFile: path.join(appRoot, "preload.js"), isHttpUrl: () => false });
    await fresh.createNewWindow({ windowOwnerId: "primary" });
    assert.equal(createdOptions.length, 1);
    assert.equal(createdOptions[0].width, 1280);
    assert.equal(createdOptions[0].height, 820);
    assert.equal(createdOptions[0].minWidth, 480);
    assert.equal(createdOptions[0].minHeight, 600);
    fs.rmSync(appRoot, { recursive: true, force: true });
  } finally {
    delete require.cache[windowManagerId];
    if (originalElectron) require.cache[electronId] = originalElectron;
    else delete require.cache[electronId];
    fs.rmSync(tmpUserData, { recursive: true, force: true });
  }
});

test("W11DESK-14: CUA PiP floating window loads HTML shell once, pushes incremental frames via IPC, and authenticates 4 controls", async (t) => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const {
    createCuaPipWindowController,
    CUA_PIP_FRAME_CHANNEL,
    CUA_PIP_CONTROL_CHANNEL,
  } = require("../../cua-pip-window");

  // 1) Verify cua-pip-preload.js runs cleanly in sandboxed VM and exposes only minicodeCuaPipBridge
  const exposed = {};
  const preloadListeners = new Map();
  const preloadInvokes = [];
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "cua-pip-preload.js"), "utf8"), {
    require(name) {
      assert.equal(name, "electron", "cua-pip-preload.js must only require electron");
      return {
        contextBridge: { exposeInMainWorld: (key, api) => { exposed[key] = api; } },
        ipcRenderer: {
          on: (ch, fn) => preloadListeners.set(ch, fn),
          removeListener: (ch) => preloadListeners.delete(ch),
          invoke: (ch, payload) => { preloadInvokes.push({ ch, payload }); return Promise.resolve({ ok: true }); },
        },
      };
    },
  });
  assert.deepEqual(Object.keys(exposed), ["minicodeCuaPipBridge"]);
  await exposed.minicodeCuaPipBridge.control("return-to-main", { conversationId: "c1" });
  assert.equal(preloadInvokes[0].ch, CUA_PIP_CONTROL_CHANNEL);
  assert.equal(preloadInvokes[0].payload.action, "return-to-main");

  // 2) Full controller lifecycle with mock BrowserWindow, ipcMain, screen
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-cua-pip-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const prefsPath = path.join(tmpDir, "cua-pip-state.json");
  const ipcHandlers = new Map();
  const ipcMain = {
    handle: (ch, fn) => ipcHandlers.set(ch, fn),
    removeHandler: (ch) => ipcHandlers.delete(ch),
  };
  const screenEmitter = new EventEmitter();
  screenEmitter.getPrimaryDisplay = () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } });
  const createdWindows = [];
  class FakePipWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.options = opts;
      this.destroyed = false;
      this.visible = false;
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this.loadedUrls = [];
      this.sent = [];
      this.workspaceCalls = [];
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler() {},
        send: (ch, payload) => this.sent.push({ ch, payload }),
      });
      createdWindows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    show() { this.visible = true; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    setMenuBarVisibility() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces(...args) { this.workspaceCalls.push(args); }
    setBounds(b) { this.bounds = b; }
    getBounds() { return this.bounds; }
    loadURL(url) { this.loadedUrls.push(url); return Promise.resolve(); }
    destroy() { this.destroyed = true; this.visible = false; this.emit("closed"); }
  }

  const actions = [];
  const pip = createCuaPipWindowController({
    BrowserWindow: FakePipWindow,
    ipcMain,
    screen: screenEmitter,
    nativeTheme: { shouldUseDarkColors: true },
    preferencesPath: prefsPath,
    platform: "darwin",
    onReturnToMain: (cid) => actions.push(["return", cid]),
    onExpandToSidebar: (cid) => actions.push(["sidebar", cid]),
    onSendToPet: (info) => actions.push(["pet", info.conversationId]),
  });
  t.after(() => pip.dispose());

  const shown = pip.show({ conversationId: "conv-1" });
  assert.equal(shown.visible, true);
  assert.equal(createdWindows.length, 1);
  const win = createdWindows[0];
  assert.equal(win.options.type, "panel");
  assert.equal(win.options.webPreferences.sandbox, true);
  assert.equal(win.options.webPreferences.nodeIntegration, false);
  assert.equal(win.options.webPreferences.preload, path.join(desktopRoot, "cua-pip-preload.js"));
  assert.deepEqual(win.workspaceCalls[0], [true, { visibleOnFullScreen: true, skipTransformProcessType: true }]);
  assert.equal(win.loadedUrls.length, 1);

  // W10DW4-04: Frames pushed BEFORE did-finish-load are queued and replayed on did-finish-load (0 dropped first frames)
  const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const earlyPush = pip.pushFrame({ conversationId: "conv-1", title: "Frame 1", dataUrl: tinyPng, width: 1280, height: 720, cursor: { visible: true, x: 40, y: 50 } });
  assert.equal(earlyPush.queued, true);
  assert.equal(win.sent.length, 0, "must queue initial state/frame until did-finish-load");
  win.webContents.emit("did-finish-load");
  assert.equal(win.sent.filter(m => m.ch === CUA_PIP_FRAME_CHANNEL).length, 1, "must replay queued first frame on did-finish-load");
  assert.equal(win.sent.filter(m => m.ch === "minicode:cuaPip:state").length, 1, "must replay queued state on did-finish-load");

  // Subsequent frame pushes stream immediately via IPC without reloading loadURL
  pip.pushFrame({ conversationId: "conv-1", title: "Frame 2", dataUrl: tinyPng, width: 1280, height: 720, cursor: { visible: true, x: 80, y: 90 } });
  assert.equal(win.loadedUrls.length, 1, "pushFrame must NEVER reload HTML via loadURL");
  assert.equal(win.sent.filter(m => m.ch === CUA_PIP_FRAME_CHANNEL).length, 2);
  assert.throws(() => pip.pushFrame({ dataUrl: "https://evil.example/x.png" }), TypeError);

  // W10DW4-04: Resize burst debounces disk writes and flushes on dispose
  const writeSpy = t.mock.method(fs, "writeFileSync");
  const writesBeforeResize = writeSpy.mock.callCount();
  win.bounds = { x: 0, y: 0, width: 400, height: 260 };
  win.emit("resize");
  win.bounds = { x: 0, y: 0, width: 420, height: 280 };
  win.emit("resize");
  assert.equal(writeSpy.mock.callCount(), writesBeforeResize, "rapid resize events must be debounced rather than writing synchronously per pixel");
  writeSpy.mock.restore();

  // Sender-authenticated IPC control handler
  const handler = ipcHandlers.get(CUA_PIP_CONTROL_CHANNEL);
  assert.throws(() => handler({ sender: {} }, { action: "return-to-main" }), { code: "ERR_UNTRUSTED_IPC_SENDER" });

  await handler({ sender: win.webContents }, { action: "toggle-position" });
  assert.equal(pip.getState().position, "bottom-left");
  await handler({ sender: win.webContents }, { action: "return-to-main", conversationId: "conv-1" });
  assert.deepEqual(actions[0], ["return", "conv-1"]);
  pip.show({ conversationId: "conv-1" });
  await handler({ sender: win.webContents }, { action: "expand-sidebar", conversationId: "conv-1" });
  assert.deepEqual(actions[1], ["sidebar", "conv-1"]);
  pip.show({ conversationId: "conv-1" });
  await handler({ sender: win.webContents }, { action: "send-to-pet", conversationId: "conv-1" });
  assert.deepEqual(actions[2], ["pet", "conv-1"]);

  // Hide-chat & hide-all persist across controller restarts
  await handler({ sender: win.webContents }, { action: "hide-chat", conversationId: "conv-1" });
  assert.equal(pip.show({ conversationId: "conv-1" }).visible, false, "hidden chat must stay hidden unless forced");
  await handler({ sender: win.webContents }, { action: "hide-all" });
  assert.equal(pip.getState().hiddenGlobally, true);

  pip.dispose();
  assert.equal(screenEmitter.listenerCount("display-added"), 0);
  assert.equal(ipcHandlers.has(CUA_PIP_CONTROL_CHANNEL), false);

  const reloaded = createCuaPipWindowController({
    BrowserWindow: FakePipWindow,
    ipcMain,
    screen: screenEmitter,
    preferencesPath: prefsPath,
    platform: "win32",
  });
  t.after(() => reloaded.dispose());
  assert.equal(reloaded.getState().position, "bottom-left");
  assert.equal(reloaded.getState().hiddenGlobally, true);
  assert.deepEqual(reloaded.getState().hiddenConversations, ["conv-1"]);
  reloaded.show({ conversationId: "conv-1", force: true });
  const winWin = createdWindows[1];
  assert.equal(winWin.options.accentColor, false);
  assert.equal(winWin.options.roundedCorners, false);
  assert.equal(winWin.options.thickFrame, false);
});

test("UI13-10 & W8DT1-14: setWindowTitle updates native title safely and isTrustedRendererUrl validates app://- custom protocol host", () => {
  const { setWindowTitle } = require("../../window-manager");
  let appliedTitle = "";
  const fakeWin = {
    webContents: {},
    isDestroyed: () => false,
    setTitle: (title) => { appliedTitle = title; },
  };
  assert.equal(setWindowTitle(fakeWin, "  Fix Auth\r\nBug  "), "Fix Auth Bug");
  assert.equal(appliedTitle, "Fix Auth Bug");
  assert.equal(setWindowTitle(fakeWin, "   "), "MiniCode");
  assert.equal(appliedTitle, "MiniCode");

  const appTarget = { type: "url", value: "app://-/index.html" };
  assert.equal(isTrustedRendererUrl(appTarget, "app://-/index.html"), true);
  assert.equal(isTrustedRendererUrl(appTarget, "app://-/settings"), true);
  assert.equal(isTrustedRendererUrl(appTarget, "app://evil/index.html"), false);
  assert.equal(isTrustedRendererUrl(appTarget, "https://evil.example/"), false);
});

test("macOS traffic lights, header heights, default sidebar width and context ring follow desktop preferences", (t) => {
  const { WINDOW_GEOMETRY_TOKENS, windowButtonPosition, getMacOSWindowControlsPosition } = require("../../window-manager");
  const preferences = require("../../preferences");

  assert.equal(WINDOW_GEOMETRY_TOKENS.toolbarHeight, 46);
  assert.equal(WINDOW_GEOMETRY_TOKENS.compactHeaderHeight, 44);
  assert.equal(WINDOW_GEOMETRY_TOKENS.windowsTitleBarHeight, 36);
  assert.equal(WINDOW_GEOMETRY_TOKENS.defaultSidebarWidth, 260);
  assert.deepEqual(windowButtonPosition(1, 46), { x: 16, y: 16 });
  assert.deepEqual(windowButtonPosition(1, 44), { x: 16, y: 15 });
  assert.deepEqual(windowButtonPosition(1.25, 46), { x: 16, y: 22 });
  assert.deepEqual(getMacOSWindowControlsPosition(35, "27.2.0", 16), { x: 16, y: 10 });
  assert.deepEqual(getMacOSWindowControlsPosition(35, "24.6.0", 16), { x: 16, y: 9 });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-w8vis11-prefs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "preferences.json");
  preferences.init(file);
  assert.equal(preferences.getPreferences().showContextWindowUsage, true);
  assert.equal(preferences.initializeSidebarWidth().width, 260);
  preferences.setPreferences({ showContextWindowUsage: false });
  preferences.init(file);
  assert.equal(preferences.getPreferences().showContextWindowUsage, false);
});

test("W11SET-03: dual-screen presentation slideshow syncs slides/notes/timer and IPC ensureHost never leaks adminToken or mcpToken", async (t) => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const { createArtifactSessionHost } = require("../../artifact-session-host");

  const createdWindows = [];
  let failNotes = false;
  let load = async () => {};
  class FakeSlideshowWindow extends EventEmitter {
    constructor(options) {
      super();
      if (failNotes && options.title.endsWith(" — Presenter Notes")) throw new Error("notes unavailable");
      this.options = options;
      this.destroyed = false;
      this.sent = [];
      this.loadedUrls = [];
      this.webContents = Object.assign(new EventEmitter(), {
        id: createdWindows.length + 100,
        send: (ch, payload) => this.sent.push({ ch, payload }),
        setWindowOpenHandler: () => {},
        getZoomFactor: () => 1,
      });
      createdWindows.push(this);
    }
    loadURL(url) { this.loadedUrls.push(url); return load(this.options.title); }
    isDestroyed() { return this.destroyed; }
    close() { if (!this.destroyed) { this.destroyed = true; this.emit("closed"); } }
  }

  const wmBox = { exports: {} };
  const wmSource = fs.readFileSync(path.join(desktopRoot, "window-manager.js"), "utf8");
  vm.runInNewContext(wmSource, {
    module: wmBox,
    exports: wmBox.exports,
    __dirname: desktopRoot,
    __filename: path.join(desktopRoot, "window-manager.js"),
    process,
    console,
    Buffer,
    URL,
    setTimeout,
    clearTimeout,
    require: (name) => {
      if (name === "electron") {
        return {
          BrowserWindow: FakeSlideshowWindow,
          shell: {},
          dialog: {},
          screen: {
            getAllDisplays: () => [
              { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } },
              { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, workArea: { x: 1440, y: 0, width: 1920, height: 1080 } },
            ],
          },
        };
      }
      return requireDesktop(name);
    },
  });
  const wm = wmBox.exports;

  const ownerSent = [];
  const ownerWin = {
    isDestroyed: () => false,
    webContents: { mainFrame: { url: "file:///minicode/index.html" }, getURL: () => "file:///minicode/index.html", send: (ch, p) => ownerSent.push({ ch, p }) },
  };
  const opened = await wm.openPresentationSlideshowWindow({
    sessionId: "deck-show-1",
    title: "Board Review",
    slides: [
      { id: "s1", background: "#000", elements: [], speakerNotes: "Welcome" },
      { id: "s2", background: "#fff", elements: [], speakerNotes: "Revenue breakdown" },
    ],
    withNotes: true,
    fullscreen: true,
    ownerWindow: ownerWin,
  });
  assert.equal(opened.stageWindowOpen, true);
  assert.equal(opened.notesWindowOpen, true);
  assert.equal(createdWindows.length, 2);
  assert.equal(createdWindows[0].options.x, 1440, "stage slideshow window must target secondary display when available");
  assert.equal(createdWindows[0].options.fullscreen, true);
  assert.equal(createdWindows[0].options.webPreferences.sandbox, true);
  assert.equal(createdWindows[1].options.x, 0, "presenter notes window must target primary display");

  const press = (win, key, extra = {}) => {
    let prevented = false;
    win.webContents.emit("before-input-event", { preventDefault() { prevented = true; } },
      { type: "keyDown", key, ...extra });
    return prevented;
  };
  assert.equal(press(createdWindows[0], "ArrowRight"), true);
  assert.equal(ownerSent.at(-1).p.currentSlideIndex, 1);
  assert.equal(createdWindows[1].sent.at(-1).payload.speakerNotes, "Revenue breakdown");
  assert.equal(press(createdWindows[1], "PageUp"), true);
  assert.equal(createdWindows[0].sent.at(-1).payload.currentSlideIndex, 0);
  assert.equal(press(createdWindows[1], "End", { type: "keyUp" }), false);
  assert.equal(press(createdWindows[0], "ArrowRight", { meta: true }), false);
  assert.equal(press(createdWindows[0], "ArrowLeft"), true);
  assert.equal(ownerSent.at(-1).p.currentSlideIndex, 0);

  const synced = wm.syncPresentationSlideshow("deck-show-1", {
    currentSlideIndex: 1,
    speakerNotes: "Updated revenue notes",
    timerAction: "pause",
  });
  assert.equal(synced.currentSlideIndex, 1);
  assert.equal(synced.speakerNotes, "Updated revenue notes");
  assert.equal(synced.timerRunning, false);
  assert.ok(createdWindows[1].sent.some((m) => m.ch === "minicode:artifactSession:slideshowState" && m.payload.currentSlideIndex === 1));
  assert.ok(ownerSent.some((m) => m.ch === "minicode:artifactSession:slideshowState" && m.p.speakerNotes === "Updated revenue notes"));

  // main.js forwards session.patched with only the new slides, before the editor syncs.
  const first = { id: "s1", speakerNotes: "Welcome" };
  const second = { id: "s2", speakerNotes: "Updated revenue notes" };
  const reordered = wm.syncPresentationSlideshow("deck-show-1", { slides: [second, first] });
  assert.equal(reordered.currentSlideIndex, 0);
  assert.equal(reordered.activeSlide.id, "s2");
  assert.equal(reordered.nextSlide.id, "s1");
  const explicit = wm.syncPresentationSlideshow("deck-show-1", { slides: [second, first], currentSlideIndex: 1 });
  assert.equal(explicit.activeSlide.id, "s1");
  const reduced = wm.syncPresentationSlideshow("deck-show-1", { slides: [second] });
  assert.equal(reduced.currentSlideIndex, 0);
  assert.equal(reduced.activeSlide.id, "s2");
  assert.equal(reduced.nextSlide, null);
  assert.equal(reduced.timerRunning, false);
  assert.equal(createdWindows[1].sent.at(-1).payload.speakerNotes, second.speakerNotes);
  assert.equal(ownerSent.at(-1).p.currentSlideIndex, 0);

  // Closing the stage window tears down the paired notes window cleanly
  createdWindows[0].close();
  assert.equal(createdWindows[1].isDestroyed(), true);
  assert.equal(wm.getPresentationSlideshowState("deck-show-1"), null);

  // Verify IPC ensureHost exposes ONLY viewerToken (never adminToken or mcpToken)
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());
  const handlers = new Map();
  const ipcBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: ipcBox,
    exports: ipcBox.exports,
    __dirname: desktopRoot,
    __filename: path.join(desktopRoot, "ipc-handlers.js"),
    process,
    console,
    Buffer,
    URL,
    require: (name) => (name === "electron"
      ? { ipcMain: { on() {}, handle: (ch, fn) => handlers.set(ch, fn) }, app: { getPath: () => os.tmpdir(), getLocale: () => "en-US" }, dialog: {}, shell: {}, Menu: {}, nativeImage: {} }
      : requireDesktop(name)),
  });
  ipcBox.exports.init({
    artifactSessionHost: host,
    openPresentationSlideshowWindow: wm.openPresentationSlideshowWindow,
    getWindowForSender: () => ownerWin,
    getWindowRecord: () => ({ windowInstanceId: "art-win-1" }),
  });
  ipcBox.exports.registerIpcHandlers();
  const ev = { sender: ownerWin.webContents, senderFrame: ownerWin.webContents.mainFrame };
  const bootstrap = await handlers.get("minicode:artifactSession:ensureHost")(ev);
  assert.equal(bootstrap.running, true);
  assert.ok(typeof bootstrap.viewerToken === "string" && bootstrap.viewerToken.length === 64);
  assert.equal("adminToken" in bootstrap, false, "IPC ensureHost must NEVER leak adminToken to renderer");
  assert.equal("mcpToken" in bootstrap, false, "IPC ensureHost must NEVER leak mcpToken to renderer");
  assert.equal("tokens" in bootstrap, false, "IPC ensureHost must NEVER leak full token bundle to renderer");

  // W10DW8-02: Slideshow windows attach presentation-slideshow-preload.js, render via safe DOM script (no innerHTML),
  // and closePresentationSlideshowsForOwner / closeAllPresentationSlideshows leave zero orphan windows.
  const opened2 = await wm.openPresentationSlideshowWindow({
    sessionId: "deck-show-2",
    title: "Owner Cleanup Deck",
    slides: [{ id: "s1", background: "#111111", elements: [{ kind: "text", text: "Hello" }], speakerNotes: "Note 1" }],
    withNotes: true,
    ownerWindow: ownerWin,
  });
  assert.equal(opened2.stageWindowOpen, true);
  const stageWin2 = createdWindows.at(-2);
  const notesWin2 = createdWindows.at(-1);
  assert.ok(stageWin2.options.webPreferences.preload.endsWith("presentation-slideshow-preload.js"));
  assert.ok(notesWin2.options.webPreferences.preload.endsWith("presentation-slideshow-preload.js"));
  const decodedHtml = decodeURIComponent(stageWin2.loadedUrls[0].split(",")[1]);
  assert.ok(decodedHtml.includes("__MINICODE_SLIDESHOW__.onSlideshowState"));
  assert.equal(decodedHtml.includes("innerHTML"), false, "slideshow renderer must never use innerHTML");
  assert.equal(wm.closePresentationSlideshowsForOwner(ownerWin), 1);
  assert.equal(stageWin2.isDestroyed(), true);
  assert.equal(notesWin2.isDestroyed(), true);
  assert.equal(wm.getPresentationSlideshowState("deck-show-2"), null);

  await wm.openPresentationSlideshowWindow({ sessionId: "deck-show-2", withNotes: true, ownerWindow: ownerWin });
  assert.equal(press(stageWin2, "Escape"), false, "stale stage cannot stop its replacement");
  assert.equal(press(createdWindows.at(-1), "Escape"), true);
  assert.equal(createdWindows.at(-2).isDestroyed(), true);
  assert.equal(createdWindows.at(-1).isDestroyed(), true);
  assert.equal(ownerSent.at(-1).p.type, "closed");

  // The stage already exists when construction of the presenter window fails.
  const retry = { sessionId: "deck-retry", withNotes: true, ownerWindow: ownerWin };
  failNotes = true;
  await assert.rejects(wm.openPresentationSlideshowWindow(retry), /notes unavailable/);
  assert.equal(createdWindows.at(-1).isDestroyed(), true, "failed notes must not orphan the stage");
  assert.equal(wm.getAuxiliaryWindows().length, 0);
  assert.equal(wm.getPresentationSlideshowState(retry.sessionId), null);
  failNotes = false;
  assert.equal((await wm.openPresentationSlideshowWindow(retry)).notesWindowOpen, true);
  assert.equal(wm.closeAllPresentationSlideshows(), 1);
  assert.equal(wm.getAuxiliaryWindows().length, 0);

  const openViaIpc = handlers.get("minicode:artifactSession:openSlideshow");
  for (const role of ["Slideshow", "Presenter Notes"]) {
    const before = ownerSent.length;
    load = async (title) => {
      if (title.endsWith(role)) throw new Error("navigation failed");
    };
    await assert.rejects(async () => openViaIpc(ev, retry), /navigation failed/);
    assert.deepEqual(ownerSent.slice(before).map(({ p }) => p.type), ["closed"]);
    assert.equal(wm.getPresentationSlideshowState(retry.sessionId), null);
    assert.equal(wm.getAuxiliaryWindows().length, 0);
  }

  // A delayed failure from a cancelled opening must leave its replacement alone.
  let rejectStage;
  load = (title) => title.endsWith("Slideshow")
    ? new Promise((_, reject) => { rejectStage = reject; })
    : Promise.resolve();
  const oldOpen = openViaIpc(ev, retry);
  load = async () => {};
  const replacement = await openViaIpc(ev, retry);
  assert.equal(replacement.stageWindowOpen, true);
  const afterReplacement = ownerSent.length;
  rejectStage(new Error("aborted"));
  assert.equal((await oldOpen).stageWindowOpen, true);
  assert.equal(ownerSent.length, afterReplacement);
  assert.equal(wm.getPresentationSlideshowState(retry.sessionId).notesWindowOpen, true);
  assert.equal(wm.closeAllPresentationSlideshows(), 1);
  assert.equal(wm.getAuxiliaryWindows().length, 0);

  let rejectNotes;
  load = (title) => title.endsWith("Presenter Notes")
    ? new Promise((_, reject) => { rejectNotes = reject; })
    : Promise.resolve();
  const dismissNotes = openViaIpc(ev, retry);
  createdWindows.at(-1).close();
  rejectNotes(new Error("aborted"));
  const stageOnly = await dismissNotes;
  assert.equal(stageOnly.stageWindowOpen, true);
  assert.equal(stageOnly.notesWindowOpen, false);
  assert.equal(wm.closeAllPresentationSlideshows(), 1);

  const cancelled = openViaIpc(ev, retry);
  assert.equal(wm.closePresentationSlideshowsForOwner(ownerWin), 1);
  rejectNotes(new Error("aborted"));
  assert.equal((await cancelled).type, "closed");
  assert.equal(wm.getAuxiliaryWindows().length, 0);

  // Verify presentation-slideshow-preload exposes only read-only onSlideshowState
  let exposedSlideshowBridge = null;
  const preloadListeners = new Map();
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "presentation-slideshow-preload.js"), "utf8"), {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_k, v) => { exposedSlideshowBridge = v; } },
      ipcRenderer: {
        on: (ch, fn) => preloadListeners.set(ch, fn),
        removeListener: (ch) => preloadListeners.delete(ch),
      },
    }),
  });
  assert.deepEqual(Object.keys(exposedSlideshowBridge), ["onSlideshowState"]);
  let seenSlide = null;
  const unsub = exposedSlideshowBridge.onSlideshowState((st) => { seenSlide = st; });
  preloadListeners.get("minicode:artifactSession:slideshowState")({}, { currentSlideIndex: 2 });
  assert.equal(seenSlide.currentSlideIndex, 2);
  unsub();
  assert.equal(preloadListeners.size, 0);

  // Verify main.js wires owner/quit slideshow cleanup & relay cancel and ipc-handlers does not double-sync slideshow
  const mainSrc = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  assert.ok(mainSrc.includes("closePresentationSlideshowsForOwner"));
  assert.ok(mainSrc.includes("closeAllPresentationSlideshows"));
  assert.ok(mainSrc.includes("cancelRelaysForWindow"));
  const ipcSrc = fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8");
  const applyOpsBlock = ipcSrc.match(/ipcMain\.handle\("minicode:artifactSession:applyOps"[\s\S]*?\}\)\);/)[0];
  assert.equal(applyOpsBlock.includes("syncPresentationSlideshow"), false, "applyOps must not duplicate main.js slideshow sync");
});

test("DESK-004: macOS closing the last primary window hides and preserves resources, handles fullscreen exit, restores on activate, and destroys on real quit", async () => {
  const vm = require("node:vm");
  const crypto = require("node:crypto");
  class MemoryWindow extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.hidden = false;
      this.shownCount = 0;
      this.focusedCount = 0;
      this.fullScreen = false;
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler() {},
        send() {},
        isDestroyed: () => this.destroyed,
        getZoomFactor: () => 1,
      });
    }
    close() {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      this.emit("close", event);
      this.closePrevented = event.defaultPrevented;
      if (!event.defaultPrevented) {
        this.destroyed = true;
        this.emit("closed");
      }
    }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    isFocused() { return false; }
    hide() { this.hidden = true; }
    show() { this.hidden = false; this.shownCount += 1; }
    focus() { this.focusedCount += 1; }
    isFullScreen() { return this.fullScreen; }
    setFullScreen(value) { this.fullScreen = value; if (!value) this.emit("leave-full-screen"); }
    setWindowButtonPosition() {}
    isMaximized() { return false; }
    getBounds() { return { x: 0, y: 0, width: 1280, height: 820 }; }
    getNormalBounds() { return this.getBounds(); }
    async loadURL() {}
    async loadFile() {}
  }
  let closedCallbacks = 0;
  let persistedGeometry = 0;
  const electron = {
    BrowserWindow: MemoryWindow,
    shell: {},
    dialog: {},
    nativeTheme: { shouldUseDarkColors: true },
    app: { getPath: () => "/audit/user-data", getLocale: () => "en-US", isPackaged: false },
  };
  const source = fs.readFileSync(path.join(desktopRoot, "window-manager.js"), "utf8");
  const box = { exports: {} };
  vm.runInNewContext(source, {
    module: box,
    exports: box.exports,
    process: { platform: "darwin", cwd: () => "/audit", env: {} },
    Buffer,
    URL,
    setTimeout: () => ({ unref() {} }),
    clearTimeout() {},
    require(name) {
      if (name === "node:fs") return { existsSync: () => false };
      if (name === "node:path") return path;
      if (name === "node:crypto") return crypto;
      if (name === "electron") return electron;
      if (name === "./preferences") return { getPreferences: () => ({}), needsCloseConfirmation: () => false };
      if (name === "./utils") return { atomicWriteTextSync() { persistedGeometry += 1; } };
      return requireDesktop(name);
    },
  });
  const manager = box.exports;
  manager.init({
    frontendDevUrl: "http://fixture.invalid",
    onMainWindowClosed() { closedCallbacks += 1; },
  });

  // 1) Normal last primary window close hides instead of destroying
  const win1 = await manager.createNewWindow();
  win1.close();
  assert.equal(win1.closePrevented, true);
  assert.equal(win1.hidden, true);
  assert.equal(win1.destroyed, false);
  assert.equal(manager.getMainWindows().length, 1);
  assert.equal(closedCallbacks, 0);
  assert.ok(persistedGeometry >= 1);

  // 2) showLastActivePrimaryWindow restores the hidden live window
  const restored = manager.showLastActivePrimaryWindow();
  assert.equal(restored, win1);
  assert.equal(win1.hidden, false);
  assert.ok(win1.shownCount >= 1);
  assert.ok(win1.focusedCount >= 1);

  // 3) Fullscreen last primary window exits fullscreen first, then hides
  win1.fullScreen = true;
  win1.close();
  assert.equal(win1.closePrevented, true);
  assert.equal(win1.fullScreen, false);
  assert.equal(win1.hidden, true);
  assert.equal(win1.destroyed, false);
  assert.equal(closedCallbacks, 0);

  // 4) With a second primary window open, closing one destroys it normally while keeping the remaining one
  const win2 = await manager.createNewWindow();
  win2.close();
  assert.equal(win2.closePrevented, false);
  assert.equal(win2.destroyed, true);
  assert.equal(closedCallbacks, 1);
  assert.equal(manager.getMainWindows().length, 1);

  // 5) Real quit destroys the remaining primary window
  manager.markAppQuitting();
  win1.close();
  assert.equal(win1.closePrevented, false);
  assert.equal(win1.destroyed, true);
  assert.equal(closedCallbacks, 2);
  assert.equal(manager.getMainWindows().length, 0);
});

async function sourceCloseFixture({ check, confirm = false, response = 0, beforeUnload, unloadPrevented, messageBox } = {}) {
  const vm = require("node:vm");
  let cancelled = 0, closed = 0, dialogs = 0;
  class CloseWindow extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.beforeUnloadVeto = false;
      this.closeAttempts = 0;
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler() {}, send() {}, isDestroyed: () => this.destroyed,
      });
    }
    close() {
      this.closeAttempts += 1;
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      this.emit("close", event);
      if (event.defaultPrevented) return;
      beforeUnload?.(this);
      if (this.beforeUnloadVeto) {
        this.webContents.emit("will-prevent-unload", { preventDefault() {} });
        return;
      }
      this.destroyed = true;
      this.emit("closed");
    }
    isDestroyed() { return this.destroyed; }
    isMaximized() { return false; }
    isFullScreen() { return false; }
    getBounds() { return { x: 0, y: 0, width: 1280, height: 820 }; }
    getNormalBounds() { return this.getBounds(); }
    async loadURL() {}
    async loadFile() {}
  }
  const electron = {
    BrowserWindow: CloseWindow, shell: {}, nativeTheme: { shouldUseDarkColors: true },
    app: { getPath: () => "/audit/close-fixture", getLocale: () => "en-US", isPackaged: false },
    dialog: { showMessageBox(...args) { dialogs += 1; return messageBox ? messageBox(...args) : Promise.resolve({ response }); } },
  };
  const box = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "window-manager.js"), "utf8"), {
    module: box, exports: box.exports, process: { platform: "linux", cwd: () => "/audit", env: {} },
    AbortController, Buffer, URL, setTimeout: () => ({ unref() {} }), clearTimeout() {},
    require(name) {
      if (name === "node:fs") return { existsSync: () => false };
      if (name === "electron") return electron;
      if (name === "./preferences") return { getPreferences: () => ({}), needsCloseConfirmation: () => confirm };
      if (name === "./utils") return { atomicWriteTextSync() {} };
      return requireDesktop(name);
    },
  });
  const manager = box.exports;
  manager.init({ frontendDevUrl: "http://fixture.invalid", onBeforeMainWindowClose: check,
    onMainWindowClosed() { closed += 1; },
    onMainWindowCloseCancelled() { cancelled += 1; manager.resetAppQuitting(); },
    onMainWindowUnloadPrevented: unloadPrevented,
  });
  return { manager, electron, win: await manager.createNewWindow(),
    state: () => ({ cancelled, closed, dialogs }),
    settle: () => new Promise(resolve => setImmediate(resolve)),
  };
}

test("original source veto cancels quit, preserves the parent, and permits a fresh backup-complete retry", async () => {
  let allowed = false, checks = 0;
  const f = await sourceCloseFixture({ check: async () => { checks += 1; return allowed; } });
  f.manager.markAppQuitting();
  f.win.close();
  await f.settle();
  assert.equal(f.win.isDestroyed(), false);
  assert.equal(f.manager.getAppQuitting(), false);
  assert.deepEqual(f.state(), { cancelled: 1, closed: 0, dialogs: 0 });
  allowed = true;
  f.manager.markAppQuitting();
  f.win.close();
  await f.settle();
  assert.equal(checks, 2);
  assert.equal(f.win.isDestroyed(), true);
  assert.equal(f.state().closed, 1);
});

test("a repeated request during a pending source check requires its newer veto before retrying close", async () => {
  let resolveFirst, checks = 0;
  const first = new Promise(resolve => { resolveFirst = resolve; });
  const f = await sourceCloseFixture({ check() { checks += 1; return checks === 1 ? first : false; } });
  f.win.close();
  f.win.close();
  assert.equal(checks, 1);
  assert.equal(f.win.isDestroyed(), false);
  resolveFirst(true);
  await f.settle();
  assert.equal(checks, 2);
  assert.equal(f.win.closeAttempts, 2, "the stale allowance cannot trigger a native retry");
  assert.equal(f.win.isDestroyed(), false);
  assert.equal(f.state().cancelled, 1);
});

test("a parent draft unload veto consumes the allowance and the next close checks the newest source version", async () => {
  let modifiedVersion = 1, backupVersion = 1;
  const checkedVersions = [];
  const f = await sourceCloseFixture({ check: async () => {
    checkedVersions.push(modifiedVersion);
    return modifiedVersion === backupVersion;
  } });
  f.win.beforeUnloadVeto = true;
  f.win.close();
  await f.settle();
  assert.equal(f.win.isDestroyed(), false);
  assert.deepEqual(checkedVersions, [1]);
  assert.equal(f.win.closeAttempts, 2, "only the immediate retry consumes the source allowance");
  modifiedVersion = 2;
  f.win.beforeUnloadVeto = false;
  f.win.close();
  await f.settle();
  assert.deepEqual(checkedVersions, [1, 2]);
  assert.equal(f.win.isDestroyed(), false);
  assert.equal(f.state().cancelled, 1);
  backupVersion = 2;
  f.win.close();
  await f.settle();
  assert.deepEqual(checkedVersions, [1, 2, 2]);
  assert.equal(f.win.isDestroyed(), true);
});

test("cancelling the existing user confirmation does not start a source lifecycle check", async () => {
  let checks = 0;
  const f = await sourceCloseFixture({ confirm: true, response: 0, check: async () => { checks += 1; return true; } });
  f.win.close();
  await f.settle();
  assert.equal(checks, 0);
  assert.equal(f.win.isDestroyed(), false);
  assert.equal(f.manager.getAppQuitting(), false);
  assert.deepEqual(f.state(), { cancelled: 1, closed: 0, dialogs: 1 });
});

test("a native confirmation belongs to the current renderer and its old result cannot close a replacement", async () => {
  const requests = [];
  let checks = 0;
  const f = await sourceCloseFixture({ confirm: true, check: async () => { checks += 1; return true; },
    messageBox(_window, options) {
      return new Promise(resolve => requests.push({ resolve, signal: options.signal }));
    },
  });
  f.win.close();
  const first = requests[0];
  f.win.webContents.emit("did-start-navigation", {}, "http://fixture.invalid/#settings", true, true);
  f.win.webContents.emit("did-start-navigation", {}, "http://subframe.invalid", false, false);
  assert.equal(first.signal.aborted, false, "in-place and subframe navigation preserve the current confirmation");
  f.win.webContents.emit("did-start-navigation", {}, "http://fixture.invalid/replacement", false, true);
  assert.equal(first.signal.aborted, true, "main-frame navigation cancels the old native dialog");
  f.win.close();
  assert.equal(requests.length, 2);
  first.resolve({ response: 1 });
  await f.settle();
  assert.equal(f.win.isDestroyed(), false);
  assert.equal(checks, 0, "a stale confirmation cannot start the source close check");
  assert.equal(f.state().cancelled, 0, "a stale response cannot cancel the replacement renderer's request");
  f.win.close();
  assert.equal(requests.length, 2, "the old result cannot release the replacement request's mutex");
  requests[1].resolve({ response: 1 });
  await f.settle();
  assert.equal(checks, 1);
  assert.equal(f.win.isDestroyed(), true);
});

test("navigation, renderer loss and window destruction revoke a native confirmation before it returns", async t => {
  for (const event of ["did-navigate", "render-process-gone", "destroyed", "closed"]) {
    await t.test(event, async () => {
      let resolve, signal;
      const f = await sourceCloseFixture({ confirm: true,
        messageBox(_window, options) { signal = options.signal; return new Promise(done => { resolve = done; }); },
      });
      f.win.close();
      if (event === "closed") {
        f.win.destroyed = true;
        f.win.emit(event);
      } else if (event === "render-process-gone") {
        f.win.webContents.emit(event, {}, { reason: "crashed", exitCode: 1 });
      } else {
        f.win.webContents.emit(event);
      }
      assert.equal(signal.aborted, true);
      resolve({ response: 1 });
      await f.settle();
      assert.equal(f.win.closeAttempts, 1, "the obsolete result cannot retry closing");
      assert.equal(f.state().cancelled, 0, "the obsolete result cannot run current-window recovery");
      assert.equal(f.state().closed, event === "closed" ? 1 : 0);
    });
  }
});

test("a rejected obsolete dialog cannot release a newer confirmation and a current failure keeps recovery effective", async () => {
  const requests = [];
  const f = await sourceCloseFixture({ confirm: true,
    messageBox(_window, options) {
      return new Promise((resolve, reject) => requests.push({ resolve, reject, signal: options.signal }));
    },
  });
  f.win.close();
  f.win.webContents.emit("did-navigate");
  f.win.close();
  requests[0].reject(new Error("old renderer"));
  await f.settle();
  f.win.close();
  assert.equal(requests.length, 2);
  assert.equal(f.state().cancelled, 0);
  requests[1].reject(new Error("current dialog unavailable"));
  await f.settle();
  assert.equal(f.state().cancelled, 1);
  f.win.close();
  assert.equal(requests.length, 3, "current failure permits a new protected attempt");
  requests[2].resolve({ response: 0 });
  await f.settle();
  assert.equal(f.state().cancelled, 2);
  assert.equal(f.win.isDestroyed(), false);
});

test("a synchronous native dialog failure releases confirmation and preserves the source lifecycle", async () => {
  let checks = 0;
  const f = await sourceCloseFixture({ confirm: true, check: async () => { checks += 1; return true; },
    messageBox() { throw new Error("native dialog unavailable"); },
  });
  f.win.close();
  assert.equal(f.state().cancelled, 1);
  assert.equal(checks, 0);
  assert.equal(f.win.isDestroyed(), false);
  f.win.close();
  assert.equal(f.state().dialogs, 2);
  assert.equal(f.state().cancelled, 2);
});

test("app quit skips the close preference while the original source veto and backup-complete retry remain effective", async () => {
  let allowed = false, checks = 0;
  const f = await sourceCloseFixture({ confirm: true, response: 0, check: async () => {
    checks += 1;
    return allowed;
  } });
  f.manager.markAppQuitting();
  f.win.close();
  await f.settle();
  assert.equal(checks, 1);
  assert.equal(f.win.isDestroyed(), false);
  assert.equal(f.manager.getAppQuitting(), false);
  assert.deepEqual(f.state(), { cancelled: 1, closed: 0, dialogs: 0 });

  allowed = true;
  f.manager.markAppQuitting();
  f.win.close();
  await f.settle();
  assert.equal(checks, 2);
  assert.equal(f.win.isDestroyed(), true);
  assert.deepEqual(f.state(), { cancelled: 1, closed: 1, dialogs: 0 });
});

test("the original parent unload acknowledgement precedes source commit and is revoked after a source veto", async () => {
  let intent, committed = false, commits = 0;
  const stages = [];
  const f = await sourceCloseFixture({ check(_win, record) {
    record.sourceUnloadRequired = true;
    stages.push(record.parentDraftsCommitted === true);
    if (record.parentDraftsCommitted) { commits += 1; record.sourceUnloadRequired = !committed; return Promise.resolve(committed); }
    return Promise.resolve(true);
  }, beforeUnload() { intent = f.manager.captureUnloadIntent(f.win); } });
  f.win.beforeUnloadVeto = true;
  f.win.close();
  await f.settle();
  assert.equal(commits, 0);
  assert.equal(intent.sourceUnloadRequired, true);
  assert.equal(f.win.isDestroyed(), false);
  f.manager.resumeUnload(f.win, intent.id);
  await f.settle();
  assert.equal(commits, 1);
  assert.equal(f.win.isDestroyed(), false);
  assert.equal(f.state().cancelled, 1);
  f.win.close();
  await f.settle();
  assert.deepEqual(stages, [false, true, false], "cancelled commit cannot authorize the next parent draft barrier");
  committed = true;
  f.win.beforeUnloadVeto = false;
  f.manager.resumeUnload(f.win, intent.id);
  await f.settle();
  assert.equal(commits, 2);
  assert.equal(f.win.isDestroyed(), true);
});

test("a later parent draft barrier notifies the existing source recovery owner without resetting the original quit or acknowledgement", async () => {
  let intent, commits = 0;
  const observations = [];
  const f = await sourceCloseFixture({ check(_win, record) {
    record.sourceUnloadRequired = !record.parentDraftsCommitted;
    if (record.parentDraftsCommitted) commits += 1;
    return Promise.resolve(true);
  }, beforeUnload() { intent = f.manager.captureUnloadIntent(f.win); }, unloadPrevented(_win, record) {
    observations.push({ committed: !!record.parentDraftsCommitted, quitting: f.manager.getAppQuitting() });
  } });
  f.manager.markAppQuitting();
  f.win.beforeUnloadVeto = true;
  f.win.close();
  await f.settle();
  assert.equal(commits, 0);
  assert.equal(intent.sourceUnloadRequired, true);
  f.manager.resumeUnload(f.win, intent.id);
  await f.settle();
  assert.equal(commits, 1);
  assert.equal(intent.sourceUnloadRequired, undefined);
  assert.deepEqual(observations, [{ committed: false, quitting: true }, { committed: true, quitting: true }]);
  assert.equal(f.state().cancelled, 0);
  assert.equal(f.manager.getAppQuitting(), true);
  f.win.beforeUnloadVeto = false;
  f.manager.resumeUnload(f.win, intent.id);
  await f.settle();
  assert.equal(f.win.isDestroyed(), true);
});

// Exercise the registered before-quit callback and the real window-manager
// close listeners together. The sync application alert has no window parent.
async function reviewQuitFixture(options = {}) {
  const f = await sourceCloseFixture(options);
  const { manager, electron } = f;
  const events = [], alerts = [];
  const app = new EventEmitter();
  electron.app.getName = () => "MiniCode";
  electron.app.getLocale = () => options.locale || "en-US";
  const quit = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    app.emit("before-quit", event);
    assert.equal(event.prevented, true);
  };
  electron.dialog.showMessageBoxSync = (...args) => {
    alerts.push(args);
    return options.answer?.(quit) ?? 0;
  };
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const before = source.match(/app.on\("before-quit", \(event\) => \{[\s\S]*?\n\}\);/)[0];
  const closedAndCancelled = source.slice(source.indexOf("  onMainWindowClosed:"), source.indexOf("  onMainWindowUnloadPrevented:"));
  const context = {
    app, windowManager: manager, appQuitRequested: false, quitCodeWindow: null, quitCleanupStarted: false, quitCleanupComplete: false,
    rollbackPreparationInProgress: false, appendDesktopLog() {}, browserHistory: { flushSync() {} }, browserBookmarks: { flushSync() {} },
    process: { platform: "darwin" }, hideTabDragPreview() {}, releaseWindowResources() {},
    taskPresence: { releaseOwner() {} }, updater: { unregisterWindow() {} }, petManager: null,
    petActionBridge: { release() {} }, dictationHotkeys: { releaseWindow() {} }, appshots: { releaseWindow() {} },
    embeddedBrowserManager: {}, utils: {}, vscodeWorkbenchHost: {
      dispose() {}, hasReadySources: options.hasReadySources ?? (window => !!options.check && window === f.win),
      restoreAfterCloseCancelled() { events.push("restore"); },
    },
    backendSidecar: { requestBackendStop() { events.push("stop"); }, resetStopRequested() { events.push("reset"); } },
    dictationSetup: { dispose() { events.push("dictation"); }, cancelClose() {} },
    miniQuickChat: { prepareClose() { events.push("mini"); }, cancelClose() {} },
  };
  context.drainDesktopResources = async () => {};
  app.quit = () => { if (!context.quitCleanupComplete) quit(); };
  require("node:vm").runInNewContext(before + "\nwindowManager.init({" + closedAndCancelled + "});", context);
  return { ...f, quit, alerts, events };
}

test("app quit asks once for all local review drafts before touching any primary, Mini or backend", async () => {
  let answer = 0;
  const f = await reviewQuitFixture({ confirm: true, answer: () => answer });
  const other = await f.manager.createNewWindow(), mini = new f.win.constructor();
  f.manager.registerAuxiliaryWindow(mini, { kind: "mini" });
  const draft = { count: 2, conversationId: "local", summary: "private draft" };
  f.manager.setUnsentReviewComments(other, draft);
  f.quit();
  assert.deepEqual(f.events, []);
  assert.deepEqual([f.win, other, mini].map(win => win.closeAttempts), [0, 0, 0]);
  assert.equal(f.manager.getAppQuitting(), false);
  assert.deepEqual({ ...f.manager.getWindowRecord(other).unsentReviewComments }, draft);
  assert.equal(f.alerts.length, 1);
  assert.equal(f.alerts[0].length, 1);
  const [box] = f.alerts[0];
  assert.deepEqual({ ...box, buttons: [...box.buttons] }, { type: "warning", message: "Quit MiniCode?",
    detail: "Quitting will discard unsent Git review comments.", buttons: ["Cancel", "Quit"], defaultId: 0, cancelId: 0, noLink: true });
  f.manager.setUnsentReviewComments(f.win, { count: 1 });
  answer = 1;
  f.quit();
  assert.equal(f.alerts.length, 2);
  assert.equal(f.state().dialogs, 0, "the application confirmation covers both windows");
  assert.deepEqual(f.events, ["dictation", "stop", "mini"]);
  assert.deepEqual([f.win, other, mini].map(win => win.isDestroyed()), [true, true, true]);
});

test("app quit rejects a failed, reentrant or stale review confirmation and retries with current drafts", async () => {
  let step = 0;
  const f = await reviewQuitFixture({ locale: "zh-CN", answer(quit) {
    if (++step === 1) throw new Error("dialog unavailable");
    if (step === 2) { quit(); f.manager.setUnsentReviewComments(f.win, { count: 2 }); }
    return 1;
  } });
  f.manager.setUnsentReviewComments(f.win, { count: 1 });
  f.quit(); f.quit();
  assert.equal(f.alerts.length, 2);
  assert.equal(f.alerts[0][0].message, "退出 MiniCode？");
  assert.equal(f.alerts[0][0].detail, "退出后，尚未发送的 Git 审阅评论将被丢弃。");
  assert.deepEqual([...f.alerts[0][0].buttons], ["取消", "退出"]);
  assert.deepEqual(f.events, []);
  assert.equal(f.win.closeAttempts, 0);
  f.quit();
  assert.equal(f.alerts.length, 3);
  assert.equal(f.win.isDestroyed(), true);
});

test("a peer's cancellation revokes the pending Code close and its repeated Quit", async () => {
  let finish, checks = 0;
  const f = await reviewQuitFixture({ answer: () => 1, check: () => {
    checks++;
    return new Promise(resolve => { finish = resolve; });
  } });
  const peer = await f.manager.createNewWindow();
  f.quit(); f.quit();
  f.manager.setUnsentReviewComments(peer, 1);
  peer.close(); await f.settle();
  assert.equal(f.manager.getAppQuitting(), false);
  finish(true); await f.settle();
  assert.equal(checks, 1);
  assert.equal(f.win.closeAttempts, 2);
  assert.equal(f.win.isDestroyed(), false);
  assert.deepEqual(f.events, ["reset", "restore"]);
});

test("a peer veto during the native commit cannot resume the parent close", async () => {
  let intent, finish, recovered = 0;
  const f = await reviewQuitFixture({ check: (_, record) => {
    record.sourceUnloadRequired = true;
    return record.parentDraftsCommitted ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(true);
  }, beforeUnload: () => { intent = f.manager.captureUnloadIntent(f.win); },
  unloadPrevented: () => { recovered++; } });
  const peer = await f.manager.createNewWindow();
  f.win.beforeUnloadVeto = true;
  f.quit(); await f.settle();
  f.manager.resumeUnload(f.win, intent.id);
  assert.equal(recovered, 1);
  f.manager.setUnsentReviewComments(peer, 1);
  peer.close(); await f.settle();
  const record = f.manager.getWindowRecord(f.win);
  assert.equal(record.parentDraftsCommitted, false);
  assert.equal(record.sourceUnloadRequired, false);
  f.win.beforeUnloadVeto = false;
  finish(true); await f.settle();
  assert.equal(recovered, 2);
  assert.equal(f.win.isDestroyed(), false);
  assert.equal(f.manager.getAppQuitting(), false);
});

test("a late Code result cannot close or cancel a new quit after a peer veto", async t => {
  for (const result of [true, false, new Error("old check")]) await t.test(String(result), async () => {
    const checks = [];
    const f = await reviewQuitFixture({ answer: () => 1, check: window => window !== f.win ||
      new Promise((resolve, reject) => checks.push({ resolve, reject })) });
    const peer = await f.manager.createNewWindow();
    f.quit();
    f.manager.setUnsentReviewComments(peer, 1);
    peer.close(); await f.settle();
    f.quit();
    if (result instanceof Error) checks[0].reject(result); else checks[0].resolve(result);
    await f.settle();
    assert.equal(f.manager.getAppQuitting(), true);
    assert.equal(checks.length, 2);
    assert.equal(f.win.isDestroyed(), false);
    checks[1].resolve(true); await f.settle();
    assert.equal(f.win.isDestroyed(), true);
    assert.equal(peer.isDestroyed(), true);
  });
});

test("a failed parent draft commit cancels only its own pending quit and allows a fresh retry", async () => {
  let intent;
  const f = await reviewQuitFixture({ answer: () => 1, check: async (_, record) => {
    record.sourceUnloadRequired = true;
    return true;
  }, beforeUnload: () => { intent = f.manager.captureUnloadIntent(f.win); } });
  f.manager.setUnsentReviewComments(f.win, 1);
  f.win.beforeUnloadVeto = true;
  f.quit(); await f.settle();
  const first = intent.id;
  assert.equal(intent.sourceUnloadRequired, true);
  assert.equal(f.manager.cancelUnload(f.win, "stale"), false);
  assert.equal(f.manager.getAppQuitting(), true);
  assert.equal(f.manager.cancelUnload(f.win, first), true);
  assert.equal(f.manager.getAppQuitting(), false);
  assert.equal(f.manager.resumeUnload(f.win, first), false);
  assert.equal(f.win.isDestroyed(), false);
  assert.deepEqual(f.events.filter(event => event === "reset"), ["reset"]);
  f.quit(); await f.settle();
  assert.equal(f.alerts.length, 2);
  assert.notEqual(intent.id, first);
  assert.equal(f.manager.cancelUnload(f.win, first), false);
  assert.equal(f.manager.getAppQuitting(), true);
  assert.equal(f.manager.cancelUnload(f.win, intent.id), true);
});

test("a peer veto revokes the outstanding parent draft acknowledgement", async () => {
  let intent;
  const f = await reviewQuitFixture({ check: async (_, record) => {
    record.sourceUnloadRequired = true;
    return true;
  }, beforeUnload: () => { intent = f.manager.captureUnloadIntent(f.win); } });
  const peer = await f.manager.createNewWindow();
  f.win.beforeUnloadVeto = true;
  f.quit(); await f.settle();
  assert.equal(intent.sourceUnloadRequired, true);
  f.manager.setUnsentReviewComments(peer, 1);
  peer.close(); await f.settle();
  assert.equal(f.manager.getAppQuitting(), false);
  assert.equal(f.manager.resumeUnload(f.win, intent.id), false);
  assert.equal(f.win.isDestroyed(), false);
});

test("a late Code veto keeps an earlier primary, Mini, dictation and backend restart eligible until retry", async () => {
  let code, resolve, allow = false;
  const f = await reviewQuitFixture({ answer: () => 1, hasReadySources: window => window === code,
    check: window => window !== code || allow || new Promise(done => { resolve = done; }) });
  code = await f.manager.createNewWindow();
  const mini = new f.win.constructor();
  f.manager.registerAuxiliaryWindow(mini, { kind: "mini" });
  f.manager.setUnsentReviewComments(f.win, 1);
  f.quit();
  assert.deepEqual([f.win.closeAttempts, code.closeAttempts, mini.closeAttempts], [0, 1, 0]);
  assert.deepEqual(f.events, []);
  resolve(false);
  await f.settle();
  assert.deepEqual(f.events, ["reset", "restore"]);
  assert.equal(f.manager.getAppQuitting(), false);
  assert.deepEqual([f.win, code, mini].map(window => window.isDestroyed()), [false, false, false]);
  allow = true;
  f.quit(); await f.settle();
  assert.equal(f.alerts.length, 2);
  assert.deepEqual([f.win, code, mini].map(window => window.isDestroyed()), [true, true, true]);
  assert.deepEqual(f.events.slice(2), ["dictation", "stop", "mini"]);
});

test("a native Code veto after parent draft acknowledgement leaves the other windows live", async () => {
  let intent, committing = false;
  const f = await reviewQuitFixture({ answer: () => 1, check: (window, record) => {
    if (window !== f.win) return true;
    record.sourceUnloadRequired = true;
    committing = record.parentDraftsCommitted === true;
    return Promise.resolve(!committing);
  }, beforeUnload: () => { intent = f.manager.captureUnloadIntent(f.win); } });
  const peer = await f.manager.createNewWindow(), mini = new f.win.constructor();
  f.manager.registerAuxiliaryWindow(mini, { kind: "mini" });
  f.manager.setUnsentReviewComments(peer, 1);
  f.win.beforeUnloadVeto = true;
  f.quit(); await f.settle();
  assert.equal(intent.sourceUnloadRequired, true);
  assert.equal(committing, false);
  assert.deepEqual(f.events, []);
  f.manager.resumeUnload(f.win, intent.id);
  await f.settle();
  assert.equal(committing, true);
  assert.deepEqual(f.events, ["reset", "restore"]);
  assert.equal(f.manager.getAppQuitting(), false);
  assert.deepEqual([peer.closeAttempts, mini.closeAttempts], [0, 0]);
});

test("a second Code window veto resets quit and renews review consent for the surviving primary", async () => {
  let first, second, intent, veto = true;
  const isCode = window => window === first || window === second;
  const f = await reviewQuitFixture({ answer: () => 1, hasReadySources: isCode,
    check: (window, record) => {
      if (!isCode(window)) return true;
      record.sourceUnloadRequired = true;
      return Promise.resolve(window !== second || !record.parentDraftsCommitted || !veto);
    }, beforeUnload: window => {
      if (window === second && second.beforeUnloadVeto) intent = f.manager.captureUnloadIntent(second);
    } });
  first = await f.manager.createNewWindow();
  second = await f.manager.createNewWindow();
  const mini = new f.win.constructor();
  f.manager.registerAuxiliaryWindow(mini, { kind: "mini" });
  second.beforeUnloadVeto = true;
  f.manager.setUnsentReviewComments(f.win, 1);
  f.quit(); await f.settle();
  assert.equal(first.isDestroyed(), true);
  assert.equal(intent.sourceUnloadRequired, true);
  assert.equal(f.manager.resumeUnload(second, intent.id), true);
  await f.settle();
  assert.equal(f.manager.getAppQuitting(), false);
  assert.equal(second.isDestroyed(), false);
  assert.deepEqual([f.win.closeAttempts, mini.closeAttempts], [0, 0]);
  assert.deepEqual(f.events, ["reset", "restore"]);
  const stale = intent.id;
  veto = false;
  f.quit(); await f.settle();
  assert.equal(f.alerts.length, 2);
  assert.notEqual(intent.id, stale);
  assert.equal(f.manager.resumeUnload(second, stale), false);
  second.beforeUnloadVeto = false;
  assert.equal(f.manager.resumeUnload(second, intent.id), true);
  await f.settle();
  assert.ok([second, f.win, mini].every(window => window.isDestroyed()));
  assert.deepEqual(f.events.slice(2), ["dictation", "stop", "mini"]);
});

test("app quit preserves source veto and renews review approval after a cancelled close", async () => {
  let allowed = false, checks = 0;
  const f = await reviewQuitFixture({ answer: () => 1, check: async () => { checks++; return allowed; } });
  f.manager.setUnsentReviewComments(f.win, 1);
  f.quit(); f.quit();
  await f.settle();
  assert.equal(f.alerts.length, 1);
  assert.equal(checks, 1);
  assert.equal(f.win.isDestroyed(), false);
  assert.equal(f.manager.getAppQuitting(), false);
  assert.deepEqual(f.events, ["reset", "restore"], "a veto precedes dictation, sidecar and Mini shutdown");
  allowed = true;
  f.quit(); await f.settle();
  assert.equal(f.alerts.length, 2);
  assert.equal(checks, 2);
  assert.equal(f.win.isDestroyed(), true);
  assert.deepEqual(f.events.slice(2), ["dictation", "stop"]);
});

test("app quit does not race an ordinary close dialog or alert for cleared review drafts", async () => {
  let resolve;
  const f = await reviewQuitFixture({ messageBox: () => new Promise(done => { resolve = done; }) });
  f.manager.setUnsentReviewComments(f.win, 1);
  f.win.close(); f.quit();
  assert.equal(f.state().dialogs, 1);
  assert.equal(f.alerts.length, 0);
  assert.deepEqual(f.events, []);
  resolve({ response: 0 }); await f.settle();
  assert.equal(f.win.isDestroyed(), false);
  f.manager.setUnsentReviewComments(f.win, 0);
  f.quit();
  assert.equal(f.alerts.length, 0);
  assert.equal(f.win.isDestroyed(), true);
});

test("app quit approval cannot discard a replacement draft while the source close check is pending", async () => {
  const f = await reviewQuitFixture({ answer: () => 1, check: async () => true });
  f.manager.setUnsentReviewComments(f.win, { count: 1, conversationId: "first" });
  f.quit();
  f.manager.setUnsentReviewComments(f.win, { count: 1, conversationId: "second" });
  await f.settle();
  assert.equal(f.alerts.length, 1);
  assert.equal(f.state().dialogs, 1, "the later review still requires the window's own confirmation");
  assert.equal(f.win.isDestroyed(), false);
  assert.equal(f.manager.getAppQuitting(), false);
  assert.equal(f.manager.getWindowRecord(f.win).unsentReviewComments.conversationId, "second");
  f.quit(); await f.settle();
  assert.equal(f.alerts.length, 2);
  assert.equal(f.win.isDestroyed(), true);
});

test("a window approval during Quit cannot discard a replacement review", async t => {
  for (const stage of ["open dialog", "Code check", "parent acknowledgement"]) await t.test(stage, async () => {
    const requests = [];
    let checks = 0, finishCheck, intent;
    const f = await reviewQuitFixture({ answer: () => 1,
      messageBox(_win, { detail }) {
        return new Promise(resolve => requests.push({ detail, resolve }));
      },
      check(_win, record) {
        record.sourceUnloadRequired = true;
        if (++checks === 2 && stage === "Code check") return new Promise(resolve => { finishCheck = resolve; });
        return Promise.resolve(true);
      },
      beforeUnload() { intent = f.manager.captureUnloadIntent(f.win); },
    });
    const review = id => f.manager.setUnsentReviewComments(f.win, { count: 1, conversationId: id, summary: id });
    review("A");
    f.quit();
    review("B");
    await f.settle();
    assert.deepEqual(requests.map(request => request.detail), ["B"]);
    if (stage === "open dialog") review("C");
    f.win.beforeUnloadVeto = stage === "parent acknowledgement";
    requests[0].resolve({ response: 1 });
    await f.settle();
    if (stage === "Code check") {
      review("C");
      finishCheck(true);
    } else if (stage === "parent acknowledgement") {
      assert.equal(intent.sourceUnloadRequired, true);
      assert.equal("closeConfirmed" in intent, false, "the renderer never receives the review snapshot");
      review("C");
      f.win.beforeUnloadVeto = false;
      assert.equal(f.manager.resumeUnload(f.win, intent.id), true);
    }
    await f.settle();
    assert.equal(f.win.isDestroyed(), false, "approval for B cannot close C");
    assert.deepEqual(requests.map(request => request.detail), ["B", "C"]);
    assert.deepEqual(f.events, []);
    requests[1].resolve({ response: 0 });
    await f.settle();
    assert.equal(f.manager.getAppQuitting(), false);
    assert.equal(f.manager.getWindowRecord(f.win).unsentReviewComments.conversationId, "C");
    f.quit(); await f.settle();
    assert.equal(f.alerts.length, 2);
    assert.equal(f.win.isDestroyed(), true);
  });
});

test("the ordinary close preference remains confirmed across an empty review update and parent acknowledgement", async () => {
  let intent;
  const f = await sourceCloseFixture({ confirm: true, response: 1, check: async () => true,
    beforeUnload() { intent = f.manager.captureUnloadIntent(f.win); } });
  f.win.beforeUnloadVeto = true;
  f.win.close(); await f.settle();
  assert.equal(f.state().dialogs, 1);
  f.manager.setUnsentReviewComments(f.win, 0);
  f.win.beforeUnloadVeto = false;
  assert.equal(f.manager.resumeUnload(f.win, intent.id), true);
  await f.settle();
  assert.equal(f.state().dialogs, 1);
  assert.equal(f.win.isDestroyed(), true);
});

test("app quit retries a pending Code check without restarting shutdown or approving a newer veto", async () => {
  let checks = 0;
  const f = await reviewQuitFixture({ answer: () => 1, check: async () => ++checks === 1 });
  f.manager.setUnsentReviewComments(f.win, 1);
  f.quit(); f.quit();
  await f.settle();
  assert.equal(f.alerts.length, 1);
  assert.equal(checks, 2);
  assert.equal(f.win.isDestroyed(), false);
  assert.equal(f.manager.getAppQuitting(), false);
  assert.deepEqual(f.events, ["reset", "restore"], "a veto precedes dictation, sidecar and Mini shutdown");
});
