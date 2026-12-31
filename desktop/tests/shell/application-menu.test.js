"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function wrapMenuItems(items, clicks = []) {
  for (const item of items) {
    item.enabled ??= true;
    if (item.submenu) wrapMenuItems(item.submenu, clicks);
    const callback = item.click;
    if (callback) item.click = (event, focusedWindow, focusedWebContents) => {
      clicks.push({ item, event, focusedWindow, focusedWebContents });
      return callback(item, focusedWindow, event);
    };
  }
  return items;
}

function applicationMenuHarness(locale = "en-US", platform = "win32", extraContext = {}) {
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const start = source.indexOf("const applicationMenuStates = new WeakMap();");
  const end = source.indexOf("// Startup failure window", start);
  let menu;
  let updaterAvailable = false;
  const events = [];
  const links = [];
  const native = [];
  const publishedWindows = [];
  const menuClicks = [];
  let handleBrowser = false;
  let browserVisible = false;
  let zoomFactor = 1;
  let about;
  let updateChecks = 0;
  let updateDownloads = 0;
  let updaterStatus = { status: "idle", codeSigned: true };
  let fullScreen = false;
  const owner = {
    isDestroyed: () => false,
    isFullScreen: () => fullScreen,
    setFullScreen: value => { fullScreen = value; },
    webContents: {
      getZoomFactor: () => zoomFactor, setZoomFactor: (value) => { zoomFactor = value; },
      setIgnoreMenuShortcuts: value => { owner.ignoreMenuShortcuts = value; },
      send: (channel, payload) => { events.push({ channel, window: owner, payload }); },
    },
  };
  let focusedWindow = owner;
  const focusedContents = { id: 20 };
  const moduleValue = { exports: {} };
  vm.runInNewContext(source.slice(start, end) + "\nmodule.exports = { buildApplicationMenu, setApplicationMenuState, executeApplicationMenuAction };", {
    module: moduleValue, process: { platform },
    dictationHotkeys: { async suspend() {} },
    app: {
      getLocale: () => locale, getName: () => "MiniCode", getVersion: () => "0.2.0",
      setAboutPanelOptions: (options) => { about = options; }, showAboutPanel: () => { about.shown = true; },
    },
    desktopPreferences: { getPreferences: () => ({ localeOverride: null }) },
    windowManager: { getFocusedMainWindow: () => focusedWindow, publishWindowState: window => publishedWindows.push(window) },
    webContents: { getFocusedWebContents: () => focusedContents },
    sendWorkbenchMenuEvent: (channel, window) => { events.push({ channel, window }); },
    embeddedBrowserManager: {
      canReloadVisiblePage: () => browserVisible,
      runMenuCommand: (window, contents, action, source) => {
        native.push({ window, contents, action, ...(source === undefined ? {} : { source }) });
        return handleBrowser;
      },
    },
    Menu: { buildFromTemplate: (template) => wrapMenuItems(template, menuClicks), setApplicationMenu: (value) => { menu = value; },
      getApplicationMenu: () => ({ getMenuItemById(id) { const find = items => { for (const item of items) { if (item.id === id) return item; const nested = item.submenu && find(item.submenu); if (nested) return nested; } }; return find(menu); } }) },
    shell: { openExternal: (url) => { links.push(url); } },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    updater: { isAvailable: () => updaterAvailable, check: () => { updateChecks++; }, download: () => { updateDownloads++; },
      getStatus: () => ({ ...updaterStatus }) },
    ...extraContext,
  });
  moduleValue.exports.buildApplicationMenu(owner);
  return {
    ...moduleValue.exports, owner, events, links, native, focusedContents, publishedWindows, menuClicks,
    get menu() { return menu; },
    get about() { return about; },
    get zoomFactor() { return zoomFactor; },
    get updateChecks() { return updateChecks; },
    get updateDownloads() { return updateDownloads; },
    setBrowser: (value) => { handleBrowser = value; browserVisible = value; },
    setFocusedWindow: (value) => { focusedWindow = value; },
    setUpdater: (value) => { updaterAvailable = value; },
    setUpdaterStatus: (value) => { updaterStatus = value; },
  };
}

const visible = (items) => items.filter(item => item.visible !== false);
const titles = (items) => visible(items).map(item => item.type === "separator" ? "---" : item.label);
const submenu = (harness, key) => harness.menu.find(item => item.id === "minicode-menu-" + key).submenu;

for (const platform of ["darwin", "win32", "linux"]) {
  test(platform + " registers adjacent-tab aliases once and releases them when the owner changes its keys", () => {
    const h = applicationMenuHarness("zh-CN", platform);
    const entries = () => [...submenu(h, "view"), ...submenu(h, "file")];
    const byKey = key => entries().filter(item => item.accelerator === key);
    const mac = platform === "darwin";
    const bindings = {
      previousTab: ["CommandOrControl+Shift+[", ...(mac ? [] : ["Ctrl+PageUp"]), "Ctrl+Shift+Tab"],
      nextTab: ["CommandOrControl+Shift+]", ...(mac ? [] : ["Ctrl+PageDown"]), "Ctrl+Tab"],
    };
    for (const synced of [false, true]) {
      if (synced) h.setApplicationMenuState(h.owner, {
        accelerators: { previousTab: bindings.previousTab[0], nextTab: bindings.nextTab[0] },
        acceleratorBindings: bindings,
      });
      for (const [action, key, page, alias, event] of [
        ["previousTab", "[", "PageUp", "Ctrl+Shift+Tab", "previous-tab"],
        ["nextTab", "]", "PageDown", "Ctrl+Tab", "next-tab"],
      ]) {
        const main = entries().find(item => item.id === "minicode-shortcut-" + action);
        assert.equal(main.accelerator, synced ? bindings[action][0] : (mac ? "Command" : "Ctrl") + "+Shift+" + key);
        assert.equal(byKey("Ctrl+" + page).length, mac ? 0 : 1);
        const matches = byKey(alias);
        assert.equal(matches.length, 1);
        assert.equal(matches[0].visible, false);
        assert.equal(matches[0].acceleratorWorksWhenHidden, true);
        matches[0].click();
        assert.equal(h.events.at(-1).channel, "minicode:menu:" + event);
        assert.equal(h.events.at(-1).window, h.owner);
      }
    }
    h.setApplicationMenuState(h.owner, {
      accelerators: { previousTab: "Alt+F8", nextTab: null },
      acceleratorBindings: { previousTab: ["Alt+F8"], nextTab: [] },
      shortcutOverrides: ["previousTab", "nextTab"],
    });
    assert.equal(byKey("Alt+F8").length, 1);
    for (const key of [...bindings.previousTab, ...bindings.nextTab]) assert.equal(byKey(key).length, 0);
  });

  test(platform + " binds both sidebar commands to their own window before and after the first keymap", () => {
    const h = applicationMenuHarness("zh-CN", platform);
    const view = () => submenu(h, "view");
    const modifier = platform === "darwin" ? "Command" : "Ctrl";
    const items = [
      ["previousConversation", "上一个侧边栏项目", "[", "Left", "previous-thread"],
      ["nextConversation", "下一个侧边栏项目", "]", "Right", "next-thread"],
    ];
    for (const [action, label, key, alias] of items) {
      const main = view().find(item => item.id === "minicode-shortcut-" + action);
      assert.equal(main.label, label);
      assert.equal(main.accelerator, modifier + "+Alt+" + key);
      assert.equal(view().some(item => !item.visible && item.accelerator === modifier + "+Alt+" + alias), true);
    }
    h.setApplicationMenuState(h.owner, { accelerators: { previousConversation: "Alt+P", nextConversation: null },
      acceleratorBindings: { previousConversation: ["Alt+P"], nextConversation: [] }, shortcutOverrides: ["previousConversation", "nextConversation"] });
    assert.equal(view().find(item => item.label === items[0][1]).accelerator, "Alt+P");
    assert.equal(view().find(item => item.label === items[1][1]).accelerator, undefined);
    for (const [action, , , alias, event] of items) {
      assert.equal(view().some(item => item.accelerator === modifier + "+Alt+" + alias), false);
      assert.equal(h.executeApplicationMenuAction(h.owner, action), true);
      assert.equal(h.events.at(-1).channel, "minicode:menu:" + event);
      assert.equal(h.events.at(-1).window, h.owner);
    }
    assert.equal(h.events.length, 2);
  });

  test(`${platform} routes both history commands and reserves the default native Forward accelerator for macOS`, () => {
    const h = applicationMenuHarness("en-US", platform);
    const item = action => submenu(h, "view").find(entry => entry.id === "minicode-shortcut-" + action);
    const accelerators = { navigateBack: "CommandOrControl+[", navigateForward: "CommandOrControl+]" };
    const checkDefaults = () => {
      assert.equal(item("navigateBack").accelerator, accelerators.navigateBack);
      assert.equal(item("navigateForward").accelerator, platform === "darwin" ? accelerators.navigateForward : undefined);
    };
    checkDefaults();
    h.setApplicationMenuState(h.owner, { accelerators });
    checkDefaults();
    for (const direction of ["Back", "Forward"]) {
      assert.equal(h.executeApplicationMenuAction(h.owner, "navigate" + direction), true);
      assert.equal(h.events.at(-1).channel, "minicode:menu:navigate-" + direction.toLowerCase());
    }
    assert.equal(h.events.length, 2);
    h.setApplicationMenuState(h.owner, { accelerators: { navigateForward: "CommandOrControl+Alt+Y" }, shortcutOverrides: ["navigateForward"] });
    assert.equal(item("navigateForward").accelerator, "CommandOrControl+Alt+Y");
    h.setApplicationMenuState(h.owner, { accelerators: { navigateForward: null }, shortcutOverrides: ["navigateForward"] });
    assert.equal(item("navigateForward").accelerator, undefined);
  });
}

test("Windows native menu follows the installed production groups without MiniCode-only controls", () => {
  const h = applicationMenuHarness();
  h.setApplicationMenuState(h.owner, { temporaryChatEnabled: true });
  assert.deepEqual(Array.from(h.menu, item => item.label), ["File", "Edit", "View", "Help"]);
  assert.deepEqual(Array.from(titles(submenu(h, "file"))), ["New Window", "New Chat", "New Temporary Chat", "New Project…", "---", "Close Tab", "---", "Quit MiniCode"]);
  assert.equal(submenu(h, "file").find(item => item.label === "New Temporary Chat").enabled, true);
  assert.deepEqual(Array.from(titles(submenu(h, "edit"))), ["Undo", "Redo", "---", "Cut", "Copy", "Paste", "Paste and Match Style", "Delete", "---", "Select All", "---", "Settings…"]);
  assert.deepEqual(Array.from(titles(submenu(h, "view"))), ["Toggle Sidebar", "Toggle Pinned Summary", "Toggle navigation panel", "Toggle Changes Panel", "Full view", "Cycle workspace layout", "Browser", "---", "Find", "---", "Back", "Forward", "---", "Previous Sidebar Item", "Next Sidebar Item", "---", "Previous Tab", "Next Tab", "---", "Zoom In", "Zoom Out", "Actual Size", "---", "Toggle Full Screen", "Toggle Developer Tools"]);
  const browser = submenu(h, "view").find(item => item.label === "Browser");
  assert.deepEqual(Array.from(titles(browser.submenu)), ["New tab", "Focus Browser Address Bar", "Copy Browser URL", "Reload Browser Page"]);
  const reload = browser.submenu.find(item => item.id === "minicode-shortcut-browserReload");
  assert.equal(reload.enabled, false);
  assert.notEqual(reload.visible, false);
  assert.equal(submenu(h, "view").some(item => ["Reload", "Force Reload", "Toggle Context Panel"].includes(item.label)), false);
});

test("queue history uses the existing Edit actions and keeps native text history on its original window", () => {
  const h = applicationMenuHarness();
  const calls = [];
  h.owner.webContents.undo = () => calls.push("owner-undo");
  h.owner.webContents.redo = () => calls.push("owner-redo");
  h.executeApplicationMenuAction(h.owner, "undoAppAction");
  assert.equal(h.events.at(-1).channel, "minicode:menu:undo-app-action");
  h.executeApplicationMenuAction(h.owner, "redoAppAction");
  assert.equal(h.events.at(-1).channel, "minicode:menu:redo-app-action");
  h.setBrowser(true);
  const count = h.events.length;
  h.executeApplicationMenuAction(h.owner, "undoAppAction");
  assert.equal(h.events.length, count);
  assert.equal(h.native.at(-1).action, "undo");
  h.executeApplicationMenuAction(h.owner, "nativeTextUndo");
  h.executeApplicationMenuAction(h.owner, "nativeTextRedo");
  assert.deepEqual(calls, ["owner-undo", "owner-redo"]);
});

test("editor menu extensions stay in the Code workspace while hidden native consumers keep their keyboard paths", () => {
  const h = applicationMenuHarness();
  const state = { terminalEnabled: true, bottomPanelToggleEnabled: false, newProjectEnabled: true, editorFocused: false };
  h.setApplicationMenuState(h.owner, state);
  assert.equal(visible(submenu(h, "file")).some(item => item.label === "Open Folder…"), false);
  assert.equal(visible(submenu(h, "file")).some(item => item.label === "New Window"), true);
  assert.equal(visible(submenu(h, "view")).some(item => ["Toggle Bottom Panel", "Open Terminal"].includes(item.label)), false);
  assert.equal(h.executeApplicationMenuAction(h.owner, "openFolder"), true);
  assert.equal(h.events.at(-1).channel, "minicode:menu:open-folder");
  assert.equal(h.executeApplicationMenuAction(h.owner, "terminal"), true);
  assert.equal(h.events.at(-1).channel, "minicode:shortcut:terminal");
  assert.equal(h.executeApplicationMenuAction(h.owner, "browserTab"), true);
  assert.equal(h.events.at(-1).channel, "minicode:menu:open-browser-tab");
  h.setApplicationMenuState(h.owner, { ...state, bottomPanelToggleEnabled: true });
  assert.equal(visible(submenu(h, "file")).some(item => item.label === "Open Folder…"), true);
  assert.equal(visible(submenu(h, "file")).some(item => item.label === "New Window"), true);
  assert.deepEqual(Array.from(visible(submenu(h, "view")).filter(item => ["Toggle Bottom Panel", "Open Terminal"].includes(item.label)), item => item.label), ["Toggle Bottom Panel", "Open Terminal"]);
});

test("native capabilities are window-owned and preserve the editor Save All chord", () => {
  const h = applicationMenuHarness("zh-CN");
  const state = { terminalEnabled: true, bottomPanelToggleEnabled: true, newProjectEnabled: true, editorFocused: false };
  h.setApplicationMenuState(h.owner, state);
  assert.equal(submenu(h, "file").find(item => item.label === "新建项目…").enabled, true);
  assert.equal(submenu(h, "view").find(item => item.label === "打开终端").enabled, true);
  assert.equal(submenu(h, "view")[0].accelerator, "Ctrl+Shift+S");
  h.setApplicationMenuState(h.owner, { ...state, editorFocused: true });
  assert.equal(submenu(h, "view")[0].accelerator, "Ctrl+B");
  assert.equal(submenu(h, "view").some(item => item.accelerator === "Ctrl+Shift+S"), false);
  h.setApplicationMenuState({ webContents: { setIgnoreMenuShortcuts() {} } }, { ...state, terminalEnabled: false });
  assert.equal(submenu(h, "view").find(item => item.label === "打开终端").enabled, true);
});

for (const platform of ["darwin", "win32", "linux"]) {
  test(`${platform} routes temporary chat by owner, including alias and clear`, () => {
    const h = applicationMenuHarness("zh-CN", platform);
    const temporary = () => submenu(h, "file").find(item => item.id === "minicode-shortcut-temporaryChat");
    assert.equal(temporary().enabled, false);
    assert.equal(h.executeApplicationMenuAction(h.owner, "temporaryChat"), false);
    assert.equal(h.events.length, 0);
    const bindings = ["CommandOrControl+Shift+Y", "CommandOrControl+Alt+Y"];
    const update = (keys, enabled = true) => h.setApplicationMenuState(h.owner, {
      temporaryChatEnabled: enabled, accelerators: { temporaryChat: keys[0] ?? null },
      acceleratorBindings: { temporaryChat: keys }, shortcutOverrides: ["temporaryChat"],
    });
    update(bindings);
    assert.equal(temporary().accelerator, bindings[0]);
    const alias = submenu(h, "file").find(item => !item.visible && item.accelerator === bindings[1]);
    assert.ok(alias.acceleratorWorksWhenHidden);
    alias.click();
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].window, h.owner);
    assert.equal(h.events[0].channel, "minicode:menu:new-temporary-chat");
    update([]);
    assert.equal(temporary().accelerator, undefined);
    assert.equal(submenu(h, "file").some(item => bindings.includes(item.accelerator)), false);
    assert.equal(h.executeApplicationMenuAction(h.owner, "temporaryChat"), true);
    assert.equal(h.events.length, 2);
    update([], false);
    assert.equal(h.executeApplicationMenuAction(h.owner, "temporaryChat"), false);
    assert.equal(h.events.length, 2);
  });
}

test("each saved secondary binding replaces the registered native aliases", () => {
  const h = applicationMenuHarness();
  const state = { terminalEnabled: true, bottomPanelToggleEnabled: true, newProjectEnabled: true, editorFocused: false,
    accelerators: { newConversation: "CommandOrControl+N" },
    acceleratorBindings: { newConversation: ["CommandOrControl+N", "CommandOrControl+Shift+Y", "CommandOrControl+Alt+Y"] },
    shortcutOverrides: ["newConversation"], shortcutRecording: false };
  h.setApplicationMenuState(h.owner, state);
  assert.equal(submenu(h, "file").find(item => item.id === "minicode-shortcut-newConversation").accelerator, "CommandOrControl+N");
  assert.equal(submenu(h, "file").some(item => item.accelerator === "Ctrl+Shift+O"), false);
  assert.deepEqual(Array.from(submenu(h, "file").filter(item => item.visible === false && item.accelerator), item => item.accelerator),
    ["CommandOrControl+Shift+Y", "CommandOrControl+Alt+Y"]);
  h.setApplicationMenuState(h.owner, { ...state, accelerators: { newConversation: "CommandOrControl+Alt+Y" },
    acceleratorBindings: { newConversation: ["CommandOrControl+Alt+Y"] } });
  assert.equal(submenu(h, "file").find(item => item.id === "minicode-shortcut-newConversation").accelerator, "CommandOrControl+Alt+Y");
  assert.equal(submenu(h, "file").some(item => item.accelerator === "CommandOrControl+Shift+Y"), false);
});

test("the saved keymap drives native registration, unbinding and aliases for only its window", () => {
  const h = applicationMenuHarness();
  const state = { terminalEnabled: true, bottomPanelToggleEnabled: true, newProjectEnabled: true, editorFocused: false,
    accelerators: { terminal: "CommandOrControl+Shift+Y", leftSidebar: "CommandOrControl+Shift+S", saveAllFiles: "CommandOrControl+Shift+S", newConversation: null },
    shortcutOverrides: ["terminal", "newConversation"], shortcutRecording: true };
  h.setApplicationMenuState(h.owner, state);
  assert.equal(h.owner.ignoreMenuShortcuts, true);
  assert.equal(submenu(h, "view").find(item => item.label === "Open Terminal").accelerator, "CommandOrControl+Shift+Y");
  assert.equal(submenu(h, "file").find(item => item.label === "New Chat").accelerator, undefined);
  assert.equal(submenu(h, "file").some(item => item.accelerator === "Ctrl+Shift+O"), false);
  h.setApplicationMenuState(h.owner, { ...state, editorFocused: true, shortcutRecording: false });
  assert.equal(h.owner.ignoreMenuShortcuts, false);
  assert.equal(submenu(h, "view")[0].accelerator, "Ctrl+B");
  h.setApplicationMenuState(h.owner, { ...state, accelerators: { ...state.accelerators, terminal: null, leftSidebar: null }, shortcutOverrides: ["terminal", "newConversation", "leftSidebar"], shortcutRecording: false });
  assert.equal(submenu(h, "view").find(item => item.label === "Open Terminal").accelerator, undefined);
  assert.equal(submenu(h, "view").some(item => item.accelerator === "Ctrl+B"), false);
  const background = { webContents: { setIgnoreMenuShortcuts(value) { this.ignored = value; } } };
  h.setApplicationMenuState(background, state);
  assert.equal(background.webContents.ignored, true);
  assert.equal(h.owner.ignoreMenuShortcuts, false);
  assert.equal(submenu(h, "view").find(item => item.label === "Open Terminal").accelerator, undefined);
});

test("menu clicks preserve their owner and native browser commands precede chat fallthrough", () => {
  const h = applicationMenuHarness();
  h.setFocusedWindow({ isDestroyed: () => false });
  submenu(h, "file").find(item => item.label === "New Chat").click();
  assert.equal(h.events[0].window, h.owner);
  const find = submenu(h, "view").find(item => item.label === "Find");
  find.click();
  assert.equal(h.events.at(-1).channel, "minicode:menu:find-in-thread");
  h.setBrowser(true);
  const eventsBefore = h.events.length;
  find.click();
  submenu(h, "file").find(item => item.label === "Close Tab").click();
  assert.equal(h.events.length, eventsBefore);
  assert.deepEqual(h.native.slice(-2).map(item => item.action), ["open-find", "close"]);
  assert.equal(h.native.at(-1).window, h.owner);
  assert.equal(h.native.at(-1).contents, h.focusedContents);
  assert.equal(h.native.at(-1).source, "button");
  submenu(h, "file").find(item => item.label === "Close Tab").click({ triggeredByAccelerator: true }, h.owner, h.focusedContents);
  assert.equal(h.native.at(-1).source, "keyboard");
  assert.equal(h.events.length, eventsBefore);
  h.setBrowser(false);
  submenu(h, "file").find(item => item.label === "Close Tab").click();
  assert.equal(h.events.at(-1).channel, "minicode:menu:close-tab");
  submenu(h, "view").find(item => item.label === "Back").click();
  assert.equal(h.events.at(-1).channel, "minicode:menu:navigate-back");
  submenu(h, "view").find(item => item.label === "Toggle Changes Panel").click();
  assert.equal(h.events.at(-1).channel, "minicode:menu:toggle-side-panel");
  assert.equal(h.events.at(-1).window, h.owner);
});

test("renderer keyboard execution reaches the owned native command and preserves disabled state", () => {
  const h = applicationMenuHarness();
  h.setApplicationMenuState(h.owner, { terminalEnabled: true, bottomPanelToggleEnabled: false, newProjectEnabled: true, editorFocused: false,
    accelerators: { terminal: "CommandOrControl+Shift+Y" }, shortcutOverrides: ["terminal"], shortcutRecording: false });
  assert.equal(h.executeApplicationMenuAction(h.owner, "terminal"), true);
  assert.equal(h.events.at(-1).channel, "minicode:shortcut:terminal");
  assert.equal(h.events.at(-1).window, h.owner);
  assert.equal(h.executeApplicationMenuAction(h.owner, "bottomPanel"), false);
  assert.throws(() => h.executeApplicationMenuAction(h.owner, "diagnostics.open"), /Unknown native menu command/);
  h.setBrowser(true);
  h.executeApplicationMenuAction(h.owner, "browserReload");
  assert.equal(h.native.at(-1).action, "reload");
});

test("chat accelerators reach their owning renderer through the real hidden menu and preload bridge", () => {
  const h = applicationMenuHarness();
  const listeners = new Map(), dispatched = [];
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({ ipcRenderer: { on: (channel, callback) => listeners.set(channel, callback), sendSync: () => ({}) },
      contextBridge: { exposeInMainWorld() {} } }),
    process: { env: {}, argv: [], contextIsolated: true, platform: "win32", arch: "x64" },
    window: { dispatchEvent: event => dispatched.push(event.type) },
    Event: class { constructor(type) { this.type = type; } }, console,
  });
  h.setBrowser(true);
  h.setFocusedWindow({ isDestroyed: () => false });
  for (const [action, event, accelerator] of [
    ["newProjectlessTask", "quick-chat", "CommandOrControl+Alt+O"],
    ["renameThread", "rename-thread", "CommandOrControl+Alt+R"],
    ["toggleThreadPin", "toggle-thread-pin", "CommandOrControl+Alt+P"],
    ["archiveThread", "archive-thread", "CommandOrControl+Shift+A"],
    ["copyDeeplink", "copy-deeplink", "CommandOrControl+Alt+L"],
    ["copyWorkingDirectory", "copy-working-directory", "CommandOrControl+Shift+C"],
    ["openSideChat", "open-side-chat", "CommandOrControl+Alt+S"],
    ["copyLastCodeBlock", "copy-last-code-block", "CommandOrControl+Shift+;"],
    ["deleteChat", "delete-chat", undefined],
    ["markThreadUnread", "mark-thread-unread", "CommandOrControl+Shift+U"],
    ["openThreadInNewWindow", "open-thread-in-new-window", undefined],
  ]) {
    const item = submenu(h, "file").find(item => item.id === "minicode-shortcut-" + action);
    assert.equal(item.visible, false);
    assert.equal(item.acceleratorWorksWhenHidden, true);
    assert.equal(item.accelerator, accelerator);
    assert.equal(h.executeApplicationMenuAction(h.owner, action), true);
    const delivery = h.events.at(-1);
    assert.equal(delivery.window, h.owner);
    assert.equal(delivery.channel, "minicode:menu:" + event);
    listeners.get(delivery.channel)({});
    assert.equal(dispatched.at(-1), event);
  }
  assert.equal(dispatched.length, 11);
  assert.equal(h.native.length, 0);
  h.setFocusedWindow(h.owner);
  h.setApplicationMenuState(h.owner, { accelerators: { renameThread: "CommandOrControl+Shift+Y" },
    acceleratorBindings: { renameThread: ["CommandOrControl+Shift+Y", "CommandOrControl+Alt+Y"] },
    shortcutOverrides: ["renameThread"], shortcutRecording: false });
  assert.equal(submenu(h, "file").find(item => item.id === "minicode-shortcut-renameThread").accelerator, "CommandOrControl+Shift+Y");
  assert.equal(submenu(h, "file").some(item => item.accelerator === "CommandOrControl+Alt+R"), false);
  assert.equal(submenu(h, "file").filter(item => item.accelerator === "CommandOrControl+Alt+Y").length, 1);
  h.setApplicationMenuState(h.owner, { accelerators: { renameThread: null }, acceleratorBindings: { renameThread: [] },
    shortcutOverrides: ["renameThread"], shortcutRecording: false });
  assert.equal(submenu(h, "file").find(item => item.id === "minicode-shortcut-renameThread").accelerator, undefined);
});

test("Find Previous keeps the installed platform's fixed first chord", () => {
  for (const [platform, accelerator] of [["win32", "Shift+F3"], ["darwin", "Command+Shift+G"]]) {
    const h = applicationMenuHarness("en-US", platform);
    const item = submenu(h, "view").find(item => item.id === "minicode-shortcut-findPrevious");
    assert.equal(item.accelerator, accelerator);
    assert.equal(item.visible, false);
    assert.equal(h.executeApplicationMenuAction(h.owner, "findPrevious"), true);
    assert.equal(h.events.at(-1).channel, "minicode:menu:find-previous-in-thread");
  }
});

test("image previews receive all native zoom commands on their original menu owner", () => {
  for (const platform of ["win32", "darwin"]) {
    const h = applicationMenuHarness("en-US", platform);
    h.owner.webContents.setZoomFactor(1.4);
    h.setBrowser(true);
    h.setApplicationMenuState(h.owner, { imagePreviewOpen: true });
    const view = submenu(h, "view");
    h.setFocusedWindow({ isDestroyed: () => false });
    for (const [title, command] of [
      ["Zoom In", { type: "step-zoom", delta: 1 }],
      ["Zoom Out", { type: "step-zoom", delta: -1 }],
      ["Actual Size", { type: "reset-zoom" }],
    ]) {
      view.find(item => item.label === title).click();
      const delivery = h.events.at(-1);
      assert.equal(delivery.window, h.owner);
      assert.equal(delivery.channel, "minicode:menu:image-preview-zoom");
      assert.deepEqual({ ...delivery.payload }, command);
      assert.equal(h.zoomFactor, 1.4);
      assert.equal(h.native.length, 0);
      assert.equal(h.publishedWindows.length, 0);
    }
    assert.equal(h.events.length, 3);
  }
});

test("closing an image preview restores the existing menu's owner window zoom path", () => {
  const h = applicationMenuHarness();
  h.owner.webContents.setZoomFactor(1.35);
  h.setApplicationMenuState(h.owner, { imagePreviewOpen: true });
  const view = submenu(h, "view");
  view.find(item => item.label === "Zoom In").click();
  assert.equal(h.zoomFactor, 1.35);
  h.setApplicationMenuState(h.owner, { imagePreviewOpen: false });
  for (const [title, factor] of [["Zoom In", 1.45], ["Zoom Out", 1.35], ["Actual Size", 1]]) {
    view.find(item => item.label === title).click();
    assert.equal(h.zoomFactor, factor);
    assert.equal(h.publishedWindows.at(-1), h.owner);
    assert.equal(h.events.length, 1);
  }
  assert.deepEqual(h.publishedWindows, [h.owner, h.owner, h.owner]);
  assert.deepEqual(h.native, ["zoom-in", "zoom-out", "reset-zoom"].map(action => ({
    action, window: h.owner, contents: h.focusedContents,
  })));
});

test("closing an image preview restores native browser zoom without changing its owner window", () => {
  const h = applicationMenuHarness();
  h.owner.webContents.setZoomFactor(1.35);
  h.setBrowser(true);
  h.setApplicationMenuState(h.owner, { imagePreviewOpen: true });
  const view = submenu(h, "view");
  view.find(item => item.label === "Zoom In").click();
  assert.equal(h.native.length, 0);
  h.setApplicationMenuState(h.owner, { imagePreviewOpen: false });
  for (const title of ["Zoom In", "Zoom Out", "Actual Size"]) {
    view.find(item => item.label === title).click();
    assert.equal(h.zoomFactor, 1.35);
    assert.equal(h.publishedWindows.length, 0);
    assert.equal(h.events.length, 1);
  }
  assert.deepEqual(h.native, ["zoom-in", "zoom-out", "reset-zoom"].map(action => ({
    action, window: h.owner, contents: h.focusedContents,
  })));
});

test("a background window's image preview state cannot take the active menu's zoom owner", () => {
  const h = applicationMenuHarness();
  const backgroundEvents = [];
  let backgroundZoom = 1.7;
  const background = {
    isDestroyed: () => false,
    webContents: {
      setIgnoreMenuShortcuts() {}, getZoomFactor: () => backgroundZoom,
      setZoomFactor: value => { backgroundZoom = value; },
      send: (channel, payload) => { backgroundEvents.push({ channel, payload }); },
    },
  };
  h.setApplicationMenuState(h.owner, { imagePreviewOpen: false });
  const menu = h.menu, view = submenu(h, "view");
  h.setApplicationMenuState(background, { imagePreviewOpen: true });
  assert.equal(h.menu, menu);
  h.setBrowser(true);
  for (const title of ["Zoom In", "Zoom Out", "Actual Size"]) view.find(item => item.label === title).click();
  assert.deepEqual(h.native, ["zoom-in", "zoom-out", "reset-zoom"].map(action => ({
    action, window: h.owner, contents: h.focusedContents,
  })));
  assert.equal(h.events.length, 0);
  h.setBrowser(false);
  view.find(item => item.label === "Zoom In").click();
  assert.equal(h.zoomFactor, 1.1);
  assert.deepEqual(h.publishedWindows, [h.owner]);
  h.setApplicationMenuState(background, { imagePreviewOpen: false });
  assert.equal(h.menu, menu);
  h.setApplicationMenuState(h.owner, { imagePreviewOpen: true });
  for (const title of ["Zoom In", "Zoom Out", "Actual Size"]) view.find(item => item.label === title).click();
  assert.deepEqual(h.events.map(({ window, channel }) => ({ window, channel })),
    Array.from({ length: 3 }, () => ({ window: h.owner, channel: "minicode:menu:image-preview-zoom" })));
  assert.equal(h.native.length, 4);
  assert.equal(h.zoomFactor, 1.1);
  assert.deepEqual(h.publishedWindows, [h.owner]);
  assert.deepEqual(backgroundEvents, []);
  assert.equal(backgroundZoom, 1.7);
});

test("close shortcut propagates keyboard source across main, preload close-tab, windowControls.close, and fallback requestCloseWindow", async () => {
  const h = applicationMenuHarness("en-US", "darwin");
  const closeItem = submenu(h, "file").find(item => item.id === "minicode-shortcut-closeTab");
  assert.equal(closeItem.accelerator, "CommandOrControl+W");
  h.executeApplicationMenuAction(h.owner, "closeTab");
  assert.equal(h.menuClicks.at(-1).event.triggeredByAccelerator, true);
  assert.deepEqual(Object.keys(h.menuClicks.at(-1).event), ["triggeredByAccelerator"]);
  assert.equal(h.menuClicks.at(-1).focusedWindow, h.owner);
  assert.equal(h.menuClicks.at(-1).focusedWebContents, h.owner.webContents);

  const invoked = [];
  const listeners = new Map();
  const dispatched = [];
  let exposedRuntime;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({
      ipcRenderer: {
        on: (channel, callback) => listeners.set(channel, callback),
        sendSync: () => ({}),
        invoke: (channel, ...args) => { invoked.push([channel, ...args]); return Promise.resolve(true); },
      },
      contextBridge: { exposeInMainWorld: (_name, value) => { exposedRuntime = value; } },
    }),
    process: { env: {}, argv: [], contextIsolated: true, platform: "darwin", arch: "arm64" },
    window: { dispatchEvent: event => dispatched.push(event) },
    Event: class { constructor(type) { this.type = type; } },
    console,
  });

  await exposedRuntime.desktop.windowControls.close();
  await exposedRuntime.desktop.windowControls.close("button");
  await exposedRuntime.desktop.windowControls.close("keyboard");
  assert.deepEqual(invoked, [
    ["minicode:window:close"],
    ["minicode:window:close", "button"],
    ["minicode:window:close", "keyboard"],
  ]);

  const sendCalls = [];
  const closeRequests = [];
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const start = source.indexOf("const applicationMenuStates = new WeakMap();");
  const end = source.indexOf("// Startup failure window", start);
  let menu;
  const win = { isDestroyed: () => false, webContents: { getZoomFactor: () => 1, setIgnoreMenuShortcuts() {} } };
  let sendResult = true;
  const moduleValue = { exports: {} };
  vm.runInNewContext(source.slice(start, end) + "\nmodule.exports = { buildApplicationMenu, executeApplicationMenuAction };", {
    module: moduleValue,
    process: { platform: "darwin" },
    dictationHotkeys: { async suspend() {} },
    app: { getLocale: () => "en-US", getName: () => "MiniCode", getVersion: () => "0.2.0" },
    desktopPreferences: { getPreferences: () => ({ localeOverride: null }) },
    windowManager: {
      getFocusedMainWindow: () => win,
      publishWindowState() {},
      requestCloseWindow: (target, closeSource) => { closeRequests.push([target, closeSource]); return true; },
    },
    webContents: { getFocusedWebContents: () => ({ id: 1 }) },
    sendWorkbenchMenuEvent: (channel, target, payload) => {
      sendCalls.push({ channel, target, payload });
      return sendResult;
    },
    embeddedBrowserManager: { canReloadVisiblePage: () => false, runMenuCommand: () => false },
    Menu: {
      buildFromTemplate: template => wrapMenuItems(template),
      setApplicationMenu: value => { menu = value; },
      getApplicationMenu: () => ({
        getMenuItemById(id) {
          const find = items => { for (const item of items) { if (item.id === id) return item; const nested = item.submenu && find(item.submenu); if (nested) return nested; } };
          return find(menu);
        },
      }),
    },
    shell: { openExternal() {} },
    updater: { isAvailable: () => false, getStatus: () => ({ status: "idle", codeSigned: true }) },
  });
  moduleValue.exports.buildApplicationMenu(win);
  const fileMenu = menu.find(item => item.id === "minicode-menu-file").submenu;
  const nativeCloseItem = fileMenu.find(item => item.id === "minicode-shortcut-closeTab");
  nativeCloseItem.click({ triggeredByAccelerator: true }, win, win.webContents);
  assert.equal(sendCalls.at(-1).channel, "minicode:menu:close-tab");
  assert.equal(sendCalls.at(-1).target, win);
  assert.deepEqual(structuredClone(sendCalls.at(-1).payload), { source: "keyboard" });
  listeners.get("minicode:menu:close-tab")({}, sendCalls.at(-1).payload);
  assert.equal(dispatched.at(-1).type, "close-tab");
  assert.deepEqual(structuredClone(dispatched.at(-1).detail), { source: "keyboard" });
  const browserClose = { source: "keyboard", browserTab: { id: "page", conversationId: "A" } };
  listeners.get("minicode:menu:close-tab")({}, browserClose);
  assert.deepEqual(structuredClone(dispatched.at(-1).detail), browserClose);

  moduleValue.exports.executeApplicationMenuAction(win, "closeTab");
  assert.deepEqual(structuredClone(sendCalls.at(-1).payload), { source: "keyboard" });

  nativeCloseItem.click({}, win, win.webContents);
  assert.deepEqual(structuredClone(sendCalls.at(-1).payload), { source: "button" });

  sendResult = false;
  nativeCloseItem.click({ triggeredByAccelerator: true }, win, win.webContents);
  nativeCloseItem.click({}, win, win.webContents);
  assert.deepEqual(closeRequests, [[win, "keyboard"], [win, "button"]]);
});

test("zoom targets the native page or the owner window, and help opens the actual Source destinations", () => {
  const h = applicationMenuHarness();
  const view = submenu(h, "view");
  const zoom = view.find(item => item.label === "Zoom In");
  assert.equal(zoom.accelerator, "CmdOrCtrl+Plus");
  zoom.click();
  assert.equal(h.zoomFactor, 1.1);
  assert.deepEqual(h.publishedWindows, [h.owner]);
  for (let step = 0; step < 30; step++) zoom.click();
  assert.equal(h.zoomFactor, 3);
  view.find(item => item.label === "Actual Size").click();
  assert.equal(h.zoomFactor, 1);
  const publicationsBeforeBrowser = h.publishedWindows.length;
  h.setBrowser(true);
  zoom.click();
  assert.equal(h.zoomFactor, 1);
  assert.equal(h.publishedWindows.length, publicationsBeforeBrowser);
  assert.equal(h.native.at(-1).action, "zoom-in");
  // F152: Help menu links to the same Codex destinations (early-bootstrap-601).
  for (const item of submenu(h, "help")) if (["Documentation", "What's New", "Troubleshooting", "System Status"].includes(item.label)) item.click();
  assert.deepEqual(h.links, [
    "https://developers.openai.com/codex/app",
    "https://developers.openai.com/codex/changelog",
    "https://developers.openai.com/codex/app/troubleshooting",
    "https://status.openai.com",
  ]);
  submenu(h, "help").find(item => item.label === "About MiniCode").click();
  assert.deepEqual(structuredClone(h.about), { applicationName: "MiniCode", applicationVersion: "0.2.0", shown: true });
  assert.equal(submenu(h, "help").some(item => item.label === "Check for Updates…"), false);
  h.setUpdater(true);
  h.buildApplicationMenu(h.owner);
  submenu(h, "help").find(item => item.label === "Check for Updates…").click();
  assert.equal(h.updateChecks, 1);
  // Manual download appears only while an update is available; installing is a
  // separate explicit action once it is downloaded; an unsigned build says so.
  assert.equal(submenu(h, "help").some(item => /Update/.test(item.label) && item.label !== "Check for Updates…"), false);
  h.setUpdaterStatus({ status: "available", version: "0.2.1", codeSigned: true });
  h.buildApplicationMenu(h.owner);
  submenu(h, "help").find(item => item.label === "Download Update 0.2.1").click();
  assert.equal(h.updateDownloads, 1);
  assert.equal(submenu(h, "help").some(item => /Unsigned build/.test(item.label)), false);
  h.setUpdaterStatus({ status: "ready", version: "0.2.1", codeSigned: false });
  h.buildApplicationMenu(h.owner);
  assert.equal(typeof submenu(h, "help").find(item => item.label === "Install Update 0.2.1 and Restart").click, "function");
  assert.equal(submenu(h, "help").some(item => item.label === "Download Update 0.2.1"), false);
  const notice = submenu(h, "help").find(item => /Unsigned build/.test(item.label));
  assert.equal(notice.enabled, false);
});

test("the macOS update command follows Settings and manual checks report their result without leaking transport errors", async () => {
  let status = "idle";
  const dialogs = [];
  const h = applicationMenuHarness("en-US", "darwin", {
    updater: {
      isAvailable: () => true,
      getStatus: () => ({ status, version: "0.3.0" }),
      check: async () => { if (status === "error") throw new Error("private request details"); return true; },
      download: async () => { status = "cancelled"; return false; },
    },
    dialog: { showMessageBox: async options => { dialogs.push(options); } },
  });
  const application = () => submenu(h, "app");
  const update = () => application().find(item => item.label === "Check for Updates…");
  assert.equal(application().indexOf(update()), application().findIndex(item => item.label === "Settings…") + 1);
  assert.equal(submenu(h, "help").some(item => item.label === "Check for Updates…"), false);
  status = "current";
  await update().click();
  assert.equal(dialogs.at(-1).message, "MiniCode is up to date");
  status = "error";
  await update().click();
  assert.equal(dialogs.at(-1).type, "error");
  assert.equal(dialogs.at(-1).message, "Unable to check for MiniCode updates");
  assert.equal(JSON.stringify(dialogs).includes("private request details"), false);
  status = "available";
  h.buildApplicationMenu(h.owner);
  await application().find(item => item.label === "Download Update 0.3.0").click();
  assert.equal(dialogs.length, 2);
  h.buildApplicationMenu(h.owner);
  assert.ok(application().some(item => item.label === "Download Update 0.3.0"));
  status = "downloading";
  h.buildApplicationMenu(h.owner);
  assert.equal(update().enabled, false);
});

test("an install rejected by the second preflight shows the new blocker to the user", async () => {
  const dialogs = [];
  const h = applicationMenuHarness("en-US", "win32", {
    updater: {
      isAvailable: () => true,
      getStatus: () => ({ status: "ready", version: "0.3.0" }),
      preflight: async () => ({ allowed: true, fingerprint: "checked" }),
      install: async ({ fingerprint }) => ({ installed: false, reason: "preflight_changed",
        preflight: { checks: [{ severity: "blocking", message: fingerprint === "checked" ? "Editor tabs contain unsaved changes." : "unexpected" }] } }),
    },
    appendDesktopLog() {},
    dialog: { showMessageBox: async options => { dialogs.push(options); } },
  });
  await submenu(h, "help").find(item => item.label === "Install Update 0.3.0 and Restart").click();
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].detail, "Editor tabs contain unsaved changes.");
});

test("a user install with an active session shows the Codex Update now confirmation and respects Cancel", async () => {
  const dialogs = [];
  let response = 1;
  let installs = 0;
  const preflight = { allowed: true, fingerprint: "warn-fp", checks: [{ severity: "warning", code: "turn.running", message: "Agent turns are still running." }] };
  const h = applicationMenuHarness("zh-CN", "win32", {
    updater: {
      isAvailable: () => true,
      getStatus: () => ({ status: "ready", version: "0.3.0" }),
      preflight: async () => preflight,
      install: async () => { installs++; return { installed: true }; },
    },
    appendDesktopLog() {},
    dialog: { showMessageBox: async (...args) => { dialogs.push(args.length === 2 ? args[1] : args[0]); return { response }; } },
  });
  await submenu(h, "help").find(item => item.label === "安装更新 0.3.0并重启").click();
  assert.equal(installs, 0);
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].type, "warning");
  assert.equal(dialogs[0].title, "现在更新 MiniCode？");
  assert.equal(dialogs[0].detail, "MiniCode 将退出并安装更新，这会中断此电脑上正在进行的本地会话");
  assert.deepEqual(Array.from(dialogs[0].buttons), ["更新", "取消"]);
  response = 0;
  await submenu(h, "help").find(item => item.label === "安装更新 0.3.0并重启").click();
  assert.equal(installs, 1);
  assert.equal(dialogs.length, 2);
});

test("A11Y-01: browser back/forward never hijack Alt+Left/Right outside browser and editor/terminal focus yield conflicting accelerators", () => {
  // 1. macOS defaults use Command+Left/Right (never Option+Left/Right) and stay disabled/unbound when browser is hidden
  const mac = applicationMenuHarness("en-US", "darwin");
  const macBackOff = submenu(mac, "view").find(item => item.id === "minicode-shortcut-browserBack");
  const macFwdOff = submenu(mac, "view").find(item => item.id === "minicode-shortcut-browserForward");
  assert.equal(macBackOff.enabled, false);
  assert.equal(macBackOff.accelerator, undefined);
  assert.equal(macFwdOff.enabled, false);
  assert.equal(macFwdOff.accelerator, undefined);

  mac.setBrowser(true);
  mac.buildApplicationMenu(mac.owner);
  const macBackOn = submenu(mac, "view").find(item => item.id === "minicode-shortcut-browserBack");
  const macFwdOn = submenu(mac, "view").find(item => item.id === "minicode-shortcut-browserForward");
  assert.equal(macBackOn.enabled, true);
  assert.equal(macBackOn.accelerator, "Command+Left");
  assert.equal(macFwdOn.enabled, true);
  assert.equal(macFwdOn.accelerator, "Command+Right");

  // 2. Windows/Linux gate Alt+Left/Right strictly to active browser visibility
  const win = applicationMenuHarness("en-US", "win32");
  assert.equal(submenu(win, "view").find(item => item.id === "minicode-shortcut-browserBack").accelerator, undefined);
  win.setBrowser(true);
  win.buildApplicationMenu(win.owner);
  assert.equal(submenu(win, "view").find(item => item.id === "minicode-shortcut-browserBack").accelerator, "Alt+Left");
  assert.equal(submenu(win, "view").find(item => item.id === "minicode-shortcut-browserForward").accelerator, "Alt+Right");

  // 3. Editor focus yields Ctrl+Shift+O, Ctrl+T, Ctrl+K, Ctrl+F while preserving Ctrl+B and clickability
  win.setBrowser(false);
  win.setApplicationMenuState(win.owner, { terminalEnabled: true, bottomPanelToggleEnabled: true, editorFocused: true });
  assert.equal(submenu(win, "file").some(item => item.accelerator === "Ctrl+Shift+O"), false);
  const browserSub = submenu(win, "view").find(item => item.label === "Browser").submenu;
  assert.equal(browserSub.find(item => item.id === "minicode-shortcut-browserTab").accelerator, undefined);
  assert.equal(submenu(win, "view").find(item => item.id === "minicode-shortcut-commandPalette").accelerator, undefined);
  assert.equal(submenu(win, "view").find(item => item.id === "minicode-shortcut-find").accelerator, undefined);
  assert.equal(submenu(win, "view").find(item => item.id === "minicode-shortcut-leftSidebar").accelerator, "Ctrl+B");

  // 4. Terminal focus on Windows yields Ctrl+T, Ctrl+F and POSIX/Readline Ctrl+<letter> keys (Ctrl+W/R/N/P/B/J/K/G)
  win.setApplicationMenuState(win.owner, { terminalEnabled: true, bottomPanelToggleEnabled: true, terminalFocused: true });
  const winFile = submenu(win, "file");
  const winView = submenu(win, "view");
  assert.equal(winFile.find(item => item.id === "minicode-shortcut-closeTab").accelerator, undefined);
  assert.equal(winFile.find(item => item.id === "minicode-shortcut-newConversation").accelerator, undefined);
  assert.equal(winView.find(item => item.id === "minicode-shortcut-find").accelerator, undefined);
  assert.equal(winView.find(item => item.id === "minicode-shortcut-commandPalette").accelerator, undefined);
  assert.equal(winView.find(item => item.id === "minicode-shortcut-globalSearch").accelerator, undefined);
  assert.equal(winView.find(item => item.id === "minicode-shortcut-bottomPanel").accelerator, undefined);
  assert.equal(winView.find(item => item.label === "Browser").submenu.find(item => item.id === "minicode-shortcut-browserTab").accelerator, undefined);
});

test("W10DW2-02: minicode:menu:setState IPC accepts optional terminalFocused/editableFocused/textInputFocused, rejects invalid types/unknown keys, and macOS protects default browserBack/Forward from Alt+Left/Right overwrite", async () => {
  const security = require("../../security");
  const mac = applicationMenuHarness("en-US", "darwin");
  mac.setBrowser(true);

  const asyncHandlers = new Map();
  const mainFrame = { routingId: 1 };
  const webContents = Object.assign(mac.owner.webContents, { id: 55, mainFrame, isDestroyed: () => false, getURL: () => "http://127.0.0.1:5173/" });
  const ipcWin = mac.owner;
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
      BrowserWindow: { fromWebContents: () => ipcWin },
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
    setApplicationMenuState: (win, state) => mac.setApplicationMenuState(win, state),
    getWindowForSender: () => ipcWin,
    getWindowRecord: () => ({ remoteHostId: null, windowInstanceId: "w-menu", runtime: {} }),
    getMainWindows: () => [ipcWin],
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
  const setStateHandler = asyncHandlers.get("minicode:menu:setState");
  assert.equal(typeof setStateHandler, "function");

  const baseState = {
    terminalEnabled: true,
    bottomPanelToggleEnabled: true,
    newProjectEnabled: true,
    editorFocused: false,
    imagePreviewOpen: false,
    shortcutRecording: false,
    workspaceRoot: "/tmp/ws",
    accelerators: { browserBack: "Alt+Left", browserForward: "Alt+Right" },
    acceleratorBindings: { browserBack: ["Alt+Left"], browserForward: ["Alt+Right"] },
    shortcutOverrides: [],
  };

  // 1) Through real IPC, macOS protects un-overridden browserBack/Forward from being overwritten back to Alt+Left/Right.
  await setStateHandler({ sender: webContents, senderFrame: mainFrame }, baseState);
  assert.equal(submenu(mac, "view").find(item => item.id === "minicode-shortcut-browserBack").accelerator, "Command+Left");
  assert.equal(submenu(mac, "view").find(item => item.id === "minicode-shortcut-browserForward").accelerator, "Command+Right");

  // 2) Optional focus fields (terminalFocused, editableFocused, textInputFocused) pass IPC validation and yield browserBack/Forward.
  await setStateHandler({ sender: webContents, senderFrame: mainFrame }, {
    ...baseState,
    terminalFocused: false,
    editableFocused: true,
    textInputFocused: true,
  });
  assert.equal(submenu(mac, "view").find(item => item.id === "minicode-shortcut-browserBack").accelerator, undefined);
  assert.equal(submenu(mac, "view").find(item => item.id === "minicode-shortcut-browserForward").accelerator, undefined);

  // 3) Explicit user override on macOS is still respected when editableFocused is false.
  await setStateHandler({ sender: webContents, senderFrame: mainFrame }, {
    ...baseState,
    accelerators: { browserBack: "Alt+Left", browserForward: "Command+Right" },
    shortcutOverrides: ["browserBack"],
    terminalFocused: false,
    editableFocused: false,
  });
  assert.equal(submenu(mac, "view").find(item => item.id === "minicode-shortcut-browserBack").accelerator, "Alt+Left");

  // 4) Unknown keys and non-boolean optional focus flags are strictly rejected with TypeError.
  assert.throws(
    () => setStateHandler({ sender: webContents, senderFrame: mainFrame }, { ...baseState, terminalFocused: "yes" }),
    { name: "TypeError", message: /Native menu state requires capability fields/ },
  );
  assert.throws(
    () => setStateHandler({ sender: webContents, senderFrame: mainFrame }, { ...baseState, injectedFlag: true }),
    { name: "TypeError", message: /Native menu state requires capability fields/ },
  );
});

test("W11DESK-09 & W10DW3-03: custom 380x360 About dialog with preload IPC, macOS App Menu binding, incremental Task Manager IPC, and non-racy 6-state Trace controller", async (t) => {
  const os = require("node:os");
  const { EventEmitter } = require("node:events");
  const {
    ABOUT_WINDOW_WIDTH,
    ABOUT_WINDOW_HEIGHT,
    TRACE_STATES,
    createAboutWindowController,
    createTaskManagerWindowController,
    createTraceRecordingController,
    traceMenuDescriptorForState,
  } = require("../../about-window");
  const ABOUT_COPY_IPC_CHANNEL = "minicode:about:copyBuildInfo";
  const ABOUT_CLOSE_IPC_CHANNEL = "minicode:about:close";
  const TASK_MANAGER_METRICS_CHANNEL = "minicode:taskManager:metrics";

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-help-tools-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  // 0) Verify about-preload.js executes cleanly in sandboxed VM and exposes only minicodeAboutBridge
  const preloadListeners = new Map();
  const preloadInvokes = [];
  let exposedBridge = null;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "about-preload.js"), "utf8"), {
    require: name => {
      assert.equal(name, "electron");
      return {
        contextBridge: { exposeInMainWorld: (key, api) => { assert.equal(key, "minicodeAboutBridge"); exposedBridge = api; } },
        ipcRenderer: {
          invoke: (ch, ...args) => { preloadInvokes.push({ ch, args }); return Promise.resolve({ ok: true }); },
          on: (ch, fn) => preloadListeners.set(ch, fn),
          removeListener: (ch) => preloadListeners.delete(ch),
        },
      };
    },
  });
  assert.equal(typeof exposedBridge.copyBuildInfo, "function");
  assert.equal(typeof exposedBridge.close, "function");
  assert.equal(typeof exposedBridge.onTaskMetrics, "function");
  await exposedBridge.copyBuildInfo();
  await exposedBridge.close();
  assert.deepEqual(preloadInvokes.map(i => i.ch), [ABOUT_COPY_IPC_CHANNEL, ABOUT_CLOSE_IPC_CHANNEL]);
  const receivedMetrics = [];
  const offMetrics = exposedBridge.onTaskMetrics(snap => receivedMetrics.push(snap));
  preloadListeners.get(TASK_MANAGER_METRICS_CHANNEL)({}, { processes: [{ pid: 1 }] });
  assert.equal(receivedMetrics.length, 1);
  offMetrics();
  assert.equal(preloadListeners.has(TASK_MANAGER_METRICS_CHANNEL), false);

  // 1) Custom 380x360 About dialog with strict sandbox, about-preload.js, sender-checked IPC, and theme updates
  const createdWindows = [];
  const copied = [];
  const ipcHandlers = new Map();
  const fakeIpcMain = {
    handle: (ch, fn) => ipcHandlers.set(ch, fn),
    removeHandler: (ch) => ipcHandlers.delete(ch),
  };
  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.destroyed = false;
      this.closedCalls = 0;
      this.loadedUrls = [];
      this.sentMessages = [];
      this.webContents = Object.assign(new EventEmitter(), {
        id: createdWindows.length + 500,
        setWindowOpenHandler(fn) { this.openHandler = fn; },
        send: (ch, payload) => { this.sentMessages.push({ ch, payload }); },
      });
      createdWindows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    setMenuBarVisibility() {}
    focus() { this.focused = true; }
    close() { this.closedCalls++; this.destroy(); }
    async loadURL(url) { this.loadedUrls.push(url); }
    destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("closed"); } }
  }
  const fakeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false });
  const fakeApp = {
    getName: () => "MiniCode",
    getVersion: () => "0.2.4",
    getPath: () => tempDir,
    getAppMetrics: () => [{ pid: 100, type: "Browser", cpu: { percentCPUUsage: 4.2 }, memory: { workingSetSize: 102400 }, sandboxed: false }],
    relaunchCalls: [],
    quitCalls: 0,
    relaunch(opts) { this.relaunchCalls.push(opts); },
    quit() { this.quitCalls++; },
  };
  const about = createAboutWindowController({
    BrowserWindow: FakeBrowserWindow,
    ipcMain: fakeIpcMain,
    app: fakeApp,
    clipboard: { writeText: (text) => copied.push(text) },
    nativeTheme: fakeTheme,
    getLocale: () => "zh-CN",
    platform: "win32",
  });
  t.after(() => about.dispose());
  const aboutWin = about.open();
  assert.equal(aboutWin.opts.width, ABOUT_WINDOW_WIDTH);
  assert.equal(aboutWin.opts.height, ABOUT_WINDOW_HEIGHT);
  assert.equal(aboutWin.opts.webPreferences.sandbox, true);
  assert.equal(aboutWin.opts.webPreferences.nodeIntegration, false);
  assert.match(aboutWin.opts.webPreferences.preload, /about-preload\.js$/);
  const decodedHtml = decodeURIComponent(aboutWin.loadedUrls[0].replace("data:text/html;charset=utf-8,", ""));
  assert.match(decodedHtml, /版本 0\.2\.4 • 发布于/);
  assert.match(decodedHtml, /Content-Security-Policy/);
  assert.equal(decodedHtml.includes("navigator.clipboard"), false, "About dialog must NOT rely on broken navigator.clipboard in data: URL");
  assert.match(decodedHtml, /window\.minicodeAboutBridge/);
  assert.match(decodedHtml, /bridge\.copyBuildInfo\(\)/);
  assert.match(decodedHtml, /bridge\.close\(\)/);

  // IPC copy rejects foreign sender and succeeds for About window sender
  assert.throws(
    () => ipcHandlers.get(ABOUT_COPY_IPC_CHANNEL)({ sender: { id: 99999 } }),
    { code: "ERR_UNTRUSTED_IPC_SENDER" },
  );
  const ipcCopyRes = ipcHandlers.get(ABOUT_COPY_IPC_CHANNEL)({ sender: aboutWin.webContents });
  assert.equal(ipcCopyRes, true);
  assert.equal(copied.length, 1);
  assert.match(copied[0], /MiniCode 0\.2\.4/);

  fakeTheme.shouldUseDarkColors = true;
  fakeTheme.emit("updated");
  assert.equal(aboutWin.loadedUrls.length, 2, "nativeTheme update must re-render About dialog theme");

  // IPC close closes the About dialog cleanly
  assert.throws(
    () => ipcHandlers.get(ABOUT_CLOSE_IPC_CHANNEL)({ sender: { id: 99999 } }),
    { code: "ERR_UNTRUSTED_IPC_SENDER" },
  );
  const ipcCloseRes = ipcHandlers.get(ABOUT_CLOSE_IPC_CHANNEL)({ sender: aboutWin.webContents });
  assert.equal(ipcCloseRes, true);
  assert.equal(aboutWin.isDestroyed(), true);
  about.dispose();
  assert.equal(fakeTheme.listenerCount("updated"), 0);
  assert.equal(ipcHandlers.size, 0);

  // 2) Task Manager loads HTML once and pushes incremental updates via minicode:taskManager:metrics IPC
  const tm = createTaskManagerWindowController({
    BrowserWindow: FakeBrowserWindow,
    app: fakeApp,
    nativeTheme: fakeTheme,
    getLocale: () => "en-US",
    getSidecarProcessInfo: () => ({ pid: 4242, name: "MiniCode Backend Sidecar" }),
  });
  t.after(() => tm.dispose());
  const tmWin = tm.open();
  assert.match(tmWin.opts.webPreferences.preload, /about-preload\.js$/);
  assert.equal(tmWin.loadedUrls.length, 1);
  tm.pushMetricsUpdate();
  tm.pushMetricsUpdate();
  assert.equal(tmWin.loadedUrls.length, 1, "Task Manager refresh must NOT reload data: URL via loadURL()");
  const metricPushes = tmWin.sentMessages.filter(m => m.ch === TASK_MANAGER_METRICS_CHANNEL);
  assert.equal(metricPushes.length, 2);
  assert.equal(metricPushes[0].payload.processes.length, 2);
  assert.equal(metricPushes[0].payload.processes[0].memoryMB, 100);
  assert.equal(metricPushes[0].payload.processes[1].pid, 4242);

  // 3) 6-state Trace Recording controller pauses at awaitingDetails and completes via finalizeExport()/3rd toggle
  const seenStates = [];
  const broadcasts = [];
  const revealed = [];
  const fakeMainWin = {
    isDestroyed: () => false,
    webContents: { send: (ch, payload) => broadcasts.push({ ch, payload }) },
  };
  const trace = createTraceRecordingController({
    contentTracing: {
      async startRecording() {},
      async stopRecording(targetPath) {
        fs.writeFileSync(targetPath, '{"traceEvents":[]}');
        return targetPath;
      },
    },
    app: fakeApp,
    shell: { showItemInFolder: p => revealed.push(p) },
    getMainWindows: () => [fakeMainWin],
    onStateChanged: s => seenStates.push(s.state),
  });
  for (const s of TRACE_STATES) {
    const desc = traceMenuDescriptorForState(s, "en-US");
    assert.ok(desc.label.length > 0);
  }
  await trace.toggle(); // idle -> awaitingStart -> recording
  assert.equal(trace.getState().state, "recording");
  await trace.toggle(); // recording -> saving -> awaitingDetails (MUST pause here!)
  assert.equal(trace.getState().state, "awaitingDetails", "stopRecording must pause at awaitingDetails instead of racing synchronously to idle");
  assert.equal(revealed.length, 0);
  await trace.toggle(); // awaitingDetails -> uploading -> idle
  assert.equal(trace.getState().state, "idle");
  assert.deepEqual(seenStates, ["awaitingStart", "recording", "saving", "awaitingDetails", "uploading", "idle"]);
  assert.ok(broadcasts.every(b => b.ch === "minicode:trace:stateChanged"));
  assert.equal(revealed.length, 1);

  // Cancel path from awaitingDetails -> idle without revealing
  await trace.startRecording();
  await trace.stopRecording();
  assert.equal(trace.getState().state, "awaitingDetails");
  await trace.finalizeExport({ cancel: true });
  assert.equal(trace.getState().state, "idle");
  assert.equal(revealed.length, 1);

  const scheduled = trace.restartAndRecordStartup();
  assert.equal(scheduled.scheduled, true);
  assert.equal(fakeApp.relaunchCalls.length, 1);
  assert.ok(fakeApp.relaunchCalls[0].args.includes("--record-startup-trace"));
  assert.equal(await trace.maybeStartPendingStartupTrace([]), true);
  assert.equal(trace.getState().startupTraceActive, true);
  await trace.stopRecording({ autoFinalize: true, reveal: false });
  assert.equal(trace.getState().state, "idle");

  // 4) Help menu on win32 + expanded macOS App Menu bound to custom About dialog
  const h = applicationMenuHarness("en-US", "win32");
  const help = submenu(h, "help");
  assert.ok(help.find(item => item.id === "minicode-help-task-manager"));
  assert.ok(help.find(item => item.id === "minicode-help-send-feedback"));
  assert.ok(help.find(item => item.id === "minicode-help-trace"));
  assert.ok(help.find(item => item.id === "minicode-help-restart-record-startup"));
  help.find(item => item.id === "minicode-help-send-feedback").click();
  assert.equal(h.events.at(-1).channel, "minicode:menu:send-feedback");

  const macAboutOpened = [];
  const hMac = applicationMenuHarness("en-US", "darwin", {
    aboutWindow: { open: () => macAboutOpened.push("opened") },
  });
  const appMenu = submenu(hMac, "app");
  assert.ok(Array.isArray(appMenu), "macOS must use expanded custom App Menu instead of opaque role: appMenu");
  const macAboutItem = appMenu.find(item => item.id === "minicode-app-about");
  assert.ok(macAboutItem, "macOS App Menu must include minicode-app-about");
  macAboutItem.click();
  assert.deepEqual(macAboutOpened, ["opened"]);
});

test("W8DT1-09 & F152: aligned menu commands dispatch new-temporary-chat, full-view, cycle-layout, copy-url, expose Codex Help destinations, and configure macOS Dock menu", () => {
  const h = applicationMenuHarness("en-US", "win32");
  h.setApplicationMenuState(h.owner, { temporaryChatEnabled: true });
  const fileMenu = submenu(h, "file");
  const viewMenu = submenu(h, "view");
  const editMenu = submenu(h, "edit");
  const helpMenu = submenu(h, "help");

  // New Temporary Chat enabled and dispatches minicode:menu:new-temporary-chat
  const tempChat = fileMenu.find(item => item.label === "New Temporary Chat");
  assert.equal(tempChat.enabled, true);
  tempChat.click();
  assert.equal(h.events.at(-1).channel, "minicode:menu:new-temporary-chat");

  // Edit contains pasteAndMatchStyle; View contains Full view, Cycle workspace layout, Copy Browser URL, Toggle Developer Tools
  assert.ok(editMenu.find(item => item.role === "pasteAndMatchStyle"));
  viewMenu.find(item => item.label === "Full view").click();
  assert.equal(h.events.at(-1).channel, "minicode:menu:toggle-full-view");
  viewMenu.find(item => item.label === "Cycle workspace layout").click();
  assert.equal(h.events.at(-1).channel, "minicode:menu:cycle-layout");
  assert.ok(viewMenu.find(item => item.role === "toggleDevTools"));

  h.setBrowser(true);
  h.buildApplicationMenu(h.owner);
  const browserMenu = submenu(h, "view").find(item => item.label === "Browser");
  const copyUrl = browserMenu.submenu.find(item => item.label === "Copy Browser URL");
  assert.equal(copyUrl.enabled, true);
  copyUrl.click();
  assert.equal(h.native.at(-1).action, "copy-url");

  // F152: Help menu matches Codex early-bootstrap-601 entries and destinations.
  assert.deepEqual(Array.from(titles(helpMenu)), [
    "Documentation", "Keyboard Shortcuts", "What's New", "---",
    "Troubleshooting", "System Status", "Send Feedback", "---",
    "Task Manager", "Start Performance Trace", "Restart and Record Startup Performance", "---",
    "About MiniCode",
  ]);
  for (const [label, url] of [
    ["Documentation", "https://developers.openai.com/codex/app"],
    ["What's New", "https://developers.openai.com/codex/changelog"],
    ["Troubleshooting", "https://developers.openai.com/codex/app/troubleshooting"],
    ["System Status", "https://status.openai.com"],
  ]) {
    helpMenu.find(item => item.label === label).click();
    assert.equal(h.links.at(-1), url);
  }
  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  assert.match(mainSource, /function syncDockMenu\(\)[\s\S]*app\.dock\.setMenu\(/);
});

test("F152: zh-CN native menu mirrors Codex command titles, Help entries and trace labels", () => {
  const h = applicationMenuHarness("zh-CN", "darwin");
  assert.deepEqual(Array.from(titles(submenu(h, "file"))), ["新建窗口", "新建聊天", "新建临时聊天", "新建项目…", "---", "关闭标签页", "---", "退出 MiniCode"]);
  const view = submenu(h, "view");
  assert.ok(view.find(item => item.label === "完整视图"));
  assert.ok(view.find(item => item.label === "循环切换工作区布局"));
  const browser = view.find(item => item.label === "浏览器");
  assert.deepEqual(Array.from(titles(browser.submenu)), ["新建标签页", "聚焦浏览器地址栏", "复制浏览器网址", "重新加载浏览器页面"]);
  assert.deepEqual(Array.from(titles(submenu(h, "help"))), [
    "文档", "键盘快捷键", "新功能", "---",
    "故障排除", "系统状态", "发送反馈", "---",
    "任务管理器", "开始性能跟踪", "重启并录制启动性能", "---",
    "关于 MiniCode",
  ]);
  const { traceMenuDescriptorForState } = require("../../about-window");
  assert.deepEqual(
    ["idle", "awaitingStart", "recording", "saving", "awaitingDetails", "uploading"].map(state => traceMenuDescriptorForState(state, "zh-CN").label),
    ["开始性能跟踪", "等待开始跟踪…", "停止性能跟踪", "正在保存跟踪…", "正在等待跟踪详情…", "正在上传跟踪…"],
  );
  assert.deepEqual(
    ["idle", "awaitingStart", "recording", "saving", "awaitingDetails", "uploading"].map(state => traceMenuDescriptorForState(state, "en-US").label),
    ["Start Performance Trace", "Waiting to Start Trace…", "Stop Performance Trace", "Saving Trace…", "Waiting for Trace Details…", "Uploading Trace…"],
  );
});

test("F141/F149: Full view and Cycle workspace layout use the renderer layout accelerators and macOS fullscreen mirrors Codex", () => {
  const h = applicationMenuHarness("en-US", "win32");
  h.setApplicationMenuState(h.owner, {
    accelerators: { showWorkspaceTabView: "CommandOrControl+Shift+F", stepWorkspaceLayout: "CommandOrControl+Shift+B", fullScreen: "F11" },
    acceleratorBindings: { showWorkspaceTabView: ["CommandOrControl+Shift+F"], stepWorkspaceLayout: ["CommandOrControl+Shift+B"], fullScreen: ["F11"] },
  });
  const view = submenu(h, "view");
  const fullView = view.find(item => item.label === "Full view");
  const cycle = view.find(item => item.label === "Cycle workspace layout");
  assert.equal(fullView.id, "minicode-shortcut-showWorkspaceTabView");
  assert.equal(fullView.accelerator, "CommandOrControl+Shift+F");
  assert.equal(cycle.id, "minicode-shortcut-stepWorkspaceLayout");
  assert.equal(cycle.accelerator, "CommandOrControl+Shift+B");
  fullView.click();
  assert.equal(h.events.at(-1).channel, "minicode:menu:toggle-full-view");
  cycle.click();
  assert.equal(h.events.at(-1).channel, "minicode:menu:cycle-layout");
  const winFullScreen = view.find(item => item.label === "Toggle Full Screen");
  assert.equal(winFullScreen.visible, undefined);
  assert.equal(winFullScreen.accelerator, "F11");
  assert.equal(h.executeApplicationMenuAction(h.owner, "fullScreen"), true);
  assert.equal(h.owner.isFullScreen(), true);

  const mac = applicationMenuHarness("en-US", "darwin");
  const macView = submenu(mac, "view");
  const macFullScreen = macView.find(item => item.label === "Toggle Full Screen");
  assert.ok(macFullScreen, "macOS View menu must keep the hidden Toggle Full Screen item");
  assert.equal(macFullScreen.visible, false);
  assert.equal(macFullScreen.acceleratorWorksWhenHidden, true);
  assert.equal(macFullScreen.accelerator, "Command+Control+F");
  assert.equal(visible(macView).some(item => item.label === "Toggle Full Screen"), false);
  mac.setApplicationMenuState(mac.owner, { accelerators: { fullScreen: "Ctrl+CommandOrControl+F" }, acceleratorBindings: { fullScreen: ["Ctrl+CommandOrControl+F"] } });
  const synced = submenu(mac, "view").find(item => item.label === "Toggle Full Screen");
  assert.equal(synced.accelerator, "Command+Control+F");
  assert.equal(synced.id, "minicode-shortcut-fullScreen");
  assert.equal(mac.executeApplicationMenuAction(mac.owner, "fullScreen"), true);
  assert.equal(mac.owner.isFullScreen(), true);
  assert.equal(mac.executeApplicationMenuAction(mac.owner, "fullScreen"), true);
  assert.equal(mac.owner.isFullScreen(), false);
});

test("W10APP-04: Copy Session ID native menu command copies active session id and dispatches copy-session-id through preload", () => {
  const copied = [];
  const hEn = applicationMenuHarness("en-US", "darwin", {
    clipboard: { writeText: (text) => copied.push(text) },
  });
  hEn.setApplicationMenuState(hEn.owner, { activeConversationId: "conv-session-42", terminalEnabled: false, bottomPanelToggleEnabled: false, newProjectEnabled: false, editorFocused: false });
  const copySessionItem = submenu(hEn, "file").find((item) => item.id === "minicode-shortcut-copySessionId");
  assert.ok(copySessionItem, "File menu must register minicode-shortcut-copySessionId");
  assert.equal(copySessionItem.label, "Copy Session ID");
  assert.equal(hEn.executeApplicationMenuAction(hEn.owner, "copySessionId"), true);
  assert.equal(copied.at(-1), "conv-session-42");
  assert.equal(hEn.events.at(-1).channel, "minicode:menu:copy-session-id");

  const hZh = applicationMenuHarness("zh-CN", "darwin", {
    clipboard: { writeText: (text) => copied.push(text) },
  });
  assert.equal(submenu(hZh, "file").find((item) => item.id === "minicode-shortcut-copySessionId")?.label, "复制会话 ID");

  // Verify preload forwards minicode:menu:copy-session-id -> window DOM event "copy-session-id"
  const listeners = new Map();
  const dispatched = [];
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({
      ipcRenderer: { on: (channel, callback) => listeners.set(channel, callback), sendSync: () => ({}) },
      contextBridge: { exposeInMainWorld() {} },
    }),
    process: { env: {}, argv: [], contextIsolated: true, platform: "darwin", arch: "arm64" },
    window: { dispatchEvent: (event) => dispatched.push(event.type) },
    Event: class { constructor(type) { this.type = type; } },
    console,
  });
  assert.equal(listeners.has("minicode:menu:copy-session-id"), true);
  listeners.get("minicode:menu:copy-session-id")();
  assert.ok(dispatched.includes("copy-session-id"));
});

test("W10DW7-04: real minicode:menu:setState IPC whitelist accepts activeConversationId/sessionId, rejects control chars, and enables Copy Session ID clipboard write", () => {
  const copied = [];
  const h = applicationMenuHarness("en-US", "darwin", {
    clipboard: { writeText: (text) => copied.push(text) },
  });
  const handlers = new Map();
  const mainFrame = { url: "file:///minicode/index.html" };
  h.owner.webContents.mainFrame = mainFrame;
  h.owner.webContents.getURL = () => mainFrame.url;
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
    require: (name) => {
      if (name === "electron") {
        return {
          ipcMain: { on() {}, handle: (ch, fn) => handlers.set(ch, fn) },
          app: { getPath: () => os.tmpdir(), getLocale: () => "en-US" },
          dialog: {},
          shell: {},
          Menu: {},
          nativeImage: {},
        };
      }
      return requireDesktop(name);
    },
  });
  ipcBox.exports.init({
    getWindowForSender: (sender) => (sender === h.owner.webContents ? h.owner : null),
    getWindowRecord: () => ({ windowInstanceId: "menu-win-1" }),
    setApplicationMenuState: h.setApplicationMenuState,
    executeApplicationMenuAction: h.executeApplicationMenuAction,
  });
  ipcBox.exports.registerIpcHandlers();

  const ev = { sender: h.owner.webContents, senderFrame: mainFrame };
  const validBaseState = {
    terminalEnabled: true,
    bottomPanelToggleEnabled: true,
    newProjectEnabled: true,
    editorFocused: false,
    imagePreviewOpen: false,
    shortcutRecording: false,
    workspaceRoot: "/tmp/project",
    accelerators: {},
    acceleratorBindings: {},
    shortcutOverrides: [],
  };

  // Passing activeConversationId through the real IPC handler succeeds without TypeError
  handlers.get("minicode:menu:setState")(ev, { ...validBaseState, activeConversationId: "conv-ipc-real-88" });
  assert.equal(handlers.get("minicode:menu:execute")(ev, "copySessionId"), true);
  assert.equal(copied.at(-1), "conv-ipc-real-88");

  // Passing sessionId or null also works; control characters or non-string values are rejected with TypeError
  handlers.get("minicode:menu:setState")(ev, { ...validBaseState, activeConversationId: null, sessionId: "sess-ipc-99" });
  assert.equal(handlers.get("minicode:menu:execute")(ev, "copySessionId"), true);
  assert.equal(copied.at(-1), "sess-ipc-99");
  assert.throws(
    () => handlers.get("minicode:menu:setState")(ev, { ...validBaseState, activeConversationId: "bad\nid" }),
    { name: "TypeError" },
  );
  assert.throws(
    () => handlers.get("minicode:menu:setState")(ev, { ...validBaseState, activeConversationId: 12345 }),
    { name: "TypeError" },
  );
});

test("W11DESK-10: openReviewTab (Ctrl+Shift+G), toggleReviewTab, toggleWorkspaceTabs, and focusTab1..9 work in Cowork mode (non-codeOnly) and forward through preload", () => {
  const h = applicationMenuHarness("en-US", "win32");
  // Cowork / projectless mode (editorWorkspace=false) must STILL enable openReviewTab / toggleWorkspaceTabs / focusTab1..9
  h.setApplicationMenuState(h.owner, {
    terminalEnabled: false,
    bottomPanelToggleEnabled: true,
    newProjectEnabled: true,
    editorFocused: false,
    imagePreviewOpen: false,
    shortcutRecording: false,
    workspaceRoot: "",
    accelerators: { openReviewTab: "Ctrl+Shift+G" },
    acceleratorBindings: {},
    shortcutOverrides: [],
  });
  const viewMenu = submenu(h, "view");
  const openReviewItem = viewMenu.find((item) => item.id === "minicode-shortcut-openReviewTab");
  assert.ok(openReviewItem, "View menu must register minicode-shortcut-openReviewTab");
  assert.equal(openReviewItem.enabled, true, "openReviewTab must not be restricted to codeOnly mode");
  assert.equal(openReviewItem.accelerator, "Ctrl+Shift+G");

  const toggleTabsItem = viewMenu.find((item) => item.id === "minicode-shortcut-toggleWorkspaceTabs");
  assert.ok(toggleTabsItem, "View menu must register minicode-shortcut-toggleWorkspaceTabs");
  assert.equal(toggleTabsItem.enabled, true);

  assert.equal(h.executeApplicationMenuAction(h.owner, "openReviewTab"), true);
  assert.equal(h.events.at(-1).channel, "minicode:menu:open-review-tab");
  assert.equal(h.executeApplicationMenuAction(h.owner, "toggleReviewTab"), true);
  assert.equal(h.events.at(-1).channel, "minicode:menu:toggle-review-tab");
  assert.equal(h.executeApplicationMenuAction(h.owner, "toggleWorkspaceTabs"), true);
  assert.equal(h.events.at(-1).channel, "minicode:menu:toggle-workspace-tabs");

  for (let i = 1; i <= 9; i += 1) {
    assert.equal(h.executeApplicationMenuAction(h.owner, `focusTab${i}`), true, `focusTab${i} must execute`);
    assert.equal(h.events.at(-1).channel, `minicode:menu:focus-tab-${i}`);
  }

  // Verify preload forwards all W11DESK-10 menu IPC events to DOM events
  const listeners = new Map();
  const dispatched = [];
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({
      ipcRenderer: { on: (ch, cb) => listeners.set(ch, cb), sendSync: () => ({}), invoke: async () => ({}) },
      contextBridge: { exposeInMainWorld() {} },
    }),
    process: { env: {}, argv: [], contextIsolated: true, platform: "darwin", arch: "arm64" },
    window: { dispatchEvent: (event) => dispatched.push({ type: event.type, detail: event.detail }) },
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    console,
  });
  for (const evName of ["open-review-tab", "toggle-review-tab", "toggle-workspace-tabs", "focus-tab-1", "focus-tab-9"]) {
    assert.equal(listeners.has(`minicode:menu:${evName}`), true, `preload must forward minicode:menu:${evName}`);
    listeners.get(`minicode:menu:${evName}`)();
  }
  listeners.get("minicode:menu:focus-tab")({}, { index: 4 });
  assert.ok(dispatched.some((e) => e.type === "open-review-tab"));
  assert.ok(dispatched.some((e) => e.type === "toggle-review-tab"));
  assert.ok(dispatched.some((e) => e.type === "toggle-workspace-tabs"));
  assert.ok(dispatched.some((e) => e.type === "focus-tab" && e.detail?.index === 4));
  assert.ok(dispatched.some((e) => e.type === "focus-tab-9"));
});
