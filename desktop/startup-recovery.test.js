"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Execute the production orchestrator with its process/window dependencies.
const source = fs.readFileSync(path.join(__dirname, "main.js"), "utf8")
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
  const startupSource = fs.readFileSync(path.join(__dirname, "main.js"), "utf8")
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
  const startupSource = fs.readFileSync(path.join(__dirname, "main.js"), "utf8")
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
  const ptyManager = require("./pty-manager");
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
