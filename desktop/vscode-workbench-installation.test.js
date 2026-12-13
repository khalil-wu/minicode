"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const production = require("./vscode-workbench-production.json");
const source = require("./vscode-workbench-source.json");
const gallery = require("./vscode-workbench-gallery.json");
const { productionArtifactFiles, installProductionArtifact } = require("./scripts/prepare-vscode-workbench");
const { WEBVIEW_CONSUMERS } = require("./vscode-webview-protocol");
const sha256 = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

async function createArtifact(root, marker) {
  const frame = "out/vs/workbench/services/extensions/worker/webWorkerExtensionHostIframe.html";
  const verifier = `node_modules/${production.signatureVerification.packageName}`;
  const binSuffix = process.platform === "win32" ? ".exe" : "";
  const entries = { "vscode.references-view": "extensions/references-view/dist/browser/extension.js" };
  const browserManifest = { publisher: "vscode", name: "references-view", browser: "dist/browser/extension.js" };
  const files = [...WEBVIEW_CONSUMERS, "extensions/references-view/package.json", ...Object.values(entries), frame, `node${binSuffix}`, "out/bootstrap-fork.js", "out/server-main.js",
    production.facadeModule, "out/vs/code/browser/workbench/workbench.html", "out/vs/code/browser/workbench/workbench.css", "out/nls.messages.js",
    "out/vs/workbench/api/node/extensionHostProcess.js", "out/vs/workbench/api/worker/extensionHostWorkerMain.js", "License.txt", "ThirdPartyNotices.txt",
    `${verifier}/package.json`, `${verifier}/${production.signatureVerification.consumer}`, `${verifier}/bin/vsce-sign${binSuffix}`, `${verifier}/LICENSE.txt`];
  await fs.mkdir(root, { recursive: true });
  const iframe = await fs.readFile(path.join(__dirname, "../vendor/vscode/src", frame.slice("out/".length)));
  for (const relative of files) {
    const filename = path.join(root, relative);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, relative === frame ? iframe : relative === "License.txt" ? marker
      : relative === "extensions/references-view/package.json" ? JSON.stringify(browserManifest) : relative);
  }
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ version: source.version }));
  await fs.writeFile(path.join(root, "product.json"), JSON.stringify({ commit: source.commit, version: source.version, ...gallery }));
  const receiptFiles = await productionArtifactFiles(root);
  const receipt = { ...source, layout: "reh-web-production", platform: process.platform, arch: process.arch,
    configurationPatchSHA256: require("./vscode-workbench-configuration.json").patchSHA256,
    draftRecoveryPatchSHA256: require("./vscode-workbench-draft-recovery.json").patchSHA256,
    facadePatchSHA256: production.patchSHA256, facadeModule: production.facadeModule,
    signatureVerificationSHA256: sha256(JSON.stringify(production.signatureVerification)),
    gallerySHA256: sha256(await fs.readFile(path.join(__dirname, "vscode-workbench-gallery.json"))),
    browserExtensionEntries: { ...entries }, browserExtensionEntriesSHA256: sha256(JSON.stringify(entries)),
    files: receiptFiles, artifactSHA256: sha256(JSON.stringify(receiptFiles)) };
  await fs.writeFile(path.join(root, production.receiptFile), JSON.stringify(receipt));
  return root;
}

test("a failed candidate swap restores the verified production runtime without overwriting its candidate", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "minicode-workbench-swap-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const destination = await createArtifact(path.join(root, "runtime"), "previous verified runtime");
  const artifact = await createArtifact(path.join(root, "artifact"), "new runtime candidate");
  const previous = path.join(root, "previous-runtime");
  const candidate = destination + `-candidate-${process.pid}`;
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (path.resolve(from) === path.resolve(candidate) && path.resolve(to) === path.resolve(destination)) {
      const error = new Error("injected candidate rename failure");
      error.code = "EIO";
      throw error;
    }
    return rename(from, to);
  };
  try {
    await assert.rejects(installProductionArtifact(artifact, destination, previous), /injected candidate rename failure/);
  } finally {
    fs.rename = rename;
  }
  assert.equal((await fs.readFile(path.join(destination, "License.txt"))).toString(), "previous verified runtime");
  assert.equal((await fs.readFile(path.join(candidate, "License.txt"))).toString(), "new runtime candidate");
  await assert.rejects(fs.access(previous), { code: "ENOENT" });
  const { resolveProductionVSCodeWorkbenchRuntime } = require("./vscode-workbench-runtime");
  assert.equal(resolveProductionVSCodeWorkbenchRuntime(destination)?.isBuilt, true);
});
