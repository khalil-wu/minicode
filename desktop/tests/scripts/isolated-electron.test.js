"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const filename = require.resolve("../support/isolated-electron");
const source = fs.readFileSync(filename, "utf8");

// Exercise all platform branches without booting an app, touching a real
// keychain, or changing environment variables for other test processes.
function launcher(root, { platform = "darwin", tmp = root, files = fs } = {}) {
  const env = root === undefined ? {} : { MINICODE_E2E_ISOLATION_ROOT: root };
  const mod = {};
  vm.runInNewContext(source, {
    module: mod, process: { platform, env },
    require: name => name === "node:fs" ? files : name === "node:os" ? { tmpdir: () => tmp } : require(name),
  }, { filename });
  return profile => Array.from(mod.exports.isolatedElectronArgs("desktop/main.js", profile));
}

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "mc-key-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, "run");
  fs.mkdirSync(root);
  return { temp, root };
}

test("macOS passes the disposable profile and mock keychain before the Electron entry", t => {
  const { root } = fixture(t);
  const profile = path.join(root, "nested", "profile with spaces");
  const expected = ["--use-mock-keychain", "--user-data-dir=" + profile, "desktop/main.js"];
  const launch = launcher(root);
  assert.deepEqual(launch(profile), expected);
  assert.equal(fs.existsSync(profile), false);
  fs.mkdirSync(profile, { recursive: true });
  assert.deepEqual(launch(profile), expected);
  assert.deepEqual(launcher(undefined, { tmp: root })(profile), expected);
});

test("macOS requires an absolute child of the selected test root", t => {
  const { temp, root } = fixture(t);
  const sibling = path.join(temp, "run-backup");
  fs.mkdirSync(sibling);
  const launch = launcher(root, { tmp: temp });
  for (const profile of [undefined, "", "relative", root, temp, sibling, root + path.sep + "../other"]) {
    assert.throws(() => launch(profile), /absolute test profile|under the test root/);
  }
  assert.throws(() => launcher(undefined, { tmp: root })(sibling), /under the test root/);
});

test("explicit isolation roots cannot be empty, relative, files or redirected through links", t => {
  const { temp, root } = fixture(t);
  const alias = path.join(temp, "alias");
  fs.symlinkSync(root, alias, "junction");
  fs.mkdirSync(path.join(root, "nested"));
  const file = path.join(temp, "file");
  fs.writeFileSync(file, "");
  for (const value of ["", "relative"]) {
    assert.throws(() => launcher(value, { tmp: root })(path.join(root, "profile")), /absolute test root/);
  }
  for (const value of [alias, path.join(alias, "nested"), file]) {
    assert.throws(() => launcher(value)(path.join(value, "profile")), /test root directory without symlinks/);
  }
});

test("macOS default temp aliases allow the same canonical child but no redirected descendants", t => {
  const { temp, root } = fixture(t);
  const alias = path.join(temp, "alias");
  fs.symlinkSync(root, alias, "junction");
  const launch = launcher(undefined, { tmp: alias });
  const child = fs.mkdtempSync(path.join(alias, "profile-"));
  for (const profile of [child, fs.realpathSync(child)]) {
    assert.deepEqual(launch(profile), ["--use-mock-keychain", "--user-data-dir=" + profile, "desktop/main.js"]);
  }
  const link = path.join(root, "link");
  fs.symlinkSync(fs.realpathSync(child), link, "junction");
  assert.throws(() => launch(link), /test volume without symlinks/);
  assert.throws(() => launch(alias), /under the test root/);
  assert.throws(() => launch(root), /under the test root/);
  assert.throws(() => launch(root + "-backup"), /under the test root/);
});

test("macOS rejects links, files and cross-volume ancestors before Electron starts", t => {
  const { temp, root } = fixture(t);
  const link = path.join(root, "link");
  const other = path.join(temp, "other");
  fs.mkdirSync(other);
  fs.symlinkSync(other, link, "junction");
  const file = path.join(root, "file");
  fs.writeFileSync(file, "");
  const launch = launcher(root);
  for (const profile of [link, path.join(link, "child"), file, path.join(file, "child")]) {
    assert.throws(() => launch(profile), /test volume without symlinks/);
  }
  const mount = path.join(root, "mount");
  fs.mkdirSync(mount);
  const files = Object.create(fs);
  files.lstatSync = (...args) => {
    const stat = fs.lstatSync(...args);
    if (stat) stat.dev += 1;
    return stat;
  };
  assert.throws(() => launcher(root, { files })(path.join(mount, "child")), /test volume/);
});

test("other platforms preserve the original Electron entry without macOS switches", () => {
  for (const platform of ["linux", "win32"]) {
    assert.deepEqual(launcher(undefined, { platform })(), ["desktop/main.js"]);
  }
});
