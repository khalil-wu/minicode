"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { doMergeConfigs, validateConfiguration } = require("app-builder-lib/out/util/config/config");
const { windowsUpdateMarker, verifyWindowsUpdateMarker } = require("../../scripts/release-identity");
const { desktopRoot } = require("../support/desktop");
const pkg = require("../../package.json");

function loadReleaseConfig(signed) {
  const file = require.resolve("../../release-build.config.cjs");
  const prior = process.env.MINICODE_CODE_SIGNING;
  try {
    process.env.MINICODE_CODE_SIGNING = signed ? "1" : "0";
    delete require.cache[file];
    return require(file);
  } finally {
    delete require.cache[file];
    if (prior === undefined) delete process.env.MINICODE_CODE_SIGNING;
    else process.env.MINICODE_CODE_SIGNING = prior;
  }
}

test("signed, unsigned and offline installers have independent validated update policies", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "policy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = structuredClone(pkg.build);
  const signed = doMergeConfigs([loadReleaseConfig(true)]);
  const unsigned = doMergeConfigs([loadReleaseConfig(false)]);
  const offline = doMergeConfigs([require("../../unsigned-build.config.cjs")]);
  assert.deepEqual(pkg.build, base);
  assert.equal(signed.win.forceCodeSigning, true);
  assert.deepEqual(offline.publish, []);
  assert.deepEqual(unsigned.publish, signed.publish);
  for (const command of ["pack:dir", "dist:win", "dist:win:unsigned"]) {
    assert.match(pkg.scripts[command], /--publish never$/);
  }
  for (const [config, marker] of [[signed, null], [unsigned, "UNSIGNED_BUILD"], [offline, "UNSIGNED_TEST_BUILD"]]) {
    await validateConfiguration(config, { isEnabled: false });
    assert.equal(windowsUpdateMarker(config), marker);
    if (marker) {
      const output = path.join(root, marker);
      assert.throws(() => verifyWindowsUpdateMarker(root, config), /packaged Windows update marker/);
      fs.writeFileSync(output, "wrong");
      assert.throws(() => verifyWindowsUpdateMarker(root, config), /packaged Windows update marker/);
      fs.copyFileSync(path.join(desktopRoot, "build", marker), output);
    }
    verifyWindowsUpdateMarker(root, config);
    const stale = path.join(root, marker === "UNSIGNED_BUILD" ? "UNSIGNED_TEST_BUILD" : "UNSIGNED_BUILD");
    fs.writeFileSync(stale, "stale");
    assert.throws(() => verifyWindowsUpdateMarker(root, config), /packaged Windows update marker/);
    fs.unlinkSync(stale);
    if (marker) fs.unlinkSync(path.join(root, marker));
  }
  assert.throws(() => windowsUpdateMarker({ ...signed, extraResources: unsigned.extraResources }), /update marker/);
  assert.throws(() => windowsUpdateMarker({ ...unsigned, extraResources: offline.extraResources }), /update marker/);
  assert.throws(() => windowsUpdateMarker({ ...signed, win: { ...signed.win, verifyUpdateCodeSignature: false } }), /Conflicting/);
});
