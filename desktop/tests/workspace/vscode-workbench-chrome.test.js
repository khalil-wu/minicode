"use strict";
const { desktopRoot } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { JSDOM } = require("jsdom");
const { installSourceChrome } = require("../../vscode-workbench-chrome");

async function sourceFixture(t, layout = {}) {
  const dom = new JSDOM('<html><head><title>Original source</title></head><body><div class="monaco-workbench"><div class="part titlebar"></div></div></body></html>', { runScripts: "outside-only" });
  t.after(() => { dom.window.__minicodeSourceChrome?.dispose(); dom.window.close(); });
  const root = dom.window.document.querySelector(".monaco-workbench");
  root.querySelector(".titlebar").getBoundingClientRect = () => ({ height: 35 });
  const commands = new Map(), themes = new Set(), layouts = new Set(), menuItems = [];
  let type = "light";
  const on = listeners => callback => { listeners.add(callback); return { dispose: () => listeners.delete(callback) }; };
  const context = { createKey: () => ({ set() {}, reset() {} }) };
  const themeService = { getColorTheme: () => ({ type }), onDidColorThemeChange: on(themes) };
  const layoutService = { onDidLayoutMainContainer: on(layouts), ...layout };
  const source = {
    IContextKeyService: "context", IThemeService: "theme", IWorkbenchLayoutService: "layout",
    CommandsRegistry: { registerCommand(id, handler) { commands.set(id, handler); return { dispose: () => commands.delete(id) }; } },
    MenuRegistry: { appendMenuItem(menu, item) {
      const registration = { menu, item, dispose() {
        const index = menuItems.indexOf(registration);
        if (index >= 0) menuItems.splice(index, 1);
      } };
      menuItems.push(registration);
      return registration;
    } }, MenuId: { for: id => id, TitleBar: "titlebar" },
    ContextKeyExpr: { true: () => true, has: key => key }, Codicon: { code: { id: "code" }, chatSparkle: { id: "chat-sparkle" } },
    commands: { executeCommand: async (id, ...args) => commands.get(id)({ get: id => ({ context, theme: themeService, layout: layoutService })[id] }, ...args) },
  };
  const state = { epoch: "first", chatOpen: true, nativeInset: 82, labels: { mode: "Mode", chat: "Chat" } };
  const apply = (nextType, colors) => {
    for (const key of Array.from(root.style)) if (key.startsWith("--vscode-")) root.style.removeProperty(key);
    for (const [key, value] of Object.entries(colors)) root.style.setProperty(`--vscode-${key}`, value);
    type = nextType;
  };
  apply("light", { foreground: "#111111", "sideBar-background": "#ffffff", "menu-border": "#dddddd" });
  const install = dom.window.eval(`(${installSourceChrome.toString()})`);
  await install(source, state);
  const bridge = dom.window.__minicodeSourceChrome;
  return { bridge, state, themes, layouts, layoutService, commands, menuItems, source, apply, root,
    theme: (nextType, colors) => { apply(nextType, colors); for (const listener of themes) listener(); } };
}

test("source minimum follows live part constraints even when the current editor is narrower", { timeout: 2000 }, async t => {
  const grid = minimumWidth => {
    const listeners = new Set();
    return { minimumWidth, listeners, onDidChange(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    } };
  };
  let visible = true, taken = 48 + 170;
  const mainContainer = {}, mainContainerDimension = { width: 310 };
  const first = grid(310);
  const f = await sourceFixture(t, {
    mainContainer, mainContainerDimension, workbenchGrid: first,
    editorPartView: { getId: () => "editor", minimumWidth: 92, centeredLayoutWidget: { minimumWidth: 220 } },
    isVisible(id) { assert.equal(id, "editor"); return visible; },
    getMaximumEditorDimensions(container) {
      assert.equal(container, mainContainer);
      return { width: mainContainerDimension.width - taken };
    },
  });
  const initial = f.bridge.drain().chrome;
  assert.equal(initial.sourceMinimumWidth, 438);
  const changed = f.bridge.next();
  taken = 48;
  first.minimumWidth = 268;
  for (const listener of first.listeners) listener();
  const folded = (await changed).chrome;
  assert.equal(folded.sourceMinimumWidth, 268);
  assert.equal(folded.sourceRevision, initial.sourceRevision + 1);
  mainContainerDimension.width = 740;
  for (const listener of f.layouts) listener();
  assert.equal(f.bridge.drain().chrome.sourceRevision, folded.sourceRevision);

  // Layout.applyPartsLayoutState can replace the entire grid while retaining the editor.
  const second = grid(500);
  f.layoutService.workbenchGrid = second;
  for (const listener of f.layouts) listener();
  assert.equal(f.bridge.drain().chrome.sourceMinimumWidth, 500);
  assert.equal(first.listeners.size, 0);
  assert.equal(second.listeners.size, 1);
  visible = false;
  second.minimumWidth = 170;
  for (const listener of second.listeners) listener();
  assert.equal(f.bridge.drain().chrome.sourceMinimumWidth, 170);
  f.bridge.dispose();
  assert.equal(second.listeners.size, 0);
  assert.equal(f.layouts.size, 0);
});

test("floating chat follows editor edges and surrounding rows across density and visibility changes", async t => {
  const { root, bridge, state } = await sourceFixture(t);
  assert.equal(bridge.drain().chrome.floatingChat, undefined);
  root.insertAdjacentHTML("beforeend", '<div class="part editor modal-editor-part"></div><div class="part editor"></div>' +
    '<div class="part banner"></div><div class="part statusbar"></div>');
  const editor = root.querySelector(".part.editor:not(.modal-editor-part)");
  editor.style.cssText = "border: 0.833333px solid rgb(20, 21, 22); border-top-left-radius: 8px";
  root.style.setProperty("--vscode-strokeThickness", "1px");
  root.style.setProperty("--modern-ui-floating-card-margin", "6px");
  root.style.setProperty("--modern-ui-floating-card-outer-margin", "4px");
  root.querySelector(".part.banner").getBoundingClientRect = () => ({ height: 26 });
  const status = root.querySelector(".part.statusbar");
  status.getBoundingClientRect = () => ({ height: 28 });
  const change = bridge.next();
  root.classList.add("floating-panels");
  const card = (await change).chrome.floatingChat;
  assert.deepEqual({ ...card }, {
    gap: 6, outer: 4, top: 26, bottom: 32, radius: 8, stroke: 1, color: "rgb(20, 21, 22)", compact: false,
  });
  status.getBoundingClientRect = () => ({ height: 0 });
  root.classList.add("nostatusbar", "modern-ui-compact");
  root.style.setProperty("--modern-ui-floating-card-margin", "0px");
  root.style.setProperty("--modern-ui-floating-card-outer-margin", "0px");
  editor.style.borderTopLeftRadius = "0px";
  assert.deepEqual({ ...bridge.drain().chrome.floatingChat }, { ...card, gap: 0, outer: 0, bottom: 0, radius: 0, compact: true });
  assert.equal((await bridge.update({ ...state, chatOpen: false })).floatingChat, undefined);
  root.classList.remove("floating-panels");
  assert.equal((await bridge.update(state)).floatingChat, undefined);
});

test("the external chat sash follows the live Code gripper, hover color, sizes and motion", { timeout: 2500 }, async t => {
  const { root, bridge, theme } = await sourceFixture(t);
  root.ownerDocument.head.insertAdjacentHTML("beforeend",
    "<style>.monaco-workbench { --vscode-sash-size: 12px; --vscode-sash-hover-size: 8px; }</style>");
  root.classList.add("modern-ui", "monaco-enable-motion");
  theme("dark", { focusBorder: "#ffaa00", "sash-hoverBorder": "#00ccff", "modernSash-gripForeground": "#ccffaa" });
  const { chrome } = bridge.drain();
  assert.equal(chrome.theme.colors["--vscode-sash-hoverBorder"], "#00ccff");
  assert.equal(chrome.theme.colors["--vscode-modernSash-gripForeground"], "#ccffaa");
  assert.deepEqual({ ...chrome.sash }, { size: 12, hoverSize: 8, modern: true, compact: false, hidden: false, motion: true });
  const idle = bridge.next();
  root.setAttribute("data-sash-grippers-hidden", "");
  assert.equal((await idle).chrome.sash.hidden, true);
  const active = bridge.next();
  root.removeAttribute("data-sash-grippers-hidden");
  assert.equal((await active).chrome.sash.hidden, false);
  root.classList.add("modern-ui-compact");
  root.classList.remove("monaco-enable-motion");
  theme("light", { focusBorder: "#335577" });
  const next = bridge.drain().chrome;
  assert.equal(next.sash.compact, true);
  assert.equal(next.sash.motion, false);
  assert.equal(next.theme.colors["--vscode-sash-hoverBorder"], undefined);
  root.classList.remove("modern-ui");
  assert.equal(bridge.drain().chrome.sash.modern, false);
});

test("sash configuration changes reach the chat boundary without waiting for a resize", { timeout: 2000 }, async t => {
  const listeners = new Set();
  let delay = 0;
  const { bridge, root } = await sourceFixture(t, { configurationService: {
    getValue(key) { assert.equal(key, "workbench.sash.hoverDelay"); return delay; },
    onDidChangeConfiguration(listener) {
      listeners.add(listener);
      return { dispose() { listeners.delete(listener); } };
    },
  } });
  const change = key => {
    for (const listener of listeners) listener({ affectsConfiguration: section => section === key });
  };
  assert.equal(bridge.drain().chrome.sash.hoverDelay, 0);
  const next = bridge.next();
  delay = 725;
  change("workbench.sash.hoverDelay");
  assert.equal((await next).chrome.sash.hoverDelay, 725);
  const resized = bridge.next();
  change("workbench.sash.size");
  // The source contribution may update its style sheet after our listener.
  root.style.setProperty("--vscode-sash-size", "18px");
  root.style.setProperty("--vscode-sash-hover-size", "8px");
  assert.equal((await resized).chrome.sash.size, 18);
  assert.equal(bridge.drain().chrome.sash.hoverSize, 8);
  const pending = bridge.next();
  delay = 500;
  change("editor.fontSize");
  await Promise.resolve();
  bridge.dispose();
  assert.equal(await pending, null);
  assert.equal(listeners.size, 0);
});

test("a pending source grid does not prevent titlebar and theme delivery", async t => {
  const f = await sourceFixture(t, { mainContainerDimension: { width: 740 }, editorPartView: {} });
  const { chrome } = f.bridge.drain();
  assert.equal(chrome.height, 35);
  assert.equal(chrome.sourceMinimumWidth, undefined);
  f.layoutService.workbenchGrid = { minimumWidth: 268 };
  f.theme("dark", { foreground: "#eeeeee" });
  const next = await f.bridge.next();
  assert.equal(next.chrome.theme.type, "dark");
  assert.equal(next.chrome.sourceMinimumWidth, 268);
});

test("only the main editor sees the parent chat at its right edge, without resizing the grid", async t => {
  const chat = "workbench.parts.chat", auxiliary = "workbench.parts.auxiliarybar";
  const calls = [], targetWindow = {};
  const editor = { layout(...box) {
    const service = this.layoutService;
    calls.push({ box, chat: service.isVisible(chat), side: service.getChatPartPosition(),
      auxiliary: service.isVisible(auxiliary, targetWindow) });
  } };
  const leaf = { view: editor, box: { width: 792, height: 811, top: 61, left: 348 } };
  const sibling = { view: { layout: () => assert.fail("unrelated leaf") }, box: leaf.box };
  const f = await sourceFixture(t, {
    isFloatingPanelsEnabled: () => true,
    getChatPartPosition: () => 0,
    isVisible(part, target) {
      assert.equal(this, f.layoutService);
      if (part === auxiliary) assert.equal(target, targetWindow);
      return part === auxiliary;
    },
  });
  const service = f.layoutService;
  editor.layoutService = service;
  service.editorPartView = editor;
  service.workbenchGrid = { getViews: () => ({ children: [sibling, { children: [leaf] }] }) };
  for (const layout of f.layouts) layout();
  assert.deepEqual(calls, [{ box: [792, 811, 61, 348], chat: true, side: 1, auxiliary: true }]);
  assert.equal(service.isVisible(chat), false);
  assert.equal(service.getChatPartPosition(), 0);
  await f.bridge.update({ ...f.state, nativeInset: 0 });
  f.bridge.drain();
  assert.equal(calls.length, 1, "polling and inset changes do not relayout the editor");
  editor.layout(220, 811, 61, 218);
  assert.deepEqual(calls.at(-1), { box: [220, 811, 61, 218], chat: true, side: 1, auxiliary: true });
  leaf.box = { width: 220, height: 811, top: 61, left: 218 };
  await f.bridge.update({ ...f.state, chatOpen: false });
  assert.deepEqual(calls.at(-1), { box: [220, 811, 61, 218], chat: false, side: 0, auxiliary: true });
  assert.equal(editor.layoutService, service);
  leaf.cachedVisibleSize = 220;
  await f.bridge.update(f.state);
  assert.equal(calls.length, 3, "a hidden leaf waits for its next grid layout");
  delete leaf.cachedVisibleSize;
  editor.layout(220, 811, 61, 218);
  assert.equal(calls.at(-1).chat, true);
  f.bridge.dispose();
  assert.equal(editor.layoutService, service);
  assert.equal(calls.at(-1).chat, false);
});

test("the macOS Code titlebar reserves the overflow menu only while it shares the row with navigation", async t => {
  const { root, bridge } = await sourceFixture(t);
  root.classList.add("web", "mac");
  root.querySelector(".titlebar").innerHTML =
    '<div class="titlebar-container has-center"><div class="titlebar-left">' +
    '<div class="window-controls-container"></div><div class="menubar"></div></div></div>';
  const left = root.querySelector(".titlebar-left");
  const menu = left.querySelector(".menubar");
  const minimum = () => root.ownerDocument.defaultView.getComputedStyle(left).minWidth;
  const original = minimum();
  menu.classList.add("overflow-menu-only");
  assert.equal(minimum(), "min-content");
  menu.classList.remove("overflow-menu-only");
  assert.equal(minimum(), original, "expanded menus retain VS Code's overflow sizing");
  menu.classList.add("overflow-menu-only");
  left.parentElement.classList.remove("has-center");
  assert.equal(minimum(), original);
  left.parentElement.classList.add("has-center");
  root.classList.remove("mac");
  assert.equal(minimum(), original);
  root.classList.add("mac");
  assert.equal(minimum(), "min-content");
  menu.remove();
  assert.equal(minimum(), "min-content", "the native window controls also need space without a menu");
  bridge.dispose();
  assert.equal(minimum(), original);
});

test("narrow title actions use the source toolbar's overflow and follow navigation and toolbar replacement", async t => {
  const f = await sourceFixture(t);
  const { root, bridge } = f;
  const dom = root.ownerDocument.defaultView;
  const observers = new Set();
  dom.ResizeObserver = class {
    constructor(callback) { this.callback = callback; this.targets = []; observers.add(this); }
    observe(node) { this.targets.push(node); }
    disconnect() { observers.delete(this); }
  };
  const rootContainer = root.querySelector(".titlebar");
  rootContainer.innerHTML = '<div></div><div style="margin:0 10px"><div class="command-center-center" style="margin:0 6px"></div></div><div></div>';
  const [leftContent, centerContent, actionToolBarElement] = rootContainer.children;
  const picker = centerContent.firstChild;
  let width = 268;
  rootContainer.getBoundingClientRect = () => ({ height: 35, right: width });
  leftContent.getBoundingClientRect = () => ({ right: 124 });
  picker.getBoundingClientRect = () => ({ left: 192, height: 24, width: 2 });
  const makeBar = () => ({ options: {}, widths: [], relayout() { this.widths.push(this.options.responsiveBehavior.getAvailableWidth()); } });
  const bar = makeBar();
  const title = f.layoutService.titleBarPartView = { rootContainer, leftContent, centerContent, actionToolBarElement, actionToolBar: bar };
  bridge.drain();
  bridge.drain();
  const behavior = bar.options.responsiveBehavior;
  assert.equal(behavior.enabled, true);
  assert.equal(behavior.kind, "all");
  assert.equal(behavior.reserveMinWidth, false);
  assert(behavior.overflowsLast({ id: "_minicode.shell.chat" }));
  assert(!behavior.overflowsLast({ id: "workbench.action.togglePanel" }));
  assert.deepEqual(bar.widths, [36], "polling does not refit a stable toolbar");
  assert.equal(observers.size, 1);
  const [observer] = observers;
  assert.deepEqual(observer.targets, [rootContainer, leftContent]);
  width = 480;
  observer.callback();
  assert.deepEqual(bar.widths, [36, 248]);
  picker.remove();
  await Promise.resolve();
  assert.deepEqual(bar.widths, [36, 248, 336]);
  const next = title.actionToolBar = makeBar();
  actionToolBarElement.appendChild(root.ownerDocument.createElement("div"));
  await Promise.resolve();
  assert(!observers.has(observer));
  assert.equal(observers.size, 1);
  assert.equal(bar.options.responsiveBehavior, undefined);
  assert.deepEqual(next.widths, [336]);
  bridge.dispose();
  centerContent.appendChild(picker);
  await Promise.resolve();
  assert.equal(observers.size, 0);
  assert.deepEqual(next.widths, [336, Infinity], "all actions restored before releasing the live toolbar");
  assert.equal(next.options.responsiveBehavior, undefined);
});

test("a collapsed menu and native controls preserve a clickable command center after hiding the activity bar", async t => {
  const f = await sourceFixture(t, { mainContainerDimension: { width: 220 }, workbenchGrid: { minimumWidth: 220 } });
  const dom = f.root.ownerDocument.defaultView;
  let resize;
  dom.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe() {}
    disconnect() {}
  };
  const rootContainer = f.root.querySelector(".titlebar");
  rootContainer.innerHTML = '<div><div class="window-controls-container"></div><div class="menubar overflow-menu-only" style="margin-left:4px"></div></div>' +
    '<div style="margin:0 10px"><div class="command-center-center" style="margin:0 6px"></div></div><div style="padding-right:4px"></div>';
  const [leftContent, centerContent, actionToolBarElement] = rootContainer.children;
  const [controls, menu] = leftContent.children;
  controls.getBoundingClientRect = () => ({ width: 82 });
  menu.getBoundingClientRect = () => ({ width: 38 });
  centerContent.getBoundingClientRect = () => ({ left: 134 });
  const picker = centerContent.firstChild;
  picker.getBoundingClientRect = () => ({ left: 192, width: 2, height: 24 });
  f.layoutService.titleBarPartView = { rootContainer, leftContent, centerContent, actionToolBarElement,
    actionToolBar: { options: {}, relayout() {} } };
  const minimum = () => f.bridge.drain().chrome.sourceMinimumWidth;
  assert.equal(minimum(), 262, "keep the original navigation, a square search target and More Actions");
  f.layoutService.workbenchGrid.minimumWidth = 438;
  assert.equal(minimum(), 438, "a wider editor grid still wins");
  f.layoutService.workbenchGrid.minimumWidth = 220;
  assert.equal(minimum(), 262);
  const changed = f.bridge.next();
  menu.remove();
  resize();
  assert.equal((await changed).chrome.sourceMinimumWidth, 220, "removing the menu releases the extra space");
  leftContent.appendChild(menu);
  assert.equal(minimum(), 262);
  picker.remove();
  assert.equal(minimum(), 220, "plain window titles have no command center to reserve");
});

test("source titlebar keeps one mode menu and a distinct chat toggle through locale and visibility changes", async t => {
  const f = await sourceFixture(t);
  const titlebarItems = () => f.menuItems.filter(entry => entry.menu === "titlebar").map(entry => entry.item);
  const original = titlebarItems();
  assert.deepEqual(original.map(item => item.command?.id ?? item.submenu), ["MiniCodeSourceMode", "_minicode.shell.chat"]);
  assert.equal(original[1].command.icon, f.source.Codicon.chatSparkle);
  assert.equal(original[1].command.toggled, "minicode.shell.chatVisible");
  await f.bridge.update({ ...f.state, chatOpen: false });
  assert.equal(titlebarItems()[1], original[1], "visibility changes retain the original action");
  await f.bridge.update({ ...f.state, labels: { mode: "切换工作模式", chat: "聊天" } });
  assert.deepEqual(titlebarItems().map(item => item.command?.title ?? item.title), ["切换工作模式", "聊天"]);
  assert.equal(f.menuItems.filter(entry => entry.menu === "MiniCodeSourceMode").length, 2);
  f.bridge.dispose();
  assert.equal(f.menuItems.length, 0);
});

test("the live source theme event wakes the existing next waiter with a replacement snapshot", { timeout: 2000 }, async t => {
  const f = await sourceFixture(t);
  const before = f.bridge.drain();
  const pending = f.bridge.next();
  f.theme("dark", { foreground: "#eeeeee", "sideBar-background": "#181818" });
  let timer;
  t.after(() => clearTimeout(timer));
  const update = await Promise.race([pending, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("theme event did not wake the source stream")), 500);
  })]);
  clearTimeout(timer);
  assert.equal(update.epoch, "first");
  assert.equal(update.chrome.sourceRevision, before.chrome.sourceRevision + 1);
  assert.equal(update.chrome.theme.type, "dark");
  assert.equal(update.chrome.theme.colors["--vscode-foreground"], "#eeeeee");
  assert.equal("--vscode-menu-border" in update.chrome.theme.colors, false, "a missing new role must not retain a previous theme color");
  assert.equal(update.actions.length, 0, "theme updates are state, not invented shell actions");
});

test("source theme bursts coalesce, presentation changes wake next, and dispose releases its pending consumer", async t => {
  const f = await sourceFixture(t);
  f.bridge.drain();
  f.theme("dark", { foreground: "#eeeeee" });
  f.theme("hcLight", { foreground: "#000000", contrastBorder: "#111111" });
  const update = await f.bridge.next();
  assert.equal(update.chrome.theme.type, "hcLight");
  assert.equal(update.chrome.theme.colors["--vscode-foreground"], "#000000");
  assert.equal(update.chrome.border, "#111111", "the source auxiliary bar uses contrastBorder as its fallback");
  const revision = update.chrome.sourceRevision;
  const next = f.bridge.next();
  const current = await f.bridge.update({ ...f.state, epoch: "successor" });
  const successor = await next;
  assert.equal(successor.epoch, "successor");
  assert.equal(current.sourceRevision, revision, "unchanged roles retain their snapshot revision");
  assert.equal(successor.chrome.sourceRevision, current.sourceRevision, "every existing source return shares the same revision");
  const disposing = f.bridge.next();
  f.bridge.dispose();
  assert.equal(await disposing, null);
  assert.equal(f.themes.size, 0); assert.equal(f.layouts.size, 0);
});

test("unchanged theme events leave next pending while real registered source actions still wake it", async t => {
  const f = await sourceFixture(t);
  f.bridge.drain();
  let settled = false;
  const next = f.bridge.next().then(value => { settled = true; return value; });
  for (const listener of f.themes) listener();
  await Promise.resolve();
  assert.equal(settled, false);
  await f.source.commands.executeCommand("_minicode.shell.chat");
  const update = await next;
  assert.deepEqual(JSON.parse(JSON.stringify(update.actions)), [{ kind: "toggle-chat", epoch: "first" }]);
});

test("the actual isolated preload delivers source chrome state and removes only the owned subscription", () => {
  const ipc = new EventEmitter(), exposed = new Map();
  let parentZoom = 1.1;
  ipc.sendSync = () => undefined;
  const root = { dataset: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    process: { env: {}, argv: [], platform: "darwin", arch: "arm64", contextIsolated: true },
    window: { addEventListener() {} }, document: { documentElement: root },
    require(name) {
      assert.equal(name, "electron");
      return { ipcRenderer: ipc, webFrame: { getZoomFactor: () => parentZoom }, contextBridge: { exposeInMainWorld: (name, value) => exposed.set(name, value) } };
    },
  });
  const api = exposed.get("__MINICODE_RUNTIME__").desktop.vscodeWorkbench;
  assert.equal(api.getParentZoomFactor(), 1.1);
  parentZoom = 1.2;
  assert.equal(api.getParentZoomFactor(), 1.2);
  const received = [], retained = [];
  const unsubscribe = api.onChromeChange(value => received.push(value));
  const other = api.onChromeChange(value => retained.push(value));
  const update = { workspaceRoot: "/workspace", serverPid: 42, presentationId: "owned", chrome: { height: 35, theme: { type: "dark", colors: {} } } };
  ipc.emit("minicode:vscodeWorkbench:chromeChanged", { sender: "private event" }, update);
  assert.deepEqual(received, [update]);
  unsubscribe();
  ipc.emit("minicode:vscodeWorkbench:chromeChanged", {}, update);
  assert.deepEqual(received, [update]); assert.deepEqual(retained, [update, update]);
  other();
  assert.equal(ipc.listenerCount("minicode:vscodeWorkbench:chromeChanged"), 0);
});
