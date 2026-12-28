"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadAppearance() {
  const sent = [];
  const nativeTheme = {
    themeSource: "system",
    shouldUseDarkColors: false,
    on() {},
    off() {},
  };
  const makeWindow = (id) => ({
    id,
    bounds: { width: 1200, height: 800 },
    isFocused: () => true,
    getBounds() { return this.bounds; },
    on() {},
    once() {},
    setBackgroundColor(value) { this.background = value; },
    setBackgroundMaterial(value) { this.material = value; },
    setVibrancy(value) { this.vibrancy = value; },
    webContents: { send: (channel, state) => sent.push({ id, channel, state }) },
  });
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "window-appearance.js"), "utf8"), {
    module: moduleBox,
    require(name) {
      if (name === "node:os") return { release: () => "0.0.0" };
      if (name === "electron") {
        return {
          app: { getGPUFeatureStatus: () => ({ gpu_compositing: "disabled" }) },
          nativeTheme,
          screen: { getDisplayMatching: () => ({ scaleFactor: 1 }) },
        };
      }
      return requireDesktop(name);
    },
    process: { platform: "linux", env: {} },
    console,
  });
  return { appearance: moduleBox.exports, nativeTheme, sent, makeWindow };
}

test("an explicit theme drives the native frame and system restores it", () => {
  const box = loadAppearance();
  const windowA = box.makeWindow("A");
  box.appearance.set(windowA, { themeMode: "system", opaqueWindows: false });
  assert.equal(box.appearance.get(windowA).theme, "light");
  assert.equal(box.nativeTheme.themeSource, "system");
  // The Mica backdrop, title bar and native menus only follow nativeTheme, so
  // an explicit app theme must reach it.
  box.appearance.set(windowA, { themeMode: "dark", opaqueWindows: false });
  assert.equal(box.nativeTheme.themeSource, "dark");
  assert.equal(box.appearance.get(windowA).theme, "dark");
  box.appearance.set(windowA, { themeMode: "system", opaqueWindows: false });
  assert.equal(box.nativeTheme.themeSource, "system");
});

test("W8DT1-10: window-appearance emits systemThemeVariantUpdated and preload pre-injects first-paint dataset + bridges startup/power/PiP/screenshot APIs", async () => {
  const box = loadAppearance();
  const windowA = box.makeWindow("A");
  box.appearance.set(windowA, { themeMode: "dark", opaqueWindows: true });
  const initial = box.appearance.getInitialAppearanceSnapshot(windowA, { themeMode: "dark", opaqueWindows: true, reducedMotion: true });
  assert.equal(initial.theme, "dark");
  assert.equal(initial.systemThemeVariant, "light");
  assert.equal(initial.opaque, true);
  assert.equal(initial.reducedMotionPreference, true);
  assert.ok(box.sent.some(m => m.channel === "minicode:window:systemThemeVariantUpdated" && m.state.theme === "dark"));

  // Run preload.js in sandboxed VM with synthetic document.documentElement
  const listeners = new Map();
  const invokes = [];
  let exposed = null;
  const docEl = { dataset: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require(name) {
      assert.equal(name, "electron");
      return {
        ipcRenderer: {
          sendSync(channel) {
            if (channel === "minicode:runtime:get") {
              return { apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000", runtimeToken: "tok" };
            }
            if (channel === "minicode:window:initialAppearance") {
              return {
                theme: "dark",
                systemThemeVariant: "dark",
                opaque: true,
                opaqueWindowSurfaceEnabled: true,
                supportsTranslucency: false,
                reducedMotionPreference: true,
                platform: "darwin",
                arch: "x64",
              };
            }
            return null;
          },
          on(channel, fn) { listeners.set(channel, fn); },
          removeListener(channel) { listeners.delete(channel); },
          invoke(channel, ...args) { invokes.push({ channel, args }); return Promise.resolve({ ok: true }); },
        },
        contextBridge: { exposeInMainWorld(_name, api) { exposed = api; } },
      };
    },
    process: { env: {}, argv: [], contextIsolated: true, platform: "darwin", arch: "x64" },
    document: { documentElement: docEl },
    navigator: { userAgent: "MiniCodeTestUA/1.0" },
    window: { addEventListener() {}, dispatchEvent() {} },
    Event: class { constructor(t) { this.type = t; } },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    console,
  });

  // First-paint synchronous DOM dataset injection
  assert.equal(docEl.dataset.theme, "dark");
  assert.equal(docEl.dataset.codexOs, "macos");
  assert.equal(docEl.dataset.startupReducedMotion, "true");
  assert.equal(docEl.dataset.opaqueSurface, "true");

  assert.equal(exposed.desktop.getInitialWindowAppearance().theme, "dark");
  assert.equal(exposed.desktop.getSystemThemeVariant(), "dark");
  assert.equal(exposed.desktop.getDesktopUserAgent(), "MiniCodeTestUA/1.0");
  assert.equal(exposed.desktop.isIntelMacBuild(), true);

  // Live theme variant updates propagate to DOM and subscribers
  const themeEvents = [];
  const unsub = exposed.desktop.subscribeToSystemThemeVariant((variant, snap) => themeEvents.push({ variant, theme: snap.theme }));
  listeners.get("minicode:window:systemThemeVariantUpdated")({}, { theme: "light", systemThemeVariant: "light", opaque: false });
  assert.equal(docEl.dataset.theme, "light");
  assert.equal(docEl.dataset.opaqueSurface, "false");
  assert.deepEqual(themeEvents, [{ variant: "light", theme: "light" }]);
  unsub();

  // Startup, power, PiP, regionScreenshot, and embeddedBrowser Wave 4 preload bridges
  await exposed.desktop.startup.finishStartupScreen();
  await exposed.desktop.power.setDisplaySleepBlocked(true);
  await exposed.desktop.cuaPip.togglePosition();
  await exposed.desktop.regionScreenshot.getHotkeys();
  await exposed.desktop.embeddedBrowser.listExtensions();
  assert.deepEqual(invokes.map(i => i.channel), [
    "minicode:startup:dismissed",
    "minicode:power:setDisplaySleepBlock",
    "minicode:cuaPip:togglePosition",
    "minicode:screenshot:getHotkeys",
    "minicode:embeddedBrowser:listExtensions",
  ]);
});
