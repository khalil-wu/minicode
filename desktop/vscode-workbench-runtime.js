"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const source = require("./vscode-workbench-source.json");
const configuration = require("./vscode-workbench-configuration.json");
const draftRecovery = require("./vscode-workbench-draft-recovery.json");

// The original source build owns all workbench and extension services. Only
// locate an explicitly prepared build; never redirect to an installed editor.
function resolveVSCodeWorkbenchRuntime({ appRoot, packaged = false, platform = process.platform, arch = process.arch }) {
  try {
    const sourceRoot = path.join(appRoot, packaged ? "vscode-workbench" : "vendor/vscode");
    const receipt = JSON.parse(fs.readFileSync(path.join(sourceRoot, ".build/minicode-workbench-runtime.json"), "utf8"));
    const pkg = JSON.parse(fs.readFileSync(path.join(sourceRoot, "package.json"), "utf8"));
    if (receipt.commit !== source.commit || receipt.version !== source.version || pkg.version !== source.version ||
      receipt.nodeVersion !== source.nodeVersion || receipt.platform !== platform || receipt.arch !== arch ||
      receipt.configurationPatchSHA256 !== configuration.patchSHA256 || receipt.draftRecoveryPatchSHA256 !== draftRecovery.patchSHA256) return null;
    const nodeExecutable = path.join(sourceRoot, ".build/node", `v${source.nodeVersion}`, `${platform}-${arch}`, platform === "win32" ? "node.exe" : "node");
    for (const filename of ["out/server-main.js", "out/vs/code/browser/workbench/workbench.js", "out/vs/server/node/webClientServer.js", "License.txt"]) {
      if (!fs.statSync(path.join(sourceRoot, filename)).isFile()) return null;
    }
    const nodeHash = crypto.createHash("sha256").update(fs.readFileSync(nodeExecutable)).digest("hex");
    if (nodeHash !== receipt.nodeSha256) return null;
    const serverHash = crypto.createHash("sha256").update(fs.readFileSync(path.join(sourceRoot, "out/vs/server/node/webClientServer.js"))).digest("hex");
    if (serverHash !== receipt.webClientServerSHA256) return null;
    for (const relative of draftRecovery.emittedConsumers) {
      const emittedHash = crypto.createHash("sha256").update(fs.readFileSync(path.join(sourceRoot, relative))).digest("hex");
      if (emittedHash !== receipt.draftRecoveryConsumers?.[relative]) return null;
    }
    return { sourceRoot, nodeExecutable, migrationReady: true };
  } catch { return null; }
}

module.exports = { resolveVSCodeWorkbenchRuntime };
