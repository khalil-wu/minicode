"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const source = require("../vscode-workbench-source.json");
const gallery = require("../vscode-workbench-gallery.json");
const configuration = require("../vscode-workbench-configuration.json");
const draftRecovery = require("../vscode-workbench-draft-recovery.json");
const execute = promisify(execFile);
const sha256 = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

async function withLegacyDraftRecoveryPatch(sourceRoot, build) {
  const patch = path.resolve(__dirname, "../patches/vscode-legacy-draft-recovery.patch");
  if (sha256(await fs.readFile(patch)) !== draftRecovery.patchSHA256) throw new Error("VS Code draft recovery patch differs; preserve it and reconcile the pinned source.");
  const originals = new Map();
  for (const [relative, identity] of Object.entries(draftRecovery.sources)) {
    const filename = path.join(sourceRoot, relative);
    let original;
    try { original = await fs.readFile(filename); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (identity.originalSHA256 === null ? original !== undefined : !original || sha256(original) !== identity.originalSHA256) {
      throw new Error("VS Code draft recovery source differs; preserve it and reconcile the pinned source.");
    }
    originals.set(filename, original);
  }
  await execute("git", ["apply", "--check", patch], { cwd: sourceRoot });
  await execute("git", ["apply", patch], { cwd: sourceRoot });
  try { return await build(); }
  finally {
    // Verify the whole known patch before restoring any file. Concurrent work
    // remains untouched if even one source identity changed during its build.
    for (const [relative, identity] of Object.entries(draftRecovery.sources)) {
      if (sha256(await fs.readFile(path.join(sourceRoot, relative))) !== identity.patchedSHA256) {
        throw new Error("VS Code draft recovery source changed during its build; preserve the current source and reconcile it.");
      }
    }
    for (const [filename, original] of originals) {
      if (original === undefined) await fs.unlink(filename);
      else await fs.writeFile(filename, original);
    }
  }
}

async function withWorkbenchConfigurationDefaults(sourceRoot, build) {
  const filename = path.join(sourceRoot, configuration.sourceFile);
  const patch = path.resolve(__dirname, "../patches/vscode-web-configuration-defaults.patch");
  const original = await fs.readFile(filename);
  if (sha256(original) !== configuration.originalSHA256 || sha256(await fs.readFile(patch)) !== configuration.patchSHA256) {
    throw new Error("VS Code configuration source or patch differs; preserve it and reconcile the pinned source.");
  }
  await execute("git", ["apply", "--check", patch], { cwd: sourceRoot });
  await execute("git", ["apply", patch], { cwd: sourceRoot });
  try { return await build(); }
  finally {
    if (sha256(await fs.readFile(filename)) !== configuration.patchedSHA256) {
      throw new Error("VS Code configuration source changed during its build; preserve the current source and reconcile it.");
    }
    await fs.writeFile(filename, original);
  }
}

async function resolveBuildNodeExecutable(sourceRoot, nodeExecutable) {
  if (nodeExecutable !== undefined) {
    if (typeof nodeExecutable !== "string" || !nodeExecutable.trim()) throw new TypeError("An explicit --node path is required.");
    return path.resolve(nodeExecutable);
  }
  // Reuse only the server Node already downloaded by the original node task.
  // Its version is checked below and the original task verifies its download;
  // an absent binary retains the existing explicit-version error path.
  const sourceNode = path.join(sourceRoot, ".build/node", `v${source.nodeVersion}`, `${process.platform}-${process.arch}`, process.platform === "win32" ? "node.exe" : "node");
  try { if ((await fs.stat(sourceNode)).isFile()) return path.resolve(sourceNode); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  return process.execPath;
}

async function prepare({ sourceRoot = path.resolve(__dirname, "../../vendor/vscode"), nodeExecutable } = {}) {
  nodeExecutable = await resolveBuildNodeExecutable(sourceRoot, nodeExecutable);
  const { stdout: head } = await execute("git", ["rev-parse", "HEAD"], { cwd: sourceRoot });
  if (head.trim() !== source.commit) throw new Error(`VS Code source must be pinned to ${source.commit}.`);
  const { stdout: version } = await execute(nodeExecutable, ["--version"]);
  if (version.trim() !== `v${source.nodeVersion}`) throw new Error(`Preparing VS Code requires Node.js ${source.nodeVersion}.`);
  const pkg = JSON.parse(await fs.readFile(path.join(sourceRoot, "package.json"), "utf8"));
  if (pkg.version !== source.version) throw new Error("VS Code source version does not match the pinned manifest.");
  const overridesPath = path.join(sourceRoot, "product.overrides.json");
  try {
    const existing = JSON.parse(await fs.readFile(overridesPath, "utf8"));
    if (JSON.stringify(existing.extensionsGallery) !== JSON.stringify(gallery.extensionsGallery)) {
      throw new Error("Existing VS Code gallery configuration differs; preserve it and reconcile the pinned source configuration.");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await fs.writeFile(overridesPath, JSON.stringify(gallery, null, 2) + "\n", { flag: "wx" });
  }
  const env = { ...process.env, PATH: `${path.dirname(nodeExecutable)}${path.delimiter}${process.env.PATH || ""}` };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const run = args => new Promise((resolve, reject) => {
    const child = spawn(pnpm, ["--pm-on-fail=download", ...args], { cwd: sourceRoot, env, stdio: "inherit", shell: process.platform === "win32" });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error(`Original VS Code build failed with exit ${code}.`)));
  });
  // These are the original source's install/build tasks, without rewritten IDE
  // services or a separate extension registry. The original node task verifies
  // its downloaded server binary against build/checksums/nodejs.txt.
  await withLegacyDraftRecoveryPatch(sourceRoot, () => withWorkbenchConfigurationDefaults(sourceRoot, async () => {
    await run(["install", "--frozen-lockfile"]);
    await run(["run", "build-fast", "--client-only"]);
    await run(["run", "gulp", "transpile-extensions", "compile-extension-media", "node"]);
  }));
  const nodePath = path.join(sourceRoot, ".build/node", `v${source.nodeVersion}`, `${process.platform}-${process.arch}`, process.platform === "win32" ? "node.exe" : "node");
  const receipt = { ...source, platform: process.platform, arch: process.arch,
    nodeSha256: sha256(await fs.readFile(nodePath)), configurationPatchSHA256: configuration.patchSHA256,
    webClientServerSHA256: sha256(await fs.readFile(path.join(sourceRoot, "out/vs/server/node/webClientServer.js"))),
    draftRecoveryPatchSHA256: draftRecovery.patchSHA256,
    draftRecoveryConsumers: Object.fromEntries(await Promise.all(draftRecovery.emittedConsumers.map(async relative =>
      [relative, sha256(await fs.readFile(path.join(sourceRoot, relative)))]))) };
  await fs.writeFile(path.join(sourceRoot, ".build/minicode-workbench-runtime.json"), JSON.stringify(receipt, null, 2) + "\n");
  return receipt;
}

if (require.main === module) {
  const index = process.argv.indexOf("--node");
  prepare({ nodeExecutable: index < 0 ? undefined : process.argv[index + 1] ?? "" }).then(receipt => {
    process.stdout.write(JSON.stringify(receipt, null, 2) + "\n");
  }).catch(error => { process.stderr.write(error.message + "\n"); process.exitCode = 1; });
}

module.exports = { prepare, withWorkbenchConfigurationDefaults, withLegacyDraftRecoveryPatch, resolveBuildNodeExecutable };
