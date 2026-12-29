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

function testDirectories(launch = process.env) {
  const requested = launch.MINICODE_E2E_ISOLATION_ROOT;
  if (requested === undefined) return null;
  if (!path.isAbsolute(requested)) throw new Error("Expected an absolute test root");
  const root = fs.realpathSync(requested);
  if (root !== path.resolve(requested)) throw new Error("Expected a test root directory without symlinks");
  const device = fs.statSync(root).dev;
  function ownedDirectory(value) {
    if (!value || !path.isAbsolute(value)) throw new Error(`Expected an absolute test path: ${value}`);
    const directory = path.resolve(value);
    if (directory.startsWith(root + path.sep) && fs.realpathSync(directory) === directory) {
      const stats = fs.statSync(directory);
      if (stats.dev === device && stats.isDirectory()) return directory;
    }
    throw new Error(`Desktop test path escapes ${root}: ${value}`);
  }
  function subdirectory(parent, name) {
    const directory = path.join(parent, name);
    fs.mkdirSync(directory, { recursive: true });
    return ownedDirectory(directory);
  }
  return { home: ownedDirectory(launch.HOME), ownedDirectory, subdirectory };
}

// --use-mock-keychain is Chromium-only. The Python sidecar inherits the
// launch environment and has its own keyring backend.
function isolatedCredentialEnv(launch = process.env, paths = testDirectories(launch)) {
  const env = process.platform === "darwin" ? {
    MINICODE_CREDENTIALS_STORE: "ephemeral",
    CODEX_CREDENTIALS_STORE: "ephemeral",
    PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring",
  } : {};
  if (!paths) return env;
  // The native app-server probes the public plugin repository on startup,
  // even when signed out. Keep local-only tests from starting Git transports
  // or credential prompts. An inherited ban on file transport must stay in place.
  const allowed = launch.GIT_ALLOW_PROTOCOL;
  return {
    ...env,
    CODEX_HOME: launch.CODEX_HOME === undefined
      ? paths.subdirectory(paths.home, ".codex") : paths.ownedDirectory(launch.CODEX_HOME),
    GIT_ALLOW_PROTOCOL: allowed === undefined || allowed.split(":").includes("file") ? "file" : "",
    GIT_TERMINAL_PROMPT: "0",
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
  const paths = testDirectories();
  if (!paths) return;
  const { home, ownedDirectory, subdirectory } = paths;
  const temporary = ownedDirectory(os.tmpdir());
  if (process.platform === "darwin" && (process.env.MAC_CHROMIUM_TMPDIR !== temporary || !/^[\x20-\x7e]{1,64}$/.test(temporary))) {
    throw new Error("Set MAC_CHROMIUM_TMPDIR before launch to the same short ASCII directory as TMPDIR");
  }
  const profile = ownedDirectory(process.env.MINICODE_USER_DATA_DIR);
  Object.assign(process.env, isolatedCredentialEnv(process.env, paths));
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

function observePrimaryWindowHide(window, didHide) {
  if (!process.env.MINICODE_E2E_ISOLATION_ROOT) {
    window.once("hide", didHide);
    return;
  }
  // Exercise a real visible → hidden transition without taking keyboard focus.
  window.setPosition(-16000, -16000);
  window.show = () => window.showInactive();
  window.setFocusable(false);
  let reported = false;
  function report() {
    if (reported) return;
    reported = true;
    didHide();
  }
  window.once("hide", report);
  if (process.platform !== "darwin") return;
  // An occluded, off-display NSWindow can omit both show and hide events.
  // Observe its state across the real production close handler. A destroyed
  // or already hidden window must not satisfy the close-to-hide assertion.
  window.once("close", () => {
    if (!window.isVisible()) return;
    setImmediate(() => {
      if (!window.isDestroyed() && !window.isVisible()) report();
    });
  });
}

module.exports = { isolatedElectronArgs, isolatedCredentialEnv, configureIsolatedElectron, observePrimaryWindowHide };
