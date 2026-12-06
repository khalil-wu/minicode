"use strict";

// Run from the repository root with Node. Reads only product/reference source;
// all application filesystem, window, PTY, transport and timer dependencies are fixtures.
// This is an audit reproduction, not an end-to-end Electron test.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const repo = path.resolve(__dirname, "../../../..");
const referenceAsar = "/Applications/ChatGPT.app/Contents/Resources/app.asar";
const referenceEntry = ".vite/build/early-bootstrap-916-a10132c76362bf99.js";
const hashes = {};
const sha256 = value => crypto.createHash("sha256").update(value).digest("hex");

function source(relative) {
  const text = fs.readFileSync(path.join(repo, relative), "utf8");
  hashes[relative] = sha256(text);
  return text;
}
function readAsarEntry(archive, entry) {
  const fd = fs.openSync(archive, "r");
  try {
    const header = Buffer.alloc(16);
    fs.readSync(fd, header, 0, 16, 0);
    const json = Buffer.alloc(header.readUInt32LE(12));
    fs.readSync(fd, json, 0, json.length, 16);
    let node = JSON.parse(json.toString());
    for (const part of entry.split("/")) node = node.files[part];
    const data = Buffer.alloc(node.size);
    fs.readSync(fd, data, 0, data.length, 8 + header.readUInt32LE(4) + Number(node.offset));
    return data.toString();
  } finally { fs.closeSync(fd); }
}
const reference = readAsarEntry(referenceAsar, referenceEntry);
hashes[referenceEntry] = sha256(reference);
const processFixture = {
  platform: "darwin", cwd: () => "/audit/worktree", env: {},
};
const fakeTimer = () => ({ unref() {} });
function load(relative, dependencies, globals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(source(relative), {
    module, exports: module.exports, process: processFixture,
    Buffer, URL, TextDecoder, setTimeout: fakeTimer, clearTimeout() {},
    setInterval: fakeTimer, clearInterval() {},
    require(name) {
      if (!Object.hasOwn(dependencies, name)) throw new Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    }, ...globals,
  }, { filename: relative });
  return module.exports;
}

class MemoryWindow extends EventEmitter {
  constructor() {
    super();
    this.destroyed = false; this.hidden = false; this.fullScreen = false;
    this.webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {}, send() {}, isDestroyed: () => this.destroyed,
      getZoomFactor: () => 1,
    });
  }
  close() {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    this.emit("close", event); this.closePrevented = event.defaultPrevented;
    if (!event.defaultPrevented) { this.destroyed = true; this.emit("closed"); }
  }
  isDestroyed() { return this.destroyed; }
  hide() { this.hidden = true; }
  isFullScreen() { return this.fullScreen; }
  setFullScreen(value) { this.fullScreen = value; if (!value) this.emit("leave-full-screen"); }
  isMaximized() { return false; }
  getBounds() { return { x: 0, y: 0, width: 1280, height: 820 }; }
  getNormalBounds() { return this.getBounds(); }
  async loadURL() {}
  async loadFile() {}
}
async function desk004() {
  let closedCallbacks = 0, persistedGeometry = 0;
  const electron = { BrowserWindow: MemoryWindow, shell: {}, dialog: {},
    nativeTheme: { shouldUseDarkColors: true },
    app: { getPath: () => "/audit/user-data", getLocale: () => "en-US", isPackaged: false } };
  const manager = load("desktop/window-manager.js", {
    "node:fs": { existsSync: () => false }, "node:path": path, "node:crypto": crypto,
    electron, "./preferences": { getPreferences: () => ({}), needsCloseConfirmation: () => false },
    "./utils": { atomicWriteTextSync() { persistedGeometry++; } },
  });
  manager.init({ frontendDevUrl: "http://fixture.invalid", onMainWindowClosed() { closedCallbacks++; } });
  const win = await manager.createNewWindow(); win.close();
  const local = { closePrevented: win.closePrevented, hidden: win.hidden,
    destroyed: win.destroyed, registered: manager.getMainWindows().length, closedCallbacks, persistedGeometry };
  const start = reference.indexOf('i&&O.on("close",e=>{');
  const end = reference.indexOf(');let q=()=>', start);
  assert(start >= 0 && end > start);
  const listener = reference.slice(start + 'i&&O.on("close",'.length, end);
  const original = [false, true].map(fullScreen => {
    const memory = new MemoryWindow(); memory.fullScreen = fullScreen;
    const owner = { isAppQuitting: false, isMainWindow: () => true,
      windowCloseConfirmation: { shouldPreventClose: () => false },
      persistPrimaryWindowBounds() {}, getPrimaryWindows: () => [memory], options: {} };
    const factory = vm.runInNewContext(`(function(){return (${listener})})`,
      { O: memory, process: processFixture });
    memory.on("close", factory.call(owner)); memory.close();
    return { initiallyFullScreen: fullScreen, closePrevented: memory.closePrevented,
      hidden: memory.hidden, destroyed: memory.destroyed, fullScreen: memory.fullScreen };
  });
  assert.equal(local.destroyed, true);
  assert(original.every(item => item.closePrevented && item.hidden && !item.destroyed));
  return { local, original };
}

async function desk005() {
  const inherited = { PATH: "/base/bin", VIRTUAL_ENV: "/previous/venv", REMOVE_AFTER_SETUP: "old" };
  const environmentDelta = { set: { PATH: "/audit/worktree/.venv/bin:/base/bin",
    VIRTUAL_ENV: "/audit/worktree/.venv" }, exclude: ["REMOVE_AFTER_SETUP"] };
  const fixtureProcess = { ...processFixture, env: inherited };
  const utils = load("desktop/utils.js", {
    "node:fs": {}, "node:net": {}, "node:path": path, "node:crypto": crypto,
    "node:util": { TextDecoder }, electron: { app: {} }, "write-file-atomic": {},
  }, { process: fixtureProcess });
  let spawned;
  const manager = load("desktop/pty-manager.js", {
    "node:fs": {}, "node:path": path,
    "./preferences": { resolveTerminalShell: () => ({ executable: "/fixture/shell", args: ["-l"] }) },
  }, { process: fixtureProcess });
  manager.init({ sanitizedPtyEnv: utils.sanitizedPtyEnv, assertTrustedPath: value => value,
    getWindowByInstanceId: () => ({ isDestroyed: () => false }),
    pty: { spawn(_shell, _args, options) {
      spawned = options; return { pid: 42, onData() {}, onExit() {} };
    } } });
  manager.spawnSession("/audit/worktree", "audit-conversation", "audit-window");
  const start = reference.indexOf("async buildTerminalEnv(");
  const end = reference.indexOf("}isLocalTerminalSession", start) + 1;
  assert(start >= 0 && end > start);
  const originalManager = vm.runInNewContext(`({${reference.slice(start, end)}})`, {
    process: fixtureProcess, eRx: "xterm-256color", ty: { IHi: value => value },
  });
  originalManager.isLocalTerminalSession = () => true;
  originalManager.getWorktreeShellEnvironmentForCwd = async () => environmentDelta;
  const original = await originalManager.buildTerminalEnv("/audit/worktree", null, {});
  const select = env => ({ PATH: env.PATH, VIRTUAL_ENV: env.VIRTUAL_ENV,
    REMOVE_AFTER_SETUP: env.REMOVE_AFTER_SETUP ?? null });
  assert.equal(spawned.env.PATH, inherited.PATH);
  assert.equal(original.PATH, environmentDelta.set.PATH);
  assert.equal(Object.hasOwn(original, "REMOVE_AFTER_SETUP"), false);
  return { inherited, environmentDelta, local: select(spawned.env), original: select(original) };
}

async function desk006() {
  const queue = [], scheduledDelays = [];
  let transportFailures = 0;
  class MemoryRemoteHosts {
    constructor() { this.catalog = [{ id: "fixture-host" }]; this.hosts = new Map(); }
    list() { return []; }
    async connect() { transportFailures++; const error = new Error("fixture refused"); error.code = "ECONNREFUSED"; throw error; }
  }
  const { RemoteDesktop } = load("desktop/remote-desktop.js", {
    "./remote-host": { RemoteHosts: MemoryRemoteHosts, isSshAuthenticationError: () => false,
      isRemoteLoginRequiredError: () => false, validateRemoteProjectPath: value => value },
    "./window-lifecycle": { releaseEditorWindow() {} },
  }, { setTimeout(callback, delay) {
    const timer = { callback, cancelled: false, unref() {} }; queue.push(timer); scheduledDelays.push(delay); return timer;
  }, clearTimeout(timer) { timer.cancelled = true; } });
  const manager = new RemoteDesktop({ userData: "/audit/user-data", bridgeEndpoint: "fixture",
    windowManager: { getMainWindows: () => [] }, browserBridge: {}, maxReconnectAttempts: 3 });
  manager.scheduleReconnect("fixture-host");
  for (let count = 0; count < 5; count++) {
    const timer = queue.shift(); assert(timer && !timer.cancelled); timer.callback();
    for (let microtask = 0; microtask < 12; microtask++) await Promise.resolve();
  }
  const state = manager.reconnectStates.get("fixture-host");
  assert.equal(transportFailures, 5);
  assert(scheduledDelays.every(delay => delay === 1000));
  assert.equal(state.attempts, 1);
  return { transportFailures, scheduledDelays, configuredMaxRetries: 3,
    nextAttempt: state.attempts, stillScheduled: Boolean(state.timer) };
}

(async () => {
  const result = { scope: "Source modules + memory fixtures only; no real windows, shell, SSH, network or user-data reads",
    DESK004: await desk004(), DESK005: await desk005(), DESK006: await desk006(), hashes };
  console.log(JSON.stringify(result, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
