"use strict";
const { desktopRoot } = require("../support/desktop");
const { workerFrame: frame, readWorkerFrame } = require("../support/vscode-workbench");

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { productionArtifactFiles } = require("../../scripts/prepare-vscode-workbench");
const { verifyPackagedWorkbench } = require("../../scripts/release-identity");
const { resolveVSCodeWorkbenchRuntime, resolveProductionVSCodeWorkbenchRuntime } = require("../../vscode-workbench-runtime");
const { WEBVIEW_CONSUMERS } = require("../../vscode-webview-protocol");
const source = require("../../vscode-workbench-source.json");
const production = require("../../vscode-workbench-production.json");
const gallery = require("../../vscode-workbench-gallery.json");
const sha256 = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

const watchdog = "node_modules/@vscode/native-watchdog/build/Release/watchdog.node";
async function createWorkbench(t) {
  const appRoot = await fs.mkdtemp(path.join(os.tmpdir(), "minicode-web-extension-"));
  t.after(() => fs.rm(appRoot, { recursive: true, force: true }));
  const root = path.join(appRoot, "vscode-workbench");
  const original = await readWorkerFrame();
  const verifier = `node_modules/${production.signatureVerification.packageName}`;
  const binSuffix = process.platform === "win32" ? ".exe" : "";
  const entries = { "vscode.references-view": "extensions/references-view/dist/browser/extension.js" };
  const browserManifest = { publisher: "vscode", name: "references-view", browser: "dist/browser/extension.js" };
  for (const relative of [...WEBVIEW_CONSUMERS, "extensions/references-view/package.json", ...Object.values(entries), frame, `node${binSuffix}`, "out/bootstrap-fork.js", "out/server-main.js",
    production.facadeModule, "out/vs/code/browser/workbench/workbench.html", "out/vs/code/browser/workbench/workbench.css", "out/nls.messages.js",
    "out/vs/workbench/api/node/extensionHostProcess.js", "out/vs/workbench/api/worker/extensionHostWorkerMain.js", "License.txt", "ThirdPartyNotices.txt",
    `${verifier}/package.json`, `${verifier}/${production.signatureVerification.consumer}`, `${verifier}/bin/vsce-sign${binSuffix}`, `${verifier}/LICENSE.txt`, watchdog]) {
    const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, relative === frame ? original
      : relative === "extensions/references-view/package.json" ? JSON.stringify(browserManifest) : relative);
  }
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ version: source.version }));
  await fs.writeFile(path.join(root, "product.json"), JSON.stringify({ commit: source.commit, version: source.version, ...gallery }));
  const files = await productionArtifactFiles(root);
  const receipt = { ...source, layout: "reh-web-production", platform: process.platform, arch: process.arch,
    configurationPatchSHA256: require("../../vscode-workbench-configuration.json").patchSHA256,
    draftRecoveryPatchSHA256: require("../../vscode-workbench-draft-recovery.json").patchSHA256,
    facadePatchSHA256: production.patchSHA256, facadeModule: production.facadeModule,
    signatureVerificationSHA256: sha256(JSON.stringify(production.signatureVerification)),
    gallerySHA256: sha256(await fs.readFile(path.join(desktopRoot, "vscode-workbench-gallery.json"))),
    browserExtensionEntries: { ...entries }, browserExtensionEntriesSHA256: sha256(JSON.stringify(entries)),
    files, artifactSHA256: sha256(JSON.stringify(files)) };
  const writeReceipt = () => fs.writeFile(path.join(root, production.receiptFile), JSON.stringify(receipt));
  const admit = () => resolveVSCodeWorkbenchRuntime({ appRoot, packaged: true });
  await writeReceipt();
  return { appRoot, root, frame, original, entries, receipt, files, writeReceipt, admit };
}

test("an unpackaged worktree resolves a shared workbench only after checking the entire physical build", async t => {
  const { appRoot, root, admit } = await createWorkbench(t);
  const link = path.join(appRoot, "desktop/.tmp/vscode-workbench-production");
  await fs.mkdir(path.dirname(link), { recursive: true });
  await fs.symlink(root, link, "junction");
  const resolveShared = () => resolveVSCodeWorkbenchRuntime({ appRoot });
  const runtime = resolveShared();
  const physicalRoot = await fs.realpath(root);
  assert.equal(runtime?.sourceRoot, physicalRoot);
  assert.equal(runtime.nodeExecutable, path.join(physicalRoot, process.platform === "win32" ? "node.exe" : "node"));
  assert.equal(resolveProductionVSCodeWorkbenchRuntime(link), null);
  assert.equal(resolveVSCodeWorkbenchRuntime({ appRoot, arch: "wrong-arch" }), null);

  const dependency = path.join(root, watchdog);
  const original = await fs.readFile(dependency);
  await fs.writeFile(dependency, "changed dependency");
  assert.equal(resolveShared(), null);
  await fs.writeFile(dependency, original);
  assert.equal(resolveShared()?.isBuilt, true);

  await fs.unlink(link);
  assert.equal(resolveShared(), null);
  const target = path.join(appRoot, "relocated");
  await fs.rename(root, target);
  await fs.symlink(target, root, "junction");
  assert.equal(admit(), null, "packaged installations still require a physical workbench root");
});

test("packaging checks every workbench dependency against the captured receipt", async t => {
  const { appRoot, root, receipt, files, writeReceipt, admit } = await createWorkbench(t);
  const context = { electronPlatformName: process.platform, arch: process.arch };
  const manifest = { payload: { [`resources/vscode-workbench/${production.receiptFile}`]: sha256(JSON.stringify(receipt)) } };
  const verify = () => verifyPackagedWorkbench(appRoot, context, manifest);
  assert.doesNotThrow(verify);
  assert.equal(admit()?.isBuilt, true);
  assert.throws(() => verifyPackagedWorkbench(appRoot,
    { ...context, arch: process.arch === "x64" ? "arm64" : "x64" }, manifest), /Packaged VS Code workbench/);
  const dependency = path.join(root, watchdog);
  await fs.unlink(dependency);
  assert.throws(verify, /Packaged VS Code workbench/);
  await fs.writeFile(dependency, "changed dependency");
  assert.throws(verify, /Packaged VS Code workbench/);
  files[watchdog] = sha256("changed dependency");
  receipt.artifactSHA256 = sha256(JSON.stringify(files));
  await writeReceipt();
  assert.equal(resolveProductionVSCodeWorkbenchRuntime(root)?.isBuilt, true);
  assert.throws(verify, /Packaged VS Code workbench/, "a rewritten in-package receipt must not replace captured input");
});

// The hidden Worker host starts first. A visible vscode-webview: shell alone
// cannot activate the installed extension's onView handler or restore its state.
test("production admission pins declared browser entries and the original Worker host iframe before installed views can open or restore", async t => {
  const { appRoot, root, frame, original, entries, receipt, files, writeReceipt, admit } = await createWorkbench(t);
  const filename = path.join(root, frame);
  assert.equal(admit()?.isBuilt, true);
  const browserEntry = path.join(root, entries["vscode.references-view"]);
  const browserEntryBytes = await fs.readFile(browserEntry);
  await fs.writeFile(browserEntry, "changed emitted browser extension entry");
  assert.equal(admit(), null, "a changed declared browser entry cannot pass fast runtime admission");
  await fs.writeFile(browserEntry, browserEntryBytes);
  await fs.unlink(filename);
  assert.equal(admit(), null, "a missing bootstrap would leave the view waiting for its provider");
  if (process.platform !== "win32") {
    const other = path.join(appRoot, "outside.html");
    await fs.writeFile(other, original);
    await fs.symlink(other, filename);
    assert.equal(admit(), null, "identical bytes outside the verified runtime must not be followed");
    await fs.unlink(filename);
  }
  await fs.writeFile(filename, "<html></html>");
  assert.equal(admit(), null, "a successful HTTP response alone cannot start the Worker host");
  await fs.writeFile(filename, original);
  await fs.unlink(browserEntry);
  delete receipt.browserExtensionEntries;
  await writeReceipt();
  assert.equal(admit(), null, "missing browser-entry metadata cannot hide an omitted emitted extension file");
  receipt.browserExtensionEntries = { ...entries };
  await writeReceipt();
  assert.equal(admit(), null, "the restored browser-entry map detects the physically missing extension entry");
  await fs.writeFile(browserEntry, browserEntryBytes);
  assert.equal(admit()?.isBuilt, true);
  delete receipt.browserExtensionEntries["vscode.references-view"];
  await writeReceipt();
  assert.equal(admit(), null, "a changed browser-entry map cannot bypass its receipt digest");
  receipt.browserExtensionEntries = { ...entries };
  receipt.browserExtensionEntriesSHA256 = sha256(JSON.stringify(entries));
  await writeReceipt();
  assert.equal(admit()?.isBuilt, true);
  delete receipt.browserExtensionEntriesSHA256;
  await writeReceipt();
  assert.equal(admit()?.isBuilt, true, "a valid existing receipt remains admissible before the optional map digest was introduced");
  receipt.browserExtensionEntriesSHA256 = sha256(JSON.stringify(entries));
  receipt.browserExtensionEntries = {};
  receipt.browserExtensionEntriesSHA256 = sha256(JSON.stringify(receipt.browserExtensionEntries));
  await writeReceipt();
  assert.equal(admit(), null, "a self-consistently rehashed but incomplete map disagrees with the original extension manifests");
  receipt.browserExtensionEntries = { ...entries };
  receipt.browserExtensionEntriesSHA256 = sha256(JSON.stringify(entries));
  await writeReceipt();
  await fs.unlink(filename);
  receipt.browserExtensionEntries = { ...entries };
  delete files[frame];
  receipt.artifactSHA256 = sha256(JSON.stringify(files));
  await writeReceipt();
  assert.equal(admit(), null, "the original web build must include the bootstrap in its manifest");
  assert.equal(resolveProductionVSCodeWorkbenchRuntime(root), null);
});
