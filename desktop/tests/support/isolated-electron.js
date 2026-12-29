"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Only for disposable test data. Electron 43 checks this switch on both
// sync OSCrypt and async KeychainKeyProvider paths, before app readiness.
// A mock keychain cannot protect credentials in a real profile.
function isolatedElectronArgs(entry, profile) {
  if (process.platform !== "darwin") return [entry];
  if (!profile || !path.isAbsolute(profile)) throw new Error("Expected an absolute test profile");
  const root = process.env.MINICODE_E2E_ISOLATION_ROOT;
  if (root !== undefined && !path.isAbsolute(root)) throw new Error("Expected an absolute test root");
  const directory = path.resolve(profile);
  const allowed = path.resolve(root ?? os.tmpdir());
  const base = fs.realpathSync(allowed);
  // Some fixtures canonicalize os.tmpdir() before creating their profile.
  // Allow both spellings of the default only, never links inside it.
  const parent = root === undefined && directory.startsWith(base + path.sep) ? base : allowed;
  const relative = path.relative(parent, directory);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error("Expected a disposable Electron profile under the test root");
  }
  const stats = fs.statSync(base);
  if (!stats.isDirectory() || (root !== undefined && base !== allowed)) {
    throw new Error("Expected a test root directory without symlinks");
  }
  const device = stats.dev;
  let child = base;
  for (const part of relative.split(path.sep)) {
    child = path.join(child, part);
    const stat = fs.lstatSync(child, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.dev !== device)) {
      throw new Error("Electron test profile must stay on the test volume without symlinks");
    }
  }
  return ["--use-mock-keychain", "--user-data-dir=" + directory, entry];
}

module.exports = { isolatedElectronArgs };
