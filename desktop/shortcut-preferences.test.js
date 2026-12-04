"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const preferences = require("./preferences");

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
