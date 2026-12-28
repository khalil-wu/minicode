"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const preferences = require("../../preferences");

test("shortcut navigation and four modifier choices are durable without changing other preferences", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-shortcut-preferences-"));
  const file = path.join(directory, "preferences.json");
  preferences.init(file);
  assert.equal(preferences.getPreferences().primaryNumberShortcutTarget, "tabs");
  assert.equal(preferences.getPreferences().externalBrowserLinkShortcut, "primary");
  preferences.setPreferences({ primaryNumberShortcutTarget: "sidebar", notificationSound: "none" });
  for (const shortcut of ["unassigned", "primary", "alt", "primaryShift"]) {
    preferences.setPreferences({ externalBrowserLinkShortcut: shortcut });
    preferences.init(file);
    assert.equal(preferences.getPreferences().externalBrowserLinkShortcut, shortcut);
    assert.equal(preferences.getPreferences().primaryNumberShortcutTarget, "sidebar");
    assert.equal(preferences.getPreferences().notificationSound, "none");
  }
  assert.throws(() => preferences.setPreferences({ externalBrowserLinkShortcut: "ctrlAlt" }), /Unsupported desktop preference/);
});

test("W11DESK-16: unified shortcut conflict detection enforces Codex 5-group coexistence exemption matrix and persists shortcutKeymap", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-shortcut-matrix-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "preferences.json");
  preferences.init(file);

  // All 5 Codex coexistence groups are exempted from conflicts
  assert.equal(preferences.SHORTCUT_COEXISTENCE_GROUPS.length, 5);
  assert.equal(preferences.canShortcutsCoexist("closeTab", "closeWindow"), true);
  assert.equal(preferences.canShortcutsCoexist("goToLine", "focusBrowserAddressBar"), true);
  assert.equal(preferences.canShortcutsCoexist("goToLine", "browserAddress"), true);
  assert.equal(preferences.canShortcutsCoexist("browser.bookmarkPage", "presentation.duplicateSelection"), true);
  assert.equal(preferences.canShortcutsCoexist("file.goToDefinition", "navigateForward"), true);
  assert.equal(preferences.canShortcutsCoexist("composer.toggleDictation", "globalDictationHold"), true);
  assert.equal(preferences.canShortcutsCoexist("composer.toggleDictation", "globalDictationSingleTap"), true);

  // Hold vs single-tap dictation still conflict with each other
  assert.equal(preferences.canShortcutsCoexist("globalDictationHold", "globalDictationSingleTap"), false);
  // Unrelated commands conflict
  assert.equal(preferences.canShortcutsCoexist("goToLine", "newConversation"), false);

  const exemptedConflicts = preferences.detectShortcutConflicts({
    goToLine: "Mod+L",
    focusBrowserAddressBar: "CommandOrControl+L",
    closeTab: "Mod+W",
    closeWindow: "Cmd+W",
    "browser.bookmarkPage": "Mod+D",
    "presentation.duplicateSelection": "Mod+D",
    "file.goToDefinition": "Alt+Right",
    navigateForward: "Option+Right",
    "composer.toggleDictation": "Alt+Space",
    globalDictationHold: "Option+Space",
  });
  assert.deepEqual(exemptedConflicts, []);

  const realConflicts = preferences.detectShortcutConflicts({
    goToLine: "Mod+L",
    newConversation: "CommandOrControl+L",
    globalDictationHold: "Alt+Space",
    globalDictationSingleTap: "Option+Space",
  });
  assert.equal(realConflicts.length, 2);
  assert.ok(realConflicts.some((c) => c.actions.includes("goToLine") && c.actions.includes("newConversation")));
  assert.ok(realConflicts.some((c) => c.actions.includes("globalDictationHold") && c.actions.includes("globalDictationSingleTap")));

  // Persist unified shortcutKeymap including goToLine & globalDictationHold
  preferences.updateShortcutKeymap({ goToLine: "Mod+L", globalDictationHold: "Fn" });
  preferences.init(file);
  assert.deepEqual(preferences.getShortcutKeymap(), { goToLine: "Mod+L", globalDictationHold: "Fn" });
});

test("W10DW7-07: preferences rejects conflicting hold/single-tap dictation bindings, detects non-macOS Mod/Ctrl conflicts, and IPC rolls back shortcutKeymap on sync failure", async (t) => {
  const vm = require("node:vm");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-shortcut-rollback-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "preferences.json");
  preferences.init(file);
  preferences.setPreferences({ shortcutKeymap: { goToLine: "Mod+L", globalDictationHold: "Alt+H" } });

  // 1) Direct preferences write rejects identical globalDictationHold & globalDictationSingleTap
  assert.throws(
    () => preferences.setPreferences({ shortcutKeymap: { globalDictationHold: "Alt+Space", globalDictationSingleTap: "Option+Space" } }),
    (err) => err.code === "shortcut-conflict",
  );
  assert.throws(
    () => preferences.updateShortcutKeymap({ globalDictationSingleTap: "Option+H" }),
    (err) => err.code === "shortcut-conflict",
  );
  assert.deepEqual(preferences.getShortcutKeymap(), { goToLine: "Mod+L", globalDictationHold: "Alt+H" });

  // 2) Non-macOS platform treats CmdOrCtrl+K and Ctrl+K as colliding
  const winConflicts = preferences.detectShortcutConflicts(
    { goToLine: "CmdOrCtrl+K", newConversation: "Ctrl+K" },
    { platform: "win32" },
  );
  assert.equal(winConflicts.length, 1);

  // 3) minicode:preferences:set atomically rolls back shortcutKeymap when dictationHotkeys.syncFromKeymap throws
  const handlers = new Map();
  const mainFrame = { url: "file:///minicode/index.html" };
  const wc = { mainFrame, getURL: () => mainFrame.url, send() {} };
  const fakeWin = { webContents: wc, isDestroyed: () => false };
  const ipcBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: ipcBox,
    exports: ipcBox.exports,
    __dirname: desktopRoot,
    __filename: path.join(desktopRoot, "ipc-handlers.js"),
    process,
    console,
    Buffer,
    URL,
    require: (name) => (name === "electron"
      ? { app: { getLocale: () => "en-US", getPath: () => directory }, ipcMain: { on() {}, handle: (ch, fn) => handlers.set(ch, fn) }, dialog: {}, shell: {}, Menu: {}, nativeImage: {} }
      : requireDesktop(name)),
  });
  ipcBox.exports.init({
    desktopPreferences: preferences,
    getWindowForSender: () => fakeWin,
    getMainWindows: () => [fakeWin],
    getPreferenceWindows: () => [fakeWin],
    getWindowRecord: () => ({ windowInstanceId: "shortcut-win" }),
    dictationHotkeys: {
      syncFromKeymap: async () => {
        const err = new Error("Allow Input Monitoring before enabling shortcut.");
        err.code = "permissions-required";
        throw err;
      },
    },
  });
  ipcBox.exports.registerIpcHandlers();
  const ev = { sender: wc, senderFrame: mainFrame };
  await assert.rejects(
    handlers.get("minicode:preferences:set")(ev, { shortcutKeymap: { globalDictationHold: "Alt+X" } }),
    (err) => err.code === "permissions-required",
  );
  assert.deepEqual(
    preferences.getShortcutKeymap(),
    { goToLine: "Mod+L", globalDictationHold: "Alt+H" },
    "failed dictationHotkeys.syncFromKeymap must roll back persisted shortcutKeymap",
  );
});
