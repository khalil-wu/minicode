"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Minimatch, escape } = require("minimatch");
const { execFileSync } = require("node:child_process");
const { sha256 } = require("./prepare-app-server-runtime");
const desktop = path.resolve(__dirname, "..");
const project = path.resolve(desktop, "..");
const receiptPath = path.join(desktop, ".tmp", "frontend-build-identity.json");
const manifestPath = path.join(desktop, ".tmp", "release-identity.json");
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
// electron-builder's extraResources match dot files and ignore .gitignore.
// Use the same exclusions for the actual copy and the recorded inventory.
const anyCase = pattern => pattern.replace(/[a-z]/gi, ch => `[${ch.toLowerCase()}${ch.toUpperCase()}]`);
const localFiles = [
  "!**/{.git,.hg,.svn,.minicode,.codex,.codex-accounts,.ssh,.aws,.gnupg,.kube,.docker,.tmp,.cache,.venv,.pytest_cache,.ruff_cache}{,/**}",
  "!**/.env{,.*}",
  "!**/{.netrc,.npmrc,.pypirc,.git-credentials,config.local.toml,credentials.json,auth.json,id_rsa,id_dsa,id_ecdsa,id_ed25519}",
  "!**/{*.pfx,*.p12,*.key,*.sqlite,*.sqlite3,*.sqlite-*,*.db,*.db-*,*.log,*.bak,*.tmp,*.swp,*.swo,.DS_Store,Thumbs.db}",
  // certifi and botocore ship the public CA bundle as cacert.pem.
  "!**/!(cacert).pem",
].map(anyCase);
const sourceFiles = [
  ...localFiles,
  anyCase("!**/{.idea,.vscode,.agents,.claude,.kiro,.openmcp,.playwright-mcp,settings.json}{,/**}"),
];
const checkouts = new Set(["backend", "skills", "bundled-skills", "language-services", "frontend/dist"]);
const generated = new Set(["language-services/node_modules", "github-runtime", "python-runtime", "vscode-workbench", "vscode-workbench/node_modules"]);
const rendererOutput = "frontend/.tmp/desktop-release/";
const rendererList = ".minicode-renderer-files.json";
function excludeLocalResources(resources, output) {
  for (const resource of resources) {
    if (resource.to === "frontend/dist" && output) {
      const names = Object.keys(output);
      if (!names.length || path.resolve(desktop, resource.from) !== path.resolve(project, rendererOutput)) {
        throw new Error("Unexpected desktop renderer resource");
      }
      // FileMatcher normalizes backslashes as path separators. Use character
      // classes for literal glob metacharacters, including on Windows.
      resource.filter = names.map(file => {
        const name = file.slice(rendererOutput.length);
        if (!file.startsWith(rendererOutput) || /^(?:!|#)|[{}\\:]/.test(name)
          || name.split("/").some(part => !part || part === "." || part === "..")) {
          throw new Error("Invalid desktop renderer output path");
        }
        return escape(name, { windowsPathsNoEscape: true });
      });
    }
    const exclusions = checkouts.has(resource.to) ? sourceFiles : generated.has(resource.to) ? localFiles : null;
    if (exclusions) resource.filter = [...new Set([...(resource.filter || ["**/*"]), ...exclusions])];
  }
}
// electron-builder collects production dependencies separately from
// extraResources. Extend the existing root file set: a second, negative-only
// matcher would implicitly include every file in the desktop directory.
const dependencyExclusions = localFiles.map(pattern => "!node_modules/" + pattern.slice(1));
function excludeLocalAppDependencies(config) {
  const root = config.files.find(entry => typeof entry === "object" && (entry.from == null || entry.from === "."));
  const filters = root ? root.filter : config.files;
  if (!Array.isArray(filters) || !filters.every(pattern => typeof pattern === "string")) {
    throw new Error("Expected a root application file filter for dependency packaging");
  }
  for (const pattern of dependencyExclusions) if (!filters.includes(pattern)) filters.push(pattern);
}
function verifyAppDependencies(archive) {
  const excluded = dependencyExclusions.map(pattern => new Minimatch(pattern.slice(1), { dot: true }));
  for (const entry of require("@electron/asar").listPackage(archive)) {
    const file = entry.replaceAll("\\", "/").replace(/^\/+/, "");
    if (excluded.some(rule => rule.match(file))) throw new Error("A packaged dependency contains local data");
  }
}
function files(directory, allow = () => true, descend = () => true) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return descend(file) ? files(file, allow, descend) : [];
    return allow(file, entry) ? [file] : [];
  }).sort();
}
// The original macOS REH build can retain absolute source and object names
// (N_SO / N_OSO) in its native dependencies, even with a valid receipt. Never
// strip or patch a verified executable. Rebuild those dependencies upstream.
function verifyMacWorkbenchBuildPaths(root, { targets, packager } = {}) {
  // MacPackager.createTargets omits the dir target, leaving an empty array.
  // The afterSign hook always rechecks the installed files without this exception.
  if (targets?.every(target => target.name === "dir") && !packager?.forceCodeSigning) return;
  const native = files(root, (file, entry) => entry.isFile()
    && (file.endsWith(".node") || path.basename(file) === "spawn-helper"));
  for (const file of native) {
    const bytes = fs.readFileSync(file).toString("latin1");
    if (/(?:^|\0)\/(?:Users|Volumes|private\/var\/folders)\/[^\0]+?\/node_modules\/[^\0]+(?:\/|\.o)\0/.test(bytes)) {
      throw new Error("Rebuild the VS Code native dependency without local build paths: " + path.relative(root, file));
    }
  }
}
const hashes = (paths, digest = sha256) => Object.fromEntries(paths.map(file => [path.relative(project, file).replaceAll("\\", "/"), digest(file)]));
const frontendInputs = () => hashes([
  ...selectedFiles(path.join(project, "frontend", "src"), ["**/*", ...sourceFiles]),
  ...selectedFiles(path.join(project, "frontend", "public"), ["**/*", ...sourceFiles]),
  ...["index.html", "dictation-setup.html", "mini-quick-chat.html", "browser-comment-editor.html", "package.json", "package-lock.json",
    "vite.config.ts", "postcss.config.js", "tailwind.config.js", "tsconfig.json"].map(name => path.join(project, "frontend", name)),
  ...[".env", ".env.local", ".env.desktop-release", ".env.desktop-release.local"].map(name => path.join(project, "frontend", name)).filter(file => fs.existsSync(file)),
]);
function buildEnvironment(env = process.env) {
  // The local receipt is also included in release-identity.json. Bind every
  // name and value without shipping the builder's variable names or paths.
  const entries = Object.keys(env)
    .filter(key => key.startsWith("VITE_") || ["NODE_ENV", "VITEST", "MINICODE_API_BASE_URL", "MINICODE_WS_BASE_URL"].includes(key))
    .sort()
    .map(key => [key, env[key]]);
  return { sha256: sha(JSON.stringify(entries)) };
}
function selectedFiles(directory, patterns, names) {
  const compile = pattern => new Minimatch(pattern, { dot: true });
  const include = patterns.filter(pattern => !pattern.startsWith("!")).map(compile);
  const exclude = patterns.filter(pattern => pattern.startsWith("!")).map(pattern => compile(pattern.slice(1)));
  const relative = file => path.relative(directory, file).replaceAll("\\", "/");
  const excluded = name => exclude.some(pattern => pattern.match(name));
  const selected = name => (!names || names.has(name)) && include.some(pattern => pattern.match(name)) && !excluded(name);
  return files(directory, (file, entry) => {
    const name = relative(file);
    if (!selected(name)) return false;
    if (entry.isSymbolicLink()) {
      const target = path.relative(fs.realpathSync(directory), fs.realpathSync(file)).replaceAll("\\", "/");
      if (target === ".." || target.startsWith("../") || path.isAbsolute(target) || !selected(target)) {
        throw new Error("Release resource links outside its selected files: " + name);
      }
    }
    return true;
  }, directory => !excluded(relative(directory)));
}
function frontendOutput(source) {
  const directory = path.resolve(project, rendererOutput);
  const list = path.join(directory, rendererList);
  if (!fs.lstatSync(list).isFile() || fs.realpathSync(list) !== list) throw new Error("Invalid desktop renderer file list");
  const emitted = JSON.parse(fs.readFileSync(list, "utf8"));
  const entries = Object.keys(source).filter(name => /^frontend\/[^/]+\.html$/.test(name));
  if (!Array.isArray(emitted) || !entries.every(file => emitted.includes(path.basename(file)))) {
    throw new Error("Missing desktop renderer entry");
  }
  // Vite copies public/ separately, without adding these files to the bundle.
  const names = new Set(emitted);
  for (const file of Object.keys(source)) {
    if (file.startsWith("frontend/public/")) names.add(file.slice("frontend/public/".length));
  }
  const output = hashes(selectedFiles(directory, ["**/*", ...sourceFiles], names));
  if (names.has(rendererList) || Object.keys(output).length !== names.size) throw new Error("Invalid desktop renderer output set");
  return output;
}
function equal(actual, expected, label) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label} differs from the recorded build inputs; rebuild before packaging.`);
}
function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}
function recordFrontend(stage) {
  if (stage === "frontend-before") write(receiptPath, { source: frontendInputs(), environment: buildEnvironment(), mode: "desktop-release" });
  else {
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    equal(frontendInputs(), receipt.source, "Frontend source");
    equal(buildEnvironment(), receipt.environment, "Frontend build environment");
    write(receiptPath, { ...receipt, output: frontendOutput(receipt.source) });
  }
}
// These markers change updater.js behavior. They are selected by the effective
// electron-builder config, not the base package.json resource list.
const windowsMarkers = ["UNSIGNED_BUILD", "UNSIGNED_TEST_BUILD"];
function windowsUpdateMarker(config) {
  const unsigned = config.win.signExecutable === false;
  const offline = Array.isArray(config.publish) && config.publish.length === 0;
  const marker = unsigned ? (offline ? "UNSIGNED_TEST_BUILD" : "UNSIGNED_BUILD") : null;
  if (unsigned !== (config.win.verifyUpdateCodeSignature === false)
    || (unsigned && config.win.forceCodeSigning) || (!unsigned && offline)) {
    throw new Error("Conflicting Windows signing and update policy");
  }
  const selected = [...config.extraResources, ...(config.win.extraResources || [])]
    .filter(resource => windowsMarkers.includes(resource.to));
  if (selected.length !== Number(unsigned) || selected.some(r => r.from !== "build/" + marker || r.to !== marker)) {
    throw new Error("Windows update marker does not match the release configuration");
  }
  return marker;
}
function verifyWindowsUpdateMarker(resources, config) {
  const expected = windowsUpdateMarker(config);
  for (const marker of windowsMarkers) {
    const file = path.join(resources, marker);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (marker !== expected && !stat) continue;
    if (marker !== expected || !stat?.isFile() || !fs.readFileSync(file).equals(fs.readFileSync(path.join(desktop, "build", marker)))) {
      throw new Error("Incorrect packaged Windows update marker: " + marker);
    }
  }
}
function packageInputs(platform, config, output) {
  // Share reads between the input and payload inventories within this pass only.
  // afterPack must always measure the current bytes again.
  const measured = new Map();
  const capture = file => {
    if (!measured.has(file)) measured.set(file, sha256(file));
    return measured.get(file);
  };
  const pkg = JSON.parse(fs.readFileSync(path.join(desktop, "package.json"), "utf8"));
  const desktopFiles = pkg.build.files.filter(name => !name.includes("*") && !name.startsWith("!") && name !== "package.json");
  const inputPaths = [...desktopFiles.map(name => path.join(desktop, name)), path.join(desktop, "package.json"), path.join(desktop, "package-lock.json"),
    ...files(path.join(desktop, "scripts"), file => /\.(js|ps1|py)$/.test(file))];
  if (platform === "darwin") inputPaths.push(...files(path.join(desktop, "native"), file => file.endsWith(".swift")));
  if (platform === "win32") {
    inputPaths.push(...["release-build.config.cjs", "unsigned-build.config.cjs", "build/installer.nsh"].map(name => path.join(desktop, name)));
  }
  const payload = {}, resourceDirectories = [];
  for (const name of desktopFiles) payload["asar/" + name] = capture(path.join(desktop, name));
  const isWindowsOnlyResource = (resource) => {
    const from = (typeof resource === "string" ? resource : String(resource?.from || "")).replace(/\\/g, "/");
    const to = (typeof resource === "string" ? "" : String(resource?.to || "")).replace(/\\/g, "/");
    return (
      from.startsWith("windows-sandbox-runtime")
      || to.startsWith("windows-sandbox")
      || from.endsWith(".ps1")
      || from.endsWith(".cs")
      || to.endsWith(".ps1")
      || to.endsWith(".cs")
    );
  };
  const resources = [
    ...(pkg.build.extraResources || []),
    ...(platform === "darwin" ? (pkg.build.mac?.extraResources || []) : []),
    ...(platform === "win32" ? (pkg.build.win?.extraResources || []) : []),
    ...(platform === "linux" ? (pkg.build.linux?.extraResources || []) : []),
  ];
  excludeLocalResources(resources, output);
  if (platform === "win32") {
    const marker = windowsUpdateMarker(config || pkg.build);
    if (marker) resources.push({ from: "build/" + marker, to: marker });
  }
  for (const resource of resources) {
    if (resource.to === "release-identity.json") continue; // The manifest verifies its copied bytes after packaging.
    const source = path.resolve(desktop, resource.from);
    if (platform !== "win32" && isWindowsOnlyResource(resource) && !fs.existsSync(source)) {
      continue;
    }
    const isDirectory = fs.statSync(source).isDirectory();
    const selected = isDirectory ? selectedFiles(source, resource.filter || ["**/*"]) : [source];
    if (isDirectory) resourceDirectories.push(resource.to.replaceAll("\\", "/"));
    for (const file of selected) {
      inputPaths.push(file);
      const target = "resources/" + resource.to.replaceAll("\\", "/") + (isDirectory ? "/" + path.relative(source, file).replaceAll("\\", "/") : "");
      const digest = capture(file);
      if (payload[target] !== undefined && payload[target] !== digest) throw new Error(`Conflicting release resource target: ${target}`);
      payload[target] = digest;
    }
  }
  return { package_version: pkg.version, inputs: hashes([...new Set(inputPaths)].sort(), capture), payload, resourceDirectories: [...new Set(resourceDirectories)].sort() };
}
async function beforePack(context) {
  const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  equal(frontendInputs(), receipt.source, "Frontend source");
  equal(buildEnvironment(), receipt.environment, "Frontend build environment");
  equal(frontendOutput(receipt.source), receipt.output, "Frontend output");
  // PlatformPackager creates the copy matchers after this hook returns.
  excludeLocalAppDependencies(context.packager.config);
  excludeLocalResources(context.packager.config.extraResources, receipt.output);
  excludeLocalResources(context.packager.platformSpecificBuildOptions.extraResources || [], receipt.output);
  await require("./verify-windows-sandbox-runtime")(context);
  const captured = packageInputs(context.electronPlatformName, context.packager.config, receipt.output);
  if (context.electronPlatformName === "darwin") {
    verifyMacWorkbenchBuildPaths(path.join(desktop, ".tmp/vscode-workbench-production"), context);
  }
  if (context.electronPlatformName === "win32" && context.packager.forceCodeSigning) {
    require("./windows-release-signing").deferResourceSigning(context.packager, project, captured.inputs);
  }
  const git = (...args) => execFileSync("git", args, { cwd: project });
  write(manifestPath, { schema: "minicode.release.identity", version: 1, ...captured,
    commit: git("rev-parse", "HEAD").toString().trim(), worktree_status_sha256: sha(git("status", "--porcelain=v1", "-z")),
    source_sha256: sha(JSON.stringify({ inputs: captured.inputs, frontend: receipt.source, environment: receipt.environment })), frontend: receipt,
    platform: context.electronPlatformName, arch: context.arch });
}
// The startup check deliberately reads only critical entry points. A release
// must match every file in the prepared workbench, including its native
// dependencies. Use the build-side identity so a changed in-package receipt
// cannot authorize a changed dependency after signing.
function verifyPackagedWorkbench(resources, context, manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))) {
  const { resolveProductionVSCodeWorkbenchRuntime } = require("../vscode-workbench-runtime");
  const { receiptFile } = require("../vscode-workbench-production.json");
  const root = path.join(resources, "vscode-workbench");
  const platform = context.electronPlatformName;
  const arch = typeof context.arch === "string" ? context.arch : require("builder-util").Arch[context.arch];
  const expected = manifest.payload[`resources/vscode-workbench/${receiptFile}`];
  if (!platform || !arch || !expected ||
      !resolveProductionVSCodeWorkbenchRuntime(root, { platform, arch, verifyFullClosure: true }) ||
      sha256(path.join(root, receiptFile)) !== expected) {
    throw new Error("Packaged VS Code workbench differs from its captured production runtime");
  }
}
// ASAR preserves the checkout mode for explicitly unpacked workers and sounds.
// A private checkout can leave these unreadable to another user of the .app.
function verifyMacUnpackedAssets(resources, { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")), prepare = false } = {}) {
  const archive = path.resolve(resources, "app.asar");
  const packageBytes = fs.readFileSync(path.join(desktop, "package.json"));
  if (!archive.endsWith(".app/Contents/Resources/app.asar") || fs.realpathSync(archive) !== archive ||
      !fs.lstatSync(archive).isFile() || manifest.inputs["desktop/package.json"] !== sha(packageBytes)) {
    throw new Error("Invalid macOS unpacked asset source or application path");
  }
  const { build } = JSON.parse(packageBytes);
  const asar = require("@electron/asar");
  asar.uncache(archive);
  const opened = [];
  try {
    for (const name of build.asarUnpack) {
      const invalid = () => new Error("Invalid macOS unpacked asset: " + name);
      if (!/^(?:[a-z0-9-]+\.m?js|sounds\/[a-z0-9-]+\.wav)$/.test(name) || !build.files.includes(name)) throw invalid();
      const entry = asar.statFile(archive, name, false);
      const file = path.join(archive + ".unpacked", name);
      if (entry.unpacked !== true || entry.link || !fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) throw invalid();
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      opened.push(fd);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== entry.size ||
          sha(fs.readFileSync(fd)) !== manifest.payload["asar/" + name]) throw invalid();
    }
    // Check the entire declared set before changing a single packaged copy.
    for (const fd of opened) {
      const stat = fs.fstatSync(fd);
      if (stat.nlink !== 1) throw new Error("Shared macOS unpacked asset");
      if (prepare && (stat.mode & 0o7777) !== 0o644) fs.fchmodSync(fd, 0o644);
      if ((fs.fstatSync(fd).mode & 0o7777) !== 0o644) throw new Error("Incorrect macOS unpacked asset permissions");
    }
  } finally {
    for (const fd of opened) fs.closeSync(fd);
  }
}
async function afterPack(context) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  equal(frontendInputs(), manifest.frontend.source, "Frontend source during packaging");
  equal(buildEnvironment(), manifest.frontend.environment, "Frontend build environment during packaging");
  equal(frontendOutput(manifest.frontend.source), manifest.frontend.output, "Frontend output during packaging");
  const current = packageInputs(context.electronPlatformName, context.packager.config, manifest.frontend.output);
  equal(current.inputs, manifest.inputs, "Complete source inventory during packaging");
  equal(current.payload, manifest.payload, "Complete resource inputs during packaging");
  const resources = context.electronPlatformName === "darwin"
    ? path.join(context.appOutDir, context.packager.appInfo.productFilename + ".app", "Contents", "Resources")
    : path.join(context.appOutDir, "resources");
  const archive = path.join(resources, "app.asar");
  verifyAppDependencies(archive);
  if (context.electronPlatformName === "win32") verifyWindowsUpdateMarker(resources, context.packager.config);
  const asar = require("@electron/asar");
  for (const [file, digest] of Object.entries(manifest.payload)) {
    const actual = file.startsWith("asar/") ? sha(asar.extractFile(archive, file.slice(5))) : sha256(path.join(resources, file.slice("resources/".length)));
    if (actual !== digest) throw new Error(`Packaged bytes differ from source: ${file}`);
  }
  for (const directory of manifest.resourceDirectories) {
    const prefix = "resources/" + directory + "/";
    const expected = Object.keys(manifest.payload).filter(file => file.startsWith(prefix)).sort();
    const actual = files(path.join(resources, directory)).map(file => "resources/" + path.relative(resources, file).replaceAll("\\", "/")).sort();
    equal(actual, expected, `Packaged ${directory} inventory`);
  }
  const packaged = JSON.parse(fs.readFileSync(path.join(resources, "release-identity.json"), "utf8"));
  equal(packaged, manifest, "Packaged identity");
  verifyPackagedWorkbench(resources, context, manifest);
  if (context.electronPlatformName === "darwin") verifyMacUnpackedAssets(resources, { manifest, prepare: true });
  if (context.electronPlatformName === "win32" && context.packager.forceCodeSigning) {
    const payload = await require("./windows-release-signing").signPackagedRuntimes(context.packager, resources, manifest);
    const signed = JSON.parse(fs.readFileSync(path.join(resources, "release-identity.json"), "utf8"));
    equal(signed, { ...manifest, payload }, "Signed packaged identity");
  }
  console.log(`Release source and payload identity verified: ${manifest.source_sha256}`);
}
module.exports = { beforePack, afterPack, recordFrontend, buildEnvironment, equal, hashes, files, packageInputs, excludeLocalResources,
  excludeLocalAppDependencies, verifyAppDependencies, windowsUpdateMarker, verifyWindowsUpdateMarker, verifyPackagedWorkbench,
  verifyMacWorkbenchBuildPaths, verifyMacUnpackedAssets };
if (require.main === module) recordFrontend(process.argv[2]);
