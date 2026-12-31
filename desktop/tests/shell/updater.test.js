"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const {
  acceptUpdateActivitySnapshot,
  attemptAutomaticRollback,
  beginBootHealthCheck,
  buildUpdatePreflight,
  createRollbackBackup,
  executeInstallTransaction,
  expectedRollbackDirectory,
  normalizeUpdateActivitySnapshot,
  prepareRollbackData,
  readHealthState,
  resolveRollbackExecutable,
  validatedFeedUrl,
  writeHealthState,
} = require("../../updater");

function updaterTempRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

function updaterConfigurationFixture(t, { packaged = true, bundledFeed = false, runtimeFeed = "", unsigned = false, unsignedTest = false,
  platform = "win32", driver } = {}) {
  const root = updaterTempRoot(t, "minicode-update-configuration-");
  if (bundledFeed) fs.writeFileSync(path.join(root, "app-update.yml"), "provider: generic\nurl: https://updates.example.com/minicode\n");
  if (unsigned) fs.writeFileSync(path.join(root, "UNSIGNED_BUILD"), "unsigned test build\n");
  if (unsignedTest) fs.writeFileSync(path.join(root, "UNSIGNED_TEST_BUILD"), "manual installation only\n");
  const calls = { imports: 0, timers: 0, feeds: [], checks: 0 };
  const scheduled = [];
  const fakeUpdater = driver || Object.assign(new EventEmitter(), {
    autoDownload: null,
    setFeedURL: (feed) => calls.feeds.push(feed),
    checkForUpdates: async () => { calls.checks += 1; },
  });
  const module = { exports: {} };
  const load = (name) => {
    if (name === "electron-updater") { calls.imports += 1; return { autoUpdater: fakeUpdater }; }
    return requireDesktop(name);
  };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "updater.js"), "utf8"), {
    module, require: load, URL, process: { env: { MINICODE_UPDATE_FEED_URL: runtimeFeed }, resourcesPath: root, platform, pid: process.pid },
    setTimeout: callback => { calls.timers += 1; scheduled.push(callback); },
    setInterval: callback => { scheduled.push(callback); },
    clearTimeout: () => {},
  }, { filename: "updater.js" });
  const app = { isPackaged: packaged, getVersion: () => "0.2.0", getPath: () => root };
  return { updater: module.exports, app, calls, fakeUpdater, scheduled };
}

for (const platform of ["win32", "darwin"]) {
  test(`${platform} rechecks a download from the previous process before offering installation`, async t => {
    const { updater, app, calls, fakeUpdater } = updaterConfigurationFixture(t, { bundledFeed: true, platform });
    const healthFile = path.join(app.getPath("userData"), "update-health.json");
    writeHealthState(healthFile, { status: "downloaded", previous_version: app.getVersion(), pending_version: "0.3.0" });
    await updater.init({ app });
    assert.ok((await updater.preflight()).checks.some(check => check.code === "update.not_ready"));
    assert.equal(await updater.check(), true);
    assert.equal(calls.checks, 1);
    fakeUpdater.emit("update-available", { version: "0.3.0" });
    assert.equal(updater.getStatus().status, "available");
    fakeUpdater.emit("update-downloaded", { version: "0.3.0" });
    assert.equal((await updater.preflight()).version, "0.3.0");
    assert.equal(await updater.check(), true);
    assert.equal(calls.checks, 1);
    assert.equal(updater.getStatus().status, "ready");
  });
}

async function beginUpdateInstallation(t, platform, driver) {
  const { updater, app, fakeUpdater } = updaterConfigurationFixture(t, { bundledFeed: true, platform, driver });
  const root = updaterTempRoot(t, "minicode-update-install-");
  const exe = platform === "darwin" ? path.join(root, "MiniCode.app/Contents/MacOS/MiniCode") : path.join(root, "MiniCode.exe");
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, "test installation");
  const profile = app.getPath("userData");
  app.getPath = name => name === "exe" ? exe : profile;
  let revision = 0;
  const window = { webContents: { send(channel, payload) {
    if (channel === "minicode:update:activity:request") {
      updater.updateActivity("primary", { ...emptyActivity(++revision), requestIds: [payload.requestId] });
    }
  } } };
  updater.registerWindow("primary");
  await updater.init({ app, getMainWindows: () => [window], getWindowRecord: () => ({ windowInstanceId: "primary" }) });
  fakeUpdater.emit("update-downloaded", { version: "0.3.0" });
  const preflight = await updater.preflight();
  assert.equal(preflight.allowed, true);
  const result = await updater.install({ fingerprint: preflight.fingerprint });
  return { updater, result, healthFile: path.join(profile, "update-health.json") };
}

test("electron-updater's synchronous install error cannot report success or leave the install locked", async t => {
  const { BaseUpdater } = require("electron-updater/out/BaseUpdater");
  const driver = new BaseUpdater(null, { version: "0.2.0" });
  driver.logger = null;
  assert.equal(driver.installerPath, null);
  const { updater, result, healthFile } = await beginUpdateInstallation(t, "win32", driver);
  assert.equal(result.installed, false);
  assert.equal(result.reason, "install_failed");
  assert.match(result.message, /No update filepath provided/);
  assert.equal(readHealthState(healthFile).status, "install_failed");
  assert.equal(updater.getStatus().status, "error");
  driver.emit("update-downloaded", { version: "0.3.0" });
  assert.equal((await updater.preflight()).allowed, true);
});

test("a delayed Squirrel error releases the install lock and requires a fresh download event", async t => {
  const driver = new EventEmitter();
  driver.quitAndInstall = () => {};
  const { updater, result, healthFile } = await beginUpdateInstallation(t, "darwin", driver);
  assert.equal(result.installed, true);
  assert.equal(updater.getStatus().status, "installing");
  assert.equal(readHealthState(healthFile).status, "installing");
  assert.equal(await updater.check(), false);
  assert.equal(await updater.download(), false);
  driver.emit("error", new Error("native update rejected https://updates.invalid/private-native-route"));
  assert.equal(readHealthState(healthFile).status, "install_failed");
  assert.doesNotMatch(JSON.stringify([readHealthState(healthFile), updater.getStatus()]), /private-native-route/);
  const checks = (await updater.preflight()).checks;
  assert.ok(checks.some(check => check.code === "install.unlocked"));
  assert.ok(checks.some(check => check.code === "update.not_ready"));
  driver.emit("update-downloaded", { version: "0.3.1" });
  assert.equal((await updater.preflight()).allowed, true);
});

test("a local package without an update feed never schedules a missing-config request", async (t) => {
  const { updater, app, calls } = updaterConfigurationFixture(t);
  await updater.init({ app });
  assert.equal(updater.getStatus().status, "unavailable");
  assert.equal(await updater.check(), false);
  assert.equal(calls.imports, 0);
  assert.equal(calls.timers, 0);
});

test("development builds report unavailable updates", async (t) => {
  const { updater, app, calls } = updaterConfigurationFixture(t, { packaged: false });
  await updater.init({ app });
  assert.equal(updater.getStatus().status, "unavailable");
  assert.equal(calls.imports, 0);
});

test("a declared bundled feed keeps update checks enabled", async (t) => {
  const { updater, app, calls } = updaterConfigurationFixture(t, { bundledFeed: true });
  await updater.init({ app });
  assert.equal(calls.imports, 1);
  assert.equal(calls.timers, 1);
  assert.equal(await updater.check(), true);
  assert.equal(calls.checks, 1);
});

test("an explicit runtime feed works without bundled update configuration", async (t) => {
  const { updater, app, calls } = updaterConfigurationFixture(t, { runtimeFeed: "https://updates.example.com/minicode" });
  await updater.init({ app });
  assert.deepEqual(calls.feeds.map((feed) => ({ ...feed })), [{ provider: "generic", url: "https://updates.example.com/minicode" }]);
  assert.equal(calls.timers, 1);
  assert.equal(await updater.check(), true);
});

test("the update provider alone receives the feed URL and a rejected check is reported once", async t => {
  const { BaseUpdater } = require("electron-updater/out/BaseUpdater");
  const driver = new BaseUpdater(null, { version: "0.2.0", isPackaged: true });
  const runtimeFeed = "https://updates.invalid/private-route?access=example-private-token/";
  const logs = [], messages = [];
  const log = message => logs.push(message);
  driver.logger = { info: log, warn: log, error: log };
  let provider;
  driver.setFeedURL = options => { provider = options; };
  driver.doCheckForUpdates = async () => {
    driver.emit("checking-for-update");
    throw Object.assign(new Error("GET " + runtimeFeed), { statusCode: 503 });
  };
  const { app, updater } = updaterConfigurationFixture(t, { runtimeFeed, driver });
  await updater.init({ app, logger: log, getMainWindows: () => [{ webContents: {
    send: (channel, status) => { if (channel === "minicode:update:status") messages.push(status); },
  } }] });
  assert.equal(provider.url, runtimeFeed);
  await assert.rejects(updater.check(), error => {
    assert.doesNotMatch(error.stack, /private-route|example-private-token/);
    return /HTTP 503/.test(error.message);
  });
  assert.deepEqual(messages.map(status => status.status), ["checking", "error"]);
  assert.match(updater.getStatus().message, /HTTP 503/);
  assert.doesNotMatch(JSON.stringify([logs, messages]), /updates\.invalid|private-route|example-private-token/);
  driver.doCheckForUpdates = async () => driver.emit("update-not-available", { version: app.getVersion() });
  assert.equal(await updater.check(), true);
  assert.equal(updater.getStatus().status, "current");
});

test("synchronous checks and rejected downloads without error events still unlock retry", async t => {
  const { updater, app, fakeUpdater } = updaterConfigurationFixture(t, { bundledFeed: true });
  await updater.init({ app });
  const failure = () => Object.assign(new Error("private transport details"), { code: "ECONNRESET" });
  fakeUpdater.checkForUpdates = () => { throw failure(); };
  await assert.rejects(updater.check(), /ECONNRESET/);
  assert.equal(updater.getStatus().status, "error");
  fakeUpdater.checkForUpdates = async () => fakeUpdater.emit("update-available", { version: "0.3.0" });
  assert.equal(await updater.check(), true);
  assert.equal(updater.getStatus().status, "available");
  for (const start of [() => { throw failure(); }, () => Promise.reject(failure())]) {
    fakeUpdater.downloadUpdate = start;
    await assert.rejects(updater.download(), /ECONNRESET/);
    assert.equal(updater.getStatus().status, "error");
    assert.doesNotMatch(updater.getStatus().message, /private transport/);
  }
  fakeUpdater.downloadUpdate = async () => fakeUpdater.emit("update-downloaded", { version: "0.3.0" });
  assert.equal(await updater.download(), true);
  assert.equal(updater.getStatus().status, "ready");
});

test("a rejected runtime provider never falls through to bundled updates", async t => {
  const logs = [];
  const { updater, app, fakeUpdater, calls } = updaterConfigurationFixture(t, {
    runtimeFeed: "https://updates.invalid/private-route", bundledFeed: true,
  });
  fakeUpdater.setFeedURL = ({ url }) => { throw new Error("Provider rejected " + url); };
  await updater.init({ app, logger: message => logs.push(message) });
  assert.equal(updater.getStatus().status, "error");
  assert.doesNotMatch(JSON.stringify([logs, updater.getStatus()]), /private-route/);
  assert.equal(await updater.check(), false);
  assert.equal(calls.checks, 0);
  assert.equal(calls.timers, 0);
});

test("scheduled checks publish each failure once and recover on the next interval", async t => {
  const { app, updater, fakeUpdater, scheduled } = updaterConfigurationFixture(t, { bundledFeed: true });
  const statuses = [], logs = [];
  await updater.init({ app, idlePollIntervalMs: 0, logger: message => logs.push(message),
    getMainWindows: () => [{ webContents: { send: (_channel, status) => statuses.push(status.status) } }] });
  assert.equal(scheduled.length, 2);
  const [initial, periodic] = scheduled;
  const failure = new Error("invalid response from private endpoint");
  fakeUpdater.checkForUpdates = async () => {
    fakeUpdater.emit("checking-for-update");
    fakeUpdater.emit("error", failure);
    throw failure;
  };
  initial();
  await new Promise(setImmediate);
  assert.deepEqual(statuses, ["checking", "error"]);
  assert.equal(logs.filter(line => line.includes("check failed")).length, 1);
  assert.doesNotMatch(JSON.stringify([logs, updater.getStatus()]), /private endpoint/);
  fakeUpdater.checkForUpdates = async () => fakeUpdater.emit("update-not-available", { version: app.getVersion() });
  periodic();
  await new Promise(setImmediate);
  assert.deepEqual(statuses, ["checking", "error", "current"]);
});

test("manual test builds never start the updater even with bundled and runtime feeds", async (t) => {
  const { updater, app, calls } = updaterConfigurationFixture(t, {
    unsignedTest: true, bundledFeed: true, runtimeFeed: "https://updates.example.com/minicode",
  });
  const seen = [];
  await updater.init({ app, onStatusChanged: state => seen.push(state.status), getPreferences: () => ({ autoDownloadUpdates: true }) });
  assert.deepEqual(seen, ["disabled"]);
  assert.equal(updater.getStatus().codeSigned, false);
  assert.equal(updater.isCodeSigned(), false);
  assert.equal(await updater.check(), false);
  assert.equal(await updater.download(), false);
  assert.equal((await updater.install()).installed, false);
  assert.deepEqual(calls, { imports: 0, timers: 0, feeds: [], checks: 0 });
});

test("an unsigned build skips Authenticode verification by policy and says so in its status", async (t) => {
  const { updater, app, calls, fakeUpdater } = updaterConfigurationFixture(t, { bundledFeed: true, unsigned: true });
  await updater.init({ app });
  assert.equal(calls.imports, 1);
  assert.equal(updater.isCodeSigned(), false);
  assert.equal(typeof fakeUpdater.verifyUpdateCodeSignature, "function");
  assert.equal(await fakeUpdater.verifyUpdateCodeSignature(["MiniCode Team"], "C:/updates/MiniCode-Setup.exe"), null);
  assert.equal(updater.getStatus().codeSigned, false);
});

test("a signed build keeps electron-updater's own signature verification", async (t) => {
  const { updater, app, fakeUpdater } = updaterConfigurationFixture(t, { bundledFeed: true });
  await updater.init({ app });
  assert.equal(updater.isCodeSigned(), true);
  assert.equal(fakeUpdater.verifyUpdateCodeSignature, undefined);
  assert.equal(updater.getStatus().codeSigned, true);
});

test("macOS ignores a Windows signing marker and still honors the offline test marker", async t => {
  const options = { platform: "darwin", unsigned: true, bundledFeed: true, runtimeFeed: "https://updates.example.com/minicode" };
  const desktop = updaterConfigurationFixture(t, options);
  await desktop.updater.init({ app: desktop.app });
  assert.equal(desktop.fakeUpdater.verifyUpdateCodeSignature, undefined);
  assert.equal(desktop.updater.getStatus().codeSigned, true);
  assert.equal(desktop.calls.feeds.length, 1);
  const offline = updaterConfigurationFixture(t, { ...options, unsignedTest: true });
  await offline.updater.init({ app: offline.app });
  assert.equal(offline.updater.getStatus().status, "disabled");
  assert.equal(offline.updater.getStatus().codeSigned, false);
  assert.deepEqual(offline.calls, { imports: 0, timers: 0, feeds: [], checks: 0 });
});

test("automatic download follows the desktop preference at every check", async (t) => {
  const { updater, app, calls, fakeUpdater } = updaterConfigurationFixture(t, { bundledFeed: true });
  let autoDownloadUpdates = false;
  await updater.init({ app, getPreferences: () => ({ autoDownloadUpdates }) });
  assert.equal(fakeUpdater.autoDownload, false);
  autoDownloadUpdates = true;
  assert.equal(await updater.check(), true);
  assert.equal(fakeUpdater.autoDownload, true);
  assert.equal(calls.checks, 1);
  autoDownloadUpdates = false;
  await updater.check();
  assert.equal(fakeUpdater.autoDownload, false);
});

for (const cancelled of [true, false]) {
  test(`automatic downloads belong to the check and allow retry after ${cancelled ? "cancellation" : "failure"}`, async t => {
    const { updater, app, fakeUpdater, calls } = updaterConfigurationFixture(t, { bundledFeed: true });
    const { promise, reject } = Promise.withResolvers();
    const info = { version: "0.3.0" };
    fakeUpdater.checkForUpdates = async () => {
      if (++calls.checks === 1) {
        fakeUpdater.emit("update-available", info);
        return { downloadPromise: promise };
      }
      fakeUpdater.emit("update-not-available", { version: app.getVersion() });
      return { isUpdateAvailable: false };
    };
    await updater.init({ app, getPreferences: () => ({ autoDownloadUpdates: true }) });
    const checking = updater.check();
    await new Promise(setImmediate);
    assert.equal(updater.getStatus().status, "downloading");
    fakeUpdater.emit("download-progress", { percent: 20 });
    assert.equal(updater.getStatus().version, info.version);
    if (cancelled) {
      const concurrent = updater.download();
      fakeUpdater.emit("update-cancelled", info);
      reject(new Error("cancelled"));
      assert.deepEqual(await Promise.all([checking, concurrent]), [false, false]);
      assert.equal(updater.getStatus().status, "cancelled");
      assert.equal(updater.getStatus().version, info.version);
      fakeUpdater.downloadUpdate = async () => {
        assert.equal(updater.getStatus().status, "downloading");
        fakeUpdater.emit("update-downloaded", info);
      };
      assert.equal(await updater.download(), true);
      assert.equal(updater.getStatus().status, "ready");
    } else {
      const failure = new Error("download failed");
      fakeUpdater.emit("error", failure);
      reject(failure);
      await assert.rejects(checking, /download failed/);
      assert.equal(updater.getStatus().status, "error");
      assert.equal(await updater.check(), true);
      assert.equal(updater.getStatus().status, "current");
      assert.equal(calls.checks, 2);
    }
  });
}

test("status transitions reach the menu listener once per state", async (t) => {
  const { updater, app } = updaterConfigurationFixture(t, { packaged: false });
  const seen = [];
  await updater.init({ app, onStatusChanged: (status) => seen.push(status.status) });
  assert.deepEqual(seen, ["unavailable"]);
  assert.equal(updater.getStatus().codeSigned, true);
});

function emptyActivity(revision = 1) {
  return {
    revision,
    rendererInstanceId: "renderer-test-instance",
    runtimeReady: true,
    activeTurns: [],
    sideChatStreams: [],
    pendingPrompts: [],
    uploadingAttachments: [],
    dirtyEditors: [],
    backgroundTasks: [],
    pendingDrafts: [],
    draftStates: [],
  };
}

test("update feeds require HTTPS and reject embedded credentials", () => {
  assert.equal(validatedFeedUrl("https://updates.example.com/minicode/"), "https://updates.example.com/minicode");
  assert.throws(() => validatedFeedUrl("http://updates.example.com/minicode"), /must use HTTPS/);
  assert.throws(() => validatedFeedUrl("https://user:pass@updates.example.com/minicode"), /cannot contain credentials/);
});

test("update feed host allowlist is enforced when configured", () => {
  const previous = process.env.MINICODE_UPDATE_ALLOWED_HOSTS;
  process.env.MINICODE_UPDATE_ALLOWED_HOSTS = "updates.example.com";
  try {
    assert.equal(validatedFeedUrl("https://updates.example.com/minicode"), "https://updates.example.com/minicode");
    assert.throws(() => validatedFeedUrl("https://other.example.com/minicode"), /not allowlisted/);
  } finally {
    if (previous === undefined) delete process.env.MINICODE_UPDATE_ALLOWED_HOSTS;
    else process.env.MINICODE_UPDATE_ALLOWED_HOSTS = previous;
  }
});

test("update activity snapshots are strict, canonical, and monotonic", () => {
  const normalized = normalizeUpdateActivitySnapshot({
    ...emptyActivity(10),
    activeTurns: ["turn-b", "turn-a", "turn-a"],
  });
  assert.deepEqual(normalized.activeTurns, ["turn-a", "turn-b"]);
  assert.throws(
    () => normalizeUpdateActivitySnapshot({ ...emptyActivity(11), dirtyEditors: undefined }),
    /dirtyEditors must be an array/,
  );
  assert.throws(
    () => normalizeUpdateActivitySnapshot({ ...emptyActivity(11), pendingPrompts: [""] }),
    /invalid identifier/,
  );

  const accepted = acceptUpdateActivitySnapshot(null, emptyActivity(20));
  assert.equal(accepted.accepted, true);
  const stale = acceptUpdateActivitySnapshot(accepted.snapshot, {
    ...emptyActivity(19),
    dirtyEditors: ["C:\\workspace\\unsaved.ts"],
  });
  assert.equal(stale.accepted, false);
  assert.deepEqual(stale.snapshot, accepted.snapshot);
  const replacementRenderer = acceptUpdateActivitySnapshot(accepted.snapshot, {
    ...emptyActivity(1),
    rendererInstanceId: "renderer-reloaded-instance",
  });
  assert.equal(replacementRenderer.accepted, true);
});

test("update preflight fails closed for unknown or active work and fingerprints authoritative state", () => {
  const unknown = buildUpdatePreflight({ updateReady: true, readyVersion: "2.0.0" });
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.checks.some((check) => check.code === "activity.unknown"), true);

  const restoring = buildUpdatePreflight({
    activity: { ...emptyActivity(1), runtimeReady: false },
    updateReady: true,
    readyVersion: "2.0.0",
  });
  assert.equal(restoring.allowed, false);
  assert.equal(restoring.checks.some((check) => check.code === "runtime.not_ready"), true);

  const blocked = buildUpdatePreflight({
    activity: {
      ...emptyActivity(2),
      activeTurns: ["conv-running"],
      pendingPrompts: ["approval-1"],
      dirtyEditors: ["C:\\workspace\\dirty.ts"],
    },
    activePtys: [{ session_id: "term-1", conversation_id: "conv-terminal" }],
    updateReady: true,
    readyVersion: "2.0.0",
  });
  assert.equal(blocked.allowed, false);
  assert.deepEqual(
    blocked.checks.filter((check) => check.severity === "blocking").map((check) => check.code),
    ["turn.running", "prompt.pending", "editor.dirty", "pty.running"],
  );

  const clear = buildUpdatePreflight({
    activity: emptyActivity(3),
    activePtys: [],
    updateReady: true,
    readyVersion: "2.0.0",
  });
  assert.equal(clear.allowed, true);
  const reordered = buildUpdatePreflight({
    activity: { ...emptyActivity(3), activeTurns: [] },
    activePtys: [],
    updateReady: true,
    readyVersion: "2.0.0",
  });
  assert.equal(reordered.fingerprint, clear.fingerprint);
  const newer = buildUpdatePreflight({
    activity: emptyActivity(4),
    activePtys: [],
    updateReady: true,
    readyVersion: "2.0.0",
  });
  assert.equal(newer.fingerprint, clear.fingerprint);
  const changedWork = buildUpdatePreflight({
    activity: { ...emptyActivity(5), dirtyEditors: ["C:\\workspace\\dirty.ts"] },
    activePtys: [],
    updateReady: true,
    readyVersion: "2.0.0",
  });
  assert.notEqual(changedWork.fingerprint, clear.fingerprint);

  const staleActivity = buildUpdatePreflight({
    activity: emptyActivity(6),
    activityStale: true,
    updateReady: true,
    readyVersion: "2.0.0",
  });
  assert.equal(staleActivity.allowed, false);
  assert.equal(staleActivity.checks.some((check) => check.code === "activity.stale"), true);
});

test("update install transaction rechecks the fingerprint after backup", async () => {
  const initial = buildUpdatePreflight({
    activity: emptyActivity(10),
    updateReady: true,
    readyVersion: "2.0.0",
  });
  const changed = buildUpdatePreflight({
    activity: { ...emptyActivity(11), activeTurns: ["conv-started-during-backup"] },
    updateReady: true,
    readyVersion: "2.0.0",
  });
  let readCount = 0;
  let committed = false;
  const result = await executeInstallTransaction({
    fingerprint: initial.fingerprint,
    readPreflight: () => (readCount++ === 0 ? initial : changed),
    createBackup: async () => ({ backupDirectory: "backup", executableRelativePath: "MiniCode.exe" }),
    commitInstall: async () => { committed = true; },
  });
  assert.equal(result.installed, false);
  assert.equal(result.reason, "preflight_changed");
  assert.equal(committed, false);
});

test("manual update permits a live shell while idle restart and unsaved editors stay protected", () => {
  const state = { activity: emptyActivity(), updateReady: true, readyVersion: "2.0.0",
    activePtys: [{ session_id: "idle-shell", conversation_id: "terminal-chat" }] };
  const idle = buildUpdatePreflight({ ...state, reason: "idle" });
  const user = buildUpdatePreflight({ ...state, reason: "user" });
  assert.equal(idle.allowed, false);
  assert.equal(idle.checks.find(check => check.code === "pty.running").severity, "blocking");
  assert.equal(user.allowed, true);
  assert.equal(user.checks.find(check => check.code === "pty.running").severity, "warning");
  assert.equal(buildUpdatePreflight(state).allowed, false, "an unspecified caller retains idle protection");
  assert.equal(buildUpdatePreflight({ ...state, reason: "unknown" }).allowed, false);
  const dirty = buildUpdatePreflight({ ...state, reason: "user",
    activity: { ...emptyActivity(), dirtyEditors: ["unsaved.ts"] } });
  assert.equal(dirty.allowed, false);
  assert.equal(dirty.checks.find(check => check.code === "editor.dirty").severity, "blocking");
  // Codex getLocalUpdatePlan().warn: active turns, side-chat streams and
  // pending prompts warn for explicit user installs (confirmed in the UI),
  // while idle restarts keep refusing them.
  const active = { ...state, activity: { ...emptyActivity(), activeTurns: ["conv-1"], sideChatStreams: ["side-1"], pendingPrompts: ["prompt-1"] } };
  const userActive = buildUpdatePreflight({ ...active, reason: "user" });
  assert.equal(userActive.allowed, true);
  for (const code of ["turn.running", "side_chat.running", "prompt.pending"]) {
    assert.equal(userActive.checks.find(check => check.code === code).severity, "warning", code);
  }
  const idleActive = buildUpdatePreflight({ ...active, reason: "idle" });
  assert.equal(idleActive.allowed, false);
  for (const code of ["turn.running", "side_chat.running", "prompt.pending"]) {
    assert.equal(idleActive.checks.find(check => check.code === code).severity, "blocking", code);
  }
});

test("a manual fingerprint cannot authorize an idle update transaction", async () => {
  const state = { activity: emptyActivity(), updateReady: true, readyVersion: "2.0.0" };
  const user = buildUpdatePreflight({ ...state, reason: "user" });
  const idle = buildUpdatePreflight({ ...state, reason: "idle" });
  assert.equal(user.allowed, true);
  assert.equal(idle.allowed, true);
  assert.notEqual(user.fingerprint, idle.fingerprint);
  let backedUp = false;
  let committed = false;
  const result = await executeInstallTransaction({ fingerprint: user.fingerprint,
    readPreflight: async () => idle,
    createBackup: async () => { backedUp = true; return {}; },
    commitInstall: async () => { committed = true; } });
  assert.equal(result.reason, "preflight_stale");
  assert.equal(backedUp, false);
  assert.equal(committed, false);
});

test("the native update menu explicitly requests user installation and preserves dirty editor refusal", async () => {
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const start = source.indexOf("function updateConfirmationLocale()");
  const end = source.indexOf("function buildApplicationMenu", start);
  assert.ok(start >= 0 && end > start);
  let activity = emptyActivity();
  const calls = [];
  const dialogs = [];
  const moduleBox = { exports: {} };
  vm.runInNewContext(source.slice(start, end) + "\nmodule.exports = requestUpdateFromMenu;", {
    module: moduleBox,
    process: { platform: "win32" },
    app: { getName: () => "MiniCode" },
    desktopPreferences: { getPreferences: () => ({ localeOverride: "en-US" }) },
    windowManager: { getFocusedMainWindow: () => null },
    updater: {
      preflight: async (request) => { calls.push(["preflight", request.reason]);
        return buildUpdatePreflight({ reason: request.reason, activity, updateReady: true, readyVersion: "2.0.0",
          activePtys: [{ session_id: "idle-shell", conversation_id: "terminal-chat" }] }); },
      install: async (request) => { calls.push(["install", request.reason]); return { installed: true }; },
    },
    dialog: { showMessageBox: async (request) => { dialogs.push(request); } },
    appendDesktopLog: () => {},
  });
  await moduleBox.exports((_zh, en) => en, "install");
  assert.deepEqual(calls, [["preflight", "user"], ["install", "user"]]);
  assert.equal(dialogs.length, 0);
  activity = { ...emptyActivity(), dirtyEditors: ["unsaved.ts"] };
  await moduleBox.exports((_zh, en) => en, "install");
  assert.deepEqual(calls, [["preflight", "user"], ["install", "user"], ["preflight", "user"]]);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].detail, /unsaved changes/);
});

test("the preload and owned IPC relay preserve explicit idle reason and default manual requests to user", async () => {
  const handlers = new Map();
  const mainFrame = {};
  const contents = { id: 41, mainFrame };
  const window = { isDestroyed: () => false, webContents: contents };
  const calls = [];
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console,
    require: name => name === "electron" ? { ipcMain: {
      on() {}, handle: (channel, handler) => handlers.set(channel, handler),
    } } : requireDesktop(name),
  });
  moduleBox.exports.init({ getWindowForSender: sender => sender === contents ? window : null,
    getWindowRecord: () => ({ windowInstanceId: "updates-window" }),
    updater: {
      preflight: async request => { calls.push(["preflight", request?.reason]); return { allowed: true }; },
      install: async request => { calls.push(["install", request?.reason, request?.fingerprint]); return { installed: true }; },
    },
  });
  moduleBox.exports.registerIpcHandlers();
  let runtime;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({ ipcRenderer: { on() {}, removeListener() {}, sendSync: () => ({}),
      invoke: async (channel, ...args) => handlers.get(channel)({ sender: contents, senderFrame: mainFrame }, ...args) },
      contextBridge: { exposeInMainWorld: (_key, value) => { runtime = value; } } }),
    process: { env: {}, argv: [], contextIsolated: true, platform: "win32", arch: "x64" }, window: {}, console,
  });
  await runtime.desktop.updates.preflight();
  await runtime.desktop.updates.install({ fingerprint: "manual-fingerprint" });
  await runtime.desktop.updates.preflight({ reason: "idle" });
  await runtime.desktop.updates.install({ fingerprint: "idle-fingerprint", reason: "idle" });
  assert.deepEqual(calls, [["preflight", "user"], ["install", "user", "manual-fingerprint"],
    ["preflight", "idle"], ["install", "idle", "idle-fingerprint"]]);
  assert.throws(() => handlers.get("minicode:update:install")({ sender: contents, senderFrame: {} },
    { fingerprint: "manual-fingerprint", reason: "user" }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
});

test("update install transaction commits only after two matching preflights", async () => {
  const current = buildUpdatePreflight({
    activity: emptyActivity(15),
    updateReady: true,
    readyVersion: "2.0.0",
  });
  const events = [];
  const result = await executeInstallTransaction({
    fingerprint: current.fingerprint,
    readPreflight: () => {
      events.push("preflight");
      return current;
    },
    createBackup: async () => {
      events.push("backup");
      return { backupDirectory: "backup", executableRelativePath: "MiniCode.exe" };
    },
    commitInstall: async () => { events.push("commit"); },
  });
  assert.deepEqual(result, { installed: true });
  assert.deepEqual(events, ["preflight", "backup", "preflight", "commit"]);
});

test("native active downloads enter preflight through the injected producer and clear only when it settles", async (t) => {
  const { updater, app } = updaterConfigurationFixture(t, { packaged: false });
  let live = ["paused-original-download"];
  await updater.init({ app, getActiveDownloadIds: () => live });
  const blocked = await updater.preflight();
  const check = blocked.checks.find(item => item.code === "download.active");
  assert.equal(check.severity, "blocking");
  assert.deepEqual(Array.from(check.details.ids), live);
  live = [];
  const clear = await updater.preflight();
  assert.equal(clear.checks.some(item => item.code === "download.active"), false);
  assert.equal(clear.checks.some(item => item.code === "download.clear"), true);
  assert.notEqual(clear.fingerprint, blocked.fingerprint);
});

test("a native browser download beginning during update backup prevents installation", async () => {
  let live = [];
  const read = () => buildUpdatePreflight({ activity: emptyActivity(), activeDownloadIds: live, updateReady: true, readyVersion: "2.0.0" });
  const idle = read();
  assert.equal(idle.allowed, true);
  let committed = false;
  const result = await executeInstallTransaction({ fingerprint: idle.fingerprint, readPreflight: read,
    createBackup: async () => { live = ["started-during-backup"]; return { backupDirectory: "backup", executableRelativePath: "MiniCode.exe" }; },
    commitInstall: async () => { committed = true; } });
  assert.equal(result.installed, false); assert.equal(result.reason, "preflight_changed"); assert.equal(committed, false);
  assert.equal(result.preflight.checks.find(item => item.code === "download.active").severity, "blocking");
  const paused = read();
  live = ["a-different-active-download"];
  assert.notEqual(read().fingerprint, paused.fingerprint);
  live = [];
  assert.equal(read().allowed, true);
});

test("update boot health requires recovery after a second unconfirmed launch", t => {
  const root = updaterTempRoot(t, "minicode-update-health-");
  const app = { getPath: () => root, getVersion: () => "2.0.0" };
  const file = path.join(root, "update-health.json");
  writeHealthState(file, {
    status: "installing",
    previous_version: "1.9.0",
    pending_version: "2.0.0",
    boot_attempts: 0,
  });

  assert.equal(beginBootHealthCheck(app).status, "booting");
  assert.equal(beginBootHealthCheck(app).status, "recovery_required");
  assert.equal(readHealthState(file).boot_attempts, 2);
});

test("rollback backup copies the complete installation tree", async t => {
  const root = updaterTempRoot(t, "minicode-update-backup-");
  const installRoot = path.join(root, "install");
  const userData = path.join(root, "user-data");
  const executable = path.join(installRoot, "MiniCode.exe");
  fs.mkdirSync(path.join(installRoot, "resources", "app"), { recursive: true });
  fs.writeFileSync(executable, "old executable", "utf8");
  fs.writeFileSync(path.join(installRoot, "resources", "app", "package.json"), "old resources", "utf8");
  const app = {
    getPath(name) {
      return name === "exe" ? executable : userData;
    },
    getVersion: () => "1.9.0",
  };
  beginBootHealthCheck(app);

  const backup = await createRollbackBackup(app);

  assert.equal(
    fs.readFileSync(path.join(backup.backupDirectory, "MiniCode.exe"), "utf8"),
    "old executable",
  );
  assert.equal(
    fs.readFileSync(path.join(backup.backupDirectory, "resources", "app", "package.json"), "utf8"),
    "old resources",
  );
});

test("rollback backup rejects an incomplete installation copy", async t => {
  const root = updaterTempRoot(t, "minicode-update-incomplete-");
  const installRoot = path.join(root, "install");
  const userData = path.join(root, "user-data");
  const missingExecutable = path.join(installRoot, "MiniCode.exe");
  fs.mkdirSync(installRoot, { recursive: true });
  fs.writeFileSync(path.join(installRoot, "resources.pak"), "resource", "utf8");
  const app = {
    getPath(name) {
      return name === "exe" ? missingExecutable : userData;
    },
    getVersion: () => "1.9.1",
  };
  beginBootHealthCheck(app);

  await assert.rejects(
    createRollbackBackup(app),
    /Rollback backup is incomplete: executable is missing/,
  );
});

test("rollback executable is accepted only from the expected version directory", t => {
  const root = updaterTempRoot(t, "minicode-update-path-");
  const userData = path.join(root, "user-data");
  const app = {
    getPath(name) {
      return name === "userData" ? userData : path.join(root, "current", "MiniCode.exe");
    },
  };
  const expectedDirectory = expectedRollbackDirectory(app, "1.8.0");
  const expectedExecutable = path.join(expectedDirectory, "MiniCode.exe");
  fs.mkdirSync(expectedDirectory, { recursive: true });
  fs.writeFileSync(expectedExecutable, "old executable", "utf8");

  assert.equal(resolveRollbackExecutable(app, {
    previous_version: "1.8.0",
    rollback_backup_dir: expectedDirectory,
    rollback_executable_relative: "MiniCode.exe",
  }), expectedExecutable);
  assert.equal(resolveRollbackExecutable(app, {
    previous_version: "1.8.0",
    rollback_backup_dir: path.join(root, "attacker-controlled"),
    rollback_executable_relative: "MiniCode.exe",
  }), "");
  assert.equal(resolveRollbackExecutable(app, {
    previous_version: "1.8.0",
    rollback_backup_dir: expectedDirectory,
    rollback_executable_relative: path.join("..", "MiniCode.exe"),
  }), "");
});

test("automatic rollback launches the backed-up executable and exits the failed version", async t => {
  const root = updaterTempRoot(t, "minicode-update-launch-");
  const userData = path.join(root, "user-data");
  const app = {
    getPath(name) {
      if (name === "userData") return userData;
      if (name === "exe") return path.join(root, "current", path.basename(process.execPath));
      throw new Error(`unexpected app path: ${name}`);
    },
    getVersion: () => "2.0.0",
    releaseSingleInstanceLockCalled: false,
    quitCalled: false,
    releaseSingleInstanceLock() {
      this.releaseSingleInstanceLockCalled = true;
    },
    quit() {
      this.quitCalled = true;
    },
  };
  beginBootHealthCheck(app);
  const backupDirectory = expectedRollbackDirectory(app, "1.9.0");
  const executableName = path.basename(process.execPath);
  const backupExecutable = path.join(backupDirectory, executableName);
  fs.mkdirSync(backupDirectory, { recursive: true });
  fs.copyFileSync(process.execPath, backupExecutable);

  // Production detaches its replacement. Wait for this short-lived test
  // executable to close before removing its installation, including on Windows.
  const unref = t.mock.method(require("node:child_process").ChildProcess.prototype, "unref");
  const launched = await attemptAutomaticRollback(app, {
    status: "recovery_required",
    previous_version: "1.9.0",
    pending_version: "2.0.0",
    rollback_backup_dir: backupDirectory,
    rollback_executable_relative: executableName,
  }, async () => {
    assert.equal(app.releaseSingleInstanceLockCalled, false);
    assert.equal(app.quitCalled, false);
    return { ok: true, queue_count: 1, cancellation_count: 1, rewritten_count: 1 };
  });

  const child = unref.mock.calls.find(call => call.this.spawnfile === backupExecutable)?.this;
  assert.ok(child);
  if (child.exitCode === null && child.signalCode === null) {
    child.ref();
    await require("node:events").once(child, "close");
  }
  assert.equal(launched, true);
  assert.equal(app.releaseSingleInstanceLockCalled, true);
  assert.equal(app.quitCalled, true);
});

test("rollback preparation failure retains current user data and never releases ownership or launches old code", async t => {
  const root = updaterTempRoot(t, "minicode-rollback-rejected-");
  const userData = path.join(root, "user-data");
  fs.mkdirSync(userData, { recursive: true });
  const draft = path.join(userData, "authored-draft.txt");
  fs.writeFileSync(draft, "latest unsaved editor/composer content", "utf8");
  const calls = [];
  const app = { getPath: () => userData, getVersion: () => "new-version",
    releaseSingleInstanceLock() { calls.push("release"); }, quit() { calls.push("quit"); } };
  beginBootHealthCheck(app);
  const backupDirectory = expectedRollbackDirectory(app, "old-version");
  fs.mkdirSync(backupDirectory, { recursive: true });
  fs.writeFileSync(path.join(backupDirectory, "MiniCode.exe"), "must never launch");
  await assert.rejects(attemptAutomaticRollback(app, {
    previous_version: "old-version", pending_version: "new-version", status: "recovery_required",
    rollback_backup_dir: backupDirectory, rollback_executable_relative: "MiniCode.exe",
  }, async () => { throw new Error("A live owner still holds the queue lease"); }), /live owner/);
  assert.deepEqual(calls, []);
  assert.equal(fs.readFileSync(draft, "utf8"), "latest unsaved editor/composer content");
  assert.match(readHealthState(path.join(userData, "update-health.json")).rollback_error, /live owner/);
});

test("trusted rollback helper runs the current backend module with explicit state root and propagates its exit verdict", async () => {
  const { EventEmitter } = require("node:events");
  const { PassThrough } = require("node:stream");
  const calls = [];
  const spawnProcess = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => {
      child.stdout.end('{"ok":true,"queue_count":1,"cancellation_count":1,"rewritten_count":1}\n');
      child.emit("close", 0, null);
    });
    return child;
  };
  const stateRoot = path.resolve("中文 用户数据");
  const backendRoot = path.resolve("current resources");
  const receipt = await prepareRollbackData({ pythonCommand: "current-python", stateRoot, backendRoot }, spawnProcess);
  assert.equal(receipt.ok, true);
  assert.deepEqual(calls[0].args, ["-B", "-m", "backend.bootstrap.prepare_rollback", "--state-root", stateRoot]);
  assert.equal(calls[0].options.cwd, backendRoot);
  assert.equal(calls[0].options.env.PYTHONPATH, backendRoot);
  assert.equal(calls[0].options.env.MINICODE_STATE_ROOT, stateRoot);
  assert.equal(calls[0].options.windowsHide, true);
  await assert.rejects(prepareRollbackData({ pythonCommand: "current-python", stateRoot, backendRoot }, () => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => { child.stderr.end("disk full during atomic projection"); child.emit("close", 1, null); });
    return child;
  }), /disk full/);
});

test("macOS .app rollback backup copies the entire app bundle including Frameworks, Resources, and Info.plist", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-macos-rollback-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appBundle = path.join(root, "Applications", "MiniCode.app");
  const macOsDir = path.join(appBundle, "Contents", "MacOS");
  const frameworksDir = path.join(appBundle, "Contents", "Frameworks", "Electron Framework.framework");
  const resourcesDir = path.join(appBundle, "Contents", "Resources");
  const userData = path.join(root, "user-data");
  fs.mkdirSync(macOsDir, { recursive: true });
  fs.mkdirSync(frameworksDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  const exePath = path.join(macOsDir, "MiniCode");
  fs.writeFileSync(exePath, "binary", "utf8");
  fs.writeFileSync(path.join(appBundle, "Contents", "Info.plist"), "<plist/>", "utf8");
  fs.writeFileSync(path.join(frameworksDir, "Electron Framework"), "framework", "utf8");
  fs.writeFileSync(path.join(resourcesDir, "app.asar"), "asar-payload", "utf8");

  const app = {
    getPath: (name) => (name === "exe" ? exePath : userData),
    getVersion: () => "0.2.4",
  };
  beginBootHealthCheck(app);
  const backup = await createRollbackBackup(app);
  assert.equal(backup.executableRelativePath, path.join("Contents", "MacOS", "MiniCode"));
  assert.equal(fs.existsSync(path.join(backup.backupDirectory, "Contents", "Info.plist")), true);
  assert.equal(fs.existsSync(path.join(backup.backupDirectory, "Contents", "Frameworks", "Electron Framework.framework", "Electron Framework")), true);
  assert.equal(fs.existsSync(path.join(backup.backupDirectory, "Contents", "Resources", "app.asar")), true);
  const resolvedExe = resolveRollbackExecutable(app, {
    previous_version: "0.2.4",
    rollback_backup_dir: backup.backupDirectory,
    rollback_executable_relative: backup.executableRelativePath,
  });
  assert.equal(resolvedExe, path.join(backup.backupDirectory, "Contents", "MacOS", "MiniCode"));
});

test("updater accepts IPv6 [::1] loopback feed, blocks preflight during active voice calls, and deduplicates concurrent checks", async (t) => {
  const prevInsecure = process.env.MINICODE_ALLOW_INSECURE_UPDATE_FEED;
  process.env.MINICODE_ALLOW_INSECURE_UPDATE_FEED = "1";
  t.after(() => {
    if (prevInsecure === undefined) delete process.env.MINICODE_ALLOW_INSECURE_UPDATE_FEED;
    else process.env.MINICODE_ALLOW_INSECURE_UPDATE_FEED = prevInsecure;
  });
  assert.equal(validatedFeedUrl("http://[::1]:8080/feed/"), "http://[::1]:8080/feed");
  assert.throws(() => validatedFeedUrl("ftp://localhost/feed"), /HTTPS/);

  const voiceBlocked = buildUpdatePreflight({
    activity: emptyActivity(9),
    activePtys: [],
    voiceBlockers: ["voice.session"],
    updateReady: true,
    readyVersion: "2.0.1",
  });
  assert.equal(voiceBlocked.allowed, false);
  assert.equal(voiceBlocked.checks.some((c) => c.code === "voice.active" && c.severity === "blocking"), true);

  // Concurrent check() calls deduplicate into a single autoUpdater.checkForUpdates() call
  const { updater, app, calls, fakeUpdater } = updaterConfigurationFixture(t, { bundledFeed: true });
  let releaseCheck;
  fakeUpdater.checkForUpdates = () => {
    calls.checks += 1;
    return new Promise((resolve) => { releaseCheck = resolve; });
  };
  await updater.init({ app });
  const first = updater.check();
  const second = updater.check();
  assert.equal(calls.checks, 1);
  releaseCheck();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  updater.dispose();
});

test("W10APP-11: IdleUpdateInstaller honors preference, powerMonitor events, idle threshold, blockers, attempt caps, and disposes cleanly", async (t) => {
  const { EventEmitter } = require("node:events");
  const { IdleUpdateInstaller } = require("../../updater");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-idle-upd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "idle-update-attempt.json");

  let enabled = false;
  let idleTime = 0;
  let ready = true;
  let version = "0.2.5";
  let preflightResult = { allowed: true, fingerprint: "fp-1", blockers: [] };
  let installResult = { installed: true };
  const installedFingerprints = [];
  const pm = Object.assign(new EventEmitter(), {
    getSystemIdleTime: () => idleTime,
  });

  const installer = new IdleUpdateInstaller({
    powerMonitor: pm,
    getPreferences: () => ({ autoInstallUpdatesWhenIdle: enabled }),
    isUpdateReady: () => ready,
    getReadyVersion: () => version,
    preflight: async ({ reason }) => { assert.equal(reason, "idle"); return preflightResult; },
    install: async ({ fingerprint, reason }) => {
      assert.equal(reason, "idle");
      installedFingerprints.push(fingerprint);
      return installResult;
    },
    stateFile,
    pollIntervalMs: 0,
    idleThresholdSeconds: 600,
    maxAttemptsPerVersion: 2,
  });
  t.after(() => installer.dispose());
  installer.start();

  // 1) Disabled preference skips install
  idleTime = 1200;
  assert.equal((await installer.checkForIdleUpdate()).status, "disabled");

  // 2) Enabled but below idle threshold skips
  enabled = true;
  idleTime = 120;
  assert.equal((await installer.checkForIdleUpdate()).status, "not_idle");

  // 3) Suspended pauses checks until resumed
  idleTime = 900;
  pm.emit("suspend");
  assert.equal((await installer.checkForIdleUpdate()).status, "suspended");
  pm.emit("resume");

  // 4) Active preflight blocker prevents restart without burning attempt count
  preflightResult = { allowed: false, fingerprint: "fp-blocked", blockers: ["voice.active"] };
  const blocked = await installer.checkForIdleUpdate();
  assert.equal(blocked.status, "blocked");
  assert.equal(installedFingerprints.length, 0);

  // 5) Failed installs increment persisted attempt counter and halt at maxAttemptsPerVersion
  preflightResult = { allowed: true, fingerprint: "fp-retry", blockers: [] };
  installResult = { installed: false, reason: "install_failed", message: "disk full" };
  assert.equal((await installer.checkForIdleUpdate()).status, "install_failed");
  assert.equal((await installer.checkForIdleUpdate()).status, "install_failed");
  assert.equal((await installer.checkForIdleUpdate()).status, "max_attempts_reached");
  const persisted = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(persisted.version, "0.2.5");
  assert.equal(persisted.attempts, 2);

  // 6) Newer downloaded version resets attempt counter and installs cleanly
  version = "0.2.6";
  installResult = { installed: true };
  preflightResult = { allowed: true, fingerprint: "fp-2", blockers: [] };
  const ok = await installer.checkForIdleUpdate();
  assert.equal(ok.status, "installed");
  assert.equal(installedFingerprints.at(-1), "fp-2");

  // 7) dispose removes powerMonitor listeners
  installer.dispose();
  assert.equal(pm.listenerCount("suspend"), 0);
  assert.equal(pm.listenerCount("resume"), 0);
  assert.equal(pm.listenerCount("lock-screen"), 0);
  assert.equal(pm.listenerCount("unlock-screen"), 0);
});

test("DESK-010: createRollbackBackup completes Windows EFS streaming fallback without ReferenceError in logger callback", async () => {
  const vm = require("node:vm");
  const crypto = require("node:crypto");
  const counters = { mkdir: 0, readdir: 0, pipeline: 0, nativeCopy: 0, logs: [] };
  const efsError = () => Object.assign(new Error("EFS failure"), { errno: 6000, code: "ERROR_ENCRYPTION_FAILED" });
  const writtenFiles = new Set();
  const fakeFs = {
    existsSync: (p) => writtenFiles.has(String(p)),
    createReadStream: (file) => ({ file }),
    createWriteStream: (file) => {
      writtenFiles.add(String(file));
      return { file };
    },
    promises: {
      mkdir: async () => { counters.mkdir += 1; },
      rm: async () => {},
      rename: async () => {},
      cp: async () => { counters.nativeCopy += 1; throw efsError(); },
      readdir: async () => {
        counters.readdir += 1;
        return [{ name: "MiniCode.exe", isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true }];
      },
    },
  };
  const streams = { pipeline: async () => { counters.pipeline += 1; } };
  const processFixture = { platform: "win32", pid: 42, env: {} };
  const globals = { Error, process: processFixture, AbortController, setTimeout, clearTimeout, URL, Response, Buffer };
  const loadInVm = (file, deps) => {
    const src = fs.readFileSync(path.join(desktopRoot, file), "utf8");
    const mod = { exports: {} };
    vm.runInNewContext(`(function(require,module,exports){${src}\n})`, globals)(
      (name) => deps[name],
      mod,
      mod.exports,
    );
    return mod.exports;
  };
  const platformMod = loadInVm("platform-resilience.js", {
    "node:child_process": {},
    "node:fs": fakeFs,
    "node:path": path.win32,
    "node:stream": {},
    "node:stream/promises": streams,
    "node:url": require("node:url"),
  });
  const updaterMod = loadInVm("updater.js", {
    "node:fs": fakeFs,
    "node:path": path.win32,
    "node:crypto": crypto,
    "node:child_process": {},
    "./utils": { atomicWriteTextSync() {} },
    "./platform-resilience": platformMod,
  });
  updaterMod.init({
    app: { getPath: (name) => (name === "exe" ? "C:\\Apps\\MiniCode\\MiniCode.exe" : "C:\\FixtureUserData"), getVersion: () => "0.2.4", isPackaged: false },
    logger: (msg) => counters.logs.push(String(msg)),
  });
  const result = await updaterMod.createRollbackBackup({
    getPath: (name) => (name === "exe" ? "C:\\Apps\\MiniCode\\MiniCode.exe" : "C:\\FixtureUserData"),
  });
  assert.equal(result.executableRelativePath, "MiniCode.exe");
  assert.equal(counters.nativeCopy, 1);
  assert.equal(counters.readdir, 1);
  assert.equal(counters.pipeline, 1);
  assert.ok(counters.logs.some((line) => line.includes("EFS copy fallback started")));
  assert.ok(counters.logs.some((line) => line.includes("EFS copy fallback succeeded")));
});
