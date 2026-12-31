"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { releaseEditorWindow } = require("../../window-lifecycle");

function load(file, overrides = {}, globals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, file), "utf8"), {
    module, process, __dirname: desktopRoot, Buffer, URL, console, setTimeout, clearTimeout,
    require: (name) => Object.hasOwn(overrides, name) ? overrides[name] : requireDesktop(name),
    ...globals,
  }, { filename: file });
  return module.exports;
}

function temporaryProfile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-window-owner-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function windowFixture(t) {
  const profile = temporaryProfile(t);
  let focused = null;
  class Window extends EventEmitter {
    static getFocusedWindow() { return focused; }
    constructor(options) {
      super(); this.options = options; this.dead = false; this.shows = 0; this.sent = []; this.zoomFactor = 1;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, setWindowOpenHandler() {}, getZoomLevel: () => 0, setZoomLevel() {},
        getZoomFactor: () => this.zoomFactor, setZoomFactor: (value) => { this.zoomFactor = value; },
        reload: () => { this.reloads = (this.reloads || 0) + 1; },
        reloadIgnoringCache: () => { this.forceReloads = (this.forceReloads || 0) + 1; },
        send: (channel, payload) => this.sent.push({ channel, payload }),
      });
    }
    isDestroyed() { return this.dead; }
    isMinimized() { return false; }
    isVisible() { return this.shows > 0; }
    isMaximized() { return this.maximized === true; }
    isFullScreen() { return this.fullScreen === true; }
    isFocused() { return focused === this; }
    setWindowButtonPosition(position) { this.windowButtonPosition = position; }
    setTitleBarOverlay(overlay) { this.titleBarOverlay = overlay; }
    maximize() { this.maximized = true; this.emit("maximize"); }
    unmaximize() { this.maximized = false; this.emit("unmaximize"); }
    setFullScreen(value) { this.fullScreen = value; this.emit(value ? "enter-full-screen" : "leave-full-screen"); }
    show() { this.shows++; }
    focus() { focused = this; }
    getBounds() { return { x: 10, y: 20, width: 1200, height: 800 }; }
    getNormalBounds() { return this.getBounds(); }
    async loadURL(url) { this.loaded = url; }
    close() { this.emit("close"); this.destroy(); }
    destroy() { this.dead = true; this.emit("closed"); }
  }
  const created = [], closed = [];
  const manager = load("window-manager.js", { electron: { BrowserWindow: Window, shell: {},
    screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }] },
    app: { isPackaged: true, getPath: () => profile } } });
  manager.init({ frontendDevUrl: "http://127.0.0.1:5173/", onMainWindowCreated: (_win, record) => created.push(record),
    onMainWindowClosed: (_win, record) => closed.push(record) });
  t.after(() => { for (const win of manager.getMainWindows()) win.destroy(); });
  return { manager, created, closed, profile };
}

test("new windows own distinct instances, captured callbacks and reusable persistence slots", async (t) => {
  const { manager, created, closed, profile } = windowFixture(t);
  const primary = await manager.createMainWindow();
  const secondary = await manager.createNewWindow();
  assert.equal(await manager.createMainWindow(), primary);
  assert.equal(created[0].windowOwnerId, "primary");
  assert.equal(created[0].initialNavigation, null);
  assert.equal(created[1].windowOwnerId, "secondary-1");
  assert.equal(created[1].initialNavigation.conversationId, null);
  assert.notEqual(created[0].windowInstanceId, created[1].windowInstanceId);
  assert.match(created[0].windowBindingToken, /^[0-9a-f]{64}$/);
  assert.notEqual(created[0].windowBindingToken, created[1].windowBindingToken);
  assert.equal(primary.options.webPreferences.additionalArguments.includes(`--minicode-window-instance-id=${created[0].windowInstanceId}`), true);
  primary.emit("ready-to-show");
  assert.equal(primary.shows, 2);
  assert.equal(secondary.shows, 0);
  manager.focusMainWindow(secondary);
  assert.equal(manager.getFocusedMainWindow(), secondary);
  const sentBeforeInput = primary.sent.length;
  let prevented = false;
  primary.webContents.emit("before-input-event", { preventDefault() { prevented = true; } }, { type: "keyDown", control: true, key: "`" });
  assert.equal(prevented, false);
  assert.equal(primary.sent.length, sentBeforeInput);
  // The configured menu owns accelerators. Its production dispatch helper
  // still targets the captured owner instead of the other focused window.
  const routeSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8").match(/function sendWorkbenchMenuEvent\([\s\S]*?\n\}/)[0];
  const route = vm.runInNewContext(`${routeSource}\nsendWorkbenchMenuEvent;`, {
    windowManager: manager, process,
    vscodeWorkbenchHost: { getActiveWebContents: () => null },
  });
  assert.equal(route("minicode:shortcut:terminal", primary), true);
  assert.equal(primary.sent.at(-1).channel, "minicode:shortcut:terminal");
  assert.equal(secondary.sent.length, 0);
  secondary.close();
  assert.equal(manager.getWindowForSender(secondary.webContents), null);
  assert.equal(closed[0], created[1]);
  assert.equal(fs.existsSync(path.join(profile, "window-state-secondary-1.json")), true);
  const reopened = await manager.createNewWindow();
  assert.equal(manager.getWindowRecord(reopened).initialNavigation.conversationId, null);
  assert.equal(manager.getWindowRecord(reopened).windowOwnerId, "secondary-1");
  assert.notEqual(manager.getWindowRecord(reopened).windowInstanceId, closed[0].windowInstanceId);
  assert.notEqual(manager.getWindowRecord(reopened).windowBindingToken, closed[0].windowBindingToken);
  assert.equal(manager.getWindowByInstanceId(closed[0].windowInstanceId), null);
  assert.equal(manager.getWindowForSender(primary.webContents), primary);
});

test("renderer diagnostics retain the current Electron console event fields", async (t) => {
  const { manager } = windowFixture(t);
  const logs = [];
  manager.init({ appendDesktopLog: (message) => logs.push(message) });
  const window = await manager.createMainWindow();
  const record = manager.getWindowRecord(window);
  window.webContents.emit("console-message", { level: "error", message: "AudioWorklet registration blocked",
    lineNumber: 33, sourceId: "file:///workspace/assets/realtime-audio.js" });
  assert.equal(logs.at(-1), `[renderer:console][primary/${record.windowInstanceId}] level=error file:///workspace/assets/realtime-audio.js:33 AudioWorklet registration blocked`);
});

test("a remote window retains its actual runtime and a separate persistent storage partition", async (t) => {
  const { manager } = windowFixture(t);
  const local = await manager.createMainWindow();
  const runtime = { apiBaseUrl: "http://127.0.0.1:59101", wsBaseUrl: "ws://127.0.0.1:59101", runtimeToken: "remote-runtime",
    remoteHost: { id: "actual-host", generation: "actual-generation" } };
  const remote = await manager.createNewWindow({ remoteHostId: "actual-host", runtime, conversationId: "remote-conversation" });
  const record = manager.getWindowRecord(remote);
  assert.equal(record.runtime, runtime);
  assert.equal(record.initialNavigation.conversationId, "remote-conversation");
  assert.equal(remote.options.webPreferences.partition, "persist:minicode-host-actual-host");
  assert.equal(local.options.webPreferences.partition, undefined);
  assert.ok(remote.options.webPreferences.additionalArguments.includes("--minicode-remote-host-id=actual-host"));
});

test("remote preload cannot borrow the local runtime if its selected host binding is missing", () => {
  const exposed = [];
  const processOwner = { ...process, contextIsolated: true, argv: ["electron", "--minicode-remote-host-id=host-a"],
    env: { MINICODE_RUNTIME_TOKEN: "local-must-not-be-borrowed" } };
  let runtime = { apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000", runtimeToken: "local-token" };
  const electron = { ipcRenderer: { sendSync: () => runtime, on() {} }, contextBridge: { exposeInMainWorld: (_name, value) => exposed.push(value) } };
  assert.throws(() => load("preload.js", { electron }, { process: processOwner }), /selected remote host's runtime binding/);
  assert.equal(exposed.length, 0);
  runtime = { apiBaseUrl: "http://127.0.0.1:59101", wsBaseUrl: "ws://127.0.0.1:59101", runtimeToken: "remote-token", remoteHost: { id: "host-a" } };
  load("preload.js", { electron }, { process: processOwner });
  assert.equal(exposed[0].runtimeToken, "remote-token");
  assert.equal(exposed[0].apiBaseUrl, runtime.apiBaseUrl);
});

test("connection IPC reports the real error to the renderer without its internal transport wrapper", async () => {
  const handlers = new Map(), exposed = [];
  const ipcMain = { handle: (name, handler) => handlers.set(name, handler), on() {} };
  const window = { isDestroyed: () => false, webContents: { mainFrame: {}, getURL: () => "file:///MiniCode/index.html" } };
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const ipc = load("ipc-handlers.js", { electron: { ipcMain, app: {}, dialog: {}, shell: {} } });
  ipc.init({ getWindowForSender: () => window, getWindowRecord: () => ({ windowInstanceId: "owned-window" }), appendDesktopLog() {},
    getRemoteDesktop: () => ({ async open() { throw new Error("ssh: connection refused"); }, async connect() { return { ready: { bridge_token: "private-secret" } }; } }) });
  ipc.registerIpcHandlers();
  const runtime = { apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000" };
  load("preload.js", { electron: { ipcRenderer: { sendSync: () => runtime, on() {}, invoke: (channel, ...args) => handlers.get(channel)(event, ...args) },
    contextBridge: { exposeInMainWorld: (_name, value) => exposed.push(value) } } }, { process: { ...process, contextIsolated: true, argv: [], env: {} } });
  await assert.rejects(exposed[0].desktop.connections.open("owned-host"), error => error.message === "ssh: connection refused");
  assert.equal(await exposed[0].desktop.connections.connect("owned-host"), undefined);
});

test("IPC derives the actual secondary owner for controls, dialogs, resources and updater ACKs", async (t) => {
  const { manager } = windowFixture(t);
  const primary = await manager.createMainWindow();
  const secondary = await manager.createNewWindow();
  const handlers = new Map(), dialogs = [], browserCalls = [], terminalCalls = [], activityCalls = [];
  const ipc = load("ipc-handlers.js", { electron: {
    ipcMain: { on: (channel, handler) => handlers.set(channel, handler), handle: (channel, handler) => handlers.set(channel, handler) },
    dialog: { async showOpenDialog(owner) { dialogs.push(owner); return { canceled: true }; } },
  } });
  primary.minimize = () => { throw new Error("Primary should stay open"); };
  secondary.minimize = () => { secondary.minimized = true; };
  ipc.init({ getWindowForSender: manager.getWindowForSender, getWindowRecord: manager.getWindowRecord,
    getRuntimeConfig: (win) => manager.getWindowRecord(win),
    embeddedBrowserManager: {
      create: (payload) => browserCalls.push(payload),
      navigate: (payload, control) => ({ payload, control }),
    },
    ptyManager: { spawnSession: (...args) => terminalCalls.push(args) },
    updater: { updateActivity: (...args) => activityCalls.push(args) },
  });
  ipc.registerIpcHandlers();
  const sender = { sender: secondary.webContents, senderFrame: secondary.webContents.mainFrame };
  const instance = manager.getWindowRecord(secondary).windowInstanceId;
  handlers.get("minicode:runtime:get")(sender);
  assert.equal(sender.returnValue.windowInstanceId, instance);
  handlers.get("minicode:window:minimize")(sender);
  assert.equal(secondary.minimized, true);
  await handlers.get("minicode:pickDirectory")(sender);
  assert.equal(dialogs[0], secondary);
  await handlers.get("minicode:embeddedBrowser:create")(sender, { conversation_id: "same-conversation", window_instance_id: manager.getWindowRecord(primary).windowInstanceId });
  assert.equal(browserCalls[0].window_instance_id, instance);
  const navigate = handlers.get("minicode:embeddedBrowser:navigate");
  const target = { id: "page", window_instance_id: "wrong", conversationId: "owner", url: "https://example.com/" };
  for (const mode of [undefined, false, true]) {
    const result = await navigate(sender, { ...target, automaticRestore: mode });
    assert.equal(result.payload.window_instance_id, instance);
    assert.equal(result.control.manualNavigation, mode !== true);
    assert.equal(result.control.automaticRestore, mode === true ? true : undefined);
  }
  for (const mode of [null, "true", 1]) {
    await assert.rejects(navigate(sender, { ...target, automaticRestore: mode }), /Invalid browser restore mode/);
  }
  await assert.rejects(async () => navigate({ ...sender, senderFrame: {} }, { ...target, automaticRestore: true }));
  handlers.get("minicode:pty:spawn")(sender, "C:/workspace", "same-conversation");
  assert.equal(terminalCalls[0][2], instance);
  handlers.get("minicode:update:activity")(sender, { requestIds: ["foreign-request"] });
  assert.equal(activityCalls[0][0], instance);
  const foreignRuntimeEvent = { ...sender, senderFrame: {} };
  assert.doesNotThrow(() => handlers.get("minicode:runtime:get")(foreignRuntimeEvent));
  assert.equal(foreignRuntimeEvent.returnValue, null);
  secondary.close();
  const closedRuntimeEvent = { ...sender };
  assert.doesNotThrow(() => handlers.get("minicode:runtime:get")(closedRuntimeEvent));
  assert.equal(closedRuntimeEvent.returnValue, null);
});

test("opening an existing conversation creates a distinct window and consumes its initial route once", async (t) => {
  const { manager } = windowFixture(t);
  const primary = await manager.createMainWindow();
  const handlers = new Map();
  const ipc = load("ipc-handlers.js", { electron: { ipcMain: {
    on: (channel, handler) => handlers.set(channel, handler), handle: (channel, handler) => handlers.set(channel, handler),
  } } });
  ipc.init({ getWindowForSender: manager.getWindowForSender, getWindowRecord: manager.getWindowRecord,
    getRuntimeConfig: win => ({ windowOwnerId: manager.getWindowRecord(win).windowOwnerId }),
    createNewWindow: manager.createNewWindow, focusMainWindow: manager.focusMainWindow });
  ipc.registerIpcHandlers();
  const source = { sender: primary.webContents, senderFrame: primary.webContents.mainFrame };
  const receipt = await handlers.get("minicode:window:openConversation")(source, "existing-running-thread");
  const opened = manager.getWindowByInstanceId(receipt.windowInstanceId);
  assert.notEqual(opened, primary); assert.equal(receipt.windowOwnerId, "secondary-1");
  assert.equal(manager.getWindowRecord(primary).initialNavigation, null);
  assert.equal(manager.getFocusedMainWindow(), opened);
  const target = { sender: opened.webContents, senderFrame: opened.webContents.mainFrame };
  handlers.get("minicode:runtime:get")(target);
  assert.equal(target.returnValue.initialNavigation.conversationId, "existing-running-thread");
  assert.equal(manager.getWindowRecord(opened).initialNavigation.conversationId, "existing-running-thread");
  handlers.get("minicode:runtime:get")(target);
  assert.equal(target.returnValue.initialNavigation.conversationId, "existing-running-thread");
  handlers.get("minicode:window:initialNavigation:consume")(target);
  assert.equal(target.returnValue, true);
  handlers.get("minicode:runtime:get")(target);
  assert.equal(target.returnValue.initialNavigation, null);
  const empty = await manager.createNewWindow();
  assert.equal(manager.getWindowRecord(empty).initialNavigation.conversationId, null);
  assert.throws(() => handlers.get("minicode:window:openConversation")({ ...source, senderFrame: {} }, "thread"), { code: "ERR_UNTRUSTED_IPC_SENDER" });
});

test("New Window routes an original Code provider request once without granting a workspace or changing the source", async t => {
  const { manager } = windowFixture(t);
  const primary = await manager.createMainWindow();
  const handlers = new Map();
  const ipc = load("ipc-handlers.js", { electron: { ipcMain: {
    on: (channel, handler) => handlers.set(channel, handler), handle: (channel, handler) => handlers.set(channel, handler),
  } } });
  const menu = { workspaceRoot: "", sessionId: "session", activeConversationId: null, activeConversationDraftId: "draft", newProjectEnabled: true };
  let navigation;
  ipc.init({ getWindowForSender: manager.getWindowForSender, getWindowRecord: manager.getWindowRecord,
    getRuntimeConfig: () => ({}), getWindowMenuState: () => menu,
    createNewWindow: manager.createNewWindow, focusMainWindow: manager.focusMainWindow,
    vscodeWorkbenchHost: { show(win, request) { assert.equal(win, primary); navigation = request.folderNavigation; } } });
  ipc.registerIpcHandlers();
  const source = { sender: primary.webContents, senderFrame: primary.webContents.mainFrame };
  await handlers.get("minicode:vscodeWorkbench:show")(source, { workspaceRoot: "" });
  const workspace = path.join(os.tmpdir(), "Code + 未信任");
  for (const target of [workspace, ""]) {
    assert.equal(await navigation.openWindow(target), true);
    const opened = manager.getFocusedMainWindow();
    assert.notEqual(opened, primary);
    const event = { sender: opened.webContents, senderFrame: opened.webContents.mainFrame };
    handlers.get("minicode:runtime:get")(event);
    assert.deepEqual({ ...event.returnValue.initialNavigation }, { conversationId: null, codeWorkspace: target });
    assert.equal(manager.getWindowRecord(primary).initialNavigation, null);
    handlers.get("minicode:window:initialNavigation:consume")(event);
    handlers.get("minicode:runtime:get")(event);
    assert.equal(event.returnValue.initialNavigation, null);
    opened.close();
  }
  menu.activeConversationDraftId = "other";
  assert.equal(await navigation.openWindow(workspace), false);
  assert.equal(manager.getMainWindows().length, 1);
});

test("New Window can consult the live Code opener once without exposing its identity to the empty renderer", async t => {
  const { manager } = windowFixture(t);
  const primary = await manager.createMainWindow();
  const handlers = new Map();
  const ipc = load("ipc-handlers.js", { electron: { ipcMain: {
    on: (channel, handler) => handlers.set(channel, handler), handle: (channel, handler) => handlers.set(channel, handler),
  } } });
  const state = { workspaceRoot: "", activeConversationId: null, newProjectEnabled: true, activeConversationEphemeral: false };
  const opener = { ...state, sessionId: "first", activeConversationDraftId: "parent" };
  const receiver = { ...state, sessionId: "second", activeConversationDraftId: "child" };
  let presentationId = "first";
  ipc.init({ getWindowForSender: manager.getWindowForSender, getWindowRecord: manager.getWindowRecord,
    getRuntimeConfig: () => ({}), getWindowMenuState: win => win === primary ? opener : receiver,
    createNewWindow: manager.createNewWindow, focusMainWindow: manager.focusMainWindow,
    getWindowByInstanceId: manager.getWindowByInstanceId, vscodeWorkbenchHost: {
      getState: () => ({ presentationId }), show: (_win, request) => request.folderNavigation,
    } });
  ipc.registerIpcHandlers();
  const event = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  const show = win => handlers.get("minicode:vscodeWorkbench:show")(event(win), { workspaceRoot: "" });
  const navigation = await show(primary);
  for (const kind of ["ordinary", "unknown", "private opener", "private child", "changed", "folder"]) {
    opener.activeConversationEphemeral = kind === "unknown" ? undefined : kind === "private opener";
    receiver.activeConversationEphemeral = kind === "private child";
    const target = kind === "folder" ? os.tmpdir() : "";
    assert.equal(await navigation.openWindow(target), true);
    const child = manager.getFocusedMainWindow();
    const initial = event(child);
    handlers.get("minicode:runtime:get")(initial);
    assert.deepEqual({ ...initial.returnValue.initialNavigation }, { conversationId: null, codeWorkspace: target });
    const scope = await show(child);
    if (kind === "changed") presentationId = "other";
    assert.equal(scope.takeHistoryOpener?.(), kind === "ordinary" ? primary : undefined);
    assert.equal(scope.takeHistoryOpener?.(), undefined);
    assert.equal((await show(child)).takeHistoryOpener?.(), undefined);
    child.close();
  }
});

test("a Code folder opener is consumed only after the new window admits the original request in the same session", async t => {
  const { manager, profile } = windowFixture(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(profile, "folder-")));
  const other = fs.realpathSync(fs.mkdtempSync(path.join(profile, "other-")));
  const security = load("security.js"); security.init({ initialRoots: [root, other] });
  const primary = await manager.createMainWindow(), handlers = new Map();
  const ipc = load("ipc-handlers.js", { "./security": security, electron: { ipcMain: {
    on: (key, listener) => handlers.set(key, listener), handle: (key, listener) => handlers.set(key, listener),
  } } });
  const draft = { workspaceRoot: "", activeConversationId: null, newProjectEnabled: true,
    sessionId: "s", activeConversationDraftId: "first", activeConversationEphemeral: false };
  let receiver;
  ipc.init({ getWindowForSender: manager.getWindowForSender, getWindowRecord: manager.getWindowRecord,
    getRuntimeConfig: () => ({}), getWindowMenuState: win => win === primary ? draft : receiver,
    createNewWindow: manager.createNewWindow, focusMainWindow: manager.focusMainWindow,
    getWindowByInstanceId: manager.getWindowByInstanceId, vscodeWorkbenchHost: {
      getState: () => ({ presentationId: "live" }), show: (_win, request) => request.folderNavigation,
    } });
  ipc.registerIpcHandlers();
  const show = (win, workspaceRoot = "") => handlers.get("minicode:vscodeWorkbench:show")({ sender: win.webContents,
    senderFrame: win.webContents.mainFrame }, { workspaceRoot });
  const navigation = await show(primary);
  for (const kind of ["admitted", "reconnect", "draft change", "different folder", "private"]) {
    await navigation.openWindow(root);
    const child = manager.getFocusedMainWindow();
    receiver = { ...draft, sessionId: "child", activeConversationDraftId: "waiting" };
    assert.equal((await show(child)).takeHistoryOpener?.(), undefined);
    if (kind === "draft change") {
      receiver.activeConversationDraftId = "other";
      assert.equal((await show(child)).takeHistoryOpener?.(), undefined);
    }
    receiver = { ...receiver, workspaceRoot: kind === "different folder" ? other : root, activeConversationId: "new",
      sessionId: kind === "reconnect" ? "changed" : "child", activeConversationDraftId: null, activeConversationEphemeral: kind === "private" };
    const scope = await show(child, receiver.workspaceRoot);
    assert.equal(scope.takeHistoryOpener?.(), kind === "admitted" ? primary : undefined);
    assert.equal(scope.takeHistoryOpener?.(), undefined);
    child.close();
  }
});

test("a reopened Code folder reuses only its free ordinary window, separately from a saved workspace at the same root", async t => {
  const { manager, profile } = windowFixture(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(profile, "folder-")));
  const other = fs.realpathSync(fs.mkdtempSync(path.join(profile, "other-")));
  const file = path.join(root, "project.code-workspace"); fs.writeFileSync(file, '{"folders":[]}');
  const security = load("security.js"); security.init({ initialRoots: [root, other] });
  const primary = await manager.createMainWindow(), handlers = new Map();
  const ipc = load("ipc-handlers.js", { "./security": security, electron: { ipcMain: {
    on: (key, listener) => handlers.set(key, listener), handle: (key, listener) => handlers.set(key, listener),
  } } });
  const state = { workspaceRoot: root, activeConversationId: "source", newProjectEnabled: true,
    sessionId: "source", activeConversationEphemeral: false };
  const menu = new Map([[primary, state]]);
  ipc.init({ getWindowForSender: manager.getWindowForSender, getWindowRecord: manager.getWindowRecord,
    getRuntimeConfig: () => ({}), getWindowMenuState: win => menu.get(win),
    createNewWindow: manager.createNewWindow, focusMainWindow: manager.focusMainWindow,
    getWindowByInstanceId: manager.getWindowByInstanceId, vscodeWorkbenchHost: {
      getState: () => ({ presentationId: "live" }), show: (_win, request) => request.folderNavigation,
    } });
  ipc.registerIpcHandlers();
  const record = manager.getWindowRecord;
  const event = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  const show = win => handlers.get("minicode:vscodeWorkbench:show")(event(win), { workspaceRoot: menu.get(win).workspaceRoot });
  const source = await show(primary);
  source.rememberWorkspace(undefined);
  const open = async (folder, descriptor) => {
    assert.equal(await source.openWindow(folder, descriptor), true);
    const child = manager.getFocusedMainWindow();
    assert.deepEqual({ ...record(child).initialNavigation }, { conversationId: null, codeWorkspace: folder });
    handlers.get("minicode:window:initialNavigation:consume")(event(child));
    return child;
  };
  const admit = async (win, descriptor) => {
    menu.set(win, { ...state, activeConversationId: "new", sessionId: "fresh" });
    const scope = await show(win);
    assert.equal(scope.initialWorkspaceFile, descriptor);
    assert.equal(scope.takeHistoryOpener(descriptor), primary);
    scope.rememberWorkspace(descriptor);
    win.close();
  };
  const first = await open(root), workspace = await open(root, file);
  const { windowOwnerId: folderOwner, windowInstanceId: originalInstance } = record(first);
  const workspaceOwner = record(workspace).windowOwnerId;
  const stored = owner => JSON.parse(fs.readFileSync(path.join(profile, `window-state-${owner}.json`), "utf8")).codeWorkspace;
  await admit(first);
  await admit(workspace, file);
  assert.equal(manager.readWindowState(folderOwner).codeWorkspace, undefined);
  assert.equal(record(primary).codeWorkspace, undefined);
  const unrelated = await manager.createNewWindow({ initialCodeWorkspace: "" });
  assert.ok(![folderOwner, workspaceOwner].includes(record(unrelated).windowOwnerId));
  const unverified = await manager.createNewWindow({ initialCodeWorkspace: root });
  assert.notEqual(record(unverified).windowOwnerId, folderOwner);
  const different = await open(other);
  assert.notEqual(record(different).windowOwnerId, folderOwner);
  const pending = await open(root);
  assert.equal(record(pending).windowOwnerId, folderOwner);
  menu.set(pending, { ...state, workspaceRoot: "", sessionId: "pending", activeConversationId: null, activeConversationDraftId: "draft" });
  (await show(pending)).rememberWorkspace(undefined);
  manager.persistWindowState(pending);
  menu.set(pending, { ...state, sessionId: "pending", activeConversationId: "loading" });
  await show(pending);
  manager.persistWindowState(pending);
  assert.equal(stored(folderOwner)?.root, root,
    "a resize after admission but before the original workbench is ready must preserve the folder");
  assert.equal(stored(folderOwner).conversationId, "new",
    "a loading conversation cannot publish a new target before the page is ready");
  pending.close();
  const reopened = await open(root), active = await open(root), reopenedWorkspace = await open(root, file);
  assert.equal(record(reopened).windowOwnerId, folderOwner);
  assert.notEqual(record(reopened).windowInstanceId, originalInstance);
  assert.equal(record(reopened).codeWorkspace, undefined);
  assert.notEqual(record(active).windowOwnerId, folderOwner);
  assert.equal(record(reopenedWorkspace).windowOwnerId, workspaceOwner);
  menu.set(reopened, { ...state, sessionId: "fresh", activeConversationId: "reopened" });
  await show(reopened);
  const latest = await show(reopened);
  assert.equal(latest.takeHistoryOpener(), primary);
  latest.rememberWorkspace(undefined);
  assert.equal(record(reopened).initialSavedWorkspace, undefined);
  reopened.close();
  assert.deepEqual(stored(folderOwner), { root, file: null, conversationId: "reopened" },
    "the latest show may finish while the first show is still loading");
  await admit(reopenedWorkspace, file);
  for (const ephemeral of [true, undefined]) {
    const privateWindow = await open(other), privateOwner = record(privateWindow).windowOwnerId;
    menu.set(privateWindow, { ...state, workspaceRoot: other, activeConversationEphemeral: ephemeral });
    (await show(privateWindow)).rememberWorkspace(undefined);
    privateWindow.close();
    assert.equal(stored(privateOwner), undefined);
  }
});

test("a Code opener cannot occupy the primary startup window after it closes", async t => {
  const { manager, profile } = windowFixture(t);
  const primary = await manager.createMainWindow(), opener = await manager.createNewWindow();
  primary.close();
  const record = manager.getWindowRecord;
  const child = await manager.createNewWindow({ initialCodeWorkspace: profile,
    initialCodeOpener: { instanceId: record(opener).windowInstanceId, presentationId: "live" } });
  assert.match(record(child).windowOwnerId, /^secondary-[1-9]\d*$/);
  assert.notEqual(record(child).windowOwnerId, record(opener).windowOwnerId);
  const ordinary = await manager.createNewWindow();
  assert.equal(record(ordinary).windowOwnerId, "primary");
  assert.equal(record(ordinary).initialSavedWorkspace, undefined);
});

test("cold Code startup restores only the last window's admitted workspace and conversation", async t => {
  const { manager, profile } = windowFixture(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(profile, "owner-")));
  const other = fs.realpathSync(fs.mkdtempSync(path.join(profile, "other-")));
  const file = path.join(root, "雪 + %.code-workspace"); fs.writeFileSync(file, '{"folders":[]}');
  const security = load("security.js"); security.init({ initialRoots: [root, other] });
  const handlers = new Map();
  const ipc = load("ipc-handlers.js", { "./security": security, electron: { ipcMain: {
    on: (channel, handler) => handlers.set(channel, handler), handle: (channel, handler) => handlers.set(channel, handler),
  } } });
  const menu = { sessionId: "first", activeConversationId: "task", activeConversationEphemeral: false, workspaceRoot: root, newProjectEnabled: true };
  ipc.init({ getWindowForSender: manager.getWindowForSender, getWindowRecord: manager.getWindowRecord,
    setApplicationMenuState: (_win, state) => Object.assign(menu, state),
    getWindowMenuState: () => menu, getRuntimeConfig: () => ({}),
    vscodeWorkbenchHost: { show: (_win, request) => request.folderNavigation } });
  ipc.registerIpcHandlers();
  const show = win => handlers.get("minicode:vscodeWorkbench:show")({ sender: win.webContents, senderFrame: win.webContents.mainFrame },
    { workspaceRoot: menu.workspaceRoot, initialWorkspaceFile: file });
  const first = await manager.createMainWindow();
  const navigation = await show(first);
  assert.equal(navigation.initialWorkspaceFile, undefined);
  navigation.rememberWorkspace(file);
  menu.sessionId = "renewed";
  navigation.rememberWorkspace(undefined);
  first.close();
  const state = () => JSON.parse(fs.readFileSync(path.join(profile, "window-state.json"), "utf8"));
  assert.deepEqual(state().codeWorkspace, { root, file, conversationId: "task" });
  assert.equal(manager.readWindowState().codeWorkspace, undefined, "diagnostics do not include the workspace path");
  const explicit = await manager.createNewWindow();
  assert.equal((await show(explicit)).initialWorkspaceFile, undefined);
  explicit.destroy();
  const restore = JSON.stringify(state());
  const restoreState = () => fs.writeFileSync(path.join(profile, "window-state.json"), restore);
  for (const temporary of [undefined, true]) {
    menu.activeConversationEphemeral = temporary;
    const win = await manager.createMainWindow();
    const scope = await show(win);
    assert.equal(scope.initialWorkspaceFile, undefined, "temporary and unknown owners never inherit a saved workspace");
    scope.rememberWorkspace(file);
    manager.persistWindowState(win);
    assert.equal(state().codeWorkspace, undefined);
    win.destroy();
    restoreState();
  }
  menu.activeConversationEphemeral = false;
  const late = await manager.createMainWindow();
  const active = await show(late);
  active.rememberWorkspace(file);
  const update = value => handlers.get("minicode:menu:setState")({ sender: late.webContents, senderFrame: late.webContents.mainFrame },
    { ...menu, activeConversationEphemeral: value, terminalEnabled: true, bottomPanelToggleEnabled: false, editorFocused: false,
      imagePreviewOpen: false, shortcutRecording: false, accelerators: {}, acceleratorBindings: {}, shortcutOverrides: [] });
  assert.throws(() => update("false"), /Native menu state/);
  update(true);
  manager.persistWindowState(late);
  assert.equal(state().codeWorkspace, undefined, "late temporary ownership clears the previously eligible target");
  active.rememberWorkspace(file);
  late.close();
  assert.equal(state().codeWorkspace, undefined, "a delayed original page cannot repopulate a temporary owner");
  menu.activeConversationEphemeral = false;
  restoreState();
  for (const [workspaceRoot, activeConversationId, expected] of [[root, "other"], [other, "task"], [root, "task", file]]) {
    Object.assign(menu, { workspaceRoot, activeConversationId });
    const win = await manager.createMainWindow();
    assert.equal(manager.getWindowRecord(win).initialNavigation, null);
    const scope = await show(win);
    assert.equal(scope.initialWorkspaceFile, expected);
    Object.assign(menu, { workspaceRoot: root, activeConversationId: "task" });
    assert.equal((await show(win)).initialWorkspaceFile, undefined, "a mismatched or spent route cannot replay");
    if (expected) { scope.rememberWorkspace(undefined); win.close(); assert.equal(state().codeWorkspace, undefined); }
    else win.destroy();
  }
});

test("cold Code restores a projectless workspace only for the original ordinary composer draft", async t => {
  const { manager, profile } = windowFixture(t);
  const file = path.join(profile, "工作区 + %.code-workspace");
  fs.writeFileSync(file, '{"folders":[]}');
  const handlers = new Map();
  const ipc = load("ipc-handlers.js", { electron: { ipcMain: {
    on: (channel, handler) => handlers.set(channel, handler), handle: (channel, handler) => handlers.set(channel, handler),
  } } });
  const menu = { sessionId: "first", activeConversationId: null, activeConversationDraftId: "draft", activeConversationEphemeral: false,
    workspaceRoot: "", newProjectEnabled: true };
  ipc.init({ getWindowForSender: manager.getWindowForSender, getWindowRecord: manager.getWindowRecord,
    getWindowMenuState: () => menu, setApplicationMenuState: (_win, state) => Object.assign(menu, state),
    vscodeWorkbenchHost: { show: (_win, request) => request.folderNavigation } });
  ipc.registerIpcHandlers();
  const event = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  const show = win => handlers.get("minicode:vscodeWorkbench:show")(event(win), { workspaceRoot: "", initialWorkspaceFile: file });
  const first = await manager.createMainWindow();
  const navigation = await show(first);
  assert.equal(navigation.initialWorkspaceFile, undefined);
  navigation.rememberWorkspace(file);
  first.close();
  const statePath = path.join(profile, "window-state.json");
  const saved = fs.readFileSync(statePath, "utf8");
  assert.deepEqual(JSON.parse(saved).codeWorkspace, { root: "", file, draftId: "draft" });
  assert.equal(manager.readWindowState().codeWorkspace, undefined);
  menu.sessionId = "renewed";
  for (const [draft, privacy, expected] of [["other", false], ["draft", true], ["draft", undefined], ["draft", false, file]]) {
    Object.assign(menu, { activeConversationDraftId: draft, activeConversationEphemeral: privacy });
    fs.writeFileSync(statePath, saved);
    const win = await manager.createMainWindow();
    const scope = await show(win);
    assert.equal(scope.initialWorkspaceFile, expected);
    assert.equal(scope.requestOwner, undefined);
    assert.equal((await show(win)).initialWorkspaceFile, undefined);
    scope.rememberWorkspace(file);
    if (privacy === false) {
      handlers.get("minicode:menu:setState")(event(win), { ...menu, activeConversationEphemeral: true, terminalEnabled: false,
        bottomPanelToggleEnabled: false, editorFocused: false, imagePreviewOpen: false, shortcutRecording: false,
        accelerators: {}, acceleratorBindings: {}, shortcutOverrides: [] });
    }
    win.close();
    assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).codeWorkspace, undefined);
  }
});

test("New Window retains the saved workspace file only for its first matching admitted target", async t => {
  const { manager, profile } = windowFixture(t);
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(profile, "owner-")));
  const other = fs.realpathSync(fs.mkdtempSync(path.join(profile, "other-")));
  const file = path.join(workspace, "saved.code-workspace"); fs.writeFileSync(file, '{"folders":[]}');
  const security = load("security.js"); security.init({ initialRoots: [workspace, other] });
  const primary = await manager.createMainWindow();
  const handlers = new Map();
  const ipc = load("ipc-handlers.js", { "./security": security, electron: { ipcMain: {
    on: (channel, handler) => handlers.set(channel, handler), handle: (channel, handler) => handlers.set(channel, handler),
  } } });
  const state = win => ({ workspaceRoot: workspace, sessionId: win === primary ? "source" : "target",
    activeConversationId: win === primary ? "original" : "new", newProjectEnabled: true, activeConversationEphemeral: false });
  const menu = new Map([[primary, state(primary)]]);
  ipc.init({ getWindowForSender: manager.getWindowForSender, getWindowRecord: manager.getWindowRecord,
    getRuntimeConfig: () => ({}), getWindowMenuState: win => menu.get(win),
    createNewWindow: manager.createNewWindow, focusMainWindow: manager.focusMainWindow,
    getWindowByInstanceId: manager.getWindowByInstanceId,
    vscodeWorkbenchHost: { getState: () => ({ presentationId: "live" }), show: (_win, request) => request.folderNavigation } });
  ipc.registerIpcHandlers();
  const sender = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  const show = (win, workspaceRoot) => handlers.get("minicode:vscodeWorkbench:show")(sender(win), { workspaceRoot });
  const source = await show(primary, workspace);
  assert.equal(await source.openWindow(other, file), false);
  for (const [root, session, sameDraft, accepted] of [[workspace, "target", true, true], [other, "target", true, false],
    [workspace, "later", true, false], [workspace, "target", false, false]]) {
    assert.equal(await source.openWindow(workspace, file), true);
    const child = manager.getFocusedMainWindow();
    assert.notEqual(child, primary);
    const event = sender(child); handlers.get("minicode:runtime:get")(event);
    assert.deepEqual({ ...event.returnValue.initialNavigation }, { conversationId: null, codeWorkspace: workspace });
    handlers.get("minicode:window:initialNavigation:consume")(event);
    menu.set(child, { ...state(child), workspaceRoot: "", activeConversationId: null, activeConversationDraftId: "fresh" });
    const waiting = await show(child, "");
    assert.equal(waiting.initialWorkspaceFile, undefined);
    assert.equal(waiting.takeHistoryOpener?.(), undefined);
    if (!sameDraft) {
      menu.get(child).activeConversationDraftId = "different";
      assert.equal((await show(child, "")).initialWorkspaceFile, undefined);
    }
    menu.set(child, { ...state(child), workspaceRoot: root, sessionId: session });
    const opened = await show(child, root);
    assert.equal(opened.initialWorkspaceFile, accepted ? file : undefined);
    assert.equal(opened.requestOwner.session_id, session);
    assert.equal(opened.takeHistoryOpener?.(file), accepted ? primary : undefined);
    assert.equal(opened.takeHistoryOpener?.(file), undefined);
    menu.set(child, state(child));
    assert.equal((await show(child, workspace)).initialWorkspaceFile, undefined);
    assert.equal((await show(primary, workspace)).initialWorkspaceFile, undefined);
    child.close();
  }
  for (const target of [undefined, path.join(workspace, "other.code-workspace")]) {
    await source.openWindow(workspace, file);
    const child = manager.getFocusedMainWindow();
    menu.set(child, state(child));
    const opened = await show(child, workspace);
    assert.equal(opened.takeHistoryOpener(target), undefined, "missing or redirected descriptors must not publish history");
    assert.equal(opened.takeHistoryOpener(file), undefined);
    child.close();
  }
});

test("reopening a saved Code workspace retains its free owner across unrelated new windows", async t => {
  const { manager, profile } = windowFixture(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(profile, "local-")));
  const file = path.join(root, "雪 + %.code-workspace"), other = path.join(root, "other.code-workspace");
  for (const name of [file, other]) fs.writeFileSync(name, '{"folders":[]}');
  const primary = await manager.createMainWindow();
  const record = manager.getWindowRecord;
  const open = name => manager.createNewWindow({ initialCodeWorkspace: root, initialCodeWorkspaceFile: name,
    initialCodeOpener: { instanceId: record(primary).windowInstanceId, presentationId: "current", file: name } });
  const closeAdmitted = (win, name) => {
    delete record(win).initialSavedWorkspace;
    record(win).codeWorkspace = { root, file: name, conversationId: "private-task" };
    win.close();
  };
  const first = await open(file), second = await open(other);
  const { windowOwnerId, windowInstanceId } = record(first), otherOwner = record(second).windowOwnerId;
  assert.notEqual(windowOwnerId, record(primary).windowOwnerId);
  closeAdmitted(first, file);
  closeAdmitted(second, other);
  for (const closeEarly of [false, true]) {
    const unrelated = await manager.createNewWindow({ initialCodeWorkspace: "" });
    assert.ok(![windowOwnerId, otherOwner].includes(record(unrelated).windowOwnerId));
    assert.equal(record(unrelated).initialSavedWorkspace, undefined);
    if (closeEarly) unrelated.close();
    const reopenedOther = await open(other), reopened = await open(file);
    assert.equal(record(reopenedOther).windowOwnerId, otherOwner);
    assert.equal(record(reopened).windowOwnerId, windowOwnerId);
    assert.notEqual(record(reopened).windowInstanceId, windowInstanceId);
    assert.deepEqual({ ...record(reopened).initialNavigation }, { conversationId: null, codeWorkspace: root });
    assert.deepEqual({ ...record(reopened).initialSavedWorkspace }, { root, file });
    assert.equal(record(reopened).codeWorkspace, undefined);
    const concurrent = await open(file);
    assert.notEqual(record(concurrent).windowOwnerId, windowOwnerId);
    concurrent.close();
    closeAdmitted(reopened, file);
    closeAdmitted(reopenedOther, other);
    if (!closeEarly) unrelated.close();
  }
});

test("only an ordinary Code opener can select a matching local saved workspace owner", async t => {
  const { manager, profile } = windowFixture(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(profile, "local-")));
  const file = path.join(root, "saved.code-workspace"); fs.writeFileSync(file, '{"folders":[]}');
  const target = { root, file, conversationId: "prior" };
  const persist = (slot, codeWorkspace) => fs.writeFileSync(path.join(profile, `window-state-secondary-${slot}.json`), JSON.stringify({ codeWorkspace }));
  persist(1, { root, file });
  persist(2, { root: "", file, draftId: "draft" });
  persist(3, target);
  const main = await manager.createMainWindow();
  const request = { initialCodeWorkspace: root, initialCodeWorkspaceFile: file };
  const opener = { instanceId: manager.getWindowRecord(main).windowInstanceId, presentationId: "live", file };
  for (const options of [{}, { initialCodeWorkspace: root }, request, { ...request, initialCodeOpener: opener, remoteHostId: "remote" },
    { ...request, initialCodeOpener: opener, detached: true }, { ...request, initialCodeOpener: opener, initialCodeWorkspace: profile }]) {
    const win = await manager.createNewWindow(options);
    assert.equal(manager.getWindowRecord(win).windowOwnerId, "secondary-1");
    win.close();
  }
  const reopened = await manager.createNewWindow({ ...request, initialCodeOpener: opener });
  assert.equal(manager.getWindowRecord(reopened).windowOwnerId, "secondary-3");
  assert.equal(manager.getWindowRecord(reopened).initialSavedWorkspace.conversationId, undefined);
  // The first resize and a close can precede the project's trust decision.
  manager.persistWindowState(reopened);
  reopened.close();
  const retry = await manager.createNewWindow({ ...request, initialCodeOpener: opener });
  assert.equal(manager.getWindowRecord(retry).windowOwnerId, "secondary-3");
  assert.deepEqual({ ...manager.getWindowRecord(retry).initialSavedWorkspace }, { root, file });
});

test("a settings target window owns its connected runtime and only its scope intent without changing the source route", async t => {
  const { manager } = windowFixture(t);
  const primary = await manager.createNewWindow({ conversationId: "source-chat" });
  const source = manager.getWindowRecord(primary), sourceNavigation = source.initialNavigation;
  const connectedRuntime = { apiBaseUrl: "http://127.0.0.1:9901", runtimeToken: "actual-connected-token",
    remoteHost: { id: "ssh-settings", displayName: "Connected host", kind: "ssh", platform: "linux", home: "/home/host", generation: "actual-generation" } };
  const target = await manager.createNewWindow({ remoteHostId: "ssh-settings", runtime: connectedRuntime,
    initialSettingsTarget: { scopeId: "user" } });
  const record = manager.getWindowRecord(target);
  assert.notEqual(record.windowInstanceId, source.windowInstanceId);
  assert.notEqual(record.windowOwnerId, source.windowOwnerId);
  assert.equal(record.remoteHostId, "ssh-settings");
  assert.equal(record.runtime, connectedRuntime);
  assert.deepEqual(JSON.parse(JSON.stringify(record.initialNavigation)), { conversationId: null, settingsTarget: { scopeId: "user" } });
  assert.equal(source.initialNavigation, sourceNavigation);
  assert.equal(source.initialNavigation.conversationId, "source-chat");
  assert.equal(manager.getWindowRecord(primary).remoteHostId, null);
});

test("native restored/maximize/unmaximize state follows its own renderer even while another window is focused", async (t) => {
  const { manager, profile } = windowFixture(t);
  fs.writeFileSync(path.join(profile, "window-state.json"), JSON.stringify({ isMaximized: true }));
  const primary = await manager.createMainWindow();
  const secondary = await manager.createNewWindow();
  manager.focusMainWindow(primary);
  const handlers = new Map();
  const ipc = load("ipc-handlers.js", { electron: { ipcMain: {
    on: (channel, handler) => handlers.set(channel, handler),
    handle: (channel, handler) => handlers.set(channel, handler),
  } } });
  ipc.init({ getWindowForSender: manager.getWindowForSender, getWindowRecord: manager.getWindowRecord,
    getWindowState: manager.getWindowState });
  ipc.registerIpcHandlers();
  const primarySender = { sender: primary.webContents, senderFrame: primary.webContents.mainFrame };
  const secondarySender = { sender: secondary.webContents, senderFrame: secondary.webContents.mainFrame };
  const getState = handlers.get("minicode:window:state");
  const toggle = handlers.get("minicode:window:maximize");
  const states = win => win.sent.filter(event => event.channel === "minicode:window:state").map(event => event.payload.isMaximized);

  // Restoring a maximized native window happens before the renderer subscribes.
  assert.equal(getState(primarySender).isMaximized, true);
  assert.equal(getState(secondarySender).isMaximized, false);
  assert.equal(getState(primarySender).isFocused, true);
  assert.equal(getState(secondarySender).isFocused, false);
  assert.deepEqual(states(primary), [true]);
  assert.deepEqual(states(secondary), []);

  assert.equal(toggle(secondarySender), true);
  assert.equal(getState(secondarySender).isMaximized, true);
  assert.equal(getState(primarySender).isMaximized, true);
  assert.deepEqual(states(secondary), [true]);
  assert.deepEqual(states(primary), [true]);
  assert.equal(toggle(secondarySender), true);
  assert.equal(getState(secondarySender).isMaximized, false);
  assert.deepEqual(states(secondary), [true, false]);

  // Native titlebar/double-click changes use the same state publication path.
  primary.unmaximize();
  assert.equal(getState(primarySender).isMaximized, false);
  assert.deepEqual(states(primary), [true, false]);
  assert.deepEqual(states(secondary), [true, false]);
  assert.throws(() => getState({ ...secondarySender, senderFrame: {} }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  secondary.close();
  assert.throws(() => getState(secondarySender), { code: "ERR_UNTRUSTED_IPC_SENDER" });
});

test("fullscreen and real zoom project only to their window owner through the same IPC state", async (t) => {
  const { manager } = windowFixture(t);
  const primary = await manager.createMainWindow(), secondary = await manager.createNewWindow();
  manager.focusMainWindow(primary);
  const handlers = new Map();
  const ipc = load("ipc-handlers.js", { electron: { ipcMain: {
    on: (channel, handler) => handlers.set(channel, handler),
    handle: (channel, handler) => handlers.set(channel, handler),
  } } });
  ipc.init({ getWindowForSender: manager.getWindowForSender, getWindowRecord: manager.getWindowRecord,
    getWindowState: manager.getWindowState });
  ipc.registerIpcHandlers();
  const getState = win => handlers.get("minicode:window:state")({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  const publications = win => win.sent.filter(event => event.channel === "minicode:window:state");
  const primaryBefore = publications(primary).length;
  assert.deepEqual({ ...getState(secondary) }, { isMaximized: false, isFocused: false, isFullScreen: false, zoomFactor: 1 });
  if (process.platform === "darwin") {
    assert.equal(primary.options.titleBarStyle, "hiddenInset");
    assert.equal(primary.options.acceptFirstMouse, true);
    assert.deepEqual({ ...primary.options.trafficLightPosition }, { x: 16, y: 16 });
    assert.deepEqual({ ...secondary.options.trafficLightPosition }, { x: 16, y: 16 });
  }

  secondary.setFullScreen(true);
  assert.deepEqual({ ...publications(secondary).at(-1).payload }, { isMaximized: false, isFocused: false, isFullScreen: true, zoomFactor: 1 });
  secondary.webContents.setZoomFactor(.8);
  secondary.webContents.emit("zoom-changed", {}, "out");
  assert.deepEqual({ ...publications(secondary).at(-1).payload }, { isMaximized: false, isFocused: false, isFullScreen: true, zoomFactor: .8 });
  if (process.platform === "darwin") assert.deepEqual({ ...secondary.windowButtonPosition }, { x: 16, y: 11 });
  assert.deepEqual({ ...getState(secondary) }, { ...publications(secondary).at(-1).payload });
  secondary.setFullScreen(false);
  assert.deepEqual({ ...publications(secondary).at(-1).payload }, { isMaximized: false, isFocused: false, isFullScreen: false, zoomFactor: .8 });
  assert.equal(publications(primary).length, primaryBefore);
  assert.deepEqual({ ...getState(primary) }, { isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 });
  secondary.webContents.setZoomFactor(1.25);
  manager.publishWindowState(secondary);
  assert.deepEqual({ ...publications(secondary).at(-1).payload }, { isMaximized: false, isFocused: false, isFullScreen: false, zoomFactor: 1.25 });
  if (process.platform === "darwin") assert.deepEqual({ ...secondary.windowButtonPosition }, { x: 16, y: 22 });
  assert.equal(publications(primary).length, primaryBefore);
  const popout = await manager.createNewWindow({ windowOwnerId: "popout", popout: true });
  if (process.platform === "darwin") {
    assert.equal(popout.options.titleBarStyle, "hiddenInset");
    // NAT-13: detached popout windows use 44px header height -> Math.round((44 - 14) / 2) = 15
    assert.deepEqual({ ...popout.options.trafficLightPosition }, { x: 16, y: 15 });
  }
});

test("blocked native closes and reloads replay only their own current unload intent", async (t) => {
  const { manager } = windowFixture(t);
  const primary = await manager.createMainWindow(), secondary = await manager.createNewWindow();
  primary.emit("close");
  const closing = manager.captureUnloadIntent(primary);
  assert.equal(closing.action, "close");
  primary.webContents.emit("will-prevent-unload", {});
  const reloading = manager.captureUnloadIntent(primary);
  assert.equal(reloading.action, "reload");
  assert.equal(manager.resumeUnload(primary, closing.id), false);
  assert.equal(manager.resumeUnload(secondary, reloading.id), false);
  assert.equal(manager.resumeUnload(primary, reloading.id), true);
  assert.equal(primary.isDestroyed(), false);
  assert.equal(primary.reloads, 1);
  manager.reloadWindow(primary, true);
  const forceReloading = manager.captureUnloadIntent(primary);
  assert.equal(forceReloading.ignoreCache, true);
  assert.equal(manager.resumeUnload(primary, forceReloading.id), true);
  assert.equal(primary.forceReloads, 2);
  primary.webContents.emit("did-navigate", {});
  assert.equal(manager.resumeUnload(primary, forceReloading.id), false);
  primary.emit("close");
  const finalClose = manager.captureUnloadIntent(primary);
  assert.equal(manager.resumeUnload(primary, finalClose.id), true);
  assert.equal(primary.isDestroyed(), true);
  assert.equal(secondary.isDestroyed(), false);
});

function resourceWindows() {
  const windows = new Map();
  for (const instance of ["instance-a", "instance-b"]) {
    windows.set(instance, { dead: false, events: [], children: [], isDestroyed() { return this.dead; },
      getContentBounds: () => ({ width: 1000, height: 800 }),
      webContents: { getZoomFactor: () => 1, send(channel, payload) { windows.get(instance).events.push({ channel, payload }); } },
      contentView: { addChildView(view) { windows.get(instance).children.push(view); }, removeChildView(view) { const children = windows.get(instance).children; children.splice(children.indexOf(view), 1); } },
    });
  }
  return windows;
}

test("same-conversation browser tabs remain independent across windows and late closed work cannot publish", async () => {
  const windows = resourceWindows();
  let sequence = 0, resolveDns, signalDnsStarted;
  const dnsStarted = new Promise(resolve => { signalDnsStarted = resolve; });
  class View {
    constructor() {
      this.bounds = { x: 0, y: 0, width: 0, height: 0 };
      this.webContents = Object.assign(new EventEmitter(), {
        id: ++sequence, dead: false, url: "", navigationHistory: {},
        session: { on() {}, setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, setDevicePermissionHandler() {}, webRequest: { onHeadersReceived() {} } },
        setWindowOpenHandler() {}, isDestroyed() { return this.dead; }, close() { this.dead = true; },
        getURL() { return this.url; }, getTitle: () => "", isLoading: () => false, async loadURL(url) { this.url = url; },
      });
    }
    getBounds() { return this.bounds; }
    setBounds(value) { this.bounds = value; }
    setVisible(value) { this.visible = value; }
  }
  const browser = load("embedded-browser-manager.js", { electron: { WebContentsView: View, app: {}, dialog: {} } });
  browser.init({ getWindowByInstanceId: (instance) => windows.get(instance),
    lookupHostAddresses: () => new Promise((resolve) => { resolveDns = resolve; signalDnsStarted(); }) });
  const payload = { id: "same-tab", conversation_id: "same-conversation", url: "about:blank" };
  await browser.create({ ...payload, window_instance_id: "instance-a" });
  await browser.create({ ...payload, window_instance_id: "instance-b" });
  browser.activate("same-tab", "same-conversation", "instance-a");
  browser.setBounds({ ...payload, window_instance_id: "instance-a", x: 0, y: 0, width: 500, height: 600 });
  browser.activate("same-tab", "same-conversation", "instance-b");
  browser.setBounds({ ...payload, window_instance_id: "instance-b", x: 0, y: 0, width: 400, height: 600 });
  assert.equal(windows.get("instance-a").children[0].visible, true);
  assert.equal(windows.get("instance-b").children[0].visible, true);
  const oldContents = windows.get("instance-a").children[0].webContents;
  const late = browser.create({ ...payload, id: "late-tab", window_instance_id: "instance-a", url: "https://example.com" });
  await dnsStarted;
  browser.releaseWindow("instance-a");
  windows.delete("instance-a");
  resolveDns([{ address: "93.184.216.34", family: 4 }]);
  await assert.rejects(late, /cancelled/);
  const remaining = browser.listTargets("same-conversation", "instance-b");
  assert.equal(remaining.length, 1);
  const events = windows.get("instance-b").events.length;
  oldContents.emit("did-finish-load");
  assert.equal(windows.get("instance-b").events.length, events);
  await assert.rejects(browser.create({ ...payload, window_instance_id: "unknown-instance" }), /window owner/);
  browser.releaseWindow("instance-b");
});

test("terminal output, operations and close cleanup stay with the originating window", async () => {
  const windows = resourceWindows(), processes = [];
  const terminal = load("pty-manager.js");
  terminal.init({ getWindowByInstanceId: (instance) => windows.get(instance), assertTrustedPath: (value) => value,
    pty: { spawn() {
      const callbacks = { writes: [] }; processes.push(callbacks);
      return { pid: 0, write: (value) => callbacks.writes.push(value), resize() {}, kill() { callbacks.exit({ exitCode: 0 }); },
        onData: (callback) => { callbacks.data = callback; }, onExit: (callback) => { callbacks.exit = callback; } };
    } },
  });
  const a = terminal.spawnSession(desktopRoot, "same-conversation", "instance-a");
  const b = terminal.spawnSession(desktopRoot, "same-conversation", "instance-b");
  processes[0].data("first-window-output");
  assert.equal(windows.get("instance-a").events.length, 1);
  assert.equal(windows.get("instance-b").events.length, 0);
  assert.equal(terminal.writeToSession(a.session_id, "cross-window", "same-conversation", "instance-b"), false);
  assert.equal(terminal.snapshotSession(a.session_id, 100, "same-conversation", "instance-b"), null);
  assert.equal(terminal.listSessions("same-conversation", 100, "instance-b")[0].session_id, b.session_id);
  const firstWindow = windows.get("instance-a");
  firstWindow.dead = true;
  windows.delete("instance-a");
  await terminal.releaseWindow("instance-a");
  processes[0].data("late-first-window-output");
  assert.equal(firstWindow.events.length, 1);
  assert.equal(terminal.listActiveSessions()[0].session_id, b.session_id);
  await terminal.releaseWindow("instance-b");
  assert.equal(terminal.listActiveSessions().length, 0);
});

function clearActivity(revision, rendererInstanceId) {
  return { revision, rendererInstanceId, runtimeReady: true, activeTurns: [], sideChatStreams: [], pendingPrompts: [],
    uploadingAttachments: [], dirtyEditors: [], backgroundTasks: [], pendingDrafts: [], draftStates: [] };
}

test("updater aggregates every window, binds ACK ownership and fingerprints draft revisions and window topology", async (t) => {
  const profile = temporaryProfile(t), listeners = new Map(), windows = resourceWindows();
  const updater = load("updater.js", { "electron-updater": { autoUpdater: { on: (event, callback) => listeners.set(event, callback), setFeedURL() {} } } }, {
    process: { env: { MINICODE_UPDATE_FEED_URL: "https://updates.example.com/minicode" }, resourcesPath: profile },
    setTimeout: (callback, delay) => delay === 15000 ? 0 : setTimeout(callback, delay),
  });
  const reports = new Map([ ["instance-a", clearActivity(1, "renderer-a")], ["instance-b", clearActivity(1, "renderer-b")] ]);
  const requests = new Map();
  let automaticAck = false;
  for (const [instance, window] of windows) {
    window.webContents.send = (channel, payload) => {
      window.events.push({ channel, payload });
      if (channel === "minicode:update:activity:request") {
        requests.set(instance, payload.requestId);
        if (automaticAck) queueMicrotask(() => updater.updateActivity(instance, { ...reports.get(instance), revision: ++reports.get(instance).revision, requestIds: [payload.requestId] }));
      }
    };
  }
  await updater.init({ app: { isPackaged: true, getVersion: () => "1.0.0", getPath: () => profile },
    getMainWindows: () => Array.from(windows.values()), getWindowRecord: (window) => ({ windowInstanceId: Array.from(windows).find(([, value]) => value === window)[0] }) });
  for (const instance of windows.keys()) updater.registerWindow(instance);
  listeners.get("update-downloaded")({ version: "2.0.0" });
  const requested = updater.preflight();
  let finished = false;
  void requested.then(() => { finished = true; });
  updater.updateActivity("instance-b", { ...clearActivity(1, "renderer-b"), requestIds: [requests.get("instance-a"), requests.get("instance-b")] });
  await new Promise(setImmediate);
  assert.equal(finished, false, "another window cannot acknowledge the primary request");
  updater.updateActivity("instance-a", { ...clearActivity(1, "renderer-a"), requestIds: [requests.get("instance-a")] });
  assert.equal((await requested).allowed, true);
  automaticAck = true;
  reports.get("instance-b").pendingDrafts = ["recovery-write:secondary-1"];
  const blocked = await updater.preflight();
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.checks.find((check) => check.code === "draft.pending").details.count, 1);
  reports.get("instance-b").pendingDrafts = [];
  reports.get("instance-b").draftStates = ["secondary-1:committed:7:conversation-a"];
  const committed = await updater.preflight();
  assert.equal(committed.allowed, true);
  reports.get("instance-b").draftStates = ["secondary-1:committed:8:conversation-a"];
  const changed = await updater.preflight();
  assert.notEqual(changed.fingerprint, committed.fingerprint);
  let installed = false;
  const install = await updater.executeInstallTransaction({ fingerprint: changed.fingerprint, readPreflight: () => updater.preflight(),
    createBackup: async () => { reports.get("instance-b").dirtyEditors = ["hidden-workspace/file.ts"]; return {}; },
    commitInstall: () => { installed = true; } });
  assert.equal(install.reason, "preflight_changed");
  assert.equal(installed, false);
  reports.get("instance-b").dirtyEditors = [];
  const beforeClose = await updater.preflight();
  updater.unregisterWindow("instance-b"); windows.delete("instance-b");
  const afterClose = await updater.preflight();
  assert.equal(afterClose.allowed, true);
  assert.notEqual(afterClose.fingerprint, beforeClose.fingerprint);
  updater.invalidateActivity("instance-a", "activity.renderer_navigation");
  assert.equal(updater.updateActivity("instance-a", { ...clearActivity(100, "renderer-a"), requestIds: [] }).accepted, false);
  reports.set("instance-a", clearActivity(1, "renderer-a-reloaded"));
  assert.equal((await updater.preflight()).allowed, true);
  updater.unregisterWindow("instance-a");
});

test("native editor close uses the captured runtime and instance and reports a failed stop", async () => {
  let complete, request;
  const runtime = { apiBaseUrl: "http://127.0.0.1:8001", runtimeToken: "old-runtime-token", windowOwnerId: "secondary-1", windowInstanceId: "old-instance", desktopLifecycleToken: "main-backend-only-token" };
  const close = releaseEditorWindow(runtime, (url, options) => { request = { url, options }; return new Promise((resolve) => { complete = resolve; }); });
  runtime.apiBaseUrl = "http://127.0.0.1:8002"; runtime.runtimeToken = "new-runtime-token"; runtime.windowInstanceId = "new-instance";
  assert.equal(request.url, "http://127.0.0.1:8001/api/workspace/language/lifecycle");
  assert.equal(request.options.headers["x-minicode-token"], "old-runtime-token");
  assert.equal(request.options.headers["x-minicode-desktop-lifecycle-token"], "main-backend-only-token");
  assert.equal(JSON.parse(request.options.body).window_instance_id, "old-instance");
  complete({ ok: false, status: 503 });
  await assert.rejects(close, /HTTP 503/);
});

test("backend runtime changes publish to each registered window and capture its latest close endpoint", async (t) => {
  const { manager } = windowFixture(t);
  const primary = await manager.createMainWindow(), secondary = await manager.createNewWindow();
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8")
    .match(/function publishBackendRuntimeChange\(previousRuntime, nextRuntime\) \{[\s\S]*?\n\}/)[0];
  const next = { revision: 2, apiBaseUrl: "http://127.0.0.1:8002", wsBaseUrl: "ws://127.0.0.1:8002", runtimeToken: "current-token" };
  const publish = vm.runInNewContext(`${source}\npublishBackendRuntimeChange;`, {
    windowManager: manager,
    getWindowRuntimeConfig: (win) => ({ ...next, windowOwnerId: manager.getWindowRecord(win).windowOwnerId,
      windowInstanceId: manager.getWindowRecord(win).windowInstanceId }),
  });
  publish({ apiBaseUrl: "http://127.0.0.1:8001", wsBaseUrl: "ws://127.0.0.1:8001" }, next);
  for (const win of [primary, secondary]) {
    const event = win.sent.find((message) => message.channel === "minicode:runtime:changed");
    assert.equal(event.payload.apiBaseUrl, next.apiBaseUrl);
    assert.equal(event.payload.windowInstanceId, manager.getWindowRecord(win).windowInstanceId);
    assert.equal(manager.getWindowRecord(win).runtime.runtimeToken, next.runtimeToken);
  }
});


test("fullscreen and real zoom project only to their window owner through the same IPC state", async (t) => {
  const { manager } = windowFixture(t);
  const primary = await manager.createMainWindow(), secondary = await manager.createNewWindow();
  manager.focusMainWindow(primary);
  const handlers = new Map();
  const ipc = load("ipc-handlers.js", { electron: { ipcMain: {
    on: (channel, handler) => handlers.set(channel, handler),
    handle: (channel, handler) => handlers.set(channel, handler),
  } } });
  ipc.init({ getWindowForSender: manager.getWindowForSender, getWindowRecord: manager.getWindowRecord,
    getWindowState: manager.getWindowState });
  ipc.registerIpcHandlers();
  const getState = win => handlers.get("minicode:window:state")({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  const publications = win => win.sent.filter(event => event.channel === "minicode:window:state");
  const primaryBefore = publications(primary).length;
  assert.deepEqual({ ...getState(secondary) }, { isMaximized: false, isFocused: false, isFullScreen: false, zoomFactor: 1 });
  secondary.setFullScreen(true);
  assert.deepEqual({ ...publications(secondary).at(-1).payload }, { isMaximized: false, isFocused: false, isFullScreen: true, zoomFactor: 1 });
  secondary.webContents.setZoomFactor(.8);
  secondary.webContents.emit("zoom-changed", {}, "out");
  assert.deepEqual({ ...publications(secondary).at(-1).payload }, { isMaximized: false, isFocused: false, isFullScreen: true, zoomFactor: .8 });
  assert.deepEqual({ ...getState(secondary) }, { ...publications(secondary).at(-1).payload });
  secondary.setFullScreen(false);
  assert.deepEqual({ ...publications(secondary).at(-1).payload }, { isMaximized: false, isFocused: false, isFullScreen: false, zoomFactor: .8 });
  assert.equal(publications(primary).length, primaryBefore);
  assert.deepEqual({ ...getState(primary) }, { isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 });
  secondary.webContents.setZoomFactor(1.25);
  manager.publishWindowState(secondary);
  assert.deepEqual({ ...publications(secondary).at(-1).payload }, { isMaximized: false, isFocused: false, isFullScreen: false, zoomFactor: 1.25 });
  assert.equal(publications(primary).length, primaryBefore);
});

test("moving a live tab never opens a fallback URL or closes its owner when a window transfer fails", async (t) => {
  const { manager, created, closed } = windowFixture(t);
  const primary = await manager.createMainWindow();
  const sender = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  const request = { viewId: "web-1", conversationId: "source", url: "https://example.org/app", requireTransfer: true };
  const handlers = new Map(), dispatched = [];
  const ipc = load("ipc-handlers.js", { electron: { ipcMain: {
    on: (channel, handler) => handlers.set(channel, handler),
    handle: (channel, handler) => handlers.set(channel, handler),
  } } });
  let result = "stale";
  ipc.init({
    getWindowForSender: manager.getWindowForSender,
    getWindowRecord: manager.getWindowRecord,
    getWindowByInstanceId: manager.getWindowByInstanceId,
    getMainWindows: manager.getMainWindows,
    createNewWindow: manager.createNewWindow,
    focusMainWindow: manager.focusMainWindow,
    dispatchDeepLink: (target, win) => { dispatched.push([target, win]); },
    embeddedBrowserManager: {
      getTransferableViewInfo: ({ id }) => id === request.viewId
        ? { id, conversationId: request.conversationId, liveUrl: request.url, awaitingHandoff: result === "busy" }
        : null,
      transferViewToWindow: ({ id }) => {
        if (result === "destroyed") throw new Error("Guest closed during transfer");
        return result === "ok" ? { id, awaitingHandoff: true } : null;
      },
    },
  });
  ipc.registerIpcHandlers();
  const detach = (patch = {}) => handlers.get("minicode:window:detachTarget")(sender(primary), { kind: "browser", ...request, ...patch });
  for (const patch of [{ viewId: undefined }, { viewId: "gone" }, { conversationId: "different" }, { url: request.url + "?changed" }]) {
    await assert.rejects(detach(patch), /no longer available/);
  }
  result = "busy";
  await assert.rejects(detach(), /no longer available/);
  assert.equal(created.length, 1);
  for (result of ["stale", "destroyed"]) {
    await assert.rejects(detach(), /Unable to move/);
    assert.equal(created.at(-1).deferShow, true);
    assert.equal(closed.at(-1).windowInstanceId, created.at(-1).windowInstanceId);
    assert.equal(manager.getMainWindows().length, 1);
    assert.equal(dispatched.length, 0);
    assert.equal(primary.isDestroyed(), false);
  }
  result = "ok";
  const moved = await detach();
  assert.equal(moved.transferred, true);
  const receiver = manager.getWindowByInstanceId(moved.windowInstanceId);
  assert.equal(dispatched[0][1], receiver);
  const restore = () => handlers.get("minicode:window:restoreDetachedTarget")(sender(receiver), { ...request, closeWindow: true });
  for (result of ["stale", "destroyed", "busy"]) {
    assert.equal((await restore()).restored, false);
    assert.equal(receiver.isDestroyed(), false);
    assert.equal(primary.isDestroyed(), false);
    assert.equal(dispatched.length, 1);
  }
  primary.destroy();
  result = "stale";
  assert.equal((await restore()).restored, false);
  assert.equal(manager.getMainWindows().length, 1);
  assert.equal(receiver.isDestroyed(), false);
  result = "ok";
  assert.equal((await restore()).transferred, true);
  assert.equal(receiver.isDestroyed(), true);
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[1][0].viewId, request.viewId);
});

test("DESKTOP-03 & W9FDR-05: detachTarget preserves initialWorkspaceRoot, remote POSIX/URI paths, detached mode, per-window deep links, and focusSource/restoreDetachedTarget", async (t) => {
  const { manager } = windowFixture(t);
  const primary = await manager.createMainWindow();
  const primaryRecord = manager.getWindowRecord(primary);
  const handlers = new Map();
  const dispatched = [];
  const transfers = [];
  const ipc = load("ipc-handlers.js", { electron: { ipcMain: {
    on: (channel, handler) => handlers.set(channel, handler),
    handle: (channel, handler) => handlers.set(channel, handler),
  } } });
  ipc.init({
    getWindowForSender: manager.getWindowForSender,
    getWindowRecord: manager.getWindowRecord,
    getWindowByInstanceId: manager.getWindowByInstanceId,
    getMainWindows: manager.getMainWindows,
    createNewWindow: manager.createNewWindow,
    focusMainWindow: manager.focusMainWindow,
    focusSourceWindow: manager.focusSourceWindow,
    dispatchDeepLink: (target, win) => {
      dispatched.push({ target, windowInstanceId: manager.getWindowRecord(win)?.windowInstanceId });
      return true;
    },
    embeddedBrowserManager: {
      findTransferableViewForUrl: ({ windowInstanceId, url }) => (
        windowInstanceId === primaryRecord.windowInstanceId && url === "https://example.org/app"
          ? { id: "tab-auto-1", url }
          : null
      ),
      transferViewToWindow: (req) => {
        transfers.push(req);
        return { id: req.id, url: "https://example.org/app", awaitingHandoff: true };
      },
    },
  });
  ipc.registerIpcHandlers();
  const sender = { sender: primary.webContents, senderFrame: primary.webContents.mainFrame };

  // 1) Non-popout detached window preserves initialWorkspaceRoot, detached metadata & remote URI without host path.resolve mangling
  const sshFile = await handlers.get("minicode:window:detachTarget")(sender, {
    kind: "file",
    path: "ssh://devbox/home/alice/repo/src/index.ts",
    workspaceRoot: "ssh://devbox/home/alice/repo",
  });
  assert.equal(sshFile.detached, true);
  assert.equal(sshFile.sourceWindowInstanceId, primaryRecord.windowInstanceId);
  const sshWin = manager.getWindowByInstanceId(sshFile.windowInstanceId);
  const sshRecord = manager.getWindowRecord(sshWin);
  assert.equal(sshRecord.detached, true);
  assert.equal(sshRecord.initialNavigation.detached, true);
  assert.equal(sshRecord.initialNavigation.workspaceRoot, "ssh://devbox/home/alice/repo");
  assert.ok(sshWin.options.webPreferences.additionalArguments.includes("--minicode-window-mode=detached"));
  assert.deepEqual({ ...dispatched.at(-1).target }, {
    kind: "file",
    path: "ssh://devbox/home/alice/repo/src/index.ts",
    isRemote: true,
  });

  // 2) WSL URI & remote POSIX paths are never mangled by host path.resolve
  const wslFile = await handlers.get("minicode:window:detachTarget")(sender, {
    kind: "file",
    path: "wsl://Ubuntu/home/dev/project/main.py",
    workspaceRoot: "/home/dev/project",
  });
  assert.deepEqual({ ...dispatched.at(-1).target }, {
    kind: "file",
    path: "wsl://Ubuntu/home/dev/project/main.py",
    isRemote: true,
  });
  const remotePosix = await handlers.get("minicode:window:detachTarget")(sender, {
    kind: "file",
    path: "/home/dev/./nested/../app.rs",
    isRemote: true,
    remotePlatform: "linux",
    workspaceRoot: "/home/dev",
  });
  assert.deepEqual({ ...dispatched.at(-1).target }, {
    kind: "file",
    path: "/home/dev/app.rs",
    isRemote: true,
  });
  assert.notEqual(wslFile.windowInstanceId, remotePosix.windowInstanceId);

  // 3) Browser detach auto-discovers matching active view when viewId is omitted and transfers it losslessly
  const browserDetached = await handlers.get("minicode:window:detachTarget")(sender, {
    kind: "browser",
    url: "https://example.org/app",
    workspaceRoot: "/tmp/ws",
  });
  assert.equal(browserDetached.transferred, true);
  assert.equal(browserDetached.viewId, "tab-auto-1");
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].fromWindowInstanceId, primaryRecord.windowInstanceId);
  assert.equal(transfers[0].toWindowInstanceId, browserDetached.windowInstanceId);
  assert.deepEqual({ ...dispatched.at(-1).target }, {
    kind: "browser",
    url: "https://example.org/app",
    viewId: "tab-auto-1",
  });

  // 4) focusSource and restoreDetachedTarget return focus and transfer the browser view back to source
  const browserWin = manager.getWindowByInstanceId(browserDetached.windowInstanceId);
  const detachedSender = { sender: browserWin.webContents, senderFrame: browserWin.webContents.mainFrame };
  assert.equal(browserWin.options.titleBarStyle, process.platform === "darwin" ? "hiddenInset" : "hidden");
  if (process.platform === "darwin") {
    assert.equal(browserWin.options.titleBarOverlay, true);
    assert.deepEqual({ ...browserWin.options.trafficLightPosition }, { x: 16, y: 15 });
  } else {
    assert.equal(browserWin.options.titleBarOverlay.height, 36);
  }
  browserWin.webContents.setZoomFactor(1.25);
  browserWin.webContents.emit("zoom-changed", {}, "in");
  if (process.platform === "darwin") assert.deepEqual({ ...browserWin.windowButtonPosition }, { x: 16, y: 15 });
  else assert.equal(browserWin.titleBarOverlay.height, 45);
  let pinned = false;
  browserWin.isAlwaysOnTop = () => pinned;
  browserWin.setAlwaysOnTop = (next) => { pinned = next; };
  const setPinned = handlers.get("minicode:window:setAlwaysOnTop");
  assert.equal(manager.getWindowState(browserWin).isAlwaysOnTop, false);
  assert.equal(setPinned(detachedSender, true), true);
  assert.equal(manager.getWindowState(browserWin).isAlwaysOnTop, true);
  assert.equal(manager.getWindowState(primary).isAlwaysOnTop, undefined);
  assert.equal(setPinned(detachedSender, false), false);
  assert.equal(manager.getWindowState(browserWin).isAlwaysOnTop, false);
  assert.equal(handlers.get("minicode:window:focusSource")(detachedSender), true);
  assert.equal(manager.getFocusedMainWindow(), primary);

  const restored = await handlers.get("minicode:window:restoreDetachedTarget")(detachedSender, {
    viewId: "tab-auto-1",
    url: "https://example.org/app",
    closeWindow: true,
  });
  assert.equal(restored.restored, true);
  assert.equal(restored.transferred, true);
  assert.equal(restored.targetWindowInstanceId, primaryRecord.windowInstanceId);
  assert.equal(transfers.length, 2);
  assert.equal(transfers[1].toWindowInstanceId, primaryRecord.windowInstanceId);
  assert.equal(browserWin.isDestroyed(), true);
});

test("detached browser comments can be claimed once by the exact source while the document is still active", async (t) => {
  const { manager } = windowFixture(t);
  const source = await manager.createMainWindow();
  const sourceId = manager.getWindowRecord(source).windowInstanceId;
  const other = await manager.createNewWindow();
  const detached = await manager.createNewWindow({
    detached: true, detachedKind: "browser", sourceWindowInstanceId: sourceId,
  });
  const handlers = new Map();
  let deadline;
  const ipc = load("ipc-handlers.js", {
    electron: { ipcMain: {
      on: (key, fn) => handlers.set(key, fn),
      handle: (key, fn) => handlers.set(key, fn),
    } },
  }, {
    setTimeout: (fn, ms) => { assert.equal(ms, 5000); deadline = fn; },
    clearTimeout() {},
  });
  const url = "https://example.org/app";
  const target = { id: "tab-1", conversationId: "owner", expectedUrl: url };
  const comment = { id: "note", text: "source only", url, previewDataUrl: "private image" };
  let active = true;
  let transferredFrom = sourceId;
  let mode = "send";
  let focuses = 0;
  ipc.init({
    getWindowForSender: manager.getWindowForSender, getWindowRecord: manager.getWindowRecord,
    getWindowByInstanceId: manager.getWindowByInstanceId, focusMainWindow: win => { focuses++; manager.focusMainWindow(win); },
    getRemoteDesktop: () => ({ invokes: () => false }),
    embeddedBrowserManager: {
      commentOverlay: (request, forward, ownsDetachedPage) => {
        if (request.action === "remove-linked") return ownsDetachedPage(detached);
        if (!forward) return { local: true };
        assert.equal(request.window_instance_id, manager.getWindowRecord(detached).windowInstanceId);
        return forward({ ...target, comment, mode, transferredFrom, active: () => active });
      },
    },
  });
  ipc.registerIpcHandlers();
  const call = (win, payload) => handlers.get("minicode:embeddedBrowser:commentOverlay")(
    { sender: win.webContents, senderFrame: win.webContents.mainFrame }, payload);
  const submit = () => call(detached, { ...target, action: "submit-direct", window_instance_id: "forged" });
  const claim = () => {
    const { channel, payload } = source.sent.at(-1);
    assert.equal(channel, "minicode:embeddedBrowser:event");
    assert.equal(payload.type, "comment-overlay-direct-submit");
    assert.equal(payload.comment, undefined);
    assert.equal(payload.url, url);
    assert.ok(payload.commentTransferId);
    return { ...target, action: "claim-submission", transferId: payload.commentTransferId };
  };

  assert.equal(call(source, { action: "submit-direct", sourceWindowInstanceId: sourceId }).local, true);
  const unlink = { ...target, action: "remove-linked", window_instance_id: sourceId };
  assert.equal(call(source, unlink), true);
  assert.equal(call(other, unlink), false);
  assert.equal(call(detached, unlink), false);
  manager.getWindowRecord(detached).unloadIntent = "close";
  assert.equal(call(source, unlink), false);
  manager.getWindowRecord(detached).unloadIntent = null;
  const first = submit();
  const request = claim();
  assert.equal(call(other, request).ok, false);
  assert.equal(call(detached, request).ok, false);
  assert.equal(call(source, { ...request, conversationId: "elsewhere" }).ok, false);
  assert.equal(call(source, { ...request, id: "tab-2" }).ok, false);
  assert.equal(call(source, { ...request, expectedUrl: "https://other.example/" }).ok, false);
  const accepted = call(source, request);
  assert.equal(accepted.mode, "send");
  assert.equal(accepted.comment.text, comment.text);
  assert.equal(accepted.comment.previewDataUrl, null);
  assert.equal(await first, true);
  assert.equal(call(source, request).ok, false);
  assert.equal(focuses, 1);
  for (mode of ["sync", "remove"]) {
    const passive = submit();
    const ticket = claim();
    assert.equal(call(other, ticket).ok, false);
    assert.equal(call(source, ticket).mode, mode);
    assert.equal(await passive, true);
    assert.equal(focuses, 1, "passive batch edits must not call focusMainWindow");
  }
  mode = "send";

  const stale = submit();
  active = false;
  assert.equal(call(source, claim()).ok, false);
  assert.equal(await stale, false);
  active = true;
  const declined = submit();
  assert.equal(call(source, { ...claim(), decline: true }).ok, false);
  assert.equal(await declined, false);
  const timeout = submit();
  const expired = claim();
  deadline();
  assert.equal(await timeout, false);
  assert.equal(call(source, expired).ok, false);

  transferredFrom = "different-source";
  assert.equal(await submit(), false);
  transferredFrom = sourceId;
  manager.getWindowRecord(source).remoteHostId = "remote";
  assert.equal(call(source, unlink), false);
  assert.equal(await submit(), false);
  manager.getWindowRecord(source).remoteHostId = null;
  const pending = submit();
  source.destroy();
  assert.equal(await pending, false);
  assert.equal(await submit(), false);
  assert.equal(other.sent.some(({ payload }) => payload?.commentTransferId), false);
});

test("W10DW7-02: restoreDetachedTarget and focusSourceWindow reject non-detached callers, isolate remoteHostId, validate browser URLs before transfer, and normalize remote paths", async (t) => {
  const { manager } = windowFixture(t);
  const dispatched = [];
  const transfers = [];
  const createWindowCalls = [];
  const primaryLocal = await manager.createMainWindow();
  const remoteRuntime = { remoteHost: { id: "ssh-prod", platform: "linux" } };
  const otherRemoteWin = await manager.createNewWindow({ remoteHostId: "ssh-other", runtime: { remoteHost: { id: "ssh-other", platform: "linux" } } });
  const remoteSource = await manager.createNewWindow({ remoteHostId: "ssh-prod", runtime: remoteRuntime });
  const remoteDetached = await manager.createNewWindow({
    detached: true,
    detachedKind: "file",
    sourceWindowInstanceId: manager.getWindowRecord(remoteSource).windowInstanceId,
    remoteHostId: "ssh-prod",
    runtime: remoteRuntime,
  });
  const localDetached = await manager.createNewWindow({
    detached: true,
    detachedKind: "browser",
    sourceWindowInstanceId: manager.getWindowRecord(primaryLocal).windowInstanceId,
  });

  const handlers = new Map();
  const ipc = load("ipc-handlers.js", {
    electron: {
      ipcMain: {
        on: (ch, fn) => handlers.set(ch, fn),
        handle: (ch, fn) => handlers.set(ch, fn),
      },
    },
  });
  ipc.init({
    getWindowForSender: manager.getWindowForSender,
    getWindowRecord: manager.getWindowRecord,
    getWindowByInstanceId: manager.getWindowByInstanceId,
    getMainWindows: manager.getMainWindows,
    focusMainWindow: manager.focusMainWindow,
    focusSourceWindow: manager.focusSourceWindow,
    getRemoteDesktop: () => ({ invokes: () => false }),
    createNewWindow: async (opts) => {
      createWindowCalls.push(opts);
      return manager.createNewWindow(opts);
    },
    dispatchDeepLink: (target, win) => dispatched.push({ target, win }),
    embeddedBrowserManager: {
      getTransferableViewInfo: ({ id }) => (id === "tab-detached-1"
        ? { id, conversationId: "conv-1", url: "https://trusted.example/app", liveUrl: "https://trusted.example/app" }
        : null),
      transferViewToWindow: (req) => {
        transfers.push(req);
        return { id: req.id };
      },
    },
  });
  ipc.registerIpcHandlers();

  const localPrimarySender = { sender: primaryLocal.webContents, senderFrame: primaryLocal.webContents.mainFrame };
  const localDetachedSender = { sender: localDetached.webContents, senderFrame: localDetached.webContents.mainFrame };
  const remoteDetachedSender = { sender: remoteDetached.webContents, senderFrame: remoteDetached.webContents.mainFrame };

  // 1) Non-detached primary window is rejected from restoreDetachedTarget & focusSource returns false
  await assert.rejects(
    handlers.get("minicode:window:restoreDetachedTarget")(localPrimarySender, { url: "https://trusted.example/app" }),
    /detached window/i,
  );
  assert.equal(handlers.get("minicode:window:focusSource")(localPrimarySender), false);

  // 2) Malicious URL with credentials or mismatched URL rejects BEFORE calling transferViewToWindow (zero orphan view)
  await assert.rejects(
    handlers.get("minicode:window:restoreDetachedTarget")(localDetachedSender, {
      viewId: "tab-detached-1",
      url: "https://user:pass@evil.example/steal",
    }),
    /valid HTTP\(S\) URL without credentials/i,
  );
  await assert.rejects(
    handlers.get("minicode:window:restoreDetachedTarget")(localDetachedSender, {
      viewId: "tab-detached-1",
      url: "https://spoofed.example/other",
    }),
    /does not match/i,
  );
  assert.equal(transfers.length, 0, "failed URL validation must NEVER transfer view and leak an orphan WebContentsView");

  // 3) Remote detached window isolates remoteHostId when source window closes (never falls back to local or other remote host)
  remoteSource.close();
  assert.equal(manager.focusSourceWindow(remoteDetached), null, "focusSourceWindow must not jump to local or different remote host");
  const restoredRemote = await handlers.get("minicode:window:restoreDetachedTarget")(remoteDetachedSender, {
    path: "/srv/remote/./project/../index.ts",
  });
  assert.equal(restoredRemote.restored, true);
  assert.notEqual(restoredRemote.targetWindowInstanceId, manager.getWindowRecord(primaryLocal).windowInstanceId);
  assert.notEqual(restoredRemote.targetWindowInstanceId, manager.getWindowRecord(otherRemoteWin).windowInstanceId);
  assert.equal(createWindowCalls.length, 1);
  assert.equal(createWindowCalls[0].remoteHostId, "ssh-prod");
  assert.equal(createWindowCalls[0].runtime, remoteRuntime);
  assert.deepEqual({ ...dispatched.at(-1).target }, {
    kind: "file",
    path: "/srv/remote/index.ts",
    isRemote: true,
  });
});

test("start screen preference opens a fresh chat route instead of restoring the last conversation", async (t) => {
  const preferences = require("../../preferences");
  const profile = temporaryProfile(t);
  preferences.init(path.join(profile, "preferences.json"));
  preferences.setPreferences({ startScreen: "chat" });
  const { manager } = windowFixture(t);
  const fresh = await manager.createMainWindow();
  const freshNavigation = manager.getWindowRecord(fresh).initialNavigation;
  assert.equal(freshNavigation.conversationId, null);
  assert.deepEqual(Object.keys(freshNavigation), ["conversationId"]);

  preferences.init(path.join(profile, "last.json"));
  const { manager: restoreManager } = windowFixture(t);
  const restored = await restoreManager.createMainWindow();
  assert.equal(restoreManager.getWindowRecord(restored).initialNavigation, null);
});
