"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const preferences = require("../../preferences");

function profile(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-sidebar-host-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "preferences.json");
  preferences.init(file);
  return file;
}

test("sidebar width imports legacy once, preserves fractions and shares the durable host value", t => {
  const file = profile(t);
  assert.equal(preferences.initializeSidebarWidth().width, 260);
  assert.equal(fs.existsSync(file), false);
  assert.equal(preferences.initializeSidebarWidth(373.75).width, 373.75);
  assert.equal(preferences.initializeSidebarWidth(315).width, 373.75);
  preferences.setPreferences({ sidebarWidth: 391.25, confirmBeforeClose: "never" });
  preferences.init(file);
  assert.equal(preferences.initializeSidebarWidth(373.75).width, 391.25);
  assert.equal(preferences.getPreferences().confirmBeforeClose, "never");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).sidebarWidth, 391.25);
});

test("sidebar geometry accepts only expanded finite widths and normalizes legacy bounds", t => {
  const file = profile(t);
  assert.equal(preferences.initializeSidebarWidth(0).width, 260);
  assert.equal(preferences.initializeSidebarWidth(NaN).width, 260);
  assert.equal(fs.existsSync(file), false);
  assert.equal(preferences.initializeSidebarWidth(190).width, 240);
  const before = fs.readFileSync(file, "utf8");
  for (const value of [0, 239, 521, NaN, Infinity, "340", null]) {
    assert.throws(() => preferences.setPreferences({ sidebarWidth: value }), /Unsupported desktop preference/);
  }
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("a saved 275px preference survives the new default and a restart", t => {
  const file = profile(t);
  preferences.setPreferences({ sidebarWidth: 275 });
  preferences.init(file);
  assert.equal(preferences.initializeSidebarWidth(260).width, 275);
});

test("the real preload and IPC initialize width before rendering and report failed migration", t => {
  const file = profile(t);
  const handlers = new Map(), logs = [];
  const window = { isDestroyed: () => false, webContents: { mainFrame: {}, getURL: () => "file:///MiniCode/index.html" } };
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module, process, __dirname: desktopRoot, Buffer, URL, console, setTimeout, clearTimeout,
    require: name => name === "electron" ? { ipcMain: {
      on: (name, fn) => handlers.set(name, fn), handle: (name, fn) => handlers.set(name, fn),
    } } : requireDesktop(name),
  });
  module.exports.init({ desktopPreferences: preferences, getWindowForSender: () => window, getWindowRecord: () => ({}), appendDesktopLog: message => logs.push(message) });
  module.exports.registerIpcHandlers();
  let exposed;
  const electron = {
    ipcRenderer: { on() {}, sendSync(channel, ...args) {
      if (channel === "minicode:runtime:get") return { apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000" };
      handlers.get(channel)(event, ...args);
      return event.returnValue;
    } },
    contextBridge: { exposeInMainWorld: (_key, value) => { exposed = value; } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: name => name === "electron" ? electron : requireDesktop(name),
    process: { ...process, contextIsolated: true, argv: [], env: {} }, console, Buffer, URL, setTimeout, clearTimeout,
  });
  t.mock.method(fs, "renameSync", () => { throw new Error("Sidebar preference disk failure"); });
  assert.deepEqual(exposed.desktop.preferences.initializeSidebarWidth(333.75), { width: 333.75, error: "Sidebar preference disk failure" });
  assert.match(logs.at(-1), /Sidebar preference disk failure/);
  assert.equal(preferences.getPreferences().sidebarWidth, undefined);
  t.mock.restoreAll();
  assert.equal(exposed.desktop.preferences.initializeSidebarWidth(333.75).width, 333.75);
  preferences.init(file);
  assert.equal(exposed.desktop.preferences.initializeSidebarWidth(490).width, 333.75);
  const foreignEvent = { ...event, senderFrame: {} };
  assert.doesNotThrow(() => handlers.get("minicode:preferences:initializeSidebarWidth")(foreignEvent, 340));
  assert.equal(foreignEvent.returnValue, null);
});
