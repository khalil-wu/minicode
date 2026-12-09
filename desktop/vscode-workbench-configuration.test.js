"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const configuration = require("./vscode-workbench-configuration.json");
const { withWorkbenchConfigurationDefaults, withLegacyDraftRecoveryPatch, resolveBuildNodeExecutable } = require("./scripts/prepare-vscode-workbench");
const source = require("./vscode-workbench-source.json");
const draftRecovery = require("./vscode-workbench-draft-recovery.json");
const { resolveVSCodeWorkbenchRuntime } = require("./vscode-workbench-runtime");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "minicode-source-configuration-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", root]);
  const original = await fs.readFile(path.join(__dirname, "../vendor/vscode", configuration.sourceFile));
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

test("the public workbench-default patch is used only for its build and restores the original source bytes", async t => {
  const f = await fixture(t);
  const result = await withWorkbenchConfigurationDefaults(f.root, async () => {
    const bytes = await fs.readFile(f.filename);
    assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), configuration.patchedSHA256);
    assert.match(bytes.toString(), /configurationDefaults: \{ 'workbench.secondarySideBar.defaultVisibility': 'hidden' \}/);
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

async function draftPatchFixture(t) {
  const f = await fixture(t);
  const originals = new Map();
  for (const [relative, identity] of Object.entries(draftRecovery.sources)) {
    if (identity.originalSHA256 === null) continue;
    const original = await fs.readFile(path.join(__dirname, "../vendor/vscode", relative));
    await fs.mkdir(path.dirname(path.join(f.root, relative)), { recursive: true });
    await fs.writeFile(path.join(f.root, relative), original); originals.set(relative, original);
  }
  await fs.writeFile(path.join(f.root, "unrelated-user-draft"), "preserved draft");
  return { ...f, originals };
}

test("the migration patch builds with the original startup and final bulk guards and restores only its exact source bytes", async t => {
  const f = await draftPatchFixture(t);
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
  const f = await draftPatchFixture(t);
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
  const consumers = [...draftRecovery.emittedConsumers, "out/server-main.js", "out/vs/code/browser/workbench/workbench.js", "out/vs/server/node/webClientServer.js", "License.txt"];
  const hashes = {};
  for (const relative of consumers) {
    const value = await fs.readFile(path.join(__dirname, "../vendor/vscode", relative));
    await fs.mkdir(path.dirname(path.join(sourceRoot, relative)), { recursive: true });
    await fs.writeFile(path.join(sourceRoot, relative), value); hashes[relative] = crypto.createHash("sha256").update(value).digest("hex");
  }
  await fs.writeFile(path.join(sourceRoot, "package.json"), JSON.stringify({ version: source.version }));
  const nodeExecutable = path.join(sourceRoot, ".build/node", `v${source.nodeVersion}`, `${process.platform}-${process.arch}`, process.platform === "win32" ? "node.exe" : "node");
  await fs.mkdir(path.dirname(nodeExecutable), { recursive: true }); await fs.writeFile(nodeExecutable, "runtime identity fixture");
  const receiptPath = path.join(sourceRoot, ".build/minicode-workbench-runtime.json");
  const receipt = { ...source, platform: process.platform, arch: process.arch, configurationPatchSHA256: configuration.patchSHA256,
    nodeSha256: crypto.createHash("sha256").update("runtime identity fixture").digest("hex"), webClientServerSHA256: hashes["out/vs/server/node/webClientServer.js"],
    draftRecoveryPatchSHA256: draftRecovery.patchSHA256, draftRecoveryConsumers: Object.fromEntries(draftRecovery.emittedConsumers.map(relative => [relative, hashes[relative]])) };
  await fs.writeFile(receiptPath, JSON.stringify(receipt));
  assert.equal(resolveVSCodeWorkbenchRuntime({ appRoot: root }).migrationReady, true);
  await fs.writeFile(receiptPath, JSON.stringify({ ...receipt, draftRecoveryPatchSHA256: undefined }));
  assert.equal(resolveVSCodeWorkbenchRuntime({ appRoot: root }), null);
  await fs.writeFile(receiptPath, JSON.stringify(receipt));
  await fs.appendFile(path.join(sourceRoot, draftRecovery.emittedConsumers.at(-1)), "\n// changed final bulk admission\n");
  assert.equal(resolveVSCodeWorkbenchRuntime({ appRoot: root }), null);
});
