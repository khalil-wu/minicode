"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const configuration = require("./vscode-workbench-configuration.json");
const { withWorkbenchConfigurationDefaults, resolveBuildNodeExecutable } = require("./scripts/prepare-vscode-workbench");
const source = require("./vscode-workbench-source.json");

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
