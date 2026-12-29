"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { getMainFileMatchers, getNodeModuleFileMatcher } = require("app-builder-lib/out/fileMatcher");
const { doMergeConfigs } = require("app-builder-lib/out/util/config/config");
const { preparePackagedMacPty } = require("../../scripts/verify-release-after-pack");
const { isWindowsOnlyResource } = require("../../scripts/verify-release-before-pack");
const reference = require("../../source-app-server-runtime.json");
const { build } = require("../../package.json");
const { desktopRoot } = require("../support/desktop");

test("the release packages only its own verified native app-server files and platform helpers", () => {
  const mac = [...build.extraResources, ...build.mac.extraResources];
  const win = [...build.extraResources, ...build.win.extraResources];
  assert.equal(mac.some(isWindowsOnlyResource), false);
  assert.ok(win.some(r => r.to === "windows-sandbox/setup-desktop-user-sandbox.ps1"));
  assert.deepEqual(win.find(r => r.to === "windows-sandbox").filter.filter(f => f.endsWith(".exe")).sort(),
    ["codex-command-runner.exe", "codex-windows-sandbox-setup.exe", "codex.exe"]);
  for (const [resources, target] of [[mac, "aarch64-apple-darwin"], [win, "x86_64-pc-windows-msvc"]]) {
    const runtime = resources.filter(r => r.to === "native-app-server-runtime");
    assert.equal(runtime.length, 1);
    const pin = reference.targets[target];
    const paths = [pin.binary, pin.packageManifest, "runtime.json",
      ...Object.keys(pin.bundleFiles ?? {}).map(name => `${pin.bundle}/${name}`)];
    assert.deepEqual([...runtime[0].filter].sort(), paths.map(name => `${target}/${name}`).sort());
  }
});

test("electron-builder keeps the active PTY binary and helper without broadening the application file list", () => {
  const config = doMergeConfigs([structuredClone(build)]);
  const info = { projectDir: desktopRoot, buildResourcesDir: "build", config, debugLogger: { isEnabled: false } };
  const out = path.join(desktopRoot, "release");
  const stat = { isDirectory: () => false };
  for (const [platform, arch, options] of [["darwin", "arm64", config.mac], ["win32", "x64", config.win]]) {
    const expand = s => s.replaceAll("${platform}", platform).replaceAll("${arch}", arch);
    const filter = getNodeModuleFileMatcher(desktopRoot, out, expand, options, info).createFilter();
    const includes = file => filter(path.join(desktopRoot, "node_modules/node-pty/prebuilds", file), stat);
    assert.equal(includes(`${platform}-${arch}/pty.node`), true);
    assert.equal(includes("darwin-arm64/spawn-helper"), platform === "darwin");
    assert.equal(includes("win32-x64/conpty.node"), platform === "win32");
    assert.equal(includes("win32-arm64/conpty.node"), false);
    const matchers = getMainFileMatchers(desktopRoot, out, expand, options, { info }, out, false);
    const packaged = file => matchers.some(m => m.createFilter()(path.join(desktopRoot, file), stat));
    assert.equal(packaged("main.js"), true);
    assert.equal(packaged("build/icon.ico"), true);
    assert.equal(packaged("tests/shell/utils.test.js"), false);
    assert.equal(packaged(".env"), false);
    assert.equal(packaged("native-app-server-runtime/other/runtime.json"), false);
  }
});

test("the macOS PTY gate requires an unpacked pair, fixes the packaged mode and refuses shared files", {
  skip: process.platform === "win32",
}, t => {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), "packaged-pty-"));
  t.after(() => fs.rmSync(resources, { recursive: true, force: true }));
  const dir = path.join(resources, "app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64");
  fs.mkdirSync(dir, { recursive: true });
  const verify = () => preparePackagedMacPty(resources, "arm64");
  assert.throws(verify, /node-pty addon/);
  fs.writeFileSync(path.join(dir, "pty.node"), "native");
  assert.throws(verify, /spawn-helper/);
  const helper = path.join(dir, "spawn-helper");
  const source = path.join(resources, "source");
  fs.writeFileSync(source, "helper");
  fs.chmodSync(source, 0o644);
  fs.linkSync(source, helper);
  assert.throws(verify, /linked/);
  fs.unlinkSync(helper);
  fs.symlinkSync(source, helper);
  assert.throws(verify, /linked/);
  fs.unlinkSync(helper);
  fs.copyFileSync(source, helper);
  verify();
  verify();
  assert.equal(fs.statSync(helper).mode & 0o777, 0o755);
  fs.chmodSync(helper, 0o600);
  verify();
  assert.equal(fs.statSync(helper).mode & 0o777, 0o755);
  assert.equal(fs.statSync(source).mode & 0o777, 0o644);
  assert.throws(() => preparePackagedMacPty(resources, "x64"), /node-pty addon/);
});
