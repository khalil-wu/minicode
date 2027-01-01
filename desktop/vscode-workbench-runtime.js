"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const source = require("./vscode-workbench-source.json");
const configuration = require("./vscode-workbench-configuration.json");
const draftRecovery = require("./vscode-workbench-draft-recovery.json");
const production = require("./vscode-workbench-production.json");
const gallery = require("./vscode-workbench-gallery.json");
const { WEBVIEW_CONSUMERS } = require("./vscode-webview-protocol");
const sha256 = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

function readBrowserExtensionEntrypoints(sourceRoot, files) {
  try {
    const extensionRoot = path.join(sourceRoot, "extensions");
    const found = {};
    for (const name of fs.readdirSync(extensionRoot).sort()) {
      const packageRoot = path.join(extensionRoot, name);
      const packageRootStat = fs.lstatSync(packageRoot);
      if (packageRootStat.isSymbolicLink()) return null;
      if (!packageRootStat.isDirectory()) continue;
      const manifestPath = path.join(packageRoot, "package.json");
      let bytes;
      try { bytes = fs.readFileSync(manifestPath); }
      catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") continue; throw error; }
      const manifestRelative = `extensions/${name}/package.json`;
      const manifestStat = fs.lstatSync(manifestPath);
      if (manifestStat.isSymbolicLink() || !manifestStat.isFile() || files[manifestRelative] !== sha256(bytes)) return null;
      const manifest = JSON.parse(bytes.toString("utf8"));
      if (typeof manifest.browser !== "string") continue;
      const entry = path.resolve(packageRoot, manifest.browser);
      if (!entry.startsWith(packageRoot + path.sep)) return null;
      let emitted;
      for (const candidate of [entry, entry + ".js"]) {
        try {
          let current = sourceRoot;
          let safe = true;
          for (const segment of path.relative(sourceRoot, candidate).split(path.sep)) {
            current = path.join(current, segment);
            const stat = fs.lstatSync(current);
            if (stat.isSymbolicLink()) { safe = false; break; }
          }
          if (safe && fs.statSync(candidate).isFile()) { emitted = candidate; break; }
        } catch (error) { if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error; }
      }
      if (!emitted) return null;
      const relative = path.relative(sourceRoot, emitted).split(path.sep).join("/");
      if (!files[relative]) return null;
      found[`${manifest.publisher}.${manifest.name}`] = relative;
    }
    return found;
  } catch { return null; }
}

function resolveProductionVSCodeWorkbenchRuntime(sourceRoot, { platform = process.platform, arch = process.arch, verifyFullClosure = true } = {}) {
  try {
    if (!fs.lstatSync(sourceRoot).isDirectory()) return null;
    const receiptPath = path.join(sourceRoot, production.receiptFile);
    if (!fs.lstatSync(receiptPath).isFile()) return null;
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    const pkg = JSON.parse(fs.readFileSync(path.join(sourceRoot, "package.json"), "utf8"));
    const product = JSON.parse(fs.readFileSync(path.join(sourceRoot, "product.json"), "utf8"));
    if (receipt.layout !== "reh-web-production" || receipt.commit !== source.commit || receipt.version !== source.version ||
      receipt.nodeVersion !== source.nodeVersion || receipt.platform !== platform || receipt.arch !== arch || pkg.version !== source.version ||
      product.commit !== source.commit || product.version !== source.version ||
      JSON.stringify(product.extensionsGallery) !== JSON.stringify(gallery.extensionsGallery) ||
      receipt.configurationPatchSHA256 !== configuration.patchSHA256 || receipt.draftRecoveryPatchSHA256 !== draftRecovery.patchSHA256 ||
      receipt.facadePatchSHA256 !== production.patchSHA256 || receipt.facadeModule !== production.facadeModule ||
      receipt.signatureVerificationSHA256 !== sha256(JSON.stringify(production.signatureVerification)) ||
      receipt.gallerySHA256 !== sha256(fs.readFileSync(path.join(__dirname, "vscode-workbench-gallery.json"))) ||
      !receipt.files || typeof receipt.files !== "object" || Array.isArray(receipt.files) ||
      sha256(JSON.stringify(receipt.files)) !== receipt.artifactSHA256) return null;
    const allowedRoots = new Set(["bin", "extensions", "node_modules", "out", "resources", "node", "node.exe", "package.json", "product.json", "License.txt", "ThirdPartyNotices.txt"]);
    const declaredRoots = new Set();
    for (const [relative, hash] of Object.entries(receipt.files)) {
      const segments = relative.split("/");
      if (!allowedRoots.has(segments[0]) || segments.some(segment => !segment || segment === "." || segment === ".." || segment.includes("\\")) || !/^[a-f0-9]{64}$/.test(hash)) return null;
      declaredRoots.add(segments[0]);
    }
    const physicalRoots = fs.readdirSync(sourceRoot).filter(name => name !== production.receiptFile).sort();
    if (JSON.stringify(physicalRoots) !== JSON.stringify([...declaredRoots].sort())) return null;
    for (const name of physicalRoots) {
      const stat = fs.lstatSync(path.join(sourceRoot, name));
      if (stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile()) return null;
    }
    const nodeFile = platform === "win32" ? "node.exe" : "node";
    const required = [...WEBVIEW_CONSUMERS, nodeFile, "package.json", "product.json", "out/server-main.js", "out/bootstrap-fork.js", production.facadeModule,
      "out/vs/code/browser/workbench/workbench.html", "out/vs/code/browser/workbench/workbench.css", "out/nls.messages.js",
      "out/vs/workbench/api/node/extensionHostProcess.js", "out/vs/workbench/api/worker/extensionHostWorkerMain.js", "License.txt", "ThirdPartyNotices.txt",
      `node_modules/${production.signatureVerification.packageName}/package.json`,
      `node_modules/${production.signatureVerification.packageName}/${production.signatureVerification.consumer}`,
      `node_modules/${production.signatureVerification.packageName}/bin/vsce-sign${platform === "win32" ? ".exe" : ""}`,
      `node_modules/${production.signatureVerification.packageName}/LICENSE.txt`];
    // The original worker host starts browser extensions before their views can
    // resolve. Pin both its MessagePort bootstrap and every emitted browser
    // entry declared by the build receipt; otherwise a damaged entry can pass
    // fast admission and leave the original extension service silently empty.
    const workerIframe = "out/vs/workbench/services/extensions/worker/webWorkerExtensionHostIframe.html";
    const browserEntries = receipt.browserExtensionEntries;
    if (!browserEntries || typeof browserEntries !== "object" || Array.isArray(browserEntries)) return null;
    if (receipt.browserExtensionEntriesSHA256 !== undefined &&
      (!/^[a-f0-9]{64}$/.test(receipt.browserExtensionEntriesSHA256) ||
        sha256(JSON.stringify(browserEntries)) !== receipt.browserExtensionEntriesSHA256)) return null;
    const declaredBrowserEntries = Object.fromEntries(Object.entries(browserEntries).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
    const actualBrowserEntries = readBrowserExtensionEntrypoints(sourceRoot, receipt.files);
    if (!actualBrowserEntries || JSON.stringify(Object.fromEntries(Object.entries(actualBrowserEntries).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))) !== JSON.stringify(declaredBrowserEntries)) return null;
    const entries = Object.values(browserEntries);
    if (entries.some(relative => typeof relative !== "string" || !relative.startsWith("extensions/"))) return null;
    required.push(...entries, workerIframe);
    // Keep the existing runtime pin/consumer boundary and main-process memo.
    // The original server does not hash every packaged extension/dependency at
    // startup. Full closure verification remains mandatory during preparation,
    // copy/install and package validation, where it cannot block chat startup.
    for (const relative of required) {
      if (!receipt.files[relative]) return null;
      let current = sourceRoot;
      for (const segment of relative.split("/")) {
        current = path.join(current, segment);
        if (fs.lstatSync(current).isSymbolicLink()) return null;
      }
      if (!fs.statSync(current).isFile() || !verifyFullClosure && receipt.files[relative] !== sha256(fs.readFileSync(current))) return null;
    }
    if (verifyFullClosure) {
      const found = [];
      function visit(relative) {
        const filename = path.join(sourceRoot, relative), stat = fs.lstatSync(filename);
        if (stat.isSymbolicLink()) throw new Error("Code packaged dependencies must have a closed physical layout.");
        if (stat.isDirectory()) {
          for (const name of fs.readdirSync(filename).sort()) visit(path.posix.join(relative, name));
        } else if (stat.isFile()) {
          if (relative !== production.receiptFile) {
            if (receipt.files[relative] !== sha256(fs.readFileSync(filename))) throw new Error("Code packaged dependency identity changed.");
            found.push(relative);
          }
        } else throw new Error("Code packaged dependency type changed.");
      }
      for (const name of fs.readdirSync(sourceRoot).sort()) visit(name);
      if (JSON.stringify(found) !== JSON.stringify(Object.keys(receipt.files))) return null;
    }
    return { sourceRoot, nodeExecutable: path.join(sourceRoot, nodeFile), migrationReady: true,
      isBuilt: true, chromeReady: true, facadeModule: production.facadeModule, artifactSHA256: receipt.artifactSHA256 };
  } catch { return null; }
}

// The original source build owns all workbench and extension services. Only
// locate an explicitly prepared build; never redirect to an installed editor.
function resolveVSCodeWorkbenchRuntime({ appRoot, packaged = false, platform = process.platform, arch = process.arch }) {
  try {
    const productionRoot = path.join(appRoot, packaged ? "vscode-workbench" : "desktop/.tmp/vscode-workbench-production");
    // Development worktrees can share a prepared build at the root. Pin the
    // physical path for all later launches and verify every file in that build.
    // Neither packaged roots nor paths inside the build may be symlinks.
    const localBuild = !packaged && fs.lstatSync(productionRoot, { throwIfNoEntry: false });
    if (localBuild && localBuild.isSymbolicLink()) {
      return resolveProductionVSCodeWorkbenchRuntime(fs.realpathSync(productionRoot), { platform, arch, verifyFullClosure: true });
    }
    if (localBuild || fs.existsSync(path.join(productionRoot, production.receiptFile))) {
      // A present formal artifact fails closed; it cannot silently downgrade to
      // the development workbench when its source/dependency identity changes.
      return resolveProductionVSCodeWorkbenchRuntime(productionRoot, { platform, arch, verifyFullClosure: false });
    }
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
    for (const relative of WEBVIEW_CONSUMERS) {
      if (receipt.webviewConsumers?.[relative] !== sha256(fs.readFileSync(path.join(sourceRoot, relative)))) return null;
    }
    return { sourceRoot, nodeExecutable, migrationReady: true, isBuilt: false,
      facadeModule: "out/vs/workbench/browser/web.factory.js" };
  } catch { return null; }
}

module.exports = { resolveVSCodeWorkbenchRuntime, resolveProductionVSCodeWorkbenchRuntime };
