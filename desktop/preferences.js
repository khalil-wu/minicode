"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { atomicWriteTextSync, readJsonFileWithRecovery } = require("./utils");
const { FILE_OPEN_TARGET_IDS, fileOpenTarget, fileOpenTargets } = require("./open-targets");
const { availableSounds, isNotificationSound } = require("./notification-sounds");
const reasoningEffortOptions = require("./reasoning-effort-options.json");

const DEFAULT_PREFERENCES = Object.freeze({
  fileOpenTarget: "minicode",
  fileOpenTargetPerPath: {},
  preferredViewers: {},
  preferredUrlViewers: {},
  defaultTaskDirectory: path.join(os.homedir(), "Documents", "MiniCode"),
  defaultPermissionMode: "confirm",
  showFullAccess: false,
  showContextWindowUsage: false,
  enabledReasoningEfforts: reasoningEffortOptions.default,
  localeOverride: null,
  terminalShell: process.platform === "win32" ? "powershell" : "system",
  confirmBeforeClose: "keyboardOnly",
  turnCompletionNotifications: "onlyWhenUnfocused",
  permissionNotifications: true,
  questionNotifications: true,
  dotNotifications: true,
  notificationSound: "default",
  autoArchiveAfterDays: 0,
  localHistoryCompression: false,
  showBottomPanel: true,
  defaultWorkspaceFullView: false,
  popoutWindowShortcut: null,
  popoutWindowProjectlessDefault: false,
  petVisibility: "always-visible",
  openAvatarOverlayShortcut: null,
  confettiEnabled: false,
  autoDownloadUpdates: false,
  autoInstallUpdatesWhenIdle: false,
  defaultTerminalLocation: "bottom",
  macMenuBarEnabled: true,
  preventSleepWhileRunning: false,
  composerPlainTextMode: false,
  urlOpenTarget: "external-browser",
  localUrlOpenTarget: "in-app-browser",
  showFullUrl: false,
  annotationScreenshotsMode: "always",
  appshotDestination: "automatic",
  appshotAlwaysSendToMini: false,
  appshotSoundEnabled: true,
  miniQuickChatEnabled: true,
  miniQuickChatHotkey: null,
  screenContextEnabled: true,
  primaryNumberShortcutTarget: "tabs",
  externalBrowserLinkShortcut: "primary",
  dockIconPreference: "app-default",
  useFontSmoothing: true,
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
  defaultPermissionMode: ["confirm", "plan", "auto", "bypass"],
  showFullAccess: [true, false],
  showContextWindowUsage: [true, false],
  localeOverride: [null, "en-US", "zh-CN"],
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
  speechEnabled: [true, false],
  speechProvider: ["", "openai", "anthropic", "custom"],
};
const DICTATION_SERVICE_KEYS = ["speechEnabled", "speechProvider", "speechModel", "speechLanguage", "microphoneId"];
const DICTATION_KEYS = [...DICTATION_SERVICE_KEYS, "dictationDictionary"];
const MCP_DEEP_LINK_SERVER_PREFIX = "mcp-deep-link-server:";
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
  if (!isPlainStringMap(preferences.preferredViewers)) preferences.preferredViewers = {};
  if (!isPlainStringMap(preferences.preferredUrlViewers, key => key.startsWith(MCP_DEEP_LINK_SERVER_PREFIX) && key.length > MCP_DEEP_LINK_SERVER_PREFIX.length)) {
    preferences.preferredUrlViewers = {};
  }
}

function getPreferences() {
  return {
    ...preferences,
    preferredViewers: { ...preferences.preferredViewers },
    preferredUrlViewers: { ...preferences.preferredUrlViewers },
    defaultTaskDirectory: preferences.defaultTaskDirectory ?? defaultTaskDirectory,
    taskDirectoryOverride: preferences.defaultTaskDirectory,
  };
}

function initializeSidebarWidth(legacyWidth) {
  if (preferences.sidebarWidth === undefined && Number.isFinite(legacyWidth) && legacyWidth > 0) {
    const width = Math.max(240, Math.min(legacyWidth, 520));
    try { setPreferences({ sidebarWidth: width }); }
    catch (error) { return { width, error: error.message }; }
  }
  return { width: Number.isFinite(preferences.sidebarWidth) ? Math.max(240, Math.min(preferences.sidebarWidth, 520)) : 340 };
}

function getDictationPreferences() {
  return Object.fromEntries(DICTATION_KEYS.map(key => [key, key === "dictationDictionary" ? [...preferences[key]] : preferences[key]]));
}

function setPreferences(patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (key === "sidebarWidth" && Number.isFinite(value) && value >= 240 && value <= 520) continue;
    if (key === "popoutWindowShortcut" && (value === null || typeof value === "string" && value.trim())) continue;
    if (key === "openAvatarOverlayShortcut" && (value === null || typeof value === "string" && value.trim())) continue;
    if (key === "miniQuickChatHotkey" && (value === null || typeof value === "string")) continue;
    if (key === "defaultTaskDirectory" && (value === null || typeof value === "string" && path.isAbsolute(value))) continue;
    if (key === "notificationSound" && isNotificationSound(value)) continue;
    if (key === "preferredViewers" && isPlainStringMap(value)) continue;
    if (key === "preferredUrlViewers" && isPlainStringMap(value, k => k.startsWith(MCP_DEEP_LINK_SERVER_PREFIX) && k.length > MCP_DEEP_LINK_SERVER_PREFIX.length)) continue;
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

module.exports = { init, getPreferences, initializeSidebarWidth, getDictationPreferences, setPreferences, migrateDictationPreferences, preferredFileOpenTarget, setPreferredFileOpenTarget, fileOpenTarget, fileOpenTargets, terminalShellTargets, resolveTerminalShell, shouldNotify, needsCloseConfirmation, readDesktopFeatureGate, DEFAULT_PREFERENCES };
