"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { popupApplicationMenu, popupImageContextMenu } = require("../../menu-popup");
const { EventEmitter } = require("node:events");

for (const key of ["file", "edit", "view", "help"]) {
  test(`${key} popup uses the existing submenu and settles after either selection or dismissal`, async () => {
    let options;
    let focused = 0;
    const window = { isDestroyed: () => false, focus: () => { focused += 1; } };
    const menu = { getMenuItemById(id) {
      assert.equal(id, `minicode-menu-${key}`);
      return { submenu: { popup(value) { options = value; } } };
    } };
    const popup = popupApplicationMenu(menu, key, window);
    let settled = false;
    void popup.then(() => { settled = true; });
    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(options.window, window);
    assert.deepEqual(Object.keys(options).sort(), ["callback", "window"]);
    options.callback();
    assert.equal(await popup, undefined);
    assert.equal(focused, 1);
  });
}

test("closing the owner window during a menu does not leave its popup promise pending", async () => {
  let close;
  let destroyed = false;
  const window = { isDestroyed: () => destroyed, focus: () => assert.fail("destroyed window was focused") };
  const popup = popupApplicationMenu({ getMenuItemById: () => ({ submenu: { popup: (options) => { close = options.callback; } } }) }, "file", window);
  destroyed = true;
  close();
  await popup;
});

test("a native popup failure rejects instead of leaving the renderer waiting", async () => {
  const error = new Error("native menu unavailable");
  const menu = { getMenuItemById: () => ({ submenu: { popup() { throw error; } } }) };
  await assert.rejects(popupApplicationMenu(menu, "file", {}), (failure) => failure === error);
});

test("menu IPC accepts only its enum and each window's capability state from trusted main frames", async () => {
  const handlers = new Map();
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console,
    require(name) {
      if (name === "electron") return { ipcMain: { on() {}, handle(channel, handler) { handlers.set(channel, handler); } } };
      return requireDesktop(name);
    },
  });
  const mainFrame = { url: "file:///minicode/index.html" };
  const webContents = { mainFrame, getURL: () => mainFrame.url };
  const window = { webContents, isDestroyed: () => false };
  const otherFrame = { url: mainFrame.url };
  const otherWebContents = { mainFrame: otherFrame, getURL: () => otherFrame.url };
  const otherWindow = { webContents: otherWebContents, isDestroyed: () => false };
  const calls = [];
  const states = [];
  const executions = [];
  moduleBox.exports.init({ getWindowForSender: (sender) => [window, otherWindow].find(owner => owner.webContents === sender) ?? null, getWindowRecord: () => ({ windowInstanceId: 'fixture-window' }), popupApplicationMenu: (key) => { calls.push(key); return Promise.resolve(); }, setApplicationMenuState: (owner, state) => { states.push({ owner, state }); }, executeApplicationMenuAction: (owner, action) => { executions.push({ owner, action }); return true; } });
  moduleBox.exports.registerIpcHandlers();
  const popup = handlers.get("minicode:menu:popup");
  const owned = { sender: webContents, senderFrame: mainFrame };
  assert.throws(() => popup({ sender: webContents, senderFrame: { url: mainFrame.url } }, "file"), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  for (const invalid of ["window", "unknown", "", null, { key: "file" }]) {
    assert.throws(() => popup(owned, invalid), /请选择文件、编辑、视图或帮助菜单/);
  }
  assert.equal(calls.length, 0);
  for (const key of ["file", "edit", "view", "help"]) await popup(owned, key, { x: 20, path: "ignored" });
  assert.deepEqual(calls, ["file", "edit", "view", "help"]);
  const setState = handlers.get("minicode:menu:setState");
  const state = { terminalEnabled: true, bottomPanelToggleEnabled: false, newProjectEnabled: true, editorFocused: false, imagePreviewOpen: true, accelerators: { terminal: "CommandOrControl+Shift+Y" }, acceleratorBindings: { terminal: ["CommandOrControl+Shift+Y"] }, shortcutOverrides: ["terminal"], shortcutRecording: false, workspaceRoot: "C:/OwnedProject" };
  const missingImageOwner = { ...state };
  delete missingImageOwner.imagePreviewOpen;
  assert.throws(() => setState({ sender: webContents, senderFrame: { url: mainFrame.url } }, state), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  assert.throws(() => setState({ sender: otherWebContents, senderFrame: mainFrame }, state), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  for (const invalid of [null, {}, missingImageOwner, { ...state, imagePreviewOpen: 1 }, { ...state, editorFocused: 1 }, { ...state, workspaceRoot: null }, { ...state, extra: true }]) {
    assert.throws(() => setState(owned, invalid), /capability fields/);
  }
  await setState(owned, state);
  const otherState = { ...state, imagePreviewOpen: false, workspaceRoot: "C:/OtherOwnedProject" };
  await setState({ sender: otherWebContents, senderFrame: otherFrame }, otherState);
  assert.deepEqual(states, [{ owner: window, state }, { owner: otherWindow, state: otherState }]);
  const execute = handlers.get("minicode:menu:execute");
  assert.throws(() => execute({ sender: webContents, senderFrame: { url: mainFrame.url } }, "terminal"), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  assert.throws(() => execute(owned, { action: "terminal" }), /action id/);
  assert.equal(await execute(owned, "terminal"), true);
  assert.deepEqual(executions, [{ owner: window, action: "terminal" }]);
  const imagePopup = handlers.get("minicode:image:contextMenu");
  assert.throws(() => imagePopup({ sender: webContents, senderFrame: { url: mainFrame.url } }, [], { x: 0, y: 0 }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
});

test("preload forwards only the menu key and exposes no path or coordinate argument", async () => {
  let runtime;
  const calls = [];
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({
      ipcRenderer: { sendSync: () => ({ apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000" }),
        on() {}, invoke: (...args) => { calls.push(args); return Promise.resolve(); } },
      contextBridge: { exposeInMainWorld: (_key, value) => { runtime = value; } },
    }),
    process: { env: {}, argv: [], contextIsolated: true, platform: "win32", arch: "x64" }, window: {}, console,
  });
  assert.equal(calls.length, 0);
  await runtime.desktop.menu.popup("edit", { x: 0, path: "ignored" });
  assert.deepEqual(calls, [["minicode:menu:popup", "edit"]]);
  const state = { terminalEnabled: true, bottomPanelToggleEnabled: false, newProjectEnabled: true, editorFocused: false, imagePreviewOpen: true, accelerators: {}, acceleratorBindings: {}, shortcutOverrides: [], shortcutRecording: false, workspaceRoot: "C:/OwnedProject" };
  await runtime.desktop.menu.setState(state);
  assert.deepEqual(calls.at(-1), ["minicode:menu:setState", state]);
  await runtime.desktop.menu.execute("terminal");
  assert.deepEqual(calls.at(-1), ["minicode:menu:execute", "terminal"]);
  const imageItems = [{ id: "copy-image", label: "复制图像", enabled: true }];
  await runtime.desktop.imageContextMenu.popup(imageItems, { x: 20, y: 30 });
  assert.deepEqual(calls.at(-1), ["minicode:image:contextMenu", imageItems, { x: 20, y: 30 }]);
});

test("preload connects native menu actions to the existing renderer event consumers", () => {
  const handlers = new Map();
  const received = [];
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({
      ipcRenderer: { sendSync: () => ({ apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000" }),
        on: (channel, listener) => { handlers.set(channel, listener); }, invoke() {} },
      contextBridge: { exposeInMainWorld() {} },
    }),
    process: { env: {}, argv: [], contextIsolated: true, platform: "win32", arch: "x64" }, Event, CustomEvent,
    window: { dispatchEvent: event => received.push(event.type) }, console,
  });
  const actions = ["new-project", "open-browser-tab", "focus-browser-address-bar", "toggle-file-tree", "toggle-bottom-panel", "toggle-pinned-summary", "toggle-side-panel", "toggle-full-view", "cycle-layout", "find-in-thread", "find-next-in-thread", "find-previous-in-thread", "navigate-back", "navigate-forward", "previous-thread", "next-thread", "previous-tab", "next-tab", "close-tab", "open-shortcuts", "open-command-menu", "search-files", "search-chats"];
  for (const action of actions) handlers.get("minicode:menu:" + action)();
  assert.deepEqual(received, actions);
});

test("preload preserves each native image-preview zoom command detail", () => {
  const handlers = new Map();
  const received = [];
  class MenuCustomEvent extends Event {
    constructor(type, options) { super(type); this.detail = options.detail; }
  }
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({
      ipcRenderer: { sendSync: () => ({ apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000" }),
        on: (channel, listener) => { handlers.set(channel, listener); }, invoke() {} },
      contextBridge: { exposeInMainWorld() {} },
    }),
    process: { env: {}, argv: [], contextIsolated: true, platform: "win32", arch: "x64" },
    Event, CustomEvent: MenuCustomEvent,
    window: { dispatchEvent: event => received.push(event) }, console,
  });
  for (const command of [{ type: "step-zoom", delta: 1 }, { type: "step-zoom", delta: -1 }, { type: "reset-zoom" }]) {
    handlers.get("minicode:menu:image-preview-zoom")({}, command);
    assert.equal(received.at(-1).type, "image-preview-zoom");
    assert.equal(received.at(-1).detail, command);
  }
  assert.equal(received.length, 3);
});


function imageMenuWindow() {
  const window = new EventEmitter();
  let destroyed = false;
  let focused = 0;
  Object.assign(window, { isDestroyed: () => destroyed, focus: () => { focused += 1; },
    webContents: { getZoomFactor: () => 1.25 }, getContentBounds: () => ({ width: 800, height: 600 }) });
  return { window, focused: () => focused, destroy: () => { destroyed = true; window.emit("closed"); } };
}

test("image popup returns only the selected item after close and anchors in its owner's window scale", async () => {
  const owner = imageMenuWindow();
  let template, popup;
  const Menu = { buildFromTemplate(items) { template = items; return { popup(options) { popup = options; } }; } };
  const items = [{ id: "copy-image", label: "复制图像", enabled: true }, { id: "download-a-copy", label: "下载副本", enabled: true }];
  const result = popupImageContextMenu(Menu, items, { x: 20, y: 30 }, owner.window);
  let settled = false;
  void result.then(() => { settled = true; });
  assert.equal(popup.window, owner.window);
  assert.equal(popup.x, 25);
  assert.equal(popup.y, 38);
  template[0].click();
  await Promise.resolve();
  assert.equal(settled, false);
  popup.callback();
  assert.equal(await result, "copy-image");
  assert.equal(owner.focused(), 1);
});

test("image popup dismissal and owner destruction settle without choosing an image action", async () => {
  for (const destroy of [false, true]) {
    const owner = imageMenuWindow();
    let popup;
    const Menu = { buildFromTemplate() { return { popup(options) { popup = options; } }; } };
    const result = popupImageContextMenu(Menu, [{ id: "copy-image", label: "复制图像", enabled: true }], { x: -1, y: 9999 }, owner.window);
    assert.equal(popup.x, 0);
    assert.equal(popup.y, 599);
    if (destroy) owner.destroy(); else popup.callback();
    assert.equal(await result, null);
    assert.equal(owner.focused(), destroy ? 0 : 1);
  }
});

test("image popup rejects command, path, duplicate and invalid coordinate payloads before opening", () => {
  const owner = imageMenuWindow();
  const Menu = { buildFromTemplate() { assert.fail("invalid payload reached the native menu"); } };
  const item = { id: "copy-image", label: "复制图像", enabled: true };
  for (const items of [[], [{ ...item, id: "run-command" }], [item, item], [{ ...item, path: "/tmp/file" }], [{ ...item, enabled: "yes" }]]) {
    assert.throws(() => popupImageContextMenu(Menu, items, { x: 0, y: 0 }, owner.window), /Invalid image context menu/);
  }
  assert.throws(() => popupImageContextMenu(Menu, [item], { x: NaN, y: 0 }, owner.window), /Invalid image context menu/);
  assert.equal(require("../../security").assertIpcCapability("minicode:image:contextMenu"), "minicode:image:contextMenu");
});

test("native context menus escape ampersands, keep shortcuts local and preserve nested action IDs", async () => {
  const { showContextMenu } = require("../../menu-popup");
  const Menu = { buildFromTemplate(items) {
    assert.equal(items[0].label, "R&&D &&&& More");
    const [item] = items[0].submenu;
    assert.equal(item.label, "Tools && docs");
    assert.equal(item.registerAccelerator, false);
    assert.equal(item.accelerator, "R");
    assert.equal(items[0].registerAccelerator, false);
    return { popup({ callback }) { item.click(); callback(); } };
  } };
  const result = await showContextMenu(Menu, [{ label: "R&D && More", submenu: [
    { id: "a&b", label: "Tools & docs", accelerator: "R", registerAccelerator: true },
  ] }], null, imageMenuWindow().window);
  assert.equal(result, "a&b");
});

test("converts bounded menu alpha masks into 16pt template images and ignores other icon data", async () => {
  const { showContextMenu } = require("../../menu-popup");
  const calls = [];
  const nativeImage = { createFromBitmap(bitmap, options) {
    calls.push(options);
    assert.equal(bitmap.length, 4 * options.width * options.height);
    assert.deepEqual([...bitmap.subarray(0, 8)], [0, 0, 0, 25, 0, 0, 0, 234]);
    return { setTemplateImage(flag) { this.template = flag; } };
  } };
  const mask = (side) => { const bytes = new Uint8Array(side * side); bytes.set([25, 234]); return bytes; };
  const unsupported = [undefined, "file:///tmp/other.svg", "https://example.org/icon.png", "data:image/png;base64,AA==",
    [], { width: 16, height: 16 }, new Uint8Array(0), new Uint8Array(255), mask(65)];
  const Menu = { buildFromTemplate(items) {
    assert.equal(items[0].icon.template, true);
    assert.equal(items[0].submenu[0].icon.template, true);
    for (const item of items.slice(1)) assert.equal(item.icon, undefined);
    return { popup({ callback }) { callback(); } };
  } };
  await showContextMenu(Menu, [
    { label: "Copy", iconMask: mask(16), submenu: [{ label: "Copy link", iconMask: mask(32) }] },
    ...unsupported.map(iconMask => ({ label: "Plain", iconMask, icon: "file:///tmp/other.svg" })),
  ], null, imageMenuWindow().window, nativeImage);
  assert.deepEqual(calls, [{ width: 16, height: 16, scaleFactor: 1 }, { width: 32, height: 32, scaleFactor: 2 }]);
});

test("an unavailable template image does not drop menu actions or bypass menu limits", async () => {
  const { showContextMenu } = require("../../menu-popup");
  const Menu = { buildFromTemplate(items) {
    assert.equal(items[0].icon, undefined);
    return { popup({ callback }) { items[0].click(); callback(); } };
  } };
  const nativeImage = { createFromBitmap() { throw new Error("unavailable"); } };
  const show = items => showContextMenu(Menu, items, null, imageMenuWindow().window, nativeImage);
  const item = { id: "rename", label: "Rename", iconMask: new Uint8Array(256) };
  assert.equal(await show([item]), "rename");
  assert.throws(() => show(Array(201).fill(item)), /maximum item limit/);
  assert.throws(() => show([{ ...item, label: "&".repeat(257) }]), /maximum length/);
  assert.throws(() => show([Array.from({ length: 7 }).reduce(submenu => ({ ...item, submenu: [submenu] }), item)]), /Invalid context menu items/);
});

test("W8DT1-08: generic multi-level showContextMenu and main-window default native context menu handle spellcheck, Look Up, clipboard, links, images, and Inspect Element", async () => {
  const { showContextMenu, buildMainWindowContextMenuTemplate, attachMainWindowContextMenu } = require("../../menu-popup");
  const owner = imageMenuWindow();
  let builtTemplate = null;
  let popupOptions = null;
  const Menu = {
    buildFromTemplate(template) {
      builtTemplate = template;
      return { popup(options) { popupOptions = options; } };
    },
  };

  // 1) Multi-level showContextMenu with nested submenu, checkbox, separator
  const promise = showContextMenu(Menu, [
    { id: "copy-md", label: "Copy Markdown" },
    { type: "separator" },
    {
      label: "Export As",
      submenu: [
        { id: "export-pdf", label: "PDF", type: "checkbox", checked: true },
        { id: "export-disabled", label: "Locked", enabled: false },
      ],
    },
  ], { x: 10, y: 20 }, owner.window);
  assert.equal(builtTemplate.length, 3);
  assert.equal(builtTemplate[2].type, "submenu");
  assert.equal(builtTemplate[2].submenu.length, 2);
  builtTemplate[2].submenu[1].click(); // disabled item must not select
  builtTemplate[2].submenu[0].click(); // enabled nested item selects
  popupOptions.callback();
  assert.equal(await promise, "export-pdf");
  assert.equal(require("../../security").assertIpcCapability("minicode:menu:showContextMenu"), "minicode:menu:showContextMenu");

  // 2) Main window default context menu builds spellcheck, Add to Dictionary, macOS Look Up, clipboard, link, image, Inspect Element
  const calls = [];
  const fakeWc = Object.assign(new EventEmitter(), {
    replaceMisspelling: (w) => calls.push(["replace", w]),
    session: { addWordToSpellCheckerDictionary: (w) => calls.push(["addDict", w]) },
    showDefinitionForSelection: () => calls.push(["lookup"]),
    copyImageAt: (x, y) => calls.push(["copyImage", x, y]),
    downloadURL: (u) => calls.push(["download", u]),
    inspectElement: (x, y) => calls.push(["inspect", x, y]),
  });
  const clipboardWrites = [];
  const openedLinks = [];
  const template = buildMainWindowContextMenuTemplate(fakeWc, {
    misspelledWord: "teh",
    dictionarySuggestions: ["the", "ten"],
    selectionText: "teh quick",
    isEditable: true,
    editFlags: { canUndo: true, canRedo: true, canCut: true, canCopy: true, canPaste: true, canDelete: true, canSelectAll: true },
    linkURL: "https://example.org/docs",
    mediaType: "image",
    srcURL: "https://example.org/pic.png",
    x: 120,
    y: 240,
  }, {
    clipboard: { writeText: (t) => clipboardWrites.push(t) },
    shell: { openExternal: (u) => openedLinks.push(u) },
    locale: "en-US",
    platform: "darwin",
  });
  template.find(i => i.label === "the").click();
  template.find(i => i.label === "Add to Dictionary").click();
  template.find(i => i.label?.startsWith("Look Up")).click();
  assert.ok(template.find(i => i.role === "pasteAndMatchStyle"));
  template.find(i => i.label === "Open Link in Browser").click();
  template.find(i => i.label === "Copy Link Address").click();
  template.find(i => i.label === "Copy Image").click();
  template.find(i => i.label === "Copy Image Address").click();
  template.find(i => i.label === "Save Image As…").click();
  template.find(i => i.label === "Inspect Element").click();

  assert.deepEqual(calls, [
    ["replace", "the"],
    ["addDict", "teh"],
    ["lookup"],
    ["copyImage", 120, 240],
    ["download", "https://example.org/pic.png"],
    ["inspect", 120, 240],
  ]);
  assert.deepEqual(openedLinks, ["https://example.org/docs"]);
  assert.deepEqual(clipboardWrites, ["https://example.org/docs", "https://example.org/pic.png"]);

  // 3) attachMainWindowContextMenu wires context-menu listener and detaches cleanly
  let popped = 0;
  const fakeWin = { isDestroyed: () => false, webContents: fakeWc };
  const detach = attachMainWindowContextMenu(fakeWin, {
    Menu: { buildFromTemplate: () => ({ popup: () => { popped += 1; } }) },
    getLocale: () => "en-US",
    platform: "darwin",
  });
  fakeWc.emit("context-menu", {}, { x: 10, y: 10 });
  assert.equal(popped, 1);
  detach();
  fakeWc.emit("context-menu", {}, { x: 10, y: 10 });
  assert.equal(popped, 1);
});

test("DTX-11: popupApplicationMenu guards null menu/submenu/destroyed window and settles when window closes mid-popup", async () => {
  await popupApplicationMenu(null, "file", { isDestroyed: () => false });
  await popupApplicationMenu({ getMenuItemById: () => null }, "file", { isDestroyed: () => false });
  await popupApplicationMenu({ getMenuItemById: () => ({ submenu: null }) }, "file", { isDestroyed: () => false });
  await popupApplicationMenu({ getMenuItemById: () => ({ submenu: { popup() { assert.fail("destroyed window must not popup"); } } }) }, "file", { isDestroyed: () => true });

  const win = Object.assign(new EventEmitter(), {
    destroyed: false,
    focused: 0,
    isDestroyed() { return this.destroyed; },
    focus() { this.focused += 1; },
  });
  const pending = popupApplicationMenu({ getMenuItemById: () => ({ submenu: { popup() {} } }) }, "file", win);
  win.destroyed = true;
  win.emit("closed");
  await pending;
  assert.equal(win.focused, 0);
});
