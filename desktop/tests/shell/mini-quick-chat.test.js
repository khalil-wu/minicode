"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { createMiniQuickChat, quickChatEnabled, QUICK_CHAT_GATE } = require("../../mini-quick-chat");

const target = { processId: 101, windowNumber: 22, appName: "Browser", bundleIdentifier: "fixture.browser", windowTitle: "Original" };
const runtime = { apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000", runtimeToken: "fixture-token", revision: 1 };
const route = { allowed: true, canAccept: true, isNewChatRoute: true, conversationId: null, draftId: "mini-input", workspaceRoot: "", appMode: "cowork" };
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function fixture(t, options = {}) {
  const windows = [], sent = [], calls = [], closed = [], errors = [], released = [];
  const control = { gate: true, focused: null, frontmost: async () => target, intro: true, load: null };
  class Window extends EventEmitter {
    static getFocusedWindow() { return control.focused; }
    constructor(settings) {
      super(); this.settings = settings; this.visible = false; this.dead = false; this.bounds = settings;
      this.webContents = Object.assign(new EventEmitter(), { id: windows.length + 100, mainFrame: {},
        setWindowOpenHandler: value => { this.openHandler = value; },
        send: (channel, payload) => sent.push({ window: this, channel, payload }),
        reload: () => { this.reloadCount = (this.reloadCount || 0) + 1; },
        reloadIgnoringCache: () => { this.forceReloadCount = (this.forceReloadCount || 0) + 1; },
      });
      windows.push(this);
    }
    isDestroyed() { return this.dead; }
    isVisible() { return this.visible; }
    setMenuBarVisibility() {}
    setAlwaysOnTop(...args) { this.alwaysOnTop = args; }
    setVisibleOnAllWorkspaces(...args) { this.allWorkspaces = args; }
    setFocusable(value) { this.focusable = value; }
    showInactive() { calls.push("show"); this.visible = true; }
    focus() { calls.push("focus"); control.focused = this; }
    hide() { calls.push("hide"); this.visible = false; }
    getBounds() { return this.bounds; }
    setBounds(bounds) { this.bounds = bounds; }
    async loadURL(url) { this.loaded = url; if (control.load) await control.load.promise; }
    async loadFile(file) { this.loaded = file; if (control.load) await control.load.promise; }
    close() {
      const event = { prevented: false, preventDefault() { this.prevented = true; } };
      this.emit("close", event);
      if (event.prevented) return;
      const unload = { prevented: false, preventDefault() { this.prevented = true; } };
      this.emit("beforeunload", unload);
      if (!unload.prevented) this.destroy();
    }
    destroy() { if (this.dead) return; this.dead = true; this.visible = false; this.emit("closed"); }
  }
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "window-manager.js"), "utf8"), {
    module: moduleBox, process, __dirname: desktopRoot, Buffer, URL, console, setTimeout, clearTimeout,
    require: name => name === "electron" ? { BrowserWindow: Window, shell: {}, app: {} } : requireDesktop(name),
  });
  const windowManager = moduleBox.exports;
  windowManager.init({ frontendDevUrl: "http://127.0.0.1:5173/" });
  const manager = createMiniQuickChat({ BrowserWindow: Window, screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
    windowManager, getRuntimeConfig: () => runtime, readFeatureGate: gate => { assert.equal(gate, QUICK_CHAT_GATE); return control.gate; },
    getAppshotState: () => ({ hasAcceptedIntro: control.intro }),
    frontmostWindow: () => { calls.push("frontmost"); return control.frontmost(); },
    onRouteReleased: sender => released.push(sender), onClosed: record => closed.push(record), onError: error => errors.push(error),
    platform: "darwin", ...options });
  t.after(() => { for (const window of windows) if (!window.isDestroyed()) window.destroy(); });
  return { manager, windowManager, windows, control, calls, sent, closed, errors, released };
}

test("the real gate and supported platforms are required; pet/popout visibility cannot enable QuickChat", async t => {
  assert.equal(quickChatEnabled("darwin", () => undefined), false);
  assert.equal(quickChatEnabled("darwin", () => "true"), false);
  assert.equal(quickChatEnabled("win32", () => true), true);
  assert.equal(quickChatEnabled("linux", () => true), true);
  assert.equal(quickChatEnabled("win32", () => false), false);
  assert.equal(quickChatEnabled("freebsd", () => true), false);
  const f = fixture(t); f.control.gate = false;
  assert.equal(await f.manager.open(), false); assert.equal(f.windows.length, 0); assert.deepEqual(f.calls, []);
  assert.equal(f.manager.handleQuickChatAppshotShortcut(null, { preferVisibleMini: true }), false);
});
test("the Mini keeps an independent scoped owner and a sandboxed dedicated entry", async t => {
  const f = fixture(t); await f.manager.open();
  const window = f.windows[0], record = f.windowManager.getAuxiliaryWindowRecord(window);
  assert.equal(record.kind, "mini-quick-chat"); assert.equal(record.windowOwnerId, "mini-quick-chat");
  assert.match(record.windowBindingToken, /^[a-f0-9]{64}$/);
  assert.equal(f.windowManager.getWindowForSender(window.webContents), null);
  assert.equal(f.windowManager.getAuxiliaryWindowForSender(window.webContents, "pet"), null);
  assert.equal(f.windowManager.getAuxiliaryWindowForSender(window.webContents, "mini-quick-chat"), window);
  assert.equal(f.windowManager.getAuxiliaryWindowRecordByInstanceId(record.windowInstanceId, "mini-quick-chat"), record);
  assert.equal(f.windowManager.getAuxiliaryWindowRecordByInstanceId(record.windowInstanceId, "pet"), null);
  assert.equal(f.windowManager.getWindowRecordByInstanceId(record.windowInstanceId), null);
  assert.equal(f.windowManager.getMainWindows().length, 0);
  assert.equal(window.loaded, "http://127.0.0.1:5173/mini-quick-chat.html");
  assert.equal(window.settings.webPreferences.sandbox, true); assert.equal(window.settings.webPreferences.webviewTag, false);
  assert.match(window.settings.webPreferences.preload, /mini-quick-chat-preload\.js$/);
  assert.deepEqual(f.calls.slice(0, 3), ["frontmost", "show", "focus"]);
  assert.equal(window.openHandler().action, "deny");
});
test("hide and user close retain the same renderer, draft slot and binding; reopening reads the external target first", async t => {
  const f = fixture(t); await f.manager.open();
  const window = f.windows[0], record = f.windowManager.getAuxiliaryWindowRecord(window);
  window.webContents.authoredDraft = "未发送的文字"; f.manager.publishRoute(route);
  window.close();
  assert.equal(window.isVisible(), false); assert.equal(window.isDestroyed(), false);
  assert.equal(window.webContents.authoredDraft, "未发送的文字");
  await f.manager.open();
  assert.equal(f.windows.length, 1); assert.equal(f.windowManager.getAuxiliaryWindowRecord(window), record);
  assert.equal(f.calls.at(-3), "frontmost"); assert.equal(f.calls.at(-1), "focus");
  assert.equal(f.sent.filter(event => event.channel === "minicode:miniQuickChat:focus").length, 2);
});
test("explicit wake and hide preserve the main window focus and cancel a pending wake", async t => {
  const f = fixture(t);
  assert.equal(await f.manager.wake(), true);
  const window = f.windows[0];
  window.webContents.authoredDraft = "Unsent mini draft";
  const main = f.control.focused = {};
  const before = f.calls.length;
  assert.equal(await f.manager.wake(), true);
  assert.equal(f.calls.length, before);
  assert.equal(f.manager.hide(), true);
  assert.equal(f.manager.hide(), false);
  assert.equal(f.control.focused, main);
  assert.deepEqual(f.calls.slice(before), ["hide"]);
  const pending = deferred();
  f.control.frontmost = () => pending.promise;
  const waking = f.manager.wake();
  f.manager.hide();
  pending.resolve(target);
  assert.equal(await waking, false);
  assert.equal(window.isVisible(), false);
  assert.equal(await f.manager.wake(), true);
  assert.equal(f.manager.getWindow(), window);
  assert.equal(window.webContents.authoredDraft, "Unsent mini draft");
});
test("availability changes revoke readiness and navigation releases only the Mini's actual capture route", async t => {
  const f = fixture(t); await f.manager.open(); f.manager.publishRoute(route);
  const window = f.windows[0];
  f.manager.publishRoute({ ...route, canAccept: false });
  assert.equal(f.manager.handleQuickChatAppshotShortcut(), false);
  f.manager.publishRoute(route);
  window.webContents.emit("did-start-navigation", {}, window.loaded, false, true);
  assert.equal(f.manager.handleQuickChatAppshotShortcut(), false); assert.deepEqual(f.released, [window.webContents.id]);
  f.manager.publishRoute(route);
  f.manager.publishAppshotState({ quickChatEnabled: false });
  assert.equal(f.sent.at(-1).payload.quickChatEnabled, false);
});
test("shortcuts preserve the external target and explicit thread target without focusing a main/popout window", async t => {
  const f = fixture(t); await f.manager.open(); f.manager.publishRoute(route);
  const threadTarget = { hostId: "local", conversationId: "existing-task" };
  assert.equal(f.manager.handleQuickChatAppshotShortcut(threadTarget), true);
  await tick();
  assert.deepEqual(f.sent.filter(event => event.channel === "minicode:appshots:shortcut").at(-1).payload,
    { destination: "current", target, threadTarget });
  assert.equal(f.calls.filter(call => call === "frontmost").length, 1);
  f.control.focused = {};
  assert.equal(f.manager.handleQuickChatAppshotShortcut(threadTarget), false);
  f.control.intro = false;
  assert.equal(f.manager.handleQuickChatAppshotShortcut(threadTarget, { preferVisibleMini: true }), false);
});
test("only prefer-visible-Mini falls back when an accepted asynchronous Mini capture loses its receiver", async t => {
  const f = fixture(t), pending = deferred();
  f.control.frontmost = async () => null;
  await f.manager.open(); f.manager.publishRoute(route);
  f.control.frontmost = () => pending.promise;
  let fallback = 0;
  assert.equal(f.manager.handleQuickChatAppshotShortcut(null, { preferVisibleMini: true, onUnavailable: () => fallback++ }), true);
  f.manager.hide(); pending.resolve(target); await tick();
  assert.equal(fallback, 1); assert.equal(f.sent.some(event => event.channel === "minicode:appshots:shortcut"), false);
  await f.manager.open(); f.manager.publishRoute(route);
  f.control.gate = false;
  assert.equal(f.manager.handleQuickChatAppshotShortcut(null, { preferVisibleMini: true, onUnavailable: () => fallback++ }), false);
  assert.equal(fallback, 1);
});
test("a newer focus request, hiding or disposing cancels an unfinished open before it can take focus", async t => {
  const f = fixture(t), pending = deferred();
  f.control.frontmost = () => pending.promise;
  const opening = f.manager.open(); f.manager.hide(); pending.resolve(target);
  assert.equal(await opening, false); assert.equal(f.windows.length, 0);
  const closing = deferred(); f.control.frontmost = () => closing.promise;
  const again = f.manager.open(); await f.manager.dispose(); closing.resolve(target);
  assert.equal(await again, false); assert.equal(f.windows.length, 0);
});
test("concurrent opens share creation and the latest request owns focus", async t => {
  const f = fixture(t); f.control.load = deferred();
  const first = f.manager.open(); await tick();
  const second = f.manager.open(); await tick();
  assert.equal(f.windows.length, 1); f.control.load.resolve();
  assert.equal(await first, false); assert.equal(await second, true); assert.equal(f.calls.filter(call => call === "focus").length, 1);
});
test("final close waits for the same scoped unload receipt and never bypasses a pending draft commit", async t => {
  const f = fixture(t); await f.manager.open();
  const window = f.windows[0]; let intent;
  const barrier = event => { event.preventDefault(); intent = f.windowManager.captureUnloadIntent(window); };
  window.on("beforeunload", barrier);
  let completed = false; const closing = f.manager.dispose().then(() => { completed = true; });
  await tick(); assert.equal(completed, false); assert.equal(intent.action, "close");
  assert.equal(f.windowManager.resumeUnload(window, "another-receipt"), false);
  window.removeListener("beforeunload", barrier);
  assert.equal(f.windowManager.resumeUnload(window, intent.id), true); await closing;
  assert.equal(f.closed.length, 1); assert.equal(f.windowManager.getAuxiliaryWindows().length, 0);
});
test("actual renderer dimensions set native integer bounds and scoped reload resumes its original owner", async t => {
  const f = fixture(t); await f.manager.open(); const window = f.windows[0];
  f.manager.resize({ width: 362.1, height: 148.3 });
  assert.equal(window.getBounds().width, 363); assert.equal(window.getBounds().height, 149);
  const intent = f.windowManager.captureUnloadIntent(window); assert.equal(intent.action, "reload");
  assert.equal(f.windowManager.resumeUnload(window, intent.id), true); assert.equal(window.reloadCount, 1);
});

test("main.js wires readFeatureGate to desktopPreferences.readDesktopFeatureGate rather than hardcoded false", () => {
  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  assert.equal(mainSource.includes("readFeatureGate: () => false"), false);
  assert.match(mainSource, /readFeatureGate:\s*gate\s*=>\s*desktopPreferences\.readDesktopFeatureGate\(gate\)/);
  const preferences = require("../../preferences");
  assert.equal(quickChatEnabled("darwin", gate => preferences.readDesktopFeatureGate(gate, { preferencesSnapshot: { miniQuickChatEnabled: true }, env: {} })), true);
  assert.equal(quickChatEnabled("darwin", gate => preferences.readDesktopFeatureGate(gate, { preferencesSnapshot: { miniQuickChatEnabled: false }, env: {} })), false);
});

test("SKL-03 & W11DESK-11: global openAvatarOverlay hotkey clears a conflicting default, runs 3-state toggle, restores external focus, and guards resize()", async t => {
  const { detectMacQuickChatHotkeyConflictsAsync, DEFAULT_MAC_HOTKEY } = require("../../mini-quick-chat");

  // 1) macOS conflict detector spots Raycast Option+Space plist
  const conflict = await detectMacQuickChatHotkeyConflictsAsync({
    platform: "darwin",
    readPlistText: (p) => p.includes("raycast") ? "<key>raycastGlobalHotkey</key><string>Option-49</string>" : "",
  });
  assert.equal(conflict.conflicted, true);
  assert.deepEqual(conflict.conflicts, ["Raycast"]);

  // 2) Default macOS Alt+Space conflict clears default binding without fabricating an unrequested fallback;
  // explicit user Alt+Space skips default conflict detection and registers Alt+Space; 3-state toggle + external focus restore works.
  const registered = new Map();
  const unregistered = [];
  const restoredTargets = [];
  let detectorCalls = 0;
  const globalShortcut = {
    register(acc, cb) { registered.set(acc, cb); return true; },
    unregister(acc) { unregistered.push(acc); registered.delete(acc); },
  };
  const f = fixture(t, {
    globalShortcut,
    detectHotkeyConflictsAsync: async () => {
      detectorCalls += 1;
      return conflict;
    },
    restoreExternalFocus: (extTarget) => { restoredTargets.push(extTarget); },
  });

  // resize() safely returns false before window creation or on invalid bounds
  assert.equal(f.manager.resize({ width: 300, height: 100 }), false);

  // DESK-019: Default binding (null) + Raycast conflict -> clears default binding (no fallback registered)
  const hkState = await f.manager.registerGlobalHotkeyAsync(null);
  assert.equal(detectorCalls, 1);
  assert.equal(hkState.registeredAccelerator, null);
  assert.equal(hkState.conflict.desired, DEFAULT_MAC_HOTKEY);
  assert.equal(hkState.conflict.reason, "launcher-conflict");
  assert.deepEqual(hkState.conflict.conflicts, ["Raycast"]);
  assert.equal(registered.size, 0);

  // DESK-019: Explicit Alt+Space skips default conflict detector and registers Alt+Space directly
  const explicitState = await f.manager.registerGlobalHotkeyAsync(DEFAULT_MAC_HOTKEY);
  assert.equal(detectorCalls, 1, "explicit binding must NOT invoke default conflict detector");
  assert.equal(explicitState.registeredAccelerator, DEFAULT_MAC_HOTKEY);
  assert.equal(explicitState.conflict, null);
  assert.equal(registered.has(DEFAULT_MAC_HOTKEY), true);

  // DESK-020: prepareClose unregisters hotkey; cancelClose immediately re-registers it
  f.manager.prepareClose();
  assert.equal(registered.size, 0);
  assert.equal(f.manager.getHotkeyState().registeredAccelerator, null);
  const restoredAfterCancel = f.manager.cancelClose();
  assert.equal(restoredAfterCancel.registeredAccelerator, DEFAULT_MAC_HOTKEY);
  assert.equal(registered.has(DEFAULT_MAC_HOTKEY), true);

  // State 1: Closed -> Open & focus
  const r1 = await f.manager.toggleFromHotkey();
  assert.equal(r1.state, "opened");
  assert.equal(f.manager.isOpen(), true);
  assert.equal(f.manager.resize({ width: -10, height: 100 }), false);
  assert.equal(f.manager.resize({ width: 350, height: 120 }), true);

  // State 2: Visible but unfocused -> Focus without hiding
  f.control.focused = null;
  const r2 = await f.manager.toggleFromHotkey();
  assert.equal(r2.state, "focused");
  assert.equal(f.manager.isOpen(), true);

  // State 3: Visible and focused -> Hide and restore external foreground focus
  f.control.focused = f.windows[0];
  const r3 = await f.manager.toggleFromHotkey();
  assert.equal(r3.state, "hidden");
  assert.equal(r3.restoredExternalFocus, true);
  assert.equal(f.manager.isOpen(), false);
  assert.deepEqual(restoredTargets, [target]);
  assert.ok(f.sent.some(m => m.channel === "minicode:miniQuickChat:overlayAction" && m.payload.action === "toggle-quick-chat"));

  // dispose unregisters OS global hotkey
  await f.manager.dispose();
  assert.ok(unregistered.includes(DEFAULT_MAC_HOTKEY));
  assert.equal(registered.size, 0);
});

test("DESK-019: the OS rejecting a configured Quick Chat shortcut does not register another key", async t => {
  const attempts = [];
  const f = fixture(t, {
    globalShortcut: { register(acc) { attempts.push(acc); return false; } },
    detectHotkeyConflictsAsync: async () => assert.fail("explicit shortcuts skip default detection"),
  });
  const state = await f.manager.registerGlobalHotkeyAsync("Alt+Space");
  assert.deepEqual(attempts, ["Alt+Space"]);
  assert.equal(state.configuredHotkey, "Alt+Space");
  assert.equal(state.registeredAccelerator, null);
  assert.equal(state.conflict.reason, "registration-failed");
  assert.equal(state.conflict.desired, "Alt+Space");
  const cleared = await f.manager.registerGlobalHotkeyAsync("");
  assert.equal(cleared.conflict, null);
  assert.equal(cleared.registeredAccelerator, null);
  assert.deepEqual(attempts, ["Alt+Space"]);
});

test("W10DW3-06: cross-platform Super+Alt+P, async plutil binary-plist Alfred/Raycast detection, and clearing stale previousExternalTarget to never hide MiniCode main window", async t => {
  const {
    detectMacQuickChatHotkeyConflictsAsync,
    DEFAULT_OTHER_HOTKEY,
  } = require("../../mini-quick-chat");

  // 1) Cross-platform win32/linux registerGlobalHotkeyAsync registers Super+Alt+P
  for (const plat of ["win32", "linux"]) {
    const registered = [];
    const f = fixture(t, {
      platform: plat,
      globalShortcut: {
        register(acc) { registered.push(acc); return true; },
        unregister() {},
      },
    });
    const st = await f.manager.registerGlobalHotkeyAsync(null);
    assert.equal(st.enabled, true, `${plat} must enable Quick Chat`);
    assert.equal(st.defaultHotkey, DEFAULT_OTHER_HOTKEY);
    assert.equal(st.registeredAccelerator, DEFAULT_OTHER_HOTKEY);
    assert.deepEqual(registered, [DEFAULT_OTHER_HOTKEY]);
    await f.manager.dispose();
  }

  // 2) Async plutil JSON parsing accurately catches BOTH Alfred binary plist (key:49, mod:524288) and Raycast
  const plutilCalls = [];
  const conflictResult = await detectMacQuickChatHotkeyConflictsAsync({
    platform: "darwin",
    fsModule: { promises: { access: async () => {} } },
    execFile: (cmd, args, _opts, cb) => {
      assert.equal(cmd, "plutil");
      assert.deepEqual(args.slice(0, 4), ["-convert", "json", "-o", "-"]);
      const plistPath = args[4];
      plutilCalls.push(plistPath);
      if (plistPath.includes("Alfred")) {
        cb(null, JSON.stringify({ "hotkey.default": { key: 49, mod: 524288 } }));
      } else if (plistPath.includes("raycast")) {
        cb(null, JSON.stringify({ raycastGlobalHotkey: "Option-49" }));
      } else {
        cb(null, "{}");
      }
    },
  });
  assert.equal(plutilCalls.length, 2);
  assert.equal(conflictResult.conflicted, true);
  assert.deepEqual(conflictResult.conflicts, ["Raycast", "Alfred"]);

  // Async macOS registration uses detectHotkeyConflictsAsync and clears default binding on conflict (no unrequested fallback)
  const macRegistered = [];
  let asyncDetectorCalls = 0;
  const fMac = fixture(t, {
    platform: "darwin",
    globalShortcut: {
      register(acc) { macRegistered.push(acc); return true; },
      unregister() {},
    },
    detectHotkeyConflictsAsync: async () => {
      asyncDetectorCalls += 1;
      return { conflicted: true, conflicts: ["Alfred"] };
    },
  });
  const macHk = await fMac.manager.registerGlobalHotkeyAsync(null);
  assert.equal(asyncDetectorCalls, 1);
  assert.equal(macHk.registeredAccelerator, null);
  assert.equal(macHk.conflict.reason, "launcher-conflict");
  assert.deepEqual(macHk.conflict.conflicts, ["Alfred"]);
  assert.deepEqual(macRegistered, []);
  // Explicit Alt+Space via async registration bypasses default conflict detector
  const macExplicit = await fMac.manager.registerGlobalHotkeyAsync("Alt+Space");
  assert.equal(asyncDetectorCalls, 1);
  assert.equal(macExplicit.registeredAccelerator, "Alt+Space");
  assert.deepEqual(macRegistered, ["Alt+Space"]);
  await fMac.manager.dispose();

  // 3) Stale previousExternalTarget must be cleared when reopened from MiniCode main window so closing NEVER calls app.hide()
  let appHideCalls = 0;
  const fFocus = fixture(t, {
    platform: "darwin",
    app: { hide() { appHideCalls++; } },
  });
  // First open from external app (frontmostWindow returns `target`)
  fFocus.control.frontmost = async () => target;
  await fFocus.manager.toggleFromHotkey(); // opened from external
  fFocus.control.focused = fFocus.windows[0];
  const hideExternal = await fFocus.manager.toggleFromHotkey();
  assert.equal(hideExternal.restoredExternalFocus, true);
  assert.equal(appHideCalls, 1, "closing after external launch may hide app to return focus to external app");

  // Second open from inside MiniCode main window (frontmostWindow returns null)
  fFocus.control.frontmost = async () => null;
  await fFocus.manager.toggleFromHotkey(); // opened from MiniCode itself
  fFocus.control.focused = fFocus.windows[0];
  const hideInternal = await fFocus.manager.toggleFromHotkey();
  assert.equal(hideInternal.state, "hidden");
  assert.equal(hideInternal.restoredExternalFocus, false, "must NOT report restoring external focus when opened from MiniCode");
  assert.equal(appHideCalls, 1, "closing Quick Chat opened from MiniCode must NEVER call app.hide() on the main window");

  // 4) main.js uses async hotkey registration at startup
  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  assert.match(mainSource, /miniQuickChat\.registerGlobalHotkeyAsync\(/);
});

test("cancelling quit restores the latest completed default check and leaves Mini reloads usable", async t => {
  const detection = deferred();
  const registered = [];
  const f = fixture(t, {
    detectHotkeyConflictsAsync: () => detection.promise,
    globalShortcut: {
      register(key, callback) { registered.push({ key, callback }); return true; },
      unregister() {},
    },
  });
  await f.manager.open();
  const mini = f.windows[0];
  mini.webContents.authoredDraft = "keep my draft";
  f.manager.hide();
  const registration = f.manager.registerGlobalHotkeyAsync(null);
  f.manager.prepareClose();
  detection.resolve({ conflicted: false, conflicts: [] });
  await registration;
  f.manager.prepareClose();
  assert.deepEqual(registered, []);
  f.manager.cancelClose();
  f.manager.cancelClose();
  assert.deepEqual(registered.map(item => item.key), ["Alt+Space"]);
  registered[0].callback();
  await tick();
  assert.equal(f.manager.isOpen(), true);
  assert.equal(mini.webContents.authoredDraft, "keep my draft");
  assert.equal(f.windowManager.captureUnloadIntent(mini).action, "reload");
});

test("a cancelled quit drops an outstanding Mini close intent before the next reload", async t => {
  const f = fixture(t);
  await f.manager.open();
  const mini = f.windows[0];
  f.manager.prepareClose();
  const closing = f.windowManager.captureUnloadIntent(mini);
  assert.equal(closing.action, "close");
  f.manager.cancelClose();
  assert.equal(f.windowManager.resumeUnload(mini, closing.id), false);
  assert.equal(f.manager.isOpen(), true);
  assert.equal(f.windowManager.captureUnloadIntent(mini).action, "reload");
});

test("shortcut changes during quit replace the previous binding even when detection finishes late", async t => {
  const detection = deferred();
  const registered = [];
  const f = fixture(t, {
    detectHotkeyConflictsAsync: () => detection.promise,
    globalShortcut: {
      register(key) { registered.push(key); return true; },
      unregister() {},
    },
  });
  await f.manager.registerGlobalHotkeyAsync("Alt+Q");
  f.manager.prepareClose();
  const pending = f.manager.registerGlobalHotkeyAsync(null);
  await f.manager.registerGlobalHotkeyAsync("Alt+J");
  assert.deepEqual(registered, ["Alt+Q"]);
  assert.equal(f.manager.cancelClose().registeredAccelerator, "Alt+J");
  detection.resolve({ conflicted: false, conflicts: [] });
  await pending;
  assert.deepEqual(registered, ["Alt+Q", "Alt+J"]);
  f.manager.prepareClose();
  await f.manager.registerGlobalHotkeyAsync("");
  assert.equal(f.manager.cancelClose().registeredAccelerator, null);
  assert.deepEqual(registered, ["Alt+Q", "Alt+J"]);
});

test("a launcher conflict discovered during quit still clears the default after cancellation", async t => {
  const detection = deferred();
  const registered = [];
  const f = fixture(t, {
    detectHotkeyConflictsAsync: () => detection.promise,
    globalShortcut: {
      register(key) { registered.push(key); return true; },
      unregister() {},
    },
  });
  const pending = f.manager.registerGlobalHotkeyAsync(null);
  f.manager.prepareClose();
  detection.resolve({ conflicted: true, conflicts: ["Raycast"] });
  await pending;
  const state = f.manager.cancelClose();
  assert.equal(state.conflict?.reason, "launcher-conflict");
  assert.equal(state.registeredAccelerator, null);
  assert.deepEqual(registered, []);
});

test("cancelling before detection resolves registers once, reports OS failure and supports retry", async t => {
  const detection = deferred();
  const attempts = [];
  const f = fixture(t, {
    detectHotkeyConflictsAsync: () => detection.promise,
    globalShortcut: {
      register(key) { attempts.push(key); return attempts.length > 1; },
      unregister() {},
    },
  });
  const pending = f.manager.registerGlobalHotkeyAsync(null);
  f.manager.prepareClose();
  f.manager.cancelClose();
  assert.deepEqual(attempts, []);
  detection.resolve({ conflicted: false, conflicts: [] });
  const failure = await pending;
  assert.equal(failure.registeredAccelerator, null);
  assert.equal(failure.conflict?.reason, "registration-failed");
  f.manager.cancelClose();
  assert.deepEqual(attempts, ["Alt+Space"]);
  const retry = await f.manager.registerGlobalHotkeyAsync();
  assert.equal(retry.registeredAccelerator, "Alt+Space");
  assert.equal(retry.conflict, null);
  assert.deepEqual(attempts, ["Alt+Space", "Alt+Space"]);
});

test("missing Appshot support leaves Quick Chat usable without reusing a previous external target", async t => {
  const restored = [];
  const f = fixture(t, { restoreExternalFocus: item => restored.push(item) });
  await f.manager.open();
  f.manager.hide();
  f.control.frontmost = async () => { throw Object.assign(new Error("missing native helper"), { code: "ENOENT" }); };
  assert.equal((await f.manager.toggleFromHotkey()).state, "opened");
  f.manager.publishRoute(route);
  let unavailable = 0;
  assert.equal(f.manager.handleQuickChatAppshotShortcut(null, {
    preferVisibleMini: true, onUnavailable: () => unavailable++,
  }), true);
  await tick();
  assert.equal(unavailable, 1);
  assert.equal(f.sent.some(event => event.channel === "minicode:appshots:shortcut"), false);
  assert.equal((await f.manager.toggleFromHotkey()).restoredExternalFocus, false);
  assert.deepEqual(restored, []);
  f.control.frontmost = async () => target;
  assert.equal(await f.manager.open(), true);
  assert.equal((await f.manager.toggleFromHotkey()).restoredExternalFocus, true);
  assert.deepEqual(restored, [target]);
});

test("a late frontmost lookup failure cannot reopen a dismissed Mini", async t => {
  const f = fixture(t), lookup = deferred();
  f.control.frontmost = async () => { await lookup.promise; throw new Error("Appshot helper stopped"); };
  const opening = f.manager.open();
  f.manager.hide();
  lookup.resolve();
  assert.equal(await opening, false);
  assert.equal(f.windows.length, 0);
});
