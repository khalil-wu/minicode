"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { createDockIcon } = require("../../dock-icon");
const preferences = require("../../preferences");

function dockFixture({ platform = "darwin", packaged = false, preference = "minicode-system" } = {}) {
  const setIcons = [], loadedImages = [];
  const nativeTheme = Object.assign(new EventEmitter(), {
    themeSource: "dark", shouldUseDarkColors: true, shouldUseDarkColorsForSystemIntegratedUI: false,
  });
  const nativeImage = { createFromPath(file) {
    const image = { file, toDataURL: () => `data:image/png;base64,${fs.readFileSync(file).toString("base64")}` };
    loadedImages.push(image); return image;
  } };
  const app = { isPackaged: packaged, dock: { setIcon: image => setIcons.push(image) } };
  const saved = { dockIconPreference: preference };
  const dockIcon = createDockIcon({ app, nativeTheme, nativeImage, getPreferences: () => saved, platform });
  return { dockIcon, app, nativeTheme, nativeImage, saved, setIcons, loadedImages };
}

test("committed Dock preference follows system integrated appearance and retires its observer", () => {
  const box = dockFixture();
  box.dockIcon.initialize();
  assert.equal(path.basename(box.setIcons[0].file), "dock-icon-light.png");
  assert.equal(box.nativeTheme.listenerCount("updated"), 1);
  // The application stays dark while the system Dock changes independently.
  box.nativeTheme.shouldUseDarkColorsForSystemIntegratedUI = true;
  box.nativeTheme.emit("updated");
  assert.equal(path.basename(box.setIcons[1].file), "dock-icon-dark.png");
  box.saved.dockIconPreference = "app-default";
  box.dockIcon.sync();
  assert.equal(path.basename(box.setIcons[2].file), "icon.png");
  const previews = box.dockIcon.getPreviews();
  assert.equal(previews.appDefault, box.setIcons[2].toDataURL());
  assert.equal(previews.minicodeLight, box.setIcons[0].toDataURL());
  assert.equal(previews.minicodeDark, box.setIcons[1].toDataURL());
  assert.equal(box.loadedImages.length, 3);
  box.dockIcon.dispose();
  assert.equal(box.nativeTheme.listenerCount("updated"), 0);
  box.nativeTheme.emit("updated");
  assert.equal(box.setIcons.length, 3);
});

test("packaged default restores the bundle icon while other platforms expose no Dock preference", () => {
  const packaged = dockFixture({ packaged: true, preference: "app-default" });
  packaged.dockIcon.initialize();
  assert.deepEqual(packaged.setIcons, [null]);
  assert.equal(packaged.loadedImages.length, 0);
  packaged.saved.dockIconPreference = "minicode-system";
  packaged.dockIcon.sync();
  assert.equal(path.basename(packaged.setIcons[1].file), "dock-icon-light.png");
  packaged.saved.dockIconPreference = "app-default";
  packaged.dockIcon.sync();
  assert.equal(packaged.setIcons[2], null);
  packaged.dockIcon.dispose();
  for (const platform of ["win32", "linux"]) {
    const box = dockFixture({ platform });
    box.dockIcon.initialize(); box.dockIcon.sync(); box.dockIcon.dispose();
    assert.equal(box.dockIcon.getPreviews(), null);
    assert.equal(box.nativeTheme.listenerCount("updated"), 0);
    assert.deepEqual(box.setIcons, []);
    assert.deepEqual(box.loadedImages, []);
  }
});

test("preload saves before native Dock changes and broadcast, and rejects foreign frames and failed writes", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-dock-chain-"));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const file = path.join(directory, "preferences.json");
  preferences.init(file);
  const box = dockFixture();
  const dockIcon = createDockIcon({ app: box.app, nativeTheme: box.nativeTheme, nativeImage: box.nativeImage,
    getPreferences: preferences.getPreferences, platform: "darwin" });
  const handlers = new Map(), subscriptions = new Map(), receipts = [];
  const contents = { id: 23, mainFrame: {}, send: (channel, saved) => {
    receipts.push({ channel, saved, durable: JSON.parse(fs.readFileSync(file, "utf8")), icon: box.setIcons.at(-1) });
    subscriptions.get(channel)?.({}, saved);
  } };
  const window = { webContents: contents, isDestroyed: () => false };
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console,
    require: name => name === "electron" ? { app: { getLocale: () => "zh-CN" },
      ipcMain: { on() {}, handle: (channel, handler) => handlers.set(channel, handler) } } : requireDesktop(name),
  });
  moduleBox.exports.init({ desktopPreferences: preferences, dockIcon, getMainWindows: () => [window], getPreferenceWindows: () => [window],
    getWindowForSender: sender => sender === contents ? window : null,
    getWindowRecord: () => ({ windowInstanceId: "appearance-owner" }) });
  moduleBox.exports.registerIpcHandlers();
  let runtime;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    process: { env: {}, argv: [], contextIsolated: true, platform: "darwin", arch: "arm64" }, window: {}, console,
    require: () => ({ contextBridge: { exposeInMainWorld: (_key, value) => { runtime = value; } },
      ipcRenderer: { sendSync: () => ({}), on: (channel, callback) => subscriptions.set(channel, callback),
        removeListener: channel => subscriptions.delete(channel),
        invoke: async (channel, ...args) => handlers.get(channel)(event, ...args) } }),
  });
  const changes = [], stop = runtime.desktop.preferences.onChanged(saved => changes.push(saved));
  const previews = await runtime.desktop.preferences.getDockIconPreviews();
  const saved = await runtime.desktop.preferences.set({ dockIconPreference: "minicode-system", useFontSmoothing: false });
  assert.equal(saved.dockIconPreference, "minicode-system");
  assert.equal(saved.useFontSmoothing, false);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].channel, "minicode:preferences:changed");
  assert.equal(receipts[0].durable.dockIconPreference, "minicode-system");
  assert.equal(receipts[0].durable.useFontSmoothing, false);
  assert.equal(previews.minicodeLight, receipts[0].icon.toDataURL());
  assert.equal(changes[0], saved);
  const foreign = { sender: contents, senderFrame: {} };
  assert.throws(() => handlers.get("minicode:preferences:getDockIconPreviews")(foreign), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  assert.throws(() => handlers.get("minicode:preferences:set")(foreign, { dockIconPreference: "app-default" }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  t.mock.method(fs, "renameSync", () => { throw new Error("Actual Dock persistence error"); });
  await assert.rejects(runtime.desktop.preferences.set({ dockIconPreference: "app-default", useFontSmoothing: true }), /Actual Dock persistence error/);
  assert.equal(box.setIcons.length, 1);
  assert.equal(receipts.length, 1);
  assert.equal((await runtime.desktop.preferences.get()).dockIconPreference, "minicode-system");
  assert.equal((await runtime.desktop.preferences.get()).useFontSmoothing, false);
  stop();
  assert.equal(subscriptions.has("minicode:preferences:changed"), false);
});

test("packaging contains each actual Dock bitmap and required preference module", () => {
  const files = require("../../package.json").build.files;
  for (const name of ["dock-icon.js", "build/icon.png", "build/dock-icon-light.png", "build/dock-icon-dark.png", "reasoning-effort-options.json"]) {
    assert.equal(files.includes(name), true, name);
    assert.equal(fs.existsSync(path.join(desktopRoot, name)), true, name);
  }
  for (const name of ["icon.png", "dock-icon-light.png", "dock-icon-dark.png"]) {
    assert.deepEqual([...fs.readFileSync(path.join(desktopRoot, "build", name)).subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  }
});

test("W7DT-05: dock-icon guards missing app.dock, blocks empty NativeImage, filters broken previews, and applies 1/128 edge crop to non-default icons", () => {
  const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColorsForSystemIntegratedUI: false });

  // 1) Missing app.dock does not throw on macOS
  const noDock = createDockIcon({
    app: { isPackaged: false, dock: null },
    nativeTheme,
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, toDataURL: () => "data:image/png;base64,AAAA" }) },
    getPreferences: () => ({ dockIconPreference: "minicode-system" }),
    platform: "darwin",
  });
  assert.doesNotThrow(() => {
    noDock.initialize();
    noDock.sync();
    noDock.dispose();
  });

  // 2) Empty NativeImage is blocked from setIcon and filtered out of getPreviews()
  const setIcons = [];
  const cropCalls = [];
  const nativeImage = {
    createFromPath(file) {
      const base = path.basename(file);
      if (base === "dock-icon-dark.png") {
        return { isEmpty: () => true, toDataURL: () => "data:image/png;base64," };
      }
      return {
        file,
        isEmpty: () => false,
        getSize: () => ({ width: 256, height: 256 }),
        crop(rect) {
          cropCalls.push({ base, rect });
          return {
            file,
            croppedRect: rect,
            isEmpty: () => false,
            toDataURL: () => `data:image/png;base64,CROPPED_${base}`,
          };
        },
        toDataURL: () => `data:image/png;base64,RAW_${base}`,
      };
    },
  };
  const saved = { dockIconPreference: "minicode-system" };
  const dockIcon = createDockIcon({
    app: { isPackaged: false, dock: { setIcon: (img) => setIcons.push(img) } },
    nativeTheme,
    nativeImage,
    getPreferences: () => saved,
    platform: "darwin",
  });
  dockIcon.initialize();
  assert.equal(setIcons.length, 1);
  assert.deepEqual(setIcons[0].croppedRect, { x: 2, y: 2, width: 252, height: 252 });
  assert.deepEqual(cropCalls, [{ base: "dock-icon-light.png", rect: { x: 2, y: 2, width: 252, height: 252 } }]);

  // Switching to dark icon which is empty must NOT call app.dock.setIcon with empty image
  nativeTheme.shouldUseDarkColorsForSystemIntegratedUI = true;
  nativeTheme.emit("updated");
  assert.equal(setIcons.length, 1);

  // getPreviews excludes empty dark icon and preserves non-cropped appDefault + cropped minicodeLight
  const previews = dockIcon.getPreviews();
  assert.equal("minicodeDark" in previews, false);
  assert.equal(previews.appDefault, "data:image/png;base64,RAW_icon.png");
  assert.equal(previews.minicodeLight, "data:image/png;base64,CROPPED_dock-icon-light.png");
  dockIcon.dispose();
});
