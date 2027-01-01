"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const reference = require("../source-app-server-runtime.json");

function hostTarget(platform = process.platform, arch = process.arch) {
  const machine = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch;
  const system = platform === "darwin" ? "apple-darwin" : platform === "win32" ? "pc-windows-msvc" : platform === "linux" ? "unknown-linux-gnu" : platform;
  return `${machine}-${system}`;
}
function sha256(file) {
  // Startup validates the native executable (hundreds of MB) in the main process.
  const fd = fs.openSync(file, "r");
  try {
    const hash = crypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(Math.min(fs.fstatSync(fd).size, 1024 * 1024));
    let length;
    while ((length = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, length));
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}
function verifyBundle(directory, expected) {
  for (const [file, hash] of Object.entries(expected.bundleFiles ?? {})) {
    if (sha256(path.join(directory, expected.bundle, file)) !== hash) throw new Error("Native app-server application bundle identity mismatch");
  }
  const referenceBuild = expected.referenceBuild ?? reference.referenceBuild;
  if (sha256(path.join(directory, expected.packageManifest)) !== referenceBuild.packageSha256) throw new Error("Native app-server package manifest identity mismatch");
}
function validateRuntime(directory, target = hostTarget()) {
  const expected = reference.targets[target];
  if (!expected) throw new Error(`The reference desktop build has no verified app-server runtime for ${target}. Prepare a binary and target manifest from the same source build before packaging.`);
  const referenceBuild = expected.referenceBuild ?? reference.referenceBuild;
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "runtime.json"), "utf8"));
  const binary = path.join(directory, expected.binary);
  if (manifest.identity !== "codex-app-server" || manifest.binary !== expected.binary || manifest.version !== reference.version || manifest.target !== target || manifest.sha256 !== expected.sha256 || manifest.sourceGitRevision !== reference.sourceGitRevision || JSON.stringify(manifest.referenceBuild) !== JSON.stringify(referenceBuild) || sha256(binary) !== expected.sha256) throw new Error("Native app-server runtime identity mismatch");
  verifyBundle(directory, expected);
  return binary;
}
function verifiedSourceDirectory(source, expected) {
  if (!fs.existsSync(source) || sha256(source) !== expected.sha256) throw new Error(`Reference native app-server binary is missing or differs: ${source}`);
  if (expected.bundle && !path.resolve(source).endsWith(path.sep + path.normalize(expected.binary))) throw new Error("The source macOS native runtime requires its original signed application bundle");
  const root = path.resolve(source, expected.bundle ? "../../../.." : "../..");
  verifyBundle(root, expected);
  return root;
}
function assertUnlinkedDestination(root, target, files) {
  // A checkout may share a prepared runtime with another worktree. Reading a
  // verified copy is safe, but preparing a new version must not modify its owner.
  const paths = new Set([root]);
  for (const file of files) {
    let current = root;
    for (const segment of [target, ...file.split("/")]) {
      current = path.join(current, segment);
      paths.add(current);
    }
  }
  for (const file of paths) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink > 1)) throw new Error(`Cannot prepare native app-server through a linked destination: ${file}`);
  }
}
function prepareAppServerRuntime({ target = hostTarget(), sourceBinary, destinationRoot = path.resolve(__dirname, "../native-app-server-runtime") } = {}) {
  const expected = reference.targets[target];
  if (!expected) throw new Error(`No verified ${target} binary exists for reference version ${reference.version}; the source revision is not published in the captured package. Supply and pin the same build's native target before packaging.`);
  const referenceBuild = expected.referenceBuild ?? reference.referenceBuild;
  const source = sourceBinary || expected.referencePath;
  if (!source) throw new Error(`No verified source path for ${target}. Supply the binary and manifest from the same build.`);
  const sourceRoot = verifiedSourceDirectory(source, expected);
  const files = [expected.binary, expected.packageManifest,
    ...Object.keys(expected.bundleFiles ?? {}).map(file => `${expected.bundle}/${file}`)];
  assertUnlinkedDestination(destinationRoot, target, [...files, "runtime.json"]);
  const reportedVersion = execFileSync(source, ["--version"], { encoding: "utf8" }).trim();
  if (reportedVersion !== `codex-cli ${reference.version}`) throw new Error("Reference native app-server version mismatch");
  const destination = path.join(destinationRoot, target);
  const binary = path.join(destination, expected.binary);
  for (const file of files) {
    const output = path.join(destination, file);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.copyFileSync(file === expected.binary ? source : path.join(sourceRoot, file), output);
  }
  if (process.platform !== "win32") fs.chmodSync(binary, 0o755);
  if (execFileSync(binary, ["--version"], { encoding: "utf8" }).trim() !== `codex-cli ${reference.version}`) throw new Error("Prepared native app-server version mismatch");
  fs.writeFileSync(path.join(destination, "runtime.json"), JSON.stringify({ identity: "codex-app-server", version: reference.version, target, binary: expected.binary, sha256: expected.sha256, sourceGitRevision: reference.sourceGitRevision, referenceBuild }, null, 2) + "\n");
  return { directory: destination, binary: validateRuntime(destination, target), target, version: reference.version, sha256: expected.sha256 };
}
function resolveAppServerRuntime({ env = process.env, resourcesPath, desktopDir = path.resolve(__dirname, ".."), isPackaged = false, target = hostTarget() } = {}) {
  if (!isPackaged && env.CODEX_CLI_PATH?.trim()) return env.CODEX_CLI_PATH.trim();
  const directory = isPackaged ? path.join(resourcesPath, "native-app-server-runtime", target) : path.join(desktopDir, "native-app-server-runtime", target);
  const expected = reference.targets[target];
  const receipt = path.join(directory, "runtime.json");
  if (!isPackaged && target === hostTarget() && expected?.referencePath) {
    // A fresh checkout has no generated target. An existing target (even a
    // dangling symlink) still needs a receipt before it can be treated as stale.
    const absent = fs.lstatSync(directory, { throwIfNoEntry: false }) === undefined;
    const prepared = absent ? null : JSON.parse(fs.readFileSync(receipt, "utf8"));
    if (absent || (prepared.identity === "codex-app-server" && prepared.target === target
      && typeof prepared.version === "string" && prepared.version !== reference.version)) {
      verifiedSourceDirectory(expected.referencePath, expected);
      return expected.referencePath;
    }
  }
  return validateRuntime(directory, target);
}
if (require.main === module) {
  const args = process.argv.slice(2);
  const option = key => { const index = args.indexOf(key); return index < 0 ? undefined : args[index + 1]; };
  const result = args.includes("--verify-only")
    ? { binary: validateRuntime(path.join(path.resolve(__dirname, "../native-app-server-runtime"), option("--target") || hostTarget()), option("--target") || hostTarget()) }
    : prepareAppServerRuntime({ target: option("--target") || hostTarget(), sourceBinary: option("--source-binary") });
  console.log(JSON.stringify(result));
}
module.exports = { hostTarget, validateRuntime, prepareAppServerRuntime, resolveAppServerRuntime, sha256 };
