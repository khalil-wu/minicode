"use strict";

// Read production/reference sources; execute only in memory. No native UI,
// user configuration, network, shell, or real compression is invoked.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const root = path.resolve(__dirname, "../../../..");
const sha = text => crypto.createHash("sha256").update(text).digest("hex");
const read = relative => fs.readFileSync(path.join(root, relative), "utf8");
function asarRead(archive, internalPath) {
  const fd = fs.openSync(archive, "r");
  try {
    const header = Buffer.alloc(16);
    fs.readSync(fd, header, 0, 16, 0);
    const metadata = Buffer.alloc(header.readUInt32LE(12));
    fs.readSync(fd, metadata, 0, metadata.length, 16);
    let entry = JSON.parse(metadata.toString("utf8"));
    for (const part of internalPath.split("/")) entry = entry.files[part];
    const data = Buffer.alloc(entry.size);
    fs.readSync(fd, data, 0, data.length, 8 + header.readUInt32LE(4) + Number(entry.offset));
    return data.toString("utf8");
  } finally { fs.closeSync(fd); }
}
const main = asarRead("/Applications/ChatGPT.app/Contents/Resources/app.asar", ".vite/build/early-bootstrap-916-a10132c76362bf99.js");
const settings = asarRead("/Applications/ChatGPT.app/Contents/Resources/webview.asar", "webview/assets/async/400187.2ef54b8a93.js");
const helpers = asarRead("/Applications/ChatGPT.app/Contents/Resources/webview.asar", "webview/assets/async/976185.fc8eff3fa2.js");
const localSources = Object.fromEntries(["desktop/preferences.js", "desktop/general-maintenance.js", "desktop/ipc-handlers.js"].map(file => [file, read(file)]));
const errors = [];
const start = main.indexOf("class eME{");
const end = main.indexOf("function eMR(", start);
assert.ok(start >= 0 && end > start);
const referenceClass = vm.runInNewContext(`(${main.slice(start, end)})`, {
  ty: { $Cz: () => ({ warning: (...args) => errors.push(args) }) },
  th: { iwv: "cloud", Rg6: () => false },
  nW: { JF: () => true }, // Fixture: supported app-server version.
  eMT: [], // Unrelated default-feature propagation inventory.
  eMA: { parse: value => value }, // Fixture: valid boolean config schema.
  tH: () => isDeepStrictEqual,
  nN: { uZ: class NotReady extends Error {} },
});
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); };
async function referenceDecision(configValue, gateValue) {
  const calls = [];
  const assignment = { defaultEnableFeatures: {}, values: { experimentalFeatureGates: { localThreadStoreCompression: gateValue } } };
  const connection = {
    hostId: "local", hostConfig: { kind: "local" }, appServerVersion: "supported-fixture",
    async sendAppServerRequest(method, params, guard) {
      guard?.(); calls.push({ method, ...(params === undefined ? {} : { params }) });
      if (method === "config/read") return { config: { features: configValue === undefined ? {} : { local_thread_store_compression: configValue } } };
      if (method === "experimentalFeature/enablement/set") return { enablement: {} };
      if (method === "rollout/compress") return {};
      throw new Error(`Unexpected reference request ${method}`);
    },
  };
  const state = { connection, generation: 1, rolloutCompressionRequested: false, supportsPropagation: null };
  const owner = Object.create(referenceClass.prototype);
  Object.assign(owner, {
    disposed: false, connections: new Map([["local", state]]),
    evaluations: { readExecutionAssignments: async () => assignment, readReadyExecutionAssignments: () => assignment },
    clearPrewarmedThreads: async () => {}, onChanged: () => {},
    logger: { warning: (...args) => errors.push(args) },
  });
  await owner.sendEnablement(state, 1);
  await flush();
  return { requested: calls.some(call => call.method === "rollout/compress"), calls };
}
function loadLocal(file, dependencies = {}) {
  const module = { exports: {} };
  const requireFixture = name => {
    if (Object.hasOwn(dependencies, name)) return dependencies[name];
    throw new Error(`Unexpected module dependency ${name}`);
  };
  vm.runInNewContext(`(function(require,module,exports){${localSources[file]}\n})`, {
    process: { platform: "darwin", env: {} }, setTimeout, clearTimeout, setInterval, clearInterval, AbortController,
  }, { filename: file })(requireFixture, module, module.exports);
  return module.exports;
}
function localFixture(desktopValue) {
  const writes = [], calls = [];
  const preferences = loadLocal("desktop/preferences.js", {
    "node:fs": new Proxy({}, { get: (_target, name) => () => { throw new Error(`Unexpected filesystem operation ${String(name)}`); } }),
    "node:path": path,
    "node:os": { homedir: () => "/memory" },
    "./utils": {
      readJsonFileWithRecovery: () => ({ value: { localHistoryCompression: desktopValue } }),
      atomicWriteTextSync: (file, text) => writes.push({ file, data: JSON.parse(text) }),
    },
    "./open-targets": { FILE_OPEN_TARGET_IDS: ["minicode"], fileOpenTarget: () => {}, fileOpenTargets: () => [] },
    "./notification-sounds": { availableSounds: () => [], isNotificationSound: () => true },
    "./reasoning-effort-options.json": JSON.parse(read("desktop/reasoning-effort-options.json")),
  });
  preferences.init("/memory/desktop-preferences.json");
  const maintenance = loadLocal("desktop/general-maintenance.js").startGeneralMaintenance({
    getPreferences: preferences.getPreferences,
    getIdleSeconds: () => 0,
    runMaintenance: async payload => { calls.push(payload); return {}; },
    onError: error => errors.push(String(error)),
    schedule: () => { throw new Error("Unexpected archive timer"); }, cancel: () => {},
  });
  const handlers = new Map();
  const ipc = localSources["desktop/ipc-handlers.js"];
  const handlerStart = ipc.indexOf('  ipcMain.handle("minicode:preferences:set",');
  const handlerEnd = ipc.indexOf('  ipcMain.handle("minicode:preferences:chooseTaskDirectory",', handlerStart);
  assert.ok(handlerStart >= 0 && handlerEnd > handlerStart);
  vm.runInNewContext(ipc.slice(handlerStart, handlerEnd), {
    ipcMain: { handle: (name, callback) => handlers.set(name, callback) },
    withMainSender: (_name, callback) => callback, // Main-frame authorization is outside this probe.
    ctx: { desktopPreferences: preferences, getGeneralMaintenance: () => maintenance, getPreferenceWindows: () => [] },
    preferencesSnapshot: () => ({ ...preferences.getPreferences(), systemLocale: "en-US" }),
  });
  return { writes, calls, preferences, maintenance, toggle: value => handlers.get("minicode:preferences:set")({}, { localHistoryCompression: value }) };
}
function referenceUiMutation() {
  const moduleStart = settings.indexOf("Gg2s:(function(");
  const callbackStart = settings.indexOf("n=async e=>{let{featureName:t,enabled:n}=e;", moduleStart) + 2;
  const callbackEnd = settings.indexOf(",y[2]=I", callbackStart);
  assert.ok(moduleStart >= 0 && callbackStart > moduleStart && callbackEnd > callbackStart);
  const helperStart = helpers.indexOf('function m(e){return e.startsWith(s)?e:`${s}${e}`}');
  assert.ok(helperStart >= 0);
  const helperEnd = helperStart + 'function m(e){return e.startsWith(s)?e:`${s}${e}`}'.length;
  const keyPath = vm.runInNewContext(`(${helpers.slice(helperStart, helperEnd)})`, { s: "features." });
  const calls = [];
  const mutation = vm.runInNewContext(`(${settings.slice(callbackStart, callbackEnd)})`, {
    l: { V: () => ({ sendRequest: async (method, params) => { calls.push({ method, params }); return {}; } }) },
    o: { Bic: keyPath }, E: {}, I: "local",
  });
  return { calls, mutation, offsets: { callback: [callbackStart, callbackEnd], keyHelper: [helperStart, helperEnd] } };
}
(async () => {
  const cases = [];
  for (const [config, desktop] of [[true, false], [false, true], [false, false], [true, true]]) {
    const reference = await referenceDecision(config, false);
    const local = localFixture(desktop);
    await flush();
    cases.push({ config, desktop, referenceCompress: reference.requested, localCompress: local.calls.length > 0, localCalls: local.calls });
    assert.equal(reference.requested, config);
    assert.equal(local.calls.length > 0, desktop);
    local.maintenance.dispose();
  }
  const missingConfig = [];
  for (const gate of [false, true]) missingConfig.push({ gate, referenceCompress: (await referenceDecision(undefined, gate)).requested });
  const ui = referenceUiMutation();
  await ui.mutation({ featureName: "local_thread_store_compression", enabled: true });
  const local = localFixture(false);
  await local.toggle(true);
  await flush();
  assert.equal(local.writes.length, 1);
  assert.equal(local.writes[0].data.localHistoryCompression, true);
  assert.equal(Object.hasOwn(local.writes[0].data, "features"), false);
  assert.equal(local.calls.length, 1);
  local.maintenance.dispose();
  assert.equal(ui.calls[0].params.edits[0].keyPath, "features.local_thread_store_compression");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({
    scope: "Source wiring plus in-memory original enablement/UI-mutation and unchanged local preferences/maintenance/IPC callback. No backend startup or disk compression is executed.",
    sha256: { referenceMain: sha(main), referenceSettings: sha(settings), referenceHelpers: sha(helpers), ...Object.fromEntries(Object.entries(localSources).map(([key, text]) => [key, sha(text)])) },
    offsetsUtf16: { referenceClass: [start, end], ...ui.offsets },
    cases, missingConfig, referenceToggle: ui.calls,
    localToggle: { writes: local.writes.map(write => ({ file: write.file, localHistoryCompression: write.data.localHistoryCompression, hasFeaturesKey: Object.hasOwn(write.data, "features") })), maintenanceCalls: local.calls },
    errors,
  }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
