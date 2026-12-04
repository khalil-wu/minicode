"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function fixture(preferences) {
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "general-maintenance.js"), "utf8"), { module: moduleBox, process: { platform: "win32" } });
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

test("W7DT-02: syncPreferences triggers immediate async compression, dynamically starts/stops idle timer, and timeout aborts hung runs without deadlocking", async () => {
  const { startGeneralMaintenance } = require("./general-maintenance");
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
