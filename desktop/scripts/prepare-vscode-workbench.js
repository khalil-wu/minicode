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
const production = require("../vscode-workbench-production.json");
const { WEBVIEW_CONSUMERS } = require("../vscode-webview-protocol");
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

async function withWorkbenchFacadeExports(sourceRoot, build) {
  const patch = path.resolve(__dirname, "../patches/vscode-workbench-facade-exports.patch");
  const patchBytes = await fs.readFile(patch);
  const originals = new Map();
  const facadeSource = production.sources?.[production.sourceFile];
  if (!facadeSource || facadeSource.originalSHA256 !== production.originalSHA256
    || facadeSource.patchedSHA256 !== production.patchedSHA256
    || sha256(patchBytes) !== production.patchSHA256) {
    throw new Error("VS Code workbench facade patch differs; preserve it and reconcile the pinned source.");
  }
  for (const [relative, identity] of Object.entries(production.sources)) {
    const filename = path.join(sourceRoot, relative), original = await fs.readFile(filename);
    if (sha256(original) !== identity.originalSHA256) {
      throw new Error("VS Code workbench facade source differs; preserve it and reconcile the pinned source.");
    }
    originals.set(filename, original);
  }
  await execute("git", ["apply", "--check", patch], { cwd: sourceRoot });
  await execute("git", ["apply", patch], { cwd: sourceRoot });
  try { return await build(); }
  finally {
    // Verify every source hunk before restoring any file. Concurrent work in
    // any patched file remains intact for review rather than being overwritten.
    for (const [relative, identity] of Object.entries(production.sources)) {
      if (sha256(await fs.readFile(path.join(sourceRoot, relative))) !== identity.patchedSHA256) {
        throw new Error("VS Code workbench facade source changed during its build; preserve the current source and reconcile it.");
      }
    }
    for (const [filename, original] of originals) await fs.writeFile(filename, original);
  }
}

async function productionArtifactFiles(root) {
  const files = {};
  async function visit(relative) {
    const filename = path.join(root, relative);
    const stat = await fs.lstat(filename);
    if (stat.isSymbolicLink()) throw new Error("The original packaged Code dependency closure contains an unresolved symbolic link.");
    if (stat.isDirectory()) {
      for (const name of (await fs.readdir(filename)).sort()) await visit(path.posix.join(relative, name));
    } else if (stat.isFile()) {
      if (relative !== production.receiptFile) files[relative] = sha256(await fs.readFile(filename));
    } else throw new Error("The original packaged Code dependency closure contains an unsupported entry.");
  }
  for (const name of (await fs.readdir(root)).sort()) await visit(name);
  return files;
}

async function verifyBrowserExtensionEntrypoints(root) {
  const entries = {};
  for (const name of (await fs.readdir(path.join(root, "extensions"))).sort()) {
    const extensionRoot = path.join(root, "extensions", name);
    let manifest;
    try { manifest = JSON.parse(await fs.readFile(path.join(extensionRoot, "package.json"), "utf8")); }
    catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") continue; throw error; }
    if (typeof manifest.browser !== "string") continue;
    const entry = path.resolve(extensionRoot, manifest.browser);
    if (!entry.startsWith(extensionRoot + path.sep)) throw new Error("Original web extension entry escapes its package.");
    let emitted;
    for (const candidate of [entry, entry + ".js"]) {
      try { if ((await fs.lstat(candidate)).isFile()) { emitted = candidate; break; } }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    if (!emitted) throw new Error(`Original web extension entry is missing: ${name}/${manifest.browser}`);
    entries[`${manifest.publisher}.${manifest.name}`] = path.relative(root, emitted).split(path.sep).join("/");
  }
  return entries;
}

async function prepareSignatureVerification(snapshot, node, env, buildRoot, signal) {
  const pin = production.signatureVerification;
  const lock = await fs.readFile(path.join(snapshot, pin.lockfile));
  if (sha256(lock) !== pin.lockfileSHA256) throw new Error("Original signature dependency lockfile differs.");
  // Read the pinned lock with the original pnpm parser. The original distro
  // dependency consumer, not a separate server dependency loader, packages it.
  const { stdout } = await execute(node, ["--input-type=module", "-e",
    "import fs from 'node:fs'; import {parsePnpmLockfile} from './build/lib/pnpmLock.ts'; console.log(JSON.stringify(parsePnpmLockfile(fs.readFileSync(process.argv[1], 'utf8'))));", pin.lockfile], { cwd: snapshot, env });
  const parsed = JSON.parse(stdout), key = `${pin.packageName}@${pin.version}`;
  const nativeName = `${pin.packageName}-${process.platform}-${process.arch}`;
  const nativeVersion = parsed.snapshots[key]?.optionalDependencies?.[nativeName];
  if (!nativeVersion) throw new Error("Original signature verifier does not support this platform.");
  const packages = [[pin.packageName, pin.version], [nativeName, nativeVersion]];
  const distro = path.join(snapshot, ".build/distro/npm/remote");
  await fs.mkdir(distro, { recursive: true });
  // The platform package feeds the original postinstall. The installed VS Code
  // layout retains the wrapper with its bin, not a duplicate native package.
  await fs.writeFile(path.join(distro, "package.json"), JSON.stringify({ dependencies: { [pin.packageName]: pin.version } }, null, 2) + "\n", { flag: "wx" });
  const tar = require(require.resolve("tar", { paths: [snapshot] }));
  const receipts = {};
  for (const [name, version] of packages) {
    const integrity = parsed.packages[`${name}@${version}`]?.resolution?.integrity;
    if (!/^sha512-[A-Za-z0-9+/]+=*$/.test(integrity || "")) throw new Error("Original signature package integrity is missing.");
    const url = `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`Original signature package download failed: ${response.status}`);
    const archive = Buffer.from(await response.arrayBuffer());
    if (`sha512-${crypto.createHash("sha512").update(archive).digest("base64")}` !== integrity) throw new Error("Original signature package integrity differs.");
    const archivePath = path.join(buildRoot, `${name.split("/").at(-1)}-${version}.tgz`);
    await fs.writeFile(archivePath, archive, { flag: "wx" });
    await tar.t({ file: archivePath, onReadEntry(entry) {
      if (!entry.path.startsWith("package/") || entry.path.split("/").includes("..") || !["File", "Directory"].includes(entry.type)) {
        throw new Error("Original signature package has an unsupported archive entry.");
      }
    } });
    const destination = path.join(distro, "node_modules", name);
    await fs.mkdir(destination, { recursive: true });
    await tar.x({ file: archivePath, cwd: destination, strip: 1 });
    const manifest = JSON.parse(await fs.readFile(path.join(destination, "package.json"), "utf8"));
    if (manifest.name !== name || manifest.version !== version) throw new Error("Original signature package identity differs.");
    receipts[name] = { version, integrity, url };
  }
  const wrapper = path.join(distro, "node_modules", pin.packageName);
  if (sha256(await fs.readFile(path.join(wrapper, pin.consumer))) !== pin.consumerSHA256) throw new Error("Original signature verifier consumer differs.");
  // The original postinstall resolves its already verified native optional
  // dependency and copies the executable to the original wrapper's bin path.
  await execute(node, [path.join(wrapper, "src/postinstall.js")], { cwd: wrapper, env: { ...env, npm_config_arch: process.arch } });
  const binary = `bin/vsce-sign${process.platform === "win32" ? ".exe" : ""}`;
  const nativeBinary = await fs.readFile(path.join(distro, "node_modules", nativeName, binary));
  if (!(await fs.readFile(path.join(wrapper, binary))).equals(nativeBinary)) throw new Error("Original signature postinstall did not retain the verified executable.");
  await execute(node, ["build/azure-pipelines/distro/mixin-npm.ts"], { cwd: snapshot, env });
  return { packages: receipts, binarySHA256: sha256(nativeBinary) };
}

async function copyBuildDirectory(from, to) {
  // A new isolated directory receives the original source or packaged layout.
  // Darwin's copy-on-write copies do not share mutable directory entries.
  if (process.platform === "darwin") await execute("cp", ["-cR", from, to]);
  else await fs.cp(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
}

async function installProductionArtifact(artifact, destinationRoot, previousRoot) {
  const { resolveProductionVSCodeWorkbenchRuntime } = require("../vscode-workbench-runtime");
  if (!resolveProductionVSCodeWorkbenchRuntime(artifact)) throw new Error("Original production artifact verification failed; preserve its build output.");
  await fs.mkdir(path.dirname(destinationRoot), { recursive: true });
  const candidate = destinationRoot + `-candidate-${process.pid}`;
  try { await fs.lstat(candidate); throw new Error("Existing Code runtime candidate differs; preserve it before installation."); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  await copyBuildDirectory(artifact, candidate);
  if (!resolveProductionVSCodeWorkbenchRuntime(candidate)) throw new Error("Copied production artifact verification failed; preserve its candidate.");
  let movedPreviousRuntime = false;
  try {
    await fs.access(destinationRoot);
    if (!resolveProductionVSCodeWorkbenchRuntime(destinationRoot)) throw new Error("Existing Code runtime differs; preserve it before installation.");
    try { await fs.lstat(previousRoot); throw new Error("The previous runtime recovery path already exists."); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    await fs.rename(destinationRoot, previousRoot);
    movedPreviousRuntime = true;
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  try {
    await fs.rename(candidate, destinationRoot);
  } catch (installError) {
    if (movedPreviousRuntime) {
      try {
        await fs.access(destinationRoot);
        throw new Error("A different Code runtime appeared during installation; the previous verified runtime remains in its recovery path.");
      } catch (destinationError) {
        if (destinationError.code !== "ENOENT") {
          throw new AggregateError([installError, destinationError], "New Code runtime installation failed and automatic recovery could not safely restore the previous runtime.");
        }
      }
      try {
        await fs.rename(previousRoot, destinationRoot);
      } catch (restoreError) {
        throw new AggregateError([installError, restoreError], "New Code runtime installation failed; the previous verified runtime remains in its recovery path.");
      }
    }
    throw installError;
  }
  return movedPreviousRuntime ? previousRoot : undefined;
}

async function resolveProductionTemporaryRoot(temporaryRoot, projectRoot = path.resolve(__dirname, "../..")) {
  if (temporaryRoot !== undefined) {
    if (typeof temporaryRoot !== "string" || !temporaryRoot.trim()) throw new TypeError("An explicit --tmp-root path is required.");
    return path.resolve(temporaryRoot);
  }
  // Linked checkouts can exceed macOS's Unix socket path limit. Resolve the
  // actual main project through Git's common metadata and registered worktree,
  // so original build temporaries stay on the project volume at a short path.
  const commonArgs = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  const { stdout: common } = await execute("git", commonArgs, { cwd: projectRoot });
  const { stdout: worktrees } = await execute("git", ["worktree", "list", "--porcelain", "-z"], { cwd: projectRoot });
  const mainRecord = worktrees.split("\0").find(record => record.startsWith("worktree "));
  const mainProject = mainRecord?.slice("worktree ".length);
  if (!mainProject || !path.isAbsolute(mainProject)) throw new Error("The original main project temporary directory cannot be resolved.");
  const { stdout: mainCommon } = await execute("git", commonArgs, { cwd: mainProject });
  if (await fs.realpath(common.trim()) !== await fs.realpath(mainCommon.trim())) throw new Error("The temporary directory belongs to another Git project.");
  return path.join(path.dirname(mainProject), `${path.basename(mainProject)}-worktrees`, ".minicode-runtime", "wb");
}

class BuildStillRunning extends Error {}

// Only this invocation's private staging directory may be removed recursively.
// Both the caller's requested output and the previous verified runtime live
// outside it, including when a failed candidate swap needs manual recovery.
async function withProductionWorkspace({ temporaryRoot, buildRoot, destinationRoot, signal }, build) {
  signal?.throwIfAborted();
  if (buildRoot) {
    try { await fs.lstat(buildRoot); throw new Error("The requested production build directory already exists."); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  let created, directory, identity;
  try {
    created = await fs.mkdir(temporaryRoot, { recursive: true });
    directory = await fs.mkdtemp((await fs.realpath(temporaryRoot)) + path.sep);
    identity = await fs.lstat(directory);
    const tmp = path.join(directory, "t");
    await fs.mkdir(tmp, { mode: 0o700 });
    signal?.throwIfAborted();
    const receipt = await build(directory, tmp);
    signal?.throwIfAborted();
    const name = `vscode-reh-web-${process.platform}-${process.arch}`;
    let artifact = path.join(directory, name);
    if (buildRoot) {
      // Reserve exclusively only when publication is ready. Never reuse a
      // directory that may have appeared during the build.
      await fs.mkdir(buildRoot);
      await fs.rename(artifact, path.join(buildRoot, name));
      artifact = path.join(buildRoot, name);
    }
    const previousRoot = buildRoot ? path.join(buildRoot, "previous-runtime")
      : `${destinationRoot}-previous-${path.basename(directory)}`;
    const previous = await installProductionArtifact(artifact, destinationRoot, previousRoot);
    return { ...receipt, buildRoot: buildRoot || path.dirname(destinationRoot), artifact: buildRoot ? artifact : destinationRoot,
      destinationRoot, ...(previous && { previousRoot: previous }) };
  } catch (error) {
    if (error instanceof BuildStillRunning) directory = undefined; // Do not remove an active working directory.
    throw error;
  } finally {
    try {
      if (directory) {
        const current = await fs.lstat(directory);
        if (!current.isDirectory() || current.dev !== identity?.dev || current.ino !== identity?.ino ||
          await fs.realpath(directory) !== directory) {
          throw new Error(`Production staging directory changed during the build. Preserving ${directory}.`);
        }
        await fs.rm(directory, { recursive: true, maxRetries: 4 });
      }
    } finally {
      // mkdir returns the first directory we created, or undefined when the
      // caller already owned the parent. Never remove shared contents.
      if (created) {
        for (let dir = temporaryRoot; ; dir = path.dirname(dir)) {
          try { await fs.rmdir(dir); }
          catch (error) {
            if (["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) break;
            throw error;
          }
          if (dir === created) break;
        }
      }
    }
  }
}

async function runProductionCommand(node, args, { cwd, env, signal }) {
  signal?.throwIfAborted();
  const group = process.platform !== "win32";
  const child = spawn(node, args, { cwd, env, stdio: "inherit", detached: group });
  let failure, timer;
  const stop = how => {
    if (!(child.pid > 1)) return;
    try {
      if (group) process.kill(-child.pid, how);
      else child.kill(how);
    } catch (error) { if (error.code !== "ESRCH") failure = error; }
  };
  const cancel = () => {
    if (timer) return;
    stop("SIGTERM");
    timer = setTimeout(() => stop("SIGKILL"), 3000);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const code = await new Promise(resolve => {
      child.once("error", error => { failure = error; });
      child.once("close", resolve);
    });
    if (group && child.pid > 1) {
      // Gulp can leave workers after its leader exits. Confirm the entire
      // dedicated group is gone before removing their working directory.
      const deadline = Date.now() + 6000;
      for (;;) {
        try { process.kill(-child.pid, 0); }
        catch (error) { if (error.code === "ESRCH") break; if (error.code !== "EPERM") throw error; }
        if (!timer) cancel();
        if (Date.now() >= deadline) throw new BuildStillRunning(`Process group ${child.pid} did not stop. Preserving ${cwd}.`);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    if (failure) throw failure;
    signal?.throwIfAborted();
    if (code !== 0) throw new Error(`Original VS Code production build failed with exit ${code}.`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

async function prepareProduction({ sourceRoot = path.resolve(__dirname, "../../vendor/vscode"), nodeExecutable,
  buildRoot, temporaryRoot, destinationRoot = path.resolve(__dirname, "../.tmp/vscode-workbench-production"), signal } = {}) {
  sourceRoot = path.resolve(sourceRoot);
  destinationRoot = path.resolve(destinationRoot);
  const { stdout: head } = await execute("git", ["rev-parse", "HEAD"], { cwd: sourceRoot });
  if (head.trim() !== source.commit) throw new Error(`VS Code source must be pinned to ${source.commit}.`);
  const { stdout: changes } = await execute("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd: sourceRoot });
  if (changes.trim()) throw new Error("VS Code source has existing changes; preserve them before preparing an isolated production build.");
  nodeExecutable = await resolveBuildNodeExecutable(sourceRoot, nodeExecutable);
  const { stdout: nodeVersion } = await execute(nodeExecutable, ["--version"]);
  if (nodeVersion.trim() !== `v${source.nodeVersion}`) throw new Error(`Preparing VS Code requires Node.js ${source.nodeVersion}.`);
  temporaryRoot = await resolveProductionTemporaryRoot(temporaryRoot);
  if (buildRoot !== undefined) {
    if (typeof buildRoot !== "string" || !buildRoot.trim()) throw new TypeError("An explicit --build-root path is required.");
    buildRoot = path.resolve(buildRoot);
  }
  for (const root of [temporaryRoot, buildRoot]) {
    if (root && (root === sourceRoot || root.startsWith(sourceRoot + path.sep))) throw new Error("The production build must be isolated from the original source directory.");
  }
  return withProductionWorkspace({ temporaryRoot, buildRoot, destinationRoot, signal },
    (directory, tmp) => buildProductionArtifact(sourceRoot, nodeExecutable, directory, tmp, signal));
}

async function buildProductionArtifact(sourceRoot, node, buildRoot, tmp, signal) {
  signal?.throwIfAborted();
  const snapshot = path.join(buildRoot, "vscode");
  await copyBuildDirectory(sourceRoot, snapshot);
  signal?.throwIfAborted();
  // Nested submodules can have a .git file pointing at the parent checkout.
  // Replace only this newly copied metadata with an independent local clone.
  const gitClone = path.join(buildRoot, "source-git");
  await execute("git", ["clone", "--shared", sourceRoot, gitClone]);
  await fs.rm(path.join(snapshot, ".git"), { recursive: true, force: true });
  await fs.rename(path.join(gitClone, ".git"), path.join(snapshot, ".git"));
  await fs.rm(gitClone, { recursive: true, force: true });
  signal?.throwIfAborted();
  // tsx opens a Unix socket in os.tmpdir(). Keep the socket directory short
  // and the build's home, caches and downloaded archives inside this run.
  const home = path.join(buildRoot, "home"), cache = path.join(buildRoot, "cache");
  await fs.mkdir(home);
  const env = { ...process.env, PATH: `${path.dirname(node)}${path.delimiter}${process.env.PATH || ""}`, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    HOME: home, USERPROFILE: home, CFFIXED_USER_HOME: home, XDG_CACHE_HOME: cache, XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_STATE_HOME: path.join(home, ".local/state"), XDG_DATA_HOME: path.join(home, ".local/share"), XDG_RUNTIME_DIR: tmp,
    npm_config_cache: path.join(cache, "npm"), NPM_CONFIG_CACHE: path.join(cache, "npm"), YARN_CACHE_FOLDER: path.join(cache, "yarn"),
    PYTHONPYCACHEPREFIX: path.join(cache, "python"), PIP_CACHE_DIR: path.join(cache, "pip") };
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS; delete env.VSCODE_DEV;
  // getVersion() reads the fixed independent Git HEAD. CI publication variables
  // belong to the original release pipeline, which this local build does not run.
  delete env.BUILD_SOURCEVERSION; delete env.VSCODE_QUALITY;
  const run = args => runProductionCommand(node, args, { cwd: snapshot, env, signal });
  const productPath = path.join(snapshot, "product.json"), originalProduct = await fs.readFile(productPath);
  const original = JSON.parse(originalProduct);
  if (original.version && original.version !== source.version) throw new Error("VS Code product version differs from the fixed source.");
  const mixin = path.join(snapshot, ".build/distro/mixin/minicode"); await fs.mkdir(mixin, { recursive: true });
  const mixedProduct = { ...original, ...gallery, builtInExtensions: undefined };
  await fs.writeFile(path.join(mixin, "product.json"), JSON.stringify(mixedProduct, null, 2) + "\n", { flag: "wx" });
  let mixedProductHash, signatureVerification;
  const started = Date.now();
  try {
    env.VSCODE_QUALITY = "minicode";
    await run(["build/azure-pipelines/distro/mixin-quality.ts"]);
    delete env.VSCODE_QUALITY;
    mixedProductHash = sha256(await fs.readFile(productPath));
    if (JSON.stringify(JSON.parse(await fs.readFile(productPath)).builtInExtensions) !== JSON.stringify(original.builtInExtensions)) {
      throw new Error("Original product mixin did not preserve the fixed built-in extensions.");
    }
    signatureVerification = await prepareSignatureVerification(snapshot, node, env, buildRoot, signal);
    // The REH web bundler includes every manifest with a browser entry in its
    // original built-in web registry. Build those entries with the original
    // browser task before REH's vsce packaging collects their dist directories.
    await run(["--experimental-strip-types", "--max-old-space-size=8192", "./node_modules/gulp/bin/gulp.js", "compile-web"]);
    await withLegacyDraftRecoveryPatch(snapshot, () => withWorkbenchConfigurationDefaults(snapshot, () =>
      withWorkbenchFacadeExports(snapshot, () => run(["--experimental-strip-types", "--max-old-space-size=8192", "./node_modules/gulp/bin/gulp.js",
        production.buildTask.replace("{platform}", process.platform).replace("{arch}", process.arch)]))));
  } finally {
    if (mixedProductHash && sha256(await fs.readFile(productPath)) !== mixedProductHash) throw new Error("VS Code product changed during its isolated build; preserve the current source.");
    await fs.writeFile(productPath, originalProduct);
  }
  const artifact = path.join(buildRoot, `vscode-reh-web-${process.platform}-${process.arch}`);
  // The original OSS REH task's optional remote/LICENSE is absent in this
  // source checkout. Retain the actual source licenses with the original package.
  for (const name of ["License.txt", "ThirdPartyNotices.txt"]) await fs.copyFile(path.join(sourceRoot, name), path.join(artifact, name));
  // Original .moduleignore packages only the verifier's consumer and executable;
  // retain this component's original separate license beside them as well.
  await fs.copyFile(path.join(snapshot, "remote/node_modules", production.signatureVerification.packageName, "LICENSE.txt"),
    path.join(artifact, "node_modules", production.signatureVerification.packageName, "LICENSE.txt"));
  const receipt = { ...source, layout: "reh-web-production", platform: process.platform, arch: process.arch,
    task: production.buildTask.replace("{platform}", process.platform).replace("{arch}", process.arch), elapsedMs: Date.now() - started,
    configurationPatchSHA256: configuration.patchSHA256, draftRecoveryPatchSHA256: draftRecovery.patchSHA256,
    facadePatchSHA256: production.patchSHA256, gallerySHA256: sha256(await fs.readFile(path.resolve(__dirname, "../vscode-workbench-gallery.json"))),
    originalProductSHA256: sha256(originalProduct), mixedProductSHA256: mixedProductHash,
    facadeModule: production.facadeModule, signatureVerificationSHA256: sha256(JSON.stringify(production.signatureVerification)), signatureVerification,
    browserExtensionEntries: await verifyBrowserExtensionEntrypoints(artifact), files: await productionArtifactFiles(artifact) };
  receipt.browserExtensionEntriesSHA256 = sha256(JSON.stringify(receipt.browserExtensionEntries));
  receipt.artifactSHA256 = sha256(JSON.stringify(receipt.files));
  await fs.writeFile(path.join(artifact, production.receiptFile), JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
  return receipt;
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
    webviewConsumers: Object.fromEntries(await Promise.all(WEBVIEW_CONSUMERS.map(async relative =>
      [relative, sha256(await fs.readFile(path.join(sourceRoot, relative)))]))),
    draftRecoveryPatchSHA256: draftRecovery.patchSHA256,
    draftRecoveryConsumers: Object.fromEntries(await Promise.all(draftRecovery.emittedConsumers.map(async relative =>
      [relative, sha256(await fs.readFile(path.join(sourceRoot, relative)))]))) };
  await fs.writeFile(path.join(sourceRoot, ".build/minicode-workbench-runtime.json"), JSON.stringify(receipt, null, 2) + "\n");
  return receipt;
}

if (require.main === module) {
  const index = process.argv.indexOf("--node");
  const buildIndex = process.argv.indexOf("--build-root");
  const temporaryIndex = process.argv.indexOf("--tmp-root");
  const prepareRuntime = process.argv.includes("--development") ? prepare : prepareProduction;
  const controller = new AbortController();
  const signals = prepareRuntime === prepareProduction ? ["SIGHUP", "SIGINT", "SIGTERM"] : [];
  const cancel = signal => {
    controller.abort(new Error(`Production workbench preparation cancelled by ${signal}.`));
    process.exitCode = 128 + require("node:os").constants.signals[signal];
  };
  for (const signal of signals) process.on(signal, cancel);
  prepareRuntime({ signal: controller.signal, nodeExecutable: index < 0 ? undefined : process.argv[index + 1] ?? "",
    buildRoot: buildIndex < 0 ? undefined : process.argv[buildIndex + 1] ?? "",
    temporaryRoot: temporaryIndex < 0 ? undefined : process.argv[temporaryIndex + 1] ?? "" }).then(receipt => {
    process.stdout.write(JSON.stringify(receipt, null, 2) + "\n");
  }).catch(error => { process.stderr.write(error.message + "\n"); process.exitCode ||= 1; })
    .finally(() => { for (const signal of signals) process.off(signal, cancel); });
}

module.exports = { prepare, prepareProduction, withProductionWorkspace, runProductionCommand, withWorkbenchConfigurationDefaults, withLegacyDraftRecoveryPatch,
  withWorkbenchFacadeExports, productionArtifactFiles, verifyBrowserExtensionEntrypoints, installProductionArtifact, resolveBuildNodeExecutable, resolveProductionTemporaryRoot };
