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
function sha256(file) { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
function validateRuntime(directory, target = hostTarget()) {
  const expected = reference.targets[target];
  if (!expected) throw new Error(`The reference desktop build has no verified app-server runtime for ${target}. Prepare a binary and target manifest from the same source build before packaging.`);
  const referenceBuild = expected.referenceBuild ?? reference.referenceBuild;
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "runtime.json"), "utf8"));
  const binary = path.join(directory, expected.binary);
  if (manifest.identity !== "codex-app-server" || manifest.binary !== expected.binary || manifest.version !== reference.version || manifest.target !== target || manifest.sha256 !== expected.sha256 || manifest.sourceGitRevision !== reference.sourceGitRevision || JSON.stringify(manifest.referenceBuild) !== JSON.stringify(referenceBuild) || sha256(binary) !== expected.sha256) throw new Error("Native app-server runtime identity mismatch");
  for (const [file, hash] of Object.entries(expected.bundleFiles ?? {})) {
    if (sha256(path.join(directory, expected.bundle, file)) !== hash) throw new Error("Native app-server application bundle identity mismatch");
  }
  if (expected.packageManifest != null && sha256(path.join(directory, expected.packageManifest)) !== referenceBuild.packageSha256) throw new Error("Native app-server package manifest identity mismatch");
  return binary;
}
function prepareAppServerRuntime({ target = hostTarget(), sourceBinary, destinationRoot = path.resolve(__dirname, "../native-app-server-runtime") } = {}) {
  const expected = reference.targets[target];
  if (!expected) throw new Error(`No verified ${target} binary exists for reference version ${reference.version}; the source revision is not published in the captured package. Supply and pin the same build's native target before packaging.`);
  const referenceBuild = expected.referenceBuild ?? reference.referenceBuild;
  const source = sourceBinary || expected.referencePath;
  if (!source) throw new Error(`No verified source path for ${target}. Supply the binary and manifest from the same build.`);
  if (!fs.existsSync(source) || sha256(source) !== expected.sha256) throw new Error(`Reference native app-server binary is missing or differs: ${source}`);
  // Both the .app bundle and bin/codex.exe live directly below their package root.
  const sourceBundle = expected.bundle ? path.resolve(source, "../../..") : path.dirname(source);
  const sourceManifest = path.resolve(sourceBundle, "..", expected.packageManifest);
  if (sha256(sourceManifest) !== referenceBuild.packageSha256) throw new Error("Source native app-server package manifest identity mismatch");
  const reportedVersion = execFileSync(source, ["--version"], { encoding: "utf8" }).trim();
  if (reportedVersion !== `codex-cli ${reference.version}`) throw new Error("Reference native app-server version mismatch");
  const destination = path.join(destinationRoot, target);
  fs.mkdirSync(destination, { recursive: true });
  const binary = path.join(destination, expected.binary);
  if (expected.bundle != null) {
    if (!source.endsWith(`${path.sep}Contents${path.sep}MacOS${path.sep}codex`)) throw new Error("The source macOS native runtime requires its original signed application bundle");
    for (const [file, hash] of Object.entries(expected.bundleFiles ?? {})) {
      if (sha256(path.join(sourceBundle, file)) !== hash) throw new Error("Source native app-server application bundle identity mismatch");
    }
    fs.cpSync(sourceBundle, path.join(destination, expected.bundle), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  } else {
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.copyFileSync(source, binary);
    if (process.platform !== "win32") fs.chmodSync(binary, 0o755);
  }
  fs.copyFileSync(sourceManifest, path.join(destination, expected.packageManifest));
  if (execFileSync(binary, ["--version"], { encoding: "utf8" }).trim() !== `codex-cli ${reference.version}`) throw new Error("Prepared native app-server version mismatch");
  fs.writeFileSync(path.join(destination, "runtime.json"), JSON.stringify({ identity: "codex-app-server", version: reference.version, target, binary: expected.binary, sha256: expected.sha256, sourceGitRevision: reference.sourceGitRevision, referenceBuild }, null, 2) + "\n");
  return { directory: destination, binary: validateRuntime(destination, target), target, version: reference.version, sha256: expected.sha256 };
}
function resolveAppServerRuntime({ env = process.env, resourcesPath, desktopDir = path.resolve(__dirname, ".."), isPackaged = false, target = hostTarget() } = {}) {
  if (!isPackaged && env.CODEX_CLI_PATH?.trim()) return env.CODEX_CLI_PATH.trim();
  const directory = isPackaged ? path.join(resourcesPath, "native-app-server-runtime", target) : path.join(desktopDir, "native-app-server-runtime", target);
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
module.exports = { hostTarget, validateRuntime, prepareAppServerRuntime, resolveAppServerRuntime };
