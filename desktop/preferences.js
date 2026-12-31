"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { atomicWriteTextSync, readJsonFileWithRecovery } = require("./utils");
const { FILE_OPEN_TARGET_IDS, fileOpenTarget, fileOpenTargets } = require("./open-targets");
const { availableSounds, isNotificationSound } = require("./notification-sounds");
const reasoningEffortOptions = require("./reasoning-effort-options.json");

const DEFAULT_SIDEBAR_WIDTH = 260;
const MIN_SIDEBAR_WIDTH = 240;
const MAX_SIDEBAR_WIDTH = 520;

// Codex 5-group context coexistence exemption matrix (400187.2ef54b8a93.js@1525661).
const SHORTCUT_COEXISTENCE_GROUPS = Object.freeze([
  Object.freeze(["closeTab", "closeWindow"]),
  Object.freeze(["goToLine", "focusBrowserAddressBar", "browserAddress"]),
  Object.freeze(["browser.bookmarkPage", "presentation.duplicateSelection"]),
  Object.freeze(["file.goToDefinition", "navigateForward"]),
  Object.freeze(["composer.toggleDictation", "globalDictationHold", "globalDictationSingleTap"]),
]);

// W11DESK-10: Workspace review & tab commands available in both Cowork and Code modes (not codeOnly).
const UNIVERSAL_WORKSPACE_COMMANDS = Object.freeze([
  "openReviewTab",
  "toggleReviewTab",
  "toggleWorkspaceTabs",
  "focusTab1",
  "focusTab2",
  "focusTab3",
  "focusTab4",
  "focusTab5",
  "focusTab6",
  "focusTab7",
  "focusTab8",
  "focusTab9",
]);

const DEFAULT_PREFERENCES = Object.freeze({
  fileOpenTarget: "minicode",
  startScreen: "last",
  fileOpenTargetPerPath: {},
  preferredViewers: {},
  preferredUrlViewers: {},
  defaultTaskDirectory: path.join(os.homedir(), "Documents", "MiniCode"),
  defaultPermissionMode: "confirm",
  showFullAccess: true,
  showContextWindowUsage: true,
  enabledReasoningEfforts: reasoningEffortOptions.default,
  localeOverride: null,
  terminalShell: process.platform === "win32" ? "powershell" : "system",
  confirmBeforeClose: "never",
  turnCompletionNotifications: "onlyWhenUnfocused",
  permissionNotifications: true,
  questionNotifications: true,
  dotNotifications: true,
  mutedThreadIds: [],
  notificationSound: "default",
  autoArchiveAfterDays: 0,
  localHistoryCompression: false,
  showBottomPanel: true,
  defaultWorkspaceFullView: false,
  popoutWindowShortcut: null,
  popoutWindowProjectlessDefault: false,
  petVisibility: "always-visible",
  openAvatarOverlayShortcut: null,
  shortcutKeymap: {},
  confettiEnabled: false,
  autoDownloadUpdates: false,
  autoInstallUpdatesWhenIdle: false,
  defaultTerminalLocation: "bottom",
  macMenuBarEnabled: true,
  preventSleepWhileRunning: false,
  composerPlainTextMode: false,
  composerSpellCheck: true,
  urlOpenTarget: "external-browser",
  localUrlOpenTarget: "in-app-browser",
  showFullUrl: false,
  annotationScreenshotsMode: "always",
  appshotDestination: "automatic",
  appshotAlwaysSendToMini: false,
  appshotSoundEnabled: true,
  miniQuickChatEnabled: true,
  miniQuickChatHotkey: null,
  realtimeVoiceHotkey: null,
  screenContextEnabled: true,
  primaryNumberShortcutTarget: "tabs",
  externalBrowserLinkShortcut: "primary",
  dockIconPreference: "app-default",
  useFontSmoothing: true,
  usePointerCursors: false,
  highContrast: "system",
  speechEnabled: false,
  speechProvider: "",
  speechModel: "",
  speechLanguage: "",
  microphoneId: "",
  dictationDictionary: [],
  dictationMigratedPartitions: [],
  dictationConfiguredFields: [],
});
const OPTIONS = {
  fileOpenTarget: FILE_OPEN_TARGET_IDS,
  startScreen: ["last", "chat"],
  defaultPermissionMode: ["confirm", "plan", "auto", "bypass"],
  showFullAccess: [true, false],
  showContextWindowUsage: [true, false],
  terminalShell: ["powershell", "pwsh", "cmd", "gitBash", "wsl", "system"],
  confirmBeforeClose: ["never", "keyboardOnly", "always"],
  turnCompletionNotifications: ["never", "onlyWhenUnfocused", "always"],
  permissionNotifications: [true, false],
  questionNotifications: [true, false],
  dotNotifications: [true, false],
  notificationSound: availableSounds(),
  autoArchiveAfterDays: [0, 1, 7, 14, 30, 90],
  localHistoryCompression: [true, false],
  showBottomPanel: [true, false],
  defaultWorkspaceFullView: [true, false],
  popoutWindowProjectlessDefault: [true, false],
  petVisibility: ["always-visible", "on-demand"],
  confettiEnabled: [true, false],
  autoDownloadUpdates: [true, false],
  autoInstallUpdatesWhenIdle: [true, false],
  defaultTerminalLocation: ["bottom", "right"],
  macMenuBarEnabled: [true, false],
  preventSleepWhileRunning: [true, false],
  composerPlainTextMode: [true, false],
  composerSpellCheck: [true, false],
  sendShortcut: ["enter", "cmdIfMultiline", "mod-enter"],
  followUpBehavior: ["queue", "steer"],
  urlOpenTarget: ["in-app-browser", "external-browser"],
  localUrlOpenTarget: ["in-app-browser", "external-browser"],
  showFullUrl: [true, false],
  annotationScreenshotsMode: ["always", "necessary"],
  appshotDestination: ["automatic", "last-chat", "new-chat"],
  appshotAlwaysSendToMini: [true, false],
  appshotSoundEnabled: [true, false],
  miniQuickChatEnabled: [true, false],
  screenContextEnabled: [true, false],
  primaryNumberShortcutTarget: ["tabs", "sidebar"],
  externalBrowserLinkShortcut: ["unassigned", "primary", "alt", "primaryShift"],
  dockIconPreference: ["app-default", "minicode-system"],
  useFontSmoothing: [true, false],
  usePointerCursors: [true, false],
  highContrast: ["system", "on", "off"],
  speechEnabled: [true, false],
  speechProvider: ["", "openai", "anthropic", "custom"],
};
const DICTATION_SERVICE_KEYS = ["speechEnabled", "speechProvider", "speechModel", "speechLanguage", "microphoneId"];
const DICTATION_KEYS = [...DICTATION_SERVICE_KEYS, "dictationDictionary"];
const MCP_DEEP_LINK_SERVER_PREFIX = "mcp-deep-link-server:";
const MCP_PLUGIN_LINKS_PREFIX = "mcp-plugin-links:";

// 49173 JqMS.A stores an independent boolean for a host/plugin pair.
// Standalone MCP servers have no plugin ID and use the host/server identity.
function isPluginLinksKey(key) {
  if (!key.startsWith(MCP_PLUGIN_LINKS_PREFIX)) return false;
  const id = key.slice(MCP_PLUGIN_LINKS_PREFIX.length);
  const valid = value => typeof value === "string" && value.trim().length > 0;
  try {
    const scope = JSON.parse(id);
    if (Array.isArray(scope)) return scope.length === 2 && scope.every(valid) && JSON.stringify(scope) === id;
    return valid(scope?.hostId) && valid(scope.serverName)
      && JSON.stringify({ hostId: scope.hostId, serverName: scope.serverName, projectConfigScope: null }) === id;
  } catch { return false; }
}
const isShortcutKeymap = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const [k, v] of Object.entries(value)) {
    if (typeof k !== "string" || !k.trim()) return false;
    if (v === null || typeof v === "string") continue;
    if (Array.isArray(v) && v.every(item => typeof item === "string")) continue;
    return false;
  }
  return true;
};

function normalizeShortcutChordForConflict(binding, { platform = process.platform } = {}) {
  if (typeof binding !== "string") return "";
  const trimmed = binding.trim();
  if (!trimmed) return "";
  const isMac = platform === "darwin";
  return trimmed
    .split(/\s+/)
    .map((chord) => {
      const parts = chord.split("+").map((p) => p.trim()).filter(Boolean);
      if (parts.length === 0) return "";
      const key = parts.pop();
      const mods = new Set(parts.map((mod) => {
        const lower = mod.toLowerCase();
        if (lower === "ctrl" || lower === "control") return "ctrl";
        if (lower === "mod" || lower === "cmdorctrl" || lower === "commandorcontrol") {
          return isMac ? "mod" : "ctrl";
        }
        if (lower === "cmd" || lower === "command" || lower === "meta") {
          return isMac ? "mod" : "meta";
        }
        if (lower === "option" || lower === "alt") return "alt";
        if (lower === "shift") return "shift";
        return lower;
      }));
      const normKey = key.toLowerCase().replace(/^digit(\d)$/, "$1").replace(/^key([a-z])$/, "$1");
      return [...[...mods].sort(), normKey].join("+");
    })
    .filter(Boolean)
    .join(" ");
}

function canShortcutsCoexist(actionA, actionB, normalizedChord = "") {
  if (!actionA || !actionB || actionA === actionB) return true;
  // Dictation hold and single-tap are mutually exclusive with each other even though both
  // coexist with composer.toggleDictation.
  if (
    (actionA === "globalDictationHold" && actionB === "globalDictationSingleTap")
    || (actionA === "globalDictationSingleTap" && actionB === "globalDictationHold")
  ) {
    return false;
  }
  if (
    normalizedChord === "enter"
    && (
      (actionA === "composer.submit" && actionB === "approval.approve")
      || (actionA === "approval.approve" && actionB === "composer.submit")
    )
  ) {
    return true;
  }
  return SHORTCUT_COEXISTENCE_GROUPS.some((group) => group.includes(actionA) && group.includes(actionB));
}

function assertValidShortcutKeymap(keymap, { platform = process.platform } = {}) {
  if (!keymap || typeof keymap !== "object") return;
  const extract = (raw) => {
    if (typeof raw === "string") return raw.trim() ? [raw.trim()] : [];
    if (Array.isArray(raw)) return raw.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim());
    return [];
  };
  const holdSet = new Set(
    extract(keymap.globalDictationHold)
      .map((chord) => normalizeShortcutChordForConflict(chord, { platform }))
      .filter(Boolean),
  );
  if (holdSet.size === 0) return;
  const toggleChords = extract(keymap.globalDictationSingleTap)
    .map((chord) => normalizeShortcutChordForConflict(chord, { platform }))
    .filter(Boolean);
  if (toggleChords.some((chord) => holdSet.has(chord))) {
    const error = new Error("The hold and single-tap dictation shortcuts must be different.");
    error.code = "shortcut-conflict";
    throw error;
  }
}

function detectShortcutConflicts(keymap = {}, { extraBindings = {}, platform = process.platform } = {}) {
  const combined = { ...keymap, ...extraBindings };
  const ownersByChord = new Map();
  for (const [action, raw] of Object.entries(combined)) {
    const list = Array.isArray(raw) ? raw : (typeof raw === "string" && raw.trim() ? [raw] : []);
    for (const binding of list) {
      const normalized = normalizeShortcutChordForConflict(binding, { platform });
      if (!normalized) continue;
      const owners = ownersByChord.get(normalized) || [];
      if (!owners.includes(action)) owners.push(action);
      ownersByChord.set(normalized, owners);
    }
  }
  const conflicts = [];
  for (const [binding, actions] of ownersByChord.entries()) {
    if (actions.length < 2) continue;
    const conflictingPairs = [];
    for (let i = 0; i < actions.length; i += 1) {
      for (let j = i + 1; j < actions.length; j += 1) {
        if (!canShortcutsCoexist(actions[i], actions[j], binding)) {
          conflictingPairs.push([actions[i], actions[j]]);
        }
      }
    }
    if (conflictingPairs.length > 0) {
      conflicts.push({ binding, actions, pairs: conflictingPairs });
    }
  }
  return conflicts;
}

const isPlainStringMap = (value, keyCheck = null) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const [k, v] of Object.entries(value)) {
    if (typeof k !== "string" || !k.trim() || typeof v !== "string" || !v.trim()) return false;
    if (keyCheck && !keyCheck(k)) return false;
  }
  return true;
};
const isDictationValue = (key, value) => ["speechModel", "speechLanguage", "microphoneId"].includes(key) ? typeof value === "string"
  : key === "dictationDictionary" ? Array.isArray(value) && value.every(entry => typeof entry === "string")
  : OPTIONS[key]?.includes(value);
let preferencesFile = "";
let defaultTaskDirectory = DEFAULT_PREFERENCES.defaultTaskDirectory;
let preferences = { ...DEFAULT_PREFERENCES, defaultTaskDirectory: null };

function init(file, defaults = {}) {
  preferencesFile = file;
  defaultTaskDirectory = defaults.defaultTaskDirectory ?? DEFAULT_PREFERENCES.defaultTaskDirectory;
  const { value: loaded } = readJsonFileWithRecovery(file, {
    fallback: () => ({}),
    validate: parsed => Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed)),
  });
  preferences = { ...DEFAULT_PREFERENCES, ...defaults, defaultTaskDirectory: null, ...loaded };
  // 49173 settings.getEffective falls back per key. A valid JSON document
  // can still contain an obsolete value or a partial custom sound.
  if (!isNotificationSound(preferences.notificationSound)) {
    preferences.notificationSound = DEFAULT_PREFERENCES.notificationSound;
  }
  if (!OPTIONS.annotationScreenshotsMode.includes(preferences.annotationScreenshotsMode)) {
    preferences.annotationScreenshotsMode = DEFAULT_PREFERENCES.annotationScreenshotsMode;
  }
  if (!isPlainStringMap(preferences.preferredViewers)) preferences.preferredViewers = {};
  if (!isPlainStringMap(preferences.preferredUrlViewers, key => key.startsWith(MCP_DEEP_LINK_SERVER_PREFIX) && key.length > MCP_DEEP_LINK_SERVER_PREFIX.length)) {
    preferences.preferredUrlViewers = {};
  }
  for (const key of Object.keys(preferences)) {
    if (isPluginLinksKey(key) && typeof preferences[key] !== "boolean") preferences[key] = false;
  }
  if (!Array.isArray(preferences.mutedThreadIds)) {
    preferences.mutedThreadIds = [];
  } else {
    preferences.mutedThreadIds = [...new Set(preferences.mutedThreadIds.filter(id => typeof id === "string" && id.trim()).map(id => id.trim()))];
  }
  if (!isShortcutKeymap(preferences.shortcutKeymap)) {
    preferences.shortcutKeymap = {};
  }
}

function getPreferences() {
  return {
    ...preferences,
    preferredViewers: { ...preferences.preferredViewers },
    preferredUrlViewers: { ...preferences.preferredUrlViewers },
    mutedThreadIds: [...preferences.mutedThreadIds],
    shortcutKeymap: { ...preferences.shortcutKeymap },
    defaultTaskDirectory: preferences.defaultTaskDirectory ?? defaultTaskDirectory,
    taskDirectoryOverride: preferences.defaultTaskDirectory,
  };
}

function initializeSidebarWidth(legacyWidth) {
  if (preferences.sidebarWidth === undefined && Number.isFinite(legacyWidth) && legacyWidth > 0) {
    const width = Math.max(MIN_SIDEBAR_WIDTH, Math.min(legacyWidth, MAX_SIDEBAR_WIDTH));
    try { setPreferences({ sidebarWidth: width }); }
    catch (error) { return { width, error: error.message }; }
  }
  return { width: Number.isFinite(preferences.sidebarWidth) ? Math.max(MIN_SIDEBAR_WIDTH, Math.min(preferences.sidebarWidth, MAX_SIDEBAR_WIDTH)) : DEFAULT_SIDEBAR_WIDTH };
}

function getMutedThreadIds() {
  return [...preferences.mutedThreadIds];
}

function isThreadMuted(threadId) {
  const id = typeof threadId === "string" ? threadId.trim() : "";
  return Boolean(id && preferences.mutedThreadIds.includes(id));
}

function muteThread(threadId) {
  const id = typeof threadId === "string" ? threadId.trim() : "";
  if (!id) throw new Error("Thread id is required to mute notifications.");
  if (preferences.mutedThreadIds.includes(id)) return getMutedThreadIds();
  setPreferences({ mutedThreadIds: [...preferences.mutedThreadIds, id] });
  return getMutedThreadIds();
}

function unmuteThread(threadId) {
  const id = typeof threadId === "string" ? threadId.trim() : "";
  if (!id) throw new Error("Thread id is required to unmute notifications.");
  if (!preferences.mutedThreadIds.includes(id)) return getMutedThreadIds();
  setPreferences({ mutedThreadIds: preferences.mutedThreadIds.filter(item => item !== id) });
  return getMutedThreadIds();
}

function getShortcutKeymap() {
  return { ...preferences.shortcutKeymap };
}

function updateShortcutKeymap(patch = {}) {
  if (!isShortcutKeymap(patch)) throw new Error("Unsupported desktop preference: shortcutKeymap");
  const next = { ...preferences.shortcutKeymap };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === "") delete next[k];
    else next[k] = Array.isArray(v) ? [...v] : v;
  }
  setPreferences({ shortcutKeymap: next });
  return getShortcutKeymap();
}

function getDictationPreferences() {
  return Object.fromEntries(DICTATION_KEYS.map(key => [key, key === "dictationDictionary" ? [...preferences[key]] : preferences[key]]));
}

function syncLocalHistoryCompressionCache(enabled) {
  if (typeof enabled !== "boolean") return getPreferences();
  if (preferences.localHistoryCompression !== enabled) {
    preferences = { ...preferences, localHistoryCompression: enabled };
  }
  return getPreferences();
}

function setPreferences(patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (key === "localeOverride" && (value === null || typeof value === "string")) continue;
    if (key === "sidebarWidth" && Number.isFinite(value) && value >= MIN_SIDEBAR_WIDTH && value <= MAX_SIDEBAR_WIDTH) continue;
    if (key === "popoutWindowShortcut" && (value === null || typeof value === "string" && value.trim())) continue;
    if (key === "openAvatarOverlayShortcut" && (value === null || typeof value === "string" && value.trim())) continue;
    if (key === "miniQuickChatHotkey" && (value === null || typeof value === "string")) continue;
    if (key === "realtimeVoiceHotkey" && (value === null || typeof value === "string")) continue;
    if (key === "mutedThreadIds" && Array.isArray(value) && value.every(id => typeof id === "string" && id.trim().length > 0)) continue;
    if (key === "shortcutKeymap" && isShortcutKeymap(value)) continue;
    if (key === "defaultTaskDirectory" && (value === null || typeof value === "string" && path.isAbsolute(value))) continue;
    if (key === "notificationSound" && isNotificationSound(value)) continue;
    if (key === "preferredViewers" && isPlainStringMap(value)) continue;
    if (key === "preferredUrlViewers" && isPlainStringMap(value, k => k.startsWith(MCP_DEEP_LINK_SERVER_PREFIX) && k.length > MCP_DEEP_LINK_SERVER_PREFIX.length)) continue;
    if (typeof value === "boolean" && isPluginLinksKey(key)) continue;
    if (key === "enabledReasoningEfforts" && Array.isArray(value)
      && value.every(level => typeof level === "string" && level.length > 0 && level === level.trim().toLowerCase())) continue;
    if (DICTATION_KEYS.includes(key) && isDictationValue(key, value)) continue;
    if (!OPTIONS[key]?.includes(value)) throw new Error(`Unsupported desktop preference: ${key}`);
  }
  const normalizedPatch = { ...patch };
  if (Object.hasOwn(normalizedPatch, "preferredViewers")) {
    normalizedPatch.preferredViewers = { ...normalizedPatch.preferredViewers };
  }
  if (Object.hasOwn(normalizedPatch, "preferredUrlViewers")) {
    normalizedPatch.preferredUrlViewers = { ...normalizedPatch.preferredUrlViewers };
  }
  if (Object.hasOwn(normalizedPatch, "mutedThreadIds")) {
    normalizedPatch.mutedThreadIds = [...new Set(normalizedPatch.mutedThreadIds.map(id => id.trim()).filter(Boolean))];
  }
  if (Object.hasOwn(normalizedPatch, "shortcutKeymap")) {
    assertValidShortcutKeymap(normalizedPatch.shortcutKeymap);
    normalizedPatch.shortcutKeymap = { ...normalizedPatch.shortcutKeymap };
  }
  const next = { ...preferences, ...normalizedPatch,
    dictationConfiguredFields: [...new Set([...preferences.dictationConfiguredFields, ...DICTATION_SERVICE_KEYS.filter(key => Object.hasOwn(patch, key))])] };
  atomicWriteTextSync(preferencesFile, `${JSON.stringify(next, null, 2)}\n`);
  preferences = next;
  return getPreferences();
}

function migrateDictationPreferences(partition, legacy) {
  if (preferences.dictationMigratedPartitions.includes(partition)) return getPreferences();
  if (Object.keys(legacy).length !== DICTATION_KEYS.length || DICTATION_KEYS.some(key => !isDictationValue(key, legacy[key]))) {
    throw new Error("Invalid legacy dictation preferences");
  }
  const next = { ...preferences,
    dictationDictionary: [...new Set([...preferences.dictationDictionary, ...legacy.dictationDictionary])],
    dictationMigratedPartitions: [...preferences.dictationMigratedPartitions, partition],
  };
  if (partition === "local") {
    for (const key of DICTATION_SERVICE_KEYS) {
      if (!preferences.dictationConfiguredFields.includes(key)) next[key] = legacy[key];
    }
  }
  atomicWriteTextSync(preferencesFile, `${JSON.stringify(next, null, 2)}\n`);
  preferences = next;
  return getPreferences();
}

function preferredFileOpenTarget(workspaceRoot) {
  return (workspaceRoot ? preferences.fileOpenTargetPerPath[path.resolve(workspaceRoot)] : undefined) ?? preferences.fileOpenTarget;
}

function setPreferredFileOpenTarget(workspaceRoot, targetId) {
  const next = { ...preferences, fileOpenTarget: targetId,
    fileOpenTargetPerPath: { ...preferences.fileOpenTargetPerPath, [path.resolve(workspaceRoot)]: targetId } };
  atomicWriteTextSync(preferencesFile, `${JSON.stringify(next, null, 2)}\n`);
  preferences = next;
}

function terminalExecutableOnPath(name) {
  if (path.isAbsolute(name)) return fs.existsSync(name) ? name : null;
  const directories = (process.env.Path ?? process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const directory of directories) {
    const executable = path.join(directory.replace(/^"|"$/g, ""), name);
    if (fs.existsSync(executable)) return executable;
  }
  return null;
}

function sourcePowerShell() {
  return terminalExecutableOnPath("pwsh.exe") ?? terminalExecutableOnPath("powershell.exe");
}

function commandPrompt() {
  return terminalExecutableOnPath(process.env.COMSPEC?.trim() || "cmd.exe");
}

function gitBash() {
  const launcher = terminalExecutableOnPath("git-bash.exe");
  if (launcher) return launcher;
  const git = terminalExecutableOnPath("git.exe");
  if (git) {
    const directory = path.dirname(git);
    for (const candidate of [path.join(directory, "bash.exe"), path.join(path.dirname(directory), "bin", "bash.exe")]) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  for (const root of [path.join(localAppData, "Programs"), process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean)) {
    const executable = path.join(root, "Git", "bin", "bash.exe");
    if (fs.existsSync(executable)) return executable;
  }
  return null;
}

function explicitPwsh() {
  // Preserve the previous explicit pwsh selection's installed 7.x command;
  // a PATH pwsh is still the same shell intent, a powershell.exe is not.
  if (process.env.ProgramFiles) {
    const installed = path.join(process.env.ProgramFiles, "PowerShell", "7", "pwsh.exe");
    if (fs.existsSync(installed)) return installed;
  }
  return terminalExecutableOnPath("pwsh.exe");
}

function terminalShellLabel(executable) {
  const name = path.basename(executable).toLowerCase();
  if (["powershell.exe", "pwsh.exe"].includes(name)) return "PowerShell";
  if (name === "cmd.exe") return "Command Prompt";
  if (name === "wsl.exe") return "WSL";
  if (name === "git-bash.exe" || name === "bash.exe" && /[\\/]Git[\\/]/i.test(executable)) return "Git Bash";
  return name.replace(/\.exe$/i, "");
}

function terminalShellTargets() {
  if (process.platform !== "win32") {
    const executable = process.env.SHELL || "bash";
    return [{ id: "system", label: executable, executable, args: [] }];
  }
  const targets = [
    { id: "powershell", label: "PowerShell", executable: sourcePowerShell(), args: [] },
    { id: "cmd", label: "Command Prompt", executable: commandPrompt(), args: [] },
    { id: "gitBash", label: "Git Bash", executable: gitBash(), args: ["--login", "-i"] },
    { id: "wsl", label: "WSL", executable: terminalExecutableOnPath("wsl.exe"), args: [] },
  ].filter(target => target.executable !== null);
  // Source has four ordinary Windows choices. These existing explicit values
  // remain displayable only while selected and backed by their actual shell.
  if (preferences.terminalShell === "pwsh") {
    const executable = explicitPwsh();
    if (executable) targets.push({ id: "pwsh", label: "PowerShell (pwsh)", executable, args: [] });
  }
  if (preferences.terminalShell === "system") {
    const executable = process.env.SHELL ? terminalExecutableOnPath(process.env.SHELL) : commandPrompt();
    if (executable) targets.push({ id: "system", label: terminalShellLabel(executable), executable, args: [] });
  }
  return targets;
}

function resolveUnixShellExecutable(profile) {
  const normalized = String(profile || "").trim().toLowerCase();
  const candidatesByProfile = {
    zsh: ["/bin/zsh", "/usr/bin/zsh", "/opt/homebrew/bin/zsh", "/usr/local/bin/zsh"],
    bash: ["/bin/bash", "/usr/bin/bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash"],
    fish: ["/opt/homebrew/bin/fish", "/usr/local/bin/fish", "/usr/bin/fish", "/bin/fish"],
    sh: ["/bin/sh", "/usr/bin/sh"],
    pwsh: ["/opt/homebrew/bin/pwsh", "/usr/local/bin/pwsh", "/usr/bin/pwsh"],
  };
  const candidates = candidatesByProfile[normalized];
  if (!candidates) return null;
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return { id: normalized, label: normalized, executable: candidate, args: [] };
  }
  const onPath = terminalExecutableOnPath(normalized);
  if (onPath) return { id: normalized, label: normalized, executable: onPath, args: [] };
  return null;
}

function resolveTerminalShell(profileOverride = null) {
  const rawProfile = typeof profileOverride === "string"
    ? profileOverride.trim()
    : (profileOverride && typeof profileOverride === "object"
      ? String(profileOverride.shellProfile || profileOverride.shell || profileOverride.id || "").trim()
      : "");
  const effectiveProfile = rawProfile || null;

  if (effectiveProfile) {
    const lower = effectiveProfile.toLowerCase();
    if (process.platform !== "win32") {
      if (lower === "system" || lower === "default") {
        const fallbackExec = process.env.SHELL || "/bin/bash";
        return { id: "system", label: fallbackExec, executable: fallbackExec, args: [] };
      }
      const unixMatch = resolveUnixShellExecutable(lower);
      if (unixMatch) return unixMatch;
      throw new Error(`The requested terminal shell profile '${effectiveProfile}' is not installed.`);
    }
    const winMap = {
      powershell: () => {
        const executable = sourcePowerShell();
        return executable ? { id: "powershell", label: "PowerShell", executable, args: [] } : null;
      },
      pwsh: () => {
        const executable = explicitPwsh();
        return executable ? { id: "pwsh", label: "PowerShell (pwsh)", executable, args: [] } : null;
      },
      cmd: () => {
        const executable = commandPrompt();
        return executable ? { id: "cmd", label: "Command Prompt", executable, args: [] } : null;
      },
      gitbash: () => {
        const executable = gitBash();
        return executable ? { id: "gitBash", label: "Git Bash", executable, args: ["--login", "-i"] } : null;
      },
      "git-bash": () => {
        const executable = gitBash();
        return executable ? { id: "gitBash", label: "Git Bash", executable, args: ["--login", "-i"] } : null;
      },
      bash: () => {
        const executable = gitBash();
        return executable ? { id: "gitBash", label: "Git Bash", executable, args: ["--login", "-i"] } : null;
      },
      wsl: () => {
        const executable = terminalExecutableOnPath("wsl.exe");
        return executable ? { id: "wsl", label: "WSL", executable, args: [] } : null;
      },
      system: () => {
        const executable = process.env.SHELL ? terminalExecutableOnPath(process.env.SHELL) : commandPrompt();
        return executable ? { id: "system", label: terminalShellLabel(executable), executable, args: [] } : null;
      },
      default: () => {
        const executable = sourcePowerShell() ?? commandPrompt();
        return executable ? { id: "system", label: terminalShellLabel(executable), executable, args: [] } : null;
      },
    };
    const resolver = winMap[lower];
    if (!resolver) {
      throw new Error(`The requested terminal shell profile '${effectiveProfile}' is not installed.`);
    }
    const resolved = resolver();
    if (resolved) return resolved;
    if (lower !== "system" && lower !== "default") {
      throw new Error(`The requested terminal shell profile '${effectiveProfile}' is not installed.`);
    }
  }

  const targets = terminalShellTargets();
  const selected = targets.find(target => target.id === preferences.terminalShell);
  if (selected) return selected;
  if (preferences.terminalShell === "pwsh" || preferences.terminalShell === "system") {
    throw new Error("The selected terminal shell is no longer installed.");
  }
  // Source Kqe explicitly resolves a vanished ordinary choice to the real
  // PowerShell command, then Command Prompt; it does not rewrite the setting.
  const defaultTarget = targets.find(target => target.id === "powershell") ?? targets.find(target => target.id === "cmd");
  if (!defaultTarget) throw new Error("No installed terminal shell is available.");
  return defaultTarget;
}

function shouldNotify(kind, focused) {
  if (kind === "permission") return preferences.permissionNotifications;
  if (kind === "question") return preferences.questionNotifications;
  if (kind === "dot") return preferences.dotNotifications;
  if (kind !== "completion") throw new Error("Desktop notification kind is required.");
  return preferences.turnCompletionNotifications === "always"
    || preferences.turnCompletionNotifications === "onlyWhenUnfocused" && !focused;
}

function needsCloseConfirmation(source) {
  return preferences.confirmBeforeClose === "always"
    || preferences.confirmBeforeClose === "keyboardOnly" && source === "keyboard";
}

function readDesktopFeatureGate(gate, { preferencesSnapshot = getPreferences(), env = process.env } = {}) {
  if (gate !== "1532120159") return false;
  const disabledFlag = String(env?.MINICODE_DISABLE_MINI_QUICK_CHAT ?? "").trim().toLowerCase();
  if (disabledFlag === "1" || disabledFlag === "true") return false;
  const enabledFlag = String(env?.MINICODE_ENABLE_MINI_QUICK_CHAT ?? "").trim().toLowerCase();
  if (enabledFlag === "0" || enabledFlag === "false") return false;
  if (enabledFlag === "1" || enabledFlag === "true") return true;
  return preferencesSnapshot?.miniQuickChatEnabled === true;
}

module.exports = {
  init,
  getPreferences,
  initializeSidebarWidth,
  getDictationPreferences,
  setPreferences,
  syncLocalHistoryCompressionCache,
  migrateDictationPreferences,
  preferredFileOpenTarget,
  setPreferredFileOpenTarget,
  fileOpenTarget,
  fileOpenTargets,
  terminalShellTargets,
  resolveTerminalShell,
  shouldNotify,
  needsCloseConfirmation,
  readDesktopFeatureGate,
  getMutedThreadIds,
  isThreadMuted,
  muteThread,
  unmuteThread,
  getShortcutKeymap,
  updateShortcutKeymap,
  canShortcutsCoexist,
  detectShortcutConflicts,
  SHORTCUT_COEXISTENCE_GROUPS,
  UNIVERSAL_WORKSPACE_COMMANDS,
  DEFAULT_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  DEFAULT_PREFERENCES,
};
