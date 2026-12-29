"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");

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

test("minicode:window:close forwards validated keyboard close source instead of forcing button", async () => {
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
          app: { getPath: () => os.tmpdir(), isPackaged: false, getVersion: () => "0.0.0" },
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
