"use strict";
const { requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createTaskPresence } = require("../../task-presence");

function fixture(platform = "darwin") {
  const prefs = { macMenuBarEnabled: true, preventSleepWhileRunning: false, localeOverride: "en-US" };
  const trays = [], power = [], actions = [], errors = [];
  class Tray {
    constructor(icon) { this.icon = icon; this.destroyed = false; trays.push(this); }
    setToolTip(value) { this.tooltip = value; }
    setContextMenu(menu) { this.menu = menu; }
    destroy() { this.destroyed = true; }
  }
  const presence = createTaskPresence({
    app: { getName: () => "MiniCode", getLocale: () => "en-US", quit: () => actions.push("quit") },
    Tray, Menu: { buildFromTemplate: template => template },
    nativeImage: { createFromPath: path => ({ resize: dimensions => ({ path, dimensions, setTemplateImage(value) { this.template = value; } }) }) },
    powerSaveBlocker: { start: type => { power.push(["start", type]); return power.length; }, stop: id => power.push(["stop", id]) },
    getPreferences: () => prefs, iconPath: "owned-trayTemplate.png", platform,
    onOpenApp: async () => actions.push("open"), onNewChat: async () => actions.push("new"),
    onOpenThread: async thread => actions.push(thread), onError: error => errors.push(error),
  });
  const contents = id => Object.assign(new EventEmitter(), { id });
  const snapshot = (patch = {}) => ({ hasRunningLocalTask: false, runningThreads: [], unreadThreads: [], pinnedThreads: [], recentThreads: [], ...patch });
  const thread = (id, title = id) => ({ conversationId: id, title, projectLabel: "Original workspace", isProjectless: false });
  return { presence, prefs, trays, power, actions, errors, contents, snapshot, thread };
}

test("blocks application suspension only for enabled, real local task owners and releases the last owner", () => {
  const f = fixture();
  const first = f.contents(1), second = f.contents(2), remote = f.contents(3);
  f.presence.update(first, f.snapshot({ hasRunningLocalTask: true }));
  assert.deepEqual(f.power, []);
  f.prefs.preventSleepWhileRunning = true;
  f.presence.syncPreferences();
  f.presence.update(second, f.snapshot({ hasRunningLocalTask: true }));
  assert.deepEqual(f.power, [["start", "prevent-app-suspension"]]);
  f.presence.releaseOwner(first.id);
  assert.equal(f.power.length, 1);
  second.emit("destroyed");
  assert.deepEqual(f.power, [["start", "prevent-app-suspension"], ["stop", 1]]);
  f.presence.update(remote, f.snapshot({ hasRunningLocalTask: true }), "remote-original-host");
  assert.equal(f.power.length, 2);
  f.presence.update(first, f.snapshot({ hasRunningLocalTask: true }));
  f.prefs.preventSleepWhileRunning = false;
  f.presence.syncPreferences();
  assert.deepEqual(f.power.slice(2), [["start", "prevent-app-suspension"], ["stop", 3]]);
  f.presence.dispose();
  assert.equal(f.trays[0].destroyed, true);
});

test("uses the native template icon, source group ordering, three visible threads and full thread identity", async () => {
  const f = fixture();
  const sender = f.contents(7);
  const longTitle = "这是一个保留真实完整名称且在菜单中按字符缩略的会话标题这是一个很长的标题";
  f.presence.update(sender, f.snapshot({
    runningThreads: [f.thread("run")], unreadThreads: [f.thread("unread")],
    pinnedThreads: [f.thread("pin")], recentThreads: [f.thread("recent", longTitle), ...[2, 3, 4, 5].map(id => f.thread(`recent-${id}`))],
  }));
  f.presence.syncPreferences();
  const tray = f.trays[0];
  assert.equal(tray.icon.template, true);
  assert.deepEqual(tray.icon.dimensions, { width: 22, height: 22 });
  assert.deepEqual(tray.menu.filter(item => item.enabled === false).map(item => item.label), ["Running", "Unread", "Pinned", "Recent"]);
  const more = tray.menu.find(item => item.label === "More");
  assert.equal(more.submenu.length, 2);
  const recent = tray.menu.find(item => item.label?.endsWith("…"));
  assert.equal(Array.from(recent.label).length, 35);
  recent.click();
  tray.menu.find(item => item.label === "New Chat").click();
  tray.menu.find(item => item.label === "Open MiniCode").click();
  tray.menu.find(item => item.label === "Quit MiniCode").click();
  await Promise.resolve();
  assert.equal(f.actions[0].title, longTitle);
  assert.equal(f.actions[0].conversationId, "recent");
  assert.equal(f.actions[0].remoteHostId, null);
  assert.deepEqual(f.actions.slice(1), ["new", "open", "quit"]);
  sender.emit("destroyed");
  assert.equal(tray.menu.some(item => item.label === "Running"), false);
  assert.equal(tray.menu.some(item => item.label === "Pinned"), true);
  f.prefs.macMenuBarEnabled = false;
  f.presence.syncPreferences();
  assert.equal(tray.destroyed, true);
  f.prefs.macMenuBarEnabled = true;
  f.prefs.localeOverride = "zh-CN";
  f.presence.syncPreferences();
  assert.equal(f.trays.length, 2);
  assert.equal(f.trays[1].menu.some(item => item.label === "新聊天"), true);
  assert.deepEqual(f.errors, []);
  f.presence.dispose();
});

test("deduplicates matching running observers without confusing equal IDs on different hosts", async () => {
  const f = fixture();
  f.presence.syncPreferences();
  const first = f.contents(1), second = f.contents(2), remote = f.contents(3);
  const same = f.snapshot({ runningThreads: [f.thread("same")] });
  f.presence.update(first, same);
  f.presence.update(second, same);
  f.presence.update(remote, same, "ssh-original");
  const tray = f.trays[0];
  assert.equal(tray.menu.filter(item => item.label === "same").length, 2);
  f.presence.releaseOwner(first.id);
  assert.equal(tray.menu.filter(item => item.label === "same").length, 2);
  tray.menu.filter(item => item.label === "same")[1].click();
  await Promise.resolve();
  assert.equal(f.actions[0].remoteHostId, "ssh-original");
  f.presence.dispose();
});

test("W11DESK-01: enables cross-platform tray on Windows (GUID, theme icon switch, click/right-click, Send Feedback) and Linux (16x16, setImmediate throttle)", async (t) => {
  // Windows tray: fixed GUID, nativeTheme dark/light switch, left-click open, right-click popup, Send Feedback, no Open MiniCode.
  const winPrefs = { macMenuBarEnabled: false, preventSleepWhileRunning: false, localeOverride: "en-US" };
  const winActions = [];
  const winTrays = [];
  const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false });
  class WinTray extends EventEmitter {
    constructor(icon, guid) {
      super();
      this.icon = icon;
      this.guid = guid;
      this.images = [icon];
      this.popups = [];
      this.destroyed = false;
      winTrays.push(this);
    }
    setToolTip(value) { this.tooltip = value; }
    setImage(icon) { this.icon = icon; this.images.push(icon); }
    popUpContextMenu(menu) { this.popups.push(menu); }
    destroy() { this.destroyed = true; }
  }
  const winPresence = createTaskPresence({
    app: { isPackaged: true, getName: () => "MiniCode", getLocale: () => "en-US", quit: () => winActions.push("quit") },
    Tray: WinTray,
    Menu: { buildFromTemplate: template => ({ items: template, once() {} }) },
    nativeImage: { createFromPath: p => ({ path: p, resize: dimensions => ({ path: p, dimensions }) }) },
    nativeTheme,
    powerSaveBlocker: { start: () => 1, stop: () => {} },
    getPreferences: () => winPrefs,
    iconPath: "trayTemplate.png",
    lightIconPath: "light.png",
    darkIconPath: "dark.png",
    platform: "win32",
    onOpenApp: async () => winActions.push("open"),
    onNewChat: async () => winActions.push("new"),
    onSendFeedback: async () => winActions.push("feedback"),
    onOpenThread: async thread => winActions.push(thread.conversationId),
  });
  t.after(() => winPresence.dispose());

  winPresence.syncPreferences();
  assert.equal(winTrays.length, 1);
  const winTray = winTrays[0];
  assert.equal(typeof winTray.guid, "string");
  assert.equal(winTray.icon.path, "light.png");
  assert.equal(nativeTheme.listenerCount("updated"), 1);

  nativeTheme.shouldUseDarkColors = true;
  nativeTheme.emit("updated");
  assert.equal(winTray.icon.path, "dark.png");

  winTray.emit("click");
  winTray.emit("right-click");
  await Promise.resolve();
  assert.equal(winActions[0], "open");
  assert.equal(winTray.popups.length, 1);
  const popupItems = winTray.popups[0].items;
  assert.equal(popupItems.some(item => item.label === "Send Feedback"), true);
  assert.equal(popupItems.some(item => item.label === "Open MiniCode"), false);
  popupItems.find(item => item.label === "Send Feedback").click();
  await Promise.resolve();
  assert.equal(winActions[1], "feedback");

  winPresence.dispose();
  assert.equal(winTray.destroyed, true);
  assert.equal(nativeTheme.listenerCount("updated"), 0);

  // Linux tray: 16x16 icon, click opens app, burst updateThreadTitle coalesces setContextMenu via setImmediate.
  const linuxTrays = [];
  const linuxActions = [];
  class LinuxTray extends EventEmitter {
    constructor(icon) {
      super();
      this.icon = icon;
      this.menuSets = [];
      this.destroyed = false;
      linuxTrays.push(this);
    }
    setToolTip(value) { this.tooltip = value; }
    setContextMenu(menu) { this.menu = menu; this.menuSets.push(menu); }
    destroy() { this.destroyed = true; }
  }
  const linuxPresence = createTaskPresence({
    app: { isPackaged: true, getName: () => "MiniCode", getLocale: () => "en-US", quit: () => linuxActions.push("quit") },
    Tray: LinuxTray,
    Menu: { buildFromTemplate: template => ({ items: template }) },
    nativeImage: { createFromPath: p => ({ path: p, resize: dimensions => ({ path: p, dimensions }) }) },
    powerSaveBlocker: { start: () => 1, stop: () => {} },
    getPreferences: () => ({ macMenuBarEnabled: false, preventSleepWhileRunning: false, localeOverride: "en-US" }),
    iconPath: "trayTemplate.png",
    linuxIconPath: "linux-icon.png",
    platform: "linux",
    onOpenApp: async () => linuxActions.push("open"),
    onNewChat: async () => linuxActions.push("new"),
    onOpenThread: async () => {},
  });
  t.after(() => linuxPresence.dispose());

  linuxPresence.syncPreferences();
  assert.equal(linuxTrays.length, 1);
  const linuxTray = linuxTrays[0];
  assert.equal(linuxTray.icon.path, "linux-icon.png");
  assert.deepEqual(linuxTray.icon.dimensions, { width: 16, height: 16, quality: "best" });

  const sender = Object.assign(new EventEmitter(), { id: 42 });
  linuxPresence.update(sender, {
    hasRunningLocalTask: false,
    runningThreads: [],
    unreadThreads: [],
    pinnedThreads: [],
    recentThreads: [{ conversationId: "conv-linux", title: "Initial Title", projectLabel: "Repo", isProjectless: false }],
  });
  const setsBeforeBurst = linuxTray.menuSets.length;
  assert.equal(linuxPresence.updateThreadTitle(null, "conv-linux", "First Rename"), true);
  assert.equal(linuxPresence.updateThreadTitle(null, "conv-linux", "Second Rename"), true);
  // Coalesced onto a single setImmediate flush rather than synchronous repeated rebuilds.
  assert.equal(linuxTray.menuSets.length, setsBeforeBurst);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(linuxTray.menuSets.length, setsBeforeBurst + 1);
  assert.equal(linuxTray.menu.items.some(item => item.label === "Second Rename"), true);

  linuxTray.emit("click");
  await Promise.resolve();
  assert.deepEqual(linuxActions, ["open"]);
});

test("W11DESK-01: macOS mouse-down debounce, usageLimits section, in-place open-menu & Dock rename, and IPC/preload wiring", async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const vm = require("node:vm");
  const trays = [];
  const dockMenus = [];

  class DarwinTray extends EventEmitter {
    constructor(icon) {
      super();
      this.icon = icon;
      this.popups = [];
      this.destroyed = false;
      trays.push(this);
    }
    setToolTip(value) { this.tooltip = value; }
    popUpContextMenu(menu) { this.popups.push(menu); }
    destroy() { this.destroyed = true; }
  }

  let buildCount = 0;
  const presence = createTaskPresence({
    app: {
      getName: () => "MiniCode",
      getLocale: () => "en-US",
      quit: () => {},
      dock: { setMenu: menu => dockMenus.push(menu), setBadge: () => {} },
    },
    Tray: DarwinTray,
    Menu: {
      buildFromTemplate: template => {
        buildCount += 1;
        return Object.assign(new EventEmitter(), { items: template, buildId: buildCount });
      },
    },
    nativeImage: { createFromPath: p => ({ resize: d => ({ p, d, setTemplateImage(v) { this.template = v; } }) }) },
    powerSaveBlocker: { start: () => 1, stop: () => {} },
    getPreferences: () => ({ macMenuBarEnabled: true, preventSleepWhileRunning: false, localeOverride: "en-US" }),
    iconPath: "trayTemplate.png",
    platform: "darwin",
    onOpenApp: async () => {},
    onNewChat: async () => {},
    onOpenThread: async () => {},
  });
  t.after(() => presence.dispose());

  presence.syncPreferences();
  const sender = Object.assign(new EventEmitter(), { id: 99 });
  presence.update(sender, {
    hasRunningLocalTask: false,
    runningThreads: [],
    unreadThreads: [{ conversationId: "c1", title: "Old Thread Title", projectLabel: "App", isProjectless: false }],
    pinnedThreads: [],
    recentThreads: [],
    usageLimits: [{ label: "5h window: 12% used" }, "Weekly: 24% used"],
  });

  const tray = trays[0];
  // mouse-down opens popup and suppresses the trailing duplicate click.
  tray.emit("mouse-down");
  tray.emit("click");
  assert.equal(tray.popups.length, 1);
  const openMenu = tray.popups[0];
  openMenu.emit("menu-will-show");
  assert.equal(openMenu.items.some(item => item.label === "Usage" && item.enabled === false), true);
  assert.equal(openMenu.items.some(item => item.label === "5h window: 12% used" && item.enabled === false), true);

  // In-place rename updates the already-open MenuItem.label and Dock MenuItem.label without rebuilding the tray menu!
  const buildsBeforeRename = buildCount;
  const dockSetsBeforeRename = dockMenus.length;
  assert.equal(presence.updateThreadTitle(null, "c1", "Live Renamed Thread"), true);
  assert.equal(buildCount, buildsBeforeRename);
  assert.equal(openMenu.items.some(item => item.label === "Live Renamed Thread" && String(item.id || "").includes("local:c1")), true);
  assert.equal(dockMenus.length, dockSetsBeforeRename + 1);
  assert.equal(dockMenus.at(-1).items.some(item => item.label === "Live Renamed Thread"), true);

  // Clicking tray while menu is open suppresses re-opening on the trailing click after menu-will-close.
  tray.emit("mouse-down");
  openMenu.emit("menu-will-close");
  tray.emit("click");
  assert.equal(tray.popups.length, 1);

  // W10DW2-07: repeatedly popping up the reused cachedMenu never accumulates duplicate menu-will-show/close listeners.
  for (let i = 0; i < 4; i += 1) {
    tray.emit("right-click");
  }
  assert.equal(openMenu.listenerCount("menu-will-show"), 1);
  assert.equal(openMenu.listenerCount("menu-will-close"), 1);

  // Verify end-to-end IPC + security capability + preload bridge for minicode:taskPresence:updateThreadTitle.
  const security = require("../../security");
  assert.equal(security.IPC_CAPABILITIES.has("minicode:taskPresence:updateThreadTitle"), true);

  const preloadInvokes = [];
  let exposedApi = null;
  const preloadFile = require.resolve("../../preload");
  vm.runInNewContext(fs.readFileSync(preloadFile, "utf8"), {
    require: name => name === "electron" ? {
      contextBridge: { exposeInMainWorld: (k, api) => { if (k === "__MINICODE_RUNTIME__") exposedApi = api.desktop; } },
      ipcRenderer: {
        invoke: (ch, ...args) => { preloadInvokes.push([ch, ...args]); return Promise.resolve(true); },
        sendSync: () => null,
        on: () => {},
        removeListener: () => {},
      },
      webUtils: { getPathForFile: () => "" },
    } : requireDesktop(name),
    process: { ...process, argv: [], contextIsolated: true },
    window: {},
    module: { exports: {} },
    exports: {},
    console,
    Buffer,
    URL,
  }, { filename: preloadFile });
  assert.equal(typeof exposedApi.taskPresence.updateThreadTitle, "function");
  await exposedApi.taskPresence.updateThreadTitle("c1", "Bridge Title");
  assert.deepEqual(preloadInvokes[0], ["minicode:taskPresence:updateThreadTitle", "c1", "Bridge Title"]);

  const asyncHandlers = new Map();
  const mainFrame = { routingId: 1 };
  const webContents = { id: 99, mainFrame, isDestroyed: () => false, getURL: () => "http://127.0.0.1:5173/" };
  const mainWin = { webContents, isDestroyed: () => false };
  const record = { remoteHostId: null, windowInstanceId: "w-tray", runtime: {} };
  const ipcFile = require.resolve("../../ipc-handlers");
  const ipcBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(ipcFile, "utf8"), {
    module: ipcBox,
    exports: ipcBox.exports,
    __dirname: path.dirname(ipcFile),
    __filename: ipcFile,
    require: name => name === "electron" ? {
      app: { getPath: () => "/tmp", getLocale: () => "en-US", getVersion: () => "0.0.0" },
      dialog: {},
      ipcMain: { handle: (ch, fn) => asyncHandlers.set(ch, fn), on: () => {} },
      BrowserWindow: { fromWebContents: () => mainWin },
      shell: {},
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createFromDataURL: () => ({ isEmpty: () => true }) },
    } : requireDesktop(name),
    process,
    console,
    Buffer,
    URL,
    setTimeout,
    clearTimeout,
  }, { filename: ipcFile });

  ipcBox.exports.init({
    taskPresence: presence,
    getWindowForSender: () => mainWin,
    getWindowRecord: () => record,
    getMainWindows: () => [mainWin],
    isMainWindow: () => true,
    getRemoteDesktop: () => ({ invokes: () => false }),
    appendDesktopLog: () => {},
    desktopPreferences: { getPreferences: () => ({}) },
    security: {
      assertWindowSender: () => {},
      assertIpcCapability: ch => security.assertIpcCapability(ch, { logger: () => {} }),
      assertTrustedPath: p => p,
      assertReadablePath: p => p,
    },
  });
  ipcBox.exports.registerIpcHandlers();
  const handler = asyncHandlers.get("minicode:taskPresence:updateThreadTitle");
  assert.equal(typeof handler, "function");
  const renamedViaIpc = await handler({ sender: webContents, senderFrame: mainFrame }, "c1", "Renamed Through IPC");
  assert.equal(renamedViaIpc, true);
  assert.equal(openMenu.items.some(item => item.label === "Renamed Through IPC"), true);
});
