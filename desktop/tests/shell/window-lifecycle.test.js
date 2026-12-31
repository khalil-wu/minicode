"use strict";
const { desktopRoot } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { closeWindowsAfterDraftCommit } = require("../../window-lifecycle");
const { RealtimeVoiceManager } = require("../../realtime-voice-manager");

test("transition close waits for each real closed event after the existing draft barrier resumes", async () => {
  const events = [];
  const window = new EventEmitter();
  window.isDestroyed = () => false;
  window.close = () => { events.push("close-requested"); };
  let completed = false;
  const closing = closeWindowsAfterDraftCommit([window]).then(() => { completed = true; events.push("barrier-finished"); });
  await Promise.resolve();
  assert.equal(completed, false);
  events.push("draft-transaction-committed");
  window.emit("closed");
  await closing;
  assert.deepEqual(events, ["close-requested", "draft-transaction-committed", "barrier-finished"]);
});

test("actual main drain retains a failed closed-window operation and retries it before stopping the backend", async () => {
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const release = source.slice(source.indexOf("const windowCleanupTasks ="), source.indexOf("async function launchManagedBackend"));
  const drain = source.slice(source.indexOf("async function drainDesktopResources()"), source.indexOf("async function prepareAutomaticRollback()"));
  const events = [];
  let attempts = 0;
  const context = {
    module: { exports: {} }, Promise, RealtimeVoiceManager,
    RealtimeVoiceHotkey: class { registerGlobalHotkeyAsync() { return Promise.resolve(); } getState() { return {}; } dispose() {} },
    createDictationPlaybackDucker: () => ({ async setActive() { return { paused: [] }; } }),
    globalShortcut: { register() { return false; }, unregister() {} },
    remoteDesktop: null,
    dockIcon: { dispose() { events.push("dock-icon-stopped"); } },
    popoutWindow: { dispose() { events.push("popout-stopped"); } },
    appshots: { async dispose() { events.push("appshots-disposed"); } },
    miniQuickChat: { async dispose() { events.push("mini-disposed"); } },
    taskPresence: { dispose() { events.push("task-presence-stopped"); } },
    orphanExecReaper: { clearOwnedExecs() { events.push("orphan-ledger-cleared"); } },
    dictationHotkeys: { async dispose() { events.push("dictation-stopped"); } },
    generalMaintenance: null, petManager: null, petInitialization: null,
    EMBEDDED_BROWSER_TOKEN: "owned-fixture-token",
    appendDesktopLog(message) { events.push(message); },
    windowManager: { clearWindowStateSaveTimer() {}, persistWindowState() {} },
    embeddedBrowserBridge: { releaseWindow() {}, async stop() { events.push("bridge-stopped"); } },
    embeddedBrowserManager: { releaseWindow() {}, disposeAll() {} },
    vscodeWorkbenchHost: { async disposeAll() { events.push("source-workbenches-exited"); } },
    ptyManager: { async releaseWindow() { attempts++; if (attempts === 1) throw new Error("terminal has not reported exit"); events.push("window-pty-exited"); },
      async killAllSessions() { events.push("all-pty-exited"); } },
    async releaseEditorWindow() { events.push("editor-released"); },
    backendSidecar: { async stopBackendSidecar() { events.push("backend-exited"); }, getBackendProcess: () => null },
  };
  vm.runInNewContext(`${release}\n${drain}\nmodule.exports={releaseWindowResources,drainDesktopResources,windowCleanupTasks};`, context);
  const lifecycle = context.module.exports;
  const record = { windowOwnerId: "primary", windowInstanceId: "owned-window", runtime: {} };
  await assert.rejects(lifecycle.releaseWindowResources(record), /has not reported exit/);
  assert.equal(lifecycle.windowCleanupTasks.size, 1);
  await assert.rejects(lifecycle.drainDesktopResources(), /has not reported exit/);
  assert.equal(events.filter(event => event === "popout-stopped").length, 1, "Popout shortcuts stop before a failed owned release aborts the drain");
  assert.equal(events.includes("backend-exited"), false);
  assert.equal(events.includes("orphan-ledger-cleared"), false, "failed drain must preserve active-exec ledger for orphan reclamation");
  assert.equal(events.includes("source-workbenches-exited"), false, "failed owned release retains the source workbenches until explicit retry");
  await lifecycle.drainDesktopResources();
  assert.equal(events.filter(event => event === "popout-stopped").length, 2, "the explicit retry also disposes Popout ownership");
  assert.equal(attempts, 2);
  assert.equal(lifecycle.windowCleanupTasks.size, 0);
  assert.ok(events.includes("dock-icon-stopped"), "dockIcon.dispose() must actually execute during drain");
  assert.ok(events.indexOf("window-pty-exited") >= 0 && events.indexOf("window-pty-exited") < events.indexOf("backend-exited"));
  assert.ok(events.indexOf("source-workbenches-exited") >= 0 && events.indexOf("source-workbenches-exited") < events.indexOf("backend-exited"));
  assert.ok(events.indexOf("dictation-stopped") >= 0 && events.indexOf("dictation-stopped") < events.indexOf("backend-exited"));
  assert.ok(events.indexOf("mini-disposed") >= 0 && events.indexOf("mini-disposed") < events.indexOf("appshots-disposed"));
  assert.ok(events.indexOf("task-presence-stopped") >= 0 && events.indexOf("task-presence-stopped") < events.indexOf("backend-exited"));
  assert.ok(events.indexOf("dock-icon-stopped") >= 0 && events.indexOf("dock-icon-stopped") < events.indexOf("backend-exited"));
  assert.ok(events.indexOf("backend-exited") >= 0 && events.indexOf("backend-exited") < events.indexOf("orphan-ledger-cleared"), "orphan active-exec ledger clears only after backend and PTY shutdown");
});

test("actual rollback preparation orders committed closes, backend exit and trusted compatibility CLI", async () => {
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const prepare = source.slice(source.indexOf("async function prepareAutomaticRollback()"), source.indexOf('app.on("before-quit"'));
  const events = [];
  const context = { module: { exports: {} }, path, process: { platform: "win32", resourcesPath: "current-resources" },
    rollbackPreparationInProgress: false, PYTHON_COMMAND: "must-not-select-user-override",
    app: { isPackaged: true, getPath: () => "current-user-data" },
    backendSidecar: { requestBackendStop() { events.push("restarts-disabled"); } },
    miniQuickChat: { prepareClose() { events.push("mini-close-prepared"); } },
    windowManager: { getMainWindows: () => ["owned-window"], getAuxiliaryWindows: () => ["mini-window"] },
    async closeWindowsAfterDraftCommit(windows) { events.push(windows[0] === "mini-window" ? "mini-drafts-committed-and-window-closed" : "drafts-committed-and-windows-closed"); },
    async drainDesktopResources() { events.push("all-owned-resources-exited"); },
    getAppRoot: () => "current-resources",
    updater: { async prepareRollbackData(options) { events.push("cli"); assert.equal(options.pythonCommand, path.join("current-resources", "python-runtime", "python.exe"));
      assert.equal(options.stateRoot, "current-user-data"); return { ok: true }; } },
  };
  vm.runInNewContext(`${prepare}\nmodule.exports=prepareAutomaticRollback;`, context);
  assert.equal((await context.module.exports()).ok, true);
  assert.deepEqual(events, ["restarts-disabled", "mini-close-prepared", "mini-drafts-committed-and-window-closed", "drafts-committed-and-windows-closed", "all-owned-resources-exited", "cli"]);
  assert.equal(context.rollbackPreparationInProgress, true);
});

test("closeWindowsAfterDraftCommit never deadlocks on cancel, renderer crash, or prevented unload timeout", async () => {
  // 1. User cancels close confirmation -> immediate rejection with ERR_WINDOW_CLOSE_CANCELLED
  const cancelledWindow = new EventEmitter();
  cancelledWindow.isDestroyed = () => false;
  cancelledWindow.close = () => { queueMicrotask(() => cancelledWindow.emit("close-cancelled")); };
  await assert.rejects(
    closeWindowsAfterDraftCommit([cancelledWindow], { timeoutMs: 200 }),
    error => error.code === "ERR_WINDOW_CLOSE_CANCELLED",
  );

  // 2. Renderer crashes during close -> destroyed and resolved cleanly
  const crashedWindow = new EventEmitter();
  let destroyed = false;
  crashedWindow.webContents = new EventEmitter();
  crashedWindow.isDestroyed = () => destroyed;
  crashedWindow.destroy = () => { destroyed = true; crashedWindow.emit("closed"); };
  crashedWindow.close = () => { queueMicrotask(() => crashedWindow.webContents.emit("render-process-gone", {}, { reason: "crashed" })); };
  await closeWindowsAfterDraftCommit([crashedWindow], { timeoutMs: 200 });
  assert.equal(destroyed, true);

  // 3. Unload stays blocked until timeout: forceOnTimeout=false rejects, forceOnTimeout=true destroys and resolves
  const stuckWindow = new EventEmitter();
  let stuckDestroyed = false;
  stuckWindow.webContents = new EventEmitter();
  stuckWindow.isDestroyed = () => stuckDestroyed;
  stuckWindow.destroy = () => { stuckDestroyed = true; stuckWindow.emit("closed"); };
  stuckWindow.close = () => { stuckWindow.webContents.emit("will-prevent-unload", { preventDefault() {} }); };
  await assert.rejects(
    closeWindowsAfterDraftCommit([stuckWindow], { timeoutMs: 30, forceOnTimeout: false }),
    error => error.code === "ERR_WINDOW_CLOSE_TIMEOUT",
  );
  assert.equal(stuckDestroyed, false);

  await closeWindowsAfterDraftCommit([stuckWindow], { timeoutMs: 30, forceOnTimeout: true });
  assert.equal(stuckDestroyed, true);
});

test("prepareAutomaticRollback resets rollbackPreparationInProgress and restores sidecar/mini state on close cancellation", async () => {
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const prepare = source.slice(source.indexOf("async function prepareAutomaticRollback()"), source.indexOf('app.on("before-quit"'));
  const events = [];
  const context = {
    module: { exports: {} },
    path,
    process: { platform: "darwin", resourcesPath: "current-resources" },
    rollbackPreparationInProgress: false,
    PYTHON_COMMAND: "python3",
    app: { isPackaged: false, getPath: () => "current-user-data" },
    backendSidecar: {
      requestBackendStop() { events.push("stop-requested"); },
      resetStopRequested() { events.push("stop-reset"); },
    },
    miniQuickChat: {
      prepareClose() { events.push("mini-prepare"); },
      cancelClose() { events.push("mini-cancel"); },
    },
    windowManager: { getMainWindows: () => ["main-win"], getAuxiliaryWindows: () => [] },
    async closeWindowsAfterDraftCommit(windows) {
      if (windows.length > 0) throw Object.assign(new Error("Window close was cancelled by the user."), { code: "ERR_WINDOW_CLOSE_CANCELLED" });
    },
    async drainDesktopResources() { events.push("drain-should-not-run"); },
    getAppRoot: () => "current-resources",
    updater: { async prepareRollbackData() { events.push("rollback-should-not-run"); } },
  };
  vm.runInNewContext(`${prepare}\nmodule.exports=prepareAutomaticRollback;`, context);
  await assert.rejects(context.module.exports(), /cancelled/i);
  assert.equal(context.rollbackPreparationInProgress, false);
  assert.deepEqual(events, ["stop-requested", "mini-prepare", "mini-cancel", "stop-reset"]);
});

test("preloaded windows skip only the editor release of a failed, retired startup backend", async () => {
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const release = source.slice(source.indexOf("async function releaseLocalEditorWindow"), source.indexOf("async function launchManagedBackend"));
  const events = [];
  let process = null;
  const tasks = new Map();
  const releaseWindow = vm.runInNewContext(release + "\nreleaseWindowResources;", {
    windowCleanupTasks: tasks, EMBEDDED_BROWSER_TOKEN: "fixture", appendDesktopLog() {},
    backendSidecar: { getBackendProcess: () => process },
    embeddedBrowserBridge: { releaseWindow() { events.push("bridge"); } },
    realtimeVoiceManager: { releaseWindow() { events.push("voice"); } },
    embeddedBrowserManager: { releaseWindow() { events.push("browser"); } },
    ptyManager: { async releaseWindow() { events.push("pty"); } },
    async releaseEditorWindow() { events.push("editor"); throw new Error("editor failed to release"); },
  });
  let rejectLaunch;
  const startupBackend = new Promise((_, reject) => { rejectLaunch = reject; });
  const closing = releaseWindow({ startupBackend });
  assert.deepEqual(events, ["bridge", "voice", "browser", "pty"]);
  rejectLaunch(new Error("failed to start"));
  await closing;
  assert.equal(tasks.size, 0);
  assert.equal(events.includes("editor"), false);

  // Even without a live process, a ready or previously open window must report failures.
  for (const record of [{ startupBackend: Promise.resolve() }, {}]) {
    await assert.rejects(releaseWindow(record), /editor failed to release/);
  }
  process = {};
  const partial = { startupBackend };
  await assert.rejects(releaseWindow(partial), /editor failed to release/);
  process = null;
  await assert.rejects(releaseWindow(partial, true), /editor failed to release/);
  assert.equal(tasks.size, 3);
  assert.equal(events.filter(event => event === "editor").length, 4);
});
