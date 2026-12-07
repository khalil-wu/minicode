"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const preferences = require("./preferences");
const history = require("./browser-history");
const security = require("./security");
const ptyManager = require("./pty-manager");

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-preferences-test-"));
  const file = path.join(directory, "preferences.json");
  preferences.init(file, { defaultTaskDirectory: path.join(directory, "tasks") });
  return { directory, file };
}

test("Dock, font smoothing and composer spell check preserve committed defaults, restart values and rejected writes", (t) => {
  const { directory, file } = fixture();
  t.after(() => fs.rmSync(directory, { recursive: true }));
  assert.equal(preferences.getPreferences().dockIconPreference, "app-default");
  assert.equal(preferences.getPreferences().useFontSmoothing, true);
  assert.equal(preferences.getPreferences().composerSpellCheck, true);
  preferences.setPreferences({ dockIconPreference: "minicode-system", useFontSmoothing: false, composerSpellCheck: false, showBottomPanel: false });
  preferences.init(file);
  assert.equal(preferences.getPreferences().dockIconPreference, "minicode-system");
  assert.equal(preferences.getPreferences().useFontSmoothing, false);
  assert.equal(preferences.getPreferences().composerSpellCheck, false);
  assert.equal(preferences.getPreferences().showBottomPanel, false);
  const before = fs.readFileSync(file, "utf8");
  for (const patch of [{ dockIconPreference: "space-system" }, { dockIconPreference: "codex-dark" }, { useFontSmoothing: "true" }, { composerSpellCheck: "true" }]) {
    assert.throws(() => preferences.setPreferences(patch), /Unsupported desktop preference/);
  }
  assert.equal(fs.readFileSync(file, "utf8"), before);
  t.mock.method(fs, "renameSync", () => { throw new Error("Actual appearance preference disk error"); });
  assert.throws(() => preferences.setPreferences({ dockIconPreference: "app-default", useFontSmoothing: true, composerSpellCheck: true }), /Actual appearance preference disk error/);
  assert.equal(preferences.getPreferences().dockIconPreference, "minicode-system");
  assert.equal(preferences.getPreferences().useFontSmoothing, false);
  assert.equal(preferences.getPreferences().composerSpellCheck, false);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("reasoning effort visibility follows Source defaults and persists without changing model settings", () => {
  const { file } = fixture();
  assert.deepEqual(preferences.getPreferences().enabledReasoningEfforts, ["low", "medium", "high", "xhigh", "ultra", "persistent"]);
  preferences.setPreferences({ defaultPermissionMode: "confirm", enabledReasoningEfforts: ["low", "medium", "high", "xhigh", "max"] });
  preferences.init(file);
  assert.deepEqual(preferences.getPreferences().enabledReasoningEfforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(preferences.getPreferences().defaultPermissionMode, "confirm");
  assert.equal("reasoning_effort_levels" in JSON.parse(fs.readFileSync(file, "utf8")), false);
});

test("pointer cursors use a boolean desktop preference that survives restart and is not published on rejected writes", (t) => {
  const { directory, file } = fixture();
  t.after(() => fs.rmSync(directory, { recursive: true }));
  assert.equal(preferences.getPreferences().usePointerCursors, false);
  preferences.setPreferences({ usePointerCursors: true, composerSpellCheck: false });
  preferences.init(file);
  assert.equal(preferences.getPreferences().usePointerCursors, true);
  assert.equal(preferences.getPreferences().composerSpellCheck, false);
  const before = fs.readFileSync(file, "utf8");
  for (const invalid of ["true", 1, null, {}]) {
    assert.throws(() => preferences.setPreferences({ usePointerCursors: invalid }), /Unsupported desktop preference: usePointerCursors/);
  }
  assert.equal(fs.readFileSync(file, "utf8"), before);
  t.mock.method(fs, "renameSync", () => { throw new Error("Actual pointer preference disk error"); });
  assert.throws(() => preferences.setPreferences({ usePointerCursors: false }), /Actual pointer preference disk error/);
  assert.equal(preferences.getPreferences().usePointerCursors, true);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("Source nullable string locale owner persists all 66 choices, aliases and null without publishing rejected writes", (t) => {
  const { directory, file } = fixture();
  t.after(() => fs.rmSync(directory, { recursive: true }));
  assert.equal(preferences.getPreferences().localeOverride, null);
  const locales = ["en-US", ...require("../frontend/src.v2/i18n/source-locales.json").map(entry => entry.locale)];
  assert.equal(locales.length, 66);
  for (const localeOverride of [...locales, "en_GB", "zh-Hant-HK", "", null]) {
    preferences.setPreferences({ localeOverride });
    preferences.init(file);
    assert.equal(preferences.getPreferences().localeOverride, localeOverride);
  }
  preferences.setPreferences({ localeOverride: "ja-JP" });
  const before = fs.readFileSync(file, "utf8");
  for (const invalid of [true, 1, {}, []]) {
    assert.throws(() => preferences.setPreferences({ localeOverride: invalid }), /Unsupported desktop preference: localeOverride/);
  }
  assert.equal(fs.readFileSync(file, "utf8"), before);
  t.mock.method(fs, "renameSync", () => { throw new Error("Actual locale preference disk error"); });
  assert.throws(() => preferences.setPreferences({ localeOverride: "fr-FR" }), /Actual locale preference disk error/);
  assert.equal(preferences.getPreferences().localeOverride, "ja-JP");
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("all actual reasoning visibility levels survive restart and none is rejected before durable publication", () => {
  const { file } = fixture();
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent", "focused"];
  preferences.setPreferences({ enabledReasoningEfforts: levels, defaultPermissionMode: "confirm", defaultTerminalLocation: "right" });
  preferences.init(file);
  assert.deepEqual(preferences.getPreferences().enabledReasoningEfforts, levels);
  assert.equal(preferences.getPreferences().defaultPermissionMode, "confirm");
  assert.equal(preferences.getPreferences().defaultTerminalLocation, "right");
  const before = fs.readFileSync(file, "utf8");
  for (const invalid of ["", " high", "HIGH", null, 42, {}]) {
    assert.throws(() => preferences.setPreferences({ enabledReasoningEfforts: [invalid, "high"], defaultPermissionMode: "bypass" }), /Unsupported desktop preference: enabledReasoningEfforts/);
  }
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.deepEqual(preferences.getPreferences().enabledReasoningEfforts, levels);
  assert.equal(preferences.getPreferences().defaultPermissionMode, "confirm");
});

test("Source General view, Popout and Toys defaults are off and durable without changing authored legacy preferences", () => {
  const { file } = fixture();
  const initial = preferences.getPreferences();
  assert.equal(initial.defaultWorkspaceFullView, false); assert.equal(initial.popoutWindowShortcut, null);
  assert.equal(initial.popoutWindowProjectlessDefault, false); assert.equal(initial.confettiEnabled, false);
  assert.equal(initial.macMenuBarEnabled, true); assert.equal(initial.preventSleepWhileRunning, false);
  preferences.setPreferences({ defaultTerminalLocation: "right", defaultPermissionMode: "plan", defaultWorkspaceFullView: true,
    popoutWindowShortcut: "CommandOrControl+Alt+P", popoutWindowProjectlessDefault: true, confettiEnabled: true,
    macMenuBarEnabled: false, preventSleepWhileRunning: true });
  preferences.init(file);
  const saved = preferences.getPreferences();
  assert.equal(saved.defaultTerminalLocation, "right"); assert.equal(saved.defaultPermissionMode, "plan");
  assert.equal(saved.defaultWorkspaceFullView, true); assert.equal(saved.popoutWindowShortcut, "CommandOrControl+Alt+P");
  assert.equal(saved.popoutWindowProjectlessDefault, true); assert.equal(saved.confettiEnabled, true);
  assert.equal(saved.macMenuBarEnabled, false); assert.equal(saved.preventSleepWhileRunning, true);
});

test("persisted preferences drive close and typed notification policy after restart", () => {
  const { file } = fixture();
  preferences.setPreferences({ localeOverride: "en-US", confirmBeforeClose: "always", turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: true, showContextWindowUsage: true, showBottomPanel: false });
  preferences.init(file);
  assert.equal(preferences.getPreferences().localeOverride, "en-US");
  assert.equal(preferences.getPreferences().showContextWindowUsage, true);
  assert.equal(preferences.getPreferences().showBottomPanel, false);
  assert.equal(preferences.needsCloseConfirmation("button"), true);
  assert.equal(preferences.needsCloseConfirmation("native"), true);
  assert.equal(preferences.shouldNotify("completion", false), false);
  assert.equal(preferences.shouldNotify("permission", false), false);
  assert.equal(preferences.shouldNotify("question", true), true);
  preferences.setPreferences({ confirmBeforeClose: "keyboardOnly", turnCompletionNotifications: "onlyWhenUnfocused" });
  assert.equal(preferences.needsCloseConfirmation("button"), false);
  assert.equal(preferences.needsCloseConfirmation("native"), false);
  assert.equal(preferences.needsCloseConfirmation("keyboard"), true);
  assert.equal(preferences.shouldNotify("completion", true), false);
  assert.equal(preferences.shouldNotify("completion", false), true);
});

test("projectless chats follow the runtime default until a directory is explicitly selected", () => {
  const { directory, file } = fixture();
  assert.equal(preferences.getPreferences().defaultTaskDirectory, path.join(directory, "tasks"));
  assert.equal(preferences.getPreferences().taskDirectoryOverride, null);
  preferences.setPreferences({ showBottomPanel: false });
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.defaultTaskDirectory, null);
  assert.equal("taskDirectoryOverride" in saved, false);
  const nextDefault = path.join(directory, "new-runtime-default");
  preferences.init(file, { defaultTaskDirectory: nextDefault });
  assert.equal(preferences.getPreferences().defaultTaskDirectory, nextDefault);
  assert.equal(preferences.getPreferences().taskDirectoryOverride, null);
  assert.equal(preferences.getPreferences().showBottomPanel, false);
});

test("projectless Reset clears only the override and preserves legacy paths, files and other preferences", () => {
  const { directory, file } = fixture();
  const original = path.join(directory, "original-task-folder");
  fs.mkdirSync(original);
  const content = path.join(original, "unsaved-work.txt");
  fs.writeFileSync(content, "Keep task data and draft content");
  const legacy = JSON.stringify({ defaultTaskDirectory: original, localeOverride: "en-US", showBottomPanel: false });
  fs.writeFileSync(file, legacy);
  const dynamicDefault = path.join(directory, "runtime-default");
  preferences.init(file, { defaultTaskDirectory: dynamicDefault });
  assert.equal(fs.readFileSync(file, "utf8"), legacy);
  assert.equal(preferences.getPreferences().taskDirectoryOverride, original);
  assert.equal(preferences.getPreferences().defaultTaskDirectory, original);
  preferences.setPreferences({ defaultTaskDirectory: dynamicDefault });
  assert.equal(preferences.getPreferences().taskDirectoryOverride, dynamicDefault);
  const reset = preferences.setPreferences({ defaultTaskDirectory: null });
  assert.equal(reset.defaultTaskDirectory, dynamicDefault);
  assert.equal(reset.taskDirectoryOverride, null);
  assert.equal(fs.existsSync(dynamicDefault), false);
  const nextDefault = path.join(directory, "runtime-default-after-restart");
  preferences.init(file, { defaultTaskDirectory: nextDefault });
  assert.equal(preferences.getPreferences().defaultTaskDirectory, nextDefault);
  assert.equal(preferences.getPreferences().taskDirectoryOverride, null);
  assert.equal(preferences.getPreferences().localeOverride, "en-US");
  assert.equal(preferences.getPreferences().showBottomPanel, false);
  assert.equal(fs.readFileSync(content, "utf8"), "Keep task data and draft content");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).defaultTaskDirectory, null);
});

test("preference publication follows the durable write and rejects undeclared settings", (t) => {
  const { file } = fixture();
  preferences.setPreferences({ showFullUrl: false });
  const before = fs.readFileSync(file, "utf8");
  t.mock.method(fs, "renameSync", () => { throw new Error("preference disk failure"); });
  assert.throws(() => preferences.setPreferences({ showFullUrl: true }), /preference disk failure/);
  assert.equal(preferences.getPreferences().showFullUrl, false);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.throws(() => preferences.setPreferences({ showFullUrl: "yes" }), /Unsupported/);
  assert.throws(() => preferences.setPreferences({ unknownPreference: true }), /Unsupported/);
});

test("owned preference IPC broadcasts saved values and rejects a foreign frame", async () => {
  fixture();
  const handlers = new Map();
  const broadcasts = [];
  const mainFrame = {};
  const webContents = { mainFrame, send: (channel, value) => broadcasts.push({ channel, value }) };
  const window = { webContents, isDestroyed: () => false };
  let nativeMenus = 0;
  const moduleValue = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "ipc-handlers.js"), "utf8"), { module: moduleValue, process, console,
    require(name) { return name === "electron" ? { app: { getLocale: () => "zh-CN" }, ipcMain: { on() {}, handle(channel, callback) { handlers.set(channel, callback); } } } : require(name); },
  });
  moduleValue.exports.init({ desktopPreferences: { ...preferences, fileOpenTargets: () => [] }, getMainWindows: () => [window], getPreferenceWindows: () => [window], getWindowForSender: sender => sender === webContents ? window : null,
    getWindowRecord: () => ({ windowInstanceId: "owned-profile" }), onLocaleChanged: () => { nativeMenus++; } });
  moduleValue.exports.registerIpcHandlers();
  const set = handlers.get("minicode:preferences:set");
  const result = await set({ sender: webContents, senderFrame: mainFrame }, { localeOverride: "en-US", showFullAccess: false });
  assert.equal(result.localeOverride, "en-US");
  assert.equal(result.showFullAccess, false);
  assert.equal(nativeMenus, 1);
  assert.equal(broadcasts[0].channel, "minicode:preferences:changed");
  assert.equal(broadcasts[0].value.showFullAccess, false);
  assert.throws(() => set({ sender: webContents, senderFrame: {} }, { showFullUrl: true }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  assert.equal(preferences.getPreferences().showFullUrl, false);
});

test("live preference reads and writes finish independently of a shared fresh application discovery", async () => {
  fixture();
  const handlers = new Map(), broadcasts = [];
  const webContents = { mainFrame: {}, send: (channel, payload) => broadcasts.push({ channel, payload }) };
  const window = { webContents, isDestroyed: () => false };
  let discoveries = 0, icons = 0, complete, fail;
  const moduleValue = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "ipc-handlers.js"), "utf8"), { module: moduleValue, process, console,
    require(name) { return name === "electron" ? {
      app: { getLocale: () => "zh-CN", getFileIcon: async () => { icons++; return { isEmpty: () => false, toDataURL: () => "data:image/png;base64,actual-icon" }; } },
      ipcMain: { on() {}, handle: (channel, handler) => handlers.set(channel, handler) },
    } : require(name); },
  });
  moduleValue.exports.init({ desktopPreferences: { ...preferences,
    fileOpenTargets: () => { discoveries++; return new Promise((resolve, reject) => { complete = resolve; fail = reject; }); },
    terminalShellTargets: () => [{ id: preferences.getPreferences().terminalShell, label: "Selected shell" }],
  }, getMainWindows: () => [window], getPreferenceWindows: () => [window], getWindowForSender: sender => sender === webContents ? window : null,
  getWindowRecord: () => ({ windowInstanceId: "preference-discovery-owner" }) });
  moduleValue.exports.registerIpcHandlers();
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const get = handlers.get("minicode:preferences:get");
  const set = handlers.get("minicode:preferences:set");
  const getTargets = handlers.get("minicode:preferences:getTargets");
  const first = getTargets(event), second = getTargets(event);
  assert.equal(discoveries, 1);
  const before = await get(event);
  const saved = await set(event, { showBottomPanel: false, terminalShell: "cmd" });
  assert.equal(before.showBottomPanel, true);
  assert.equal(saved.showBottomPanel, false);
  assert.equal(broadcasts[0].payload, saved);
  assert.equal("fileOpenTargets" in saved, false);
  assert.equal("terminalShellTargets" in saved, false);
  assert.equal(icons, 0);
  complete([{ id: "cursor", label: "Cursor", kind: "editor", executable: "private-native-path", iconPath: "fixture.exe" }]);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.equal(icons, 1);
  assert.equal(a.fileOpenTargets[0].icon, "data:image/png;base64,actual-icon");
  assert.equal("executable" in a.fileOpenTargets[0], false);
  assert.equal("iconPath" in a.fileOpenTargets[0], false);
  assert.equal(a.terminalShellTargets[0].id, "cmd");
  assert.throws(() => getTargets({ sender: webContents, senderFrame: {} }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  const failed = getTargets(event);
  assert.equal(discoveries, 2);
  fail(new Error("Actual discovery error"));
  await assert.rejects(failed, /Actual discovery error/);
  const refreshed = getTargets(event);
  assert.equal(discoveries, 3);
  complete([]);
  assert.equal((await refreshed).fileOpenTargets.length, 0);
  assert.equal(icons, 1);
});

test("native projectless Change, cancel and Reset publish effective paths to every window through the existing IPC", async () => {
  const { directory, file } = fixture();
  const selected = path.join(directory, "selected-folder");
  fs.mkdirSync(selected);
  fs.writeFileSync(path.join(selected, "keep.txt"), "original task data");
  const handlers = new Map();
  const broadcasts = [[], []];
  const mainFrame = {};
  const windows = broadcasts.map(messages => ({ isDestroyed: () => false,
    webContents: { mainFrame, send: (channel, value) => messages.push({ channel, value }) } }));
  const event = { sender: windows[0].webContents, senderFrame: mainFrame };
  let canceled = false;
  const chooserPaths = [];
  const moduleValue = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "ipc-handlers.js"), "utf8"), { module: moduleValue, process, console,
    require(name) { return name === "electron" ? {
      app: { getLocale: () => "zh-CN" },
      ipcMain: { on() {}, handle(channel, callback) { handlers.set(channel, callback); } },
      dialog: { async showOpenDialog(_window, options) { chooserPaths.push(options.defaultPath); return { canceled, filePaths: [selected] }; } },
    } : require(name); },
  });
  moduleValue.exports.init({ desktopPreferences: { ...preferences, fileOpenTargets: () => [], terminalShellTargets: () => [] },
    getMainWindows: () => windows, getPreferenceWindows: () => windows, getWindowForSender: sender => windows.find(window => window.webContents === sender),
    getWindowRecord: () => ({ windowInstanceId: "projectless-owner" }) });
  moduleValue.exports.registerIpcHandlers();
  const get = handlers.get("minicode:preferences:get");
  const choose = handlers.get("minicode:preferences:chooseTaskDirectory");
  const set = handlers.get("minicode:preferences:set");
  assert.equal((await get(event)).taskDirectoryOverride, null);
  const chosen = await choose(event);
  assert.equal(chosen.defaultTaskDirectory, fs.realpathSync(selected));
  assert.equal(chosen.taskDirectoryOverride, fs.realpathSync(selected));
  assert.equal(chooserPaths[0], path.join(directory, "tasks"));
  const saved = fs.readFileSync(file, "utf8");
  canceled = true;
  assert.equal(await choose(event), null);
  assert.equal(fs.readFileSync(file, "utf8"), saved);
  assert.equal(chooserPaths[1], fs.realpathSync(selected));
  assert.equal(broadcasts.every(messages => messages.length === 1), true);
  const reset = await set(event, { defaultTaskDirectory: null });
  assert.equal(reset.defaultTaskDirectory, path.join(directory, "tasks"));
  assert.equal(reset.taskDirectoryOverride, null);
  for (const messages of broadcasts) {
    assert.deepEqual(messages.map(message => message.channel), ["minicode:preferences:changed", "minicode:preferences:changed"]);
    assert.equal(messages[1].value.defaultTaskDirectory, reset.defaultTaskDirectory);
    assert.equal(messages[1].value.taskDirectoryOverride, null);
  }
  preferences.init(file, { defaultTaskDirectory: path.join(directory, "changed-runtime-default") });
  assert.equal((await get(event)).defaultTaskDirectory, path.join(directory, "changed-runtime-default"));
  assert.equal(fs.readFileSync(path.join(selected, "keep.txt"), "utf8"), "original task data");
});

function shellFixture(envPatch = {}, platform = "win32") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-shell-settings-test-"));
  const bin = path.join(directory, "path-bin");
  fs.mkdirSync(bin);
  const env = { Path: bin, LOCALAPPDATA: path.join(directory, "local"), ProgramFiles: path.join(directory, "programs"),
    "ProgramFiles(x86)": path.join(directory, "programs-x86"), ...envPatch };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "preferences.js"), "utf8"), {
    module: moduleBox, process: { platform, env }, console,
    require(name) { return name === "./open-targets" ? { FILE_OPEN_TARGET_IDS: ["minicode", "system"], fileOpenTargets: () => [] } : require(name); },
  });
  const prefs = moduleBox.exports;
  const file = path.join(directory, "preferences.json");
  prefs.init(file, { defaultTaskDirectory: path.join(directory, "tasks") });
  const install = (relative) => {
    const executable = path.join(directory, relative);
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, "fixture executable");
    return executable;
  };
  return { directory, bin, env, prefs, file, install };
}

const plain = (value) => JSON.parse(JSON.stringify(value));

test("Source PowerShell discovers PATH pwsh before powershell and publishes only actual ordinary shells", () => {
  const { prefs, env, install, directory } = shellFixture();
  const old = install("path-bin/powershell.exe");
  const modern = install("later-bin/pwsh.exe");
  const cmd = install("path-bin/cmd.exe");
  env.Path = [path.join(directory, "path-bin"), path.join(directory, "later-bin")].join(path.delimiter);
  assert.deepEqual(plain(prefs.terminalShellTargets()), [
    { id: "powershell", label: "PowerShell", executable: modern, args: [] },
    { id: "cmd", label: "Command Prompt", executable: cmd, args: [] },
  ]);
  assert.equal(prefs.resolveTerminalShell().executable, modern);
  fs.unlinkSync(modern);
  assert.equal(prefs.resolveTerminalShell().executable, old);
  fs.unlinkSync(old);
  assert.deepEqual(plain(prefs.terminalShellTargets()).map(target => target.id), ["cmd"]);
  assert.equal(prefs.resolveTerminalShell().executable, cmd);
  fs.unlinkSync(cmd);
  assert.deepEqual(plain(prefs.terminalShellTargets()), []);
  assert.throws(() => prefs.resolveTerminalShell(), /No installed terminal shell/);
});

test("Command Prompt uses trimmed COMSPEC and the actual PATH cmd when COMSPEC is empty", () => {
  const { prefs, env, install } = shellFixture();
  const cmd = install("path-bin/cmd.exe");
  const configured = install("custom/cmd.exe");
  env.COMSPEC = `   ${configured}   `;
  prefs.setPreferences({ terminalShell: "cmd" });
  assert.equal(prefs.resolveTerminalShell().executable, configured);
  env.COMSPEC = "  ";
  assert.equal(prefs.resolveTerminalShell().executable, cmd);
  env.COMSPEC = path.join(path.dirname(configured), "not-installed.exe");
  assert.equal(prefs.terminalShellTargets().some(target => target.id === "cmd"), false);
});

test("Source Git Bash follows launcher, git-neighbour and installation-root discovery order", () => {
  const { prefs, env, directory, install } = shellFixture();
  const launcher = install("path-bin/git-bash.exe");
  install("Git/cmd/git.exe");
  const beside = install("Git/cmd/bash.exe");
  const parentBin = install("Git/bin/bash.exe");
  const local = install("local/Programs/Git/bin/bash.exe");
  const machine = install("programs/Git/bin/bash.exe");
  const x86 = install("programs-x86/Git/bin/bash.exe");
  env.Path = [path.join(directory, "path-bin"), path.join(directory, "Git", "cmd")].join(path.delimiter);
  const target = () => prefs.terminalShellTargets().find(target => target.id === "gitBash");
  assert.deepEqual(plain(target()), { id: "gitBash", label: "Git Bash", executable: launcher, args: ["--login", "-i"] });
  fs.unlinkSync(launcher);
  assert.equal(target().executable, beside);
  fs.unlinkSync(beside);
  assert.equal(target().executable, parentBin);
  fs.unlinkSync(parentBin);
  assert.equal(target().executable, local);
  fs.unlinkSync(local);
  assert.equal(target().executable, machine);
  fs.unlinkSync(machine);
  assert.equal(target().executable, x86);
  fs.unlinkSync(x86);
  assert.equal(target(), undefined);
});

test("integrated WSL requires a real PATH wsl executable and no distro or Windows Terminal probe", () => {
  const { prefs, install } = shellFixture();
  install("local/Microsoft/WindowsApps/wsl.exe");
  assert.equal(prefs.terminalShellTargets().some(target => target.id === "wsl"), false);
  const executable = install("path-bin/wsl.exe");
  assert.deepEqual(plain(prefs.terminalShellTargets().find(target => target.id === "wsl")),
    { id: "wsl", label: "WSL", executable, args: [] });
  fs.unlinkSync(executable);
  assert.equal(prefs.terminalShellTargets().some(target => target.id === "wsl"), false);
});

test("explicit pwsh survives cold preferences and cannot downgrade when its executable disappears", () => {
  const { prefs, env, file, install } = shellFixture();
  const old = install("path-bin/powershell.exe");
  const installedPwsh = install("programs/PowerShell/7/pwsh.exe");
  const pathPwsh = install("path-bin/pwsh.exe");
  assert.equal(prefs.terminalShellTargets().some(target => target.id === "pwsh"), false);
  assert.equal(prefs.resolveTerminalShell().executable, pathPwsh);
  prefs.setPreferences({ terminalShell: "pwsh" });
  prefs.init(file);
  assert.equal(prefs.getPreferences().terminalShell, "pwsh");
  assert.equal(prefs.resolveTerminalShell().executable, installedPwsh);
  fs.unlinkSync(installedPwsh);
  assert.equal(prefs.resolveTerminalShell().executable, pathPwsh);
  fs.unlinkSync(pathPwsh);
  assert.throws(() => prefs.resolveTerminalShell(), /selected terminal shell is no longer installed/);
  assert.equal(prefs.getPreferences().terminalShell, "pwsh");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).terminalShell, "pwsh");
  assert.equal(prefs.terminalShellTargets().find(target => target.id === "powershell").executable, old);
  assert.equal(prefs.terminalShellTargets().some(target => target.id === "pwsh"), false);
  assert.ok(env.ProgramFiles);
});

test("saved system shell retains the actual OS shell after restart without changing agent driver settings", () => {
  const { prefs, env, file, install } = shellFixture();
  const cmd = install("path-bin/cmd.exe");
  const custom = install("custom/custom-shell.exe");
  prefs.setPreferences({ terminalShell: "system" });
  prefs.init(file);
  assert.equal(prefs.resolveTerminalShell().executable, cmd);
  env.SHELL = custom;
  assert.equal(prefs.resolveTerminalShell().executable, custom);
  assert.deepEqual(plain(prefs.resolveTerminalShell().args), []);
  assert.equal(prefs.getPreferences().terminalShell, "system");
  assert.equal(Object.keys(prefs.getPreferences()).some(key => /agent.*environment|wsl.*driver/i.test(key)), false);
  const unix = shellFixture({ SHELL: "/bin/zsh" }, "darwin");
  unix.prefs.setPreferences({ terminalShell: "system" });
  unix.prefs.init(unix.file);
  assert.deepEqual(plain(unix.prefs.resolveTerminalShell()), { id: "system", label: "/bin/zsh", executable: "/bin/zsh", args: [] });
});

test("Source vanished ordinary choices resolve a real default without changing the saved choice", () => {
  const { prefs, file, install } = shellFixture();
  const ps = install("path-bin/powershell.exe");
  install("path-bin/cmd.exe");
  prefs.setPreferences({ terminalShell: "wsl" });
  prefs.init(file);
  assert.equal(prefs.resolveTerminalShell().executable, ps);
  assert.equal(prefs.getPreferences().terminalShell, "wsl");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).terminalShell, "wsl");
  assert.equal(prefs.terminalShellTargets().some(target => target.id === "wsl"), false);
});

test("browser history retains real visits, sources, titles, and selected removals after restart", () => {
  const { directory } = fixture();
  const file = path.join(directory, "history.json");
  history.init(file);
  const one = history.recordVisit("https://one.example/path", "Old title", "agent");
  const two = history.recordVisit("https://two.example/", "Other page", "other");
  history.updateTitle(one, "Actual page title");
  history.init(file);
  assert.equal(history.search({ source: "agent", text: "actual" })[0].id, one);
  assert.equal(history.search({ source: "other" })[0].id, two);
  history.remove([one]);
  assert.deepEqual(history.search().map(visit => visit.id), [two]);
  history.clear();
  history.init(file);
  assert.deepEqual(history.search(), []);
});

test("history removal deletes the selected URL on its local calendar day across visit sources", (t) => {
  const { directory } = fixture();
  const file = path.join(directory, "history.json");
  history.init(file);
  const day = new Date(2026, 9, 13, 12).getTime();
  let timestamp = day;
  t.mock.method(Date, "now", () => timestamp);
  const selected = history.recordVisit("https://same.example/page", "First visit", "agent");
  timestamp += 60000;
  history.recordVisit("https://same.example/page", "Reopened visit", "other");
  timestamp = day - 86400000;
  const previousDay = history.recordVisit("https://same.example/page", "Previous day", "other");
  timestamp = day;
  const anotherUrl = history.recordVisit("https://another.example/page", "Another page", "agent");
  history.init(file);
  history.remove([selected]);
  history.init(file);
  assert.deepEqual(history.search().map((visit) => visit.id), [anotherUrl, previousDay]);
});

test("native selection preserves backend-minted roots and restores only the exact task directory", () => {
  const { directory } = fixture();
  const first = path.join(directory, "first");
  const task = path.join(directory, "base", "date", "task");
  const picked = path.join(directory, "picked");
  fs.mkdirSync(first); fs.mkdirSync(task, { recursive: true }); fs.mkdirSync(picked);
  const ledger = path.join(directory, "trusted_workspaces.json");
  fs.writeFileSync(ledger, JSON.stringify({ version: 1, roots: [first] }));
  security.init({ initialRoots: [first], trustedRootsFile: ledger });
  fs.writeFileSync(ledger, JSON.stringify({ version: 1, roots: [first, task] }));
  security.rememberTrustedWorkspaceRoot(picked);
  assert.equal(JSON.parse(fs.readFileSync(ledger, "utf8")).roots.includes(fs.realpathSync(task)), true);
  assert.equal(security.restoreTrustedWorkspaceRoot(task), fs.realpathSync(task));
  assert.equal(security.restoreTrustedWorkspaceRoot(path.join(directory, "base")), "");
  assert.equal(security.isWithinTrustedWorkspace(path.join(directory, "base", "another-task")), false);
});

test("the selected shell is actually passed to native spawn rather than only changing a label", () => {
  const { file } = fixture();
  const expectedId = process.platform === "win32" ? "cmd" : "system";
  preferences.setPreferences({ terminalShell: expectedId });
  preferences.init(file);
  let spawned;
  let exit;
  ptyManager.init({ pty: { spawn: (shell, args) => { spawned = { shell, args }; return { pid: 0, process: shell, write() {}, resize() {}, kill() {}, onData() {}, onExit(callback) { exit = callback; } }; } },
    sanitizedPtyEnv: () => ({}), assertTrustedPath: value => value, getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }) });
  const result = ptyManager.spawnSession(process.cwd(), "shell-owner", "test-window");
  assert.equal(spawned.shell, preferences.terminalShellTargets().find(target => target.id === expectedId).executable);
  assert.deepEqual(spawned.args, []);
  exit({ exitCode: 0 });
  ptyManager.acknowledgeExitedSession(result.session_id, "shell-owner", "test-window");
});


test("composer behavior preferences preserve legacy absence and publish only durable validated values", (t) => {
  const { directory, file } = fixture();
  t.after(() => fs.rmSync(directory, { recursive: true }));
  assert.equal(preferences.getPreferences().sendShortcut, undefined);
  assert.equal(preferences.getPreferences().followUpBehavior, undefined);
  preferences.setPreferences({ showBottomPanel: false });
  preferences.init(file);
  assert.equal(preferences.getPreferences().sendShortcut, undefined);
  assert.equal(preferences.getPreferences().followUpBehavior, undefined);
  preferences.setPreferences({ sendShortcut: "cmdIfMultiline", followUpBehavior: "steer" });
  preferences.init(file);
  assert.equal(preferences.getPreferences().sendShortcut, "cmdIfMultiline");
  assert.equal(preferences.getPreferences().followUpBehavior, "steer");
  assert.equal(preferences.getPreferences().showBottomPanel, false);
  const before = fs.readFileSync(file, "utf8");
  for (const patch of [{ sendShortcut: "invalid" }, { followUpBehavior: "interrupt" }])
    assert.throws(() => preferences.setPreferences(patch), /Unsupported desktop preference/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  t.mock.method(fs, "renameSync", () => { throw new Error("Composer preference disk error"); });
  assert.throws(() => preferences.setPreferences({ sendShortcut: "mod-enter", followUpBehavior: "queue" }), /Composer preference disk error/);
  assert.equal(preferences.getPreferences().sendShortcut, "cmdIfMultiline");
  assert.equal(preferences.getPreferences().followUpBehavior, "steer");
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("miniQuickChatEnabled preference and readDesktopFeatureGate unlock QuickChat without hardcoding false", (t) => {
  const { directory, file } = fixture();
  t.after(() => fs.rmSync(directory, { recursive: true }));
  assert.equal(preferences.getPreferences().miniQuickChatEnabled, true);
  assert.equal(preferences.readDesktopFeatureGate("1532120159", { env: {} }), true);
  assert.equal(preferences.readDesktopFeatureGate("unknown-gate", { env: {} }), false);
  assert.equal(preferences.readDesktopFeatureGate("1532120159", { env: { MINICODE_DISABLE_MINI_QUICK_CHAT: "1" } }), false);
  preferences.setPreferences({ miniQuickChatEnabled: false });
  preferences.init(file);
  assert.equal(preferences.getPreferences().miniQuickChatEnabled, false);
  assert.equal(preferences.readDesktopFeatureGate("1532120159", { env: {} }), false);
  assert.equal(preferences.readDesktopFeatureGate("1532120159", { env: { MINICODE_ENABLE_MINI_QUICK_CHAT: "1" } }), true);
});

test("corrupt browser-history, browser-bookmarks, and preferences JSON files are quarantined and recovered without crashing startup", (t) => {
  const bookmarks = require("./browser-bookmarks");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-corrupt-json-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const historyFile = path.join(directory, "browser-history.json");
  const bookmarksFile = path.join(directory, "browser-bookmarks.json");
  const prefsFile = path.join(directory, "desktop-preferences.json");
  fs.writeFileSync(historyFile, "{not valid json", "utf8");
  fs.writeFileSync(bookmarksFile, '{"wrongRoot":true}', "utf8");
  fs.writeFileSync(prefsFile, "[1,2,3]", "utf8");

  const logs = [];
  assert.doesNotThrow(() => history.init(historyFile, { logger: msg => logs.push(msg) }));
  assert.deepEqual(history.search(), []);
  assert.doesNotThrow(() => bookmarks.init(bookmarksFile, { logger: msg => logs.push(msg) }));
  assert.deepEqual(bookmarks.list(), []);
  assert.doesNotThrow(() => preferences.init(prefsFile, { defaultTaskDirectory: path.join(directory, "tasks") }));
  assert.equal(preferences.getPreferences().defaultPermissionMode, "confirm");

  const entries = fs.readdirSync(directory);
  assert.ok(entries.some(name => name.startsWith("browser-history.json.corrupt-")));
  assert.ok(entries.some(name => name.startsWith("browser-bookmarks.json.corrupt-")));
  assert.ok(entries.some(name => name.startsWith("desktop-preferences.json.corrupt-")));
  assert.ok(logs.some(line => line.includes("recovered corrupt JSON file")));
});

test("Full access visibility defaults to true and preserves explicit false without changing permission mode", (t) => {
  const { directory, file } = fixture();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.equal(preferences.getPreferences().showFullAccess, true);
  assert.equal(preferences.getPreferences().defaultPermissionMode, "confirm");
  preferences.setPreferences({ showFullAccess: false, defaultPermissionMode: "plan" });
  preferences.init(file, { defaultTaskDirectory: path.join(directory, "tasks") });
  assert.equal(preferences.getPreferences().showFullAccess, false);
  assert.equal(preferences.getPreferences().defaultPermissionMode, "plan");
  preferences.setPreferences({ showFullAccess: true });
  preferences.init(file, { defaultTaskDirectory: path.join(directory, "tasks") });
  assert.equal(preferences.getPreferences().showFullAccess, true);
  assert.equal(preferences.getPreferences().defaultPermissionMode, "plan");
  const before = fs.readFileSync(file, "utf8");
  t.mock.method(fs, "renameSync", () => { throw new Error("Actual Full access visibility disk error"); });
  assert.throws(() => preferences.setPreferences({ showFullAccess: false }), /Actual Full access visibility disk error/);
  assert.equal(preferences.getPreferences().showFullAccess, true);
  assert.equal(preferences.getPreferences().defaultPermissionMode, "plan");
  assert.equal(fs.readFileSync(file, "utf8"), before);
  preferences.init(file, { defaultTaskDirectory: path.join(directory, "tasks") });
  assert.equal(preferences.getPreferences().showFullAccess, true);
  assert.equal(preferences.getPreferences().defaultPermissionMode, "plan");
});

test("legacy preferences without Full access visibility receive the source default while preserving stored permissions", (t) => {
  const { directory, file } = fixture();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(file, JSON.stringify({ defaultPermissionMode: "auto", localeOverride: "fr-FR" }));
  const before = fs.readFileSync(file, "utf8");
  preferences.init(file, { defaultTaskDirectory: path.join(directory, "tasks") });
  assert.equal(preferences.getPreferences().showFullAccess, true);
  assert.equal(preferences.getPreferences().defaultPermissionMode, "auto");
  assert.equal(preferences.getPreferences().localeOverride, "fr-FR");
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("SKL-06 & TERMINAL-08: reasoning-effort-options uses canonical none (not off) and resolveTerminalShell honors explicit shellProfile overrides across platforms", () => {
  const reasoningOptions = require("./reasoning-effort-options.json");
  assert.equal(reasoningOptions.levels.includes("none"), true, "reasoning-effort-options must include canonical 'none'");
  assert.equal(reasoningOptions.levels.includes("off"), false, "reasoning-effort-options must not contain legacy 'off'");

  const darwinFixture = shellFixture({ SHELL: "/bin/zsh", PATH: "/bin:/usr/bin" }, "darwin");
  try {
    const defaultShell = darwinFixture.prefs.resolveTerminalShell();
    assert.ok(defaultShell.executable);
    const shProfile = darwinFixture.prefs.resolveTerminalShell("sh");
    assert.equal(shProfile.id, "sh");
    assert.equal(path.basename(shProfile.executable), "sh");
    // W10DW6-06: Unix must reject unknown/uninstalled explicit shell profiles instead of silently falling back to $SHELL
    assert.throws(() => darwinFixture.prefs.resolveTerminalShell("nonexistent-shell-profile"), /is not installed/);
  } finally {
    fs.rmSync(darwinFixture.directory, { recursive: true, force: true });
  }
});
