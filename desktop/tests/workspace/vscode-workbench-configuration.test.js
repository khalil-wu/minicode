"use strict";
const { desktopRoot } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const configuration = require("../../vscode-workbench-configuration.json");
const { withWorkbenchConfigurationDefaults, withLegacyDraftRecoveryPatch, withWorkbenchFacadeExports, productionArtifactFiles, verifyBrowserExtensionEntrypoints, resolveBuildNodeExecutable, resolveProductionTemporaryRoot } = require("../../scripts/prepare-vscode-workbench");
const source = require("../../vscode-workbench-source.json");
const draftRecovery = require("../../vscode-workbench-draft-recovery.json");
const { resolveVSCodeWorkbenchRuntime, resolveProductionVSCodeWorkbenchRuntime } = require("../../vscode-workbench-runtime");
const production = require("../../vscode-workbench-production.json");
const gallery = require("../../vscode-workbench-gallery.json");
const { WEBVIEW_CONSUMERS } = require("../../vscode-webview-protocol");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "minicode-source-configuration-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", root]);
  const original = await fs.readFile(path.join(desktopRoot, "../vendor/vscode", configuration.sourceFile));
  const filename = path.join(root, configuration.sourceFile);
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, original);
  return { root, filename, original };
}

test("preparation prefers an explicit Node, then the original downloaded server Node, retaining version validation fallback", async t => {
  const f = await fixture(t);
  assert.equal(await resolveBuildNodeExecutable(f.root), process.execPath);
  const sourceNode = path.join(f.root, ".build/node", `v${source.nodeVersion}`, `${process.platform}-${process.arch}`, process.platform === "win32" ? "node.exe" : "node");
  await fs.mkdir(path.dirname(sourceNode), { recursive: true });
  await fs.writeFile(sourceNode, "original node-task fixture");
  assert.equal(await resolveBuildNodeExecutable(f.root), sourceNode);
  assert.equal(await resolveBuildNodeExecutable(f.root, "./explicit-source-node"), path.resolve("./explicit-source-node"));
  await assert.rejects(resolveBuildNodeExecutable(f.root, ""), /explicit --node/);
});

test("formal build temporaries use the main project volume outside its checkout and preserve an explicit override", async t => {
  const f = await fixture(t);
  execFileSync("git", ["add", configuration.sourceFile], { cwd: f.root });
  execFileSync("git", ["-c", "user.name=MiniCode fixture", "-c", "user.email=fixture@localhost", "commit", "--quiet", "-m", "original temporary-root fixture"], { cwd: f.root });
  const linked = path.join(f.root, "long-linked-checkout", "MiniCode");
  execFileSync("git", ["worktree", "add", "--quiet", "--detach", linked], { cwd: f.root });
  const main = await fs.realpath(f.root);
  assert.equal(await resolveProductionTemporaryRoot(undefined, linked), path.join(path.dirname(main), `${path.basename(main)}-worktrees`, ".minicode-runtime", "wb"));
  assert.equal(await resolveProductionTemporaryRoot(path.join(f.root, "explicit-tmp"), linked), path.join(f.root, "explicit-tmp"));
  await assert.rejects(resolveProductionTemporaryRoot("", linked), /explicit --tmp-root/);
});

test("the public workbench-default patch is used only for its build and restores the original source bytes", async t => {
  const f = await fixture(t);
  const result = await withWorkbenchConfigurationDefaults(f.root, async () => {
    const bytes = await fs.readFile(f.filename);
    assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), configuration.patchedSHA256);
    assert.match(bytes.toString(), /configurationDefaults: \{\s*'workbench.secondarySideBar.defaultVisibility': 'hidden',/);
    return "built";
  });
  assert.equal(result, "built");
  assert.deepEqual(await fs.readFile(f.filename), f.original);
});

test("a failed source build restores only its known patch while preserving the original build error", async t => {
  const f = await fixture(t);
  await assert.rejects(withWorkbenchConfigurationDefaults(f.root, async () => { throw new Error("source build failed"); }), /source build failed/);
  assert.deepEqual(await fs.readFile(f.filename), f.original);
});

test("pre-existing and concurrently changed source files are retained instead of overwritten by preparation", async t => {
  const f = await fixture(t), changed = Buffer.concat([f.original, Buffer.from("\n// retained local draft\n")]);
  await fs.writeFile(f.filename, changed);
  let entered = false;
  await assert.rejects(withWorkbenchConfigurationDefaults(f.root, async () => { entered = true; }), /preserve it/);
  assert.equal(entered, false);
  assert.deepEqual(await fs.readFile(f.filename), changed);
  await fs.writeFile(f.filename, f.original);
  await assert.rejects(withWorkbenchConfigurationDefaults(f.root, async () => { await fs.writeFile(f.filename, changed); }), /preserve the current source/);
  assert.deepEqual(await fs.readFile(f.filename), changed);
});

async function patchFixture(t, sources = draftRecovery.sources) {
  const f = await fixture(t);
  const originals = new Map();
  for (const [relative, identity] of Object.entries(sources)) {
    if (identity.originalSHA256 === null) continue;
    const original = await fs.readFile(path.join(desktopRoot, "../vendor/vscode", relative));
    await fs.mkdir(path.dirname(path.join(f.root, relative)), { recursive: true });
    await fs.writeFile(path.join(f.root, relative), original); originals.set(relative, original);
  }
  await fs.writeFile(path.join(f.root, "unrelated-user-draft"), "preserved draft");
  return { ...f, originals };
}

test("the original lifecycle preflight reuses finalVeto without unloading or flushing the still-live source", async t => {
  const f = await patchFixture(t);
  await withLegacyDraftRecoveryPatch(f.root, async () => {
    const text = await fs.readFile(path.join(f.root, "src/vs/workbench/services/lifecycle/browser/lifecycleService.ts"), "utf8");
    const start = text.indexOf("\tprivate doShutdown(");
    const end = text.indexOf("\n\tprivate onUnload():", start);
    assert.ok(start >= 0 && end > start);
    const typescript = require(require.resolve("typescript", { paths: [path.join(desktopRoot, "../frontend")] }));
    const code = typescript.transpileModule(`class LifecycleProbe { ${text.slice(start, end)} }\nmodule.exports = LifecycleProbe;`, {
      compilerOptions: { target: typescript.ScriptTarget.ES2022, module: typescript.ModuleKind.CommonJS },
    }).outputText;
    const box = { exports: {} };
    require("node:vm").runInNewContext(code, { module: box, ShutdownReason: { QUIT: 1 }, WillSaveStateReason: { SHUTDOWN: 1 } });
    const lifecycle = new box.exports();
    let pendingBackup = true, flushed = 0, unloaded = 0, vetoed = 0;
    lifecycle.logService = { error() {}, info() {} };
    lifecycle.storageService = { flush() { flushed += 1; } };
    lifecycle.onUnload = () => { unloaded += 1; };
    lifecycle._onBeforeShutdown = { fire(event) { event.finalVeto(() => pendingBackup, "veto.backups"); } };
    assert.equal(lifecycle.hasShutdownVeto(), true);
    assert.equal(unloaded, 0);
    assert.equal(flushed, 0);
    lifecycle.doShutdown(() => { vetoed += 1; });
    assert.equal(vetoed, 1);
    assert.equal(unloaded, 0);
    pendingBackup = false;
    assert.equal(lifecycle.hasShutdownVeto(), false);
    assert.equal(unloaded, 0);
    assert.equal(flushed, 1);
    lifecycle.doShutdown(() => { vetoed += 1; });
    assert.equal(unloaded, 1);
    assert.equal(vetoed, 1);
    pendingBackup = true;
    lifecycle.doShutdown();
    assert.equal(unloaded, 2, "the original explicit shutdown retains its disabled-veto path");
  });
});

test("the migration patch builds with the original startup and final bulk guards and restores only its exact source bytes", async t => {
  const f = await patchFixture(t);
  const result = await withLegacyDraftRecoveryPatch(f.root, async () => {
    for (const [relative, identity] of Object.entries(draftRecovery.sources)) {
      assert.equal(crypto.createHash("sha256").update(await fs.readFile(path.join(f.root, relative))).digest("hex"), identity.patchedSHA256);
    }
    return "original build";
  });
  assert.equal(result, "original build");
  for (const [relative, original] of f.originals) assert.deepEqual(await fs.readFile(path.join(f.root, relative)), original);
  const added = Object.entries(draftRecovery.sources).find(([, identity]) => identity.originalSHA256 === null)[0];
  await assert.rejects(fs.stat(path.join(f.root, added)), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(f.root, "unrelated-user-draft"), "utf8"), "preserved draft");
});

test("failed builds restore the known migration patch and a concurrent source edit preserves the entire patch for review", async t => {
  const f = await patchFixture(t);
  await assert.rejects(withLegacyDraftRecoveryPatch(f.root, async () => { throw new Error("original compile failed"); }), /original compile failed/);
  for (const [relative, original] of f.originals) assert.deepEqual(await fs.readFile(path.join(f.root, relative)), original);
  const changed = [...f.originals.keys()][0];
  await assert.rejects(withLegacyDraftRecoveryPatch(f.root, async () => {
    await fs.appendFile(path.join(f.root, changed), "\n// concurrent original source work\n");
  }), /preserve the current source/);
  assert.match(await fs.readFile(path.join(f.root, changed), "utf8"), /concurrent original source work/);
  for (const [relative, identity] of Object.entries(draftRecovery.sources)) {
    if (relative !== changed) assert.equal(crypto.createHash("sha256").update(await fs.readFile(path.join(f.root, relative))).digest("hex"), identity.patchedSHA256);
  }
});

test("runtime admission requires the migration patch identity and every actual emitted original consumer", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "minicode-source-runtime-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "vendor/vscode");
  const consumers = [...WEBVIEW_CONSUMERS, ...draftRecovery.emittedConsumers, "out/server-main.js", "out/vs/code/browser/workbench/workbench.js", "out/vs/server/node/webClientServer.js", "License.txt"];
  const hashes = {};
  for (const relative of consumers) {
    const sourcePath = path.join(desktopRoot, "../vendor/vscode", relative);
    let value;
    try {
      value = await fs.readFile(sourcePath);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      if (relative === "License.txt") {
        value = await fs.readFile(path.join(desktopRoot, "../vendor/vscode", "LICENSE.txt"));
      } else {
        value = Buffer.from(`// emitted consumer fixture: ${relative}\n`, "utf8");
      }
    }
    await fs.mkdir(path.dirname(path.join(sourceRoot, relative)), { recursive: true });
    await fs.writeFile(path.join(sourceRoot, relative), value); hashes[relative] = crypto.createHash("sha256").update(value).digest("hex");
  }
  await fs.writeFile(path.join(sourceRoot, "package.json"), JSON.stringify({ version: source.version }));
  const nodeExecutable = path.join(sourceRoot, ".build/node", `v${source.nodeVersion}`, `${process.platform}-${process.arch}`, process.platform === "win32" ? "node.exe" : "node");
  await fs.mkdir(path.dirname(nodeExecutable), { recursive: true }); await fs.writeFile(nodeExecutable, "runtime identity fixture");
  const receiptPath = path.join(sourceRoot, ".build/minicode-workbench-runtime.json");
  const receipt = { ...source, platform: process.platform, arch: process.arch, configurationPatchSHA256: configuration.patchSHA256,
    nodeSha256: crypto.createHash("sha256").update("runtime identity fixture").digest("hex"), webClientServerSHA256: hashes["out/vs/server/node/webClientServer.js"],
    webviewConsumers: Object.fromEntries(WEBVIEW_CONSUMERS.map(relative => [relative, hashes[relative]])),
    draftRecoveryPatchSHA256: draftRecovery.patchSHA256, draftRecoveryConsumers: Object.fromEntries(draftRecovery.emittedConsumers.map(relative => [relative, hashes[relative]])) };
  await fs.writeFile(receiptPath, JSON.stringify(receipt));
  assert.equal(resolveVSCodeWorkbenchRuntime({ appRoot: root }).migrationReady, true);
  await fs.writeFile(receiptPath, JSON.stringify({ ...receipt, draftRecoveryPatchSHA256: undefined }));
  assert.equal(resolveVSCodeWorkbenchRuntime({ appRoot: root }), null);
  await fs.writeFile(receiptPath, JSON.stringify(receipt));
  await fs.appendFile(path.join(sourceRoot, draftRecovery.emittedConsumers.at(-1)), "\n// changed final bulk admission\n");
  assert.equal(resolveVSCodeWorkbenchRuntime({ appRoot: root }), null);
});

const layoutSource = "src/vs/workbench/browser/layout.ts";
const workbenchSource = "src/vs/code/browser/workbench/workbench.ts";

test("the production grid leaves native Mac controls in the title row and retains the original web and WCO orders", async t => {
  const f = await patchFixture(t, production.sources);
  await withWorkbenchFacadeExports(f.root, async () => {
    const layout = await fs.readFile(path.join(f.root, layoutSource), "utf8");
    const body = /private shouldShowBannerFirst\(\): boolean \{([^}]+)\}/.exec(layout)?.[1];
    assert.ok(layout.includes("import { onDidChangeFullscreen, isFullscreen, isWCOEnabled, isElectron } from '../../base/browser/browser.js';"));
    assert.ok(body);
    const bannerFirst = require("node:vm").runInNewContext(`(isWeb, isMacintosh, isElectron, isWCOEnabled) => {${body}}`);
    for (const mac of [true, false]) {
      for (const electron of [true, false]) {
        assert.equal(bannerFirst(true, mac, electron, () => false), !(mac && electron));
        assert.equal(bannerFirst(true, mac, electron, () => true), false);
        assert.equal(bannerFirst(false, mac, electron, () => false), false);
      }
    }
  });
  for (const [relative, bytes] of f.originals) assert.deepEqual(await fs.readFile(path.join(f.root, relative)), bytes);
});

test("the original bundle exports its existing live facade and preserves both sources on a failed build", async t => {
  const f = await patchFixture(t, production.sources), filename = path.join(f.root, workbenchSource);
  await assert.rejects(withWorkbenchFacadeExports(f.root, async () => {
    for (const [relative, identity] of Object.entries(production.sources)) {
      const bytes = await fs.readFile(path.join(f.root, relative));
      assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), identity.patchedSHA256);
    }
    assert.match(await fs.readFile(filename, "utf8"), /export \{ commands, env \} from '\.\.\/\.\.\/\.\.\/workbench\/workbench\.web\.main\.internal\.js'/);
    throw new Error("original bundle failed");
  }), /original bundle failed/);
  for (const [relative, bytes] of f.originals) assert.deepEqual(await fs.readFile(path.join(f.root, relative)), bytes);
  await assert.rejects(withWorkbenchFacadeExports(f.root, async () => { await fs.appendFile(filename, "\n// preserved concurrent source\n"); }), /preserve the current source/);
  assert.match(await fs.readFile(filename, "utf8"), /preserved concurrent source/);
  const layout = await fs.readFile(path.join(f.root, layoutSource));
  assert.equal(crypto.createHash("sha256").update(layout).digest("hex"), production.sources[layoutSource].patchedSHA256);
});

test("a local layout edit prevents patching either workbench source", async t => {
  const f = await patchFixture(t, production.sources);
  const layout = path.join(f.root, layoutSource);
  await fs.appendFile(layout, "\n// keep local layout\n");
  await assert.rejects(withWorkbenchFacadeExports(f.root, () => assert.fail("unexpected build")), /preserve it/);
  assert.match(await fs.readFile(layout, "utf8"), /keep local layout/);
  assert.deepEqual(await fs.readFile(path.join(f.root, workbenchSource)), f.originals.get(workbenchSource));
});

test("the formal artifact preserves its full physical dependency closure, blocks corruption and never downgrades a present artifact", async t => {
  const f = await fixture(t), root = path.join(f.root, "desktop/.tmp/vscode-workbench-production");
  const nodeFile = process.platform === "win32" ? "node.exe" : "node";
  const required = [...WEBVIEW_CONSUMERS, nodeFile, "out/server-main.js", "out/bootstrap-fork.js", production.facadeModule,
    "out/vs/code/browser/workbench/workbench.html", "out/nls.messages.js", "out/vs/code/browser/workbench/workbench.css", "out/vs/workbench/api/node/extensionHostProcess.js",
    "out/vs/workbench/api/worker/extensionHostWorkerMain.js", "out/vs/workbench/services/extensions/worker/webWorkerExtensionHostIframe.html",
    "License.txt", "ThirdPartyNotices.txt", "node_modules/real-production-dependency/index.js", "extensions/git/dist/main.js",
    "extensions/references-view/package.json", "extensions/references-view/dist/browser/extension.js"];
  const browserEntries = { "vscode.references-view": "extensions/references-view/dist/browser/extension.js" };
  const verifier = `node_modules/${production.signatureVerification.packageName}`;
  required.push(`${verifier}/package.json`, `${verifier}/${production.signatureVerification.consumer}`,
    `${verifier}/bin/vsce-sign${process.platform === "win32" ? ".exe" : ""}`, `${verifier}/LICENSE.txt`);
  for (const relative of required) { await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true }); await fs.writeFile(path.join(root, relative), "original task output: " + relative); }
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ version: source.version }));
  await fs.writeFile(path.join(root, "product.json"), JSON.stringify({ commit: source.commit, version: source.version, ...gallery }));
  await fs.writeFile(path.join(root, "extensions/references-view/package.json"), JSON.stringify({ publisher: "vscode", name: "references-view", browser: "dist/browser/extension.js" }));
  const files = await productionArtifactFiles(root);
  const receipt = { ...source, layout: "reh-web-production", platform: process.platform, arch: process.arch,
    configurationPatchSHA256: configuration.patchSHA256, draftRecoveryPatchSHA256: draftRecovery.patchSHA256,
    facadePatchSHA256: production.patchSHA256, facadeModule: production.facadeModule,
    signatureVerificationSHA256: crypto.createHash("sha256").update(JSON.stringify(production.signatureVerification)).digest("hex"),
    gallerySHA256: crypto.createHash("sha256").update(await fs.readFile(path.join(desktopRoot, "vscode-workbench-gallery.json"))).digest("hex"),
    browserExtensionEntries: browserEntries,
    browserExtensionEntriesSHA256: crypto.createHash("sha256").update(JSON.stringify(browserEntries)).digest("hex"), files,
    artifactSHA256: crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex") };
  await fs.writeFile(path.join(root, production.receiptFile), JSON.stringify(receipt));
  assert.equal(resolveVSCodeWorkbenchRuntime({ appRoot: f.root }).isBuilt, true);
  assert.equal(resolveProductionVSCodeWorkbenchRuntime(root).facadeModule, production.facadeModule);
  assert.equal(resolveProductionVSCodeWorkbenchRuntime(root, { arch: "incorrect-arch" }), null);
  const webview = path.join(root, WEBVIEW_CONSUMERS[0]), webviewBytes = await fs.readFile(webview);
  await fs.writeFile(webview, "different shell handshake");
  assert.equal(resolveVSCodeWorkbenchRuntime({ appRoot: f.root }), null);
  await fs.writeFile(webview, webviewBytes);
  const signatureConsumer = path.join(root, verifier, production.signatureVerification.consumer), signatureBytes = await fs.readFile(signatureConsumer);
  await fs.unlink(signatureConsumer);
  assert.equal(resolveVSCodeWorkbenchRuntime({ appRoot: f.root }), null);
  await fs.writeFile(signatureConsumer, "changed signature consumer");
  assert.equal(resolveVSCodeWorkbenchRuntime({ appRoot: f.root }), null);
  await fs.writeFile(signatureConsumer, signatureBytes);
  const dependency = path.join(root, "node_modules/real-production-dependency/index.js"), original = await fs.readFile(dependency);
  await fs.appendFile(dependency, "changed dependency");
  assert.equal(resolveProductionVSCodeWorkbenchRuntime(root), null);
  // Runtime keeps the original necessary-consumer pins; full dependency content
  // verification belongs to preparation/install/package admission.
  assert.equal(resolveVSCodeWorkbenchRuntime({ appRoot: f.root }).isBuilt, true);
  await fs.writeFile(dependency, original);
  const consumer = path.join(root, production.facadeModule), consumerBytes = await fs.readFile(consumer);
  await fs.appendFile(consumer, "changed actual recovery consumer");
  assert.equal(resolveVSCodeWorkbenchRuntime({ appRoot: f.root }), null);
  await fs.writeFile(consumer, consumerBytes);
  await fs.rename(consumer, consumer + ".preserved");
  await fs.symlink(consumer + ".preserved", consumer);
  assert.equal(resolveVSCodeWorkbenchRuntime({ appRoot: f.root }), null);
  await fs.unlink(consumer); await fs.rename(consumer + ".preserved", consumer);
  await fs.writeFile(path.join(root, "unexpected-file"), "not in the original closure");
  assert.equal(resolveProductionVSCodeWorkbenchRuntime(root), null);
  await fs.unlink(path.join(root, "unexpected-file"));
  await fs.unlink(dependency); await fs.symlink(path.join(f.root, "unrelated"), dependency);
  assert.equal(resolveProductionVSCodeWorkbenchRuntime(root), null);
});

test("formal preparation rejects a web extension whose declared browser consumer was never built", async t => {
  const f = await fixture(t), root = path.join(f.root, "formal"), extension = path.join(root, "extensions", "typescript-language-features");
  await fs.mkdir(path.join(extension, "dist"), { recursive: true });
  await fs.writeFile(path.join(extension, "package.json"), JSON.stringify({ publisher: "vscode", name: "typescript-language-features", main: "./dist/extension", browser: "./dist/browser/extension" }));
  await fs.writeFile(path.join(extension, "dist/extension.js"), "original node extension");
  await assert.rejects(verifyBrowserExtensionEntrypoints(root), /Original web extension entry is missing/);
  await fs.mkdir(path.join(extension, "dist/browser"));
  await fs.writeFile(path.join(extension, "dist/browser/extension.js"), "original browser extension");
  assert.deepEqual(await verifyBrowserExtensionEntrypoints(root), { "vscode.typescript-language-features": "extensions/typescript-language-features/dist/browser/extension.js" });
});
