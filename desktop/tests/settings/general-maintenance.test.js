"use strict";
const { desktopRoot } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function fixture(preferences) {
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "general-maintenance.js"), "utf8"), { module: moduleBox, process: { platform: "win32" } });
  let timestamp = 0, idle = 0, timer;
  const runs = [], errors = [];
  const worker = moduleBox.exports.startGeneralMaintenance({ getPreferences: () => preferences,
    getIdleSeconds: () => idle, now: () => timestamp,
    schedule(callback, interval) { assert.equal(interval, 60000); timer = callback; return 1; },
    cancel(value) { assert.equal(value, 1); timer = null; },
    runMaintenance: async request => { runs.push(request); }, onError: error => errors.push(error) });
  return { worker, runs, errors, advance(value) { timestamp = value; }, idle(value) { idle = value; }, get timer() { return timer; } };
}

test("the disabled default never archives or compresses even when the desktop is idle", async () => {
  const fixtureValue = fixture({ autoArchiveAfterDays: 0, localHistoryCompression: false });
  assert.equal(fixtureValue.worker.isTimerActive(), false, "idle 60s timer must stay stopped when autoArchiveAfterDays === 0");
  fixtureValue.idle(9000);
  await fixtureValue.worker.check();
  assert.equal(fixtureValue.runs.length, 0);
  fixtureValue.worker.dispose();
  assert.equal(fixtureValue.timer ?? null, null);
});

test("Source startup compression is independent of the archive idle threshold and cadence", async () => {
  const preferences = { autoArchiveAfterDays: 7, localHistoryCompression: true };
  const fixtureValue = fixture(preferences);
  fixtureValue.idle(899);
  await fixtureValue.worker.check();
  assert.deepEqual(JSON.parse(JSON.stringify(fixtureValue.runs)), [{ auto_archive_after_days: 0, compress_local_history: true }]);
  fixtureValue.idle(900);
  await fixtureValue.worker.check();
  assert.deepEqual(JSON.parse(JSON.stringify(fixtureValue.runs)), [
    { auto_archive_after_days: 0, compress_local_history: true }, { auto_archive_after_days: 7, compress_local_history: false }]);
  fixtureValue.advance(899999);
  await fixtureValue.worker.check();
  assert.equal(fixtureValue.runs.length, 2);
  fixtureValue.advance(900000);
  await fixtureValue.worker.check();
  assert.equal(fixtureValue.runs[2].compress_local_history, false);
  preferences.autoArchiveAfterDays = 0;
  fixtureValue.advance(1800000);
  await fixtureValue.worker.check();
  assert.equal(fixtureValue.runs.length, 3);
  fixtureValue.worker.dispose();
});

test("changing compression after startup does not compress until the next app start", async () => {
  const preferences = { autoArchiveAfterDays: 0, localHistoryCompression: false };
  const fixtureValue = fixture(preferences);
  preferences.localHistoryCompression = true;
  fixtureValue.idle(900);
  await fixtureValue.worker.check();
  assert.equal(fixtureValue.runs.length, 0);
  fixtureValue.worker.dispose();
});

test("ordinary settings writes defer compression while still updating the archive timer", async (t) => {
  const { startGeneralMaintenance } = require("../../general-maintenance");
  for (const enabled of [false, true]) {
    let finishRead, reads = 0;
    const preferences = { autoArchiveAfterDays: 0, localHistoryCompression: !enabled };
    const runs = [], cache = [];
    const worker = startGeneralMaintenance({
      getPreferences: () => preferences,
      getCompressionEnabled: () => new Promise(resolve => { reads++; finishRead = resolve; }),
      onCompressionRead: value => cache.push(value),
      getIdleSeconds: () => 900,
      runMaintenance: async request => { runs.push(request); },
    });
    t.after(() => worker.dispose());
    const save = patch => {
      Object.assign(preferences, patch);
      worker.syncPreferences(patch, { deferCompression: true });
    };
    save({ localHistoryCompression: enabled });
    finishRead(!enabled);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(worker.isTimerActive(), false);
    assert.deepEqual(cache, [], "a stale startup read cannot overwrite the saved choice");
    assert.deepEqual(runs, [], "neither enabling nor disabling starts compression");
    save({ autoArchiveAfterDays: 7 });
    assert.equal(worker.isTimerActive(), true);
    await worker.check();
    assert.deepEqual(runs, [{ auto_archive_after_days: 7, compress_local_history: false }]);
    save({ autoArchiveAfterDays: 0, localHistoryCompression: enabled });
    assert.equal(worker.isTimerActive(), false);
    assert.equal(reads, 1);
  }
});

test("an archive-only edit preserves the initial compression read and explicit requests", async (t) => {
  const { startGeneralMaintenance } = require("../../general-maintenance");
  let finishRead;
  const runs = [], cache = [];
  const worker = startGeneralMaintenance({
    getPreferences: () => ({ autoArchiveAfterDays: 0 }),
    getCompressionEnabled: () => new Promise(resolve => { finishRead = resolve; }),
    onCompressionRead: value => cache.push(value),
    getIdleSeconds: () => 0,
    runMaintenance: async request => { runs.push(request); },
  });
  t.after(() => worker.dispose());
  worker.syncPreferences({ autoArchiveAfterDays: 0 }, { deferCompression: true });
  finishRead(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cache, [true]);
  assert.deepEqual(runs, [{ auto_archive_after_days: 0, compress_local_history: true }]);
  worker.syncPreferences({ localHistoryCompression: true }, { deferCompression: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs.length, 1);
  worker.syncPreferences({ localHistoryCompression: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs.length, 2);
});

test("W7DT-02: syncPreferences triggers immediate async compression, dynamically starts/stops idle timer, and timeout aborts hung runs without deadlocking", async () => {
  const { startGeneralMaintenance } = require("../../general-maintenance");
  const preferences = { autoArchiveAfterDays: 0, localHistoryCompression: false };
  let timestamp = 0;
  let idle = 1000;
  let scheduledCount = 0;
  let cancelledCount = 0;
  let nextHandle = 1;
  const activeTimers = new Map();
  const runs = [];
  const errors = [];
  let hangNext = false;
  let lastSignal = null;

  const worker = startGeneralMaintenance({
    getPreferences: () => preferences,
    getIdleSeconds: () => idle,
    now: () => timestamp,
    timeoutMs: 40,
    schedule: (cb, interval) => {
      assert.equal(interval, 60000);
      scheduledCount += 1;
      const id = nextHandle++;
      activeTimers.set(id, cb);
      return id;
    },
    cancel: (id) => {
      if (activeTimers.delete(id)) cancelledCount += 1;
    },
    runMaintenance: async (payload, options) => {
      runs.push(payload);
      lastSignal = options?.signal || null;
      if (hangNext) {
        hangNext = false;
        await new Promise(() => {}); // Never resolves; must be aborted by timeoutMs
      }
    },
    onError: (err) => errors.push(err),
  });

  // 1) Starts with autoArchiveAfterDays === 0 -> zero idle timers scheduled
  assert.equal(scheduledCount, 0);
  assert.equal(worker.isTimerActive(), false);

  // 2) Toggling localHistoryCompression on via syncPreferences triggers immediate async compression
  preferences.localHistoryCompression = true;
  worker.syncPreferences({ localHistoryCompression: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0], { auto_archive_after_days: 0, compress_local_history: true });

  // 3) Enabling autoArchiveAfterDays > 0 starts 60s timer; setting back to 0 stops it
  preferences.autoArchiveAfterDays = 14;
  worker.syncPreferences({ autoArchiveAfterDays: 14 });
  assert.equal(scheduledCount, 1);
  assert.equal(worker.isTimerActive(), true);

  // 4) Hung runMaintenance hits timeout, aborts AbortSignal, reports error, and clears running lock via finally
  hangNext = true;
  await worker.check();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "ERR_MAINTENANCE_TIMEOUT");
  assert.equal(lastSignal?.aborted, true);
  assert.equal(worker.isRunning(), false, "running flag must never permanently deadlock after timeout");

  // Subsequent check after cadence window runs normally
  timestamp += 900_000;
  await worker.check();
  assert.equal(runs.length, 3);
  assert.equal(runs[2].auto_archive_after_days, 14);

  preferences.autoArchiveAfterDays = 0;
  worker.syncPreferences({ autoArchiveAfterDays: 0 });
  assert.equal(cancelledCount, 1);
  assert.equal(worker.isTimerActive(), false);
  worker.dispose();
});

test("DESK-015: general maintenance obeys authoritative getCompressionEnabled over stale desktop preferences", async () => {
  const { startGeneralMaintenance } = require("../../general-maintenance");
  const runsA = [];
  const workerA = startGeneralMaintenance({
    getPreferences: () => ({ autoArchiveAfterDays: 0, localHistoryCompression: false }),
    getCompressionEnabled: async () => true,
    getIdleSeconds: () => 600,
    now: () => 20_000_000,
    schedule: () => 1,
    cancel: () => {},
    runMaintenance: async (payload) => { runsA.push(payload); },
    onError: (err) => { throw err; },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(runsA.length, 1, "startup must compress when backend feature=true even if desktop pref=false");
  assert.deepEqual(runsA[0], { auto_archive_after_days: 0, compress_local_history: true });
  workerA.dispose();

  const runsB = [];
  const workerB = startGeneralMaintenance({
    getPreferences: () => ({ autoArchiveAfterDays: 0, localHistoryCompression: true }),
    getCompressionEnabled: async () => false,
    getIdleSeconds: () => 600,
    now: () => 20_000_000,
    schedule: () => 1,
    cancel: () => {},
    runMaintenance: async (payload) => { runsB.push(payload); },
    onError: (err) => { throw err; },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(runsB.length, 0, "startup must NOT compress when backend feature=false even if desktop pref=true");
  workerB.syncPreferences();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(runsB.length, 0, "syncPreferences() must keep obeying backend feature=false");
  workerB.dispose();
});
