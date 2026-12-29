const { app } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Fail before loading the desktop or creating a session. Redirecting HOME
// alone does not isolate macOS Keychain services.
if (process.platform === "darwin" && (!app.commandLine.hasSwitch("use-mock-keychain")
  || !process.env.MINICODE_USER_DATA_DIR
  || app.commandLine.getSwitchValue("user-data-dir") !== process.env.MINICODE_USER_DATA_DIR)) {
  throw new Error("Offscreen desktop tests require an isolated profile and the macOS test keychain");
}

// Keep every Electron path in the test run when running on a mounted volume.
const isolationRoot = process.env.MINICODE_E2E_ISOLATION_ROOT;
if (isolationRoot) {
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
  // An offscreen run must leave the host's Launch Services defaults alone.
  app.setAsDefaultProtocolClient = () => false;
}

// Exercise the production desktop without showing or focusing its test window.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.on("browser-window-created", (_, window) => {
  window.show = () => {};
  window.showInactive = () => {};
  window.setBounds({ x: -16000, y: -16000, width: 1246, height: 911 });
  window.webContents.setBackgroundThrottling(false);
});
require(path.resolve(__dirname, "../../../../desktop/main.js"));
