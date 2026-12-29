"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { afterPack } = require("./release-identity");
const { resolveMacTargetArch } = require("./verify-release-before-pack");

function packagedMacPtyPairs(resources, arch) {
  // node-pty/lib/utils.js falls through failed require() calls, checking
  // both the package root and lib/ for each candidate. Never load a native
  // addon into the packager to predict which one Electron will use.
  const root = path.join(fs.realpathSync(resources), "app.asar.unpacked", "node_modules", "node-pty");
  const candidates = ["build/Release", "build/Debug", `prebuilds/darwin-${arch}`];
  const pairs = [];
  for (const dir of candidates.flatMap(name => [path.join(root, name), path.join(root, "lib", name)])) {
    const addon = path.join(dir, "pty.node");
    const native = fs.lstatSync(addon, { throwIfNoEntry: false });
    if (!native) continue;
    if (!native.isFile() || !native.size || fs.realpathSync(addon) !== addon) {
      throw new Error(`Invalid or linked node-pty addon: ${addon}`);
    }
    const helper = path.join(dir, "spawn-helper");
    const stat = fs.lstatSync(helper, { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size || stat.nlink !== 1 || fs.realpathSync(helper) !== helper) {
      throw new Error(`Missing or linked node-pty spawn-helper: ${helper}`);
    }
    pairs.push({ addon, helper, mode: stat.mode });
  }
  if (!pairs.length) throw new Error(`Missing unpacked node-pty addon for darwin-${arch}`);
  return pairs;
}

function preparePackagedMacPty(resources, arch) {
  // npm ships the 1.1.0 prebuilt helper as 0644. Fix only the packaged copy
  // before electron-builder signs the app, leaving the installed dependency alone.
  for (const { helper, mode } of packagedMacPtyPairs(resources, arch)) {
    if ((mode & 0o7777) !== 0o755) fs.chmodSync(helper, 0o755);
    fs.accessSync(helper, fs.constants.X_OK);
  }
}

function verifyPackagedMacPty(resources, arch) {
  const lipo = process.env.MINICODE_SWIFTC === undefined ? "/usr/bin/lipo"
    : path.join(path.dirname(require("./compile-swift-helper").resolveSwiftCompiler().command), "lipo");
  const cpu = arch === "x64" ? "x86_64" : arch;
  for (const { addon, helper } of packagedMacPtyPairs(resources, arch)) {
    fs.accessSync(helper, fs.constants.X_OK);
    for (const file of [addon, helper]) {
      try {
        execFileSync(lipo, [file, "-verify_arch", cpu], { stdio: "pipe" });
      } catch (error) {
        throw new Error(`Cannot verify node-pty architecture ${cpu} in ${file}`, { cause: error });
      }
    }
  }
}

module.exports = async context => {
  if (context.electronPlatformName === "darwin") {
    const resources = path.join(context.appOutDir, context.packager.appInfo.productFilename + ".app", "Contents", "Resources");
    require("./prepare-mac-icon").verifyPackagedMacIcon(context.packager, resources);
    const arch = resolveMacTargetArch(context.arch, require("builder-util").Arch);
    for (const target of arch === "universal" ? ["arm64", "x64"] : [arch]) {
      preparePackagedMacPty(resources, target);
      verifyPackagedMacPty(resources, target);
    }
  }
  await afterPack(context);
};
module.exports.preparePackagedMacPty = preparePackagedMacPty;
module.exports.verifyPackagedMacPty = verifyPackagedMacPty;
