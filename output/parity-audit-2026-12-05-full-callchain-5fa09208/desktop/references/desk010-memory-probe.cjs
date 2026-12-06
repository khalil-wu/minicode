"use strict";

// No Windows filesystem or real update: all copy/stream/process state is memory.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const hashes = {};
const counters = { mkdir: 0, readdir: 0, pipeline: 0, nativeCopy: 0, logs: 0 };
const efsError = () => Object.assign(new Error("fixture EFS failure"), { errno: 6000, code: "ERROR_ENCRYPTION_FAILED" });
const fakeFs = {
  existsSync: () => false,
  createReadStream: file => ({ file }),
  createWriteStream: file => ({ file }),
  promises: {
    mkdir: async () => { counters.mkdir++; },
    rm: async () => {},
    rename: async () => {},
    cp: async () => { counters.nativeCopy++; throw efsError(); },
    readdir: async () => { counters.readdir++; return [{ name: "file.exe", isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true }]; },
  },
};
const streams = { pipeline: async () => { counters.pipeline++; } };
const processFixture = { platform: "win32", pid: 42, env: {} };
const globals = { Error, process: processFixture, AbortController, setTimeout, clearTimeout, URL, Response, Buffer };
function load(file, dependencies) {
  const source = fs.readFileSync(file, "utf8");
  hashes[file] = crypto.createHash("sha256").update(source).digest("hex");
  const module = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${source}\n})`, globals)(name => {
    if (!Object.hasOwn(dependencies, name)) throw new Error(`Unexpected dependency: ${name}`);
    return dependencies[name];
  }, module, module.exports);
  return module.exports;
}
const platform = load("desktop/platform-resilience.js", {
  "node:child_process": {}, "node:fs": fakeFs, "node:path": path.win32,
  "node:stream": {}, "node:stream/promises": streams, "node:url": require("node:url"),
});
const updater = load("desktop/updater.js", {
  "node:fs": fakeFs, "node:path": path.win32, "node:crypto": crypto, "node:child_process": {},
  "./utils": { atomicWriteTextSync() {} }, "./platform-resilience": platform,
});
function readReference() {
  const fd = fs.openSync("/Applications/ChatGPT.app/Contents/Resources/app.asar", "r");
  try {
    const header = Buffer.alloc(16); fs.readSync(fd, header, 0, 16, 0);
    const metadata = Buffer.alloc(header.readUInt32LE(12)); fs.readSync(fd, metadata, 0, metadata.length, 16);
    let node = JSON.parse(metadata.toString("utf8"));
    for (const part of ".vite/build/early-bootstrap-904-7cf0df7d2b242d62.js".split("/")) node = node.files[part];
    const data = Buffer.alloc(node.size); fs.readSync(fd, data, 0, data.length, 8 + header.readUInt32LE(4) + Number(node.offset));
    hashes.reference904 = crypto.createHash("sha256").update(data).digest("hex");
    return data.toString("utf8");
  } finally { fs.closeSync(fd); }
}
(async () => {
  let updaterFailure;
  try {
    await updater.createRollbackBackup({ getPath: name => name === "exe" ? "C:\\Apps\\MiniCode\\MiniCode.exe" : "C:\\FixtureUserData" });
  } catch (error) { updaterFailure = { name: error.name, message: error.message }; }
  const updaterCounters = { ...counters };
  assert.equal(updaterFailure?.name, "ReferenceError");
  assert.equal(updaterFailure?.message, "updaterState is not defined");
  assert.equal(updaterCounters.nativeCopy, 1);
  assert.equal(updaterCounters.pipeline, 0);
  const helperResult = await platform.copyDirectoryAllowDecryptedDestinationOnEncryptionFailure({
    source: "C:\\Source", destination: "C:\\Dest", copy: fakeFs.promises.cp,
    logger: () => { counters.logs++; },
  });
  assert.equal(helperResult.fallbackUsed, true);
  assert.equal(counters.pipeline, 1);
  const chunk = { exports: {} };
  vm.runInNewContext(readReference(), { ...globals, exports: chunk.exports });
  const reference = {};
  const dependencies = {
    89477: fakeFs, 42524: fakeFs.promises, 86697: path.win32, 22949: streams,
    91747: { $C: () => ({ info: () => { counters.logs++; }, warning: () => { counters.logs++; } }) },
  };
  const webpackRequire = id => dependencies[id];
  webpackRequire.n = value => () => value;
  webpackRequire.d = (target, _getters, values) => Object.assign(target, values);
  chunk.exports.modules[87115]({}, reference, webpackRequire);
  await reference.copyDirectoryAllowDecryptedDestinationOnEncryptionFailure({
    source: "C:\\Source", destination: "C:\\Dest", copy: fakeFs.promises.cp,
  });
  assert.equal(counters.pipeline, 2);
  console.log(JSON.stringify({ hashes,
    actualUpdaterWithActualHelper: { error: updaterFailure, counters: updaterCounters },
    actualLocalHelperWithValidLogger: { result: helperResult, streamedFiles: 1 },
    actualReference904Helper: { streamedFiles: 1, error: null },
    limits: "Complete real updater/platform modules and original 904 helper; simulated Windows platform, EFS error, filesystem and streams. No real update, install, OS EFS operation or filesystem mutation.",
  }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
