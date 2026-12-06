"use strict";

// Audit only: pure in-memory execution of real production modules for DESK-023.
// Verifies that after first browser activity sets `storageTrackingSince = now - 10min`,
// bounded clearBrowsingData ("lastHour", "lastDay", "lastWeek", "lastMonth") skips
// 100% of non-cookie siteData and cache clearing on standard Electron.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");

const root = "/Volumes/D/MiniCode";
const lifecyclePath = path.join(root, "desktop/browser-tab-lifecycle.js");
const lifecycleSource = fs.readFileSync(lifecyclePath, "utf8");
const managerPath = path.join(root, "desktop/embedded-browser-manager.js");
const managerSource = fs.readFileSync(managerPath, "utf8");
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

function asarRead(archive, internal) {
  const fd = fs.openSync(archive, "r");
  try {
    const header = Buffer.alloc(16);
    fs.readSync(fd, header, 0, 16, 0);
    const json = Buffer.alloc(header.readUInt32LE(12));
    fs.readSync(fd, json, 0, json.length, 16);
    let entry = JSON.parse(json.toString("utf8"));
    for (const part of internal.split("/")) entry = entry.files[part];
    const bytes = Buffer.alloc(entry.size);
    fs.readSync(fd, bytes, 0, bytes.length, 8 + header.readUInt32LE(4) + Number(entry.offset));
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

const T_NOW = 1807000000000;
const T_FIRST_VISIT = T_NOW - 10 * 60 * 1000; // 10 minutes ago
const RECENT_ORIGIN = "https://fresh-app.example";

async function runLocalBoundedClearCase(timeRange, afterFullClear = false) {
  const calls = [];
  const memFiles = new Map();
  const memorySession = {
    cookies: {
      on() {},
      get: async () => [],
      remove: async (url, name) => { calls.push({ method: "cookies.remove", url, name }); },
    },
    clearData: async (options) => { calls.push({ method: "clearData", options }); },
    clearStorageData: async (options) => { calls.push({ method: "clearStorageData", options }); },
    clearCache: async () => { calls.push({ method: "clearCache" }); },
  };

  let currentNow = T_FIRST_VISIT;
  class ControlledDate extends Date {
    static now() { return currentNow; }
  }

  const memFs = {
    existsSync: (p) => memFiles.has(p),
    readFileSync: (p) => memFiles.get(p),
    writeFileSync: (p, data) => { memFiles.set(p, String(data)); },
    mkdirSync: () => {},
    renameSync: (from, to) => { memFiles.set(to, memFiles.get(from)); memFiles.delete(from); },
  };

  const lifecycleMod = { exports: {} };
  vm.runInNewContext(lifecycleSource, {
    module: lifecycleMod,
    exports: lifecycleMod.exports,
    require(name) {
      if (name === "node:fs") return memFs;
      if (name === "node:path") return path;
      if (name === "node:crypto") return crypto;
      if (name === "./utils") {
        return {
          atomicWriteTextSync: (p, txt) => memFs.writeFileSync(p, txt),
          readJsonFileWithRecovery: (p, fb) => (memFs.existsSync(p) ? JSON.parse(memFs.readFileSync(p)) : fb),
        };
      }
      throw new Error(`Unexpected lifecycle import: ${name}`);
    },
    URL,
    Buffer,
    Date: ControlledDate,
    setTimeout: (fn) => { fn(); return { unref() {} }; },
    clearTimeout: () => {},
  }, { filename: lifecyclePath });

  const box = { exports: {} };
  vm.runInNewContext(
    `${managerSource}\nmodule.exports.__auditRecordVisit = (url, ts) => { recordOriginFirstSeen(url, ts); flushSitePolicyMeta(); };` +
    `\nmodule.exports.__auditSetHistory = (visits) => { browserHistory = { search: () => visits, clear: () => {} }; downloadRecords = []; browserSettingsLoaded = true; };` +
    `\nmodule.exports.__auditReadMeta = () => JSON.parse(JSON.stringify(effectiveSitePolicyMeta()));`,
    {
      module: box,
      exports: box.exports,
      __dirname: path.dirname(managerPath),
      URL,
      Buffer,
      Date: ControlledDate,
      setTimeout: (fn) => { fn(); return { unref() {} }; },
      clearTimeout: () => {},
      require(name) {
        if (name === "electron") {
          return {
            app: { getPath: () => "/mem-userdata" },
            session: { fromPartition: () => memorySession },
          };
        }
        if (name === "node:fs") return memFs;
        if (name === "node:path") return path;
        if (name === "node:crypto") return crypto;
        if (name === "node:process") return { platform: "darwin" };
        if (name === "node:net") return { isIP: () => 0 };
        if (name === "node:dns") return { promises: {} };
        if (name === "./browser-tab-lifecycle") return lifecycleMod.exports;
        if (name.startsWith("./")) return {};
        throw new Error(`Unexpected import: ${name}`);
      },
    },
    { filename: managerPath },
  );

  if (afterFullClear) {
    currentNow = T_FIRST_VISIT - 60_000;
    box.exports.__auditSetHistory([]);
    await box.exports.clearBrowsingData({dataTypes:["siteData","cache"],timeRange:"allTime"});
    assert.ok(calls.some(c=>c.method==="clearData"));
    calls.length=0;
    currentNow=T_FIRST_VISIT;
  }
  // User starts fresh browser 10 minutes ago and visits `https://fresh-app.example/dashboard`
  box.exports.__auditSetHistory([
    { url: `${RECENT_ORIGIN}/dashboard`, visitTime: T_FIRST_VISIT },
  ]);
  box.exports.__auditRecordVisit(`${RECENT_ORIGIN}/dashboard`, T_FIRST_VISIT);

  // 10 minutes later, user opens Clear Browsing Data and runs clearBrowsingData
  currentNow = T_NOW;
  const metaBefore = box.exports.__auditReadMeta();
  const returned = await box.exports.clearBrowsingData({
    dataTypes: ["siteData", "cache"],
    timeRange,
  });

  return {
    timeRange,
    afterFullClear,
    returned,
    storageTrackingSince: metaBefore.storageTrackingSince,
    originFirstSeenAt: metaBefore.originFirstSeenAt,
    sessionCalls: calls,
  };
}

(async () => {
  const refBytes = asarRead(
    "/Applications/ChatGPT.app/Contents/Resources/app.asar",
    ".vite/build/early-bootstrap-916-3539fd2a37f1bebe.js",
  );
  const refText = refBytes.toString("utf8");
  const helperStart = refText.indexOf("async function lC(e,t,r,n){");
  const helperEnd = refText.indexOf("let lx=", helperStart);
  const classStart = refText.indexOf("class _S extends th.TF{");
  const classEnd = refText.indexOf("function _k(", classStart);
  assert.ok(helperStart > 0 && helperEnd > helperStart && classStart > 0 && classEnd > classStart, "Expected lC and _S in 26.1201 app.asar");

  const runRefHelper = vm.runInNewContext(
    `const ly=["fileSystems","indexedDB","localStorage","webSQL","serviceWorkers","cacheStorage"];(${refText.slice(helperStart, helperEnd)})`,
    {},
  );
  const refCalls = [];
  await runRefHelper(
    { clearData: async (opts) => { refCalls.push(opts); } },
    { getHistorySessions: () => [] },
    ["siteData", "cache"],
    "lastHour",
  );
  const normalizedRefCalls = JSON.parse(JSON.stringify(refCalls));
  assert.deepEqual(normalizedRefCalls, [{ dataTypes: ["siteData", "cache"], timeRange: "lastHour" }]);

  const boundedRanges = ["lastHour", "lastDay", "lastWeek", "lastMonth"];
  const localBoundedResults = {};
  for (const tr of boundedRanges) {
    const res = await runLocalBoundedClearCase(tr);
    assert.equal(res.returned, true);
    assert.equal(
      res.sessionCalls.length,
      0,
      `Expected bug reproduction: 0 session clear calls for ${tr}, got ${JSON.stringify(res.sessionCalls)}`,
    );
    localBoundedResults[tr] = res;
  }

  const allTimeControl = await runLocalBoundedClearCase("allTime");
  assert.equal(allTimeControl.returned, true);
  assert.ok(allTimeControl.sessionCalls.length >= 1, "Expected allTime positive control to invoke clearData");

  const afterFullClear = await runLocalBoundedClearCase("lastHour", true);
  assert.equal(afterFullClear.returned, true);
  assert.equal(afterFullClear.sessionCalls.length,0);
  const output = {
    afterFullClearIndependentCase: afterFullClear,
    issueId: "AUDIT261205-DESK-023",
    regressionFrom: "AUDIT261205-DESK-017",
    files: {
      "desktop/embedded-browser-manager.js": sha256(managerSource),
      "reference:26.1201.41126:early-bootstrap-916-3539fd2a37f1bebe.js": sha256(refBytes),
    },
    referenceOffsets: {
      lCHelperStart: helperStart,
      lCHelperEnd: helperEnd,
      browsingHistoryServiceStart: classStart,
      browsingHistoryServiceEnd: classEnd,
    },
    referenceLastHourCalls: refCalls,
    localBoundedResults,
    localAllTimePositiveControlCalls: allTimeControl.sessionCalls,
  };

  const outPath = path.join(__dirname, "desk023-cross-review-result.json");
  fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log("DESK-023 memory probe passed ->", outPath);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
