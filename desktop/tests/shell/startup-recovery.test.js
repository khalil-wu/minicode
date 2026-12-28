"use strict";
const { desktopRoot } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Execute the production orchestrator with its process/window dependencies.
const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8")
  .match(/async function restartManagedBackend\(reason\) \{[\s\S]*?\n\}/)[0];

function recovery({ mainWindow = null, failureWindow = {}, launchError } = {}) {
  const calls = [];
  let currentWindow = mainWindow;
  const previousRuntime = { apiBaseUrl: "http://127.0.0.1:8000" };
  const nextRuntime = { apiBaseUrl: "http://127.0.0.1:8001" };
  const context = {
    MANAGE_BACKEND: true,
    startupFailureWindow: failureWindow,
    appendDesktopLog: () => {},
    getBackendRuntimeConfig: () => previousRuntime,
    launchManagedBackend: async () => { calls.push("launch"); if (launchError) throw launchError; return nextRuntime; },
    publishBackendRuntimeChange: (previous, next) => {
      assert.equal(previous, previousRuntime);
      assert.equal(next, nextRuntime);
      calls.push("publish");
    },
    windowManager: {
      getMainWindow: () => currentWindow,
      createMainWindow: async () => { calls.push("create"); currentWindow = { ready: true }; },
    },
    closeStartupFailureWindow: () => {
      assert.ok(currentWindow?.ready);
      calls.push("close-error");
      context.startupFailureWindow = null;
    },
  };
  const restart = vm.runInNewContext(`${source}\nrestartManagedBackend;`, context);
  return { restart, calls, context, getWindow: () => currentWindow };
}

test("a ready restarted sidecar replaces the startup error surface with the main app", async () => {
  const audit = recovery();
  await audit.restart("startup import failure");
  assert.deepEqual(audit.calls, ["launch", "publish", "create", "close-error"]);
  assert.equal(audit.context.startupFailureWindow, null);
  assert.equal(audit.getWindow().ready, true);
});

test("restarting a backend preserves an existing main window and its unsent draft", async () => {
  const mainWindow = { unsentDraft: "Keep this draft" };
  const audit = recovery({ mainWindow });
  await audit.restart("process exit");
  assert.deepEqual(audit.calls, ["launch", "publish"]);
  assert.equal(audit.getWindow(), mainWindow);
  assert.equal(mainWindow.unsentDraft, "Keep this draft");
});

test("a failed restart retains the original failure surface and propagates the real error", async () => {
  const failureWindow = {};
  const launchError = new Error("Backend import failed");
  const audit = recovery({ failureWindow, launchError });
  await assert.rejects(audit.restart("process exit"), (error) => error === launchError);
  assert.deepEqual(audit.calls, ["launch"]);
  assert.equal(audit.context.startupFailureWindow, failureWindow);
  assert.equal(audit.getWindow(), null);
});

test("window-binding bridge failure reaches startup recovery and retry proves the bridge before backend launch", async () => {
  const startupSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8")
    .match(/async function attemptAppStartup\(source = "startup"\) \{[\s\S]*?\n\}/)[0];
  const calls = [];
  let bridgeAvailable = false;
  let trayPreferenceSyncs = 0;
  const context = { startupRetryInFlight: false, rollbackPreparationInProgress: false, desktopCleanupFailed: false, appendDesktopLog() {}, process: { env: {} }, EMBEDDED_BROWSER_TOKEN: "private-bridge-token", MANAGE_BACKEND: true,
    petManager: null, petInitialization: null, generalMaintenance: null, path,
    popoutWindow: { initialize() { calls.push("popout"); } },
    appshots: { async initialize() { calls.push("appshots"); } },
    taskPresence: { syncPreferences() { calls.push("tray"); trayPreferenceSyncs++; } },
    dialog: { showErrorBox(title, message) { assert.fail(`${title}: ${message}`); } },
    app: { isPackaged: false, getPath: () => "fixture-home" }, getAppRoot: () => "fixture-app",
    createPetManager: () => ({ initialize: async () => {}, restoreMini: async () => {} }),
    desktopPreferences: { getPreferences: () => ({}) }, startGeneralMaintenance: () => ({ dispose() {} }),
    backendSidecar: { resetStopRequested() {} },
    embeddedBrowserBridge: { async start() { calls.push("bridge"); if (!bridgeAvailable) throw new Error("Binding listener unavailable"); return "http://127.0.0.1:43123"; } },
    launchManagedBackend: async () => {
      assert.equal(context.process.env.MINICODE_EMBEDDED_BROWSER_ENDPOINT, "http://127.0.0.1:43123");
      assert.equal(context.process.env.MINICODE_EMBEDDED_BROWSER_TOKEN, "private-bridge-token"); calls.push("backend");
    },
    windowManager: { createMainWindow: async () => calls.push("window") },
    serializeError: (error) => ({ message: error.message }),
    createStartupFailureWindow: async (error) => { assert.equal(error.message, "Binding listener unavailable"); calls.push("error-surface"); },
    closeStartupFailureWindow: () => calls.push("close-error"),
  };
  const startup = vm.runInNewContext(`${startupSource}\nattemptAppStartup;`, context);
  assert.equal(await startup(), false);
  assert.deepEqual(calls, ["bridge", "error-surface"]);
  bridgeAvailable = true;
  assert.equal(await startup("startup-retry"), true);
  assert.deepEqual(calls, ["bridge", "error-surface", "bridge", "backend", "appshots", "window", "popout", "tray", "close-error"]);
  assert.equal(trayPreferenceSyncs, 1);
});

test("cold startup launches main window concurrently with backend readiness and tears it down cleanly on backend failure", async () => {
  const startupSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8")
    .match(/async function attemptAppStartup\(source = "startup"\) \{[\s\S]*?\n\}/)[0];
  let resolveBackend;
  let rejectBackend;
  let backendResolved = false;
  let windowCreatedBeforeBackendReady = false;
  let destroyedWindow = false;
  let errorSurfaceShown = false;
  const fakeWindow = {
    isDestroyed: () => destroyedWindow,
    destroy: () => { destroyedWindow = true; },
  };
  const makeContext = () => ({
    startupRetryInFlight: false, rollbackPreparationInProgress: false, desktopCleanupFailed: false,
    appendDesktopLog() {}, process: { env: {} }, EMBEDDED_BROWSER_TOKEN: "tok", MANAGE_BACKEND: true,
    petManager: null, petInitialization: null, generalMaintenance: null, path,
    popoutWindow: { initialize() {} },
    appshots: { async initialize() {} },
    taskPresence: { syncPreferences() {} },
    dialog: { showErrorBox() {} },
    app: { isPackaged: false, getPath: () => "fixture-home" }, getAppRoot: () => "fixture-app",
    createPetManager: () => ({ initialize: async () => {}, restoreMini: async () => {} }),
    desktopPreferences: { getPreferences: () => ({}) }, startGeneralMaintenance: () => ({ dispose() {} }),
    backendSidecar: { resetStopRequested() {} },
    embeddedBrowserBridge: { async start() { return "http://127.0.0.1:43123"; } },
    launchManagedBackend: () => new Promise((resolve, reject) => {
      resolveBackend = () => { backendResolved = true; resolve(); };
      rejectBackend = reject;
    }),
    windowManager: {
      createMainWindow: async () => {
        windowCreatedBeforeBackendReady = !backendResolved;
        return fakeWindow;
      },
    },
    serializeError: (error) => ({ message: error.message }),
    createStartupFailureWindow: async () => { errorSurfaceShown = true; },
    closeStartupFailureWindow: () => {},
  });

  // 1) Main window is launched without waiting for backend readiness to resolve
  const okCtx = makeContext();
  const okStartup = vm.runInNewContext(`${startupSource}\nattemptAppStartup;`, okCtx);
  const running = okStartup("cold-start");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(windowCreatedBeforeBackendReady, true);
  resolveBackend();
  assert.equal(await running, true);
  assert.equal(destroyedWindow, false);

  // 2) If backend readiness ultimately fails, concurrently created window is torn down and recovery surface appears
  backendResolved = false;
  destroyedWindow = false;
  errorSurfaceShown = false;
  const failCtx = makeContext();
  const failStartup = vm.runInNewContext(`${startupSource}\nattemptAppStartup;`, failCtx);
  const failing = failStartup("cold-start-fail");
  await new Promise((resolve) => setImmediate(resolve));
  rejectBackend(new Error("backend crashed during boot"));
  assert.equal(await failing, false);
  assert.equal(destroyedWindow, true);
  assert.equal(errorSurfaceShown, true);

  // 3) pty-manager lazy-loads native PTY only on first spawnSession
  const ptyManager = require("../../pty-manager");
  let loadCount = 0;
  ptyManager.init({
    loadPty: () => {
      loadCount += 1;
      return {
        spawn: () => {
          let onExitCb;
          return {
            pid: 0,
            process: "sh",
            write() {},
            resize() {},
            kill() { onExitCb?.({ exitCode: 0 }); },
            onData() {},
            onExit(cb) { onExitCb = cb; },
          };
        },
      };
    },
    sanitizedPtyEnv: () => ({}),
    assertTrustedPath: (cwd) => cwd,
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
  });
  assert.equal(loadCount, 0);
  const spawned = ptyManager.spawnSession(process.cwd(), "conv-lazy-pty", "win-lazy-pty");
  assert.equal(loadCount, 1);
  await ptyManager.killSession(spawned.session_id, "conv-lazy-pty", "win-lazy-pty");
});

test("W10DW2-01: managed startup locks backend port before window creation, reveals after ready, creates failure surface before destroying failed window, and guards window-all-closed on Windows/Linux", async () => {
  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const startupSource = mainSource.match(/async function attemptAppStartup\(source = "startup"\) \{[\s\S]*?\n\}/)[0];
  const windowAllClosedSource = mainSource.match(/app\.on\("window-all-closed",[\s\S]*?\}\);/)[0];

  // 1) Success path: resolveBackendRuntime locks port before createMainWindow({ deferShow: true }), then revealMainWindow runs after backend ready.
  const order = [];
  const lockedRuntime = { apiBaseUrl: "http://127.0.0.1:8009", backendPort: 8009 };
  let receivedDeferShow = null;
  let receivedRuntimeArg = null;
  let revealedWindow = null;
  const fakeWin = { isDestroyed: () => false, destroy: () => order.push("destroy-main") };
  const okCtx = {
    startupRetryInFlight: false, rollbackPreparationInProgress: false, desktopCleanupFailed: false,
    appendDesktopLog() {}, process: { env: {} }, EMBEDDED_BROWSER_TOKEN: "tok", MANAGE_BACKEND: true,
    petManager: null, petInitialization: null, generalMaintenance: null, path,
    popoutWindow: { initialize() {} },
    appshots: { async initialize() { order.push("appshots"); } },
    taskPresence: { syncPreferences() {} },
    dialog: { showErrorBox() {} },
    app: { isPackaged: false, getPath: () => "fixture-home" }, getAppRoot: () => "fixture-app",
    createPetManager: () => ({ initialize: async () => {}, restoreMini: async () => {} }),
    desktopPreferences: { getPreferences: () => ({}) }, startGeneralMaintenance: () => ({ dispose() {} }),
    backendSidecar: { resetStopRequested() {} },
    embeddedBrowserBridge: { async start() { order.push("bridge"); return "http://127.0.0.1:43123"; } },
    resolveBackendRuntime: async () => { order.push("resolve-port"); return lockedRuntime; },
    launchManagedBackend: async (rt) => { receivedRuntimeArg = rt; order.push("backend"); },
    windowManager: {
      createMainWindow: async (opts) => { receivedDeferShow = opts?.deferShow; order.push("create-window"); return fakeWin; },
      revealMainWindow: (win) => { revealedWindow = win; order.push("reveal-window"); },
    },
    serializeError: (e) => ({ message: e.message }),
    createStartupFailureWindow: async () => { order.push("create-error"); },
    closeStartupFailureWindow: () => { order.push("close-error"); },
  };
  const okStartup = vm.runInNewContext(`${startupSource}\nattemptAppStartup;`, okCtx);
  assert.equal(await okStartup("cold-start"), true);
  assert.equal(receivedDeferShow, true);
  assert.equal(receivedRuntimeArg, lockedRuntime);
  assert.equal(revealedWindow, fakeWin);
  assert.ok(order.indexOf("resolve-port") < order.indexOf("create-window"));
  assert.ok(order.indexOf("backend") < order.indexOf("reveal-window"));

  // 2) Failure path on Windows/Linux: failure window is created BEFORE main window is destroyed, and window-all-closed never calls app.quit() during startupRetryInFlight.
  for (const platform of ["win32", "linux"]) {
    const failOrder = [];
    let quitCalled = 0;
    let windowAllClosedHandler = null;
    const failCtx = {
      startupRetryInFlight: false, rollbackPreparationInProgress: false, appQuitRequested: false, desktopCleanupFailed: false,
      appendDesktopLog() {}, process: { env: {}, platform }, EMBEDDED_BROWSER_TOKEN: "tok", MANAGE_BACKEND: true,
      petManager: null, petInitialization: null, generalMaintenance: null, path,
      popoutWindow: { initialize() {} },
      appshots: { async initialize() {} },
      taskPresence: { syncPreferences() {} },
      dialog: { showErrorBox() {} },
      app: {
        isPackaged: false,
        getPath: () => "fixture-home",
        on: (ev, fn) => { if (ev === "window-all-closed") windowAllClosedHandler = fn; },
        quit: () => { quitCalled += 1; },
      },
      getAppRoot: () => "fixture-app",
      createPetManager: () => ({ initialize: async () => {}, restoreMini: async () => {} }),
      desktopPreferences: { getPreferences: () => ({}) }, startGeneralMaintenance: () => ({ dispose() {} }),
      backendSidecar: { resetStopRequested() {} },
      embeddedBrowserBridge: { async start() { return "http://127.0.0.1:43123"; } },
      resolveBackendRuntime: async () => lockedRuntime,
      launchManagedBackend: async () => { throw new Error("backend failed"); },
      windowManager: {
        createMainWindow: async () => ({
          isDestroyed: () => false,
          destroy: () => {
            failOrder.push("destroy-main");
            // Simulate Electron emitting window-all-closed if a window disappears during transition.
            windowAllClosedHandler?.();
          },
        }),
        revealMainWindow: () => { failOrder.push("unexpected-reveal"); },
      },
      serializeError: (e) => ({ message: e.message }),
      createStartupFailureWindow: async () => { failOrder.push("create-failure-window"); },
      closeStartupFailureWindow: () => {},
    };
    const failStartup = vm.runInNewContext(`${windowAllClosedSource}\n${startupSource}\nattemptAppStartup;`, failCtx);
    assert.equal(await failStartup("cold-start-fail"), false);
    assert.deepEqual(failOrder, ["create-failure-window", "destroy-main"]);
    assert.equal(quitCalled, 0);
  }
});
