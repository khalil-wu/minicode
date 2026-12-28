"use strict";
const { desktopRoot } = require("../support/desktop");

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const registry = require("../../../backend/plugins/bundled/chrome/scripts/extension-ids.json");
const { ChromiumBrowserService, FAMILIES } = require("../../chromium-browser-service");

const extensionId = registry.browserExtensions[0].extensionIds[0];
const storeUrl = registry.browserExtensions[0].storeUrl;
async function fixture(t, overrides = {}) {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "minicode-chromium-status-"));
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  const calls = [];
  const service = new ChromiumBrowserService({ registry, platform: "linux", homeDir,
    env: { PATH: path.join(homeDir, "bin") }, runCommand: async (...args) => { calls.push(args); return { stdout: "" }; }, ...overrides });
  const root = path.join(homeDir, ".config", "google-chrome");
  const write = async (file, value) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, typeof value === "string" ? value : JSON.stringify(value)); };
  const extension = async (profile, entry = {}, key = "settings", filename = "Preferences") => {
    await fs.mkdir(path.join(profile, "Extensions", extensionId), { recursive: true });
    await write(path.join(profile, filename), { extensions: { [key]: { [extensionId]: entry } } });
  };
  const command = async name => { const program = path.join(homeDir, "bin", name); await write(program, "fixture"); await fs.chmod(program, 0o755); return program; };
  return { homeDir, root, service, calls, write, extension, command };
}

test("detects disabled extensions in every profile name, rather than only Default/Profile N", async t => {
  const { service, root, extension } = await fixture(t);
  await extension(path.join(root, "Personal Profile"), { state: 0, disable_reasons: [1] });
  assert.deepEqual(await service.getExtensionStatus({ browserFamily: "chrome" }), { installUrl: storeUrl, installedExtensionId: extensionId });
});

test("detects the root profile and opsettings without an enabled-state requirement", async t => {
  const { service, root, extension } = await fixture(t);
  await extension(root, {}, "opsettings", "Secure Preferences");
  assert.equal((await service.getExtensionStatus({ browserFamily: "chrome" })).installedExtensionId, extensionId);
});

for (const declaredPath of ["unpacked/browser", "registered/version"])
  test(`resolves declared extension path ${declaredPath} relative to the profile and Extensions`, async t => {
    const { service, root, write } = await fixture(t);
    const profile = path.join(root, "Portable");
    await write(path.join(profile, "Preferences"), { extensions: { settings: { [extensionId]: { path: ` ${declaredPath} ` } } } });
    await fs.mkdir(path.join(profile, declaredPath.startsWith("registered") ? "Extensions" : "", declaredPath), { recursive: true });
    assert.equal((await service.getExtensionStatus({ browserFamily: "chrome" })).installedExtensionId, extensionId);
  });

test("does not mistake an orphan extension directory for installed when a valid preference file is present", async t => {
  const { service, root, write } = await fixture(t);
  await fs.mkdir(path.join(root, "Default", "Extensions", extensionId), { recursive: true });
  await write(path.join(root, "Default", "Preferences"), {});
  assert.equal((await service.getExtensionStatus({ browserFamily: "chrome" })).installedExtensionId, null);
});

test("rejects an explicit null path entry even when the extension directory exists", async t => {
  const { service, root, extension } = await fixture(t);
  await extension(path.join(root, "Default"), { path: null });
  assert.equal((await service.getExtensionStatus({ browserFamily: "chrome" })).installedExtensionId, null);
});

for (const preferences of ["malformed", { extensions: { settings: null } }, { extensions: [] }])
  test(`uses directory fallback only when no preference document validates: ${JSON.stringify(preferences)}`, async t => {
    const { service, root, write } = await fixture(t);
    await fs.mkdir(path.join(root, "Default", "Extensions", extensionId), { recursive: true });
    await write(path.join(root, "Default", "Preferences"), preferences);
    assert.equal((await service.getExtensionStatus({ browserFamily: "chrome" })).installedExtensionId, extensionId);
  });

test("reads Preferences after a valid empty Secure Preferences document", async t => {
  const { service, root, write, extension } = await fixture(t);
  await extension(path.join(root, "Second Person"));
  await write(path.join(root, "Second Person", "Secure Preferences"), {});
  assert.equal((await service.getExtensionStatus({ browserFamily: "chrome" })).installedExtensionId, extensionId);
});

test("surfaces browser profile access denial as permission-denied and filesystem failures as unknown", async t => {
  for (const [code, detectionError] of [["EACCES", "permission-denied"], ["EPERM", "permission-denied"], ["EIO", "unknown"]]) {
    const service = new ChromiumBrowserService({ registry, platform: "linux", filesystem: { ...fs,
      readdir: async () => { throw Object.assign(new Error("Fixture browser data unavailable"), { code }); } } });
    assert.deepEqual(await service.getExtensionStatus({ browserFamily: "chrome" }), { installUrl: storeUrl, installedExtensionId: null, detectionError });
  }
});

test("selects the installed Linux channel containing the extension and preserves its exact command", async t => {
  const { service, homeDir, extension, command, calls } = await fixture(t);
  await command("google-chrome");
  const beta = await command("google-chrome-beta");
  await extension(path.join(homeDir, ".config", "google-chrome-beta", "Work"));
  await service.openExtensionSettings({ browserFamily: "chrome", extensionId: ` ${extensionId} ` });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], beta);
  assert.deepEqual(calls[0][1], [`chrome://extensions/?id=${extensionId}`]);
});

test("does not open another Linux channel when the detected extension's channel has no executable", async t => {
  const { service, homeDir, extension, command, calls } = await fixture(t);
  await command("google-chrome");
  await extension(path.join(homeDir, ".config", "google-chrome-for-testing", "Runner"));
  assert.equal((await service.getExtensionStatus({ browserFamily: "chrome" })).installedExtensionId, extensionId);
  await assert.rejects(service.openExtensionSettings({ browserFamily: "chrome", extensionId }), /not installed/);
  assert.deepEqual(calls, []);
});

test("uses configured Linux roots and lists only executable browser families", async t => {
  const { service, homeDir, extension, command } = await fixture(t);
  service.env.CHROME_CONFIG_HOME = path.join(homeDir, "chrome-config");
  service.env.XDG_CONFIG_HOME = path.join(homeDir, "xdg-config");
  await extension(path.join(homeDir, "chrome-config", "chromium", "Custom"));
  await command("chromium-browser");
  await command("brave-browser");
  assert.equal((await service.getExtensionStatus({ browserFamily: "chrome" })).installedExtensionId, extensionId);
  assert.deepEqual(await service.getInstalledBrowserFamilies(), ["chrome", "brave"]);
});

function windowsFilesystem() {
  const directories = new Set(), files = new Map();
  const normalize = value => path.win32.normalize(value).toLowerCase();
  const missing = () => Object.assign(new Error("Fixture path absent"), { code: "ENOENT" });
  const mkdir = input => {
    let value = normalize(input);
    while (!directories.has(value)) { directories.add(value); const parent = path.win32.dirname(value); if (parent === value) break; value = parent; }
  };
  const write = (file, content) => { mkdir(path.win32.dirname(file)); files.set(normalize(file), content); };
  return { mkdir, write, filesystem: {
    stat: async file => { const name = normalize(file); if (!directories.has(name) && !files.has(name)) throw missing(); return { isDirectory: () => directories.has(name) }; },
    access: async file => { if (!files.has(normalize(file))) throw missing(); },
    readFile: async file => { if (!files.has(normalize(file))) throw missing(); return files.get(normalize(file)); },
    readdir: async dir => {
      const name = normalize(dir); if (!directories.has(name)) throw missing();
      return [...directories].filter(item => path.win32.dirname(item) === name && item !== name).map(item => ({ name: path.win32.basename(item), isDirectory: () => true }));
    },
  } };
}

test("scans Local and Roaming Windows profiles and opens the detected browser's actual executable", async () => {
  const fixture = windowsFilesystem(), calls = [];
  const profile = "C:\\Users\\Person\\AppData\\Roaming\\Google\\Chrome\\User Data\\Work Profile";
  fixture.mkdir(path.win32.join(profile, "Extensions", extensionId));
  fixture.write(path.win32.join(profile, "Secure Preferences"), JSON.stringify({ extensions: { settings: { [extensionId]: {} } } }));
  const program = "C:\\Programs\\Google\\Chrome\\Application\\chrome.exe";
  fixture.write(program, "executable");
  const service = new ChromiumBrowserService({ registry, platform: "win32", homeDir: "C:\\Users\\Person",
    env: { LOCALAPPDATA: "C:\\Users\\Person\\AppData\\Local", APPDATA: "C:\\Users\\Person\\AppData\\Roaming", ProgramFiles: "C:\\Programs" },
    filesystem: fixture.filesystem, runCommand: async (...args) => { calls.push(args); return { stdout: "" }; } });
  assert.equal((await service.getExtensionStatus({ browserFamily: "chrome" })).installedExtensionId, extensionId);
  await service.openExtensionSettings({ browserFamily: "chrome", extensionId });
  assert.equal(calls[0][0], program);
  assert.deepEqual(calls[0][1], [`chrome://extensions/?id=${extensionId}`]);
});

test("uses Windows where.exe only for the requested family and never launches when no executable is found", async () => {
  const fixture = windowsFilesystem(), calls = [];
  const service = new ChromiumBrowserService({ registry, platform: "win32", env: { SystemRoot: "C:\\Windows" }, homeDir: "C:\\Users\\Person",
    filesystem: fixture.filesystem, runCommand: async (...args) => { calls.push(args); throw new Error("not found"); } });
  await assert.rejects(service.openUrl({ browserFamily: "edge", url: registry.browserExtensions[1].storeUrl }), /not installed/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "C:\\Windows\\System32\\where.exe");
  assert.deepEqual(calls[0][1], ["msedge.exe", "msedge"]);
});

test("opens macOS browser settings and store URLs using its exact bundle identifier", async t => {
  const { service, calls } = await fixture(t, { platform: "darwin" });
  await service.openExtensionSettings({ browserFamily: "brave", extensionId });
  await service.openUrl({ browserFamily: "brave", url: storeUrl });
  assert.deepEqual(calls.map(([program, args]) => [program, args]), [
    ["/usr/bin/open", ["-b", "com.brave.Browser", `brave://extensions/?id=${extensionId}`]],
    ["/usr/bin/open", ["-b", "com.brave.Browser", storeUrl]],
  ]);
});

test("detects macOS browser families by their native Spotlight bundle-id query", async t => {
  const { service, homeDir, calls } = await fixture(t, { platform: "darwin" });
  await fs.mkdir(path.join(homeDir, "Applications", "Google Chrome.app"), { recursive: true });
  service.runCommand = async (program, args) => {
    calls.push([program, args]);
    return { stdout: args[0] === 'kMDItemCFBundleIdentifier == "com.microsoft.edgemac"' ? " /Custom/Microsoft Edge.app \n" : "" };
  };
  assert.deepEqual(await service.getInstalledBrowserFamilies(), ["edge"]);
  assert.equal(calls.length, 5);
  assert.equal(calls[0][0], "/usr/bin/mdfind");
  assert.deepEqual(calls[0][1], ['kMDItemCFBundleIdentifier == "com.google.Chrome"']);
});

test("validates families, extension ids and URLs before any browser launch", async t => {
  const { service, calls } = await fixture(t, { platform: "darwin" });
  for (const browserFamily of ["safari", "not-a-browser", null]) await assert.rejects(service.getExtensionStatus({ browserFamily }), /Invalid Chromium browser family/);
  for (const id of ["bad", "z".repeat(32), "a".repeat(33), null]) await assert.rejects(service.openExtensionSettings({ browserFamily: "chrome", extensionId: id }), /Invalid Chromium extension id/);
  for (const url of ["http://example.test", "javascript:alert(1)", "chrome://settings", "edge://extensions"]) await assert.rejects(service.openUrl({ browserFamily: "chrome", url }), /Invalid Chromium browser URL/);
  assert.deepEqual(calls, []);
  await service.openUrl({ browserFamily: "chrome", url: "chrome://extensions" });
  assert.deepEqual(calls[0][1], ["-b", "com.google.Chrome", "chrome://extensions"]);
  assert.deepEqual(FAMILIES, ["chrome", "edge", "brave", "opera", "vivaldi"]);
});

test("loads the real bundled registry on demand", async () => {
  const service = new ChromiumBrowserService({ registryPath: path.join(desktopRoot, "../backend/plugins/bundled/chrome/scripts/extension-ids.json"), platform: "unsupported" });
  assert.deepEqual(await service.getExtensionStatus({ browserFamily: "chrome" }), { installUrl: storeUrl, installedExtensionId: null });
  await assert.rejects(service.openUrl({ browserFamily: "chrome", url: storeUrl }), /only supported on macOS, Windows, and Linux/);
});
