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

// --use-mock-keychain is Chromium-only. The Python sidecar inherits the
// launch environment and has its own keyring backend.
function isolatedCredentialEnv() {
  if (process.platform !== "darwin") return {};
  return {
    MINICODE_CREDENTIALS_STORE: "ephemeral",
    CODEX_CREDENTIALS_STORE: "ephemeral",
    PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring",
  };
}

// The test owner must set these paths before the desktop creates a session.
function configureIsolatedElectron(app) {
  // Fail before loading the desktop or creating a session. Redirecting HOME
  // alone does not isolate macOS Keychain services.
  if (process.platform === "darwin" && (!app.commandLine.hasSwitch("use-mock-keychain")
    || !process.env.MINICODE_USER_DATA_DIR
    || app.commandLine.getSwitchValue("user-data-dir") !== process.env.MINICODE_USER_DATA_DIR)) {
    throw new Error("Offscreen desktop tests require an isolated profile and the macOS test keychain");
  }
  // Test code must never change the user's default protocol handler.
  app.setAsDefaultProtocolClient = () => false;
  const isolationRoot = process.env.MINICODE_E2E_ISOLATION_ROOT;
  if (!isolationRoot) return;
  const root = fs.realpathSync(isolationRoot);
  const device = fs.statSync(root).dev;
  function ownedDirectory(value) {
    if (!value || !path.isAbsolute(value)) throw new Error(`Expected an absolute test path: ${value}`);
    const directory = fs.realpathSync(value);
    if (directory !== path.resolve(value) || !directory.startsWith(root + path.sep) || fs.statSync(directory).dev !== device) {
      throw new Error(`Desktop test path escapes ${root}: ${value}`);
    }
    return directory;
  }
  const home = ownedDirectory(process.env.HOME);
  const temporary = ownedDirectory(os.tmpdir());
  if (process.platform === "darwin" && (process.env.MAC_CHROMIUM_TMPDIR !== temporary || !/^[\x20-\x7e]{1,64}$/.test(temporary))) {
    throw new Error("Set MAC_CHROMIUM_TMPDIR before launch to the same short ASCII directory as TMPDIR");
  }
  const profile = ownedDirectory(process.env.MINICODE_USER_DATA_DIR);
  function subdirectory(parent, name) {
    const directory = path.join(parent, name);
    fs.mkdirSync(directory, { recursive: true });
    return ownedDirectory(directory);
  }
  app.setPath("home", home);
  app.setPath("temp", temporary);
  app.setPath("appData", subdirectory(home, "app-data"));
  app.setPath("documents", subdirectory(home, "Documents"));
  app.setPath("downloads", subdirectory(home, "Downloads"));
  app.setPath("sessionData", subdirectory(profile, "session-data"));
  app.setPath("crashDumps", subdirectory(profile, "crash-dumps"));
  app.setAppLogsPath(subdirectory(profile, "logs"));
  app.commandLine.appendSwitch("disk-cache-dir", subdirectory(profile, "disk-cache"));
}

module.exports = { isolatedElectronArgs, isolatedCredentialEnv, configureIsolatedElectron };
