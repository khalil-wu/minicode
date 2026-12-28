"use strict";
const { desktopRoot } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const production = require("../../vscode-workbench-production.json");
const source = require("../../vscode-workbench-source.json");
const gallery = require("../../vscode-workbench-gallery.json");
const { productionArtifactFiles, installProductionArtifact, withProductionWorkspace, runProductionCommand } = require("../../scripts/prepare-vscode-workbench");
const { WEBVIEW_CONSUMERS } = require("../../vscode-webview-protocol");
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
  const iframe = await fs.readFile(path.join(desktopRoot, "../vendor/vscode/src", frame.slice("out/".length)));
  for (const relative of files) {
    const filename = path.join(root, relative);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, relative === frame ? iframe : relative === "License.txt" ? marker
      : relative === "extensions/references-view/package.json" ? JSON.stringify(browserManifest) : relative);
  }
  if (process.platform !== "win32") {
    await fs.chmod(path.join(root, "node"), 0o755);
    await fs.chmod(path.join(root, verifier, "bin/vsce-sign"), 0o755);
  }
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ version: source.version }));
  await fs.writeFile(path.join(root, "product.json"), JSON.stringify({ commit: source.commit, version: source.version, ...gallery }));
  const receiptFiles = await productionArtifactFiles(root);
  const receipt = { ...source, layout: "reh-web-production", platform: process.platform, arch: process.arch,
    configurationPatchSHA256: require("../../vscode-workbench-configuration.json").patchSHA256,
    draftRecoveryPatchSHA256: require("../../vscode-workbench-draft-recovery.json").patchSHA256,
    facadePatchSHA256: production.patchSHA256, facadeModule: production.facadeModule,
    signatureVerificationSHA256: sha256(JSON.stringify(production.signatureVerification)),
    gallerySHA256: sha256(await fs.readFile(path.join(desktopRoot, "vscode-workbench-gallery.json"))),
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
  const { resolveProductionVSCodeWorkbenchRuntime } = require("../../vscode-workbench-runtime");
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

test("repeated installs validate the full runtime and ignore only build timing, retaining explicit output", async t => {
  const options = await workspaceFixture(t);
  const { root, destinationRoot } = options;
  const receiptPath = path.join(destinationRoot, production.receiptFile);
  let elapsedMs = 0;
  const build = async (directory, tmp) => {
    const result = await buildFixture(directory, tmp);
    const pathname = path.join(directory, `vscode-reh-web-${process.platform}-${process.arch}`, production.receiptFile);
    const receipt = JSON.parse(await fs.readFile(pathname));
    await fs.writeFile(pathname, JSON.stringify({ ...receipt, elapsedMs: ++elapsedMs }));
    return result;
  };
  await withProductionWorkspace(options, build);
  const installed = await fs.lstat(destinationRoot);
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await withProductionWorkspace(options, build);
    assert.equal(result.previousRoot, undefined);
    assert.equal((await fs.lstat(destinationRoot)).ino, installed.ino);
  }
  assert.deepEqual((await fs.readdir(root)).sort(), ["runtime", "shared"]);
  const explicit = await withProductionWorkspace({ ...options, buildRoot: path.join(root, "output") }, build);
  assert.equal(explicit.previousRoot, undefined);
  assert.equal(JSON.parse(await fs.readFile(path.join(explicit.artifact, production.receiptFile))).elapsedMs, 5);
  assert.equal(JSON.parse(await fs.readFile(receiptPath)).elapsedMs, 1);
  assert.deepEqual(await fs.readdir(options.temporaryRoot), ["keep"]);
});

test("equal file digests alone cannot hide a changed receipt or executable permission", async t => {
  const { root, destinationRoot } = await workspaceFixture(t);
  const artifact = await createArtifact(path.join(root, "artifact"), "same");
  await createArtifact(destinationRoot, "same");
  const filename = path.join(destinationRoot, production.receiptFile);
  await fs.writeFile(filename, JSON.stringify({ ...JSON.parse(await fs.readFile(filename)), task: "different build" }));
  const previous = path.join(root, "previous");
  assert.equal(await installProductionArtifact(artifact, destinationRoot, previous), previous);
  assert.equal(JSON.parse(await fs.readFile(path.join(previous, production.receiptFile))).task, "different build");
  if (process.platform !== "win32") {
    await fs.chmod(path.join(destinationRoot, "node"), 0o644);
    const preserved = path.join(root, "non-executable");
    assert.equal(await installProductionArtifact(artifact, destinationRoot, preserved), preserved);
    assert.equal((await fs.stat(path.join(preserved, "node"))).mode & 0o111, 0);
    assert.equal((await fs.stat(path.join(destinationRoot, "node"))).mode & 0o111, 0o111);
    await fs.chmod(path.join(artifact, "node"), 0o644);
    await assert.rejects(installProductionArtifact(artifact, destinationRoot, path.join(root, "recovery")), { code: "EACCES" });
    await assert.rejects(fs.lstat(destinationRoot + `-candidate-${process.pid}`), { code: "ENOENT" });
  }
});

test("known installation conflicts and dangling links never create a candidate or replace existing data", async t => {
  const { root, destinationRoot } = await workspaceFixture(t);
  const artifact = await createArtifact(path.join(root, "artifact"), "new");
  const previous = path.join(root, "previous");
  const candidate = destinationRoot + `-candidate-${process.pid}`;
  const install = () => installProductionArtifact(artifact, destinationRoot, previous);
  const missing = path.join(root, "missing");
  await fs.symlink(missing, destinationRoot, "junction");
  await assert.rejects(install, /Existing Code runtime/);
  assert.equal(await fs.readlink(destinationRoot), missing);
  await assert.rejects(fs.lstat(candidate), { code: "ENOENT" });
  await fs.unlink(destinationRoot);
  await createArtifact(destinationRoot, "old");
  await fs.mkdir(previous);
  await assert.rejects(install, /recovery path already exists/);
  await assert.rejects(fs.lstat(candidate), { code: "ENOENT" });
  await fs.rmdir(previous);
  await fs.symlink(missing, previous, "junction");
  await assert.rejects(install, /recovery path already exists/);
  await assert.rejects(fs.lstat(candidate), { code: "ENOENT" });
  await fs.unlink(previous);
  await fs.symlink(missing, candidate, "junction");
  await assert.rejects(install, /candidate differs/);
  assert.equal(await fs.readlink(candidate), missing);
  await fs.unlink(candidate);
  await fs.writeFile(path.join(destinationRoot, "License.txt"), "unrecorded change");
  await assert.rejects(install, /Existing Code runtime/);
  await assert.rejects(fs.lstat(candidate), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(destinationRoot, "License.txt"), "utf8"), "unrecorded change");
});

test("preparation refuses redirected temporary parents and preserves a replacement empty parent", async t => {
  const options = await workspaceFixture(t);
  const link = path.join(options.root, "redirect");
  await fs.symlink(options.temporaryRoot, link, "junction");
  await assert.rejects(withProductionWorkspace({ ...options, temporaryRoot: path.join(link, "new") },
    () => assert.fail("wrote through a redirected temporary parent")), /project volume/);
  assert.deepEqual(await fs.readdir(options.temporaryRoot), ["keep"]);
  const temporaryRoot = path.join(options.root, "created");
  await assert.rejects(withProductionWorkspace({ ...options, temporaryRoot }, async () => {
    await fs.rename(temporaryRoot, path.join(options.root, "moved"));
    await fs.mkdir(temporaryRoot);
    throw new Error("parent replaced");
  }), /changed during the build/);
  assert.deepEqual(await fs.readdir(temporaryRoot), []);
});
