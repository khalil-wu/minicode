"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const vm = require("node:vm");
const { hostTarget, validateRuntime, prepareAppServerRuntime, resolveAppServerRuntime } = require("../../scripts/prepare-app-server-runtime");
const reference = require("../../source-app-server-runtime.json");

test("runtime manifest pins actual captured binary version, target and archive identity", () => {
  assert.equal(reference.version, "0.180.0-alpha.5.1");
  assert.equal(reference.sourceGitRevision, null);
  assert.equal(reference.referenceBuild.desktopVersion, "26.1218.102019");
  assert.equal(reference.referenceBuild.desktopBuild, "49173");
  assert.equal(reference.referenceBuild.appArchiveSha256, "ae9f7458936080367bfb1f6f1f371cf8651557f06545f0c1fd0e5c03086eb5f9");
  assert.equal(reference.referenceBuild.packageSha256, "7744c5525dd0198a653cfb74727fe1adb2f5dabaafbafbf3842a39a50fddd5e0");
  assert.equal(reference.targets["aarch64-apple-darwin"].sha256, "f1216cc853fff4bb8a82febef6aa2b6f5569741df1d35fd69c778127b9e1e268");
  assert.equal(hostTarget("darwin", "arm64"), "aarch64-apple-darwin");
  assert.equal(hostTarget("win32", "x64"), "x86_64-pc-windows-msvc");
  assert.equal(hostTarget("linux", "arm64"), "aarch64-unknown-linux-gnu");
});

test("explicit CLI path applies to dev while packaged resolution requires the prepared actual resource", () => {
  assert.equal(resolveAppServerRuntime({ env: { CODEX_CLI_PATH: " /explicit/native/codex " }, isPackaged: false }), "/explicit/native/codex");
  assert.throws(() => resolveAppServerRuntime({ env: { CODEX_CLI_PATH: "/explicit/native/codex" }, isPackaged: true, resourcesPath: "/missing/resource", target: "aarch64-apple-darwin" }), /runtime.json/);
  assert.throws(() => prepareAppServerRuntime({ target: "x86_64-pc-windows-msvc" }), /No verified.*same build/);
  assert.throws(() => prepareAppServerRuntime({ target: "aarch64-pc-windows-msvc" }), /No verified.*same build/);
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

test("Windows preparation checks the pinned npm archive before extracting any executable", t => {
  const { extractWindowsSource } = require("../../scripts/prepare-windows-app-server");
  const target = "x86_64-pc-windows-msvc";
  const expected = reference.targets[target];
  assert.equal(expected.binary, "bin/codex.exe");
  assert.equal(expected.referenceBuild.packageSha256, "eec5672e6e22a1e39b54ef945c3e5ffed650eb622fddb8d80dd78dcb416ded5e");
  assert.equal(expected.referenceBuild.npmArchiveSha256, "3a2918383a19156f6c666385d94cebdbf1500466bc62e6e7f9320a237bdbbc83");
  assert.equal(expected.sha256, "0b53216fc02efdb798c4fb386ed67521fac391196b29a6e8d2eaef70151de486");
  assert.notDeepEqual(expected.referenceBuild, reference.referenceBuild);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-archive-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const archive = path.join(temp, "archive.tgz");
  fs.writeFileSync(archive, "not a pinned source package");
  assert.throws(() => extractWindowsSource(archive, temp), /archive identity mismatch/);
  assert.deepEqual(fs.readdirSync(temp), ["archive.tgz"]);
});

function macFixture(t) {
  const desktopDir = fs.mkdtempSync(path.join(os.tmpdir(), "native-target-"));
  t.after(() => fs.rmSync(desktopDir, { recursive: true, force: true }));
  const target = "aarch64-apple-darwin";
  const pin = structuredClone(reference);
  const expected = pin.targets[target];
  const source = path.join(desktopDir, "source");
  function write(file, bytes = file) {
    const full = path.join(source, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, bytes);
    return crypto.createHash("sha256").update(bytes).digest("hex");
  }
  expected.referencePath = path.join(source, expected.binary);
  expected.sha256 = write(expected.binary, Buffer.alloc(1024 * 1024 + 47, 7));
  pin.referenceBuild.packageSha256 = write(expected.packageManifest);
  for (const file of Object.keys(expected.bundleFiles)) expected.bundleFiles[file] = write(path.join(expected.bundle, file));
  write(path.join(expected.bundle, "not-part-of-the-bundle"));
  const script = require.resolve("../../scripts/prepare-app-server-runtime");
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(script, "utf8"), {
    __dirname: path.dirname(script), module: moduleBox, process: { platform: "darwin", arch: "arm64" }, Buffer,
    require(name) {
      if (name === "../source-app-server-runtime.json") return pin;
      if (name === "node:child_process") return { execFileSync: () => `codex-cli ${pin.version}` };
      return require(name);
    },
  });
  const destinationRoot = path.join(desktopDir, "native-app-server-runtime");
  const directory = path.join(destinationRoot, target);
  const api = moduleBox.exports;
  return { expected, directory, destinationRoot, target, desktopDir,
    prepare: () => api.prepareAppServerRuntime({ destinationRoot }),
    resolve: isPackaged => api.resolveAppServerRuntime({ desktopDir, resourcesPath: desktopDir, isPackaged, env: {} }) };
}

test("a clean dev checkout reads the verified host source without creating a target", t => {
  const f = macFixture(t);
  assert.equal(f.resolve(false), f.expected.referencePath);
  assert.equal(fs.existsSync(f.destinationRoot), false);
  assert.throws(() => f.resolve(true), /runtime.json/);
  fs.writeFileSync(f.expected.referencePath, "different source");
  assert.throws(() => f.resolve(false), /missing or differs/);
});

test("a partial dev target cannot be mistaken for a clean checkout", t => {
  const f = macFixture(t);
  fs.mkdirSync(f.directory, { recursive: true });
  assert.throws(() => f.resolve(false), /runtime.json/);
  assert.throws(() => f.resolve(true), /runtime.json/);
});

test("native packaging copies only the pinned signed bundle files and rejects damaged prepared targets", t => {
  const f = macFixture(t);
  const { binary } = f.prepare();
  assert.equal(f.resolve(true), binary);
  assert.equal(f.resolve(false), binary);
  assert.equal(fs.existsSync(path.join(f.directory, f.expected.bundle, "not-part-of-the-bundle")), false);
  fs.writeFileSync(path.join(f.directory, f.expected.bundle, "Contents/CodeResources"), "changed");
  assert.throws(() => f.resolve(true), /bundle identity mismatch/);
  assert.throws(() => f.resolve(false), /bundle identity mismatch/);
});

test("a dev checkout with a previous pin can read the exact local source without replacing shared resources", t => {
  const f = macFixture(t);
  const shared = path.join(f.desktopDir, "other-worktree");
  fs.mkdirSync(shared);
  fs.mkdirSync(f.destinationRoot);
  fs.symlinkSync(shared, f.directory, process.platform === "win32" ? "junction" : "dir");
  const old = JSON.stringify({ identity: "codex-app-server", target: f.target, version: "previous" });
  fs.writeFileSync(path.join(shared, "runtime.json"), old);
  assert.equal(f.resolve(false), f.expected.referencePath);
  assert.throws(() => f.resolve(true), /identity mismatch/);
  assert.throws(() => f.prepare(), /linked destination/);
  assert.deepEqual(fs.readdirSync(shared), ["runtime.json"]);
  assert.equal(fs.readFileSync(path.join(shared, "runtime.json"), "utf8"), old);
  fs.writeFileSync(f.expected.referencePath, "different source");
  assert.throws(() => f.resolve(false), /missing or differs/);
});
