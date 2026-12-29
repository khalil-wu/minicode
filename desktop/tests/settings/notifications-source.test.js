"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const preferences = require("../../preferences");
const windowManagerSource = fs.readFileSync(path.join(desktopRoot, "window-manager.js"), "utf8");
const windowStates = vm.runInNewContext(
  windowManagerSource.match(/function windowButtonPosition\(zoomFactor\) \{[\s\S]*?\n\}/)[0] + "\n" +
  windowManagerSource.match(/function getWindowState\(win\) \{[\s\S]*?\n\}/)[0] + "\n" +
  windowManagerSource.match(/function publishWindowState\(win\) \{[\s\S]*?\n\}/)[0] + "\n" +
  "({ getWindowState, publishWindowState });", { process, mainWindows: new Map() }
);

function service({ focused = true, otherFocused = false, settings = {}, platform = "linux", prepareSound } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-notifications-"));
  preferences.init(path.join(root, "preferences.json"), settings);
  const shown = [];
  const sounds = [];
  const navigation = [];
  const owner = { isFocused: () => focused, isDestroyed: () => false };
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    constructor(payload) { super(); this.payload = payload; }
    show() { shown.push(this); }
    close() { this.emit("close"); }
  }
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const start = source.indexOf("const desktopNotifications = new Map();");
  const end = source.indexOf("\n// ---------------------------------------------------------------------------", start);
  const body = source.slice(start, end);
  const context = vm.createContext({ Notification, desktopPreferences: preferences, DESKTOP_ICON_PATH: "fixture-icon",
    notificationSounds: {
      prepareNotificationSound: prepareSound ?? ((sound, userData) => require("../../notification-sounds").prepareNotificationSound(sound, userData, { platform })),
      playSound: (sound) => { sounds.push(sound); return Promise.resolve(true); },
    }, process: { platform },
    app: { getPath: () => root }, appendDesktopLog: () => {},
    windowManager: { getMainWindows: () => [owner, { isFocused: () => otherFocused }], getFocusedMainWindow: () => owner, focusMainWindow: () => {} },
    normalizeDeepLinkTarget: target => target, dispatchDeepLink: target => navigation.push(target) });
  vm.runInContext(body + ";globalThis.api={showDesktopNotification,hideDesktopNotifications};", context);
  return { api: context.api, owner, shown, sounds, navigation, close: () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true });
  } };
}

const request = (kind = "permission", conversationId = "conversation-A", requestId = "request-1", turnId = "turn-1") => ({
  kind, title: "Actual request", body: "Original evidence", target: { kind: "conversation", conversationId }, requestId, turnId,
});

test("clearing all unread dots closes their banners without hiding unrelated notifications", () => {
  const fixture = service({ focused: false });
  try {
    const { api, owner } = fixture;
    assert.equal(api.showDesktopNotification({ kind: "completion", title: "Background job" }, owner), true);
    assert.equal(api.showDesktopNotification({ kind: "dot", dotId: "one", conversationId: "first" }, owner), true);
    assert.equal(api.showDesktopNotification({ kind: "dot", dotId: "two", conversationId: "second" }, owner), true);
    assert.equal(api.hideDesktopNotifications({ clearAllDots: true }, owner), 2);
    assert.equal(api.hideDesktopNotifications({ clearAllDots: true }, owner), 0);
    assert.equal(api.hideDesktopNotifications({ conversationId: "first" }, owner), 0);
    assert.equal(api.hideDesktopNotifications({}, owner), 1);
  } finally { fixture.close(); }
});

test("real completion identity deduplicates another renderer without consuming the next turn", () => {
  const fixture = service({ focused: false });
  try {
    const completed = { kind: "completion", title: "Actual conversation", body: "Actual final text", messageId: "real-message", target: { kind: "conversation", conversationId: "conversation-A" } };
    assert.equal(fixture.api.showDesktopNotification(completed, fixture.owner), true);
    assert.equal(fixture.api.showDesktopNotification(completed, { isFocused: () => false }), false);
    assert.equal(fixture.api.showDesktopNotification({ ...completed, messageId: "real-next-message" }, fixture.owner), true);
    assert.equal(fixture.shown[0].payload.body, "Actual final text");
  } finally { fixture.close(); }
});

for (const kind of ["permission", "question"]) {
  test(`${kind} stays in the visible focused conversation instead of posting an OS notification`, () => {
    const fixture = service();
    try {
      assert.equal(fixture.api.showDesktopNotification({ ...request(kind), conversationVisible: true }, fixture.owner), false);
      assert.equal(fixture.shown.length, 0);
      assert.equal(fixture.api.showDesktopNotification({ ...request(kind), conversationVisible: false }, fixture.owner), true);
      assert.equal(fixture.shown[0].payload.body, "Original evidence");
    } finally { fixture.close(); }
  });
}

test("an unfocused owner still receives a request while another app window has focus", () => {
  const fixture = service({ focused: false, otherFocused: true });
  try {
    assert.equal(fixture.api.showDesktopNotification({ ...request(), conversationVisible: true }, fixture.owner), true);
    fixture.shown[0].emit("click");
    assert.equal(fixture.navigation[0].conversationId, "conversation-A");
  } finally { fixture.close(); }
});

test("persisted request toggles drive the native producer and completion policy remains independent", () => {
  const fixture = service({ settings: { permissionNotifications: false, questionNotifications: false, turnCompletionNotifications: "never" } });
  try {
    for (const kind of ["permission", "question", "completion"]) assert.equal(fixture.api.showDesktopNotification(request(kind), fixture.owner), false);
    preferences.setPreferences({ questionNotifications: true });
    assert.equal(fixture.api.showDesktopNotification(request("question"), fixture.owner), true);
    assert.equal(fixture.api.showDesktopNotification(request("permission"), fixture.owner), false);
  } finally { fixture.close(); }
});

test("real request and input owner receipts prevent duplicates and a late response cannot hide a new turn", () => {
  const fixture = service({ focused: false });
  try {
    assert.equal(fixture.api.showDesktopNotification(request(), fixture.owner), true);
    assert.equal(fixture.api.showDesktopNotification(request(), fixture.owner), false);
    assert.equal(fixture.api.showDesktopNotification(request("question", "conversation-A", "request-1", "turn-2"), fixture.owner), true);
    assert.equal(fixture.api.showDesktopNotification(request("question", "conversation-B"), fixture.owner), true);
    assert.equal(fixture.api.hideDesktopNotifications({ conversationId: "conversation-A", requestId: "request-1", turnId: "turn-1" }, fixture.owner), 1);
    assert.equal(fixture.api.hideDesktopNotifications({ conversationId: "conversation-A", requestId: "request-1", turnId: "turn-1" }, fixture.owner), 0);
    assert.equal(fixture.api.hideDesktopNotifications({ conversationId: "conversation-A", requestId: "request-1", turnId: "turn-2" }, fixture.owner), 1);
    assert.equal(fixture.api.hideDesktopNotifications({ conversationId: "conversation-B", requestId: "request-1" }, fixture.owner), 1);
  } finally { fixture.close(); }
});

test("returning to a conversation only hides that conversation and requires actual native focus", () => {
  const fixture = service({ focused: false });
  try {
    fixture.api.showDesktopNotification(request(), fixture.owner);
    fixture.api.showDesktopNotification(request("question", "conversation-B"), fixture.owner);
    assert.equal(fixture.api.hideDesktopNotifications({ conversationId: "conversation-A", onlyIfFocused: true }, fixture.owner), 0);
    assert.equal(fixture.api.hideDesktopNotifications({ conversationId: "conversation-A", onlyIfFocused: true }, { isFocused: () => true }), 1);
    assert.equal(fixture.api.hideDesktopNotifications({ conversationId: "conversation-B" }, fixture.owner), 1);
  } finally { fixture.close(); }
});

test("native dismissal releases the actual notification receipt", () => {
  const fixture = service({ focused: false });
  try {
    fixture.api.showDesktopNotification(request(), fixture.owner);
    fixture.shown[0].close();
    assert.equal(fixture.api.hideDesktopNotifications({ conversationId: "conversation-A" }, fixture.owner), 0);
    assert.equal(fixture.api.showDesktopNotification(request(), fixture.owner), true);
  } finally { fixture.close(); }
});

test("the persisted sound choice reaches the producer without an additional system sound", () => {
  const fixture = service({ focused: false, settings: { notificationSound: "classic" } });
  try {
    fixture.api.showDesktopNotification(request(), fixture.owner);
    assert.equal(fixture.shown[0].payload.silent, true);
    assert.deepEqual(fixture.sounds, ["classic"]);
    preferences.setPreferences({ notificationSound: "none" });
    fixture.api.showDesktopNotification(request("permission", "conversation-A", "request-2"), fixture.owner);
    assert.deepEqual(fixture.sounds, ["classic"], "none has no external playback consumer");
  } finally { fixture.close(); }
});

test("macOS delivery uses the native sound payload after staging and never launches the preview player", async () => {
  let staged;
  const ready = new Promise(resolve => { staged = resolve; });
  const fixture = service({ focused: false, platform: "darwin", prepareSound: () => ({ options: { silent: false, sound: "codex-alert-actual.wav" }, ready }) });
  try {
    const delivered = fixture.api.showDesktopNotification(request(), fixture.owner);
    assert.equal(fixture.shown.length, 0);
    assert.equal(fixture.api.showDesktopNotification(request(), fixture.owner), false, "the pending stage already owns its deduplication receipt");
    staged(); await ready; await Promise.resolve();
    assert.equal(await delivered, true);
    assert.equal(fixture.shown.length, 1);
    assert.equal(fixture.shown[0].payload.sound, "codex-alert-actual.wav");
    assert.equal(fixture.shown[0].payload.silent, false);
    assert.deepEqual(fixture.sounds, []);
  } finally { fixture.close(); }
});

test("staging failure falls back to native notification without a sound and preserves dismissal identity", async () => {
  let fail;
  const ready = new Promise((_resolve, reject) => { fail = reject; });
  const fixture = service({ focused: false, platform: "darwin", prepareSound: () => ({ options: { silent: false, sound: "broken.wav" }, ready }) });
  try {
    const delivered = fixture.api.showDesktopNotification(request(), fixture.owner);
    fail(new Error("staging failed")); await ready.catch(() => {}); await Promise.resolve();
    assert.equal(await delivered, true);
    assert.equal(fixture.shown.length, 1);
    assert.equal(fixture.shown[0].payload.sound, undefined);
    assert.equal(fixture.shown[0].payload.silent, false);
    assert.deepEqual(fixture.sounds, []);
    assert.equal(fixture.api.hideDesktopNotifications({ conversationId: "conversation-A", requestId: "request-1" }, fixture.owner), 1);
  } finally { fixture.close(); }
});

test("staged notifications recheck dismissal and current preference suppression before showing", async () => {
  for (const action of ["hide", "disable", "destroy"]) {
    let staged;
    const ready = new Promise(resolve => { staged = resolve; });
    const fixture = service({ focused: false, platform: "darwin", prepareSound: () => ({ options: { silent: false, sound: "pending.wav" }, ready }) });
    try {
      const delivered = fixture.api.showDesktopNotification(request(), fixture.owner);
      if (action === "hide") fixture.api.hideDesktopNotifications({ requestId: "request-1" }, fixture.owner);
      if (action === "disable") preferences.setPreferences({ permissionNotifications: false });
      if (action === "destroy") fixture.owner.isDestroyed = () => true;
      staged(); await ready; await Promise.resolve();
      assert.equal(await delivered, false);
      assert.equal(fixture.shown.length, 0, action);
      assert.deepEqual(fixture.sounds, []);
    } finally { fixture.close(); }
  }
});

test("notification hide IPC uses its actual main-frame owner and the declared capability", () => {
  const handlers = new Map();
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console, require(name) {
      if (name === "electron") return { ipcMain: { on() {}, handle(channel, handler) { handlers.set(channel, handler); } } };
      return requireDesktop(name);
    },
  });
  const mainFrame = { url: "file:///minicode/index.html" };
  const webContents = { mainFrame, getURL: () => mainFrame.url, getZoomFactor: () => 1 };
  const window = { webContents, isDestroyed: () => false, isMaximized: () => false, isFocused: () => true, isFullScreen: () => false };
  const calls = [];
  moduleBox.exports.init({ getWindowForSender: sender => sender === webContents ? window : null,
    getWindowState: windowStates.getWindowState,
    getWindowRecord: () => ({ windowInstanceId: "fixture-window" }), hideDesktopNotifications: (selector, owner) => { calls.push([selector, owner]); return 2; } });
  moduleBox.exports.registerIpcHandlers();
  const hide = handlers.get("minicode:notifications:hide");
  assert.throws(() => hide({ sender: webContents, senderFrame: { url: mainFrame.url } }, { conversationId: "conversation-A" }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  const selector = { conversationId: "conversation-A", requestId: "request-1", turnId: "turn-1" };
  assert.equal(hide({ sender: webContents, senderFrame: mainFrame }, selector), 2);
  assert.equal(calls[0][0], selector);
  assert.equal(calls[0][1], window);
  const state = handlers.get("minicode:window:state")({ sender: webContents, senderFrame: mainFrame });
  assert.equal(state.isFocused, true);
});

test("preload preserves the real request selector and native window focus event", async () => {
  let runtime;
  const calls = [], listeners = new Map();
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({ ipcRenderer: { sendSync: () => ({}), on: (channel, listener) => listeners.set(channel, listener), removeListener: (channel) => listeners.delete(channel),
      invoke: (...args) => { calls.push(args); return Promise.resolve(1); } }, contextBridge: { exposeInMainWorld: (_key, value) => { runtime = value; } } }),
    process: { env: {}, argv: [], contextIsolated: true, platform: "win32", arch: "x64" }, window: {}, console,
  });
  const selector = { conversationId: "conversation-A", requestId: "request-1", onlyIfFocused: true };
  await runtime.desktop.hideNotifications(selector);
  assert.deepEqual(calls, [["minicode:notifications:hide", selector]]);
  let observed;
  const unsubscribe = runtime.desktop.windowControls.onStateChanged(state => { observed = state; });
  const state = { isMaximized: false, isFocused: true };
  listeners.get("minicode:window:state")({}, state);
  assert.equal(observed, state);
  unsubscribe();
  assert.equal(listeners.has("minicode:window:state"), false);
});

test("existing native focus and blur publish their actual owner state", () => {
  const source = windowManagerSource;
  const start = source.indexOf("const publishState = () =>");
  const end = source.indexOf("mainWindow.webContents.on(\"will-navigate\"", start);
  const owner = new EventEmitter();
  let focused = false;
  const observed = [];
  owner.isMaximized = () => false;
  owner.isFocused = () => focused;
  owner.isFullScreen = () => false;
  owner.setWindowButtonPosition = position => { owner.windowButtonPosition = position; };
  owner.webContents = new EventEmitter();
  owner.webContents.getZoomFactor = () => 1;
  owner.webContents.send = (channel, state) => observed.push([channel, state]);
  vm.runInNewContext(source.slice(start, end), { mainWindow: owner, publishWindowState: windowStates.publishWindowState, detachedBrowser: false });
  focused = true; owner.emit("focus");
  focused = false; owner.emit("blur");
  assert.deepEqual(observed.map(([channel, state]) => [channel, state.isFocused]), [["minicode:window:state", true], ["minicode:window:state", false]]);
});

test("W9FDR-16 & W10UX-11: kind=dot respects dotNotifications + syncs dock badge/dotEvent and muteThread/unmuteThread suppress OS popups two-way", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-dot-mute-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  preferences.init(path.join(root, "preferences.json"), { dotNotifications: true });

  const shown = [];
  const badges = [];
  const dotEvents = [];
  let flashed = 0;
  const owner = {
    isFocused: () => false,
    isDestroyed: () => false,
    flashFrame: () => { flashed += 1; },
    webContents: { send: (channel, payload) => { if (channel === "minicode:notifications:dotEvent") dotEvents.push(payload); } },
  };
  class FakeNotification extends EventEmitter {
    static isSupported() { return true; }
    constructor(payload) { super(); this.payload = payload; }
    show() { shown.push(this); }
    close() { this.emit("close"); }
  }
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const start = source.indexOf("const desktopNotifications = new Map();");
  const end = source.indexOf("\n// ---------------------------------------------------------------------------", start);
  const context = vm.createContext({
    Notification: FakeNotification,
    desktopPreferences: preferences,
    DESKTOP_ICON_PATH: "fixture-icon",
    notificationSounds: { prepareNotificationSound: () => ({ options: { silent: false } }), playSound: () => Promise.resolve(true) },
    app: { getPath: () => root, dock: { setBadge: (value) => badges.push(value) } },
    process: { platform: "darwin" },
    appendDesktopLog: () => {},
    windowManager: { getMainWindows: () => [owner], getFocusedMainWindow: () => owner, focusMainWindow: () => {} },
    normalizeDeepLinkTarget: (target) => target,
    dispatchDeepLink: () => {},
  });
  vm.runInContext(source.slice(start, end) + ";globalThis.api={showDesktopNotification,hideDesktopNotifications};", context);

  // 1) kind: "dot" delivers OS notification, updates dock badge, flashes frame, broadcasts dotEvent
  assert.equal(context.api.showDesktopNotification({
    kind: "dot",
    dotId: "dot-1",
    title: "Background task update",
    body: "Build ready for review",
    target: { kind: "conversation", conversationId: "thread-dot-1" },
  }, owner), true);
  assert.equal(shown.length, 1);
  assert.equal(badges.at(-1), "1");
  assert.equal(flashed, 1);
  assert.equal(dotEvents.at(-1).type, "delivered");
  assert.equal(dotEvents.at(-1).unreadDotCount, 1);
  assert.equal(dotEvents.at(-1).conversationId, "thread-dot-1");

  // Hiding clears dock badge and emits cleared dotEvent
  assert.equal(context.api.hideDesktopNotifications({ conversationId: "thread-dot-1" }, owner), 1);
  assert.equal(badges.at(-1), "");
  assert.equal(dotEvents.at(-1).type, "cleared");
  assert.equal(dotEvents.at(-1).unreadDotCount, 0);

  // Disabling dotNotifications suppresses kind="dot"
  preferences.setPreferences({ dotNotifications: false });
  assert.equal(context.api.showDesktopNotification({
    kind: "dot",
    dotId: "dot-2",
    title: "Suppressed dot",
    body: "Should not deliver",
    target: { kind: "conversation", conversationId: "thread-dot-1" },
  }, owner), false);
  assert.equal(shown.length, 1);

  // 2) Thread-level mute/unmute suppresses OS notifications & restores delivery when unmuted
  preferences.setPreferences({ dotNotifications: true, permissionNotifications: true });
  preferences.muteThread("thread-muted-1");
  assert.equal(preferences.isThreadMuted("thread-muted-1"), true);
  assert.equal(context.api.showDesktopNotification({
    kind: "permission",
    title: "Approval needed",
    body: "Muted thread must be silent",
    target: { kind: "conversation", conversationId: "thread-muted-1" },
  }, owner), false);
  assert.equal(context.api.showDesktopNotification({
    kind: "dot",
    dotId: "dot-muted",
    title: "Muted dot",
    body: "Muted thread dot must be silent",
    target: { kind: "conversation", conversationId: "thread-muted-1" },
  }, owner), false);
  assert.equal(shown.length, 1);

  preferences.unmuteThread("thread-muted-1");
  assert.equal(preferences.isThreadMuted("thread-muted-1"), false);
  assert.equal(context.api.showDesktopNotification({
    kind: "permission",
    title: "Approval needed",
    body: "Unmuted thread delivers",
    target: { kind: "conversation", conversationId: "thread-muted-1" },
  }, owner), true);
  assert.equal(shown.length, 2);

  // 3) Verify IPC + preload two-way mute/unmute channels
  const handlers = new Map();
  const broadcasts = [];
  const mainFrame = { url: "file:///minicode/index.html" };
  const wc = { mainFrame, getURL: () => mainFrame.url, send: (ch, p) => broadcasts.push({ ch, p }) };
  const fakeWin = { webContents: wc, isDestroyed: () => false };
  const petMutes = [];
  const ipcBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: ipcBox, process, console,
    require: (name) => name === "electron"
      ? { app: { getLocale: () => "en-US" }, ipcMain: { on() {}, handle: (ch, fn) => handlers.set(ch, fn) } }
      : requireDesktop(name),
  });
  ipcBox.exports.init({
    desktopPreferences: preferences,
    getWindowForSender: () => fakeWin,
    getMainWindows: () => [fakeWin],
    getPreferenceWindows: () => [fakeWin],
    getWindowRecord: () => ({ windowInstanceId: "notif-win" }),
    getPetManager: async () => ({ setNotificationMuted: (req) => { petMutes.push(req); return { mutedConversationIds: req.muted ? [req.conversationId] : [] }; } }),
    hideDesktopNotifications: context.api.hideDesktopNotifications,
  });
  ipcBox.exports.registerIpcHandlers();
  const ev = { sender: wc, senderFrame: mainFrame };
  const mutedRes = await handlers.get("minicode:notifications:muteThread")(ev, "thread-ipc-9");
  assert.equal(mutedRes.muted, true);
  assert.equal(await handlers.get("minicode:notifications:isThreadMuted")(ev, "thread-ipc-9"), true);
  assert.deepEqual({ ...petMutes.at(-1) }, { conversationId: "thread-ipc-9", muted: true });
  assert.ok(broadcasts.some((b) => b.ch === "minicode:notifications:mutedThreadsChanged" && b.p.includes("thread-ipc-9")));
  await handlers.get("minicode:notifications:unmuteThread")(ev, "thread-ipc-9");
  assert.equal(await handlers.get("minicode:notifications:isThreadMuted")(ev, "thread-ipc-9"), false);
});

test("W10DW7-05 & W10DW7-06: dot notifications stop flashFrame on clear/focus, preserve badge on OS close timeout, deduplicate when unsupported, match conversationless dots by taskId, and sync dual mute stores", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-dot-w7c-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  preferences.init(path.join(root, "preferences.json"), { dotNotifications: true });

  const badges = [];
  const flashCalls = [];
  const dotEvents = [];
  const shown = [];
  let supported = true;
  const owner = {
    isFocused: () => false,
    isDestroyed: () => false,
    flashFrame: (flag) => flashCalls.push(flag),
    webContents: { send: (ch, payload) => { if (ch === "minicode:notifications:dotEvent") dotEvents.push(payload); } },
  };
  class FakeNotification extends EventEmitter {
    static isSupported() { return supported; }
    constructor(payload) { super(); this.payload = payload; }
    show() { shown.push(this); }
    close() { this.emit("close"); }
  }
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const start = source.indexOf("const desktopNotifications = new Map();");
  const end = source.indexOf("\n// ---------------------------------------------------------------------------", start);
  const context = vm.createContext({
    Notification: FakeNotification,
    desktopPreferences: preferences,
    DESKTOP_ICON_PATH: "fixture-icon",
    notificationSounds: { prepareNotificationSound: () => ({ options: { silent: false } }), playSound: () => Promise.resolve(true) },
    app: { getPath: () => root, dock: { setBadge: (value) => badges.push(value) } },
    process: { platform: "darwin" },
    appendDesktopLog: () => {},
    windowManager: { getMainWindows: () => [owner], getFocusedMainWindow: () => owner, focusMainWindow: () => {} },
    normalizeDeepLinkTarget: (target) => target,
    dispatchDeepLink: () => {},
  });
  vm.runInContext(
    source.slice(start, end) + ";globalThis.api={showDesktopNotification,hideDesktopNotifications,syncMutedThreadsWithPetManager};",
    context,
  );

  // 1) OS banner timeout ("close") must NOT clear activeDotNotifications or Dock badge; explicit hide clears badge & calls flashFrame(false)
  assert.equal(context.api.showDesktopNotification({
    kind: "dot",
    dotId: "dot-timeout-1",
    title: "Pending",
    body: "Wait for review",
    target: { kind: "conversation", conversationId: "conv-dot-a" },
  }, owner), true);
  assert.equal(badges.at(-1), "1");
  assert.equal(flashCalls.at(-1), true);
  shown.at(-1).emit("close"); // simulates 5s OS banner auto-dismiss
  assert.equal(badges.at(-1), "1", "OS banner close timeout must preserve unread dot badge");
  assert.equal(context.api.hideDesktopNotifications({ conversationId: "conv-dot-a" }, owner), 1);
  assert.equal(badges.at(-1), "");
  assert.equal(flashCalls.at(-1), false, "clearing unread dots to 0 must call flashFrame(false)");

  // Verify mainWindow focus handler in main.js stops flashFrame(false)
  assert.match(source, /mainWindow\.on\("focus",[\s\S]*?mainWindow\.flashFrame\(false\)/);

  // 2) !Notification.isSupported() deduplicates repeated dotId and hideDesktopNotifications counts activeDotNotifications-only entries
  supported = false;
  const beforeEvents = dotEvents.length;
  assert.equal(context.api.showDesktopNotification({
    kind: "dot",
    dotId: "dot-unsup-1",
    title: "Unsupported OS dot",
    conversationId: "conv-unsup",
  }, owner), true);
  assert.equal(context.api.showDesktopNotification({
    kind: "dot",
    dotId: "dot-unsup-1",
    title: "Unsupported OS dot dup",
    conversationId: "conv-unsup",
  }, owner), false, "unsupported branch must deduplicate identical dotId");
  assert.equal(dotEvents.length, beforeEvents + 1);
  assert.equal(context.api.hideDesktopNotifications({ conversationId: "conv-unsup" }, owner), 1, "hide must return 1 for activeDotNotifications-only entry");

  // 3) Conversationless dot matched accurately by taskId without {} or { conversationId: null } accidentally wiping it
  assert.equal(context.api.showDesktopNotification({
    kind: "dot",
    taskId: "bg-task-42",
    title: "Background job",
  }, owner), true);
  assert.equal(context.api.hideDesktopNotifications({}, owner), 0, "empty selector must not clear conversationless dot");
  assert.equal(context.api.hideDesktopNotifications({ conversationId: null }, owner), 0, "null conversationId alone must not clear conversationless dot");
  assert.equal(context.api.hideDesktopNotifications({ taskId: "bg-task-42" }, owner), 1, "taskId selector must clear conversationless dot");
  assert.equal(flashCalls.at(-1), false);

  for (supported of [true, false]) {
    const conversationId = "multi-dot";
    for (const id of ["one", "two", "three"]) {
      assert.equal(context.api.showDesktopNotification({
        kind: "dot", dotId: id, conversationId, taskId: "task-" + id, turnId: "turn-" + id,
      }, owner), true);
    }
    assert.equal(context.api.hideDesktopNotifications({ conversationId, requestId: "unrelated" }, owner), 0);
    assert.equal(context.api.hideDesktopNotifications({ conversationId, turnId: "turn-one" }, owner), 1);
    assert.equal(dotEvents.at(-1).dotId, "one");
    assert.equal(dotEvents.at(-1).unreadDotCount, 2);
    assert.equal(context.api.hideDesktopNotifications({ taskId: "task-two" }, owner), 1);
    assert.equal(dotEvents.at(-1).dotId, "two");
    assert.equal(dotEvents.at(-1).unreadDotCount, 1);
    assert.equal(context.api.hideDesktopNotifications({ conversationId }, owner), 1);
    assert.equal(dotEvents.at(-1).conversationId, conversationId);
    assert.equal(dotEvents.at(-1).unreadDotCount, 0);
  }

  // 4) W10DW7-06: Startup bidirectional merge sync between preferences.mutedThreadIds and petManager.mutedConversationIds
  preferences.setPreferences({ mutedThreadIds: ["from-prefs-1"] });
  const petStore = new Set(["from-pets-legacy-1"]);
  const fakePetManager = {
    getState: () => ({ mutedConversationIds: [...petStore] }),
    setNotificationMuted: ({ conversationId, muted }) => {
      if (muted) petStore.add(conversationId);
      else petStore.delete(conversationId);
      return { mutedConversationIds: [...petStore] };
    },
  };
  const merged = context.api.syncMutedThreadsWithPetManager(fakePetManager, preferences);
  assert.deepEqual([...merged].sort(), ["from-pets-legacy-1", "from-prefs-1"]);
  assert.deepEqual(preferences.getMutedThreadIds().sort(), ["from-pets-legacy-1", "from-prefs-1"]);
  assert.deepEqual([...petStore].sort(), ["from-pets-legacy-1", "from-prefs-1"]);

  // 5) W10DW7-06: minicode:preferences:set updating mutedThreadIds syncs petManager, hides active notifications, and broadcasts mutedThreadsChanged
  const handlers = new Map();
  const broadcasts = [];
  const hiddenSelectors = [];
  const mainFrame = { url: "file:///minicode/index.html" };
  const wc = { mainFrame, getURL: () => mainFrame.url, send: (ch, p) => broadcasts.push({ ch, p }) };
  const fakeWin = { webContents: wc, isDestroyed: () => false };
  const ipcBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: ipcBox, process, console,
    require: (name) => name === "electron"
      ? { app: { getLocale: () => "en-US" }, ipcMain: { on() {}, handle: (ch, fn) => handlers.set(ch, fn) } }
      : requireDesktop(name),
  });
  ipcBox.exports.init({
    desktopPreferences: preferences,
    getWindowForSender: () => fakeWin,
    getMainWindows: () => [fakeWin],
    getPreferenceWindows: () => [fakeWin],
    getWindowRecord: () => ({ windowInstanceId: "notif-sync-win" }),
    getPetManager: async () => fakePetManager,
    hideDesktopNotifications: (sel) => { hiddenSelectors.push(sel); return 1; },
  });
  ipcBox.exports.registerIpcHandlers();
  const ev = { sender: wc, senderFrame: mainFrame };
  await handlers.get("minicode:preferences:set")(ev, { mutedThreadIds: ["from-prefs-1", "thread-new-mute-9"] });
  assert.equal(petStore.has("thread-new-mute-9"), true, "preferences:set must sync added muted thread to petManager");
  assert.equal(petStore.has("from-pets-legacy-1"), false, "preferences:set must sync removed muted thread to petManager");
  assert.ok(hiddenSelectors.some((s) => s.conversationId === "thread-new-mute-9"), "preferences:set must hide notifications for newly muted threads");
  assert.ok(broadcasts.some((b) => b.ch === "minicode:notifications:mutedThreadsChanged" && b.p.includes("thread-new-mute-9")));
});
