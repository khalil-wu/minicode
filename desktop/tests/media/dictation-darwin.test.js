"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough, Writable } = require("node:stream");
const { createDictationHotkeys, parseDictationShortcut, capturedMacShortcut, DictationGestures } = require("../../dictation-hotkeys");
const { createDictationSetupWindow } = require("../../dictation-setup-window");

const drain = () => new Promise(resolve => setImmediate(resolve));
function clockFixture() {
  let now = 1000, id = 0;
  const pending = new Map();
  return { now: () => now, timers: { setTimeout(fn, delay) { const token = ++id; pending.set(token, { fn, at: now + delay }); return token; }, clearTimeout: token => pending.delete(token) },
    advance(ms) { now += ms; for (const [token, timer] of [...pending]) if (timer.at <= now) { pending.delete(token); timer.fn(); } } };
}
function fixture(t, { ready = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-darwin-dictation-"));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const events = [], workers = [], registrations = new Map(), conflicts = new Set();
  const clock = clockFixture();
  let manager;
  const window = { isDestroyed: () => false, isFocused: () => true, webContents: { id: 11,
    send(channel, value) { events.push({ channel, value }); if (channel === "minicode:dictation:event" && value.action === "start") queueMicrotask(() => manager.started(11, value.token)); } } };
  const permissions = { inputMonitoring: "granted", accessibility: true };
  const state = { listenerStatus: "disabled", setup: false, suspended: false, microphone: "granted" };
  const spawnWorker = () => {
    const worker = new EventEmitter();
    Object.assign(worker, { stdout: new PassThrough(), stderr: new PassThrough(), commands: [], delayed: [], delayNext: "", killed: false, insertResult: true,
      kill() { this.killed = true; setImmediate(() => this.emit("exit", 1)); },
      ready() { this.stdout.write(JSON.stringify({ kind: "ready", listenerStatus: "disabled" }) + "\n"); },
      respond(command) {
        let value = true;
        if (command.op === "configure" && (command.hold || command.toggle) && (permissions.inputMonitoring !== "granted" || !permissions.accessibility)) {
          state.listenerStatus = "permission-denied";
          this.stdout.write(JSON.stringify({ id: command.id, ok: false, error: "fixture revoked macOS permissions", code: "permissions-required", listenerStatus: state.listenerStatus }) + "\n");
          return;
        }
        if (command.op === "configure") state.listenerStatus = command.hold || command.toggle || state.setup ? "ready" : "disabled";
        if (command.op === "permissions") value = { ...permissions, listenerStatus: state.listenerStatus };
        else if (command.op === "configure") value = { listenerStatus: state.listenerStatus };
        else if (command.op === "setup") state.setup = command.value;
        else if (command.op === "suspend") state.suspended = command.value;
        else if (command.op === "insert") value = this.insertResult;
        this.stdout.write(JSON.stringify({ id: command.id, ok: true, value }) + "\n");
        if (command.op === "shutdown") setImmediate(() => this.emit("exit", 0));
      },
    });
    worker.stdin = new Writable({ write(chunk, _encoding, callback) {
      const command = JSON.parse(String(chunk)); worker.commands.push(command);
      if (worker.delayNext === command.op) { worker.delayNext = ""; worker.delayed.push(command); }
      else worker.respond(command);
      callback();
    } });
    workers.push(worker); if (ready) queueMicrotask(() => worker.ready()); return worker;
  };
  manager = createDictationHotkeys({ app: { isPackaged: false, getPath: () => directory }, platform: "darwin", helperPath: "/fixture/dictation-macos", ownerProcessId: 42,
    globalShortcut: { register(accelerator, callback) { if (conflicts.has(accelerator)) return false; registrations.set(accelerator, callback); return true; }, unregister: accelerator => registrations.delete(accelerator) },
    systemPreferences: { getMediaAccessStatus: () => state.microphone, askForMediaAccess: async () => false }, shell: { openExternal: async url => events.push({ permissionURL: url }) },
    getMainWindows: () => [window], getFocusedMainWindow: () => window, getFocusedWebContents: () => window.webContents, spawnWorker, now: clock.now, timers: clock.timers,
  });
  t.after(async () => { await manager.dispose(); });
  return { manager, window, state, permissions, workers, events, directory, registrations, conflicts, clock,
    input(phase, target = { id: "actual-native-target", pid: 99 }) { workers.at(-1).stdout.write(JSON.stringify({ kind: "key", hotkey: "hold", phase, target }) + "\n"); },
    actions: () => events.filter(event => event.channel === "minicode:dictation:event").map(event => event.value),
  };
}

test("Darwin parses Fn, modifier chords and real physical-key capture", () => {
  assert.deepEqual(parseDictationShortcut("Fn", "darwin"), { keyCode: 63, modifiers: 0, bare: true });
  assert.deepEqual(parseDictationShortcut("Cmd+Shift+K", "darwin"), { keyCode: 40, modifiers: 12, bare: false });
  assert.deepEqual(parseDictationShortcut("Fn+Space", "darwin"), { keyCode: 49, modifiers: 16, bare: false });
  assert.equal(capturedMacShortcut({ keyCode: 63, modifiers: 8 }), "Cmd+Fn");
  assert.equal(capturedMacShortcut({ keyCode: 51, modifiers: 0 }), "");
  assert.equal(capturedMacShortcut({ cancelled: true }), null);
  assert.throws(() => parseDictationShortcut("Cmd+Cmd+K", "darwin"));
  assert.throws(() => capturedMacShortcut({ keyCode: 999, modifiers: 0 }), /unsupported/);
});

test("hold confirms at 100ms and only a second tap within 400ms starts hands-free", async () => {
  const clock = clockFixture(), events = [];
  let session;
  const gestures = new DictationGestures({ getSession: () => session,
    start: async ({ mode, generation }) => { session = { mode, generation, recording: true }; events.push(mode); return true; },
    confirm: () => events.push("confirmed"), stop: () => { events.push("stopped"); session = undefined; }, cancel: () => { if (session) events.push("cancelled"); session = undefined; },
  }, clock.timers, clock.now);
  const first = gestures.press("hold", {}); clock.advance(99); await drain(); assert.deepEqual(events, ["hold"]);
  clock.advance(1); await first; assert.deepEqual(events, ["hold", "confirmed"]); gestures.release("hold");
  const quick = gestures.press("hold", {}); clock.advance(40); gestures.release("hold"); const tapAt = clock.now(); clock.advance(60); await quick;
  clock.advance(399 - (clock.now() - tapAt)); await gestures.press("hold", {}); assert.equal(events.at(-1), "toggle"); gestures.release("hold"); gestures.cancel(); gestures.reset();
  const another = gestures.press("hold", {}); clock.advance(40); gestures.release("hold"); const secondTapAt = clock.now(); clock.advance(60); await another;
  clock.advance(401 - (clock.now() - secondTapAt)); const outside = gestures.press("hold", {}); assert.equal(events.at(-1), "hold"); gestures.cancel(); clock.advance(100); await outside;
});

test("a new ordinary shortcut conflict preserves the old native and Electron registration", async t => {
  const f = fixture(t); await f.manager.get();
  await f.manager.configure({ holdHotkey: "Cmd+K" });
  const old = f.registrations.get("Command+K");
  f.conflicts.add("Command+Space");
  await assert.rejects(f.manager.configure({ holdHotkey: "Cmd+J", toggleHotkey: "Cmd+Space" }), { code: "shortcut-conflict" });
  assert.equal(f.registrations.get("Command+K"), old); assert.equal(f.registrations.has("Command+J"), false);
  assert.equal(f.workers[0].commands.filter(command => command.op === "configure").at(-1).hold.keyCode, 40);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.directory, "dictation-hotkeys.json"))), { holdHotkey: "Cmd+K", toggleHotkey: "" });
});

test("setup focus changes finish in order and release ordinary global bindings", async t => {
  const f = fixture(t); await f.manager.get(); await f.manager.configure({ holdHotkey: "Cmd+K" });
  f.workers[0].delayNext = "suspend";
  const focusing = f.manager.setSetupFocused(true); await drain(); assert.equal(f.registrations.size, 0);
  const blurring = f.manager.setSetupFocused(false);
  f.workers[0].respond(f.workers[0].delayed.shift()); await Promise.all([focusing, blurring]);
  assert.equal(f.state.setup, false); assert.equal(f.state.suspended, false); assert.equal(f.registrations.has("Command+K"), true);
});

test("a revoked permission releases a real global binding and rechecking restores it only after permission returns", async t => {
  const f = fixture(t); await f.manager.get(); await f.manager.configure({ holdHotkey: "Cmd+K" });
  f.permissions.accessibility = false; f.state.listenerStatus = "permission-denied";
  await assert.rejects(f.manager.recheck(), /revoked macOS permissions/); assert.equal(f.registrations.size, 0);
  assert.equal((await f.manager.get()).listenerStatus, "permission-denied");
  f.permissions.accessibility = true; await f.manager.recheck(); assert.equal(f.registrations.has("Command+K"), true);
});

test("native sessions keep their renderer, target and cancellation token during transcription", async t => {
  const f = fixture(t); await f.manager.get();
  f.input("down"); await drain(); f.clock.advance(100); await drain(); f.input("up"); await drain();
  assert.deepEqual(f.actions().map(event => event.action), ["start", "confirm", "stop"]);
  const original = f.actions()[0];
  assert.equal(await f.manager.insert(11, "stale-token", "wrong"), false);
  assert.equal(await f.manager.insert(12, original.token, "wrong sender"), false);
  assert.equal(await f.manager.insert(11, original.token, "actual transcript"), true);
  assert.deepEqual(f.workers[0].commands.find(command => command.op === "insert").target, { id: "actual-native-target", pid: 99 });
  f.workers[0].stdout.write(JSON.stringify({ kind: "escape" }) + "\n"); await drain();
  assert.equal(f.actions().at(-1).action, "cancel");
  assert.equal(await f.manager.insert(11, original.token, "late transcript"), false);
});

test("renderer acknowledgement times out as a real cancellation instead of a fabricated started session", async t => {
  const f = fixture(t); await f.manager.get();
  f.window.webContents.send = (channel, value) => f.events.push({ channel, value });
  f.input("down"); await drain(); f.clock.advance(150); await drain();
  assert.deepEqual(f.actions().map(event => event.action), ["start", "cancel"]);
  assert.match((await f.manager.get()).error, /did not acknowledge/);
});

test("a timed-out worker is killed and its late output cannot mutate its replacement", async t => {
  const f = fixture(t); await f.manager.get();
  const old = f.workers[0]; old.delayNext = "permissions";
  const query = assert.rejects(f.manager.getSetup(), /timed out/); await drain(); f.clock.advance(3000); await query;
  assert.equal(old.killed, true); assert.equal((await f.manager.get()).available, true); assert.equal(f.workers.length, 2);
  old.stdout.write(JSON.stringify({ kind: "listener", status: "permission-denied", error: "obsolete worker error" }) + "\n");
  assert.equal((await f.manager.get()).error, "");
});

test("shutdown during initialization settles startup and waits for the actual worker exit", async t => {
  const f = fixture(t, { ready: false });
  const starting = f.manager.get(); const closing = f.manager.dispose();
  f.workers[0].ready(); await Promise.all([starting, closing]);
  assert.equal(f.workers[0].commands.some(command => command.op === "configure"), false);
  assert.equal(f.workers[0].commands.at(-1).op, "shutdown"); assert.equal((await f.manager.get()).available, false);
});

test("permission denial opens its real macOS pane and does not manufacture a granted state", async t => {
  const f = fixture(t); f.state.microphone = "denied";
  const state = await f.manager.requestPermission("microphone");
  assert.equal(state.microphone, "denied");
  assert.ok(f.events.some(event => event.permissionURL === "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"));
  assert.deepEqual(await f.manager.enable(), { success: false, reason: "permissions-required" });
});

test("setup uses an isolated window, hides on close and rebuilds a crashed renderer", async () => {
  const windows = [], focused = [], released = [];
  class Window extends EventEmitter {
    constructor(options) { super(); this.options = options; this.dead = false; this.visible = false;
      this.webContents = Object.assign(new EventEmitter(), { id: windows.length + 1, send() {}, setWindowOpenHandler: handler => { this.openHandler = handler; } }); windows.push(this); }
    isDestroyed() { return this.dead; } isFocused() { return this.visible; }
    setBounds(bounds) { this.bounds = bounds; } show() { this.visible = true; } focus() { this.emit("focus"); }
    hide() { this.visible = false; this.emit("hide"); }
    close() { this.emit("close", { preventDefault() {} }); }
    async loadURL(url) { this.url = url; }
    destroy() { this.dead = true; this.emit("closed"); }
  }
  const setup = createDictationSetupWindow({ BrowserWindow: Window,
    screen: { getCursorScreenPoint: () => ({ x: 20, y: 30 }), getDisplayNearestPoint: () => ({ workArea: { x: 100, y: 40, width: 1000, height: 760 } }) },
    hotkeys: { setSetupWindow() {}, setSetupFocused: async value => focused.push(value), releaseWindow: id => released.push(id) },
    getFrontendTarget: () => ({ type: "url", value: "http://127.0.0.1:5173/" }), getLocale: () => "zh-CN", onError: error => { throw error; },
  });
  await Promise.all([setup.open(), setup.open()]);
  assert.equal(windows.length, 1); const original = windows[0];
  assert.deepEqual(original.bounds, { x: 300, y: 40, width: 600, height: 760 });
  assert.equal(original.options.webPreferences.sandbox, true); assert.equal(original.options.webPreferences.contextIsolation, true);
  assert.equal(original.options.webPreferences.nodeIntegration, false); assert.deepEqual(original.openHandler(), { action: "deny" });
  assert.equal(original.url, "http://127.0.0.1:5173/dictation-setup.html");
  setup.close(original.webContents); assert.equal(original.visible, false); await setup.open(); assert.equal(windows.length, 1);
  original.webContents.emit("render-process-gone"); assert.equal(original.dead, true); assert.equal(setup.getWindowForSender(original.webContents), null);
  await setup.open(); assert.equal(windows.length, 2); assert.equal(setup.getWindowForSender(windows[1].webContents), windows[1]);
  assert.ok(released.includes(original.webContents.id)); assert.ok(focused.includes(false)); windows[1].destroy();
});

test("a renderer crash during setup loading keeps the original load error and destroys once", async () => {
  let window, rejectLoad, destroyed = 0;
  class Window extends EventEmitter {
    constructor() { super(); window = this; this.dead = false; this.webContents = Object.assign(new EventEmitter(), { id: 17, setWindowOpenHandler() {}, send() {} }); }
    isDestroyed() { return this.dead; } isFocused() { return false; }
    loadURL() { return new Promise((_resolve, reject) => { rejectLoad = reject; }); }
    destroy() { assert.equal(this.dead, false); this.dead = true; destroyed += 1; this.emit("closed"); }
  }
  const setup = createDictationSetupWindow({ BrowserWindow: Window,
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 900 } }) },
    hotkeys: { setSetupWindow() {}, setSetupFocused: async () => {}, releaseWindow() {} },
    getFrontendTarget: () => ({ type: "url", value: "http://127.0.0.1:5173/" }), getLocale: () => "zh-CN", onError: reason => { throw reason; },
  });
  const reason = new Error("fixture setup renderer failed while loading");
  const opening = assert.rejects(setup.open(), error => error === reason);
  window.webContents.emit("render-process-gone"); rejectLoad(reason); await opening;
  assert.equal(destroyed, 1); assert.equal(setup.getWindowForSender(window.webContents), null);
});

test("setup window pushes updated application locale on reopen after hide and live locale changes", async () => {
  const { EventEmitter } = require("node:events");
  let currentLocale = "zh-CN";
  const windows = [], sent = [], loads = [];
  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.dead = false;
      this.visible = false;
      this.webContents = Object.assign(new EventEmitter(), {
        id: windows.length + 1,
        send(channel, value) { sent.push([channel, value]); },
        setWindowOpenHandler() {},
      });
      windows.push(this);
    }
    isDestroyed() { return this.dead; }
    isFocused() { return this.visible; }
    setBounds() {}
    show() { this.visible = true; }
    focus() { this.emit("focus"); }
    hide() { this.visible = false; this.emit("hide"); }
    close() { this.emit("close", { preventDefault() {} }); this.hide(); }
    async loadURL(url) { loads.push(url); }
    destroy() { this.dead = true; this.emit("closed"); }
  }
  const setup = createDictationSetupWindow({
    BrowserWindow: Window,
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 900 } }) },
    hotkeys: { setSetupWindow() {}, setSetupFocused: async () => {}, releaseWindow() {} },
    getFrontendTarget: () => ({ type: "url", value: "http://127.0.0.1:5173/" }),
    getLocale: () => currentLocale,
    onError: reason => { throw reason; },
  });
  await setup.open();
  assert.equal(windows.length, 1);
  assert.equal(loads.length, 1);
  assert.deepEqual(sent.at(-1), ["minicode:dictation:locale", "zh-CN"]);

  setup.close(windows[0].webContents);
  assert.equal(windows[0].visible, false);
  currentLocale = "en-US";
  await setup.open();
  assert.equal(windows.length, 1);
  assert.equal(loads.length, 1);
  assert.deepEqual(sent.at(-1), ["minicode:dictation:locale", "en-US"]);

  currentLocale = "en-GB";
  setup.syncLocale();
  assert.deepEqual(sent.at(-1), ["minicode:dictation:locale", "en-GB"]);
  windows[0].destroy();
});

test("NAT-12 & NAT-13: macOS side-specific modifiers, DOM->Electron accelerator translation, setup trafficLightPosition, and listener stopped auto-recovery", async t => {
  const { toElectronMacAccelerator } = require("../../dictation-hotkeys");

  // 1) Side-specific macOS modifiers (LeftOption/RightOption/LeftCommand/RightCommand)
  assert.deepEqual(parseDictationShortcut("RightOption", "darwin"), { keyCode: 61, modifiers: 0, bare: true, sideSpecific: true });
  assert.deepEqual(parseDictationShortcut("RightCommand", "darwin"), { keyCode: 54, modifiers: 0, bare: true, sideSpecific: true });
  assert.deepEqual(parseDictationShortcut("LeftOption", "darwin"), { keyCode: 58, modifiers: 0, bare: true, sideSpecific: true });
  assert.equal(capturedMacShortcut({ keyCode: 61, modifiers: 0 }), "RightOption");
  assert.equal(capturedMacShortcut({ keyCode: 54, modifiers: 0 }), "RightCommand");

  // 2) Electron accelerator mapping fixes DOM key names and rejects bare modifiers / Fn chords
  assert.equal(toElectronMacAccelerator("Cmd+Shift+Period"), "Command+Shift+.");
  assert.equal(toElectronMacAccelerator("Cmd+ArrowLeft"), "Command+Left");
  assert.equal(toElectronMacAccelerator("Ctrl+BracketLeft"), "Control+[");
  assert.equal(toElectronMacAccelerator("RightOption"), null);
  assert.equal(toElectronMacAccelerator("Fn"), null);
  assert.equal(toElectronMacAccelerator("Cmd+Fn"), null);

  // 3) Registering Cmd+Shift+Period registers "Command+Shift+." in Electron globalShortcut (no false conflict!)
  const f = fixture(t);
  await f.manager.configure({ holdHotkey: "Cmd+Shift+Period", toggleHotkey: "RightOption" });
  assert.equal(f.registrations.has("Command+Shift+."), true);
  assert.equal(f.registrations.has("RightOption"), false);

  // 4) NAT-13: dictationSetup window configures macOS trafficLightPosition {x:10,y:10}, minimizable:false, fullscreenable:false
  const createdOpts = [];
  class SetupWin extends EventEmitter {
    constructor(opts) {
      super();
      createdOpts.push(opts);
      this.webContents = Object.assign(new EventEmitter(), { id: 77, setWindowOpenHandler() {}, send() {} });
    }
    isDestroyed() { return false; }
    setBounds() {}
    show() {}
    focus() {}
    async loadURL() {}
    destroy() { this.emit("closed"); }
  }
  const setupWin = createDictationSetupWindow({
    BrowserWindow: SetupWin,
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 900 } }) },
    hotkeys: { setSetupWindow() {}, setSetupFocused: async () => {}, releaseWindow() {} },
    getFrontendTarget: () => ({ type: "url", value: "http://127.0.0.1:5173/" }),
    getLocale: () => "en-US",
    onError: reason => { throw reason; },
    nativeTheme: { shouldUseDarkColors: true },
  });
  await setupWin.open();
  assert.deepEqual(createdOpts[0].trafficLightPosition, { x: 10, y: 10 });
  assert.equal(createdOpts[0].minimizable, false);
  assert.equal(createdOpts[0].fullscreenable, false);
  assert.equal(createdOpts[0].backgroundColor, "#111317");
  setupWin.dispose();
});

test("W10DW4-06: macOS dictation stopped auto-recovery uses exponential backoff, stops after maxRecoveryAttempts, and resets on external recheck", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-w10dw4-06-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const scheduledDelays = [];
  let now = 1000;
  let nextId = 0;
  const pending = new Map();
  const timers = {
    setTimeout(fn, delay) {
      const token = ++nextId;
      scheduledDelays.push(delay);
      pending.set(token, { fn, at: now + delay });
      return token;
    },
    clearTimeout(token) { pending.delete(token); },
  };
  const advance = (ms) => {
    now += ms;
    for (const [token, item] of [...pending]) {
      if (item.at <= now) {
        pending.delete(token);
        item.fn();
      }
    }
  };
  let worker;
  let forceStoppedOnConfigure = false;
  const spawnWorker = () => {
    worker = new EventEmitter();
    Object.assign(worker, {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      commands: [],
      kill() { setImmediate(() => this.emit("exit", 0)); },
    });
    worker.stdin = new Writable({
      write(chunk, _enc, cb) {
        const cmd = JSON.parse(String(chunk));
        worker.commands.push(cmd);
        if (cmd.op === "permissions") {
          worker.stdout.write(JSON.stringify({ id: cmd.id, ok: true, value: { inputMonitoring: "granted", accessibility: true, listenerStatus: forceStoppedOnConfigure ? "stopped" : "ready" } }) + "\n");
        } else if (cmd.op === "configure") {
          const status = forceStoppedOnConfigure ? "stopped" : "ready";
          worker.stdout.write(JSON.stringify({ id: cmd.id, ok: true, value: { listenerStatus: status } }) + "\n");
          if (forceStoppedOnConfigure) {
            setImmediate(() => worker.stdout.write(JSON.stringify({ kind: "listener", status: "stopped", error: "Secure Event Input active" }) + "\n"));
          }
        } else {
          worker.stdout.write(JSON.stringify({ id: cmd.id, ok: true, value: true }) + "\n");
          if (cmd.op === "shutdown") setImmediate(() => worker.emit("exit", 0));
        }
        cb();
      },
    });
    queueMicrotask(() => worker.stdout.write(JSON.stringify({ kind: "ready", listenerStatus: "disabled" }) + "\n"));
    return worker;
  };
  const manager = createDictationHotkeys({
    app: { isPackaged: false, getPath: () => directory },
    platform: "darwin",
    helperPath: "/fixture/dictation-macos",
    ownerProcessId: 99,
    globalShortcut: { register: () => true, unregister: () => {} },
    systemPreferences: { getMediaAccessStatus: () => "granted", askForMediaAccess: async () => true },
    shell: { openExternal: async () => {} },
    getMainWindows: () => [],
    getFocusedMainWindow: () => null,
    getFocusedWebContents: () => null,
    spawnWorker,
    timers,
    now: () => now,
  });
  t.after(async () => { await manager.dispose(); });

  await manager.configure({ holdHotkey: "Fn", toggleHotkey: "" });
  scheduledDelays.length = 0;

  // Simulate persistent Secure Event Input stopping the listener repeatedly
  forceStoppedOnConfigure = true;
  worker.stdout.write(JSON.stringify({ kind: "listener", status: "stopped", error: "Secure Event Input active" }) + "\n");
  await drain();

  const expectedBackoff = [500, 1000, 2000, 4000, 8000, 15000];
  for (const stepMs of expectedBackoff) {
    advance(stepMs);
    for (let i = 0; i < 6; i++) await drain();
  }
  const recoveryDelays = scheduledDelays.filter(d => d !== 5000);
  assert.deepEqual(recoveryDelays, expectedBackoff, "auto-recovery must apply exponential backoff and cap at 6 attempts");

  // One more stopped event after exhausting budget must NOT schedule another timer
  worker.stdout.write(JSON.stringify({ kind: "listener", status: "stopped", error: "still blocked" }) + "\n");
  await drain();
  assert.equal(scheduledDelays.filter(d => d !== 5000).length, 6, "must not spin indefinitely after exhausting maxRecoveryAttempts");

  // External recheck (e.g. app activate/focus) resets backoff budget cleanly
  forceStoppedOnConfigure = false;
  await manager.recheck();
  assert.equal((await manager.get()).listenerStatus, "ready");
});

test("W11DESK-16: dictation-hotkeys syncs bidirectionally with preferences.shortcutKeymap, deduplicates colliding legacy pairs, and self-heals on macOS activate/focus", async (t) => {
  const preferences = require("../../preferences");
  const { createDictationHotkeys } = require("../../dictation-hotkeys");
  const { EventEmitter } = require("node:events");
  const { PassThrough, Writable } = require("node:stream");

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-dictation-keymap-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  preferences.init(path.join(userData, "preferences.json"));
  // Seed colliding legacy dictation-hotkeys.json (same chord for hold & toggle)
  fs.writeFileSync(path.join(userData, "dictation-hotkeys.json"), JSON.stringify({ holdHotkey: "Alt+D", toggleHotkey: "Alt+D" }));

  const appEmitter = Object.assign(new EventEmitter(), { isPackaged: false, getPath: () => userData });
  let listenerState = "ready";
  let permissionsCalls = 0;
  const worker = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() { this.emit("exit", 0); } });
  worker.stdin = new Writable({
    write(chunk, _enc, done) {
      const msg = JSON.parse(String(chunk));
      if (msg.op === "configure") {
        listenerState = "ready";
        worker.stdout.write(JSON.stringify({ id: msg.id, ok: true, value: { listenerStatus: listenerState } }) + "\n");
      } else if (msg.op === "permissions") {
        permissionsCalls += 1;
        worker.stdout.write(JSON.stringify({ id: msg.id, ok: true, value: { listenerStatus: listenerState, inputMonitoring: "granted", accessibility: true } }) + "\n");
      } else if (msg.op === "shutdown") {
        worker.stdout.write(JSON.stringify({ id: msg.id, ok: true, value: {} }) + "\n");
        queueMicrotask(() => worker.emit("exit", 0));
      } else {
        worker.stdout.write(JSON.stringify({ id: msg.id, ok: true, value: {} }) + "\n");
      }
      done();
    },
  });
  const manager = createDictationHotkeys({
    app: appEmitter,
    globalShortcut: { register: () => true, unregister: () => {} },
    systemPreferences: { getMediaAccessStatus: () => "granted" },
    shell: { openExternal: async () => {} },
    getMainWindows: () => [],
    getFocusedMainWindow: () => null,
    getFocusedWebContents: () => null,
    openSetupWindow: async () => {},
    preferences,
    platform: "darwin",
    spawnWorker: () => {
      queueMicrotask(() => worker.stdout.write(JSON.stringify({ kind: "ready", listenerStatus: "ready" }) + "\n"));
      return worker;
    },
  });
  t.after(() => manager.dispose());

  const initial = await manager.get();
  // Legacy colliding pair deduplicated cleanly and synced into preferences.shortcutKeymap
  assert.equal(initial.holdHotkey, "Alt+D");
  assert.equal(initial.toggleHotkey, "");
  assert.equal(preferences.getShortcutKeymap().globalDictationHold, "Alt+D");

  // Reverse sync from main shortcutKeymap updates dictation-hotkeys
  const synced = await manager.syncFromKeymap({ globalDictationHold: "Alt+Shift+D", globalDictationSingleTap: "Alt+Shift+T" });
  assert.equal(synced.holdHotkey, "Alt+Shift+D");
  assert.equal(synced.toggleHotkey, "Alt+Shift+T");
  assert.equal(preferences.getShortcutKeymap().globalDictationHold, "Alt+Shift+D");
  assert.equal(preferences.getShortcutKeymap().globalDictationSingleTap, "Alt+Shift+T");

  // macOS app activate triggers automatic recheck self-healing when listener stopped
  listenerState = "stopped";
  const beforeRechecks = permissionsCalls;
  appEmitter.emit("activate");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(permissionsCalls > beforeRechecks, "macOS app activate must trigger dictation listener recheck");
  assert.equal((await manager.get()).listenerStatus, "ready");

  await manager.dispose();
  assert.equal(appEmitter.listenerCount("activate"), 0, "dispose must detach macOS activate listener");
  assert.equal(appEmitter.listenerCount("browser-window-focus"), 0, "dispose must detach macOS focus listener");
});

test("W10DW7-07: syncFromKeymap unregisters old dictation hotkeys on empty reset, cleanly rebinds single-tap key to hold without false conflict, and supports swapping", async (t) => {
  const preferences = require("../../preferences");
  const { createDictationHotkeys } = require("../../dictation-hotkeys");
  const { EventEmitter } = require("node:events");
  const { PassThrough, Writable } = require("node:stream");

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-dictation-w7c-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  preferences.init(path.join(userData, "preferences.json"));

  const registered = new Set();
  const configureCalls = [];
  const worker = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() { this.emit("exit", 0); } });
  worker.stdin = new Writable({
    write(chunk, _enc, done) {
      const msg = JSON.parse(String(chunk));
      if (msg.op === "configure") {
        configureCalls.push({ hold: msg.hold, toggle: msg.toggle });
        worker.stdout.write(JSON.stringify({ id: msg.id, ok: true, value: { listenerStatus: "ready" } }) + "\n");
      } else if (msg.op === "permissions") {
        worker.stdout.write(JSON.stringify({ id: msg.id, ok: true, value: { listenerStatus: "ready", inputMonitoring: "granted", accessibility: true } }) + "\n");
      } else if (msg.op === "shutdown") {
        worker.stdout.write(JSON.stringify({ id: msg.id, ok: true, value: {} }) + "\n");
        queueMicrotask(() => worker.emit("exit", 0));
      } else {
        worker.stdout.write(JSON.stringify({ id: msg.id, ok: true, value: {} }) + "\n");
      }
      done();
    },
  });

  const manager = createDictationHotkeys({
    app: Object.assign(new EventEmitter(), { isPackaged: false, getPath: () => userData }),
    globalShortcut: {
      register: (acc) => { registered.add(acc); return true; },
      unregister: (acc) => { registered.delete(acc); },
    },
    systemPreferences: { getMediaAccessStatus: () => "granted" },
    shell: { openExternal: async () => {} },
    getMainWindows: () => [],
    getFocusedMainWindow: () => null,
    getFocusedWebContents: () => null,
    openSetupWindow: async () => {},
    preferences,
    platform: "darwin",
    spawnWorker: () => {
      queueMicrotask(() => worker.stdout.write(JSON.stringify({ kind: "ready", listenerStatus: "ready" }) + "\n"));
      return worker;
    },
  });
  t.after(() => manager.dispose());

  // 1) Set single-tap = Alt+Shift+T, then move Alt+Shift+T from single-tap to hold (omitting single-tap in replacement keymap)
  await manager.syncFromKeymap({ globalDictationSingleTap: "Alt+Shift+T" });
  assert.equal((await manager.get()).toggleHotkey, "Alt+Shift+T");
  assert.equal((await manager.get()).holdHotkey, "");

  const moved = await manager.syncFromKeymap({ globalDictationHold: "Alt+Shift+T" });
  assert.equal(moved.holdHotkey, "Alt+Shift+T");
  assert.equal(moved.toggleHotkey, "", "omitted single-tap key must be cleared before binding hold to avoid false shortcut-conflict");

  // 2) Swapping hold and single-tap works cleanly; setting identical keys rejects with shortcut-conflict
  await manager.syncFromKeymap({ globalDictationHold: "Alt+Shift+H", globalDictationSingleTap: "Alt+Shift+T" });
  const swapped = await manager.syncFromKeymap({ globalDictationHold: "Alt+Shift+T", globalDictationSingleTap: "Alt+Shift+H" });
  assert.equal(swapped.holdHotkey, "Alt+Shift+T");
  assert.equal(swapped.toggleHotkey, "Alt+Shift+H");
  await assert.rejects(
    manager.syncFromKeymap({ globalDictationHold: "Alt+Shift+T", globalDictationSingleTap: "Alt+Shift+T" }),
    (err) => err.code === "shortcut-conflict",
  );

  // 3) Resetting shortcutKeymap to {} unregisters both old dictation shortcuts cleanly
  const beforeResetCalls = configureCalls.length;
  const cleared = await manager.syncFromKeymap({});
  assert.equal(cleared.holdHotkey, "");
  assert.equal(cleared.toggleHotkey, "");
  assert.equal(registered.size, 0, "empty keymap reset must unregister all previous macOS dictation globalShortcuts");
  assert.equal(configureCalls.length, beforeResetCalls + 1);
  // Second {} is a no-op (no redundant re-registration)
  await manager.syncFromKeymap({});
  assert.equal(configureCalls.length, beforeResetCalls + 1);
});

test("F104: macOS dictation playback ducking pauses and resumes only playing Spotify / Apple Music", async () => {
  const { createDictationPlaybackDucker } = require("../../dictation-playback-ducking");
  const scripts = [];
  const states = { Spotify: "playing", Music: "paused" };
  const execFile = (file, args, options, callback) => {
    assert.equal(file, "/usr/bin/osascript");
    const script = args[1];
    scripts.push(script);
    for (const name of ["Spotify", "Music"]) {
      if (!script.includes(`"${name}"`)) continue;
      if (script.includes("get player state")) return callback(null, `${states[name]}\n`, "");
      if (script.includes("pause")) { states[name] = "paused"; return callback(null, "", ""); }
      if (script.includes("play")) { states[name] = "playing"; return callback(null, "", ""); }
    }
    callback(new Error("unexpected script"), "", "");
  };
  const ducker = createDictationPlaybackDucker({ execFile, platform: "darwin" });
  assert.deepEqual(await ducker.setActive(true), { paused: ["Spotify"] });
  assert.equal(states.Spotify, "paused");
  assert.equal(states.Music, "paused");
  assert.equal(ducker.isPaused(), true);
  assert.equal(scripts.some(script => script.includes('"Music"') && script.includes("pause")), false, "manually paused Music must not be paused");
  assert.deepEqual(await ducker.setActive(false), { paused: [] });
  assert.equal(states.Spotify, "playing");
  assert.equal(states.Music, "paused");
  assert.equal(scripts.some(script => script.includes('"Music"') && script.includes("to play")), false, "Music was never paused by dictation, so it must not resume");
  assert.equal(ducker.isPaused(), false);
});

test("F104: dictation playback ducking is a no-op outside macOS and tolerates osascript failures", async () => {
  const { createDictationPlaybackDucker } = require("../../dictation-playback-ducking");
  const calls = [];
  const execFile = (...args) => { calls.push(args); };
  const linux = createDictationPlaybackDucker({ execFile, platform: "linux" });
  assert.deepEqual(await linux.setActive(true), { paused: [] });
  assert.equal(calls.length, 0);

  const failing = createDictationPlaybackDucker({
    execFile: (_file, _args, _options, callback) => callback(new Error("not authorized"), "", ""),
    platform: "darwin",
  });
  assert.deepEqual(await failing.setActive(true), { paused: [] });
  assert.deepEqual(await failing.setActive(false), { paused: [] });
});
