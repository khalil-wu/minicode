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
const { productionArtifactFiles, installProductionArtifact, withProductionWorkspace, runProductionCommand } = require("./scripts/prepare-vscode-workbench");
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

async function workspaceFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wb-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const temporaryRoot = path.join(root, "shared"), destinationRoot = path.join(root, "runtime");
  await fs.mkdir(temporaryRoot);
  await fs.writeFile(path.join(temporaryRoot, "keep"), "existing data");
  return { root, temporaryRoot, destinationRoot };
}

async function buildFixture(directory, tmp) {
  await fs.writeFile(path.join(tmp, "socket-placeholder"), "");
  await fs.mkdir(path.join(directory, "vscode"));
  await fs.writeFile(path.join(directory, "signature.tgz"), "download fixture");
  await createArtifact(path.join(directory, `vscode-reh-web-${process.platform}-${process.arch}`), "new runtime");
  return { testReceipt: true };
}

test("formal preparation discards only its staging copy and keeps the installed and previous runtimes", async t => {
  const options = await workspaceFixture(t);
  await createArtifact(options.destinationRoot, "previous runtime");
  const result = await withProductionWorkspace(options, buildFixture);
  assert.equal(result.testReceipt, true);
  assert.equal(result.artifact, options.destinationRoot);
  assert.equal(await fs.readFile(path.join(result.artifact, "License.txt"), "utf8"), "new runtime");
  assert.equal(await fs.readFile(path.join(result.previousRoot, "License.txt"), "utf8"), "previous runtime");
  assert.deepEqual(await fs.readdir(options.temporaryRoot), ["keep"]);
});

test("explicit build output keeps the requested artifact and cannot reuse another output", async t => {
  const options = await workspaceFixture(t);
  options.buildRoot = path.join(options.root, "requested");
  const result = await withProductionWorkspace(options, buildFixture);
  assert.deepEqual(await fs.readdir(options.buildRoot), [path.basename(result.artifact)]);
  assert.equal(await fs.readFile(path.join(result.artifact, "License.txt"), "utf8"), "new runtime");
  await assert.rejects(withProductionWorkspace(options, () => assert.fail("existing output reused")), /already exists/);
  assert.deepEqual(await fs.readdir(options.temporaryRoot), ["keep"]);
});

test("a failed partial source copy removes its clone and empty parents without following a link to shared data", async t => {
  const options = await workspaceFixture(t);
  const temporaryRoot = path.join(options.root, "created", "nested");
  await assert.rejects(withProductionWorkspace({ ...options, temporaryRoot }, async directory => {
    await fs.mkdir(path.join(directory, "source-git"));
    await fs.symlink(options.temporaryRoot, path.join(directory, "external"), "junction");
    throw new Error("copy failed");
  }), /copy failed/);
  assert.deepEqual(await fs.readdir(options.root), ["shared"]);
  assert.equal(await fs.readFile(path.join(options.temporaryRoot, "keep"), "utf8"), "existing data");
});

test("failed and cancelled production commands exit before their workspace is removed", async t => {
  const options = await workspaceFixture(t);
  await assert.rejects(withProductionWorkspace(options, directory =>
    runProductionCommand(process.execPath, ["-e", "process.exitCode = 23"], { cwd: directory })), /exit 23/);
  assert.deepEqual(await fs.readdir(options.temporaryRoot), ["keep"]);
  const controller = new AbortController();
  const { signal } = controller;
  let pid;
  await assert.rejects(withProductionWorkspace({ ...options, signal }, async directory => {
    const running = runProductionCommand(process.execPath, ["-e",
      'require("node:fs").writeFileSync("ready", String(process.pid)); setInterval(() => {}, 1000);'], { cwd: directory, signal });
    try {
      for (let i = 0; i < 200 && !pid; i++) {
        try { pid = Number(await fs.readFile(path.join(directory, "ready"), "utf8")); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        if (!pid) await new Promise(resolve => setTimeout(resolve, 25));
      }
    } finally {
      controller.abort(new Error("fixture cancelled"));
      await running;
    }
  }), /fixture cancelled/);
  assert.ok(pid > 1);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.deepEqual(await fs.readdir(options.temporaryRoot), ["keep"]);
});

test("an interrupted swap retains both recovery copies outside the cleaned workspace", async t => {
  const options = await workspaceFixture(t);
  await createArtifact(options.destinationRoot, "old runtime");
  const rename = fs.rename;
  let previous;
  fs.rename = async (from, to) => {
    if (from === options.destinationRoot) previous = to;
    if (to === options.destinationRoot) throw new Error("swap and restore blocked");
    return rename(from, to);
  };
  try {
    await assert.rejects(withProductionWorkspace(options, buildFixture), /previous verified runtime remains/);
  } finally {
    fs.rename = rename;
  }
  assert.deepEqual(await fs.readdir(options.temporaryRoot), ["keep"]);
  assert.equal(await fs.readFile(path.join(previous, "License.txt"), "utf8"), "old runtime");
  const candidate = options.destinationRoot + `-candidate-${process.pid}`;
  assert.equal(await fs.readFile(path.join(candidate, "License.txt"), "utf8"), "new runtime");
});
