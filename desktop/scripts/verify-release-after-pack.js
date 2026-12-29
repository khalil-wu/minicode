"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { afterPack } = require("./release-identity");
const { resolveMacTargetArch } = require("./verify-release-before-pack");

function preparePackagedMacPty(resources, arch) {
  // node-pty/lib/utils.js selects the first available addon in this order.
  // unixTerminal.js launches spawn-helper beside it, outside of app.asar.
  const root = path.join(fs.realpathSync(resources), "app.asar.unpacked", "node_modules", "node-pty");
  const candidates = ["build/Release", "build/Debug", `prebuilds/darwin-${arch}`];
  const dir = candidates.map(name => path.join(root, name)).find(dir => {
    const addon = path.join(dir, "pty.node");
    const stat = fs.lstatSync(addon, { throwIfNoEntry: false });
    return stat?.isFile() && stat.size > 0 && fs.realpathSync(addon) === addon;
  });
  if (!dir) throw new Error(`Missing unpacked node-pty addon for darwin-${arch}`);
  const helper = path.join(dir, "spawn-helper");
  const stat = fs.lstatSync(helper, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size || stat.nlink !== 1 || fs.realpathSync(helper) !== helper) {
    throw new Error(`Missing or linked node-pty spawn-helper: ${helper}`);
  }
  // npm ships the 1.1.0 prebuilt helper as 0644. Fix only the packaged copy
  // before electron-builder signs the app, leaving the installed dependency alone.
  if ((stat.mode & 0o777) !== 0o755) fs.chmodSync(helper, 0o755);
  fs.accessSync(helper, fs.constants.X_OK);
}

module.exports = async context => {
  if (context.electronPlatformName === "darwin") {
    const resources = path.join(context.appOutDir, context.packager.appInfo.productFilename + ".app", "Contents", "Resources");
    require("./prepare-mac-icon").verifyPackagedMacIcon(context.packager, resources);
    const arch = resolveMacTargetArch(context.arch, require("builder-util").Arch);
    for (const target of arch === "universal" ? ["arm64", "x64"] : [arch]) preparePackagedMacPty(resources, target);
  }
  await afterPack(context);
};
module.exports.preparePackagedMacPty = preparePackagedMacPty;
