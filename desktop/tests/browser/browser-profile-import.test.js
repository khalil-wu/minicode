"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { DatabaseSync } = require("node:sqlite");
const { createBrowserProfileImporter } = require("../../browser-profile-import");
const history = require("../../browser-history");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-profile-import-test-"));
  const rootPath = path.join(directory, "chrome");
  const profilePath = path.join(rootPath, "Default");
  fs.mkdirSync(profilePath, { recursive: true });
  const historyPath = path.join(directory, "browser-history.json");
  history.init(historyPath);
  const localState = { profile: { info_cache: { Default: { name: "Personal" }, "Profile 1": { name: "Empty" } } } };
  fs.writeFileSync(path.join(rootPath, "Local State"), JSON.stringify(localState));
  const database = new DatabaseSync(path.join(profilePath, "History"));
  database.exec("PRAGMA journal_mode=WAL; CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT); CREATE TABLE visits (id INTEGER PRIMARY KEY, url INTEGER, visit_time INTEGER);");
  t.after(() => { database.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const addVisit = (id, url, title, milliseconds) => {
    database.prepare("INSERT INTO urls (id, url, title) VALUES (?, ?, ?)").run(id, url, title);
    database.prepare("INSERT INTO visits (id, url, visit_time) VALUES (?, ?, ?)").run(id, id, (BigInt(milliseconds) + 11644473600000n) * 1000n + 899n);
  };
  const service = createBrowserProfileImporter({ history, rootPath, temporaryRoot: directory });
  const request = { source: "chrome", profilePath, importHistory: true, importCookies: false, importPasswords: false, importExtensions: false };
  return { directory, rootPath, profilePath, historyPath, database, addVisit, service, request };
}

test("discovers named Chrome profiles with history without offering empty profiles", t => {
  const { service, rootPath, profilePath } = fixture(t);
  assert.deepEqual(service.listImportableBrowserProfiles(), [{
    source: "chrome",
    appName: "Google Chrome",
    profileName: "Personal",
    profileDirectoryName: "Default",
    profilePath,
    rootPath,
    hasHistory: true,
    hasBookmarks: false,
    hasCookies: false,
    hasPasswords: false,
    hasExtensions: false,
  }]);
  const missing = createBrowserProfileImporter({ history, rootPath: path.join(rootPath, "not-installed") });
  assert.deepEqual(missing.listImportableBrowserProfiles(), []);
  fs.writeFileSync(path.join(rootPath, "Local State"), JSON.stringify({}));
  assert.deepEqual(service.listImportableBrowserProfiles(), []);
});

test("imports a live WAL snapshot, preserves native history and deduplicates after restart", async t => {
  const { directory, historyPath, addVisit, service, request } = fixture(t);
  const timestamp = Date.UTC(2026, 9, 20, 5, 30, 0, 123);
  addVisit(1, "https://example.com/docs", "Imported docs", timestamp);
  addVisit(2, "chrome://settings", "Private settings", timestamp - 10);
  addVisit(3, "not a URL", "Invalid URL", timestamp - 20);
  history.recordVisit("https://existing.example/", "Existing conversation page", "agent");
  const first = await service.importBrowserProfile(request);
  assert.deepEqual(first.history, { status: "completed", discovered: 3, imported: 1, skippedExisting: 0, skippedInvalid: 2, failed: 0 });
  history.init(historyPath);
  assert.equal(history.search({ source: "agent" })[0].title, "Existing conversation page");
  assert.deepEqual(history.search({ text: "Imported docs", source: "other" }).map(({ url, title, visitTime }) => ({ url, title, visitTime })), [{ url: "https://example.com/docs", title: "Imported docs", visitTime: timestamp }]);
  const second = await service.importBrowserProfile(request);
  assert.deepEqual(second.history, { status: "completed", discovered: 3, imported: 0, skippedExisting: 1, skippedInvalid: 2, failed: 0 });
  assert.equal(history.search().length, 2);
  assert.deepEqual(fs.readdirSync(directory).filter(name => name.startsWith("minicode-browser-import-")), []);
});

test("rejects undiscovered paths and returns unsupported_encrypted_storage gracefully for cookies and passwords", async t => {
  const { service, request } = fixture(t);
  await assert.rejects(service.importBrowserProfile({ ...request, profilePath: path.join(os.tmpdir(), "unselected-profile") }), /no longer importable/);
  await assert.rejects(service.importBrowserProfile({ ...request, importHistory: false }), /Select at least one/);
  await assert.rejects(service.importBrowserProfile({ ...request, importHistory: false, importExtensions: true }), /allowUnverifiedExtensions/);
  const encryptedResult = await service.importBrowserProfile({
    ...request,
    importHistory: false,
    importCookies: true,
    importPasswords: true,
    cookieDomainAllowlist: ["Example.com"],
  });
  assert.equal(encryptedResult.cookies.status, "unsupported_encrypted_storage");
  assert.deepEqual(encryptedResult.cookies.allowlist, ["example.com"]);
  assert.equal(encryptedResult.cookies.imported, 0);
  assert.equal(encryptedResult.passwords.status, "unsupported_encrypted_storage");
  assert.equal(encryptedResult.passwords.imported, 0);
  assert.deepEqual(history.search(), []);
});

test("persists imported bookmarks to disk atomically, enforces managed import policy, and exposes bookmark IPC", async t => {
  const bookmarks = require("../../browser-bookmarks");
  const { createBrowserProfileImporter: makeImporter, isExternalBrowserImportAllowed } = require("../../browser-profile-import");
  const { directory, rootPath, profilePath, request } = fixture(t);
  const bookmarksPath = path.join(directory, "browser-bookmarks.json");
  bookmarks.init(bookmarksPath);
  fs.writeFileSync(path.join(profilePath, "Bookmarks"), JSON.stringify({
    roots: {
      bookmark_bar: {
        type: "folder",
        name: "Bookmarks Bar",
        children: [
          { type: "url", name: "MiniCode Docs", url: "https://docs.example.com/guide" },
          { type: "url", name: "Blocked Scheme", url: "javascript:alert(1)" },
          {
            type: "folder",
            name: "Work",
            children: [
              { type: "url", name: "Repo", url: "https://github.com/example/repo" },
            ],
          },
        ],
      },
    },
  }));
  let allowed = true;
  const service = makeImporter({ history, bookmarks, rootPath, temporaryRoot: directory, isImportAllowed: () => allowed });
  const first = await service.importBrowserProfile({
    ...request,
    importHistory: false,
    importBookmarks: true,
    importPasswords: true,
  });
  assert.equal(first.bookmarks.status, "completed");
  assert.equal(first.bookmarks.discovered, 2);
  assert.equal(first.bookmarks.imported, 2);
  assert.equal(first.passwords.status, "unsupported_encrypted_storage");
  assert.equal(fs.existsSync(bookmarksPath), true);

  // Cold restart reload from disk
  bookmarks.init(bookmarksPath);
  const loaded = bookmarks.list();
  assert.equal(loaded.length, 2);
  assert.ok(loaded.some(b => b.url === "https://docs.example.com/guide" && b.folder === "Bookmarks Bar"));
  assert.ok(loaded.some(b => b.url === "https://github.com/example/repo" && b.folder === "Bookmarks Bar/Work"));

  // Re-importing deduplicates
  const second = await service.importBrowserProfile({ ...request, importHistory: false, importBookmarks: true });
  assert.equal(second.bookmarks.imported, 0);
  assert.equal(second.bookmarks.skippedExisting, 2);

  // Managed policy blocks list & import
  allowed = false;
  assert.equal(service.isImportAllowed(), false);
  assert.deepEqual(service.listImportableBrowserProfiles(), []);
  await assert.rejects(service.importBrowserProfile({ ...request, importHistory: false, importBookmarks: true }), /disabled by policy/);
  allowed = true;

  // Managed policy helper checks managed-settings.json and env
  const managedDir = path.join(directory, "managed");
  fs.mkdirSync(managedDir, { recursive: true });
  assert.equal(isExternalBrowserImportAllowed({ env: {}, managedSettingsDir: managedDir }), true);
  fs.writeFileSync(path.join(managedDir, "managed-settings.json"), JSON.stringify({ allowBrowserProfileImport: false }));
  assert.equal(isExternalBrowserImportAllowed({ env: {}, managedSettingsDir: managedDir }), false);

  // IPC exposure for bookmarks & import policy
  const handlers = new Map();
  const mainFrame = {};
  const contents = { mainFrame };
  const window = { webContents: contents, isDestroyed: () => false };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console, __dirname: desktopRoot, Buffer, URL, setTimeout, clearTimeout,
    require(name) { return name === "electron" ? { ipcMain: { on() {}, handle(channel, handler) { handlers.set(channel, handler); } } } : requireDesktop(name); },
  });
  moduleBox.exports.init({
    browserProfileImport: service,
    browserHistory: history,
    browserBookmarks: bookmarks,
    getWindowForSender: sender => sender === contents ? window : null,
    getWindowRecord: () => ({ windowInstanceId: "owned-bookmark-window" }),
  });
  moduleBox.exports.registerIpcHandlers();
  const event = { sender: contents, senderFrame: mainFrame };
  assert.equal(handlers.get("minicode:browserProfileImport:isAllowed")(event), true);
  assert.equal(handlers.get("minicode:browser:bookmarks")(event, { text: "MiniCode" }).length, 1);
  const added = handlers.get("minicode:browser:addBookmark")(event, { url: "https://added.example.com", title: "Added" });
  assert.equal(added.title, "Added");
  assert.equal(handlers.get("minicode:browser:bookmarks")(event).length, 3);
  assert.equal(handlers.get("minicode:browser:removeBookmarks")(event, [added.id]), true);
  assert.equal(handlers.get("minicode:browser:bookmarks")(event).length, 2);
});

test("owned native IPC reaches persisted history and blocks a foreign frame", async t => {
  const { addVisit, service, request } = fixture(t);
  addVisit(1, "https://import.example/", "IPC import", Date.now());
  const handlers = new Map();
  const mainFrame = {};
  const contents = { mainFrame };
  const window = { webContents: contents, isDestroyed: () => false };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), { module: moduleBox, process, console,
    require(name) { return name === "electron" ? { ipcMain: { on() {}, handle(channel, handler) { handlers.set(channel, handler); } } } : requireDesktop(name); },
  });
  moduleBox.exports.init({ browserProfileImport: service, browserHistory: history, getWindowForSender: sender => sender === contents ? window : null,
    getWindowRecord: () => ({ windowInstanceId: "owned-import-window" }) });
  moduleBox.exports.registerIpcHandlers();
  const event = { sender: contents, senderFrame: mainFrame };
  assert.equal((await handlers.get("minicode:browserProfileImport:list")(event))[0].profilePath, request.profilePath);
  const result = await handlers.get("minicode:browserProfileImport:import")(event, request);
  assert.equal(result.history.imported, 1);
  assert.equal(handlers.get("minicode:browser:history")(event, { text: "IPC import" })[0].source, "other");
  assert.throws(() => handlers.get("minicode:browserProfileImport:import")({ sender: contents, senderFrame: {} }, request), { code: "ERR_UNTRUSTED_IPC_SENDER" });
});

test("browser profile importer enforces chromeHistoryApprovalMode disabled gate without blocking bookmarks", async t => {
  const { directory, rootPath, profilePath, addVisit, request } = fixture(t);
  addVisit(1, "https://blocked-chrome.example/", "Blocked Chrome Visit", Date.now());
  fs.writeFileSync(path.join(profilePath, "Bookmarks"), JSON.stringify({
    roots: {
      bookmark_bar: {
        type: "folder",
        children: [{ type: "url", name: "MiniCode", url: "https://minicode.example/" }],
      },
    },
  }));
  const bookmarks = require("../../browser-bookmarks");
  bookmarks.init(path.join(directory, "browser-bookmarks-gated.json"));
  const gatedHistory = require("../../browser-history");
  gatedHistory.init(path.join(directory, "browser-history-gated.json"));
  const importer = createBrowserProfileImporter({
    history: gatedHistory,
    bookmarks,
    rootPath,
    temporaryRoot: directory,
    getChromeHistoryDecision: () => "deny",
  });

  // History-only import fails closed when chromeHistoryApprovalMode is disabled
  await assert.rejects(
    () => importer.importBrowserProfile({ ...request, importHistory: true }),
    /External browser history access is disabled/,
  );
  assert.equal(gatedHistory.search({ text: "" }).length, 0);

  // Combined import skips history cleanly with reason chrome_history_disabled while still importing bookmarks
  const combined = await importer.importBrowserProfile({ ...request, importHistory: true, importBookmarks: true });
  assert.equal(combined.history.status, "skipped");
  assert.equal(combined.history.reason, "chrome_history_disabled");
  assert.equal(combined.bookmarks.status, "completed");
  assert.equal(combined.bookmarks.imported, 1);
  assert.equal(gatedHistory.search({ text: "" }).length, 0);
});

test("BROWSER-02 & W9FDR-08: preload exposes browserImport.importData alongside browserProfileImport wired to real IPC handlers", () => {
  const preloadSource = fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8");
  assert.match(preloadSource, /browserImport:\s*\{[\s\S]*importData:\s*\(request\)\s*=>\s*ipcRenderer\.invoke\("minicode:browserProfileImport:import",\s*request\)/);
  assert.match(preloadSource, /isAllowed:\s*\(\)\s*=>\s*ipcRenderer\.invoke\("minicode:browserProfileImport:isAllowed"\)/);
  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  assert.match(mainSource, /createBrowserProfileImporter\(\{[\s\S]*bookmarks:\s*browserBookmarks[\s\S]*isImportAllowed:/);
});

test("DESK-002: official in_app_browser requirements key allow_external_browser_settings_import blocks discovery and import", async t => {
  const { isExternalBrowserImportAllowed } = require("../../browser-profile-import");
  const { directory, rootPath, request } = fixture(t);
  const reqFile = path.join(directory, "requirements.toml");

  // Official TOML section deny
  fs.writeFileSync(reqFile, "[in_app_browser]\nallow_external_browser_settings_import = false\n", "utf8");
  assert.equal(isExternalBrowserImportAllowed({ env: { MINICODE_REQUIREMENTS_FILE: reqFile } }), false);

  // Official TOML dotted key deny
  fs.writeFileSync(reqFile, "in_app_browser.allow_external_browser_settings_import = false # managed deny\n", "utf8");
  assert.equal(isExternalBrowserImportAllowed({ env: { MINICODE_REQUIREMENTS_FILE: reqFile } }), false);

  // Official TOML inline table deny
  fs.writeFileSync(reqFile, "in_app_browser = { allow_external_browser_settings_import = false }\n", "utf8");
  assert.equal(isExternalBrowserImportAllowed({ env: { MINICODE_REQUIREMENTS_FILE: reqFile } }), false);

  // Official TOML explicit allow
  fs.writeFileSync(reqFile, "[in_app_browser]\nallow_external_browser_settings_import = true\n", "utf8");
  assert.equal(isExternalBrowserImportAllowed({ env: { MINICODE_REQUIREMENTS_FILE: reqFile } }), true);

  // Official camelCase requirements object / managed-settings.json deny
  assert.equal(isExternalBrowserImportAllowed({ env: {}, requirements: { inAppBrowser: { allowExternalBrowserSettingsImport: false } } }), false);
  assert.equal(isExternalBrowserImportAllowed({ env: {}, preferences: { inAppBrowser: { allowExternalBrowserSettingsImport: false } } }), false);
  const managedDir = path.join(directory, "managed-official");
  fs.mkdirSync(managedDir, { recursive: true });
  fs.writeFileSync(
    path.join(managedDir, "managed-settings.json"),
    JSON.stringify({ requirements: { inAppBrowser: { allowExternalBrowserSettingsImport: false } } }),
  );
  assert.equal(isExternalBrowserImportAllowed({ env: {}, managedSettingsDir: managedDir }), false);

  // End-to-end importer guard with official TOML deny
  fs.writeFileSync(reqFile, "[in_app_browser]\nallow_external_browser_settings_import = false\n", "utf8");
  const gatedService = createBrowserProfileImporter({
    history,
    rootPath,
    temporaryRoot: directory,
    isImportAllowed: () => isExternalBrowserImportAllowed({ env: { MINICODE_REQUIREMENTS_FILE: reqFile } }),
  });
  assert.equal(gatedService.isImportAllowed(), false);
  assert.deepEqual(gatedService.listImportableBrowserProfiles(), []);
  await assert.rejects(() => gatedService.importBrowserProfile(request), /disabled by policy/);
});

test("DESK-018: bookmark update and JSON import persist to disk, survive reload, and broadcast over IPC", t => {
  const bookmarks = require("../../browser-bookmarks");
  const { directory, service } = fixture(t);
  const bookmarksPath = path.join(directory, "desk018-bookmarks.json");
  bookmarks.init(bookmarksPath);
  const initial = bookmarks.add({ url: "https://audit.example/", title: "Old title", folder: "old-folder" });

  const handlers = new Map();
  const broadcasts = [];
  const mainFrame = {};
  const contents = {
    mainFrame,
    send(channel, payload) {
      broadcasts.push({ channel, payload });
    },
  };
  const win = { webContents: contents, isDestroyed: () => false };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console, __dirname: desktopRoot, Buffer, URL, setTimeout, clearTimeout,
    require(name) { return name === "electron" ? { ipcMain: { on() {}, handle(channel, handler) { handlers.set(channel, handler); } } } : requireDesktop(name); },
  });
  moduleBox.exports.init({
    browserProfileImport: service,
    browserHistory: history,
    browserBookmarks: bookmarks,
    getWindowForSender: sender => sender === contents ? win : null,
    getWindowRecord: () => ({ windowInstanceId: "desk018-win" }),
    getMainWindows: () => [win],
  });
  moduleBox.exports.registerIpcHandlers();
  const event = { sender: contents, senderFrame: mainFrame };

  // Edit bookmark title & folder through IPC
  const updated = handlers.get("minicode:browser:updateBookmark")(event, initial.id, {
    title: "Updated title",
    folder: "renamed-folder",
  });
  assert.equal(updated.id, initial.id);
  assert.equal(updated.title, "Updated title");
  assert.equal(updated.folder, "renamed-folder");
  assert.ok(broadcasts.some(b => b.channel === "minicode:browser:bookmarksChanged"));

  // JSON import through IPC
  const imported = handlers.get("minicode:browser:importBookmarks")(event, [
    { title: "Imported", url: "https://imported.example/", folder: "ImportedFolder" },
    { title: "Invalid", url: "javascript:alert(1)" },
  ]);
  assert.equal(imported.imported, 1);
  assert.equal(imported.skippedInvalid, 1);
  assert.equal(imported.total, 2);

  // Cold reload from disk preserves both edited bookmark and imported JSON bookmark
  bookmarks.init(bookmarksPath);
  const reloaded = handlers.get("minicode:browser:bookmarks")(event);
  assert.equal(reloaded.length, 2);
  const editedAfterReload = reloaded.find(item => item.id === initial.id);
  assert.equal(editedAfterReload.title, "Updated title");
  assert.equal(editedAfterReload.folder, "renamed-folder");
  assert.ok(reloaded.some(item => item.url === "https://imported.example/" && item.folder === "ImportedFolder"));

  // Preload exposes updateBookmark & importBookmarks
  const preloadSource = fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8");
  assert.match(preloadSource, /updateBookmark:.*minicode:browser:updateBookmark/);
  assert.match(preloadSource, /importBookmarks:.*minicode:browser:importBookmarks/);
});
