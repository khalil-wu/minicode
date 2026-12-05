"use strict";

// Audit only: production source runs with memory-only dependencies. No windows,
// Chromium, user data, network, input, timers, or product file writes are used.
// Native storage effects are NOT simulated or claimed as dynamically reproduced.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const root = path.resolve(__dirname, "../../../..");
const managerPath = path.join(root, "desktop/embedded-browser-manager.js");
const managerSource = fs.readFileSync(managerPath, "utf8");
const sha = text => crypto.createHash("sha256").update(text).digest("hex");
const now = 1807000000000;
const recent = "https://recent-visit.example";
const older = "https://older-visit.example";
const unavailable = new Proxy({}, { get(_target, name) { throw new Error(`Unexpected effect: ${String(name)}`); } });

async function localCase(timeRange, nativeClear = true) {
  const calls = [];
  const memorySession = {
    cookies: { on() {} },
    clearStorageData: async options => { calls.push({ method: "clearStorageData", options }); },
    clearCache: async () => { calls.push({ method: "clearCache" }); },
  };
  if (nativeClear) memorySession.clearData = async options => { calls.push({ method: "clearData", options }); };
  const box = { exports: {} };
  class FixedDate extends Date { static now() { return now; } }
  vm.runInNewContext(managerSource + `
    module.exports.__auditSetHistory = visits => {
      browserHistory = { search: () => visits };
      downloadRecords = [];
      browserSettingsLoaded = true;
      sitePolicyMetaLoaded = true;
    };
  `, {
    module: box, exports: box.exports, __dirname: path.dirname(managerPath), URL, Buffer, Date: FixedDate,
    require(name) {
      if (name === "electron") return { app: {}, session: { fromPartition: () => memorySession } };
      if (name === "node:path") return path;
      if (name === "node:crypto") return crypto;
      if (name === "node:process") return { platform: process.platform };
      if (name === "node:fs" || name === "node:net") return unavailable;
      if (name === "node:dns") return { promises: unavailable };
      if (name.startsWith("./")) return {}; // No dependency method is used by this isolated branch.
      throw new Error(`Unexpected import ${name}`);
    },
    setTimeout() { throw new Error("Unexpected timer"); },
  }, { filename: managerPath });
  box.exports.__auditSetHistory([
    { url: recent + "/read-only-page", visitTime: now - 60000 },
    { url: older + "/read-only-page", visitTime: now - 172800000 },
  ]);
  const result = await box.exports.clearBrowsingData({ dataTypes: ["siteData", "cache"], timeRange });
  const plain = JSON.parse(JSON.stringify({ timeRange, nativeClear, result, calls }));
  assert.equal(plain.result, true);
  for (const call of plain.calls) assert.equal("timeRange" in (call.options || {}), false);
  if (timeRange === "lastHour") {
    if (nativeClear) assert.deepEqual(plain.calls[0].options.origins, [recent]);
    else assert.equal(plain.calls[0].options.origin, recent);
    assert.equal(plain.calls.some(call => call.method === "clearCache"), false);
  } else assert.equal("origins" in plain.calls[0].options, false);
  return plain;
}

function asarRead(archive, internal) {
  const fd = fs.openSync(archive, "r");
  try {
    const header = Buffer.alloc(16); fs.readSync(fd, header, 0, 16, 0);
    const json = Buffer.alloc(header.readUInt32LE(12)); fs.readSync(fd, json, 0, json.length, 16);
    let entry = JSON.parse(json.toString());
    for (const part of internal.split("/")) entry = entry.files[part];
    const bytes = Buffer.alloc(entry.size);
    fs.readSync(fd, bytes, 0, bytes.length, 8 + header.readUInt32LE(4) + Number(entry.offset));
    return bytes.toString("utf8");
  } finally { fs.closeSync(fd); }
}

const reference = asarRead("/Applications/ChatGPT.app/Contents/Resources/app.asar", ".vite/build/early-bootstrap-916-a10132c76362bf99.js");
const helperStart = reference.indexOf("async function lD(e,t,r){");
const helperEnd = reference.indexOf("let lM=", helperStart);
const classStart = reference.indexOf("class Pl extends tu.TF{");
const classEnd = reference.indexOf("function Pc(e)", classStart);
const typesStart = reference.indexOf('lP=["fileSystems",');
const typesEnd = reference.indexOf(",l_=", typesStart);
assert.ok(helperStart > 0 && helperEnd > helperStart && classStart > 0 && classEnd > classStart && typesEnd > typesStart);
const ReferenceHistory = vm.runInNewContext(
  `const ${reference.slice(typesStart, typesEnd)};${reference.slice(helperStart, helperEnd)};(${reference.slice(classStart, classEnd)})`,
  { tu: { TF: class {} } },
);
async function referenceCase(timeRange) {
  const calls = [];
  const memorySession = { clearData: async options => { calls.push(options); } };
  const service = ReferenceHistory.create({}, () => memorySession);
  await service.clearBrowsingData({ dataTypes: ["siteData", "cache"], timeRange });
  const plain = JSON.parse(JSON.stringify(calls));
  assert.deepEqual(plain, [{ dataTypes: ["siteData", "cache"], timeRange }]);
  return { timeRange, calls: plain };
}

(async () => {
  const result = {
    scope: "Unchanged full MiniCode manager and original Pl/lD methods; dependency/session fixtures. Only call options are dynamically verified. Native clear semantics are a separate API-contract inference.",
    hashes: { manager: sha(managerSource), originalMain: sha(reference) },
    originalOffsetsUtf16: { helper: [helperStart, helperEnd], serviceClass: [classStart, classEnd] },
    local: [await localCase("lastHour"), await localCase("lastHour", false), await localCase("allTime")],
    reference: [await referenceCase("lastHour"), await referenceCase("allTime")],
  };
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
})().catch(error => { console.error(error); process.exitCode = 1; });
