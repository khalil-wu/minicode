"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { hostTarget, validateRuntime, prepareAppServerRuntime, resolveAppServerRuntime } = require("./prepare-app-server-runtime");
const reference = require("../source-app-server-runtime.json");

test("runtime manifest pins actual captured binary version, target and archive identity", () => {
  assert.equal(reference.version, "0.174.0-alpha.17");
  assert.equal(reference.sourceGitRevision, null);
  assert.equal(reference.referenceBuild.packageSha256, "8e6519a7bccef763bf62b29e44354f3846048b74e59e8f51405fbb3a09d679ec");
  assert.equal(hostTarget("darwin", "arm64"), "aarch64-apple-darwin");
  assert.equal(hostTarget("win32", "x64"), "x86_64-pc-windows-msvc");
  assert.equal(hostTarget("linux", "arm64"), "aarch64-unknown-linux-gnu");
});

test("explicit CLI path applies to dev while packaged resolution requires the prepared actual resource", () => {
  assert.equal(resolveAppServerRuntime({ env: { CODEX_CLI_PATH: " /explicit/native/codex " }, isPackaged: false }), "/explicit/native/codex");
  assert.throws(() => resolveAppServerRuntime({ env: { CODEX_CLI_PATH: "/explicit/native/codex" }, isPackaged: true, resourcesPath: "/missing/resource", target: "aarch64-apple-darwin" }), /runtime.json/);
  assert.throws(() => prepareAppServerRuntime({ target: "x86_64-pc-windows-msvc" }), /No verified.*same build/);
  assert.throws(() => validateRuntime("/missing", "x86_64-apple-darwin"), /no verified app-server/);
});

test("runtime preparation rejects a launcher or changed binary before creating package resources", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "source-runtime-identity-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const launcher = path.join(directory, "codex"); fs.writeFileSync(launcher, "#!/bin/sh\nexit 0\n");
  const target = "aarch64-apple-darwin";
  assert.throws(() => prepareAppServerRuntime({ target, sourceBinary: launcher, destinationRoot: path.join(directory, "resources") }), /missing or differs/);
  assert.equal(fs.existsSync(path.join(directory, "resources")), false);
  fs.writeFileSync(path.join(directory, "runtime.json"), JSON.stringify({ version: reference.version, target, sha256: reference.targets[target].sha256 }));
  assert.throws(() => validateRuntime(directory, target), /identity mismatch/);
});
