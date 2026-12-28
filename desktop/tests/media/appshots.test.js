"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough, Writable } = require("node:stream");
const { createAppshots, appshotDestination } = require("../../appshots");

test("macOS developer launch prepares a missing Appshot helper before Electron only", () => {
  const scripts = path.join(desktopRoot, "scripts");
  const source = fs.readFileSync(path.join(scripts, "run-desktop.js"), "utf8");
  const launch = ({ platform = "darwin", present = false, dryRun = false, fail = false, args = [] } = {}) => {
    const events = [], done = new Error("exit");
    assert.throws(() => require("node:vm").runInNewContext(source, {
      __dirname: scripts,
      process: { platform, argv: ["node", "run-desktop.js", ...args], env: { MINICODE_DESKTOP_DRY_RUN: dryRun ? "1" : "0" },
        exit(code) { assert.equal(code, 0); throw done; } },
      console: { log() {}, warn() { events.push("warning"); } },
      require(name) {
        if (name === "node:fs") return { existsSync(file) {
          assert.equal(file, path.join(desktopRoot, "appshot-runtime", "appshot-macos")); return present;
        } };
        if (name === "./prepare-appshot-runtime") return { prepareAppshotRuntime() {
          events.push("prepare"); if (fail) throw new Error("swiftc unavailable");
        } };
        if (name === "node:child_process") return { spawnSync(command) { events.push(command); return { status: 0 }; } };
        if (name === "electron") return "electron";
        return requireDesktop(name);
      },
    }), error => error === done);
    return events;
  };
  assert.deepEqual(launch(), ["prepare", "electron"]);
  assert.deepEqual(launch({ present: true }), ["electron"]);
  assert.deepEqual(launch({ platform: "linux" }), ["electron"]);
  assert.deepEqual(launch({ dryRun: true }), []);
  assert.deepEqual(launch({ args: ["--build-frontend-only"] }), ["npm"]);
  assert.deepEqual(launch({ fail: true }), ["prepare", "warning", "electron"]);
});

const context = { processId: 101, windowNumber: 22, appName: "Editor", bundleIdentifier: "fixture.editor",
  windowTitle: "Original window", axTree: "Original accessible text", imageName: "capture.png", imageDataUrl: "data:image/png;base64,AA==" };
const accepting = { allowed: true, canAccept: true, isNewChatRoute: false, workspaceRoot: "/current" };
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-appshots-"));
  const executable = path.join(directory, "native-helper");
  fs.writeFileSync(executable, "fixture native helper"); fs.chmodSync(executable, 0o755);
  const sent = [], calls = [], children = [], errors = [], focusCalls = [], windows = [];
  const options = { appshotDestination: "automatic", appshotAlwaysSendToMini: false, appshotSoundEnabled: true };
  const control = { failHotkey: null, holdCapture: false, focusedWindow: null, requirements: async () => ({}) };
  const addWindow = id => {
    const window = { isDestroyed: () => false, isFocused: () => control.focusedWindow === window,
      webContents: { id, send: (channel, payload) => sent.push({ senderId: id, channel, payload }) } };
    windows.push(window); return window;
  };
  const window = addWindow(17);
  const emit = (child, value) => child.stdout.write(`${JSON.stringify(value)}\n`);
  const spawnNative = () => {
    const child = new EventEmitter();
    children.push(child); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { queueMicrotask(() => child.emit("exit", null, "SIGTERM")); return true; };
    child.stdin = new Writable({ write(bytes, _encoding, done) {
      const request = JSON.parse(bytes.toString()); calls.push(request); done();
      queueMicrotask(() => {
        if (request.method === "configure" && request.hotkey === control.failHotkey && control.failHotkey !== null) {
          emit(child, { type: "response", id: request.id, error: "Actual hotkey registration error" }); return;
        }
        if (request.method === "capture" && control.holdCapture) return;
        if (request.method === "cancelCapture") {
          emit(child, { type: "captureEvent", id: request.id, phase: "abandoned" });
          emit(child, { type: "response", id: request.id, error: "Capture cancelled", abandoned: true }); return;
        }
        let result = null;
        if (request.method === "initialize" || request.method === "configure") {
          result = { supported: true, isActive: request.method === "configure" && request.hotkey !== null };
        } else if (request.method === "frontmostWindow") result = context;
        else if (request.method === "capture") {
          emit(child, { type: "captureEvent", id: request.id, phase: "metadata", context });
          emit(child, { type: "captureEvent", id: request.id, phase: "screenshot", context });
          result = context;
        }
        emit(child, { type: "response", id: request.id, result });
      });
    } });
    queueMicrotask(() => emit(child, { type: "ready" }));
    return child;
  };
  const focus = target => {
    if (control.focusedWindow === target) return;
    if (control.focusedWindow) service.noteBlurredWindow(control.focusedWindow);
    control.focusedWindow = target;
    if (target) service.noteFocusedWindow(target);
  };
  const service = createAppshots({ app: { isPackaged: false, getPath: () => directory },
    getMainWindows: () => windows, getFocusedMainWindow: () => control.focusedWindow ?? windows[0] ?? null,
    focusMainWindow: target => { focusCalls.push(target); focus(target); }, getPreferences: () => options,
    readRequirements: (...args) => control.requirements(...args), onError: error => errors.push(error), logger() {},
    platform: "darwin", helperPath: executable, spawnNative, ...overrides });
  t.after(async () => { await service.dispose(); fs.rmSync(directory, { recursive: true }); });
  await service.initialize();
  focus(window);
  return { service, window, options, control, children, sent, calls, errors, directory, windows, focusCalls, focus, addWindow,
    emit: value => emit(children.at(-1), value), shortcut: () => emit(children.at(-1), { type: "shortcutPressed" }) };
}

test("automatic needs a real recent focus; new-chat alone reuses a new-chat route", () => {
  const now = 100_000;
  assert.equal(appshotDestination(accepting, "automatic", now - 60_000, now), "current");
  assert.equal(appshotDestination(accepting, "automatic", now - 60_001, now), "new");
  assert.equal(appshotDestination({ ...accepting, isNewChatRoute: true }, "automatic", 0, now), "new");
  assert.equal(appshotDestination(accepting, "last-chat", 0, now), "current");
  assert.equal(appshotDestination(accepting, "new-chat", now, now), "new");
  assert.equal(appshotDestination({ ...accepting, isNewChatRoute: true }, "new-chat", 0, now), "current");
  for (const destination of ["automatic", "last-chat", "new-chat"]) {
    assert.equal(appshotDestination({ ...accepting, canAccept: false }, destination, now, now), "new");
  }
});

test("an accepted intro without registered Mini controls still routes the real main composer", async t => {
  const f = await fixture(t);
  f.service.acceptIntro(); f.options.appshotAlwaysSendToMini = true;
  f.service.publishRoute(f.window, accepting); f.service.noteFocusedWindow(f.window);
  f.shortcut(); await tick();
  assert.deepEqual(f.sent.filter(event => event.channel === "minicode:appshots:shortcut").at(-1).payload, { destination: "current", target: context, threadTarget: null });
  assert.equal(f.calls.some(request => request.method === "frontmostWindow"), true);
  f.service.publishRoute(f.window, { ...accepting, canAccept: false, isNewChatRoute: true });
  f.shortcut(); await tick();
  assert.deepEqual(f.sent.filter(event => event.channel === "minicode:appshots:shortcut").at(-1).payload, { destination: "new", target: context, threadTarget: null });
  assert.deepEqual(f.errors, []);
});

test("the produced Mini gate and shortcut route preserve the external target and the original fallback receiver", async t => {
  const shortcuts = [];
  const f = await fixture(t, { getQuickChatEnabled: () => true,
    handleQuickChatAppshotShortcut: (threadTarget, options) => { shortcuts.push({ threadTarget, options }); return true; } });
  f.service.acceptIntro(); f.options.appshotAlwaysSendToMini = true;
  f.service.publishRoute(f.window, accepting);
  assert.equal(f.service.get().quickChatEnabled, true);
  f.shortcut(); await tick();
  assert.equal(shortcuts.length, 1); assert.equal(shortcuts[0].threadTarget, null);
  assert.equal(shortcuts[0].options.preferVisibleMini, true);
  assert.deepEqual(shortcuts[0].options.target, context);
  assert.equal(f.focusCalls.length, 0);
  assert.equal(f.sent.some(event => event.channel === "minicode:appshots:shortcut"), false);
  shortcuts[0].options.onUnavailable();
  assert.equal(f.focusCalls.at(-1), f.window);
  assert.deepEqual(f.sent.filter(event => event.channel === "minicode:appshots:shortcut").at(-1).payload,
    { destination: "current", target: context, threadTarget: null });
});

test("an external shortcut keeps the most recently focused owner and retires it to the most recent remaining window", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const f = await fixture(t), second = f.addWindow(18), third = f.addWindow(19);
  for (const window of f.windows) f.service.publishRoute(window, accepting);
  f.focus(third);
  t.mock.timers.setTime(110_000); f.focus(f.window);
  t.mock.timers.setTime(120_000); f.focus(second); f.focus(null);
  f.shortcut(); await tick();
  assert.equal(f.sent.filter(event => event.channel === "minicode:appshots:shortcut").at(-1).senderId, second.webContents.id);
  assert.equal(f.focusCalls.at(-1), second);
  f.focus(null); f.windows.splice(f.windows.indexOf(second), 1); f.service.releaseWindow(second.webContents.id);
  f.shortcut(); await tick();
  assert.equal(f.sent.filter(event => event.channel === "minicode:appshots:shortcut").at(-1).senderId, f.window.webContents.id);
  assert.equal(f.focusCalls.at(-1), f.window);
  assert.deepEqual(f.errors, []);
});

test("a recent owner with an unpublished or denied route never rehomes an Appshot into another allowed window", async t => {
  const f = await fixture(t), second = f.addWindow(18);
  f.service.publishRoute(f.window, accepting); f.focus(second); f.focus(null);
  f.shortcut(); await tick();
  f.service.publishRoute(second, { ...accepting, allowed: false });
  f.shortcut(); await tick();
  assert.equal(f.sent.filter(event => event.channel === "minicode:appshots:shortcut").length, 0);
  assert.deepEqual(f.focusCalls, []);
  f.service.publishRoute(second, accepting); f.shortcut(); await tick();
  assert.equal(f.sent.filter(event => event.channel === "minicode:appshots:shortcut").at(-1).senderId, second.webContents.id);
  assert.deepEqual(f.errors, []);
});

test("automatic uses current focus and actual blur time after a long foreground stay", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const f = await fixture(t);
  f.service.publishRoute(f.window, accepting);
  t.mock.timers.setTime(160_001); f.shortcut(); await tick();
  t.mock.timers.setTime(200_000); f.focus(null); f.shortcut(); await tick();
  assert.deepEqual(f.sent.filter(event => event.channel === "minicode:appshots:shortcut").map(event => event.payload),
    [{ destination: "current", target: context, threadTarget: null }, { destination: "current", target: context, threadTarget: null }]);
  assert.deepEqual(f.errors, []);
});

test("hotkey persistence records only actual registration success and survives restart", async t => {
  const f = await fixture(t);
  assert.equal((await f.service.setHotkey("DoubleOption")).success, true);
  f.control.failHotkey = "DoubleShift";
  const rejected = await f.service.setHotkey("DoubleShift");
  assert.equal(rejected.success, false); assert.match(rejected.error, /Actual hotkey/);
  assert.equal(rejected.state.configuredHotkey, "DoubleOption");
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.directory, "appshots-state.json"), "utf8")).configuredHotkey, "DoubleOption");
  await f.service.dispose(); await f.service.initialize();
  assert.equal(f.service.get().configuredHotkey, "DoubleOption");
  assert.equal(f.calls.filter(request => request.method === "configure").at(-1).hotkey, "DoubleOption");
});

test("capture admission reads the fixed draft workspace even after the visible route changes", async t => {
  const f = await fixture(t); const reads = [];
  f.service.publishRoute(f.window, accepting);
  f.control.requirements = async (window, root) => { reads.push([window, root]); return { allow_appshots: false }; };
  await assert.rejects(f.service.capture(f.window, { id: "denied", target: context, workspaceRoot: "/owned" }), /administrator requirements/);
  assert.equal(f.calls.some(request => request.method === "capture"), false);
  f.service.publishRoute(f.window, { ...accepting, allowed: false, workspaceRoot: "/later" });
  f.control.requirements = async (window, root) => { reads.push([window, root]); return { allow_appshots: true }; };
  assert.deepEqual(await f.service.capture(f.window, { id: "owned", target: context, workspaceRoot: "/owned" }), context);
  assert.deepEqual(reads, [[f.window, "/owned"], [f.window, "/owned"]]);
  assert.equal(f.calls.filter(request => request.method === "capture").at(-1).soundEnabled, true);
});

test("cancelling before policy admission aborts that capture and cannot be requested by another window", async t => {
  const f = await fixture(t); let finish; let signal;
  f.control.requirements = (_window, _root, ownerSignal) => { signal = ownerSignal; return new Promise(resolve => { finish = resolve; }); };
  const capture = f.service.capture(f.window, { id: "pending-policy", target: context, workspaceRoot: "/owned" });
  await f.service.cancelCapture(999, "pending-policy"); assert.equal(signal.aborted, false);
  await f.service.cancelCapture(f.window.webContents.id, "pending-policy"); assert.equal(signal.aborted, true);
  const rejection = assert.rejects(capture, { name: "AbortError" }); finish({ allow_appshots: true }); await rejection;
  assert.equal(f.calls.some(request => request.method === "capture"), false);
});

test("helper error and later exit preserve one real failure for each pending capture", async t => {
  const f = await fixture(t); f.control.holdCapture = true;
  const capture = f.service.capture(f.window, { id: "native-failed", target: context, workspaceRoot: "/owned" });
  const rejected = assert.rejects(capture, /Actual native error/);
  await tick(); const child = f.children.at(-1);
  child.emit("error", new Error("Actual native error")); child.emit("exit", 1, null);
  await rejected;
  assert.equal(f.service.get().error, "Actual native error");
  assert.equal(f.service.get().isActive, false);
  assert.equal(f.sent.filter(event => event.channel === "minicode:appshots:captureEvent" && event.payload.phase === "failed").length, 1);
});

test("NAT-10: helper crash self-heals with backoff and cancelCapture after crash never throws null stdin TypeError", async t => {
  const f = await fixture(t, { restartDelayMs: 25 });
  assert.equal(f.children.length, 1);
  f.control.holdCapture = true;
  const capture = f.service.capture(f.window, { id: "crash-cap", target: context, workspaceRoot: "/owned" });
  const rejected = assert.rejects(capture, /crashed/);
  await tick();
  const crashedChild = f.children[0];
  crashedChild.emit("error", new Error("Helper process crashed"));
  crashedChild.emit("exit", 139, null);
  await rejected;
  // Cancelling right after worker crashed to null must never throw TypeError on null stdin
  await assert.doesNotReject(() => f.service.cancelCapture(f.window.webContents.id, "crash-cap"));

  // Wait for automatic backoff restart
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(f.children.length, 2, "appshots helper must auto-restart after crash");
  assert.equal(f.service.get().supported, true);
  assert.equal(f.service.get().isActive, true);

  // Subsequent capture succeeds on the recovered helper
  f.control.holdCapture = false;
  const result = await f.service.capture(f.window, { id: "after-heal", target: context, workspaceRoot: "/owned" });
  assert.deepEqual(result, context);
});

test("W11DESK-15: region screenshot controller avoids macOS Cmd+Shift+4, cold-starts hidden main window, and delivers selectionShortcut", async t => {
  const {
    createRegionScreenshotController,
    DEFAULT_REGION_SCREENSHOT_HOTKEYS,
    validateRegionScreenshotHotkey,
  } = require("../../appshots");

  assert.equal(DEFAULT_REGION_SCREENSHOT_HOTKEYS.screenshotToCurrentChat, "Control+Shift+4");
  assert.equal(DEFAULT_REGION_SCREENSHOT_HOTKEYS.screenshotToNewChat, "Control+Alt+Shift+4");
  assert.throws(() => validateRegionScreenshotHotkey("Command+Shift+4", "darwin"), /macOS system screenshot/i);
  assert.throws(() => validateRegionScreenshotHotkey("Shift+Cmd+4", "darwin"), /macOS system screenshot/i);
  assert.throws(() => validateRegionScreenshotHotkey("CmdOrCtrl+Shift+3", "darwin"), /macOS system screenshot/i);
  assert.equal(validateRegionScreenshotHotkey("Control+Shift+4", "darwin"), "Control+Shift+4");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-region-shot-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const prefsPath = path.join(tmpDir, "region-screenshot-hotkeys.json");

  const registered = new Map();
  const unregistered = [];
  const globalShortcut = {
    register(acc, cb) { registered.set(acc, cb); return true; },
    unregister(acc) { unregistered.push(acc); registered.delete(acc); },
  };
  let windows = [];
  const focusedCalls = [];
  const sent = [];
  const createdOptions = [];
  let captureBehavior = "ok";

  const controller = createRegionScreenshotController({
    globalShortcut,
    preferencesPath: prefsPath,
    platform: "darwin",
    getMainWindows: () => windows,
    getFocusedMainWindow: () => windows[0] ?? null,
    createPrimaryWindow: async (opts) => {
      createdOptions.push(opts);
      const win = {
        isDestroyed: () => false,
        webContents: { send: (ch, payload) => sent.push({ ch, payload }) },
      };
      windows.push(win);
      return win;
    },
    focusMainWindow: (win) => focusedCalls.push(win),
    captureRegionImage: async () => {
      if (captureBehavior === "cancel") return { cancelled: true, captureMode: "native-region" };
      return {
        cancelled: false,
        captureMode: "native-region",
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        width: 320,
        height: 180,
      };
    },
  });
  t.after(() => controller.dispose());

  const initState = controller.initialize();
  assert.equal(initState.status.screenshotToCurrentChat.registered, true);
  assert.equal(initState.status.screenshotToNewChat.registered, true);
  assert.equal(registered.has("Control+Shift+4"), true);
  assert.equal(registered.has("Control+Alt+Shift+4"), true);

  // Reject macOS built-in shortcut & duplicate shortcut between current/new
  assert.throws(() => controller.setHotkeys({ screenshotToCurrentChat: "Command+Shift+4" }), /macOS system screenshot/i);
  assert.throws(() => controller.setHotkeys({ screenshotToNewChat: "Control+Shift+4" }), /same shortcut/i);

  // No open main window -> silently creates hidden primary window, captures PNG, dispatches selectionShortcut & focuses window
  const res = await controller.triggerSelection("new");
  assert.equal(res.ok, true);
  assert.equal(res.cancelled, false);
  assert.equal(res.createdHiddenWindow, true);
  assert.equal(res.hasImage, true);
  assert.deepEqual(createdOptions, [{ deferShow: true, show: false }]);
  assert.equal(focusedCalls.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ch, "minicode:screenshot:selectionShortcut");
  assert.equal(sent[0].payload.destination, "new");
  assert.equal(sent[0].payload.imageDataUrl, "data:image/png;base64,iVBORw0KGgo=");

  // Cancelled capture does not deliver or steal focus
  captureBehavior = "cancel";
  const cancelled = await controller.triggerSelection("current");
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.cancelled, true);
  assert.equal(focusedCalls.length, 1);
  assert.equal(sent.length, 1);

  // Updating hotkeys persists atomically and re-registers
  const updated = controller.setHotkeys({ screenshotToCurrentChat: "Control+Shift+5" });
  assert.equal(updated.hotkeys.screenshotToCurrentChat, "Control+Shift+5");
  assert.equal(registered.has("Control+Shift+5"), true);
  assert.equal(JSON.parse(fs.readFileSync(prefsPath, "utf8")).screenshotToCurrentChat, "Control+Shift+5");

  controller.dispose();
  assert.equal(registered.size, 0);
  assert.ok(unregistered.includes("Control+Shift+5"));
});

test("W10DW4-01: cancelled region capture creates zero hidden windows, cold start waits for did-finish-load, and macOS screencapture uses temp PNG without touching clipboard", async t => {
  const { createRegionScreenshotController } = require("../../appshots");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-w10dw4-01-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const spawnedArgs = [];
  let spawnMode = "cancel";
  // Valid 1x1 PNG bytes (width=1, height=1)
  const samplePng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
  let createdWindowCount = 0;
  let windows = [];
  const sent = [];
  const focused = [];

  const controller = createRegionScreenshotController({
    preferencesPath: path.join(tmpDir, "hotkeys.json"),
    tempDir: tmpDir,
    platform: "darwin",
    getMainWindows: () => windows,
    getFocusedMainWindow: () => windows[0] ?? null,
    spawnCapture: (cmd, args) => {
      spawnedArgs.push({ cmd, args });
      const child = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => {
        if (spawnMode === "cancel") {
          child.emit("exit", 1);
          return;
        }
        if (spawnMode === "empty") {
          child.emit("exit", 0);
          return;
        }
        // Write real PNG to the temp file passed to screencapture -i -x <file>
        fs.writeFileSync(args[2], samplePng);
        child.emit("exit", 0);
      });
      return child;
    },
    createPrimaryWindow: async () => {
      createdWindowCount += 1;
      let loading = true;
      const wc = Object.assign(new EventEmitter(), {
        id: 500 + createdWindowCount,
        isDestroyed: () => false,
        isLoading: () => loading,
        isLoadingMainFrame: () => loading,
        send: (ch, payload) => sent.push({ ch, payload, loadingAtSend: loading }),
      });
      const win = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        webContents: wc,
      });
      windows.push(win);
      // Simulate async renderer load finishing 25ms later
      setTimeout(() => {
        loading = false;
        wc.emit("did-finish-load");
      }, 25);
      return win;
    },
    focusMainWindow: (win) => focused.push(win),
  });
  t.after(() => controller.dispose());

  // 1) User cancels capture (exit 1) when no main window exists -> ZERO windows created/leaked!
  const cancelled = await controller.triggerSelection("new");
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.createdHiddenWindow, false);
  assert.equal(createdWindowCount, 0, "cancelled capture must NOT spawn or leak a hidden window");
  assert.equal(spawnedArgs[0].cmd, "screencapture");
  assert.equal(spawnedArgs[0].args[0], "-i");
  assert.equal(spawnedArgs[0].args[1], "-x");
  assert.equal(fs.existsSync(spawnedArgs[0].args[2]), false, "temp path must not remain on disk");

  // 2) Exit 0 with missing/0-byte file also detected as cancelled without spawning window
  spawnMode = "empty";
  const emptyCancel = await controller.triggerSelection("current");
  assert.equal(emptyCancel.cancelled, true);
  assert.equal(createdWindowCount, 0);

  // 3) Successful capture spawns hidden primary window, WAITS for did-finish-load, sends PNG + dimensions, and unlinks temp file
  spawnMode = "ok";
  const ok = await controller.triggerSelection("new");
  assert.equal(ok.ok, true);
  assert.equal(ok.cancelled, false);
  assert.equal(ok.createdHiddenWindow, true);
  assert.equal(createdWindowCount, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].loadingAtSend, false, "must wait for did-finish-load before sending selectionShortcut");
  assert.equal(sent[0].payload.width, 1);
  assert.equal(sent[0].payload.height, 1);
  assert.ok(sent[0].payload.imageDataUrl.startsWith("data:image/png;base64,"));
  assert.equal(fs.existsSync(spawnedArgs[2].args[2]), false, "temp screenshot PNG must be unlinked in finally");
  assert.equal(focused.length, 1);
});

test("NAT-10: createWindowsAppshotBridge captures Windows window metadata + PNG with screen_recording_granted state", async () => {
  const { createWindowsAppshotBridge } = require("../../appshots");
  const samplePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const bridge = createWindowsAppshotBridge({
    desktopCapturer: {
      async getSources() {
        return [
          { id: "window:1:0", name: "MiniCode", thumbnail: { toPNG: () => samplePng }, appIcon: { toPNG: () => samplePng } },
          { id: "window:42:0", name: "Visual Studio Code", thumbnail: { toPNG: () => samplePng }, appIcon: { toPNG: () => samplePng } },
        ];
      },
    },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-win-appshots-"));
  const sent = [];
  const win = { webContents: { id: 19, send: (ch, payload) => sent.push({ ch, payload }) }, isDestroyed: () => false };
  const service = createAppshots({
    app: { getPath: () => dir, isPackaged: false },
    getMainWindows: () => [win],
    getFocusedMainWindow: () => win,
    focusMainWindow: () => {},
    readRequirements: async () => ({ allow_appshots: true }),
    getPreferences: () => ({ appshotDestination: "automatic", appshotSoundEnabled: false }),
    onError: err => { throw err; },
    logger: () => {},
    platform: "win32",
    windowsCaptureBridge: bridge,
  });
  const initState = await service.initialize();
  assert.equal(initState.supported, true);
  assert.equal(initState.isActive, false, "W10DW6-06: Windows Appshots must not hardcode isActive=true without a configured hotkey");
  const activated = await service.setHotkey("DoubleShift");
  assert.equal(activated.isActive, true);
  const deactivated = await service.setHotkey(null);
  assert.equal(deactivated.isActive, false);
  const front = await service.frontmostWindow();
  assert.equal(front.appName, "Visual Studio Code");
  assert.equal(front.windowNumber, 42);
  const captured = await service.capture(win, { id: "win-cap-1", target: front, workspaceRoot: dir });
  assert.equal(captured.permissionGrantState, "screen_recording_granted");
  assert.equal(captured.axTree, null);
  assert.ok(captured.imageDataUrl.startsWith("data:image/png;base64,"));
  assert.ok(captured.appIconDataUrl.startsWith("data:image/png;base64,"));
  const phases = sent.filter(e => e.ch === "minicode:appshots:captureEvent").map(e => e.payload.phase);
  assert.deepEqual(phases, ["metadata", "accessibility", "screenshot"]);
  await service.dispose();
});

test("SETTINGS-12: Appshots exposes platform-specific hotkey catalogs and supports Windows DoubleAlt/DoubleShift while rejecting macOS-only DoubleCommand", async (t) => {
  const {
    createWindowsAppshotBridge,
    getSupportedAppshotHotkeys,
    getRecommendedAppshotHotkeyCatalog,
  } = require("../../appshots");

  // Platform catalog assertions
  assert.deepEqual(getSupportedAppshotHotkeys("darwin"), ["DoubleCommand", "DoubleOption", "DoubleShift"]);
  assert.deepEqual(getSupportedAppshotHotkeys("win32"), ["DoubleAlt", "DoubleShift"]);
  const winCatalog = getRecommendedAppshotHotkeyCatalog("win32");
  assert.deepEqual(winCatalog.map((item) => item.id), ["DoubleAlt", "DoubleShift"]);
  assert.equal(winCatalog[0].label, "Alt + Alt");
  assert.equal(winCatalog[0].descriptionKey, "settings.appshotHotkey.option.windowsAlt");
  assert.equal(winCatalog[0].recommended, true);
  assert.equal(winCatalog[1].label, "Shift + Shift");
  assert.equal(winCatalog[1].descriptionKey, "settings.appshotHotkey.option.windowsShift");

  const macCatalog = getRecommendedAppshotHotkeyCatalog("darwin");
  assert.equal(macCatalog[0].id, "DoubleCommand");
  assert.equal(macCatalog[0].label, "⌘ + ⌘");

  // Windows createAppshots runtime configuration & persistence
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-win-appshots-s12-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Legacy macOS hotkey stored on disk should be safely normalized to null on Windows
  fs.writeFileSync(path.join(dir, "appshots-state.json"), JSON.stringify({ configuredHotkey: "DoubleCommand", hasAcceptedIntro: true }));

  const configuredCalls = [];
  const bridge = createWindowsAppshotBridge({ desktopCapturer: { getSources: async () => [] } });
  const wrappedBridge = {
    ...bridge,
    async configure(req) {
      configuredCalls.push(req.hotkey);
      return bridge.configure(req);
    },
  };
  const win = { webContents: { id: 44, send() {} }, isDestroyed: () => false };
  const service = createAppshots({
    app: { getPath: () => dir, isPackaged: false },
    getMainWindows: () => [win],
    getFocusedMainWindow: () => win,
    focusMainWindow: () => {},
    readRequirements: async () => ({ allow_appshots: true }),
    getPreferences: () => ({ appshotDestination: "automatic", appshotSoundEnabled: false }),
    onError: (err) => { throw err; },
    logger: () => {},
    platform: "win32",
    windowsCaptureBridge: wrappedBridge,
  });
  t.after(async () => { await service.dispose(); });

  const init = await service.initialize();
  assert.equal(init.platform, "win32");
  assert.equal(init.configuredHotkey, null, "macOS DoubleCommand must be normalized to null on Windows");
  assert.equal(init.recommendedHotkey, "DoubleAlt");
  assert.deepEqual(init.supportedHotkeys, ["DoubleAlt", "DoubleShift"]);

  await assert.rejects(() => service.setHotkey("DoubleCommand"), /Unsupported Appshot shortcut/);
  await assert.rejects(() => service.setHotkey("DoubleOption"), /Unsupported Appshot shortcut/);

  const altRes = await service.setHotkey("DoubleAlt");
  assert.equal(altRes.success, true);
  assert.equal(altRes.isActive, true);
  assert.equal(altRes.state.configuredHotkey, "DoubleAlt");
  assert.deepEqual(configuredCalls, ["DoubleAlt"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "appshots-state.json"), "utf8")).configuredHotkey, "DoubleAlt");
});
