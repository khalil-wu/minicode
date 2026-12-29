"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const testDirectories = [];
function makeTestDirectory(prefix) {
  const directory = fs.mkdtempSync(prefix);
  testDirectories.push(directory);
  return directory;
}
test.after(() => { for (const directory of testDirectories) fs.rmSync(directory, { recursive: true, force: true }); });
const { browserUseDocument, browserUseSettings } = require("../support/browser-use-fixtures");
const {
  availableDownloadPathIn,
  assertNavigationUrl,
  getBrowserSettings,
  getSitePolicy,
  init,
  isAllowedNavigationUrl,
  makeNetworkLogEntry,
  normalizeBrowserSettings,
  normalizeViewBounds,
  setBrowserSettings,
  setSitePolicy,
  assessNavigationTarget,
  assessNavigationTargetForRequest,
  actualPeerNavigationError,
} = require("../../embedded-browser-manager");

test("embedded browser only accepts web navigation targets", () => {
  assert.equal(isAllowedNavigationUrl("https://example.com/path"), true);
  assert.equal(isAllowedNavigationUrl("http://127.0.0.1:5173"), true);
  assert.equal(isAllowedNavigationUrl("about:blank"), true);
  assert.equal(isAllowedNavigationUrl("file:///C:/secret.txt"), false);
  assert.equal(isAllowedNavigationUrl("javascript:alert(1)"), false);
  assert.throws(() => assertNavigationUrl("file:///C:/secret.txt"), /Only HTTP and HTTPS/);
});

test("embedded browser blocks private and credential-bearing navigation", () => {
  init({
    assessBrowserNavigationPolicy: (url) => ({
      url,
      host: new URL(url).hostname,
      risk: "private_or_local",
      requiresPrivateNetworkApproval: /^(?:192\.168\.|169\.254\.)/.test(new URL(url).hostname),
    }),
    isOwnedPreviewUrl: () => false,
  });
  assert.equal(assessNavigationTarget("https://example.com/docs").allowed, true);
  assert.equal(assessNavigationTarget("http://192.168.1.20/admin", "conv-a").allowed, false);
  assert.equal(assessNavigationTarget("http://169.254.169.254/latest/meta-data", "conv-a").allowed, false);
  assert.equal(assessNavigationTarget("https://user:pass@example.com/").allowed, false);
  const local = assessNavigationTarget("http://localhost:5173/", "conv-a");
  assert.equal(local.allowed, false);
  assert.equal(local.requiresPrivateNetworkApproval, true);
});

test("embedded browser allows only conversation-owned local previews without a prompt", () => {
  init({
    isOwnedPreviewUrl: (url, conversationId) => (
      conversationId === "conv-preview" && new URL(url).port === "5173"
    ),
  });
  assert.equal(assessNavigationTarget("http://localhost:5173/", "conv-preview").allowed, true);
  assert.equal(assessNavigationTarget("http://localhost:5173/", "conv-other").allowed, false);
  init({ isOwnedPreviewUrl: () => false });
});

test("embedded browser DNS and connected-peer checks fail closed", async () => {
  init({
    lookupHostAddresses: async () => [{ address: "10.0.0.8", family: 4 }],
    isOwnedPreviewUrl: () => false,
  });
  const rebound = await assessNavigationTargetForRequest("https://preview.example/app", "conv-a");
  assert.equal(rebound.allowed, false);
  assert.equal(rebound.requiresPrivateNetworkApproval, true);

  init({ lookupHostAddresses: async () => { throw new Error("dns unavailable"); } });
  const unknown = await assessNavigationTargetForRequest("https://docs.example/app", "conv-a");
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.risk, "unverified");

  const entry = { conversationId: "conv-a", approvedPrivateOrigins: new Set() };
  assert.match(
    actualPeerNavigationError(entry, "https://preview.example/app", "169.254.169.254"),
    /private peer/,
  );
  assert.equal(
    actualPeerNavigationError(
      entry,
      "https://preview.example/app",
      "127.0.0.1",
      "PROXY 127.0.0.1:7897",
    ),
    "",
  );
  assert.match(
    actualPeerNavigationError(
      entry,
      "https://preview.example/app",
      "169.254.169.254",
      "DIRECT",
    ),
    /private peer/,
  );
  entry.approvedPrivateOrigins.add("https://preview.example");
  assert.equal(
    actualPeerNavigationError(entry, "https://preview.example/app", "169.254.169.254"),
    "",
  );
  init({ lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }] });
});

test("embedded browser bounds compensate for renderer zoom and stay clipped", () => {
  assert.deepEqual(
    normalizeViewBounds(
      { x: 1000, y: 120, width: 600, height: 700 },
      { width: 1800, height: 1000 },
      1.1,
    ),
    { x: 1100, y: 132, width: 660, height: 770 },
  );
  assert.deepEqual(
    normalizeViewBounds(
      { x: 1500, y: 900, width: 800, height: 500 },
      { width: 1800, height: 1000 },
      1,
    ),
    { x: 1500, y: 900, width: 300, height: 100 },
  );
});

test("embedded browser exposes a stable target list for frontend hydration", () => {
  const manager = require("../../embedded-browser-manager");
  manager.init({ getWindowByInstanceId: (instance) => instance === "fixture-window" ? { isDestroyed: () => false } : null });
  assert.equal(typeof manager.listTargets, "function");
  assert.deepEqual(manager.listTargets("conv-browser-owner", "fixture-window"), []);
  assert.throws(() => manager.listTargets(), /conversation owner/i);
});

test("embedded browser network diagnostics retain only safe request metadata", () => {
  const entry = makeNetworkLogEntry({
    url: "https://example.com/api/tasks",
    method: "POST",
    statusCode: 201,
    resourceType: "xhr",
    fromCache: true,
    requestHeaders: { authorization: "secret" },
  }, "");

  assert.deepEqual({ ...entry, timestamp: 0 }, {
    url: "https://example.com/api/tasks",
    method: "POST",
    statusCode: 201,
    resourceType: "xhr",
    fromCache: true,
    error: "",
    timestamp: 0,
  });
  assert.ok(Number.isFinite(entry.timestamp));
});

test("embedded browser settings normalize origins and supported permissions", () => {
  assert.deepEqual(normalizeBrowserSettings({
    downloadPolicy: "unsafe",
    sitePermissions: {
      "https://example.com/path": ["media", "media", "unknown"],
      "file:///C:/secret": ["notifications"],
    },
  }), {
    promptForDownloadLocation: false,
    downloadDirectory: null,
    browserEnabled: true, deviceToolbarAlwaysOnNewTabs: false,
    sitePermissions: { "https://example.com": ["media"] }, browserUse: browserUseDocument(),
  });
});

test("embedded browser settings persist per origin", () => {
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-browser-settings-"));
  const settingsFile = path.join(root, "browser-settings.json");
  init({ browserSettingsPath: settingsFile });

  setBrowserSettings({ promptForDownloadLocation: false });
  setBrowserSettings({ origin: "https://example.com/page", permission: "notifications", allowed: true });

  assert.deepEqual(getBrowserSettings("https://example.com/other"), {
    promptForDownloadLocation: false,
    downloadDirectory: null,
    browserEnabled: true, deviceToolbarAlwaysOnNewTabs: false,
    browserUse: browserUseSettings(), extensions: { enabled: false },
    origin: "https://example.com",
    permissions: ["notifications"],
  });
  assert.throws(
    () => setBrowserSettings({ origin: "file:///C:/secret", permission: "media", allowed: true }),
    /valid HTTP or HTTPS origin/,
  );

  // Managed browserUse requirements enforce enterprise policy in embedded-browser-manager end-to-end
  init({
    browserSettingsPath: settingsFile,
    getBrowserUseRequirements: () => ({ allowGlobalPersistentApproval: false, allowFullCdp: false }),
  });
  try {
    assert.throws(
      () => setBrowserSettings({ browserUse: { operation: "preferences", chromeHistoryApprovalMode: "neverAsk" } }),
      /enterprise policy/,
    );
    assert.throws(
      () => setBrowserSettings({ browserUse: { operation: "preferences", fullCdpAccessEnabled: true } }),
      /enterprise policy/,
    );
    assert.throws(
      () => setBrowserSettings({ browserUse: { operation: "default", resource: "origin", value: "allow" } }),
      /enterprise policy/,
    );
    assert.equal(getBrowserSettings().browserUse.defaults.fullCdp, "block");
  } finally {
    init({
      browserSettingsPath: settingsFile,
      getBrowserUseRequirements: () => ({ allowGlobalPersistentApproval: true, allowFullCdp: true }),
    });
  }
});

test("browser settings publish only after the settings file is committed", (t) => {
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-browser-save-failure-"));
  const settingsFile = path.join(root, "browser-settings.json");
  init({ browserSettingsPath: settingsFile });
  setBrowserSettings({ promptForDownloadLocation: true });
  setBrowserSettings({ origin: "https://example.com", permission: "notifications", allowed: true });
  const stored = fs.readFileSync(settingsFile, "utf8");
  t.mock.method(fs, "renameSync", () => { throw new Error("settings disk failure"); });
  assert.throws(() => setBrowserSettings({ promptForDownloadLocation: false }), /settings disk failure/);
  assert.throws(() => setBrowserSettings({ origin: "https://example.com", permission: "media", allowed: true }), /settings disk failure/);
  assert.deepEqual(getBrowserSettings("https://example.com"), {
    browserEnabled: true, deviceToolbarAlwaysOnNewTabs: false,
    downloadDirectory: null,
    promptForDownloadLocation: true, browserUse: browserUseSettings(), extensions: { enabled: false },
    origin: "https://example.com", permissions: ["notifications"],
  });
  assert.equal(fs.readFileSync(settingsFile, "utf8"), stored);
});

test("allowed downloads never overwrite an existing filename", () => {
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-browser-download-"));
  fs.writeFileSync(path.join(root, "report.pdf"), "one");
  fs.writeFileSync(path.join(root, "report (1).pdf"), "two");

  assert.equal(availableDownloadPathIn(root, "../report.pdf"), path.join(root, "report (2).pdf"));
});

test("download removal and bulk clear preserve records on write failure for retry without deleting downloaded files", async (t) => {
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-download-retry-"));
  t.after(() => { try { fs.chmodSync(root, 0o700); } catch {} });
  const settingsFile = path.join(root, "browser-settings.json");
  const downloadsFile = path.join(root, "browser-downloads.json");
  const downloadedFile = path.join(root, "artifact.txt");
  fs.writeFileSync(downloadedFile, "payload", "utf8");
  const record = {
    id: "dl-retry-1",
    filename: "artifact.txt",
    url: "https://example.com/artifact.txt",
    path: downloadedFile,
    conversationId: "conv-1",
    windowInstanceId: "win-1",
    state: "completed",
    receivedBytes: 7,
    totalBytes: 7,
    startedAt: 1000,
  };
  fs.writeFileSync(downloadsFile, JSON.stringify([record]), "utf8");
  const events = [];
  const win = { isDestroyed: () => false, webContents: { send: (...args) => events.push(args) } };
  const manager = require("../../embedded-browser-manager");
  manager.init({ browserSettingsPath: settingsFile, getMainWindows: () => [win] });
  assert.equal(manager.listDownloads().length, 1);

  fs.chmodSync(root, 0o500);
  await assert.rejects(() => manager.runDownloadAction({ action: "remove", id: record.id }), /EACCES|permission|operation not permitted/i);
  await assert.rejects(() => manager.clearBrowsingData(["downloads"]), /EACCES|permission|operation not permitted/i);
  const vm = require("node:vm");
  const historyBox = { exports: {} };
  const historyPath = path.join(root, "browser-history.json");
  const histFilename = require.resolve("../../browser-history");
  vm.runInNewContext(fs.readFileSync(histFilename, "utf8"), {
    module: historyBox, exports: historyBox.exports,
    require: name => (name === "./utils" ? require("../../utils") : requireDesktop(name)),
    __dirname: path.dirname(histFilename), __filename: histFilename, process, console, Buffer, URL, setTimeout, clearTimeout,
  }, { filename: histFilename });
  fs.chmodSync(root, 0o700);
  historyBox.exports.init(historyPath);
  historyBox.exports.recordVisit("https://clear-check.example/", "Clear Check", "user");
  historyBox.exports.flushSync();
  manager.init({ browserHistory: historyBox.exports });
  fs.chmodSync(root, 0o500);
  await assert.rejects(() => manager.clearBrowsingData(["history"]), /EACCES|permission|operation not permitted/i);
  fs.chmodSync(root, 0o700);
  assert.equal(historyBox.exports.search().length, 1);

  assert.equal(events.length, 0);
  assert.equal(manager.listDownloads().length, 1);
  assert.equal(JSON.parse(fs.readFileSync(downloadsFile, "utf8")).length, 1);

  await manager.runDownloadAction({ action: "remove", id: record.id });
  assert.equal(manager.listDownloads().length, 0);
  assert.equal(JSON.parse(fs.readFileSync(downloadsFile, "utf8")).length, 0);
  assert.equal(fs.readFileSync(downloadedFile, "utf8"), "payload");
  assert.equal(events.at(-1)[0], "minicode:embeddedBrowser:downloadsChanged");
  assert.equal(events.at(-1)[1].length, 0);

  await manager.clearBrowsingData(["history"]);
  assert.equal(historyBox.exports.search().length, 0);
  assert.equal(JSON.parse(fs.readFileSync(historyPath, "utf8")).length, 0);
});

test("history removal and clear fail durably on permission error and survive retry after restart", async (t) => {
  const vm = require("node:vm");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-history-durable-"));
  t.after(() => { try { fs.chmodSync(root, 0o700); } catch {} });
  const historyPath = path.join(root, "browser-history.json");

  function loadHistory(fsOverride = fs) {
    const filename = require.resolve("../../browser-history");
    const box = { exports: {} };
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
      module: box, exports: box.exports,
      require: name => (name === "node:fs" ? fsOverride : name === "./utils" ? require("../../utils") : requireDesktop(name)),
      __dirname: path.dirname(filename), __filename: filename, process, console, Buffer, URL, setTimeout, clearTimeout,
    }, { filename });
    return box.exports;
  }

  const history = loadHistory();
  history.init(historyPath);
  const first = history.recordVisit("https://history.example/a", "First", "user");
  const second = history.recordVisit("https://history.example/b", "Second", "agent");
  assert.equal(await history.flush(), true);

  fs.chmodSync(root, 0o500);
  assert.throws(() => history.remove([first]), /EACCES|permission|operation not permitted/i);
  assert.equal(history.search().length, 2);
  assert.throws(() => history.clear(), /EACCES|permission|operation not permitted/i);
  assert.equal(history.search().length, 2);
  history.recordVisit("https://history.example/c", "Pending Debounce", "user");
  await assert.rejects(() => history.flush(), /EACCES|permission|operation not permitted/i);
  fs.chmodSync(root, 0o700);

  history.remove([first]);
  assert.deepEqual(history.search().map(item => item.id).includes(first), false);
  const reopenedAfterRemove = loadHistory();
  reopenedAfterRemove.init(historyPath);
  assert.equal(reopenedAfterRemove.search().some(item => item.id === first), false);

  history.clear();
  const reopenedAfterClear = loadHistory();
  reopenedAfterClear.init(historyPath);
  assert.equal(reopenedAfterClear.search().length, 0);
  assert.equal(second !== first, true);
});

test("history synchronous quit flush cannot be overwritten by an older paused async rename", async () => {
  const vm = require("node:vm");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-history-order-"));
  const file = path.join(root, "ordered-history.json");

  let releaseRename;
  let renameEntered;
  const gate = new Promise(resolve => { releaseRename = resolve; });
  const entered = new Promise(resolve => { renameEntered = resolve; });
  const hookedFs = Object.create(fs);
  Object.defineProperty(hookedFs, "promises", {
    value: {
      ...fs.promises,
      async rename(...args) {
        renameEntered();
        await gate;
        return fs.promises.rename(...args);
      },
    },
  });

  const filename = require.resolve("../../browser-history");
  const box = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module: box, exports: box.exports,
    require: name => (name === "node:fs" ? hookedFs : name === "./utils" ? require("../../utils") : requireDesktop(name)),
    __dirname: path.dirname(filename), __filename: filename, process, console, Buffer, URL, setTimeout, clearTimeout,
  }, { filename });

  const history = box.exports;
  history.init(file);
  history.recordVisit("https://ordered.example/1", "Older Visit", "user");
  const olderFlush = history.flush();
  await entered;

  history.recordVisit("https://ordered.example/2", "Latest Before Quit", "user");
  assert.equal(history.flushSync(), true);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).length, 2);

  releaseRename();
  await olderFlush;
  const afterOldRename = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(afterOldRename.length, 2);
  assert.equal(afterOldRename[0].title, "Latest Before Quit");
  assert.equal(await history.flush(), false);
});

test("clearBrowsingData filters history and downloads by timeRange, summarizes counts, resets siteSettings/formData on demand, and rejects invalid scopes", async (t) => {
  const vm = require("node:vm");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-clear-scope-"));
  t.after(() => { try { fs.chmodSync(root, 0o700); } catch {} });
  const settingsFile = path.join(root, "browser-settings.json");
  const downloadsFile = path.join(root, "browser-downloads.json");
  const historyPath = path.join(root, "browser-history.json");
  const personalFile = path.join(root, "personal.enc");
  const recentFile = path.join(root, "recent-file.txt");
  const oldFile = path.join(root, "old-file.txt");
  fs.writeFileSync(recentFile, "keep-recent-binary", "utf8");
  fs.writeFileSync(oldFile, "keep-old-binary", "utf8");

  const now = Date.now();
  const halfHourAgo = now - 30 * 60_000;
  const twoDaysAgo = now - 2 * 86_400_000;

  const historyBox = { exports: {} };
  const histFilename = require.resolve("../../browser-history");
  vm.runInNewContext(fs.readFileSync(histFilename, "utf8"), {
    module: historyBox, exports: historyBox.exports,
    require: name => (name === "./utils" ? require("../../utils") : requireDesktop(name)),
    __dirname: path.dirname(histFilename), __filename: histFilename, process, console, Buffer, URL, setTimeout, clearTimeout,
  }, { filename: histFilename });
  const history = historyBox.exports;
  history.init(historyPath);
  const oldVisitId = history.recordVisit("https://old.example/page", "Old Visit", "user");
  const recentVisitId = history.recordVisit("https://recent.example/a", "Recent Visit A", "user");
  const recentSecondId = history.recordVisit("https://recent.example/b", "Recent Visit B", "agent");
  assert.equal(history.flushSync(), true);
  const seededVisits = JSON.parse(fs.readFileSync(historyPath, "utf8")).map(entry =>
    entry.id === oldVisitId ? { ...entry, visitTime: twoDaysAgo } : { ...entry, visitTime: halfHourAgo }
  );
  fs.writeFileSync(historyPath, JSON.stringify(seededVisits), "utf8");
  history.init(historyPath);
  assert.equal(recentVisitId !== oldVisitId && recentSecondId !== oldVisitId, true);

  fs.writeFileSync(downloadsFile, JSON.stringify([
    { id: "dl-recent", filename: "recent-file.txt", url: "https://dl.example/r", path: recentFile, state: "completed", receivedBytes: 10, totalBytes: 10, startedAt: halfHourAgo },
    { id: "dl-old", filename: "old-file.txt", url: "https://dl.example/o", path: oldFile, state: "completed", receivedBytes: 10, totalBytes: 10, startedAt: twoDaysAgo },
  ]), "utf8");

  const { createBrowserPersonalData } = require("../../browser-personal-data");
  const personal = createBrowserPersonalData({
    filePath: personalFile,
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "keychain",
      encryptString: text => Buffer.from(text, "utf8"),
      decryptString: buf => buf.toString("utf8"),
    },
  });
  personal.savePassword({ origin: "https://saved.example", username: "alice", password: "secret" });
  personal.saveContact({ fullName: "Alice", organization: "", addressLine1: "", addressLine2: "", city: "", region: "", postalCode: "", country: "", email: "alice@example.com", phone: "" });

  const mockSession = {
    clearStorageData: async () => {},
    clearCache: async () => {},
    cookies: { get: async () => [{ domain: ".recent.example" }, { domain: "recent.example" }, { domain: ".old.example" }] },
    getCacheSize: async () => 2048,
  };
  const managerBox = { exports: {} };
  const managerFilename = require.resolve("../../embedded-browser-manager");
  vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
    module: managerBox, exports: managerBox.exports,
    __dirname: path.dirname(managerFilename), __filename: managerFilename, process, console, URL, Buffer, AbortController, Date, setTimeout, clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          WebContentsView: class {},
          app: { getPath: () => root, getLocale: () => "zh-CN" },
          dialog: {},
          Menu: {},
          shell: {},
          session: { fromPartition: () => mockSession },
        };
      }
      return requireDesktop(name);
    },
  }, { filename: managerFilename });
  const manager = managerBox.exports;
  manager.init({ browserSettingsPath: settingsFile, browserHistory: history, browserPersonalData: personal, getMainWindows: () => [] });
  manager.setSitePolicy({ origin: "https://recent.example", category: "notifications", setting: "allow" });

  const hourSummary = await manager.getBrowsingDataSummary("lastHour");
  assert.deepEqual({ ...hourSummary.history }, { firstSite: "recent.example", siteCount: 1 });
  assert.deepEqual({ ...hourSummary.siteData }, { siteCount: 2 });
  assert.deepEqual({ ...hourSummary.cache }, { sizeBytes: 2048 });
  assert.deepEqual({ ...hourSummary.downloads }, { count: 1 });
  assert.equal(hourSummary.capabilities.formData, true);

  const allSummary = await manager.getBrowsingDataSummary("allTime");
  assert.equal(allSummary.history.siteCount, 2);
  assert.equal(allSummary.downloads.count, 2);

  await assert.rejects(() => manager.clearBrowsingData({ dataTypes: [], timeRange: "lastHour" }), /Unsupported browser data type/);
  await assert.rejects(() => manager.clearBrowsingData({ dataTypes: ["history"], timeRange: "invalidRange" }), /Unsupported browser data time range/);

  // Clear lastHour history + downloads only: older entries and files on disk remain intact; passwords and sitePolicy remain intact.
  await manager.clearBrowsingData({ dataTypes: ["history", "downloads"], timeRange: "lastHour" });
  assert.deepEqual(Array.from(history.search(), v => v.id), [oldVisitId]);
  const reloadedHistory = { exports: {} };
  vm.runInNewContext(fs.readFileSync(histFilename, "utf8"), {
    module: reloadedHistory, exports: reloadedHistory.exports,
    require: name => (name === "./utils" ? require("../../utils") : requireDesktop(name)),
    __dirname: path.dirname(histFilename), __filename: histFilename, process, console, Buffer, URL, setTimeout, clearTimeout,
  }, { filename: histFilename });
  reloadedHistory.exports.init(historyPath);
  assert.deepEqual(Array.from(reloadedHistory.exports.search(), v => v.id), [oldVisitId]);
  assert.deepEqual(Array.from(manager.listDownloads(), d => d.id), ["dl-old"]);
  assert.equal(fs.readFileSync(recentFile, "utf8"), "keep-recent-binary");
  assert.equal(fs.readFileSync(oldFile, "utf8"), "keep-old-binary");
  assert.equal(manager.getSitePolicy().sites.length, 1);

  // Explicit formData + siteSettings clear contacts and per-site policies while keeping saved passwords.
  await manager.clearBrowsingData({ dataTypes: ["formData", "siteSettings"], timeRange: "allTime" });
  assert.equal(personal.listContacts().length, 0);
  assert.equal(personal.listPasswords().items.length, 1);
  assert.equal(manager.getSitePolicy().sites.length, 0);
});

test("D-BROWSER-MODIFIER-TAB-ID-REJECTED: embedded browser assertViewId and create enforce strict ID_PATTERN while accepting manual_<uuid>", async () => {
  const manager = require("../../embedded-browser-manager");
  const windowInstanceId = "win-tab-id-contract";
  manager.init({
    getWindowByInstanceId: (id) => (id === windowInstanceId ? { isDestroyed: () => false } : null),
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  const validId = `manual_${crypto.randomUUID()}`;
  assert.equal(manager.ID_PATTERN.test(validId), true);
  assert.equal(manager.assertViewId(validId), validId);

  for (const legacyOrMalicious of [`manual:${crypto.randomUUID()}`, "bad:id", "../escape", "with space", ""]) {
    assert.throws(() => manager.assertViewId(legacyOrMalicious), /Invalid embedded browser tab id\./);
    await assert.rejects(
      () => manager.create({ id: legacyOrMalicious, url: "https://example.com/", conversation_id: "conv-contract", window_instance_id: windowInstanceId }),
      /Invalid embedded browser tab id\./,
    );
  }
});

test("FE-BROWSER-OCCLUSION-CAPTURE-MISLEADING-TOAST: capture keeps guards intact and separates occlusion errors from annotation prompts", async () => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const session = {
    setPermissionCheckHandler() {},
    setPermissionRequestHandler() {},
    setDevicePermissionHandler() {},
    on() {},
    webRequest: { onHeadersReceived() {} },
  };
  let onCapturePage = null;
  let capturedView = null;
  class View {
    constructor() {
      this.bounds = { x: 0, y: 0, width: 0, height: 0 };
      capturedView = this;
      this.webContents = Object.assign(new EventEmitter(), {
        id: 1,
        session,
        url: "about:blank",
        navigationHistory: {},
        destroyed: false,
        bgThrottling: true,
        setWindowOpenHandler() {},
        getURL() { return this.url; },
        getTitle: () => "Fixture",
        isLoading: () => false,
        isDestroyed() { return this.destroyed; },
        getBackgroundThrottling() { return this.bgThrottling; },
        setBackgroundThrottling(value) { this.bgThrottling = Boolean(value); },
        close() { this.destroyed = true; },
        async loadURL(url) { this.url = url; },
        async executeJavaScript() { return undefined; },
        async capturePage() {
          if (onCapturePage) await onCapturePage(this);
          return {
            isEmpty: () => false,
            getSize: () => ({ width: 300, height: 200 }),
            crop: () => ({ isEmpty: () => false, getSize: () => ({ width: 50, height: 50 }), toPNG: () => Buffer.from("png-crop") }),
            toPNG: () => Buffer.from("png-full"),
          };
        },
      });
    }
    getBounds() { return this.bounds; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    setVisible() {}
  }
  const ownerWindow = {
    isDestroyed: () => false,
    webContents: { send() {}, getZoomFactor: () => 1 },
    getContentBounds: () => ({ width: 1000, height: 800 }),
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const managerBox = { exports: {} };
  const managerFilename = require.resolve("../../embedded-browser-manager");
  vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
    module: managerBox,
    exports: managerBox.exports,
    __dirname: path.dirname(managerFilename),
    __filename: managerFilename,
    process,
    console,
    URL,
    Buffer,
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          WebContentsView: View,
          app: { getPath: () => os.tmpdir(), getLocale: () => "zh-CN" },
          dialog: {},
          Menu: {},
          shell: {},
          session: { fromPartition: () => session },
        };
      }
      return requireDesktop(name);
    },
  }, { filename: managerFilename });

  const manager = managerBox.exports;
  manager.init({
    getWindowByInstanceId: id => (id === "win-capture" ? ownerWindow : null),
    browserSettingsPath: path.join(os.tmpdir(), `.nonexistent-capture-${Date.now()}.json`),
  });

  await manager.create({ id: "tab-cap", conversation_id: "owner-a", url: "about:blank", window_instance_id: "win-capture" });
  capturedView.webContents.url = "https://preview.example/app";
  manager.activate("tab-cap", "owner-a", "win-capture");
  manager.setBounds({ id: "tab-cap", conversation_id: "owner-a", window_instance_id: "win-capture", x: 0, y: 0, width: 600, height: 400 });

  // 1) Same-page captures succeed for both occlusion and annotation purposes.
  const occShot = await manager.capture({
    id: "tab-cap",
    conversation_id: "owner-a",
    window_instance_id: "win-capture",
    expectedUrl: "https://preview.example/app",
    purpose: "occlusion",
  });
  assert.equal(occShot.url, "https://preview.example/app");
  assert.equal(occShot.data, Buffer.from("png-full").toString("base64"));

  const annShot = await manager.capture({
    id: "tab-cap",
    conversation_id: "owner-a",
    window_instance_id: "win-capture",
    expectedUrl: "https://preview.example/app",
  });
  assert.equal(annShot.url, "https://preview.example/app");
  assert.equal(annShot.data, Buffer.from("png-full").toString("base64"));

  // Reloading the same URL must still invalidate any displayed screenshot.
  const generation = manager.listTargets("owner-a", "win-capture")[0].navigationGeneration;
  assert.equal(typeof generation, "number");
  capturedView.webContents.emit("did-start-navigation", { isMainFrame: true });
  assert.equal(manager.listTargets("owner-a", "win-capture")[0].navigationGeneration, generation + 1);

  // 2) Pre-capture URL mismatch separates occlusion wording from annotation prompt.
  await assert.rejects(
    () => manager.capture({
      id: "tab-cap",
      conversation_id: "owner-a",
      window_instance_id: "win-capture",
      expectedUrl: "about:blank",
      purpose: "occlusion",
    }),
    err => err.code === "ERR_BROWSER_OCCLUSION_SUPERSEDED"
      && !/批注|Error invoking remote method/.test(err.message) && /遮挡快照|页面正在切换/.test(err.message),
  );
  await assert.rejects(
    () => manager.capture({
      id: "tab-cap",
      conversation_id: "owner-a",
      window_instance_id: "win-capture",
      expectedUrl: "about:blank",
    }),
    /浏览器页面已经变化，请重新选择批注位置。/,
  );

  // 3) Mid-capture URL or documentVersion transition rejects instead of returning stale pixels.
  onCapturePage = async contents => {
    contents.emit("did-start-navigation", { isMainFrame: true });
    contents.url = "https://preview.example/next";
  };
  await assert.rejects(
    () => manager.capture({
      id: "tab-cap",
      conversation_id: "owner-a",
      window_instance_id: "win-capture",
      expectedUrl: "https://preview.example/app",
      purpose: "occlusion",
    }),
    err => !/批注/.test(err.message),
  );
  onCapturePage = null;

  // 4) Owner mismatch still fails closed.
  await assert.rejects(
    () => manager.capture({
      id: "tab-cap",
      conversation_id: "owner-b",
      window_instance_id: "win-capture",
      expectedUrl: "https://preview.example/next",
      purpose: "occlusion",
    }),
    /another conversation/,
  );

  manager.disposeAll();
});

test("FE-BROWSER-OCCLUSION-CAPTURE-WAITS-UNTIL-CLOSE: occlusion capture resolves before menu hide without double-rAF stall and settles safely on close, timeout, hide, and navigation", async () => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const session = {
    webRequest: { onBeforeRequest() {}, onHeadersReceived() {} },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    on() {},
  };
  let capturedView = null;
  let executeJavaScriptCalls = 0;
  let capturePageCalls = 0;
  let pendingCapturePage = null;
  let pendingExecuteJs = null;
  let captureNow;
  let timers = null;

  class View {
    constructor() {
      this.bounds = { x: 0, y: 0, width: 0, height: 0 };
      this.visible = false;
      this.visibilityHistory = [];
      this.boundsHistory = [];
      capturedView = this;
      this.webContents = Object.assign(new EventEmitter(), {
        id: 2,
        session,
        url: "about:blank",
        navigationHistory: {},
        destroyed: false,
        bgThrottling: true,
        setWindowOpenHandler() {},
        getURL() { return this.url; },
        getTitle: () => "Stable Page",
        isLoading: () => false,
        isDestroyed() { return this.destroyed; },
        getBackgroundThrottling() { return this.bgThrottling; },
        setBackgroundThrottling(value) { this.bgThrottling = Boolean(value); },
        close() { this.destroyed = true; },
        async loadURL(url) { this.url = url; },
        executeJavaScript() {
          executeJavaScriptCalls += 1;
          if (pendingExecuteJs) return pendingExecuteJs();
          return Promise.resolve(undefined);
        },
        capturePage(...args) {
          capturePageCalls += 1;
          if (pendingCapturePage) return pendingCapturePage(...args);
          return Promise.resolve({
            isEmpty: () => false,
            getSize: () => ({ width: 600, height: 400 }),
            crop: () => ({ isEmpty: () => false, getSize: () => ({ width: 50, height: 50 }), toPNG: () => Buffer.from("png-crop") }),
            toPNG: () => Buffer.from("png-immediate"),
          });
        },
      });
    }
    getBounds() { return this.bounds; }
    setBounds(bounds) {
      this.bounds = { ...bounds };
      this.boundsHistory.push({ ...bounds });
    }
    setVisible(value) {
      this.visible = Boolean(value);
      this.visibilityHistory.push(this.visible);
    }
  }

  const ownerWindow = {
    isDestroyed: () => false,
    webContents: { send() {}, getZoomFactor: () => 1 },
    getContentBounds: () => ({ width: 1000, height: 800 }),
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const managerBox = { exports: {} };
  const managerFilename = require.resolve("../../embedded-browser-manager");
  vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
    module: managerBox,
    exports: managerBox.exports,
    __dirname: path.dirname(managerFilename),
    __filename: managerFilename,
    process,
    console,
    URL,
    Buffer,
    AbortController,
    Date: class extends Date {
      static now() { return captureNow ?? super.now(); }
    },
    setTimeout(callback, delay, ...args) {
      if (!timers) return setTimeout(callback, delay, ...args);
      const timer = { callback, delay };
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (!timers?.delete(timer)) clearTimeout(timer);
    },
    require(name) {
      if (name === "electron") {
        return {
          WebContentsView: View,
          app: { getPath: () => os.tmpdir(), getLocale: () => "zh-CN" },
          dialog: {},
          Menu: {},
          shell: {},
          session: { fromPartition: () => session },
        };
      }
      return requireDesktop(name);
    },
  }, { filename: managerFilename });

  const manager = managerBox.exports;
  manager.init({
    getWindowByInstanceId: id => (id === "win-occ" ? ownerWindow : null),
    browserSettingsPath: path.join(os.tmpdir(), `.nonexistent-occ-${Date.now()}.json`),
  });

  await manager.create({ id: "tab-occ", conversation_id: "owner-a", url: "about:blank", window_instance_id: "win-occ" });
  capturedView.webContents.url = "https://stable.example/app";
  manager.activate("tab-occ", "owner-a", "win-occ");
  manager.setBounds({ id: "tab-occ", conversation_id: "owner-a", window_instance_id: "win-occ", x: 0, y: 0, width: 600, height: 400 });
  assert.equal(capturedView.visible, true);

  // 49173 eyh gives a visible local page live frames. A remote page,
  // hidden preview or subframe navigation must not inherit that policy.
  const preview = capturedView.webContents;
  const placement = { id: "tab-occ", conversation_id: "owner-a", window_instance_id: "win-occ", x: 0, y: 0 };
  const localPreview = "http://preview.localhost:8123/";
  preview.emit("did-start-navigation", { isMainFrame: false, url: localPreview });
  assert.equal(preview.bgThrottling, true);
  preview.emit("did-start-navigation", { isMainFrame: true, url: localPreview });
  assert.equal(preview.bgThrottling, false);
  manager.setBounds({ ...placement, width: 0, height: 0 });
  assert.equal(preview.bgThrottling, true);
  let capturing = true;
  preview.isBeingCaptured = () => capturing;
  preview.emit("being-captured-state-changed");
  assert.equal(preview.bgThrottling, false);
  capturing = false;
  preview.emit("being-captured-state-changed");
  assert.equal(preview.bgThrottling, true);
  manager.setBounds({ ...placement, width: 600, height: 400 });
  assert.equal(preview.bgThrottling, false);
  preview.emit("did-start-navigation", { isMainFrame: true, url: "https://localhost.example/" });
  assert.equal(preview.bgThrottling, true);
  preview.emit("did-start-navigation", { isMainFrame: true, url: "file:///project/index.html" });
  assert.equal(preview.bgThrottling, false);
  preview.emit("did-stop-loading");
  assert.equal(preview.bgThrottling, true);

  // 1) Occlusion capture starts capturePage immediately without 2x rAF, defers setBounds(0, 0),
  // settles BEFORE menu closes, and then synchronously applies the deferred hide.
  let resolvePage1;
  pendingCapturePage = () => new Promise(resolve => { resolvePage1 = resolve; });
  const shot1Promise = manager.capture({
    id: "tab-occ",
    conversation_id: "owner-a",
    window_instance_id: "win-occ",
    expectedUrl: "https://stable.example/app",
    purpose: "occlusion",
  });
  assert.equal(executeJavaScriptCalls, 0);
  assert.equal(capturePageCalls, 1);

  assert.equal(
    manager.setBounds({ id: "tab-occ", conversation_id: "owner-a", window_instance_id: "win-occ", x: 0, y: 0, width: 0, height: 0 }),
    true,
  );
  assert.equal(capturedView.visible, true);
  assert.equal(capturedView.bounds.width, 600);

  let shot1SettledBeforeClose = false;
  shot1Promise.then(() => { shot1SettledBeforeClose = true; });
  resolvePage1({
    isEmpty: () => false,
    getSize: () => ({ width: 600, height: 400 }),
    toPNG: () => Buffer.from("png-occ-1"),
  });
  const shot1 = await shot1Promise;
  assert.equal(shot1SettledBeforeClose, true);
  assert.equal(shot1.data, Buffer.from("png-occ-1").toString("base64"));
  assert.equal(capturedView.visible, false);
  assert.deepEqual(capturedView.bounds, { x: 0, y: 0, width: 0, height: 0 });

  // Closing the menu restores normal view bounds and visibility.
  manager.setBounds({ id: "tab-occ", conversation_id: "owner-a", window_instance_id: "win-occ", x: 0, y: 0, width: 600, height: 400 });
  assert.equal(capturedView.visible, true);
  assert.deepEqual(capturedView.bounds, { x: 0, y: 0, width: 600, height: 400 });

  // An unpainted guest can reject even with nonzero native bounds. Release the
  // deferred hide and restore throttling without requesting a tab thumbnail.
  const unavailableFrame = new Error("UnknownVizError");
  pendingCapturePage = (...args) => {
    assert.deepEqual(args, []);
    return Promise.reject(unavailableFrame);
  };
  const target = { id: "tab-occ", conversation_id: "owner-a", window_instance_id: "win-occ" };
  const failedShot = manager.capture({ ...target, expectedUrl: capturedView.webContents.url, purpose: "occlusion" });
  manager.setBounds({ ...target, x: 0, y: 0, width: 0, height: 0 });
  assert.equal(capturedView.visible, true);
  assert.equal(capturedView.webContents.bgThrottling, false);
  await assert.rejects(failedShot, error => error === unavailableFrame);
  assert.equal(capturePageCalls, 2);
  assert.equal(capturedView.webContents.bgThrottling, true);
  assert.equal(capturedView.visible, false);
  assert.deepEqual(capturedView.bounds, { x: 0, y: 0, width: 0, height: 0 });
  manager.setBounds({ ...target, x: 0, y: 0, width: 600, height: 400 });
  assert.equal(capturedView.visible, true);

  // 2) If menu closes before capturePage finishes, old capture rejects cleanly and a late resolution
  // must NOT re-hide the restored view.
  let resolvePage2;
  pendingCapturePage = () => new Promise(resolve => { resolvePage2 = resolve; });
  const shot2Promise = manager.capture({
    id: "tab-occ",
    conversation_id: "owner-a",
    window_instance_id: "win-occ",
    expectedUrl: "https://stable.example/app",
    purpose: "occlusion",
  });
  manager.setBounds({ id: "tab-occ", conversation_id: "owner-a", window_instance_id: "win-occ", x: 0, y: 0, width: 0, height: 0 });
  manager.setBounds({ id: "tab-occ", conversation_id: "owner-a", window_instance_id: "win-occ", x: 0, y: 0, width: 600, height: 400 });
  await assert.rejects(() => shot2Promise, {
    code: "ERR_BROWSER_OCCLUSION_SUPERSEDED",
    message: /遮挡快照/,
  });
  assert.equal(capturedView.visible, true);
  resolvePage2({
    isEmpty: () => false,
    getSize: () => ({ width: 600, height: 400 }),
    toPNG: () => Buffer.from("png-stale-2"),
  });
  await Promise.resolve();
  assert.equal(capturedView.visible, true);
  assert.deepEqual(capturedView.bounds, { x: 0, y: 0, width: 600, height: 400 });

  // 3) Hung compositor (>250ms) times out cleanly, flushes the deferred hide, and restores on menu close.
  let resolveHung;
  pendingCapturePage = () => new Promise(resolve => { resolveHung = resolve; });
  const shot3Promise = manager.capture({
    id: "tab-occ",
    conversation_id: "owner-a",
    window_instance_id: "win-occ",
    expectedUrl: "https://stable.example/app",
    purpose: "occlusion",
  });
  manager.setBounds({ id: "tab-occ", conversation_id: "owner-a", window_instance_id: "win-occ", x: 0, y: 0, width: 0, height: 0 });
  await assert.rejects(() => shot3Promise, error => error.code !== "ERR_BROWSER_OCCLUSION_SUPERSEDED"
    && /暂不可截取遮挡快照/.test(error.message));
  assert.equal(capturedView.visible, false);
  assert.deepEqual(capturedView.bounds, { x: 0, y: 0, width: 0, height: 0 });
  resolveHung({ isEmpty: () => false, getSize: () => ({ width: 600, height: 400 }), toPNG: () => Buffer.from("png-late-hung") });
  await Promise.resolve();

  // 4) Calling occlusion capture when already hidden rejects immediately without invoking capturePage.
  const callsBeforeHidden = capturePageCalls;
  await assert.rejects(
    () => manager.capture({
      id: "tab-occ",
      conversation_id: "owner-a",
      window_instance_id: "win-occ",
      expectedUrl: "https://stable.example/app",
      purpose: "occlusion",
    }),
    /暂不可截取遮挡快照/,
  );
  assert.equal(capturePageCalls, callsBeforeHidden);
  manager.setBounds({ id: "tab-occ", conversation_id: "owner-a", window_instance_id: "win-occ", x: 0, y: 0, width: 600, height: 400 });

  // 5) Navigation mid occlusion capture still rejects with page-change error and flushes deferred hide.
  let resolvePage5;
  pendingCapturePage = () => new Promise(resolve => { resolvePage5 = resolve; });
  const shot5Promise = manager.capture({
    id: "tab-occ",
    conversation_id: "owner-a",
    window_instance_id: "win-occ",
    expectedUrl: "https://stable.example/app",
    purpose: "occlusion",
  });
  manager.setBounds({ id: "tab-occ", conversation_id: "owner-a", window_instance_id: "win-occ", x: 0, y: 0, width: 0, height: 0 });
  capturedView.webContents.emit("did-start-navigation", { isMainFrame: true });
  capturedView.webContents.url = "https://stable.example/next";
  resolvePage5({ isEmpty: () => false, getSize: () => ({ width: 600, height: 400 }), toPNG: () => Buffer.from("png-nav") });
  await assert.rejects(() => shot5Promise, err => err.code === "ERR_BROWSER_OCCLUSION_SUPERSEDED"
    && /页面正在切换/.test(err.message) && !/批注/.test(err.message));
  assert.equal(capturedView.visible, false);
  assert.deepEqual(capturedView.bounds, { x: 0, y: 0, width: 0, height: 0 });

  // 6) Annotation (non-occlusion) capture interrupted mid double-rAF rejects promptly instead of hanging until close.
  manager.setBounds({ id: "tab-occ", conversation_id: "owner-a", window_instance_id: "win-occ", x: 0, y: 0, width: 600, height: 400 });
  pendingCapturePage = null;
  let resolveRaf;
  pendingExecuteJs = () => new Promise(resolve => { resolveRaf = resolve; });
  const annPromise = manager.capture({
    id: "tab-occ",
    conversation_id: "owner-a",
    window_instance_id: "win-occ",
    expectedUrl: "https://stable.example/next",
  });
  assert.equal(executeJavaScriptCalls, 1);
  manager.setBounds({ id: "tab-occ", conversation_id: "owner-a", window_instance_id: "win-occ", x: 0, y: 0, width: 0, height: 0 });
  await assert.rejects(() => annPromise, /浏览器页面已经变化，请重新选择批注位置。/);
  resolveRaf();
  await Promise.resolve();

  // A cold GPU can deliver the first copy after we must hide the native
  // surface. No second read or extra time over the menu is permitted.
  pendingExecuteJs = null;
  const coldTarget = { ...target, id: "cold" };
  await manager.create({ ...coldTarget, url: "about:blank" });
  const coldView = capturedView;
  const coldUrl = "https://cold.example/";
  coldView.webContents.url = coldUrl;
  manager.activate("cold", "owner-a", "win-occ");
  const place = visible => manager.setBounds({
    ...coldTarget, x: 0, y: 0, width: visible ? 600 : 0, height: visible ? 400 : 0,
  });
  let resolveCold;
  let copied = 0;
  pendingCapturePage = () => new Promise(resolve => { resolveCold = resolve; });
  const finish = () => resolveCold({
    isEmpty: () => false,
    getSize: () => ({ width: 600, height: 400 }),
    toPNG: () => { copied++; return Buffer.from("cold-frame"); },
  });
  const startCold = () => {
    place(true);
    const previousCalls = capturePageCalls;
    const capture = manager.capture({ ...coldTarget, expectedUrl: coldUrl, purpose: "occlusion" });
    place(false);
    assert.equal(coldView.visible, true);
    const deadline = [...timers].find(timer => timer.delay === 250);
    assert.ok(deadline, "native presentation is bounded at 250ms");
    timers.delete(deadline);
    deadline.callback();
    assert.equal(coldView.visible, false);
    assert.deepEqual(coldView.bounds, { x: 0, y: 0, width: 0, height: 0 });
    assert.equal(coldView.webContents.bgThrottling, true);
    assert.equal(capturePageCalls, previousCalls + 1);
    return capture;
  };
  timers = new Set();
  const dismissed = startCold();
  place(true);
  await assert.rejects(dismissed, err => err.code === "ERR_BROWSER_OCCLUSION_SUPERSEDED");
  finish();
  await Promise.resolve();
  assert.equal(copied, 0);
  assert.equal(coldView.visible, true);

  const navigated = startCold();
  coldView.webContents.emit("did-start-navigation", { isMainFrame: true });
  finish();
  await assert.rejects(navigated, err => err.code === "ERR_BROWSER_OCCLUSION_SUPERSEDED");
  assert.equal(copied, 0);

  // A same-URL reload supersedes the previous document immediately. A
  // pending native read may reject after navigation or never return.
  for (const late of ["reject", "empty", "never"]) {
    place(true);
    let fail;
    pendingCapturePage = () => new Promise((resolve, reject) => {
      resolveCold = resolve;
      fail = reject;
    });
    const pending = manager.capture({ ...coldTarget, expectedUrl: coldUrl, purpose: "occlusion" });
    const outcome = pending.then(() => null, error => error);
    place(false);
    coldView.webContents.emit("did-start-navigation", { isMainFrame: false });
    assert.equal(coldView.visible, true);
    coldView.webContents.emit("did-start-navigation", { isMainFrame: true, url: coldUrl });
    assert.equal(coldView.visible, false);
    assert.equal(coldView.webContents.bgThrottling, true);
    if (late === "reject") fail(new Error("UnknownVizError"));
    if (late === "empty") resolveCold({ isEmpty: () => true });
    const result = await Promise.race([outcome, new Promise(resolve => setImmediate(() => resolve(null)))]);
    assert.equal(result?.code, "ERR_BROWSER_OCCLUSION_SUPERSEDED");
    assert.equal([...timers].some(timer => timer.delay === 250 || timer.delay === 1000), false);
    assert.equal(copied, 0);
  }
  pendingCapturePage = () => new Promise(resolve => { resolveCold = resolve; });
  const stalled = startCold();
  const limit = [...timers].find(timer => timer.delay === 1000);
  assert.ok(limit, "first readback must also have a finite deadline");
  timers.delete(limit);
  limit.callback();
  await assert.rejects(stalled, /暂不可截取遮挡快照/);
  finish();
  await Promise.resolve();
  assert.equal(copied, 0);
  assert.equal(coldView.visible, false);

  // A compositor that has not yet produced its first surface can reject
  // immediately. Retry only this error, once, while that same page is visible.
  const coldFailure = new Error("UnknownVizError");
  const startUnpainted = async (elapsed = 0) => {
    place(true);
    captureNow = 1000;
    pendingCapturePage = () => {
      captureNow += elapsed;
      return Promise.reject(coldFailure);
    };
    const pending = manager.capture({ ...coldTarget, expectedUrl: coldUrl, purpose: "occlusion" });
    const observed = pending.then(() => null, error => error);
    place(false);
    await new Promise(resolve => setImmediate(resolve));
    const retry = [...timers].find(timer => timer.delay > 0 && timer.delay < 250);
    assert.ok(retry, "the first frame can be retried while still presented");
    assert.equal(coldView.visible, true);
    timers.delete(retry);
    return { retry, observed };
  };
  const stale = await startUnpainted();
  const retriesBefore = capturePageCalls;
  coldView.webContents.emit("did-start-navigation", { isMainFrame: true });
  stale.retry.callback();
  assert.equal((await stale.observed).code, "ERR_BROWSER_OCCLUSION_SUPERSEDED");
  assert.equal(capturePageCalls, retriesBefore);
  const unavailable = await startUnpainted();
  unavailable.retry.callback();
  assert.equal(await unavailable.observed, coldFailure);
  assert.equal(capturePageCalls, retriesBefore + 2);
  assert.equal(coldView.visible, false);
  assert.equal(coldView.webContents.bgThrottling, true);
  pendingCapturePage = () => new Promise(resolve => { resolveCold = resolve; });
  const accepted = startCold();
  place(false);
  finish();
  assert.equal((await accepted).data, Buffer.from("cold-frame").toString("base64"));
  assert.equal(copied, 1);
  assert.equal(coldView.visible, false);
  // A subframe or fragment change keeps the working surface warm.
  for (const details of [{ isMainFrame: false }, { isMainFrame: true, isSameDocument: true }]) {
    coldView.webContents.emit("did-start-navigation", details);
    const warmHung = startCold();
    await assert.rejects(warmHung, /暂不可截取遮挡快照/);
    finish();
    await Promise.resolve();
    assert.equal(copied, 1);
  }

  // The same WebContents can receive a fresh compositor after a reload.
  // Even a late initial failure must leave room for recovery before hide.
  coldView.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: coldUrl });
  const reloaded = await startUnpainted(220);
  assert.ok(reloaded.retry.delay < 30);
  assert.ok(unavailable.retry.delay > reloaded.retry.delay);
  pendingCapturePage = () => new Promise(resolve => { resolveCold = resolve; });
  reloaded.retry.callback();
  finish();
  assert.equal(await reloaded.observed, null);
  assert.equal(copied, 2);
  assert.equal(coldView.visible, false);
  assert.equal(timers.size, 0);
  timers = null;

  manager.disposeAll();
});

test("H-CUA-BROWSER-TAB-LIFECYCLE-MISSING: create_tab and close_tab preserve existing tabs, enforce owner/origin policy, and handle about:blank cleanly", async () => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-browser-lifecycle-"));
  const settingsPath = path.join(tmpDir, "browser-settings.json");
  const { defaultBrowserUsePermissions } = require("../../browser-use-permissions");
  const basePerms = defaultBrowserUsePermissions();
  fs.writeFileSync(settingsPath, JSON.stringify({
    browserEnabled: true,
    browserUse: {
      ...basePerms,
      approvalMode: "neverAsk",
      defaultOriginPolicy: { access: "allow" },
      origins: {
        "https://denied.example": { access: "deny" },
      },
    },
  }));

  const session = {
    webRequest: { onBeforeRequest() {}, onHeadersReceived() {} },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    on() {},
  };
  let nextWebContentsId = 100;
  class View {
    constructor() {
      const wcId = nextWebContentsId++;
      this.bounds = { x: 0, y: 0, width: 0, height: 0 };
      this.webContents = Object.assign(new EventEmitter(), {
        id: wcId,
        mainFrame: { frameToken: `frame-${wcId}` },
        session,
        url: "about:blank",
        title: "Blank",
        navigationHistory: {},
        destroyed: false,
        setWindowOpenHandler() {},
        getURL() { return this.url; },
        getTitle() { return this.title; },
        isLoading: () => false,
        isDestroyed() { return this.destroyed; },
        getBackgroundThrottling: () => true,
        setBackgroundThrottling() {},
        close() { this.destroyed = true; },
        async loadURL(url) {
          this.url = url;
          this.title = url === "about:blank" ? "about:blank" : `Title ${url}`;
        },
        async executeJavaScript() { return "dom"; },
      });
    }
    getBounds() { return this.bounds; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    setVisible() {}
  }
  const ownerWindow = {
    isDestroyed: () => false,
    webContents: { send() {}, getZoomFactor: () => 1 },
    getContentBounds: () => ({ width: 1000, height: 800 }),
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const managerBox = { exports: {} };
  const managerFilename = require.resolve("../../embedded-browser-manager");
  vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
    module: managerBox,
    exports: managerBox.exports,
    __dirname: path.dirname(managerFilename),
    __filename: managerFilename,
    process,
    console,
    URL,
    Buffer,
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          WebContentsView: View,
          app: { getPath: () => tmpDir, getLocale: () => "zh-CN" },
          dialog: {},
          Menu: {},
          shell: {},
          session: { fromPartition: () => session },
        };
      }
      if (name === "node:dns" || name === "dns") {
        return {
          promises: {
            lookup: async () => [{ address: "93.184.216.34", family: 4 }],
          },
        };
      }
      return requireDesktop(name);
    },
  }, { filename: managerFilename });

  const manager = managerBox.exports;
  manager.init({
    getWindowByInstanceId: id => (id === "win-life" ? ownerWindow : null),
    browserSettingsPath: settingsPath,
  });

  try {
    // Seed 2 existing tabs in conv-a.
    await manager.create({ id: "tab-a", conversation_id: "conv-a", url: "https://a.example/", window_instance_id: "win-life" });
    await manager.create({ id: "tab-b", conversation_id: "conv-a", url: "https://b.example/", window_instance_id: "win-life" });
    manager.activate("tab-a", "conv-a", "win-life");

    const runAgentCommand = async (payload) => {
      const fullPayload = {
        conversation_id: "conv-a",
        window_instance_id: "win-life",
        agent_control_id: "ctrl-1",
        agent_turn_id: "turn-1",
        operation_id: `op_${Math.random().toString(36).slice(2)}`,
        ...payload,
      };
      const capture = manager.captureControlRequest(fullPayload, { agentControl: true });
      if (capture.decision === "deny") {
        throw new Error("Browser Use permissions block this action.");
      }
      return await manager.executeControlCommand(fullPayload, {
        agentControl: true,
        browserCapture: capture,
        onSubmitted() {},
      });
    };

    // 1) create_tab defaults to about:blank, allocates independent ID, and preserves tab-a & tab-b.
    const created = await runAgentCommand({ action: "create_tab" });
    assert.equal(created.ok, true);
    assert.equal(created.action, "create_tab");
    assert.equal(created.target.url, "about:blank");
    assert.notEqual(created.target.id, "tab-a");
    assert.notEqual(created.target.id, "tab-b");

    const afterCreate = await runAgentCommand({ action: "list_targets" });
    assert.deepEqual(
      JSON.parse(JSON.stringify(afterCreate.targets.map(t => [t.id, t.url]))),
      [
        ["tab-a", "https://a.example/"],
        ["tab-b", "https://b.example/"],
        [created.target.id, "about:blank"],
      ],
    );

    // 2) create_tab rejects explicit target_id.
    await assert.rejects(
      () => runAgentCommand({ action: "create_tab", target_id: "tab-a" }),
      /does not accept target_id/,
    );

    // 3) Denied origin on create_tab fails without creating a tab.
    await assert.rejects(
      () => runAgentCommand({ action: "create_tab", url: "https://denied.example/secret" }),
      /permissions block/,
    );
    const afterDeniedCreate = await runAgentCommand({ action: "list_targets" });
    assert.equal(afterDeniedCreate.targets.length, 3);

    // 4) close_tab closes ONLY the exact created tab; tab-a and tab-b stay intact.
    const closed = await runAgentCommand({ action: "close_tab", target_id: created.target.id });
    assert.equal(closed.ok, true);
    assert.equal(closed.action, "close_tab");
    assert.equal(closed.closed, true);
    assert.equal(closed.target.id, created.target.id);

    const afterClose = await runAgentCommand({ action: "list_targets" });
    assert.deepEqual(
      JSON.parse(JSON.stringify(afterClose.targets.map(t => [t.id, t.url]))),
      [
        ["tab-a", "https://a.example/"],
        ["tab-b", "https://b.example/"],
      ],
    );

    // 5) Closing an already-closed tab, missing target_id, or another conversation's tab fails closed.
    await assert.rejects(
      () => runAgentCommand({ action: "close_tab", target_id: created.target.id }),
      /No embedded browser tab is available/,
    );
    await assert.rejects(
      () => runAgentCommand({ action: "close_tab" }),
      /requires an explicit target_id/,
    );
    await assert.rejects(
      () => runAgentCommand({ action: "close_tab", conversation_id: "conv-b", target_id: "tab-a" }),
      /another conversation/,
    );

    // 6) Closing a tab currently at a denied origin is blocked by host permission policy.
    await manager.create({ id: "tab-denied", conversation_id: "conv-a", url: "https://denied.example/doc", window_instance_id: "win-life" });
    await assert.rejects(
      () => runAgentCommand({ action: "close_tab", target_id: "tab-denied" }),
      /permissions block/,
    );
  } finally {
    manager.disposeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("chromeHistoryApprovalMode gates history_search capture and filters imported Chrome history independently from IAB history", async (t) => {
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-chrome-history-gate-"));
  const settingsFile = path.join(root, "browser-settings.json");
  const historyFile = path.join(root, "browser-history.json");
  const history = require("../../browser-history");
  history.init(historyFile);
  history.recordVisit("https://iab.example/docs", "IAB Docs", "other");
  history.importVisits([{ url: "https://chrome.example/work", title: "Chrome Work", visitTime: Date.now() - 1000 }], { originBrowser: "chrome" });
  const win = { isDestroyed: () => false, webContents: { send() {} } };
  const manager = require("../../embedded-browser-manager");
  manager.init({
    browserSettingsPath: settingsFile,
    browserHistory: history,
    getMainWindows: () => [win],
    getWindowByInstanceId: id => (id === "win-hist" ? win : null),
    getBrowserUseRequirements: () => ({ allowGlobalPersistentApproval: true, allowFullCdp: true }),
  });
  t.after(() => {
    manager.disposeAll();
    history.init("");
  });

  const agentControl = { id: "ctrl-hist", turnId: "turn-hist" };
  const runSearch = async (source) => {
    const payload = {
      action: "history_search",
      query: "",
      ...(source !== undefined ? { source } : {}),
      conversation_id: "conv-hist",
      window_instance_id: "win-hist",
    };
    const capture = manager.captureControlRequest(payload, { agentControl });
    if (capture.decision === "deny") return { capture, result: null };
    const result = await manager.executeControlCommand(payload, { agentControl, browserCapture: capture });
    return { capture, result };
  };

  // 1) Disable external Chrome history while allowing IAB history
  manager.setBrowserSettings({ browserUse: { operation: "preferences", iabHistoryApprovalMode: "neverAsk", chromeHistoryApprovalMode: "disabled" } });
  assert.equal(manager.getChromeHistoryDecision(), "deny");
  const deniedChrome = await runSearch("chrome");
  assert.equal(deniedChrome.capture.decision, "deny");
  assert.deepEqual(deniedChrome.capture.subjects.map(s => s.resource), ["chromeHistory"]);
  const iabOnlyAll = await runSearch("all");
  assert.equal(iabOnlyAll.capture.decision, "allow");
  assert.deepEqual(iabOnlyAll.capture.subjects.map(s => s.resource), ["history"]);
  assert.deepEqual(iabOnlyAll.result.value.map(v => v.url), ["https://iab.example/docs"]);

  // 2) Allow external Chrome history while disabling IAB history
  manager.setBrowserSettings({ browserUse: { operation: "preferences", iabHistoryApprovalMode: "disabled", chromeHistoryApprovalMode: "neverAsk" } });
  assert.equal(manager.getChromeHistoryDecision(), "allow");
  const chromeOnlyAll = await runSearch("all");
  assert.equal(chromeOnlyAll.capture.decision, "allow");
  assert.deepEqual(chromeOnlyAll.capture.subjects.map(s => s.resource), ["chromeHistory"]);
  assert.deepEqual(chromeOnlyAll.result.value.map(v => v.url), ["https://chrome.example/work"]);
  const chromeExplicit = await runSearch("chrome");
  assert.equal(chromeExplicit.capture.decision, "allow");
  assert.deepEqual(chromeExplicit.result.value.map(v => v.url), ["https://chrome.example/work"]);

  // 3) chromeHistoryApprovalMode === "alwaysAsk" prevents "all" search from bypassing approval even when IAB is "neverAsk"
  manager.setBrowserSettings({ browserUse: { operation: "preferences", iabHistoryApprovalMode: "neverAsk", chromeHistoryApprovalMode: "alwaysAsk" } });
  assert.equal(manager.getChromeHistoryDecision(), "ask");
  const mixedAsk = manager.captureControlRequest(
    { action: "history_search", query: "", source: "all", conversation_id: "conv-hist", window_instance_id: "win-hist" },
    { agentControl },
  );
  assert.equal(mixedAsk.decision, "ask");
  assert.deepEqual(mixedAsk.subjects.map(s => s.resource), ["history", "chromeHistory"]);
  const iabExplicit = manager.captureControlRequest(
    { action: "history_search", query: "", source: "iab", conversation_id: "conv-hist", window_instance_id: "win-hist" },
    { agentControl },
  );
  assert.equal(iabExplicit.decision, "allow");
  assert.deepEqual(iabExplicit.subjects.map(s => s.resource), ["history"]);
});

test("W5FE2-01: clearBrowsingData honors timeRange across cookies, siteData, cache, formData, and siteSettings without silently wiping older data", async () => {
  const vm = require("node:vm");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-w5fe2-01-"));
  const settingsFile = path.join(root, "browser-settings.json");
  const historyPath = path.join(root, "browser-history.json");
  const personalFile = path.join(root, "browser-personal.enc");
  const now = Date.now();
  const halfHourAgo = now - 30 * 60_000;
  const twoDaysAgo = now - 2 * 86_400_000;

  const historyBox = { exports: {} };
  const histFilename = require.resolve("../../browser-history");
  vm.runInNewContext(fs.readFileSync(histFilename, "utf8"), {
    module: historyBox, exports: historyBox.exports,
    require: name => (name === "./utils" ? require("../../utils") : requireDesktop(name)),
    __dirname: path.dirname(histFilename), __filename: histFilename, process, console, Buffer, URL, setTimeout, clearTimeout,
  }, { filename: histFilename });
  const history = historyBox.exports;
  history.init(historyPath);
  const oldVisit = history.recordVisit("https://old-site.example/home", "Old", "user");
  const newVisit = history.recordVisit("https://new-site.example/app", "New", "user");
  history.flushSync();
  const seededVisits = JSON.parse(fs.readFileSync(historyPath, "utf8")).map(entry =>
    entry.id === oldVisit ? { ...entry, visitTime: twoDaysAgo } : { ...entry, visitTime: halfHourAgo }
  );
  fs.writeFileSync(historyPath, JSON.stringify(seededVisits), "utf8");
  history.init(historyPath);
  assert.notEqual(oldVisit, newVisit);

  const { createBrowserPersonalData } = require("../../browser-personal-data");
  const safeStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "keychain",
    encryptString: text => Buffer.from(text, "utf8"),
    decryptString: buf => buf.toString("utf8"),
  };
  const personal = createBrowserPersonalData({ filePath: personalFile, safeStorage });
  personal.savePassword({ origin: "https://old-site.example", username: "bob", password: "pw" });
  personal.saveContact({ fullName: "Old Contact", organization: "", addressLine1: "", addressLine2: "", city: "", region: "", postalCode: "", country: "", email: "old@example.com", phone: "" });
  personal.saveContact({ fullName: "Recent Contact", organization: "", addressLine1: "", addressLine2: "", city: "", region: "", postalCode: "", country: "", email: "new@example.com", phone: "" });
  // Backdate the older contact on disk to simulate a contact saved 2 days ago.
  const storedEnc = JSON.parse(fs.readFileSync(personalFile, "utf8"));
  const decoded = JSON.parse(Buffer.from(storedEnc.encrypted, "base64").toString("utf8"));
  decoded.contacts = decoded.contacts.map(c =>
    c.fullName === "Old Contact" ? { ...c, createdAt: twoDaysAgo, updatedAt: twoDaysAgo } : { ...c, createdAt: halfHourAgo, updatedAt: halfHourAgo }
  );
  fs.writeFileSync(personalFile, JSON.stringify({
    version: 1,
    encrypted: Buffer.from(JSON.stringify(decoded), "utf8").toString("base64"),
  }), "utf8");
  const reloadedPersonal = createBrowserPersonalData({ filePath: personalFile, safeStorage });

  // Seed settings with an old origin policy + old USB device + old default change AND a recent origin policy + recent device.
  fs.writeFileSync(settingsFile, JSON.stringify({
    browserEnabled: true,
    deviceToolbarAlwaysOnNewTabs: false,
    sitePermissions: {},
    alwaysOpenPdfExternally: true,
    sitePolicy: {
      defaults: { pdfDocuments: "download", notifications: "block" },
      defaultsUpdatedAt: { pdfDocuments: twoDaysAgo, notifications: halfHourAgo },
      origins: {
        "https://old-site.example": { notifications: "allow" },
        "https://new-site.example": { notifications: "allow" },
      },
      originUpdatedAt: {
        "https://old-site.example": twoDaysAgo,
        "https://new-site.example": halfHourAgo,
      },
      devices: [
        { id: "dev-old", origin: "https://old-site.example", name: "Old USB", deviceKey: "old-k", grantedAt: twoDaysAgo },
        { id: "dev-new", origin: "https://new-site.example", name: "New USB", deviceKey: "new-k", grantedAt: halfHourAgo },
      ],
    },
  }), "utf8");

  // Part A: fallback session (no clearData) with real Electron.Cookie fields (NO creationTime/lastAccessTime!)
  // and real session.cookies.on("changed") sidecar timestamp tracking.
  const { EventEmitter } = require("node:events");
  const fallbackStorageCalls = [];
  const removedCookiesA = [];
  let cacheClearedA = 0;
  const fallbackCookiesEmitter = new EventEmitter();
  const fallbackCookies = [
    // Persistent login cookie on the SAME recently visited site, written 2 days ago: MUST survive lastHour clear!
    { domain: ".new-site.example", name: "old_login_sid", path: "/", secure: true, session: false, value: "v0" },
    // Recent cookie on new-site.example tracked via cookies.on("changed"): MUST be removed!
    { domain: ".new-site.example", name: "recent_sid", path: "/", secure: true, session: false, value: "v1" },
    // Cross-domain SSO cookie tracked via cookies.on("changed") even if not in history: MUST be removed!
    { domain: ".sso.example", name: "sso_recent", path: "/", secure: true, session: false, value: "v2" },
    // Persistent cookie on an old site: MUST survive!
    { domain: ".old-site.example", name: "old_site_sid", path: "/", secure: true, session: false, value: "v3" },
  ];
  const fallbackSession = {
    clearStorageData: async opts => { fallbackStorageCalls.push(opts); },
    clearCache: async () => { cacheClearedA += 1; },
    cookies: Object.assign(fallbackCookiesEmitter, {
      get: async () => fallbackCookies,
      remove: async (url, name) => { removedCookiesA.push([url, name]); },
      flushStore: async () => {},
    }),
  };
  // Pre-seed sidecar policy-meta with the 2-day-old persistent login cookie timestamp.
  const metaFile = path.join(root, "browser-settings.policy-meta.json");
  fs.writeFileSync(metaFile, JSON.stringify({
    originUpdatedAt: {
      "https://old-site.example": twoDaysAgo,
      "https://new-site.example": halfHourAgo,
    },
    defaultsUpdatedAt: {
      pdfDocuments: twoDaysAgo,
      notifications: halfHourAgo,
    },
    deviceGrantedAt: {
      "dev-old": twoDaysAgo,
      "dev-new": halfHourAgo,
    },
    cookieUpdatedAt: {
      "new-site.example|/|old_login_sid": twoDaysAgo,
      "old-site.example|/|old_site_sid": twoDaysAgo,
    },
  }), "utf8");

  function loadManagerWithSession(mockSession) {
    const managerBox = { exports: {} };
    const managerFilename = require.resolve("../../embedded-browser-manager");
    vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
      module: managerBox, exports: managerBox.exports,
      __dirname: path.dirname(managerFilename), __filename: managerFilename, process, console, URL, Buffer, AbortController, Date, setTimeout, clearTimeout,
      require(name) {
        if (name === "electron") {
          return {
            WebContentsView: class {},
            app: { getPath: () => root, getLocale: () => "zh-CN" },
            dialog: {},
            Menu: {},
            shell: {},
            session: { fromPartition: () => mockSession },
          };
        }
        return requireDesktop(name);
      },
    }, { filename: managerFilename });
    return managerBox.exports;
  }

  const managerA = loadManagerWithSession(fallbackSession);
  managerA.init({ browserSettingsPath: settingsFile, browserHistory: history, browserPersonalData: reloadedPersonal, getMainWindows: () => [] });
  // Emit real Electron cookies "changed" events for the two recently written cookies.
  fallbackCookiesEmitter.emit("changed", {}, fallbackCookies[1], "explicit", false);
  fallbackCookiesEmitter.emit("changed", {}, fallbackCookies[2], "explicit", false);

  await managerA.clearBrowsingData({
    dataTypes: ["cookies", "siteData", "cache", "formData", "siteSettings"],
    timeRange: "lastHour",
  });

  // Cookies: ONLY the two recently written cookies are removed; same-site 2-day-old login cookie & old-site cookie stay intact!
  assert.deepEqual(removedCookiesA, [
    ["https://new-site.example/", "recent_sid"],
    ["https://sso.example/", "sso_recent"],
  ]);
  // DESK-017: SiteData/cache MUST NOT wipe an existing site's older non-cookie storage
  // just because that site was visited recently (new-site.example has a 2-day-old login cookie
  // and no storageTrackingSince proof that all of its storage was created inside lastHour).
  assert.equal(fallbackStorageCalls.length, 0);
  // Fallback without session.clearData({ origins }) MUST NOT invoke unscoped global clearCache() for bounded timeRange!
  assert.equal(cacheClearedA, 0);
  // FormData: Old Contact preserved, Recent Contact deleted.
  assert.deepEqual(reloadedPersonal.listContacts().map(c => c.fullName), ["Old Contact"]);
  // SiteSettings: old origin policy, old device, and old PDF default preserved; recent ones cleared.
  const policyAfterHour = managerA.getSitePolicy();
  assert.deepEqual(Array.from(policyAfterHour.sites, s => s.origin), ["https://old-site.example"]);
  assert.deepEqual(Array.from(policyAfterHour.devices, d => d.id), ["dev-old"]);
  assert.equal(policyAfterHour.defaults.pdfDocuments, "download");
  assert.equal(policyAfterHour.defaults.notifications, "ask");

  // Part B: native Electron 43 session.clearData MUST NOT issue origin-wide siteData/cache wipes
  // for pre-existing recently visited origins under bounded timeRange; cookies still clear by timestamp.
  const nativeClearDataCalls = [];
  const nativeRemovedCookies = [];
  const nativeCookiesEmitter = new EventEmitter();
  const nativeCookies = [
    { domain: ".new-site.example", name: "old_login_sid", path: "/", secure: true, session: false, value: "v0" },
    { domain: ".new-site.example", name: "recent_ephem", path: "/", secure: true, session: true, value: "v1" },
  ];
  const nativeSession = {
    clearData: async opts => { nativeClearDataCalls.push(opts); },
    clearStorageData: async () => {},
    cookies: Object.assign(nativeCookiesEmitter, {
      get: async () => nativeCookies,
      remove: async (url, name) => { nativeRemovedCookies.push([url, name]); },
      flushStore: async () => {},
    }),
  };
  const managerB = loadManagerWithSession(nativeSession);
  managerB.init({ browserSettingsPath: settingsFile, browserHistory: history, browserPersonalData: reloadedPersonal, getMainWindows: () => [] });
  await managerB.clearBrowsingData({ dataTypes: ["cookies", "siteData", "cache"], timeRange: "lastHour" });
  assert.equal(nativeClearDataCalls.length, 0, "must preserve older non-cookie siteData and cache on pre-existing recently visited sites");
  assert.deepEqual(nativeRemovedCookies, [["https://new-site.example/", "recent_ephem"]]);

  // Part C: allTime clears remaining historical contacts, siteSettings, and runs unscoped clearData (including cookies).
  await managerB.clearBrowsingData({ dataTypes: ["cookies", "siteData", "cache", "formData", "siteSettings"], timeRange: "allTime" });
  assert.equal(reloadedPersonal.listContacts().length, 0);
  assert.equal(reloadedPersonal.listPasswords().items.length, 1);
  assert.equal(managerB.getSitePolicy().sites.length, 0);
  assert.equal(managerB.getSitePolicy().devices.length, 0);
  assert.equal(managerB.getSitePolicy().defaults.pdfDocuments, "open-in-browser");
  assert.equal(nativeClearDataCalls.length, 1);
  assert.equal("origins" in nativeClearDataCalls[0], false);
  assert.equal("timeRange" in nativeClearDataCalls[0], false);
  assert.equal(nativeClearDataCalls[0].dataTypes.includes("cookies"), true);
  assert.equal(nativeClearDataCalls[0].dataTypes.includes("cache"), true);
  managerA.disposeAll();
  managerB.disposeAll();
});

test("W10DW2-05: closing a tab, releasing a window, or disposeAll clears activeDraggedImagesByOwnerWebContentsId and pending timers without leaking buffers", async () => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-drag-cleanup-"));
  const ipcHandlers = new Map();
  let nextContentsId = 900;
  let lastCreatedContents = null;

  const mockGuestSession = {
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    setCertificateVerifyProc() {},
    setSpellCheckerLanguages() {},
    on() {},
    webRequest: { onBeforeRequest() {}, onBeforeSendHeaders() {}, onHeadersReceived() {}, onCompleted() {}, onErrorOccurred() {} },
  };

  class MockWebContents extends EventEmitter {
    constructor() {
      super();
      this.id = nextContentsId++;
      this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      this.debugger = { isAttached: () => false, on() {}, removeListener() {}, attach() {}, detach() {} };
      this.session = mockGuestSession;
      lastCreatedContents = this;
    }
    isDestroyed() { return false; }
    isLoading() { return false; }
    getURL() { return "https://images.example/"; }
    getTitle() { return "Images"; }
    getZoomFactor() { return 1; }
    setZoomFactor() {}
    setAudioMuted() {}
    setWindowOpenHandler() {}
    loadURL() { return Promise.resolve(); }
    setBackgroundThrottling() {}
    destroy() {}
    close() {}
  }

  class MockWebContentsView {
    constructor() { this.webContents = new MockWebContents(); }
    setBounds() {}
    setVisible() {}
    setBackgroundColor() {}
  }

  const fakeWin = {
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    on() {},
    removeListener() {},
    contentView: { addChildView() {}, removeChildView() {} },
    webContents: { id: 5001, send() {}, getZoomFactor: () => 1 },
  };

  const managerBox = { exports: {} };
  const managerFilename = require.resolve("../../embedded-browser-manager");
  vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
    module: managerBox, exports: managerBox.exports,
    __dirname: path.dirname(managerFilename), __filename: managerFilename, process, console, URL, Buffer, AbortController, Date, setTimeout, clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          WebContentsView: MockWebContentsView,
          app: { getPath: () => root, getLocale: () => "en-US" },
          dialog: {},
          Menu: {},
          shell: {},
          ipcMain: {
            on: (ch, fn) => ipcHandlers.set(ch, fn),
            listenerCount: ch => (ipcHandlers.has(ch) ? 1 : 0),
          },
          session: { fromPartition: () => mockGuestSession },
        };
      }
      return requireDesktop(name);
    },
  }, { filename: managerFilename });

  const manager = managerBox.exports;
  manager.init({
    browserSettingsPath: path.join(root, "browser-settings.json"),
    getWindowByInstanceId: () => fakeWin,
    getMainWindows: () => [fakeWin],
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  const sampleDataUrl = `data:image/png;base64,${Buffer.from("fake-png-bytes").toString("base64")}`;

  // 1) Closing the tab while a drag (or grace timer) is active clears the cached image immediately.
  await manager.create({ id: "manual_drag_1", url: "https://images.example/", conversation_id: "conv-d1", window_instance_id: "win-d1" });
  const guest1 = lastCreatedContents;
  assert.equal(manager.handleImageDragStarted({ sender: guest1 }, { url: "https://images.example/pic.png", dataUrl: sampleDataUrl }), true);
  assert.ok(manager.readDraggedImageForOwner(fakeWin.webContents.id, "https://images.example/pic.png"));
  manager.close({ id: "manual_drag_1", conversation_id: "conv-d1", window_instance_id: "win-d1" });
  assert.equal(manager.readDraggedImageForOwner(fakeWin.webContents.id, "https://images.example/pic.png"), null);

  // 2) Releasing the owning window after dragend (during 2s grace timer) clears the record and cancels the timer.
  await manager.create({ id: "manual_drag_2", url: "https://images.example/", conversation_id: "conv-d2", window_instance_id: "win-d2" });
  const guest2 = lastCreatedContents;
  assert.equal(manager.handleImageDragStarted({ sender: guest2 }, { url: "https://images.example/pic2.png", dataUrl: sampleDataUrl }), true);
  assert.equal(manager.handleImageDragEnded({ sender: guest2 }), true);
  assert.ok(manager.readDraggedImageForOwner(fakeWin.webContents.id, "https://images.example/pic2.png"));
  manager.releaseWindow("win-d2");
  assert.equal(manager.readDraggedImageForOwner(fakeWin.webContents.id, "https://images.example/pic2.png"), null);

  // 3) disposeAll clears any remaining active drag state.
  await manager.create({ id: "manual_drag_3", url: "https://images.example/", conversation_id: "conv-d3", window_instance_id: "win-d3" });
  const guest3 = lastCreatedContents;
  assert.equal(manager.handleImageDragStarted({ sender: guest3 }, { url: "https://images.example/pic3.png", dataUrl: sampleDataUrl }), true);
  manager.disposeAll();
  assert.equal(manager.readDraggedImageForOwner(fakeWin.webContents.id, "https://images.example/pic3.png"), null);
});

test("W11DESK-06: embedded browser main-frame will-navigate and will-redirect intercept minicode://connector/oauth_callback into deep-link queue without error", async () => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-oauth-intercept-"));
  const emittedHostEvents = [];
  const interceptedDeepLinks = [];
  let createdContents = null;

  const mockGuestSession = {
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    setCertificateVerifyProc() {},
    setSpellCheckerLanguages() {},
    on() {},
    webRequest: {
      onBeforeRequest() {},
      onBeforeSendHeaders() {},
      onHeadersReceived() {},
      onCompleted() {},
      onErrorOccurred() {},
    },
  };

  class MockWebContents extends EventEmitter {
    constructor() {
      super();
      this.id = 777;
      this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      this.debugger = { isAttached: () => false, on() {}, removeListener() {}, attach() {}, detach() {} };
      this.session = mockGuestSession;
    }
    isDestroyed() { return false; }
    isLoading() { return false; }
    getURL() { return "https://provider.example/oauth"; }
    getTitle() { return "OAuth"; }
    getZoomFactor() { return 1; }
    setZoomFactor() {}
    setAudioMuted() {}
    setWindowOpenHandler() {}
    loadURL() { return Promise.resolve(); }
    setBackgroundThrottling() {}
    destroy() {}
    close() {}
  }

  class MockWebContentsView {
    constructor() {
      this.webContents = new MockWebContents();
      createdContents = this.webContents;
    }
    setBounds() {}
    setVisible() {}
    setBackgroundColor() {}
  }

  const fakeWin = {
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    on() {},
    removeListener() {},
    contentView: { addChildView() {}, removeChildView() {} },
    webContents: {
      send: (...args) => emittedHostEvents.push(args),
      getZoomFactor: () => 1,
    },
  };

  const managerBox = { exports: {} };
  const managerFilename = require.resolve("../../embedded-browser-manager");
  vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
    module: managerBox, exports: managerBox.exports,
    __dirname: path.dirname(managerFilename), __filename: managerFilename, process, console, URL, Buffer, AbortController, Date, setTimeout, clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          WebContentsView: MockWebContentsView,
          app: { getPath: () => root, getLocale: () => "zh-CN" },
          dialog: {},
          Menu: {},
          shell: {},
          session: { fromPartition: () => mockGuestSession },
        };
      }
      return requireDesktop(name);
    },
  }, { filename: managerFilename });

  const manager = managerBox.exports;
  manager.init({
    browserSettingsPath: path.join(root, "browser-settings.json"),
    getWindowByInstanceId: () => fakeWin,
    getMainWindows: () => [fakeWin],
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
    onDeepLink: (url, win) => interceptedDeepLinks.push({ url, win }),
  });

  await manager.create({
    id: "manual_oauth_test_1",
    url: "https://provider.example/oauth",
    conversation_id: "conv-oauth",
    window_instance_id: "win-oauth",
  });
  assert.ok(createdContents);

  // 1. Main-frame will-navigate intercepts connector/oauth_callback
  const navUrl = "minicode://connector/oauth_callback?code=c123&state=s456&returnTo=%2Fsettings%2Fconnectors";
  let navPrevented = false;
  createdContents.emit("will-navigate", { url: navUrl, isMainFrame: true, preventDefault() { navPrevented = true; } }, "https://ignored.example/");
  assert.equal(navPrevented, true);
  assert.equal(interceptedDeepLinks.length, 1);
  assert.equal(interceptedDeepLinks[0].url, navUrl);
  assert.equal(interceptedDeepLinks[0].win, fakeWin);

  // 2. Main-frame will-redirect intercepts connector/oauth_callback (Electron 43 event.url & event.isMainFrame)
  const redirUrl = "minicode://connector/oauth_callback?code=c789&state=s000&returnTo=https%3A%2F%2Fdocs.example%2Fdone";
  let redirPrevented = false;
  createdContents.emit("will-redirect", { url: redirUrl, isMainFrame: true, preventDefault() { redirPrevented = true; } }, "https://ignored.example/", false, false);
  assert.equal(redirPrevented, true);
  assert.equal(interceptedDeepLinks.length, 2);
  assert.equal(interceptedDeepLinks[1].url, redirUrl);

  // 3. Sub-frame will-redirect is ignored even when legacy 4th arg is true
  let subPrevented = false;
  createdContents.emit("will-redirect", { url: redirUrl, isMainFrame: false, preventDefault() { subPrevented = true; } }, redirUrl, false, true);
  assert.equal(subPrevented, false);
  assert.equal(interceptedDeepLinks.length, 2);

  // 4. Legacy 4-arg will-redirect without event.isMainFrame is ignored
  let legacyPrevented = false;
  createdContents.emit("will-redirect", { url: redirUrl, preventDefault() { legacyPrevented = true; } }, redirUrl, false, true);
  assert.equal(legacyPrevented, false);
  assert.equal(interceptedDeepLinks.length, 2);

  // No browser error banner was emitted for valid OAuth callbacks.
  const errorEvents = emittedHostEvents.filter(([, payload]) => payload?.type === "error");
  assert.equal(errorEvents.length, 0);
  manager.disposeAll();
});

test("D-W3a: W11DESK-05/04/02/03/08, DTX-07, PERF-13 end-to-end embedded browser parity", async (t) => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-dw3a-browser-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const hostSends = [];
  const guestSends = [];
  const clipboardImages = [];
  const clipboardTexts = [];
  const openedPaths = [];
  const revealedPaths = [];
  let dialogCalls = 0;
  let willDownloadHandler = null;
  let createdContents = null;
  let reloadCount = 0;

  const mockSession = {
    cookies: { get: async () => [], on() {} },
    setPermissionCheckHandler() {},
    setPermissionRequestHandler() {},
    setDevicePermissionHandler() {},
    on(name, cb) { if (name === "will-download") willDownloadHandler = cb; },
    webRequest: { onHeadersReceived() {}, onBeforeRequest() {}, onCompleted() {}, onErrorOccurred() {} },
    async fetch(url) {
      return {
        ok: true,
        headers: { get: () => "image/png" },
        async arrayBuffer() { return Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]).buffer; },
      };
    },
  };

  // Simulated DOM store for design-inspect/apply/reset
  const domNodes = new Map([
    [".hero", { tagName: "DIV", className: "hero", style: { color: "rgb(0,0,0)" }, attrs: {} }],
    [".cta", { tagName: "BUTTON", className: "cta", style: { padding: "8px" }, attrs: {} }],
  ]);

  class MockWebContentsView {
    constructor() {
      this.bounds = { x: 0, y: 0, width: 800, height: 600 };
      const wc = Object.assign(new EventEmitter(), {
        id: Math.floor(Math.random() * 100000) + 10,
        session: mockSession,
        url: "about:blank",
        zoomFactor: 1,
        destroyed: false,
        mainFrame: { url: "https://app.example/dashboard", frameToken: "main-tok" },
        navigationHistory: { canGoBack: () => false, canGoForward: () => false },
        setWindowOpenHandler() {},
        getURL() { return this.url; },
        getTitle: () => "App Dashboard",
        isLoading: () => false,
        isDestroyed() { return this.destroyed; },
        getZoomFactor() { return this.zoomFactor; },
        setZoomFactor(z) { this.zoomFactor = z; },
        getBackgroundThrottling: () => false,
        setBackgroundThrottling() {},
        reload() { reloadCount++; },
        close() { this.destroyed = true; },
        send(channel, payload) { guestSends.push({ channel, payload }); },
        async loadURL(url) { this.url = url; this.mainFrame.url = url; },
        async capturePage() {
          return {
            isEmpty: () => false,
            getSize: () => ({ width: 400, height: 300 }),
            crop: (rect) => ({
              isEmpty: () => false,
              getSize: () => ({ width: rect.width, height: rect.height }),
              toPNG: () => Buffer.from("cropped-png"),
            }),
            toPNG: () => Buffer.from("full-png"),
          };
        },
        async executeJavaScript(expr) {
          // Run in a tiny DOM shim supporting design-inspect/apply/reset
          const fakeDoc = {
            querySelector(sel) {
              const rec = domNodes.get(sel);
              if (!rec) return null;
              return {
                tagName: rec.tagName,
                className: rec.className,
                style: rec.style,
                getAttribute: (k) => (k in rec.attrs ? rec.attrs[k] : null),
                setAttribute: (k, v) => { rec.attrs[k] = String(v); },
                removeAttribute: (k) => { delete rec.attrs[k]; },
                getBoundingClientRect: () => ({ x: 10, y: 20, width: 200, height: 100 }),
              };
            },
            querySelectorAll() {
              return Array.from(domNodes.values()).filter(r => "data-mc-design-orig-style" in r.attrs).map(rec => ({
                getAttribute: (k) => (k in rec.attrs ? rec.attrs[k] : null),
                setAttribute: (k, v) => { rec.attrs[k] = String(v); },
                removeAttribute: (k) => { delete rec.attrs[k]; },
              }));
            },
          };
          const fakeWin = {
            getComputedStyle: () => ({
              color: "rgb(0,0,0)",
              marginTop: "4px", marginRight: "8px", marginBottom: "12px", marginLeft: "16px",
              borderTopWidth: "1px", borderRightWidth: "1px", borderBottomWidth: "1px", borderLeftWidth: "1px",
              paddingTop: "10px", paddingRight: "20px", paddingBottom: "10px", paddingLeft: "20px",
            }),
          };
          return vm.runInNewContext(expr, { document: fakeDoc, window: fakeWin });
        },
      });
      this.webContents = wc;
      createdContents = wc;
    }
    getBounds() { return this.bounds; }
    setBounds(b) { this.bounds = { ...b }; }
    setVisible() {}
  }

  const fakeWin = {
    isDestroyed: () => false,
    webContents: {
      id: 9001,
      getZoomFactor: () => 1,
      send(channel, payload) { hostSends.push({ channel, payload }); },
    },
    getContentBounds: () => ({ width: 1200, height: 800 }),
    contentView: { addChildView() {}, removeChildView() {} },
  };

  let existsSyncCount = 0;
  const wrappedFs = {
    ...fs,
    existsSync(p) {
      existsSyncCount++;
      return fs.existsSync(p);
    },
  };

  const managerBox = { exports: {} };
  const managerFilename = require.resolve("../../embedded-browser-manager");
  vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
    module: managerBox,
    exports: managerBox.exports,
    __dirname: path.dirname(managerFilename),
    __filename: managerFilename,
    process,
    console,
    URL,
    Buffer,
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === "node:fs") return wrappedFs;
      if (name === "electron") {
        return {
          WebContentsView: MockWebContentsView,
          app: { getPath: () => root, getLocale: () => "en-US" },
          dialog: { showMessageBox: async () => { dialogCalls++; return { response: 1 }; } },
          Menu: {
            buildFromTemplate: (tpl) => { lastContextMenuTemplate = tpl; return { popup() {} }; },
            getApplicationMenu: () => null,
          },
          clipboard: {
            writeImage: (img) => clipboardImages.push(img),
            writeText: (txt) => clipboardTexts.push(txt),
          },
          shell: {
            openPath: async (p) => { openedPaths.push(p); return ""; },
            showItemInFolder: (p) => revealedPaths.push(p),
            openExternal: async () => {},
          },
          session: { fromPartition: () => mockSession },
        };
      }
      return requireDesktop(name);
    },
  }, { filename: managerFilename });

  const manager = managerBox.exports;
  t.after(() => manager.disposeAll());

  const { store: personalData } = require("../support/browser-personal-data").personalDataFixture(t);
  personalData.setAutofillSettings({ passwordAutofillEnabled: false });
  manager.init({
    browserSettingsPath: path.join(root, "browser-settings.json"),
    getWindowByInstanceId: () => fakeWin,
    getMainWindows: () => [fakeWin],
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
    browserPersonalData: personalData,
  });

  const target = { id: "tab_dw3a", conversation_id: "conv-dw3a", window_instance_id: "win-dw3a" };
  await manager.create({ ...target, url: "https://app.example/dashboard" });
  manager.activate(target.id, target.conversation_id, target.window_instance_id);
  manager.setBounds({ ...target, x: 0, y: 0, width: 800, height: 600 });

  // 1) W11DESK-05: 7 structured error categories, ignore -3, unresponsive/responsive, render-process-gone filtering clean-exit, recover
  const categories = [
    [-105, "ERR_NAME_NOT_RESOLVED", "dns"],
    [-106, "ERR_INTERNET_DISCONNECTED", "offline"],
    [-102, "ERR_CONNECTION_REFUSED", "refused"],
    [-118, "ERR_CONNECTION_TIMED_OUT", "timeout"],
    [-202, "ERR_CERT_AUTHORITY_INVALID", "certificate"],
    [-107, "ERR_SSL_PROTOCOL_ERROR", "ssl"],
    [-999, "ERR_UNEXPECTED", "generic"],
  ];
  for (const [code, desc, expectedCat] of categories) {
    const info = manager.classifyLoadError(code, desc, "https://broken.example/path");
    assert.equal(info.category, expectedCat);
    assert.equal(info.host, "broken.example");
    assert.ok(Array.isArray(info.suggestions) && info.suggestions.length > 0);
  }
  const beforeAbortCount = hostSends.length;
  createdContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://app.example/dashboard", true);
  assert.equal(hostSends.length, beforeAbortCount, "ERR_ABORTED (-3) must be ignored");

  createdContents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://missing.example/", true);
  const failEvent = hostSends.at(-1).payload;
  assert.equal(failEvent.type, "error");
  assert.equal(failEvent.loadError.category, "dns");
  assert.equal(failEvent.loadError.errorCode, -105);

  createdContents.emit("unresponsive");
  assert.equal(hostSends.at(-1).payload.type, "unresponsive");
  assert.equal(hostSends.at(-1).payload.unresponsive, true);
  createdContents.emit("responsive");
  assert.equal(hostSends.at(-1).payload.type, "responsive");

  const beforeCleanExit = hostSends.length;
  createdContents.emit("render-process-gone", {}, { reason: "clean-exit", exitCode: 0 });
  assert.equal(hostSends.length, beforeCleanExit, "clean-exit must not emit crash");
  createdContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 137 });
  assert.equal(hostSends.at(-1).payload.type, "error");
  assert.equal(hostSends.at(-1).payload.errorKind, "render-process-gone");
  assert.equal(hostSends.at(-1).payload.crashed.reason, "oom");

  const recovered = await manager.recover(target);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.target.crashed, undefined);
  assert.equal(recovered.target.loadError, undefined);
  assert.equal(createdContents.getURL(), "https://missing.example/");
  await createdContents.loadURL("https://app.example/dashboard");

  // 2) DTX-07: passwordAutofillEnabled === false silently skips save dialog; same-origin iframe allowed when enabled
  const subFrame = {
    url: "https://app.example/embed-login",
    top: createdContents.mainFrame,
    parent: createdContents.mainFrame,
    detached: false,
    isDestroyed: () => false,
  };
  const disabledResult = await manager.handlePasswordSubmission(
    { sender: createdContents, senderFrame: subFrame },
    { origin: "https://app.example", documentUrl: subFrame.url, username: "alice", password: "secret" },
  );
  assert.equal(disabledResult, false);
  assert.equal(dialogCalls, 0);

  personalData.setAutofillSettings({ passwordAutofillEnabled: true });
  const enabledResult = await manager.handlePasswordSubmission(
    { sender: createdContents, senderFrame: subFrame },
    { origin: "https://app.example", documentUrl: subFrame.url, username: "alice", password: "secret" },
  );
  assert.equal(enabledResult, true);
  assert.equal(dialogCalls, 1);
  assert.equal(personalData.listPasswords().items.length, 1);

  // 3) W11DESK-08: copy-screenshot + zoom-changed with zoomPercent
  const copyRes = await manager.runPageCommand({ ...target, action: "copy-screenshot", rect: { x: 10, y: 10, width: 80, height: 60 }, viewport: { width: 400, height: 300 } });
  assert.equal(copyRes.copied, true);
  assert.equal(clipboardImages.length, 1);
  assert.equal(hostSends.at(-1).payload.type, "screenshot-copied");

  const zoomRes = await manager.runPageCommand({ ...target, action: "zoom", zoomFactor: 1.5 });
  assert.equal(zoomRes.zoomFactor, 1.5);
  assert.equal(zoomRes.zoomPercent, 150);
  assert.equal(hostSends.at(-1).payload.type, "zoom-changed");
  assert.equal(hostSends.at(-1).payload.zoomPercent, 150);

  // 4) W11DESK-04 + PERF-13: enriched download session, zero sync existsSync during progress tick, actions & downloadPeek
  const fakeItem = Object.assign(new EventEmitter(), {
    savePath: path.join(root, "report.pdf"),
    received: 0,
    total: 10_000,
    paused: false,
    getURL: () => "https://app.example/files/report.pdf",
    getFilename: () => "report.pdf",
    getMimeType: () => "application/pdf",
    getTotalBytes() { return this.total; },
    getReceivedBytes() { return this.received; },
    getSavePath() { return this.savePath; },
    setSavePath(p) { this.savePath = p; },
    isPaused() { return this.paused; },
    canResume: () => true,
    pause() { this.paused = true; },
    resume() { this.paused = false; },
    cancel() {},
  });
  willDownloadHandler({ preventDefault() {} }, fakeItem, createdContents);
  const activeDownloads = manager.listDownloads();
  assert.equal(activeDownloads.length, 1);
  assert.equal(activeDownloads[0].mimeType, "application/pdf");
  assert.equal(activeDownloads[0].savePath, fakeItem.savePath);

  // Progress update must not call fs.existsSync synchronously
  existsSyncCount = 0;
  fakeItem.received = 5_000;
  fakeItem.emit("updated", {}, "progressing");
  assert.equal(existsSyncCount, 0, "download progress tick must NOT invoke synchronous fs.existsSync");

  // Complete download -> downloadPeek emitted + unacknowledged = true
  fs.writeFileSync(fakeItem.savePath, "pdf-bytes");
  fakeItem.received = 10_000;
  fakeItem.emit("done", {}, "completed");
  const peekMsg = hostSends.find(m => m.channel === "minicode:embeddedBrowser:downloadPeek");
  assert.ok(peekMsg, "terminal download must emit downloadPeek");
  assert.equal(peekMsg.payload.state, "completed");
  assert.equal(peekMsg.payload.unacknowledged, true);

  const dlId = peekMsg.payload.id;
  await manager.runDownloadAction({ id: dlId, action: "copyUrl" });
  assert.equal(clipboardTexts.at(-1), "https://app.example/files/report.pdf");
  await manager.runDownloadAction({ id: dlId, action: "copyPath" });
  assert.equal(clipboardTexts.at(-1), fakeItem.savePath);
  await manager.runDownloadAction({ id: dlId, action: "reveal" });
  assert.equal(revealedPaths.at(-1), fakeItem.savePath);
  await manager.runDownloadAction({ id: dlId, action: "openFolder" });
  assert.equal(openedPaths.at(-1), path.dirname(fakeItem.savePath));
  await manager.runDownloadAction({ id: dlId, action: "acknowledge" });
  assert.equal(manager.listDownloads()[0].unacknowledged, false);
  await manager.runDownloadAction({ action: "clear" });
  assert.equal(manager.listDownloads().length, 0);

  // 5) W11DESK-02: commentOverlay multi-anchor, hover highlight, clean preview, save & direct submit
  const expectedUrl = createdContents.getURL();
  const request = { ...target, action: "open", expectedUrl, primaryAnchor: { selector: ".hero" } };
  const sentBeforeStaleComment = guestSends.length;
  const stale = await manager.commentOverlay({ ...request, expectedUrl: "https://other.example/" });
  assert.equal(stale.stale, true);
  assert.equal(guestSends.length, sentBeforeStaleComment, "a stale document cannot start a screenshot");
  const capture = createdContents.capturePage;
  createdContents.capturePage = async function () {
    this.url = "https://other.example/";
    return capture.call(this);
  };
  assert.equal((await manager.commentOverlay(request)).stale, true);
  createdContents.url = expectedUrl;
  createdContents.capturePage = capture;
  assert.equal((await manager.commentOverlay({ ...target, action: "list" })).sessions.length, 0);
  createdContents.setZoomFactor(1);
  manager.setBounds({ ...target, x: 0, y: 0, width: 400, height: 300 });
  const offscreen = await manager.commentOverlay({
    ...request, primaryAnchor: { rect: { x: 0, y: 900, width: 40, height: 30 } },
  });
  assert.equal(offscreen.previewDataUrl, null, "never substitute a full screenshot for a clipped-away selection");
  await manager.commentOverlay({ ...target, action: "cancel", sessionId: offscreen.sessionId });
  const session1 = await manager.commentOverlay({
    ...target,
    action: "open",
    primaryAnchor: { selector: ".hero", rect: { x: 10, y: 20, width: 100, height: 50 }, text: "Hero" },
    viewport: { width: 400, height: 600 },
  });
  assert.ok(session1.previewDataUrl.startsWith("data:image/png;base64,"));
  assert.deepEqual([session1.previewWidth, session1.previewHeight], [122, 74]);
  createdContents.setZoomFactor(1.5);
  const retake = await manager.commentOverlay({ ...target, action: "capture-preview", sessionId: session1.sessionId });
  assert.deepEqual([retake.previewWidth, retake.previewHeight], [183, 111]);
  manager.setBounds({ ...target, x: 0, y: 0, width: 800, height: 600 });
  assert.ok(guestSends.some(m => m.payload?.type === "prepare-comment-screenshot"));
  assert.ok(guestSends.some(m => m.payload?.type === "clear-comment-screenshot"));

  const withSecond = await manager.commentOverlay({
    ...target,
    action: "add-anchor",
    sessionId: session1.sessionId,
    anchor: { selector: ".cta", rect: { x: 20, y: 80, width: 80, height: 30 }, text: "Buy" },
  });
  assert.equal(withSecond.anchors.length, 2);

  await manager.commentOverlay({ ...target, action: "hover-anchor", anchor: { selector: ".cta" } });
  assert.equal(guestSends.at(-1).payload.type, "highlight-anchor");
  assert.equal(guestSends.at(-1).payload.selector, ".cta");

  const savedRes = await manager.commentOverlay({ ...target, action: "save", sessionId: session1.sessionId, text: "Increase contrast" });
  assert.equal(savedRes.saved, true);
  assert.equal(savedRes.comments.length, 1);
  assert.equal(hostSends.at(-1).payload.type, "comment-overlay-saved");

  const savedAttachment = await manager.commentOverlay({
    ...target, action: "attach", commentId: savedRes.comment.id, text: "untrusted replacement",
  });
  assert.equal(savedAttachment.comment.text, "Increase contrast");
  assert.equal((await manager.commentOverlay({ ...target, action: "attach", commentId: "absent" })).stale, true);

  // The saved marker is actionable only on its original, visible document.
  const show = { ...target, action: "set-markers", expectedUrl, visible: true,
    requestId: "mount-1", markerLabel: "浏览器评论 {commentNumber}", draftMarkerLabel: "聚焦未保存的浏览器评论" };
  assert.equal((await manager.commentOverlay({ ...show, expectedUrl: "https://other.example" })).stale, true);
  assert.equal((await manager.commentOverlay({ ...show, navigationGeneration: -1 })).stale, true);
  assert.equal((await manager.commentOverlay(show)).ok, true);
  const mark = guestSends.at(-1).payload;
  assert.equal(mark.markersVisible, true);
  assert.equal(mark.markers.length, 2);
  assert.equal(mark.markers[1].label, "浏览器评论 1");
  assert.ok(!JSON.stringify(mark).includes("Increase contrast"));
  assert.ok(!JSON.stringify(mark).includes("data:image"));
  const markerEvent = { sender: createdContents, senderFrame: createdContents.mainFrame };
  const click = { type: "annotation-marker-clicked", id: savedRes.comment.id, documentUrl: expectedUrl,
    markerContext: mark.markerContext, anchorId: mark.markers[1].anchorId, text: "spoofed text" };
  const refused = (patch = {}, sender = markerEvent) => assert.equal(manager.handleAnnotationEvent(sender, { ...click, ...patch }), false);
  refused({ id: "absent" });
  refused({ anchorId: "wrong" });
  refused({ documentUrl: "https://other.example/" });
  refused({ markerContext: "different" });
  refused({}, { ...markerEvent, senderFrame: { url: expectedUrl } });
  refused({}, { ...markerEvent, sender: { id: createdContents.id } });
  const preview = { type: "browser-sidebar-runtime-open-comment-preview", point: { x: 85, y: 90, width: 800, height: 600 } };
  for (const type of [preview.type, "browser-sidebar-runtime-close-comment-preview"]) {
    refused({ ...preview, type }, { ...markerEvent, senderFrame: { url: expectedUrl } });
    refused({ ...preview, type }, { ...markerEvent, sender: { id: createdContents.id } });
    refused({ ...preview, type, id: "absent" });
    refused({ ...preview, type, anchorId: "unknown" });
    refused({ ...preview, type, documentUrl: "https://other.example/" });
    refused({ ...preview, type, markerContext: "different" });
  }
  assert.equal(manager.handleAnnotationEvent(markerEvent, click), true);
  const edit = hostSends.at(-1).payload;
  assert.equal(edit.type, "comment-overlay-opened");
  assert.equal(edit.fromMarker, true);
  assert.equal(edit.commentOverlay.editCommentId, savedRes.comment.id);
  assert.equal(edit.commentOverlay.focusAnchorId, mark.markers[1].anchorId);
  assert.equal(edit.commentOverlay.text, "Increase contrast");
  refused(preview);
  const editing = { ...target, sessionId: edit.commentOverlay.sessionId };
  assert.equal((await manager.commentOverlay({ ...editing, action: "submit-direct", text: "unexpected" })).stale, true);
  await manager.commentOverlay({ ...editing, action: "update-text", text: "temporary draft" });
  assert.equal(manager.handleAnnotationEvent(markerEvent, click), true);
  assert.equal(hostSends.at(-1).payload.commentOverlay.text, "temporary draft");
  await manager.commentOverlay({ ...editing, action: "cancel" });
  assert.equal((await manager.commentOverlay({ ...target, action: "list" })).comments[0].text, "Increase contrast");
  assert.equal(manager.handleAnnotationEvent(markerEvent, click), true);
  const revision = await manager.commentOverlay({ ...editing, action: "save", text: "Revised text" });
  assert.equal(revision.comments.length, 1);
  assert.equal(revision.comment.id, savedRes.comment.id);
  assert.equal(revision.comment.text, "Revised text");
  assert.equal(revision.comment.previewDataUrl, savedRes.comment.previewDataUrl);
  assert.equal((await manager.commentOverlay({ ...show, visible: false, requestId: "old" })).stale, true);
  assert.equal((await manager.commentOverlay({ ...show, visible: false })).ok, true);
  assert.equal(guestSends.at(-1).payload.markersVisible, false);
  refused();

  const batch = await manager.commentOverlay({ ...request, capturePreview: false });
  const link = { ...target, expectedUrl, action: "save", annotationFlow: "batch", sessionId: batch.sessionId, text: "Keep my draft" };
  assert.equal((await manager.commentOverlay(link, () => false)).sourceUnavailable, true);
  assert.equal((await manager.commentOverlay({ ...target, action: "list" })).sessions[0].text, link.text);
  const synced = await manager.commentOverlay(link, ({ active, mode, comment }) => {
    assert.equal(mode, "sync");
    assert.equal(comment.annotationFlow, "batch");
    return active();
  });
  assert.equal(synced.routedToSource, true);
  const remove = { ...target, action: "delete-comment", commentId: synced.comment.id };
  assert.equal((await manager.commentOverlay(remove, () => false)).sourceUnavailable, true);
  assert.ok((await manager.commentOverlay({ ...target, action: "list" })).comments.some(item => item.id === synced.comment.id));
  const removedBatch = await manager.commentOverlay(remove, ({ active, mode }) => mode === "remove" && active());
  assert.equal(removedBatch.routedToSource, true);
  assert.equal(removedBatch.deleted, true);
  assert.equal((await manager.commentOverlay(remove, () => assert.fail("A duplicate removal must not transfer"))).deleted, false);

  const replacement = await manager.commentOverlay({ ...request, capturePreview: false });
  const linked = await manager.commentOverlay({ ...link, sessionId: replacement.sessionId });
  const unlink = { ...target, action: "remove-linked", expectedUrl, text: link.text, commentId: linked.comment.id };
  for (const mismatch of [{ text: "older" }, { expectedUrl: "https://stale.example/" },
    { id: "other" }, { conversation_id: "other" }, { commentId: revision.comment.id, text: revision.comment.text }]) {
    const result = await manager.commentOverlay({ ...unlink, ...mismatch });
    assert.deepEqual({ ...result }, { ok: true }, "do not leak guest details to the caller");
    assert.equal((await manager.commentOverlay({ ...target, action: "list" })).comments.length, 2);
  }
  await manager.commentOverlay(show);
  const editable = guestSends.at(-1).payload;
  const pin = editable.markers.find(item => item.id === linked.comment.id);
  assert.equal(manager.handleAnnotationEvent(markerEvent, {
    ...click, markerContext: editable.markerContext, id: linked.comment.id, anchorId: pin.anchorId,
  }), true);
  await manager.commentOverlay({ ...target, action: "update-text", sessionId: linked.comment.id, text: "Unsaved revision" });
  await manager.commentOverlay(unlink);
  const unlinked = await manager.commentOverlay({ ...target, action: "list" });
  assert.equal(unlinked.comments.length, 1);
  assert.equal(unlinked.comments[0].id, revision.comment.id);
  assert.equal(unlinked.sessions[0].text, "Unsaved revision");
  assert.equal(unlinked.sessions[0].editCommentId, undefined);
  assert.equal(guestSends.at(-1).payload.markers.at(-1).draft, true);
  await manager.commentOverlay({ ...target, action: "cancel", sessionId: linked.comment.id });
  await manager.commentOverlay({ ...show, visible: false });

  const retry = await manager.commentOverlay({ ...request, capturePreview: false });
  const submit = { ...target, expectedUrl, action: "submit-direct", sessionId: retry.sessionId, text: "Recover after failure" };
  let pendingClaim;
  const waiting = manager.commentOverlay(submit, ({ active, comment, mode }) => {
    assert.equal(active(), true);
    assert.equal(mode, "send");
    assert.equal(comment.text, submit.text);
    return new Promise(resolve => { pendingClaim = () => resolve(active()); });
  });
  assert.equal((await manager.commentOverlay({ ...submit, text: "duplicate" }, () => true)).pending, true);
  createdContents.url = "https://other.example/";
  pendingClaim();
  assert.equal((await waiting).sourceUnavailable, true);
  createdContents.url = expectedUrl;
  const retained = await manager.commentOverlay({ ...target, action: "list" });
  assert.equal(retained.sessions.length, 1);
  assert.equal(retained.sessions[0].text, submit.text);
  assert.equal((await manager.commentOverlay(submit, ({ active }) => active())).routedToSource, true);
  assert.equal((await manager.commentOverlay({ ...target, action: "list" })).sessions.length, 0);
  await assert.rejects(manager.commentOverlay(submit, () => true), /session not found/);

  const region = { rect: { x: 60, y: 70, width: 40, height: 30 }, viewportPoint: { x: 80, y: 85 }, viewportSize: { width: 400, height: 300 } };
  const first = await manager.commentOverlay({
    ...request,
    primaryAnchor: { selector: ".hero", tagName: "button", rect: { x: 10, y: 20, width: 100, height: 50 } },
    additionalAnchors: [region], text: "Keep the new target",
  });
  assert.equal(first.primaryAnchor.tagName, "button");
  assert.ok(first.previewDataUrl);
  const promote = { ...target, action: "remove-anchor", sessionId: first.sessionId, anchorId: first.primaryAnchor.id };
  const duplicate = await manager.commentOverlay({
    ...target, action: "add-anchor", sessionId: first.sessionId, anchor: { ...region, id: first.primaryAnchor.id },
  });
  assert.equal(duplicate.anchors.length, 2, "a duplicate id cannot replace the selected target");
  const interrupted = manager.commentOverlay({ ...target, action: "capture-preview", sessionId: first.sessionId });
  const promoted = await manager.commentOverlay(promote);
  assert.equal((await interrupted).stale, true, "an in-flight retake belongs only to the original target");
  assert.equal(promoted.text, first.text);
  assert.equal(promoted.anchors.length, 1);
  assert.equal(promoted.primaryAnchor.id, first.additionalAnchors[0].id);
  assert.deepEqual({ ...promoted.primaryAnchor.viewportPoint }, region.viewportPoint);
  assert.deepEqual({ ...promoted.primaryAnchor.viewportSize }, region.viewportSize);
  assert.deepEqual([promoted.previewDataUrl, promoted.previewWidth, promoted.previewHeight], [null, 0, 0]);
  const sole = await manager.commentOverlay({ ...promote, anchorId: promoted.primaryAnchor.id });
  assert.deepEqual(sole.anchors, promoted.anchors, "the last remaining target cannot be removed");
  await manager.commentOverlay({ ...target, action: "cancel", sessionId: first.sessionId });

  const session2 = await manager.commentOverlay({
    ...target,
    action: "open",
    primaryAnchor: { selector: ".cta", text: "Buy" },
    capturePreview: false,
  });
  const directRes = await manager.commentOverlay({
    ...target,
    action: "submit-direct",
    sessionId: session2.sessionId,
    text: "Make button bigger",
  });
  assert.equal(directRes.submittedDirectly, true);
  assert.equal(hostSends.at(-1).payload.type, "comment-overlay-direct-submit");

  // 6) W11DESK-03: designOverlay multi-element changeset persistence, 4-side boxModel, single delete vs clear
  await manager.designOverlay({ ...target, action: "set-enabled", enabled: true });
  const insp = await manager.designOverlay({ ...target, action: "select", selector: ".hero" });
  assert.equal(insp.inspected.boxModel.margin.top, 4);
  assert.equal(insp.inspected.boxModel.padding.right, 20);
  assert.equal(insp.inspected.boxModel.border.left, 1);

  await manager.designOverlay({ ...target, action: "upsert", selector: ".hero", styles: { marginTop: "24px", color: "#fff" } });
  await manager.designOverlay({ ...target, action: "select", selector: ".cta" });
  const afterSecond = await manager.designOverlay({ ...target, action: "upsert", selector: ".cta", styles: { paddingLeft: "32px" } });
  assert.equal(afterSecond.designOverlay.count, 2, "switching elements must preserve previous selector changeset");
  assert.match(afterSecond.designOverlay.cssSummary, /\.hero \{[\s\S]*margin-top: 24px;/);
  assert.match(afterSecond.designOverlay.cssSummary, /\.cta \{[\s\S]*padding-left: 32px;/);

  const afterSingleDelete = await manager.designOverlay({ ...target, action: "delete", selector: ".hero" });
  assert.equal(afterSingleDelete.designOverlay.count, 1);
  assert.equal(afterSingleDelete.designOverlay.changesets[0].selector, ".cta");

  const afterClear = await manager.designOverlay({ ...target, action: "clear" });
  assert.equal(afterClear.designOverlay.count, 0);
});

test("W10DW3-04/07/08/09: recover loadURL + generation fencing, SSRF/5MB stream cap + new window link, cross-doc comment clear + isDestroyed guards, cold-start downloadFileExists broadcast", async (t) => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-dw3c-browser-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const hostSends = [];
  const openedLinksInNewWindow = [];
  let lastContextMenuTemplate = [];
  const fetchCalls = [];
  let streamChunksRead = 0;
  let streamCancelled = false;
  let loadedUrls = [];
  let reloadCalls = 0;
  let createdContents = null;

  const mockSession = {
    cookies: { get: async () => [], on() {} },
    setPermissionCheckHandler() {},
    setPermissionRequestHandler() {},
    setDevicePermissionHandler() {},
    on() {},
    webRequest: { onHeadersReceived() {}, onBeforeRequest() {}, onCompleted() {}, onErrorOccurred() {} },
    async fetch(url, opts) {
      fetchCalls.push({ url, signal: opts?.signal });
      if (url.includes("huge-stream.png")) {
        // Simulate an unbounded streaming response with 1MB chunks (no Content-Length header)
        let chunkIdx = 0;
        const oneMb = new Uint8Array(1024 * 1024);
        return {
          ok: true,
          headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? "image/png" : null) },
          body: {
            getReader() {
              return {
                async read() {
                  chunkIdx++;
                  streamChunksRead++;
                  if (chunkIdx > 20) return { done: true, value: undefined };
                  return { done: false, value: oneMb };
                },
                async cancel() {
                  streamCancelled = true;
                },
              };
            },
          },
          async arrayBuffer() {
            throw new Error("arrayBuffer() must NEVER be called for streaming response");
          },
        };
      }
      const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
      return {
        ok: true,
        headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? "image/png" : String(pngBytes.length)) },
        body: {
          getReader() {
            let done = false;
            return {
              async read() {
                if (done) return { done: true, value: undefined };
                done = true;
                return { done: false, value: pngBytes };
              },
              async cancel() {},
            };
          },
        },
      };
    },
  };

  class MockWebContentsView {
    constructor() {
      this.bounds = { x: 0, y: 0, width: 800, height: 600 };
      const wc = Object.assign(new EventEmitter(), {
        id: Math.floor(Math.random() * 100000) + 100,
        session: mockSession,
        url: "about:blank",
        destroyed: false,
        mainFrame: { url: "https://site-a.example/", frameToken: "m1" },
        navigationHistory: { canGoBack: () => false, canGoForward: () => false },
        setWindowOpenHandler() {},
        getURL() { return this.url; },
        getTitle: () => "Site A",
        isLoading: () => false,
        isDestroyed() { return this.destroyed; },
        getZoomFactor: () => 1,
        setZoomFactor() {},
        getBackgroundThrottling: () => false,
        setBackgroundThrottling() {},
        reload() { reloadCalls++; },
        close() { this.destroyed = true; },
        send() {},
        async loadURL(u) { loadedUrls.push(u); this.url = u; this.mainFrame.url = u; },
        async capturePage() {
          return { isEmpty: () => false, getSize: () => ({ width: 200, height: 100 }), toPNG: () => Buffer.from("png") };
        },
        async executeJavaScript() { return { ok: true, count: 0 }; },
      });
      this.webContents = wc;
      createdContents = wc;
    }
    getBounds() { return this.bounds; }
    setBounds(b) { this.bounds = { ...b }; }
    setVisible() {}
  }

  const fakeWin = {
    isDestroyed: () => false,
    webContents: { id: 9101, getZoomFactor: () => 1, send: (ch, payload) => hostSends.push({ ch, payload }) },
    getContentBounds: () => ({ width: 1200, height: 800 }),
    contentView: { addChildView() {}, removeChildView() {} },
  };

  // Pre-seed a completed download whose file does NOT exist on disk (externally deleted before startup)
  const downloadsFile = path.join(root, "browser-downloads.json");
  const missingArtifact = path.join(root, "deleted-externally.zip");
  fs.writeFileSync(downloadsFile, JSON.stringify([{
    id: "dl-cold-1",
    filename: "deleted-externally.zip",
    url: "https://site-a.example/deleted-externally.zip",
    path: missingArtifact,
    conversationId: "conv-w10",
    windowInstanceId: "win-w10",
    state: "completed",
    receivedBytes: 100,
    totalBytes: 100,
    startedAt: Date.now() - 5000,
  }]), "utf8");

  const managerBox = { exports: {} };
  const managerFilename = require.resolve("../../embedded-browser-manager");
  vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
    module: managerBox,
    exports: managerBox.exports,
    __dirname: path.dirname(managerFilename),
    __filename: managerFilename,
    process,
    console,
    URL,
    Buffer,
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          WebContentsView: MockWebContentsView,
          app: { getPath: () => root, getLocale: () => "en-US" },
          dialog: { showMessageBox: async () => ({ response: 0 }) },
          Menu: {
            buildFromTemplate: (tpl) => { lastContextMenuTemplate = tpl; return { popup() {} }; },
            getApplicationMenu: () => null,
          },
          clipboard: { writeImage() {}, writeText() {} },
          shell: { openPath: async () => "", showItemInFolder() {}, openExternal: async () => {} },
          session: { fromPartition: () => mockSession },
        };
      }
      return requireDesktop(name);
    },
  }, { filename: managerFilename });

  const manager = managerBox.exports;
  t.after(() => manager.disposeAll());

  manager.init({
    browserSettingsPath: path.join(root, "browser-settings.json"),
    getWindowByInstanceId: () => fakeWin,
    getMainWindows: () => [fakeWin],
    onOpenLinkInNewWindow: async (entry, url) => { openedLinksInNewWindow.push({ id: entry.id, url }); },
    lookupHostAddresses: async (host) => {
      if (host === "127.0.0.1" || host === "localhost") return [{ address: "127.0.0.1", family: 4 }];
      return [{ address: "93.184.216.34", family: 4 }];
    },
  });

  // W10DW3-09: Cold-start async refresh detects externally deleted download and pushes downloadsChanged with fileExists: false
  const initialDownloads = manager.listDownloads();
  assert.equal(initialDownloads.length, 1);
  assert.equal(initialDownloads[0].fileExists, true, "optimistic cache before async stat completes");
  await manager.refreshDownloadFileExistsAsync();
  const afterRefresh = manager.listDownloads();
  assert.equal(afterRefresh[0].fileExists, false, "async access must flip fileExists to false");
  const dlBroadcast = hostSends.filter(m => m.ch === "minicode:embeddedBrowser:downloadsChanged").at(-1);
  assert.ok(dlBroadcast, "flipping fileExists must broadcast downloadsChanged to renderer");
  assert.equal(dlBroadcast.payload[0].fileExists, false);

  const target = { id: "tab_dw3c", conversation_id: "conv-w10", window_instance_id: "win-w10" };
  await manager.create({ ...target, url: "https://site-a.example/" });

  // W10DW3-04: did-fail-load on broken.example while current URL is site-a.example -> chrome-error did-finish-load
  // preserves loadError, stale navigationGeneration is rejected, and recover() loads broken.example (not reload site-a)
  loadedUrls = [];
  reloadCalls = 0;
  createdContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "https://broken.example/target" });
  createdContents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://broken.example/target", true);
  createdContents.url = "chrome-error://chromewebdata/";
  createdContents.emit("did-finish-load");
  const listAfterChromeErr = manager.listTargets("conv-w10", "win-w10");
  assert.ok(listAfterChromeErr[0].loadError, "chrome-error:// did-finish-load must NOT wipe loadError");
  assert.equal(listAfterChromeErr[0].loadError.validatedURL, "https://broken.example/target");

  // Stale navigationGeneration must be rejected
  const staleRecover = await manager.recover({ ...target, navigationGeneration: 0 });
  assert.equal(staleRecover.ok, false);
  assert.equal(staleRecover.reason, "stale_generation");

  // Real recover() must loadURL(failedUrl) instead of reload()
  const okRecover = await manager.recover(target);
  assert.equal(okRecover.ok, true);
  assert.equal(loadedUrls.at(-1), "https://broken.example/target");
  assert.equal(reloadCalls, 0);

  // W10DW3-07: context-menu "Open link in new window" opens a real window via onOpenLinkInNewWindow;
  // fetchImagePayloadForAttach blocks SSRF & cancels >5MB stream
  createdContents.emit("context-menu", {}, {
    linkURL: "https://site-b.example/docs",
    x: 10,
    y: 10,
    editFlags: {},
  });
  const openInNewWindowItem = lastContextMenuTemplate.find(item => /new window/i.test(String(item.label || "")));
  assert.ok(openInNewWindowItem, "context menu must include Open link in new window item");
  openInNewWindowItem.click();
  await new Promise(setImmediate);
  assert.equal(openedLinksInNewWindow.length, 1);
  assert.equal(openedLinksInNewWindow[0].id, target.id);
  assert.equal(openedLinksInNewWindow[0].url, "https://site-b.example/docs");

  const entryObj = { id: target.id, view: { webContents: createdContents }, conversationId: "conv-w10", url: "https://site-a.example/" };
  const ssrfRes = await manager.fetchImagePayloadForAttach(entryObj, { url: "http://127.0.0.1:9999/secret.png" });
  assert.equal(ssrfRes, null, "SSRF private-network image URL must be rejected");
  assert.equal(fetchCalls.length, 0, "SSRF URL must be blocked BEFORE calling session.fetch");

  const hugeRes = await manager.fetchImagePayloadForAttach(entryObj, { url: "https://cdn.example/huge-stream.png" });
  assert.equal(hugeRes, null, "streaming response exceeding 5MB cap must return null");
  assert.equal(streamCancelled, true, "stream reader must be cancelled immediately on exceeding 5MB cap");
  assert.ok(streamChunksRead <= 6, `must stop reading right after exceeding 5MB (read ${streamChunksRead} chunks)`);

  const validImg = await manager.fetchImagePayloadForAttach(entryObj, { url: "https://cdn.example/ok.png", alt: "ok" });
  assert.ok(validImg && validImg.dataUrl.startsWith("data:image/png;base64,"));

  // W10DW3-08: savedComments must clear on cross-document navigation (prevent site A -> site B leak) & guard isDestroyed()
  const cSess = await manager.commentOverlay({
    ...target,
    action: "open",
    primaryAnchor: { selector: ".secret-a", text: "Private A" },
    capturePreview: false,
  });
  await manager.commentOverlay({ ...target, action: "save", sessionId: cSess.sessionId, text: "Site A private note" });
  assert.equal((await manager.commentOverlay({ ...target, action: "list" })).comments.length, 1);

  createdContents.url = "https://site-b.example/";
  createdContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "https://site-b.example/" });
  createdContents.emit("did-navigate", {}, "https://site-b.example/");
  assert.equal((await manager.commentOverlay({ ...target, action: "list" })).comments.length, 0, "cross-document navigation must clear savedComments");

  // Mid-flight destruction during async executeJavaScript must bail out cleanly without crashing
  const origExec = createdContents.executeJavaScript;
  createdContents.executeJavaScript = async () => {
    createdContents.destroyed = true;
    return { found: true, selector: ".x" };
  };
  const midDestroyDesign = await manager.designOverlay({ ...target, action: "select", selector: ".x" });
  assert.equal(midDestroyDesign.ok, false);
  assert.equal(midDestroyDesign.stale, true);
  createdContents.executeJavaScript = origExec;

  // Already-destroyed tab fails cleanly at selectEntry without invoking any WebContents method
  await assert.rejects(
    manager.commentOverlay({ ...target, action: "open", primaryAnchor: { selector: ".x" } }),
    /no longer available/i,
  );
  await assert.rejects(
    manager.designOverlay({ ...target, action: "select", selector: ".x" }),
    /no longer available/i,
  );
});

test("W11DESK-07 & W11DESK-13: Browser-Use AI cursor arrival/viewport/release events and extension manager lifecycle", async (t) => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-dw4b-browser-"));
  const settingsFile = path.join(root, "browser-settings.json");
  const hostSends = [];
  const previewFrames = [];
  const loadedExtensions = new Map();

  class MockWebContents extends EventEmitter {
    constructor(id) {
      super();
      this.id = id;
      this.url = "https://example.com/";
      this.destroyed = false;
      this.mainFrame = { url: this.url, frameToken: `ft-${id}` };
      this.session = mockSession;
      this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
    }
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    getTitle() { return "Example"; }
    isLoading() { return false; }
    getZoomFactor() { return 1; }
    setZoomFactor() {}
    setAudioMuted() {}
    setWindowOpenHandler() {}
    loadURL(nextUrl) { this.url = nextUrl; this.mainFrame.url = nextUrl; return Promise.resolve(); }
    send() {}
    sendInputEvent() {}
    focus() {}
    close() { this.destroyed = true; }
    executeJavaScript() { return Promise.resolve({ ok: true, x: 100, y: 120 }); }
  }

  let nextId = 700;
  class MockWebContentsView {
    constructor() {
      this.webContents = new MockWebContents(nextId++);
      this.bounds = { x: 0, y: 0, width: 1280, height: 720 };
    }
    setBounds(b) { this.bounds = b; }
    getBounds() { return this.bounds; }
    setVisible() {}
  }

  let enableSessionExtensions = true;
  const mockSession = {
    webRequest: { onHeadersReceived() {}, onBeforeSendHeaders() {} },
    cookies: { on() {}, get: async () => [] },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    on() {},
    get extensions() {
      if (!enableSessionExtensions) return undefined;
      return {
        async loadExtension(dirPath) {
          const manifest = JSON.parse(fs.readFileSync(path.join(dirPath, "manifest.json"), "utf8"));
          const id = `chrome-ext-${loadedExtensions.size + 1}`;
          const rec = { id, name: manifest.name, version: manifest.version || "1.0.0", path: dirPath, manifest };
          loadedExtensions.set(id, rec);
          return rec;
        },
        removeExtension(id) {
          loadedExtensions.delete(id);
        },
        getAllExtensions() {
          return Array.from(loadedExtensions.values());
        },
      };
    },
  };

  const fakeWin = {
    isDestroyed: () => false,
    isFocused: () => true,
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 720 }),
    contentView: { addChildView() {}, removeChildView() {} },
    webContents: {
      id: 1,
      getZoomFactor: () => 1,
      send: (ch, payload) => hostSends.push({ ch, payload }),
    },
  };

  const managerBox = { exports: {} };
  const managerFilename = require.resolve("../../embedded-browser-manager");
  vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
    module: managerBox,
    exports: managerBox.exports,
    __dirname: path.dirname(managerFilename),
    __filename: managerFilename,
    process,
    console,
    URL,
    Buffer,
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          WebContentsView: MockWebContentsView,
          app: { getPath: () => root, getLocale: () => "en-US" },
          dialog: { showMessageBox: async () => ({ response: 0 }) },
          Menu: { buildFromTemplate: () => ({ popup() {} }), getApplicationMenu: () => null },
          clipboard: { writeImage() {}, writeText() {} },
          shell: { openPath: async () => "", showItemInFolder() {}, openExternal: async () => {} },
          session: { fromPartition: () => mockSession },
        };
      }
      return requireDesktop(name);
    },
  }, { filename: managerFilename });

  const manager = managerBox.exports;
  t.after(() => manager.disposeAll());

  manager.init({
    browserSettingsPath: settingsFile,
    getWindowByInstanceId: () => fakeWin,
    getMainWindows: () => [fakeWin],
    onAgentFramePreview: (frame) => previewFrames.push(frame),
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  // --- W11DESK-07: AI cursor, arrival receipt, viewport lock, and page-released ---
  const target = { id: "tab_ai", conversation_id: "conv-ai", window_instance_id: "win-ai" };
  await manager.create({ ...target, url: "https://example.com/" });
  manager.activate(target.id, target.conversation_id, target.window_instance_id);

  const cursorRes = manager.setBrowserUseCursorState({
    ...target,
    visible: true,
    x: 320,
    y: 240,
    action: "click",
    label: "Submit",
  });
  assert.equal(cursorRes.ok, true);
  assert.equal(cursorRes.cursor.visible, true);
  assert.equal(cursorRes.cursor.x, 320);
  assert.equal(cursorRes.cursor.y, 240);
  assert.equal(cursorRes.cursor.moveSequence, 1);
  assert.equal(cursorRes.cursor.animateMovement, true);
  assert.ok(
    hostSends.some(m => m.ch === "minicode:embeddedBrowser:cursorState" && m.payload.x === 320 && m.payload.moveSequence === 1),
    "must broadcast minicode:embeddedBrowser:cursorState to host window",
  );
  assert.ok(
    hostSends.some(m => m.ch === "minicode:embeddedBrowser:event" && m.payload.type === "browser-use-cursor-state"),
    "must emit browser-use-cursor-state event",
  );

  // Arrival acknowledgement resolves pending moveSequence waiter and rejects invalid sequence
  assert.throws(
    () => manager.acknowledgeBrowserUseCursorArrived({ ...target, moveSequence: -1 }),
    { name: "TypeError", message: /moveSequence/i },
  );
  const ack = manager.acknowledgeBrowserUseCursorArrived({ ...target, moveSequence: 1 });
  assert.equal(ack.ok, true);
  assert.equal(ack.moveSequence, 1);
  assert.ok(hostSends.some(m => m.ch === "minicode:embeddedBrowser:event" && m.payload.type === "browser-use-cursor-arrived"));

  // Viewport lock clamps to 240..4096 x 160..4096 and emits browser-use-viewport
  const vp = manager.setBrowserUseViewport({ ...target, width: 100, height: 9999, captureWidth: 1280, captureHeight: 720, locked: true });
  assert.equal(vp.viewport.width, 240);
  assert.equal(vp.viewport.height, 4096);
  assert.ok(hostSends.some(m => m.ch === "minicode:embeddedBrowser:event" && m.payload.type === "browser-use-viewport" && m.payload.viewport?.locked === true));

  // Releasing agent control hides cursor, unlocks viewport, and broadcasts browser-use-page-released
  const releasedCount = manager.releaseAgentControl({
    conversation_id: target.conversation_id,
    window_instance_id: target.window_instance_id,
  });
  assert.equal(releasedCount, 1);
  assert.ok(hostSends.some(m => m.ch === "minicode:embeddedBrowser:event" && m.payload.type === "browser-use-page-released"));
  assert.ok(hostSends.some(m => m.ch === "minicode:embeddedBrowser:cursorState" && m.payload.visible === false));
  assert.ok(hostSends.some(m => m.ch === "minicode:embeddedBrowser:event" && m.payload.type === "browser-use-viewport" && m.payload.viewport === null));

  // --- W11DESK-13: Embedded browser extension manager ---
  assert.throws(() => manager.validateExtensionDirectory("../escape"), /traversal/i);
  const emptyDir = path.join(root, "empty-ext");
  fs.mkdirSync(emptyDir, { recursive: true });
  assert.throws(() => manager.validateExtensionDirectory(emptyDir), /manifest\.json/i);

  const validExtDir = path.join(root, "sample-ext");
  fs.mkdirSync(validExtDir, { recursive: true });
  fs.writeFileSync(path.join(validExtDir, "manifest.json"), JSON.stringify({
    manifest_version: 3,
    name: "MiniCode Dev Helper",
    version: "1.2.3",
    description: "Test unpacked extension",
    permissions: ["storage", "activeTab"],
  }), "utf8");

  const loaded = await manager.loadExtension({ path: validExtDir });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.supported, true);
  assert.equal(loaded.extension.name, "MiniCode Dev Helper");
  assert.equal(loaded.extension.loaded, true);
  assert.equal(manager.getBrowserSettings().extensions.enabled, true);
  assert.ok(hostSends.some(m => m.ch === "minicode:embeddedBrowser:extensionsChanged" && m.payload.extensions.length === 1));

  // Disable -> Enable -> Toolbar visibility toggle -> Remove
  const extId = loaded.extension.id;
  const disabled = await manager.setExtensionEnabled({ id: extId, enabled: false });
  assert.equal(disabled.enabled, false);
  assert.equal(loadedExtensions.has(extId), false);
  assert.equal(manager.getBrowserSettings().extensions.enabled, false);

  const reEnabled = await manager.setExtensionEnabled({ id: extId, enabled: true });
  assert.equal(reEnabled.enabled, true);
  assert.equal(manager.getBrowserSettings().extensions.enabled, true);

  const tbOff = manager.setExtensionsToolbarVisible({ visible: false });
  assert.equal(tbOff.toolbarVisible, false);
  assert.equal(manager.listExtensions().toolbarVisible, false);

  const removed = await manager.removeExtension({ id: extId });
  assert.equal(removed.ok, true);
  assert.equal(manager.listExtensions().extensions.length, 0);

  // Graceful degradation when Electron session.extensions is unavailable
  enableSessionExtensions = false;
  const degraded = await manager.loadExtension({ path: validExtDir });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.supported, false);
  assert.match(degraded.warning || "", /unavailable/i);
  assert.equal(degraded.extensions.length, 1);
});

test("W10DW4-02 & W10DW4-03: locked AI viewport drives real device emulation, click(selector) awaits cursor arrival first, and extensions auto-restore & block symlink/allowFileAccess", async (t) => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-w10dw4-browser-"));
  const settingsFile = path.join(root, "browser-settings.json");
  const hostSends = [];
  const emulationCalls = [];
  const evalTrace = [];
  const loadedExtensions = new Map();
  let loadExtCalls = [];
  let extCounter = 0;

  class MockWebContents extends EventEmitter {
    constructor(id) {
      super();
      this.id = id;
      this.url = "https://example.com/";
      this.destroyed = false;
      this.mainFrame = { url: this.url, frameToken: `ft-${id}` };
      this.session = mockSession;
      this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
    }
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    getTitle() { return "Example"; }
    isLoading() { return false; }
    getZoomFactor() { return 1; }
    setZoomFactor() {}
    setAudioMuted() {}
    setWindowOpenHandler() {}
    enableDeviceEmulation(opts) { emulationCalls.push({ op: "enable", opts }); }
    disableDeviceEmulation() { emulationCalls.push({ op: "disable" }); }
    loadURL(nextUrl) { this.url = nextUrl; this.mainFrame.url = nextUrl; return Promise.resolve(); }
    send() {}
    sendInputEvent() {}
    focus() {}
    close() { this.destroyed = true; }
    async executeJavaScript(code) {
      if (String(code).includes("el.click()")) {
        evalTrace.push("click");
        return { ok: true };
      }
      evalTrace.push("locate");
      return { ok: true, x: 180, y: 220 };
    }
  }

  let nextId = 900;
  class MockWebContentsView {
    constructor() {
      this.webContents = new MockWebContents(nextId++);
      this.bounds = { x: 0, y: 0, width: 1280, height: 720 };
    }
    setBounds(b) { this.bounds = b; }
    getBounds() { return this.bounds; }
    setVisible() {}
  }

  let mockSession = {
    webRequest: { onHeadersReceived() {}, onBeforeSendHeaders() {} },
    cookies: { on() {}, get: async () => [] },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    on() {},
    extensions: {
      async loadExtension(dirPath, opts) {
        loadExtCalls.push({ dirPath, opts });
        const manifest = JSON.parse(fs.readFileSync(path.join(dirPath, "manifest.json"), "utf8"));
        const id = `real-chrome-id-${++extCounter}`;
        const rec = { id, name: manifest.name, version: manifest.version || "1.0.0", path: dirPath, manifest };
        loadedExtensions.set(id, rec);
        return rec;
      },
      removeExtension(id) { loadedExtensions.delete(id); },
      getAllExtensions() { return Array.from(loadedExtensions.values()); },
    },
  };

  const fakeWin = {
    isDestroyed: () => false,
    isFocused: () => true,
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 720 }),
    contentView: { addChildView() {}, removeChildView() {} },
    webContents: {
      id: 1,
      getZoomFactor: () => 1,
      send: (ch, payload) => {
        hostSends.push({ ch, payload });
        if (ch === "minicode:embeddedBrowser:cursorState" && payload.visible) {
          evalTrace.push(`cursor:${payload.moveSequence}`);
          setImmediate(() => {
            evalTrace.push(`arrive:${payload.moveSequence}`);
            manager.acknowledgeBrowserUseCursorArrived({
              id: payload.id,
              conversation_id: payload.conversationId,
              window_instance_id: "win-w10dw4",
              moveSequence: payload.moveSequence,
            });
          });
        }
      },
    },
  };

  const loadFreshManager = () => {
    const managerBox = { exports: {} };
    const managerFilename = require.resolve("../../embedded-browser-manager");
    vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
      module: managerBox,
      exports: managerBox.exports,
      __dirname: path.dirname(managerFilename),
      __filename: managerFilename,
      process,
      console,
      URL,
      Buffer,
      AbortController,
      Date,
      setTimeout,
      clearTimeout,
      require(name) {
        if (name === "electron") {
          return {
            WebContentsView: MockWebContentsView,
            app: { getPath: () => root, getLocale: () => "en-US" },
            dialog: { showMessageBox: async () => ({ response: 0 }) },
            Menu: { buildFromTemplate: () => ({ popup() {} }), getApplicationMenu: () => null },
            clipboard: { writeImage() {}, writeText() {} },
            shell: { openPath: async () => "", showItemInFolder() {}, openExternal: async () => {} },
            session: { fromPartition: () => mockSession },
          };
        }
        return requireDesktop(name);
      },
    }, { filename: managerFilename });
    return managerBox.exports;
  };

  const manager = loadFreshManager();
  t.after(() => manager.disposeAll());
  manager.init({
    browserSettingsPath: settingsFile,
    getWindowByInstanceId: () => fakeWin,
    getMainWindows: () => [fakeWin],
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  // --- W10DW4-02: Real device emulation viewport lock + setBounds protection + click(selector) cursor-before-click ordering ---
  const target = { id: "tab_vlock", conversation_id: "conv-vl", window_instance_id: "win-w10dw4" };
  await manager.create({ ...target, url: "https://example.com/" });
  manager.activate(target.id, target.conversation_id, target.window_instance_id);
  manager.setBounds({ ...target, x: 0, y: 0, width: 1000, height: 700, viewport: null });

  manager.setBrowserUseViewport({ ...target, width: 800, height: 600, locked: true });
  const enableCall = emulationCalls.filter(c => c.op === "enable").at(-1);
  assert.ok(enableCall, "setBrowserUseViewport must invoke enableDeviceEmulation");
  assert.deepEqual({ ...enableCall.opts.viewSize }, { width: 800, height: 600 });

  // Renderer setBounds with conflicting user viewport must NOT disable or overwrite the locked 800x600 AI viewport
  manager.setBounds({ ...target, x: 0, y: 0, width: 1200, height: 700, viewport: { width: 390, height: 844, mobile: true } });
  assert.equal(emulationCalls.filter(c => c.op === "disable").length, 0);
  assert.deepEqual({ ...emulationCalls.filter(c => c.op === "enable").at(-1).opts.viewSize }, { width: 800, height: 600 });

  // click(selector) must locate -> publish cursor -> await arrival -> ONLY THEN click
  manager.setBrowserSettings({ browserUse: { operation: "preferences", approvalMode: "neverAsk" } });
  const clickCapture = manager.captureControlRequest(
    { action: "click", target_id: target.id, selector: "#submit-btn", conversation_id: target.conversation_id, window_instance_id: target.window_instance_id },
    { agentControl: { id: "ctrl-1", turnId: "turn-1" } },
  );
  await manager.executeControlCommand(
    { action: "click", target_id: target.id, selector: "#submit-btn", conversation_id: target.conversation_id, window_instance_id: target.window_instance_id },
    { agentControl: { id: "ctrl-1", turnId: "turn-1" }, browserCapture: clickCapture },
  );
  assert.deepEqual(evalTrace, ["locate", "cursor:1", "arrive:1", "click"], "click(selector) must animate cursor and await arrival BEFORE el.click()");

  // releaseAgentControl disables AI device emulation cleanly
  manager.releaseAgentControl({ conversation_id: target.conversation_id, window_instance_id: target.window_instance_id });
  assert.ok(emulationCalls.some(c => c.op === "disable"), "releaseAgentControl must call disableDeviceEmulation");

  // --- W10DW4-03: Block allowFileAccess:true, block symlink manifest.json escape, auto-reload on restart, sync ID on re-enable ---
  const extDir = path.join(root, "good-ext");
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(path.join(extDir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Good Ext", version: "2.0.0" }), "utf8");

  await assert.rejects(
    manager.loadExtension({ path: extDir, allowFileAccess: true }),
    /file:\/\/ access/i,
  );

  // Symlink escape on manifest.json pointing outside extension directory
  const outsideManifest = path.join(root, "outside-manifest.json");
  fs.writeFileSync(outsideManifest, JSON.stringify({ manifest_version: 3, name: "Escaped", version: "1.0.0" }), "utf8");
  const symlinkExtDir = path.join(root, "symlink-ext");
  fs.mkdirSync(symlinkExtDir, { recursive: true });
  fs.symlinkSync(outsideManifest, path.join(symlinkExtDir, "manifest.json"));
  assert.throws(() => manager.validateExtensionDirectory(symlinkExtDir), /symlink escape/i);

  // Load valid extension (always allowFileAccess: false) -> disable -> re-enable syncs NEW Electron ID without duplicates
  const loaded = await manager.loadExtension({ path: extDir });
  assert.equal(loadExtCalls.at(-1).opts.allowFileAccess, false);
  const firstId = loaded.extension.id;
  await manager.setExtensionEnabled({ id: firstId, enabled: false });
  const reEnabled = await manager.setExtensionEnabled({ id: firstId, enabled: true });
  assert.notEqual(reEnabled.id, firstId, "re-enabling must sync the new runtime loaded.id");
  assert.equal(reEnabled.extensions.length, 1, "re-enabling must not leave duplicate managed/unmanaged entries");
  assert.equal(reEnabled.extensions[0].id, reEnabled.id);
  assert.equal(reEnabled.extensions[0].loaded, true);

  // Simulate app restart: clear live session extensions, instantiate fresh manager -> restoreManagedExtensions reloads persisted enabled extension
  loadedExtensions.clear();
  const restarted = loadFreshManager();
  t.after(() => restarted.disposeAll());
  restarted.init({ browserSettingsPath: settingsFile, getWindowByInstanceId: () => fakeWin, getMainWindows: () => [fakeWin] });
  await restarted.restoreManagedExtensions(mockSession, { force: true });
  const afterRestart = restarted.listExtensions();
  assert.equal(afterRestart.extensions.length, 1);
  assert.equal(afterRestart.extensions[0].loaded, true, "persisted enabled extension must auto-reload on restart");
  assert.equal(afterRestart.extensions[0].managed, true);
});

test("W8DT1-03 & W8DT1-04: dragend does not race or abort in-flight dragged image fetch, ignores stale dragId, and WebMCP toolchange pushes update events", async (t) => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-w5a-drag-webmcp-"));
  const sentHostEvents = [];
  let resolveFetch = null;
  let lastCreatedContents = null;

  const mockGuestSession = {
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    setCertificateVerifyProc() {},
    setSpellCheckerLanguages() {},
    on() {},
    fetch: () => new Promise((resolve) => { resolveFetch = resolve; }),
    webRequest: {
      onBeforeRequest() {},
      onBeforeSendHeaders() {},
      onHeadersReceived() {},
      onCompleted() {},
      onErrorOccurred() {},
    },
  };

  class MockWebContents extends EventEmitter {
    constructor() {
      super();
      this.id = 9101;
      this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      this.debugger = { isAttached: () => false, on() {}, removeListener() {}, attach() {}, detach() {} };
      this.session = mockGuestSession;
      lastCreatedContents = this;
    }
    isDestroyed() { return false; }
    isLoading() { return false; }
    getURL() { return "https://media.example/gallery"; }
    getTitle() { return "Gallery"; }
    getZoomFactor() { return 1; }
    setZoomFactor() {}
    setUserAgent() {}
    setWindowOpenHandler() {}
    loadURL() { return Promise.resolve(); }
    close() {}
  }

  class MockWebContentsView {
    constructor() { this.webContents = new MockWebContents(); }
    setBounds() {}
    setVisible() {}
  }

  const fakeWin = {
    isDestroyed: () => false,
    getContentSize: () => [1280, 800],
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    on() {},
    removeListener() {},
    contentView: { addChildView() {}, removeChildView() {} },
    webContents: {
      id: 9201,
      send: (channel, payload) => sentHostEvents.push({ channel, payload }),
      getZoomFactor: () => 1,
    },
  };

  const ipcHandlers = new Map();
  const managerBox = { exports: {} };
  const managerFilename = require.resolve("../../embedded-browser-manager");
  vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
    module: managerBox, exports: managerBox.exports,
    __dirname: path.dirname(managerFilename), __filename: managerFilename,
    process, console, URL, Buffer, AbortController, Date, setTimeout, clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          WebContentsView: MockWebContentsView,
          app: { getPath: () => root, getLocale: () => "en-US" },
          dialog: {},
          Menu: {},
          shell: {},
          ipcMain: {
            on: (ch, fn) => ipcHandlers.set(ch, fn),
            listenerCount: ch => (ipcHandlers.has(ch) ? 1 : 0),
          },
          session: { fromPartition: () => mockGuestSession },
        };
      }
      return requireDesktop(name);
    },
  }, { filename: managerFilename });

  const manager = managerBox.exports;
  t.after(() => manager.disposeAll());
  manager.init({
    browserSettingsPath: path.join(root, "browser-settings.json"),
    getWindowByInstanceId: () => fakeWin,
    getMainWindows: () => [fakeWin],
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  await manager.create({ id: "manual_drag_async", url: "https://media.example/gallery", conversation_id: "conv-w5a", window_instance_id: "win-w5a" });
  const guest = lastCreatedContents;

  // 1) Start async image fetch and fire dragend BEFORE fetch finishes
  assert.equal(
    manager.handleImageDragStarted({ sender: guest }, { dragId: "drag-1", url: "https://media.example/photo.png" }),
    true,
  );
  assert.equal(manager.handleImageDragEnded({ sender: guest }, { dragId: "drag-1" }), true);
  // Start awaiting async read while fetch is still in flight
  const pendingRead = manager.readDraggedImageForOwnerAsync(fakeWin.webContents.id, "https://media.example/photo.png");

  const imgBytes = Buffer.from("real-png-binary-payload");
  resolveFetch({
    ok: true,
    headers: { get: () => "image/png" },
    arrayBuffer: async () => imgBytes.buffer.slice(imgBytes.byteOffset, imgBytes.byteOffset + imgBytes.byteLength),
  });
  const resolvedImg = await pendingRead;
  assert.ok(resolvedImg, "async image read must survive concurrent dragend without losing fetched bytes");
  assert.equal(resolvedImg.type, "image/png");
  assert.equal(Buffer.from(resolvedImg.bytes).toString("utf8"), "real-png-binary-payload");
  assert.ok(manager.readDraggedImageForOwner(fakeWin.webContents.id, "https://media.example/photo.png"));

  // 2) Stale dragend from drag-1 must not affect a subsequent drag-2 snapshot
  const inlinePng = `data:image/png;base64,${Buffer.from("second-image").toString("base64")}`;
  assert.equal(
    manager.handleImageDragStarted({ sender: guest }, { dragId: "drag-2", url: "https://media.example/second.png", dataUrl: inlinePng }),
    true,
  );
  assert.equal(manager.handleImageDragEnded({ sender: guest }, { dragId: "drag-1" }), true);
  assert.ok(manager.readDraggedImageForOwner(fakeWin.webContents.id, "https://media.example/second.png"));

  // 3) WebMCP toolchange increments generation and pushes webmcp-tools-changed event to host window
  assert.equal(
    manager.handleWebMcpToolChange({ sender: guest }, { origin: "https://media.example", documentUrl: "https://media.example/gallery" }),
    true,
  );
  const pushedToolChange = sentHostEvents.find(
    (entry) => entry.channel === "minicode:embeddedBrowser:event" && entry.payload?.type === "webmcp-tools-changed",
  );
  assert.ok(pushedToolChange, "handleWebMcpToolChange must push webmcp-tools-changed host event");
  assert.equal(pushedToolChange.payload.generation, 1);

  // 4) browser-webmcp.js toolchange listener dispatches minicode:webmcp-toolchange CustomEvent in page world
  const { webMcpExpression } = require("../../browser-webmcp");
  const dispatched = [];
  let toolChangeListener = null;
  const pageGlobals = {
    location: { href: "https://media.example/gallery", origin: "https://media.example" },
    origin: "https://media.example",
    crypto: { randomUUID: () => "uuid-1" },
    CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    document: {
      dispatchEvent: (ev) => dispatched.push(ev),
      modelContext: {
        addEventListener: (name, cb) => { if (name === "toolchange") toolChangeListener = cb; },
        getTools: async () => [],
      },
    },
  };
  pageGlobals.window = pageGlobals;
  await vm.runInNewContext(webMcpExpression({
    action: "list",
    frameUrl: "https://media.example/gallery",
    pageUrl: "https://media.example/gallery",
    generation: 1,
    policy: { enabled: true, limits: { maxTools: 8, maxTotalDescriptorBytes: 4096 } },
  }), pageGlobals);
  assert.equal(typeof toolChangeListener, "function");
  toolChangeListener();
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, "minicode:webmcp-toolchange");
  assert.equal(dispatched[0].detail.origin, "https://media.example");
});

test("W10DW5-03 & W10DW5-05: embedded browser onBeforeRequest enforces managed blocked hosts, superseded drag aborts prior fetch, and readDraggedImageForOwnerAsync times out cleanly", async (t) => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-w10dw5-03-05-"));
  let beforeRequestHandler = null;
  let lastCreatedContents = null;
  const fetchSignals = [];

  const mockGuestSession = {
    websiteReportingDisabled: false,
    setWebsiteReportingEnabled(flag) { this.websiteReportingDisabled = flag === false; },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    setCertificateVerifyProc() {},
    setSpellCheckerLanguages() {},
    on() {},
    fetch: (_url, opts) => {
      fetchSignals.push(opts?.signal || null);
      return new Promise(() => {}); // Intentionally never resolves unless aborted/timed out
    },
    webRequest: {
      onBeforeRequest(_filter, fn) { beforeRequestHandler = typeof _filter === "function" ? _filter : fn; },
      onBeforeSendHeaders() {},
      onHeadersReceived() {},
      onCompleted() {},
      onErrorOccurred() {},
    },
  };

  class MockWebContents extends EventEmitter {
    constructor() {
      super();
      this.id = 9401;
      this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      this.debugger = { isAttached: () => false, on() {}, removeListener() {}, attach() {}, detach() {} };
      this.session = mockGuestSession;
      lastCreatedContents = this;
    }
    isDestroyed() { return false; }
    isLoading() { return false; }
    getURL() { return "https://media.example/page"; }
    getTitle() { return "Page"; }
    getZoomFactor() { return 1; }
    setZoomFactor() {}
    setUserAgent() {}
    setWindowOpenHandler() {}
    loadURL() { return Promise.resolve(); }
    close() {}
  }

  class MockWebContentsView {
    constructor() { this.webContents = new MockWebContents(); }
    setBounds() {}
    setVisible() {}
  }

  const fakeWin = {
    isDestroyed: () => false,
    getContentSize: () => [1280, 800],
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    on() {},
    removeListener() {},
    contentView: { addChildView() {}, removeChildView() {} },
    webContents: { id: 9501, send() {}, getZoomFactor: () => 1 },
  };

  const ipcHandlers = new Map();
  const managerBox = { exports: {} };
  const managerFilename = require.resolve("../../embedded-browser-manager");
  vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
    module: managerBox, exports: managerBox.exports,
    __dirname: path.dirname(managerFilename), __filename: managerFilename,
    process, console, URL, Buffer, AbortController, Date, setTimeout, clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          WebContentsView: MockWebContentsView,
          app: { getPath: () => root, getLocale: () => "en-US" },
          dialog: {},
          Menu: {},
          shell: {},
          ipcMain: {
            on: (ch, fn) => ipcHandlers.set(ch, fn),
            listenerCount: ch => (ipcHandlers.has(ch) ? 1 : 0),
          },
          session: { fromPartition: () => mockGuestSession },
        };
      }
      return requireDesktop(name);
    },
  }, { filename: managerFilename });

  const manager = managerBox.exports;
  t.after(() => manager.disposeAll());
  manager.init({
    browserSettingsPath: path.join(root, "browser-settings.json"),
    getWindowByInstanceId: () => fakeWin,
    getMainWindows: () => [fakeWin],
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
    getManagedBlockedHosts: () => new Set(["evil.com", "*.denied.corp", "::1", "[::1]"]),
    draggedImageFetchTimeoutMs: 60,
  });

  await manager.create({ id: "manual_w10dw5", url: "https://media.example/page", conversation_id: "conv-w10dw5", window_instance_id: "win-w10dw5" });
  const guest = lastCreatedContents;

  // W10DW5-03: Embedded browser onBeforeRequest blocks managed blocked domains (including trailing dot) while exempting loopback
  assert.equal(mockGuestSession.websiteReportingDisabled, true);
  assert.equal(typeof beforeRequestHandler, "function");
  let blockedMain = null;
  beforeRequestHandler({ id: 1, webContentsId: guest.id, resourceType: "mainFrame", url: "https://evil.com./phish" }, r => { blockedMain = r; });
  assert.equal(blockedMain?.cancel, true);
  let blockedSub = null;
  beforeRequestHandler({ id: 2, webContentsId: guest.id, resourceType: "xhr", url: "https://a.denied.corp./leak" }, r => { blockedSub = r; });
  assert.equal(blockedSub?.cancel, true);
  let allowedLoopbackSub = null;
  beforeRequestHandler({ id: 3, webContentsId: guest.id, resourceType: "xhr", url: "https://[::1]:8000/health" }, r => { allowedLoopbackSub = r; });
  assert.equal(allowedLoopbackSub?.cancel, false);

  // W10DW5-05 (a): Starting a second drag immediately aborts the superseded first drag's in-flight fetch
  assert.equal(
    manager.handleImageDragStarted({ sender: guest }, { dragId: "drag-first", url: "https://media.example/first.png" }),
    true,
  );
  assert.equal(fetchSignals.length, 1);
  assert.equal(fetchSignals[0].aborted, false);

  assert.equal(
    manager.handleImageDragStarted({ sender: guest }, { dragId: "drag-second", url: "https://media.example/second.png" }),
    true,
  );
  assert.equal(fetchSignals[0].aborted, true, "superseded drag fetch must be aborted immediately");
  assert.equal(fetchSignals.length, 2);
  assert.equal(fetchSignals[1].aborted, false);

  // W10DW5-05 (b): Slow/hung fetch times out cleanly inside readDraggedImageForOwnerAsync, aborts controller, and returns null
  const timedOutImg = await manager.readDraggedImageForOwnerAsync(fakeWin.webContents.id, "https://media.example/second.png", { timeoutMs: 40 });
  assert.equal(timedOutImg, null);
  assert.equal(fetchSignals[1].aborted, true, "timed-out async drag read must abort its AbortController");
});

test("NAT-06: native-browser-proxy starts minicode-network browser proxy, attaches Chromium setProxy, syncs targets, and releases cleanly", async () => {
  const { EventEmitter } = require("node:events");
  const { PassThrough } = require("node:stream");
  const { createNativeBrowserProxy, originsToBrowserTargets } = require("../../native-browser-proxy");

  assert.deepEqual(
    originsToBrowserTargets(["http://127.0.0.1:3000/foo", "https://[::1]:8443", "http://127.0.0.1:3000/bar", "ftp://ignored"]),
    [
      { host: "127.0.0.1", port: 3000, protocol: "http" },
      { host: "::1", port: 8443, protocol: "https_connect" },
    ],
  );

  const rpcCalls = [];
  const fakeChild = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    kill() { this.exitCode = 0; this.emit("exit", 0, null); },
  });
  let buf = "";
  fakeChild.stdin.on("data", chunk => {
    buf += chunk.toString("utf8");
    let idx = buf.indexOf("\n");
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        const req = JSON.parse(line);
        rpcCalls.push(req);
        let result = {};
        if (req.method === "identity") result = { identity: "minicode-network", protocol: 1, sourceCommit: "970111f6cb" };
        else if (req.method === "network/startBrowser") result = { proxyUrl: "http://127.0.0.1:45123", allowLocalBinding: false, sourceCommit: "970111f6cb" };
        else if (req.method === "network/setBrowserTargets") result = { applied: true };
        else if (req.method === "network/release") result = { released: true };
        fakeChild.stdout.write(`${JSON.stringify({ id: req.id, result })}\n`);
      }
      idx = buf.indexOf("\n");
    }
  });

  const proxy = createNativeBrowserProxy({
    executionId: "embedded-browser-test",
    binaryPath: "/fake/minicode-network",
    spawnProcess: () => fakeChild,
  });

  const appliedProxies = [];
  const fakeSession = {
    async setProxy(cfg) { appliedProxies.push(cfg); },
  };
  const info = await proxy.attachSession(fakeSession);
  assert.equal(info?.proxyUrl, "http://127.0.0.1:45123");
  assert.deepEqual(appliedProxies, [{ proxyRules: "http://127.0.0.1:45123", proxyBypassRules: "<-loopback>" }]);

  await proxy.setApprovedOrigins(["http://127.0.0.1:5173"]);
  await proxy.setApprovedOrigins([]);
  await proxy.release();

  const methods = rpcCalls.map(r => r.method);
  assert.deepEqual(methods, ["identity", "network/startBrowser", "network/setBrowserTargets", "network/setBrowserTargets", "network/release"]);
  assert.deepEqual(rpcCalls[2].params.targets, [{ host: "127.0.0.1", port: 5173, protocol: "http" }]);
  assert.deepEqual(rpcCalls[3].params.targets, []);
  assert.equal(proxy.getState().active, false);
});

test("W10DW6-03: native-browser-proxy auto-recovers attachedSessions on crash, falls back to system proxy when exhausted, and embedded-browser-manager awaits proxy attach/targets before first loadURL", async (t) => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const { PassThrough } = require("node:stream");
  const { createNativeBrowserProxy } = require("../../native-browser-proxy");

  // 1) Crash recovery rebinds sessions to the new proxyUrl & re-syncs desiredOrigins; exhausted recovery falls back to { mode: "system" }
  let spawnCount = 0;
  const spawnedChildren = [];
  const makeFakeChild = (port, shouldFailStart = false) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      rpcs: [],
      kill() { this.exitCode = 0; this.emit("exit", 0, null); },
      crash() { this.exitCode = 137; this.emit("exit", 137, "SIGKILL"); },
    });
    let buf = "";
    child.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx = buf.indexOf("\n");
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          const req = JSON.parse(line);
          child.rpcs.push(req);
          if (shouldFailStart) {
            child.stdout.write(`${JSON.stringify({ id: req.id, error: { message: "boom" } })}\n`);
          } else {
            let result = {};
            if (req.method === "identity") result = { identity: "minicode-network", protocol: 1, sourceCommit: "970111f6cb" };
            else if (req.method === "network/startBrowser") result = { proxyUrl: `http://127.0.0.1:${port}`, allowLocalBinding: false, sourceCommit: "970111f6cb" };
            else if (req.method === "network/setBrowserTargets") result = { applied: true };
            else if (req.method === "network/release") result = { released: true };
            child.stdout.write(`${JSON.stringify({ id: req.id, result })}\n`);
          }
        }
        idx = buf.indexOf("\n");
      }
    });
    return child;
  };

  const proxy = createNativeBrowserProxy({
    executionId: "w10dw6-03-recovery",
    binaryPath: "/fake/minicode-network",
    maxCrashRecoveries: 1,
    spawnProcess: () => {
      spawnCount += 1;
      const child = makeFakeChild(46000 + spawnCount, false);
      spawnedChildren.push(child);
      return child;
    },
  });

  const proxyHistory = [];
  const fakeSession = {
    isDestroyed: () => false,
    async setProxy(cfg) { proxyHistory.push(cfg); },
  };
  await proxy.attachSession(fakeSession);
  await proxy.setApprovedOrigins(["http://127.0.0.1:4173"]);
  assert.deepEqual(proxyHistory[0], { proxyRules: "http://127.0.0.1:46001", proxyBypassRules: "<-loopback>" });

  // Crash #1 triggers automatic restart -> child #2 on 46002, re-binds session, re-applies desiredOrigins
  spawnedChildren[0].crash();
  await proxy.waitForRecovery();
  assert.equal(spawnCount, 2);
  assert.deepEqual(proxyHistory[1], { proxyRules: "http://127.0.0.1:46002", proxyBypassRules: "<-loopback>" });
  assert.ok(
    spawnedChildren[1].rpcs.some(r => r.method === "network/setBrowserTargets" && r.params.targets?.[0]?.port === 4173),
    "recovered proxy must re-apply desiredOrigins",
  );

  // Crash #2 exceeds maxCrashRecoveries (1) -> falls back session to { mode: "system" } instead of blackholing
  spawnedChildren[1].crash();
  await proxy.waitForRecovery();
  assert.deepEqual(proxyHistory.at(-1), { mode: "system" });
  await proxy.release();

  // 2) embedded-browser-manager create() awaits attachSession & setApprovedOrigins before first loadURL
  const order = [];
  const mockSession = {
    webRequest: { onBeforeRequest() {}, onHeadersReceived() {}, onBeforeSendHeaders() {}, onCompleted() {} },
    cookies: { on() {}, removeListener() {} },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    setDisplayMediaRequestHandler() {},
    on() {},
    setWebsiteReportingEnabled() {},
    async setProxy() {},
  };
  class OrderedView {
    constructor() {
      this.webContents = Object.assign(new EventEmitter(), {
        id: 77701,
        session: mockSession,
        url: "about:blank",
        destroyed: false,
        mainFrame: { url: "about:blank", frameToken: "m1" },
        navigationHistory: { canGoBack: () => false, canGoForward: () => false },
        setWindowOpenHandler() {},
        getURL() { return this.url; },
        getTitle: () => "Order Test",
        isLoading: () => false,
        isDestroyed() { return this.destroyed; },
        getZoomFactor: () => 1,
        setZoomFactor() {},
        getBackgroundThrottling: () => false,
        setBackgroundThrottling() {},
        close() { this.destroyed = true; },
        send() {},
        async loadURL(targetUrl) {
          order.push(`loadURL:${targetUrl}`);
          this.url = targetUrl;
        },
      });
    }
    setBounds() {}
    getBounds() { return { x: 0, y: 0, width: 800, height: 600 }; }
    setVisible() {}
  }
  const fakeWin = {
    isDestroyed: () => false,
    webContents: { id: 88801, getZoomFactor: () => 1, send() {} },
    getContentBounds: () => ({ width: 1000, height: 700 }),
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const managerBox = { exports: {} };
  const managerFilename = require.resolve("../../embedded-browser-manager");
  vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
    module: managerBox, exports: managerBox.exports,
    __dirname: path.dirname(managerFilename), __filename: managerFilename,
    process, console, URL, Buffer, AbortController, Date, setTimeout, clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          WebContentsView: OrderedView,
          app: { getPath: () => os.tmpdir(), getLocale: () => "en-US" },
          dialog: { showMessageBox: async () => ({ response: 1 }) },
          Menu: { buildFromTemplate: () => ({ popup() {} }), getApplicationMenu: () => null },
          clipboard: { writeImage() {}, writeText() {} },
          shell: { openPath: async () => "", showItemInFolder() {}, openExternal: async () => {} },
          session: { fromPartition: () => mockSession },
        };
      }
      return requireDesktop(name);
    },
  }, { filename: managerFilename });
  const manager = managerBox.exports;
  t.after(() => manager.disposeAll());
  manager.init({
    getWindowByInstanceId: () => fakeWin,
    getMainWindows: () => [fakeWin],
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
    nativeBrowserProxy: {
      async attachSession() {
        await new Promise(r => setTimeout(r, 25));
        order.push("attachSession:done");
        return { proxyUrl: "http://127.0.0.1:46010" };
      },
      async setApprovedOrigins() {
        await new Promise(r => setTimeout(r, 15));
        order.push("setApprovedOrigins:done");
        return true;
      },
      async release() { return true; },
    },
  });
  await manager.create({
    id: "tab-order-1",
    url: "https://example.org/start",
    conversation_id: "conv-order",
    window_instance_id: "win-order",
  });
  assert.equal(order.at(-1), "loadURL:https://example.org/start");
  assert.ok(order.indexOf("attachSession:done") < order.indexOf("loadURL:https://example.org/start"), "loadURL must wait for attachSession");
  assert.ok(order.indexOf("setApprovedOrigins:done") < order.indexOf("loadURL:https://example.org/start"), "loadURL must wait for setApprovedOrigins");
});

test("DESKTOP-03 & W9FDR-05: transferViewToWindow supports lossless create() claim even when receiver ignores viewId and auto-reaps unclaimed hidden views", async (t) => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const managerFilename = path.join(desktopRoot, "embedded-browser-manager.js");
  const loadUrlCalls = [];
  const closedViews = [];
  let nextWcId = 7100;
  const mockSession = {
    cookies: { get: async () => [], remove: async () => {}, flushStore: async () => {}, on() {} },
    webRequest: { onBeforeRequest() {}, onHeadersReceived() {}, onCompleted() {}, onErrorOccurred() {}, onBeforeSendHeaders() {} },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    setUSBProtectedClassesHandler() {},
    setProxy: async () => {},
    on() {},
  };
  class FakeWebContentsView {
    constructor() {
      this.bounds = { x: 0, y: 0, width: 0, height: 0 };
      this.visible = false;
      const wcId = nextWcId++;
      const wc = Object.assign(new EventEmitter(), {
        id: wcId,
        session: mockSession,
        url: "about:blank",
        destroyed: false,
        mainFrame: { url: "about:blank", frameToken: `frame-${wcId}` },
        navigationHistory: { canGoBack: () => true, canGoForward: () => false },
        setWindowOpenHandler() {},
        getURL() { return this.url; },
        getTitle: () => "Stateful Form Page",
        isLoading: () => false,
        isDestroyed() { return this.destroyed; },
        getZoomFactor: () => 1,
        setZoomFactor() {},
        setBackgroundThrottling() {},
        close() { this.destroyed = true; closedViews.push(wcId); },
        async loadURL(url) { loadUrlCalls.push({ wcId, url }); this.url = url; this.mainFrame.url = url; },
      });
      this.webContents = wc;
    }
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return this.bounds; }
    setVisible(v) { this.visible = Boolean(v); }
  }
  const makeWin = (id) => {
    const children = new Set();
    return {
      id,
      children,
      isDestroyed: () => false,
      webContents: { id, getZoomFactor: () => 1, send() {} },
      getContentBounds: () => ({ width: 1200, height: 800 }),
      contentView: {
        addChildView(v) { children.add(v); },
        removeChildView(v) { children.delete(v); },
      },
    };
  };
  const winA = makeWin("win-a");
  const winB = makeWin("win-b");
  const winC = makeWin("win-c");
  const winMap = new Map([["win-a", winA], ["win-b", winB], ["win-c", winC]]);
  const managerBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(managerFilename, "utf8"), {
    module: managerBox, exports: managerBox.exports, __dirname: desktopRoot, __filename: managerFilename,
    process, Buffer, URL, URLSearchParams, console, setTimeout, clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          WebContentsView: FakeWebContentsView,
          session: { fromPartition: () => mockSession },
          dialog: {}, shell: {}, Menu: { buildFromTemplate: () => ({ popup() {} }) },
          clipboard: { writeText() {} },
        };
      }
      return requireDesktop(name);
    },
  }, { filename: managerFilename });
  const manager = managerBox.exports;
  t.after(() => manager.disposeAll());
  manager.init({
    getWindowByInstanceId: (id) => winMap.get(id) || null,
    getMainWindows: () => [...winMap.values()],
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  // Create stateful view in win-a
  await manager.create({
    id: "orig-tab-1",
    url: "https://example.org/workspace",
    conversation_id: "conv-source",
    window_instance_id: "win-a",
  });
  assert.equal(loadUrlCalls.length, 1);
  assert.equal(winA.children.size, 1);
  const matched = manager.findTransferableViewForUrl({ windowInstanceId: "win-a", url: "https://example.org/workspace" });
  assert.equal(matched?.id, "orig-tab-1");

  // A renderer can disappear after its BrowserWindow was created. A failed
  // transfer must leave the same live page attached and claimable by win-a.
  const original = [...winA.children][0];
  const request = { id: matched.id, fromWindowInstanceId: "win-a", toWindowInstanceId: "win-b" };
  const lookup = windowInstanceId => manager.getTransferableViewInfo({ id: matched.id, windowInstanceId });
  winB.webContents.isDestroyed = () => true;
  assert.equal(manager.transferViewToWindow(request), null);
  winB.webContents.isDestroyed = () => false;
  original.setBounds({ x: 15, y: 27, width: 640, height: 420 });
  original.setVisible(true);
  original.getVisible = () => original.visible;
  const attach = winB.contentView.addChildView;
  winB.contentView.addChildView = view => {
    attach(view);
    winB.webContents.isDestroyed = () => true;
  };
  assert.throws(() => manager.transferViewToWindow(request), /closed while transferring/);
  assert.equal(winA.children.has(original), true);
  assert.equal(winB.children.size, 0);
  assert.equal(original.visible, true);
  assert.deepEqual(original.getBounds(), { x: 15, y: 27, width: 640, height: 420 });
  assert.equal(lookup("win-a").conversationId, "conv-source");
  assert.equal(lookup("win-a").awaitingHandoff, false);
  assert.equal(lookup("win-b"), null);
  assert.equal(loadUrlCalls.length, 1);
  assert.equal(closedViews.length, 0);
  winB.webContents.isDestroyed = () => false;
  winB.contentView.addChildView = attach;

  // Transfer view from win-a to win-b with explicit target conversationId
  const transferred = manager.transferViewToWindow({
    id: "orig-tab-1",
    fromWindowInstanceId: "win-a",
    toWindowInstanceId: "win-b",
    toConversationId: "conv-detached-draft",
    handoffTtlMs: 30_000,
  });
  assert.equal(transferred.awaitingHandoff, true);
  assert.equal(winA.children.size, 0);
  assert.equal(winB.children.size, 1);

  // Receiver in win-b ignores viewId and calls create() with a brand new tab id for the authorized conversation & same URL
  const claimed = await manager.create({
    id: "receiver-new-tab-99",
    url: "https://example.org/workspace",
    conversation_id: "conv-detached-draft",
    window_instance_id: "win-b",
  });
  assert.equal(claimed.reusedTransferredView, true);
  assert.equal(claimed.originalViewId, "orig-tab-1");
  assert.equal(claimed.id, "receiver-new-tab-99");
  assert.equal(loadUrlCalls.length, 1, "lossless handoff must NOT call loadURL again");
  assert.equal(winB.children.size, 1, "must reuse existing WebContentsView without leaking a second hidden view");

  // Transfer to win-c with short TTL and verify unclaimed view is reaped automatically without leaking
  const transferred2 = manager.transferViewToWindow({
    id: "receiver-new-tab-99",
    fromWindowInstanceId: "win-b",
    toWindowInstanceId: "win-c",
    handoffTtlMs: 30,
  });
  assert.equal(transferred2.awaitingHandoff, true);
  assert.equal(winC.children.size, 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(winC.children.size, 0, "unclaimed transferred view must be reaped after handoff TTL");
  assert.equal(closedViews.length, 1);
});

test("W10DW7-01: transferred view handoff blocks cross-conversation hijacking, conflicting tab destruction, URL spoofing, and unauthorized activate/setBounds", async () => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const loadUrlCalls = [];
  const closedWebContentsIds = [];
  let nextWcId = 700;
  const makeWindow = (id) => {
    const children = new Set();
    return {
      id,
      children,
      isDestroyed: () => false,
      getContentBounds: () => ({ width: 1000, height: 700 }),
      webContents: { getZoomFactor: () => 1, send: () => {} },
      contentView: {
        addChildView: (view) => children.add(view),
        removeChildView: (view) => children.delete(view),
      },
    };
  };
  class FakeWebContentsView {
    constructor() {
      const wc = new EventEmitter();
      let currentUrl = "";
      let destroyed = false;
      wc.id = nextWcId++;
      wc.session = {
        setPermissionCheckHandler() {},
        setPermissionRequestHandler() {},
        setDevicePermissionHandler() {},
        setDisplayMediaRequestHandler() {},
        on() {},
        webRequest: { onBeforeRequest() {}, onHeadersReceived() {}, onBeforeSendHeaders() {} },
        setProxy: async () => {},
      };
      wc.isDestroyed = () => destroyed;
      wc.getURL = () => currentUrl;
      wc.getTitle = () => "Mock";
      wc.isLoading = () => false;
      wc.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      wc.setWindowOpenHandler = () => {};
      wc.setBackgroundThrottling = () => {};
      wc.loadURL = async (url) => { currentUrl = url; loadUrlCalls.push({ id: wc.id, url }); };
      wc.close = () => { destroyed = true; closedWebContentsIds.push(wc.id); };
      this.webContents = wc;
    }
    setBounds() {}
    setVisible() {}
  }

  const winA = makeWindow("win-a");
  const winB = makeWindow("win-b");
  const winC = makeWindow("win-c");
  const windows = new Map([["win-a", winA], ["win-b", winB], ["win-c", winC]]);
  const box = { exports: {} };
  const source = fs.readFileSync(path.join(desktopRoot, "embedded-browser-manager.js"), "utf8");
  vm.runInNewContext(source, {
    module: box,
    exports: box.exports,
    __dirname: desktopRoot,
    __filename: path.join(desktopRoot, "embedded-browser-manager.js"),
    Buffer,
    URL,
    URLSearchParams,
    AbortController,
    TextDecoder,
    setTimeout,
    clearTimeout,
    console,
    process,
    require: (name) => {
      if (name === "electron") {
        return {
          WebContentsView: FakeWebContentsView,
          app: { getPath: () => os.tmpdir(), isPackaged: false },
          dialog: { showMessageBox: async () => ({ response: 1 }) },
          session: { fromPartition: () => ({ webRequest: { onBeforeRequest() {}, onHeadersReceived() {} } }) },
          shell: { openExternal: async () => {} },
        };
      }
      if (name === "node:dns") {
        return {
          promises: {
            lookup: async () => [{ address: "93.184.216.34", family: 4 }],
          },
        };
      }
      return requireDesktop(name);
    },
  });

  const manager = box.exports;
  manager.init({
    getWindowByInstanceId: (id) => windows.get(id) || null,
    appendDesktopLog: () => {},
  });

  // 1) findTransferableViewForUrl strictly filters by conversationId
  await manager.create({ id: "tab-a", url: "https://example.org/shared", conversation_id: "conv-A", window_instance_id: "win-a" });
  assert.equal(manager.findTransferableViewForUrl({ windowInstanceId: "win-a", url: "https://example.org/shared", conversationId: "conv-B" }), null);
  assert.equal(manager.findTransferableViewForUrl({ windowInstanceId: "win-a", url: "https://example.org/shared", conversationId: "conv-A" })?.id, "tab-a");

  // 2) Window B has conv-X's legitimate tab-x; transfer conv-A's tab-a to win-b (for conv-Y)
  await manager.create({ id: "tab-x", url: "https://example.org/legit-x", conversation_id: "conv-X", window_instance_id: "win-b" });
  const legitTabXTarget = manager.listTargets("conv-X", "win-b").find((t) => t.id === "tab-x");
  assert.ok(legitTabXTarget);

  const transferred = manager.transferViewToWindow({
    id: "tab-a",
    fromWindowInstanceId: "win-a",
    toWindowInstanceId: "win-b",
    toConversationId: "conv-Y",
    handoffTtlMs: 30_000,
  });
  assert.equal(transferred.awaitingHandoff, true);

  // 3) Unauthorized conversation cannot claimTransferredView, activate, or setBounds on the awaitingHandoff tab
  assert.equal(
    manager.claimTransferredView({ id: "tab-a", url: "https://example.org/shared", windowInstanceId: "win-b", conversationId: "conv-Z" }),
    null,
  );
  assert.throws(() => manager.activate("tab-a", "conv-Z", "win-b"), /another conversation/);
  assert.throws(() => manager.setBounds({ id: "tab-a", conversation_id: "conv-Z", window_instance_id: "win-b", x: 0, y: 0, width: 500, height: 400 }), /another conversation/);
  // Non-target window also cannot claim/activate it
  assert.equal(
    manager.claimTransferredView({ id: "tab-a", url: "https://example.org/shared", windowInstanceId: "win-c", conversationId: "conv-Y" }),
    null,
  );

  // 4) conv-Y attempting to create() with conflicting id="tab-x" must throw and NEVER close conv-X's legitimate tab-x
  await assert.rejects(
    manager.create({ id: "tab-x", url: "https://example.org/shared", conversation_id: "conv-Y", window_instance_id: "win-b" }),
    /another conversation/,
  );
  assert.equal(closedWebContentsIds.length, 0, "conflicting tab belonging to another conversation must NEVER be closed");
  assert.ok(manager.listTargets("conv-X", "win-b").some((t) => t.id === "tab-x"));

  // 5) Claiming by exact id with a DIFFERENT url must NOT bypass confirmNavigationUrl/loadURL
  const beforeLoads = loadUrlCalls.length;
  const navigated = await manager.create({
    id: "tab-a",
    url: "https://example.org/different-destination",
    conversation_id: "conv-Y",
    window_instance_id: "win-b",
  });
  assert.notEqual(navigated.reusedTransferredView, true, "mismatched URL must not silently spoof reuse");
  assert.equal(loadUrlCalls.length, beforeLoads + 1, "mismatched URL must execute real loadURL after navigation check");
  assert.equal(loadUrlCalls.at(-1).url, "https://example.org/different-destination");
  manager.disposeAll();
});

test("W11SET-06 / W5FE2-06: supports all 21 Codex SITE_CATEGORIES natively and exposes enterprise/network BrowserUseSettings policy fields", () => {
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-browser-21cat-policy-"));
  const settingsFile = path.join(root, "browser-settings.json");
  init({
    browserSettingsPath: settingsFile,
    getBrowserUseRequirements: () => ({ allowGlobalPersistentApproval: true, allowFullCdp: true }),
    getManagedBlockedHosts: () => new Set(),
  });

  const initialPolicy = getSitePolicy();
  assert.equal(initialPolicy.categories.length, 21);
  const expectedExtended = [
    ["localNetwork", "permissions", "ask", "block", "allow"],
    ["loopbackNetwork", "additionalPermissions", "ask", "block", "allow"],
    ["cookies", "content", "block", "allow", "allow"],
    ["ads", "additionalContent", "block", "allow", "allow"],
    ["backgroundSync", "additionalContent", "allow", "block", "block"],
    ["embeddedContent", "additionalContent", "allow", "block", "block"],
    ["handlers", "additionalContent", "ask", "block", "allow"],
  ];
  for (const [id, group, defaultSetting, nextDefault, siteSetting] of expectedExtended) {
    const def = initialPolicy.categories.find((item) => item.id === id);
    assert.ok(def, `missing category ${id}`);
    assert.equal(def.group, group);
    assert.equal(initialPolicy.defaults[id], defaultSetting);

    const afterDefault = setSitePolicy({ category: id, setting: nextDefault });
    assert.equal(afterDefault.defaults[id], nextDefault);

    const afterSite = setSitePolicy({ origin: "https://extended.example", category: id, setting: siteSetting });
    assert.equal(
      afterSite.sites.find((site) => site.origin === "https://extended.example")?.settings[id],
      siteSetting,
    );

    const afterReset = setSitePolicy({ origin: "https://extended.example", category: id, setting: "default" });
    assert.equal(
      afterReset.sites.find((site) => site.origin === "https://extended.example")?.settings[id],
      undefined,
    );
  }

  // Unmanaged BrowserUseSettings emits explicit false / [] defaults.
  const unmanaged = getBrowserSettings().browserUse;
  assert.equal(unmanaged.managedByPolicy, false);
  assert.equal(unmanaged.fullCdpBlockedByPolicy, false);
  assert.deepEqual(unmanaged.blockingRules, []);
  assert.equal(unmanaged.networkBlocked, false);

  // Managed enterprise requirements + managed network blocked hosts surface real policy metadata and per-site flags.
  setBrowserSettings({
    browserUse: {
      operation: "site",
      origin: "https://restricted.corp",
      values: { origin: "ask" },
    },
  });
  init({
    browserSettingsPath: settingsFile,
    getBrowserUseRequirements: () => ({ allowGlobalPersistentApproval: false, allowFullCdp: false }),
    getManagedBlockedHosts: () => new Set(["restricted.corp"]),
  });
  try {
    const managed = getBrowserSettings().browserUse;
    assert.equal(managed.managedByPolicy, true);
    assert.equal(managed.fullCdpBlockedByPolicy, true);
    assert.match(managed.fullCdpBlockedReason, /enterprise policy/i);
    assert.equal(managed.networkBlocked, true);
    assert.match(managed.networkBlockedReason, /restricted\.corp/);
    assert.ok(managed.blockingRules.some((rule) => rule.resource === "fullCdp" && rule.managed === true));
    assert.ok(managed.blockingRules.some((rule) => rule.origin === "restricted.corp" && rule.networkBlocked === true));
    const restrictedSite = managed.sites.find((site) => site.origin === "https://restricted.corp");
    assert.ok(restrictedSite);
    assert.equal(restrictedSite.networkBlocked, true);
    assert.match(restrictedSite.blockedReason, /managed network policy/i);
  } finally {
    init({
      browserSettingsPath: settingsFile,
      getBrowserUseRequirements: () => ({ allowGlobalPersistentApproval: true, allowFullCdp: true }),
      getManagedBlockedHosts: () => new Set(),
    });
  }
});

test("W4FE2-07: inline permission prompt mode emits permission-requested, enforces window ownership on respondGuestPermission, and persists sitePolicy", async () => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-browser-inline-perm-"));
  const settingsFile = path.join(root, "browser-settings.json");

  let permissionHandler = null;
  let dialogCalls = 0;
  const sentEvents = [];
  const makeWin = (wcId) => {
    const children = new Set();
    return {
      isDestroyed: () => false,
      getContentBounds: () => ({ width: 1000, height: 700 }),
      webContents: {
        id: wcId,
        getZoomFactor: () => 1,
        send: (channel, payload) => { sentEvents.push({ channel, payload }); },
      },
      contentView: {
        addChildView: (view) => children.add(view),
        removeChildView: (view) => children.delete(view),
      },
    };
  };
  const ownerWin = makeWin(101);
  const sharedSession = {
    setPermissionCheckHandler() {},
    setPermissionRequestHandler(handler) { permissionHandler = handler; },
    setDevicePermissionHandler() {},
    setDisplayMediaRequestHandler() {},
    on() {},
    webRequest: { onBeforeRequest() {}, onHeadersReceived() {}, onBeforeSendHeaders() {} },
    setProxy: async () => {},
  };
  let guestView = null;
  class FakeWebContentsView {
    constructor() {
      const wc = new EventEmitter();
      let currentUrl = "about:blank";
      let destroyed = false;
      wc.id = 901;
      wc.session = sharedSession;
      wc.isDestroyed = () => destroyed;
      wc.getURL = () => currentUrl;
      wc.getTitle = () => "Permission Fixture";
      wc.isLoading = () => false;
      wc.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      wc.setWindowOpenHandler = () => {};
      wc.setBackgroundThrottling = () => {};
      wc.loadURL = async (url) => { currentUrl = url; };
      wc.close = () => { destroyed = true; };
      this.bounds = { x: 0, y: 0, width: 0, height: 0 };
      this.webContents = wc;
      guestView = this;
    }
    getBounds() { return this.bounds; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    setVisible() {}
  }

  const box = { exports: {} };
  const source = fs.readFileSync(path.join(desktopRoot, "embedded-browser-manager.js"), "utf8");
  vm.runInNewContext(source, {
    module: box,
    exports: box.exports,
    __dirname: desktopRoot,
    __filename: path.join(desktopRoot, "embedded-browser-manager.js"),
    Buffer,
    URL,
    URLSearchParams,
    AbortController,
    TextDecoder,
    setTimeout,
    clearTimeout,
    console,
    process,
    require: (name) => {
      if (name === "electron") {
        return {
          WebContentsView: FakeWebContentsView,
          app: { getPath: () => root, isPackaged: false, getLocale: () => "zh-CN" },
          dialog: { showMessageBox: async () => { dialogCalls += 1; return { response: 0 }; } },
          Menu: {},
          shell: { openExternal: async () => {} },
          session: { fromPartition: () => sharedSession },
        };
      }
      if (name === "node:dns") {
        return { promises: { lookup: async () => [{ address: "93.184.216.34", family: 4 }] } };
      }
      return requireDesktop(name);
    },
  });

  const manager = box.exports;
  manager.init({
    browserSettingsPath: settingsFile,
    getWindowByInstanceId: (id) => (id === "win-owner" ? ownerWin : null),
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  await manager.create({ id: "tab-perm", url: "https://example.com/", conversation_id: "conv-perm", window_instance_id: "win-owner" });
  manager.activate("tab-perm", "conv-perm", "win-owner");
  manager.setBounds({ id: "tab-perm", conversation_id: "conv-perm", window_instance_id: "win-owner", x: 0, y: 0, width: 600, height: 400 });
  assert.equal(typeof permissionHandler, "function");

  assert.deepEqual({ ...manager.setPermissionPromptMode(101, "inline") }, { mode: "inline" });

  // 1) Requesting camera triggers inline permission-requested without dialog, blocks cross-window respondGuestPermission, resolves on allow-once.
  let firstDecision = null;
  permissionHandler(guestView.webContents, "media", (allowed) => { firstDecision = allowed; }, {
    requestingUrl: "https://example.com/call",
    mediaTypes: ["video"],
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(dialogCalls, 0);
  const req1 = sentEvents.find((e) => e.payload?.type === "permission-requested")?.payload;
  assert.ok(req1 && req1.requestId);
  assert.equal(req1.origin, "https://example.com");
  assert.equal(req1.permission, "camera");

  assert.deepEqual({ ...manager.respondGuestPermission({ requestId: req1.requestId, decision: "allow" }, 999) }, { ok: false, handled: false });
  assert.equal(firstDecision, null);

  assert.deepEqual({ ...manager.respondGuestPermission({ requestId: req1.requestId, decision: "allow-once" }, 101) }, { ok: true, handled: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(firstDecision, true);
  assert.ok(sentEvents.some((e) => e.payload?.type === "permission-resolved" && e.payload?.requestId === req1.requestId));

  // 2) Persistent allow decision is written to sitePolicy for origin.
  let secondDecision = null;
  permissionHandler(guestView.webContents, "geolocation", (allowed) => { secondDecision = allowed; }, {
    requestingUrl: "https://example.com/map",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const req2 = sentEvents.filter((e) => e.payload?.type === "permission-requested").at(-1)?.payload;
  assert.ok(req2 && req2.requestId);
  assert.deepEqual({ ...manager.respondGuestPermission({ requestId: req2.requestId, decision: "allow" }, 101) }, { ok: true, handled: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(secondDecision, true);
  const savedSite = manager.getSitePolicy().sites.find((s) => s.origin === "https://example.com");
  assert.equal(savedSite?.settings?.geolocation, "allow");

  manager.disposeAll();
});

test("DESK-003: open link in new window registers popup webContents so shared session onBeforeRequest allows mainFrame navigation", async () => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-desk003-"));
  const settingsFile = path.join(root, "browser-settings.json");

  let beforeRequestHandler = null;
  const sharedSession = {
    setPermissionCheckHandler() {},
    setPermissionRequestHandler() {},
    setDevicePermissionHandler() {},
    setDisplayMediaRequestHandler() {},
    on() {},
    webRequest: {
      onBeforeRequest(_filter, handler) { beforeRequestHandler = handler; },
      onHeadersReceived() {},
      onBeforeSendHeaders() {},
    },
    setProxy: async () => {},
  };

  let nextWcId = 500;
  const createdPopups = [];
  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.destroyed = false;
      this.loadedUrls = [];
      this.webContents = Object.assign(new EventEmitter(), {
        id: ++nextWcId,
        session: sharedSession,
        isDestroyed: () => this.destroyed,
        setWindowOpenHandler() {},
      });
      createdPopups.push(this);
    }
    isDestroyed() { return this.destroyed; }
    async loadURL(url) {
      this.loadedUrls.push(url);
      return new Promise((resolve) => {
        beforeRequestHandler(
          { id: 1, url, resourceType: "mainFrame", webContentsId: this.webContents.id },
          (resp) => { this.lastGuardResponse = resp; resolve(); },
        );
      });
    }
  }
  class FakeWebContentsView {
    constructor() {
      const wc = new EventEmitter();
      let currentUrl = "about:blank";
      let destroyed = false;
      wc.id = ++nextWcId;
      wc.session = sharedSession;
      wc.isDestroyed = () => destroyed;
      wc.getURL = () => currentUrl;
      wc.getTitle = () => "Source Tab";
      wc.isLoading = () => false;
      wc.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      wc.setWindowOpenHandler = () => {};
      wc.setBackgroundThrottling = () => {};
      wc.loadURL = async (url) => { currentUrl = url; };
      wc.close = () => { destroyed = true; };
      this.bounds = { x: 0, y: 0, width: 800, height: 600 };
      this.webContents = wc;
    }
    getBounds() { return this.bounds; }
    setBounds(b) { this.bounds = b; }
    setVisible() {}
  }

  const ownerWin = {
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 1000, height: 700 }),
    webContents: { id: 101, getZoomFactor: () => 1, send() {} },
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const managerSource = fs.readFileSync(path.join(desktopRoot, "embedded-browser-manager.js"), "utf8");
  const modBox = { exports: {} };
  vm.runInNewContext(managerSource, {
    module: modBox, exports: modBox.exports, __dirname: desktopRoot, process, console, URL, Buffer, setTimeout, clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          BrowserWindow: FakeBrowserWindow,
          WebContentsView: FakeWebContentsView,
          app: { getLocale: () => "en-US", getPath: () => root },
          clipboard: {},
          dialog: { showMessageBox: async () => ({ response: 0 }) },
          ipcMain: {},
          session: { fromPartition: () => sharedSession },
          shell: { openExternal: async () => {} },
          Menu: { getApplicationMenu: () => null },
        };
      }
      return requireDesktop(name);
    },
  });
  const mgr = modBox.exports;
  mgr.init({
    browserSettingsPath: settingsFile,
    getWindowByInstanceId: (id) => (id === "win-desk003" ? ownerWin : null),
    getMainWindows: () => [ownerWin],
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  await mgr.create({ id: "tab_src", conversation_id: "conv_desk003", window_instance_id: "win-desk003", url: "https://example.com/" });
  assert.ok(typeof beforeRequestHandler === "function");

  // Unregistered foreign webContentsId must still be rejected fail-closed
  const foreignResult = await new Promise((resolve) => {
    beforeRequestHandler({ id: 2, url: "https://example.org/x", resourceType: "mainFrame", webContentsId: 999999 }, resolve);
  });
  assert.equal(foreignResult.cancel, true);

  // Open link in new window via registerStandaloneBrowserWindow (same path as main.js)
  const popup = new FakeBrowserWindow({});
  const registered = mgr.registerStandaloneBrowserWindow(popup, { conversationId: "conv_desk003", windowInstanceId: "win-desk003" }, "https://example.org/new-win");
  assert.ok(registered);
  await popup.loadURL("https://example.org/new-win");
  assert.equal(popup.lastGuardResponse.cancel, false);

  // Child window opened from popup via did-create-window is also registered
  const childWin = new FakeBrowserWindow({});
  popup.webContents.emit("did-create-window", childWin, { url: "https://example.org/child" });
  await childWin.loadURL("https://example.org/child");
  assert.equal(childWin.lastGuardResponse.cancel, false);

  // After popup closes, its webContentsId is unregistered and future mainFrame requests are blocked
  popup.destroyed = true;
  popup.emit("closed");
  const afterClose = await new Promise((resolve) => {
    beforeRequestHandler({ id: 3, url: "https://example.org/after", resourceType: "mainFrame", webContentsId: popup.webContents.id }, resolve);
  });
  assert.equal(afterClose.cancel, true);

  mgr.disposeAll();
});

test("DESK-014: WebMCP enforces page-level 100-tool and 65536-byte quotas across frames and disables after >10 registration changes until main-frame navigation", async () => {
  const vm = require("node:vm");
  const crypto = require("node:crypto");
  const { createRequire } = require("node:module");
  const managerPath = path.join(desktopRoot, "embedded-browser-manager.js");
  const managerSource = fs.readFileSync(managerPath, "utf8");
  const managerRequire = createRequire(managerPath);
  const documentPolicy = require("../support/browser-use-fixtures").browserUseDocument();

  const makeDescriptors = (count, descLen = 10, prefix = "tool") => Array.from({ length: count }, (_, idx) => ({
    name: `${prefix}_${idx}`,
    title: `Tool ${idx}`,
    description: "x".repeat(descLen),
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    origin: "https://audit.invalid",
  }));

  function setupPage(initialGroups) {
    let currentGroups = initialGroups;
    const box = { exports: {} };
    vm.runInNewContext(managerSource + `
      module.exports.__installEntry = (entry, policy) => {
        views.set(viewKey(entry.windowInstanceId, entry.id), entry);
        browserSettings = { ...DEFAULT_BROWSER_SETTINGS, browserUse: policy };
        browserSettingsLoaded = true;
        getBrowserUseRequirements = () => ({});
        getWindowByInstanceId = () => ({ isDestroyed: () => false });
      };`, {
      module: box, exports: box.exports, __dirname: path.dirname(managerPath),
      process, console, URL, Buffer, AbortController, Date, setTimeout, clearTimeout,
      require(name) {
        if (name === "electron") return { app: { getLocale: () => "en-US" } };
        return managerRequire(name);
      },
    }, { filename: managerPath });

    const frames = initialGroups.map((_, idx) => {
      const ctx = vm.createContext({
        location: { href: `https://audit.invalid/frame${idx}`, origin: "https://audit.invalid" },
        origin: "https://audit.invalid",
        crypto,
        TextEncoder,
        AbortSignal,
      });
      vm.runInContext("window = globalThis", ctx);
      const frameWin = vm.runInContext("window", ctx);
      ctx.document = {
        modelContext: {
          getTools: async () => currentGroups[idx].map(t => ({ ...t, window: frameWin })),
          addEventListener() {},
        },
      };
      return {
        url: ctx.location.href,
        frameToken: `frame_${idx}`,
        detached: false,
        isDestroyed: () => false,
        executeJavaScript: (expr) => vm.runInContext(expr, ctx),
      };
    });
    const contents = {
      mainFrame: { framesInSubtree: frames },
      isDestroyed: () => false,
      getURL: () => "https://audit.invalid/page",
      getTitle: () => "WebMCP Test",
      isLoading: () => false,
    };
    const entry = {
      id: "desk014_page",
      conversationId: "conv_desk014",
      windowInstanceId: "win_desk014",
      view: { webContents: contents },
      activeBrowserRequests: new Map(),
      webMcpGeneration: 1,
      webMcpRegistrations: new Map(),
    };
    box.exports.__installEntry(entry, documentPolicy);
    return {
      entry,
      update(nextGroups) { currentGroups = nextGroups; },
      list: () => box.exports.executeControlCommand({
        action: "webmcp_list_tools",
        target_id: entry.id,
        conversation_id: entry.conversationId,
        window_instance_id: entry.windowInstanceId,
      }),
    };
  }

  // 1) 80 tools under 100-tool limit must NOT be truncated at 64
  const under100 = setupPage([makeDescriptors(80)]);
  const res80 = await under100.list();
  assert.equal(res80.value.tools.length, 80);

  // 2) Single frame 101 tools -> disabled with reason=tool_count
  const over100One = setupPage([makeDescriptors(101)]);
  await assert.rejects(() => over100One.list(), (err) => err.code === "ERR_WEBMCP_DISABLED" && err.reason === "tool_count");
  assert.equal(over100One.entry.webMcpState.disabled, true);

  // 3) Cross-frame 60 + 60 = 120 tools -> disabled with reason=tool_count
  const over100Two = setupPage([makeDescriptors(60, 10, "a"), makeDescriptors(60, 10, "b")]);
  await assert.rejects(() => over100Two.list(), (err) => err.code === "ERR_WEBMCP_DISABLED" && err.reason === "tool_count");

  // 4) Single 70000-byte descriptor -> disabled with reason=descriptor_bytes and stays disabled even after shrinking
  const overBytes = setupPage([makeDescriptors(1, 70000)]);
  await assert.rejects(() => overBytes.list(), (err) => err.code === "ERR_WEBMCP_DISABLED" && err.reason === "descriptor_bytes");
  overBytes.update([makeDescriptors(1, 10)]);
  await assert.rejects(() => overBytes.list(), (err) => err.code === "ERR_WEBMCP_DISABLED" && err.reason === "descriptor_bytes");

  // 5) 10 registration content changes allowed, 11th triggers registration_changes disable
  const churn = setupPage([makeDescriptors(1, 10, "init")]);
  assert.equal((await churn.list()).value.tools.length, 1);
  for (let i = 1; i <= 10; i += 1) {
    churn.update([makeDescriptors(1, 10, `rev_${i}`)]);
    assert.equal((await churn.list()).value.tools.length, 1);
  }
  churn.update([makeDescriptors(1, 10, "rev_11")]);
  await assert.rejects(() => churn.list(), (err) => err.code === "ERR_WEBMCP_DISABLED" && err.reason === "registration_changes");
  churn.update([makeDescriptors(1, 10, "rev_12")]);
  await assert.rejects(() => churn.list(), (err) => err.code === "ERR_WEBMCP_DISABLED" && err.reason === "registration_changes");
});

function browserHistoryFixture({ onRestore } = {}) {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-desk001-"));
  const settingsFile = path.join(root, "browser-settings.json");
  const snapshotsFile = path.join(root, "browser-page-snapshots.json");

  let fakeNow = 1_700_000_000_000;
  let nextWcId = 1000;
  const restoredHistories = [];
  const teardownRequests = [];
  const sentEvents = [];

  const sharedSession = {
    setPermissionCheckHandler() {},
    setPermissionRequestHandler() {},
    setDevicePermissionHandler() {},
    setDisplayMediaRequestHandler() {},
    on() {},
    webRequest: { onBeforeRequest() {}, onHeadersReceived() {}, onBeforeSendHeaders() {} },
    setProxy: async () => {},
  };

  class HistoryWebContentsView {
    constructor() {
      const wc = new EventEmitter();
      let destroyed = false;
      let entries = [];
      let activeIndex = -1;
      let title = "Untitled";
      wc.id = ++nextWcId;
      wc.session = sharedSession;
      wc.isDestroyed = () => destroyed;
      wc.isLoading = () => false;
      wc.isLoadingMainFrame = () => false;
      wc.isCurrentlyAudible = () => false;
      wc.isAudioMuted = () => wc.audioMuted === true;
      wc.setAudioMuted = muted => { wc.audioMuted = muted; };
      wc.isCapturingUserMedia = () => false;
      wc.isBeingCaptured = () => false;
      wc.getURL = () => (activeIndex >= 0 && entries[activeIndex] ? entries[activeIndex].url : "");
      wc.getTitle = () => (activeIndex >= 0 && entries[activeIndex]?.title ? entries[activeIndex].title : title);
      wc.setWindowOpenHandler = () => {};
      wc.setBackgroundThrottling = () => {};
      wc.navigationHistory = {
        getAllEntries: () => entries.map(e => ({ ...e })),
        getActiveIndex: () => activeIndex,
        canGoBack: () => activeIndex > 0,
        canGoForward: () => activeIndex >= 0 && activeIndex < entries.length - 1,
        restore: async ({ entries: restored, index }) => {
          entries = restored.map(e => ({ ...e }));
          activeIndex = index;
          restoredHistories.push({ entries: entries.map(e => ({ ...e })), index });
          // Electron commits the restored document before navigationHistory.restore resolves.
          wc.emit("did-start-navigation", { isMainFrame: true, url: wc.getURL() });
          wc.emit("did-navigate", {}, wc.getURL());
          wc.emit("did-stop-loading");
          await onRestore?.(wc);
        },
      };
      wc.loadURL = async (url) => {
        entries = entries.slice(0, activeIndex + 1);
        title = `Title for ${url}`;
        entries.push({ url, title });
        activeIndex = entries.length - 1;
        wc.emit("did-navigate", {}, url);
        wc.emit("did-stop-loading");
      };
      wc.destroy = () => { destroyed = true; wc.emit("destroyed"); };
      wc.close = () => { destroyed = true; wc.emit("destroyed"); };
      this.bounds = { x: 0, y: 0, width: 800, height: 600 };
      this.webContents = wc;
    }
    getBounds() { return this.bounds; }
    setBounds(b) { this.bounds = b; }
    setVisible() {}
  }

  const makeMainWin = (winId, wcId) => ({
    id: winId,
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 1000, height: 700 }),
    webContents: {
      id: wcId,
      getZoomFactor: () => 1,
      send(channel, payload) {
        if (channel === "minicode:embeddedBrowser:teardownRequest") teardownRequests.push(payload);
        sentEvents.push({ channel, payload });
      },
    },
    contentView: { addChildView() {}, removeChildView() {} },
  });

  const win1 = makeMainWin(1, 101);
  const win2 = makeMainWin(2, 102);

  function loadManager() {
    const src = fs.readFileSync(path.join(desktopRoot, "embedded-browser-manager.js"), "utf8");
    const box = { exports: {} };
    vm.runInNewContext(src, {
      module: box, exports: box.exports, __dirname: desktopRoot, process, console, URL, Buffer, setTimeout, clearTimeout,
      require(name) {
        if (name === "electron") {
          return {
            BrowserWindow: class {},
            WebContentsView: HistoryWebContentsView,
            app: { getLocale: () => "en-US", getPath: () => root },
            clipboard: {},
            dialog: { showMessageBox: async () => ({ response: 0 }) },
            ipcMain: {},
            session: { fromPartition: () => sharedSession },
            shell: { openExternal: async () => {} },
            Menu: { getApplicationMenu: () => null },
          };
        }
        return requireDesktop(name);
      },
    });
    const m = box.exports;
    m.init({
      browserSettingsPath: settingsFile,
      pageSnapshotsFile: snapshotsFile,
      tabBudget: 2,
      now: () => fakeNow,
      getWindowByInstanceId: (id) => (id === "win-1" ? win1 : id === "win-2" ? win2 : null),
      getMainWindows: () => [win1, win2],
      lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    return m;
  }

  return { loadManager, sentEvents, teardownRequests, restoredHistories, settingsFile, advance: ms => { fakeNow += ms; } };
}

test("tab mute isolates same-origin pages and respects the window, conversation and site sound policy", async t => {
  const { loadManager, sentEvents, settingsFile } = browserHistoryFixture();
  const manager = loadManager();
  t.after(() => manager.disposeAll());
  const origin = "http://127.0.0.1:8100";
  manager.init({ isOwnedPreviewUrl: url => new URL(url).origin === origin });
  const target = { id: "guide", conversationId: "owner", window_instance_id: "win-1" };
  const mute = (muted, extra = {}) => manager.runPageCommand({
    ...target, action: "set-audio-muted", muted, ...extra,
  });
  const states = () => Array.from(manager.listTargets("owner", "win-1"), tab => tab.audioMuted);
  await manager.create({ ...target, url: `${origin}/guide` });
  await manager.create({ ...target, id: "index", url: `${origin}/index` });
  await assert.rejects(mute(true, { conversationId: undefined }), /conversation owner/);
  // A local new tab can be selected after the last active native page was closed.
  assert.equal((await mute(true)).audioMuted, true);
  assert.equal(manager.listTargets("owner", "win-1").some(tab => tab.active), false);
  assert.equal((await mute(false)).audioMuted, false);
  manager.activate("index", "owner", "win-1");
  await assert.rejects(mute(true, { conversationId: undefined }), /conversation owner/);
  await assert.rejects(mute(true, { id: "" }), /tab id/);
  await assert.rejects(mute("false"), /boolean/);
  await assert.rejects(mute(true, { conversationId: "other" }), /another conversation/);
  await assert.rejects(mute(true, { window_instance_id: "win-2", conversationId: undefined }), /conversation owner/);
  await assert.rejects(mute(true, { window_instance_id: "win-2" }), /No embedded browser tab/);
  assert.deepEqual(states(), [false, false]);
  assert.equal((await mute(true)).audioMuted, true);
  assert.deepEqual(states(), [true, false]);
  assert.equal(sentEvents.at(-1).payload.id, "guide");
  assert.equal(sentEvents.at(-1).payload.audioMuted, true);
  assert.equal(manager.listTargets("owner", "win-1").find(tab => tab.active).id, "index");
  assert.equal(fs.existsSync(settingsFile), false);
  await manager.navigate({ ...target, url: `${origin}/next` });
  assert.deepEqual(states(), [true, false]);
  manager.setSitePolicy({ origin, category: "sound", setting: "block" });
  assert.deepEqual(states(), [true, true]);
  const blocked = fs.readFileSync(settingsFile, "utf8");
  assert.equal((await mute(false, { id: "index" })).audioMuted, true);
  assert.equal(fs.readFileSync(settingsFile, "utf8"), blocked);
  manager.setSitePolicy({ origin, category: "sound", setting: "default" });
  assert.deepEqual(states(), [true, false]);
  assert.equal(sentEvents.at(-1).payload.id, "index");
  assert.equal(sentEvents.at(-1).payload.audioMuted, false);
  manager.setSitePolicy({ origin, category: "sound", setting: "block" });
  const blockedAgain = fs.readFileSync(settingsFile, "utf8");
  for (const id of ["index", "index", "guide", "guide", "guide"]) {
    assert.equal((await mute(false, { id })).audioMuted, true);
    assert.deepEqual(states(), [true, true]);
    assert.equal(fs.readFileSync(settingsFile, "utf8"), blockedAgain);
  }
  manager.setSitePolicy({ origin, category: "sound", setting: "default" });
  assert.deepEqual(states(), [false, false]);
  await mute(true);
  await mute(false);
  assert.deepEqual(states(), [false, false]);
  await manager.create({ ...target, id: "other", conversationId: "other", url: `${origin}/other` });
  await assert.rejects(mute(true, { id: "other" }), /another conversation/);
  assert.equal(manager.listTargets("other", "win-1")[0].audioMuted, false);
});

test("tab mute ends at teardown and a restored guest uses the current site sound policy", async t => {
  const { loadManager, sentEvents } = browserHistoryFixture();
  const manager = loadManager();
  t.after(() => manager.disposeAll());
  const origin = "http://127.0.0.1:8100";
  const target = { id: "guide", conversationId: "owner", window_instance_id: "win-1" };
  manager.init({ isOwnedPreviewUrl: url => new URL(url).origin === origin });
  await manager.create({ ...target, url: `${origin}/guide` });
  await manager.create({ ...target, id: "index", url: `${origin}/index` });
  manager.activate("index", "owner", "win-1");
  const mute = () => manager.runPageCommand({ ...target, action: "set-audio-muted", muted: true });
  const sound = setting => manager.setSitePolicy({ origin, category: "sound", setting });
  const states = () => Array.from(manager.listTargets("owner", "win-1"), tab => tab.audioMuted);
  for (const [before, during] of [["default", "default"], ["block", "block"], ["block", "default"], ["default", "block"]]) {
    await mute();
    sound(before);
    const request = manager.suspendTab(target);
    const ack = manager.acknowledgeTeardown({ ...target, ...request });
    assert.equal(ack.suspended, true);
    assert.equal(manager.transferViewToWindow({
      id: target.id, fromConversationId: target.conversationId, fromWindowInstanceId: "win-1", toWindowInstanceId: "win-2",
    }), null);
    assert.equal(Object.hasOwn(ack.snapshot, "audioMuted"), false);
    assert.equal(sentEvents.at(-1).payload.audioMuted, false);
    assert.deepEqual(states(), [false, before === "block"]);
    await assert.rejects(mute(), /no longer available/);
    if (during !== before) sound(during);
    const restored = await manager.restoreTab(target);
    assert.equal(restored.restored, true);
    assert.equal(restored.usedNavigationHistory, true);
    assert.equal(restored.target.active, false);
    assert.equal(restored.target.audioMuted, during === "block");
    assert.deepEqual(states(), [during === "block", during === "block"]);
    sound("default");
    assert.deepEqual(states(), [false, false]);
  }
});

test("restoring a saved address neither claims the live tab's navigation policy nor replaces a user action", async t => {
  const { loadManager } = browserHistoryFixture();
  const manager = loadManager();
  t.after(() => manager.disposeAll());
  const tab = { id: "persisted", conversationId: "owner", window_instance_id: "win-1" };
  const restore = { automaticRestore: true, manualNavigation: false };
  const local = "http://127.0.0.1:8100/";
  await assert.rejects(manager.navigate({ ...tab, url: local }, restore), /cancelled/);
  await assert.rejects(manager.navigate({ ...tab, url: local }, { ...restore, manualNavigation: true }), /cancelled/);
  assert.equal(manager.listTargets("owner", "win-1").length, 0);
  const loaded = await manager.navigate({ ...tab, url: "https://example.com/start" }, restore);
  assert.equal(loaded.url, "https://example.com/start");
  const live = await manager.navigate({ ...tab, url: local }, { manualNavigation: true });
  assert.equal(live.url, local);
  for (const url of [local, local + "different", "http://127.0.0.1:8200/"]) {
    const result = await manager.navigate({ ...tab, url }, restore);
    assert.equal(result.url, local);
    assert.equal(result.navigationGeneration, live.navigationGeneration);
  }
  await assert.rejects(manager.navigate({ ...tab, conversationId: "another", url: local }, restore), /another conversation/);
  await assert.rejects(manager.navigate({ ...tab, url: local, transferToken: "stale" }, restore), /cancelled/);
  const pending = manager.navigate({ ...tab, url: local + "new" }, { manualNavigation: true });
  await assert.rejects(manager.navigate({ ...tab, url: local + "queued" }, restore), /cancelled/);
  assert.equal((await pending).url, local + "new");
  const suspended = manager.suspendTab(tab);
  assert.equal(manager.acknowledgeTeardown({ ...tab, ...suspended }).suspended, true);
  await assert.rejects(manager.navigate({ ...tab, url: local }, restore), /cancelled/);
  assert.equal(manager.listTargets("owner", "win-1")[0].isSuspended, true);
});

test("a second navigation still supersedes a browser history restore", async t => {
  const origin = "http://127.0.0.1:8100";
  const { loadManager } = browserHistoryFixture({ onRestore: wc => wc.loadURL(`${origin}/newer`) });
  const manager = loadManager();
  t.after(() => manager.disposeAll());
  manager.init({ isOwnedPreviewUrl: url => new URL(url).origin === origin });
  const target = { id: "guide", conversationId: "owner", window_instance_id: "win-1" };
  await manager.create({ ...target, url: `${origin}/guide` });
  const request = manager.suspendTab(target);
  assert.equal(manager.acknowledgeTeardown({ ...target, ...request }).suspended, true);
  const result = await manager.restoreTab(target);
  assert.equal(result.restored, false);
  assert.equal(result.superseded, true);
  assert.equal(result.target.url, `${origin}/newer`);
});

test("DESK-001: live-detached tab budget suspends eligible tabs by rank, verifies ACK re-activation guard, persists snapshots, and restores full navigationHistory stack", async () => {
  const { loadManager, teardownRequests, restoredHistories, advance } = browserHistoryFixture();
  const mgr = loadManager();
  // Create 3 tabs across 2 conversations; tab_inactive_sec builds multi-entry navigation history
  await mgr.create({ id: "tab_inactive_sel", conversation_id: "conv_old", window_instance_id: "win-1", url: "https://example.com/old-sel" });
  mgr.activate("tab_inactive_sel", "conv_old", "win-1");
  await mgr.create({ id: "tab_inactive_sec", conversation_id: "conv_old", window_instance_id: "win-1", url: "https://example.com/step1" });
  await mgr.create({ id: "tab_inactive_sec", conversation_id: "conv_old", window_instance_id: "win-1", url: "https://example.com/step2" });
  await mgr.create({ id: "tab_inactive_sec", conversation_id: "conv_old", window_instance_id: "win-1", url: "https://example.com/step3" });

  // Switch to conv_cur so conv_old's selectedAt is refreshed (protected for 30 min) and tab_inactive_sec is inactive-secondary
  await mgr.create({ id: "tab_cur_main", conversation_id: "conv_cur", window_instance_id: "win-1", url: "https://example.com/cur-main" });
  mgr.activate("tab_cur_main", "conv_cur", "win-1");
  // Now 3 live-detached tabs exist (tab_inactive_sel [protected workingSetSelected], tab_inactive_sec [inactive-secondary], tab_cur_main [activeTab])
  // Add a 4th tab to exceed budget=2 of live-detached tabs (tab_inactive_sec should be selected first!)
  await mgr.create({ id: "tab_cur_sec", conversation_id: "conv_cur", window_instance_id: "win-1", url: "https://example.com/cur-sec" });

  assert.ok(teardownRequests.length >= 1, "budget overflow must emit teardown request");
  const firstReq = teardownRequests[0];
  assert.equal(firstReq.id, "tab_inactive_sec", "inactive-secondary must be selected ahead of inactive-selected and current-thread-secondary");
  assert.equal(firstReq.reason, "suspended");
  assert.ok(firstReq.teardownId && firstReq.browserStorageId);

  // If tab is re-activated before ACK arrives, ACK must cancel suspension and NOT destroy renderer
  mgr.activate("tab_inactive_sec", "conv_old", "win-1");
  const cancelledAck = mgr.acknowledgeTeardown({
    id: firstReq.id,
    window_instance_id: "win-1",
    teardownId: firstReq.teardownId,
    mountGeneration: firstReq.mountGeneration,
  });
  assert.equal(cancelledAck.finalized, false);

  // Switch back to conv_cur so tab_inactive_sec becomes eligible again and trigger explicit suspend -> ACK
  mgr.activate("tab_cur_main", "conv_cur", "win-1");
  // Advance past 30-min workingSet protection so tab_inactive_sec (now selected of conv_old) is eligible
  advance(31 * 60 * 1000);
  const req2 = mgr.suspendTab({ id: "tab_inactive_sec", conversation_id: "conv_old", window_instance_id: "win-1" });
  assert.ok(req2 && req2.teardownId);
  const ack2 = mgr.acknowledgeTeardown({
    id: "tab_inactive_sec",
    window_instance_id: "win-1",
    teardownId: req2.teardownId,
    mountGeneration: req2.mountGeneration,
  });
  assert.equal(ack2.finalized, true);
  assert.equal(ack2.suspended, true);
  assert.equal(ack2.snapshot.canGoBack, true);
  assert.equal(ack2.snapshot.navigation.entries.length, 3);
  assert.equal(ack2.snapshot.navigation.currentIndex, 2);

  // Retained tab still appears in listTargets with isSuspended=true and canGoBack=true
  const convOldTargets = mgr.listTargets("conv_old", "win-1");
  const suspendedTarget = convOldTargets.find(t => t.id === "tab_inactive_sec");
  assert.equal(suspendedTarget.isSuspended, true);
  assert.equal(suspendedTarget.sessionState, "suspended");
  assert.equal(suspendedTarget.canGoBack, true);

  // getPageRestoreResults distinguishes all 4 Codex statuses
  const liveStorageId = mgr.listTargets("conv_cur", "win-1").find(t => t.id === "tab_cur_main").browserStorageId;
  const restoreResultsWin1 = mgr.getPageRestoreResults({
    window_instance_id: "win-1",
    requests: [
      { browserStorageId: req2.browserStorageId, browserTabId: "tab_inactive_sec", conversationId: "conv_old" },
      { browserStorageId: liveStorageId, browserTabId: "tab_cur_main", conversationId: "conv_cur" },
      { browserStorageId: "bst_missing", browserTabId: "tab_missing", conversationId: "conv_old" },
    ],
  });
  assert.equal(restoreResultsWin1[0].status, "snapshot-ready");
  assert.equal(restoreResultsWin1[0].snapshot.canGoBack, true);
  assert.equal(restoreResultsWin1[1].status, "already-live");
  assert.equal(restoreResultsWin1[2].status, "missing");

  const restoreResultsWin2 = mgr.getPageRestoreResults({
    window_instance_id: "win-2",
    requests: [{ browserStorageId: req2.browserStorageId, browserTabId: "tab_inactive_sec", conversationId: "conv_old" }],
  });
  assert.equal(restoreResultsWin2[0].status, "owned-by-another-window");

  // Restore suspended tab invokes navigationHistory.restore({ entries, index }) with full 3-entry stack
  const restored = await mgr.restoreTab({
    id: "tab_inactive_sec",
    conversation_id: "conv_old",
    window_instance_id: "win-1",
  });
  assert.equal(restored.restored, true);
  assert.equal(restored.usedNavigationHistory, true);
  assert.equal(restored.target.isSuspended, false);
  assert.equal(restored.target.canGoBack, true);
  assert.equal(restoredHistories.at(-1).entries.length, 3);
  assert.equal(restoredHistories.at(-1).index, 2);

  // Cold restart: dispose manager, create fresh instance reading same browser-page-snapshots.json, and restore!
  mgr.disposeAll();
  const coldMgr = loadManager();
  const coldCheck = coldMgr.getPageRestoreResults({
    window_instance_id: "win-1",
    requests: [{ browserStorageId: req2.browserStorageId, browserTabId: "tab_inactive_sec", conversationId: "conv_old" }],
  });
  assert.equal(coldCheck[0].status, "snapshot-ready");
  assert.equal(coldCheck[0].snapshot.navigation.entries.length, 3);
  const coldRestored = await coldMgr.restoreTab({
    id: "tab_inactive_sec",
    conversation_id: "conv_old",
    window_instance_id: "win-1",
    browserStorageId: req2.browserStorageId,
  });
  assert.equal(coldRestored.restored, true);
  assert.equal(coldRestored.usedNavigationHistory, true);
  assert.equal(coldRestored.target.canGoBack, true);
  coldMgr.disposeAll();
});

test("W8: will-navigate allows cross-origin subframe navigation, will-download cancels on save-dialog cancel, and standalone popup enforces popup/navigation guards", async () => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const root = makeTestDirectory(path.join(os.tmpdir(), "minicode-w8-ebm-"));
  const settingsFile = path.join(root, "browser-settings.json");

  let willDownloadHandler = null;
  let lastPopupWindowOpenHandler = null;
  let nextWcId = 700;
  const sharedSession = {
    setPermissionCheckHandler() {},
    setPermissionRequestHandler() {},
    setDevicePermissionHandler() {},
    setDisplayMediaRequestHandler() {},
    on(name, cb) { if (name === "will-download") willDownloadHandler = cb; },
    webRequest: { onBeforeRequest() {}, onHeadersReceived() {}, onBeforeSendHeaders() {} },
    setProxy: async () => {},
  };

  class FakeBrowserWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), {
        id: ++nextWcId,
        session: sharedSession,
        isDestroyed: () => false,
        getURL: () => "https://popup.example.com/",
        setWindowOpenHandler(fn) { lastPopupWindowOpenHandler = fn; },
      });
    }
    isDestroyed() { return false; }
    async loadURL() {}
  }

  let tabWc = null;
  let lastContextMenuTemplate = null;
  class FakeWebContentsView {
    constructor() {
      const wc = new EventEmitter();
      let currentUrl = "https://source.example.com/";
      wc.id = ++nextWcId;
      wc.session = sharedSession;
      wc.isDestroyed = () => false;
      wc.getURL = () => currentUrl;
      wc.getTitle = () => "Source";
      wc.isLoading = () => false;
      wc.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      wc.setWindowOpenHandler = () => {};
      wc.setBackgroundThrottling = () => {};
      wc.loadURL = async (url) => { currentUrl = url; };
      wc.close = () => {};
      this.bounds = { x: 0, y: 0, width: 800, height: 600 };
      this.webContents = wc;
      tabWc = wc;
    }
    getBounds() { return this.bounds; }
    setBounds(b) { this.bounds = b; }
    setVisible() {}
  }

  const ownerWin = {
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 1000, height: 700 }),
    webContents: { id: 101, getZoomFactor: () => 1, send() {} },
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const managerSource = fs.readFileSync(path.join(desktopRoot, "embedded-browser-manager.js"), "utf8");
  const modBox = { exports: {} };
  vm.runInNewContext(managerSource, {
    module: modBox, exports: modBox.exports, __dirname: desktopRoot, process, console, URL, Buffer, setTimeout, clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          BrowserWindow: FakeBrowserWindow,
          WebContentsView: FakeWebContentsView,
          app: { getLocale: () => "en-US", getPath: () => root },
          clipboard: {},
          dialog: { showMessageBox: async () => ({ response: 0 }), showSaveDialogSync: () => undefined },
          ipcMain: {},
          session: { fromPartition: () => sharedSession },
          shell: { openExternal: async () => {} },
          Menu: {
            buildFromTemplate(tpl) { lastContextMenuTemplate = tpl; return { popup() {} }; },
            getApplicationMenu: () => null,
          },
        };
      }
      return requireDesktop(name);
    },
  });
  const mgr = modBox.exports;
  mgr.init({
    browserSettingsPath: settingsFile,
    getWindowByInstanceId: (id) => (id === "win-w8" ? ownerWin : null),
    getMainWindows: () => [ownerWin],
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  await mgr.create({ id: "tab_w8", conversation_id: "conv_w8", window_instance_id: "win-w8", url: "https://source.example.com/" });
  // Trigger save-dialog download cancel check
  mgr.setBrowserSettings({ promptForDownloadLocation: true });
  let dlPrevented = false, dlCancelled = false;
  willDownloadHandler(
    { preventDefault() { dlPrevented = true; } },
    { getURL: () => "https://source.example.com/a.bin", getFilename: () => "a.bin", cancel() { dlCancelled = true; } },
    tabWc,
  );
  assert.equal(dlPrevented, true);
  assert.equal(dlCancelled, true, "canceling save dialog must also cancel DownloadItem");

  // Simulate finished load and stale user activation (> 1500ms ago)
  tabWc.emit("did-finish-load");
  // Trigger a main-frame navigate to mark pageLoaded cleanly via public behavior:
  let subPrevented = false;
  tabWc.emit("will-navigate", { isMainFrame: false, url: "https://embed.other.example/frame", preventDefault() { subPrevented = true; } }, "https://embed.other.example/frame");
  assert.equal(subPrevented, false, "cross-origin subframe navigation must not be blocked by main-frame auto-redirect guard");

  let subJsPrevented = false;
  tabWc.emit("will-navigate", { isMainFrame: false, url: "javascript:alert(1)", preventDefault() { subJsPrevented = true; } }, "javascript:alert(1)");
  assert.equal(subJsPrevented, true, "unsafe subframe scheme must still be blocked");

  let mainPrevented = false;
  tabWc.emit("will-navigate", { isMainFrame: true, url: "https://tracker.other.example/", preventDefault() { mainPrevented = true; } }, "https://tracker.other.example/");
  assert.equal(mainPrevented, true, "unactivated cross-site main-frame redirect must still be blocked");

  let legacyMissingMainFramePrevented = false;
  tabWc.emit("will-navigate", { url: "https://tracker.other.example/", preventDefault() { legacyMissingMainFramePrevented = true; } }, "https://tracker.other.example/");
  assert.equal(legacyMissingMainFramePrevented, false, "will-navigate without event.isMainFrame must not be treated as main frame");

  // Trigger context-menu -> Open link in new window and verify popup's setWindowOpenHandler guards
  tabWc.emit("context-menu", {}, { linkURL: "https://popup.example.com/" });
  const openWinItem = Array.isArray(lastContextMenuTemplate)
    ? lastContextMenuTemplate.find(item => /new window|新窗口/i.test(String(item?.label || "")))
    : null;
  assert.ok(openWinItem, "expected Open link in new window context menu item");
  openWinItem.click();
  assert.equal(typeof lastPopupWindowOpenHandler, "function");

  assert.deepEqual(JSON.parse(JSON.stringify(lastPopupWindowOpenHandler({ url: "https://ad.example/", userGesture: false }))), { action: "deny" });
  assert.deepEqual(JSON.parse(JSON.stringify(lastPopupWindowOpenHandler({ url: "file:///etc/passwd", userGesture: true }))), { action: "deny" });
  assert.deepEqual(JSON.parse(JSON.stringify(lastPopupWindowOpenHandler({ url: "https://user:pass@evil.example/", userGesture: true }))), { action: "deny" });
  const allowed = lastPopupWindowOpenHandler({ url: "https://ok.example/page", userGesture: true });
  assert.equal(allowed.action, "allow");
  assert.equal(allowed.overrideBrowserWindowOptions?.webPreferences?.nodeIntegration, false);
  assert.equal(allowed.overrideBrowserWindowOptions?.webPreferences?.sandbox, true);

  mgr.disposeAll();
});
