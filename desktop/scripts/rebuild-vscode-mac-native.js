"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

// The pinned VS Code REH build uses Node in remote/ and Electron for
// extensions/git. Keep those ABIs separate. Header digests are from each
// release's SHASUMS256.txt, not the installed MiniCode desktop Electron.
const targets = [
  {
    directory: "remote", importer: ".", runtime: "node", version: "24.22.3",
    lockfileSHA256: "32b70b94a521326032282c9b00f0e8fd8d30115ac6fd0c82d3413951f2986a63",
    url: "https://nodejs.org/dist/v24.22.3/node-v24.22.3-headers.tar.gz",
    sha256: "bc93bde109befc916a62348caae708a48f9550150d786398fea2d773607c18da",
    packages: {
      "kerberos": ["kerberos.node"], "@vscode/native-watchdog": ["watchdog.node"],
      "@vscode/fs-copyfile": ["vscode_fs.node"], "@vscode/spdlog": ["spdlog.node"],
      "node-pty": ["pty.node", "spawn-helper"], "@parcel/watcher": ["watcher.node"],
    },
  },
  {
    directory: ".", importer: "extensions/git", runtime: "electron", version: "43.8.13",
    lockfileSHA256: "4a515bb782e8544cbb4ce580f1e6747a0541c35ecd6952764c4010f1d60caddf",
    url: "https://artifacts.electronjs.org/headers/dist/v43.8.13/node-v43.8.13-headers.tar.gz",
    sha256: "83e77de031dad39c023a8b50149b9382b43daf20ecfaa291a8cbcd02ea34ae1c",
    packages: { "@vscode/fs-copyfile": ["vscode_fs.node"] },
  },
];

const sha256 = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

function lockedPackage(lock, name, version) {
  const key = name + "@" + version;
  const integrity = lock.packages[key]?.resolution?.integrity;
  if (!version || !/^sha512-[A-Za-z0-9+/]+=*$/.test(integrity || "")) {
    throw new Error("Missing VS Code native source integrity for " + name);
  }
  return { name, version, integrity, url: "https://registry.npmjs.org/" + name + "/-/" + name.split("/").at(-1) + "-" + version + ".tgz" };
}

async function extractVerified(tar, archives, work, pin, destination, signal) {
  let archive = archives.get(pin.url);
  if (!archive) {
    const response = await fetch(pin.url, { signal, redirect: "error" });
    if (!response.ok) throw new Error("VS Code native build download failed: " + response.status);
    archive = Buffer.from(await response.arrayBuffer());
  }
  if (pin.sha256 ? sha256(archive) !== pin.sha256
    : "sha512-" + crypto.createHash("sha512").update(archive).digest("base64") !== pin.integrity) {
    throw new Error("VS Code native build integrity differs for " + (pin.name || pin.runtime));
  }
  const file = path.join(work, sha256(pin.url) + ".tgz");
  if (!archives.has(pin.url)) {
    await fs.writeFile(file, archive, { flag: "wx" });
    let unsupported = false;
    await tar.t({ strict: true, file, onReadEntry(entry) {
      if (path.isAbsolute(entry.path) || entry.path.split("/").includes("..") || !["File", "Directory"].includes(entry.type)) {
        unsupported = true;
      }
    } });
    if (unsupported) throw new Error("Unsupported VS Code native source archive entry");
    archives.set(pin.url, archive);
  } else if (!archive.equals(await fs.readFile(file))) {
    throw new Error("VS Code native source archive changed during the build");
  }
  await fs.mkdir(destination, { recursive: true });
  await tar.x({ strict: true, file, cwd: destination, strip: 1,
    filter: name => !/^package\/(prebuilds|build|node_modules)(\/|$)/.test(name) });
  if (pin.name) {
    const pkg = JSON.parse(await fs.readFile(path.join(destination, "package.json"), "utf8"));
    if (pkg.name !== pin.name || pkg.version !== pin.version) throw new Error("VS Code native source identity differs");
  }
}

// pnpm links packages within a workspace. Never follow an absolute link back
// into the original checkout or replace an output outside the disposable copy.
async function stageNativeOutput(snapshot, relative, output, pin) {
  const destination = path.join(snapshot, relative);
  const directory = await fs.realpath(path.dirname(destination));
  const source = await fs.lstat(output);
  if (!directory.startsWith(snapshot + path.sep) || !(await fs.lstat(destination)).isFile() ||
      !output.startsWith(path.join(path.dirname(snapshot), "mac-native") + path.sep) ||
      await fs.realpath(output) !== output || !source.isFile() || source.dev !== (await fs.stat(snapshot)).dev) {
    throw new Error("Invalid VS Code native output in the isolated build");
  }
  const manifest = path.join(directory, "../../package.json");
  if (!(await fs.lstat(manifest)).isFile()) throw new Error("Expected a regular VS Code native package manifest");
  const pkg = JSON.parse(await fs.readFile(manifest, "utf8"));
  if (pkg.name !== pin.name || pkg.version !== pin.version) throw new Error("Installed VS Code native dependency differs");
  const digest = sha256(await fs.readFile(output));
  await fs.rename(output, path.join(directory, path.basename(destination)));
  return digest;
}

function nativeBuildArgs(name, headers, { runtime, target, forceProcessConfig }) {
  const args = [require.resolve("node-gyp/bin/node-gyp.js"), "rebuild", "--release", "--arch=arm64",
    "--nodedir=" + headers, "--target=" + target, "--runtime=" + runtime];
  if (forceProcessConfig) args.push("--force-process-config");
  // This package's default runtime loader looks for libgssapi_krb5.so.2.
  // Its macOS link-time branch uses the Kerberos framework from the SDK.
  if (name === "kerberos") args.push("--kerberos_use_rtld=false");
  return args;
}

async function rebuildMacWorkbench(buildRoot, node, env, signal, readLock, run) {
  const snapshot = path.join(buildRoot, "vscode");
  if (await fs.realpath(snapshot) !== snapshot) throw new Error("Expected an isolated VS Code build snapshot");
  const work = path.join(buildRoot, "mac-native"), archives = new Map(), outputs = {};
  await fs.mkdir(work);
  const tar = require(require.resolve("tar", { paths: [snapshot] }));
  for (const target of targets) {
    const { runtime, directory, importer, version, lockfileSHA256 } = target;
    const { nativeBuild } = JSON.parse(await fs.readFile(path.join(snapshot, directory, "package.json"), "utf8"));
    if (nativeBuild?.runtime !== runtime || nativeBuild.target !== version) throw new Error("VS Code native target differs");
    const lock = await readLock({ lockfile: path.join(directory, "pnpm-lock.yaml"), lockfileSHA256 });
    const headers = path.join(work, runtime + "-headers");
    await extractVerified(tar, archives, work, target, headers, signal);
    for (const [name, binaries] of Object.entries(target.packages)) {
      signal?.throwIfAborted();
      const pin = lockedPackage(lock, name, lock.importers[importer].dependencies[name]?.version);
      const pkg = path.join(work, runtime, name);
      await extractVerified(tar, archives, work, pin, pkg, signal);
      const addon = lock.snapshots[name + "@" + pin.version].dependencies?.["node-addon-api"];
      if (addon) await extractVerified(tar, archives, work, lockedPackage(lock, "node-addon-api", addon),
        path.join(pkg, "node_modules/node-addon-api"), signal);
      // Run the original binding.gyp directly, without npm install hooks or
      // prebuilt fallbacks. -S omits debug map paths at link time, before
      // the upstream REH task, receipt generation or signing.
      await run(node, nativeBuildArgs(name, headers, nativeBuild),
        { cwd: pkg, env: { ...env, LDFLAGS: ((env.LDFLAGS || "") + " -Wl,-S").trim() }, signal });
      for (const binary of binaries) {
        const file = path.posix.join(importer, "node_modules", name, "build/Release", binary);
        outputs[file] = await stageNativeOutput(snapshot, path.join(directory, file), path.join(pkg, "build/Release", binary), pin);
      }
    }
  }
  return outputs;
}

function verifyMacWorkbenchOutputs(files, outputs) {
  for (const { importer, packages } of targets) {
    for (const [name, binaries] of Object.entries(packages)) {
      for (const binary of binaries) {
        const file = path.posix.join(importer, "node_modules", name, "build/Release", binary);
        if (!outputs[file] || files[file] !== outputs[file]) {
          throw new Error("Packaged VS Code native dependency differs from its source build: " + file);
        }
      }
    }
  }
}

module.exports = { rebuildMacWorkbench, verifyMacWorkbenchOutputs, stageNativeOutput, nativeBuildArgs, lockedPackage, extractVerified };
