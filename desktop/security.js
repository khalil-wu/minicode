"use strict";

const fs = require("node:fs");
const path = require("node:path");
const writeFileAtomic = require("write-file-atomic");

const { normalizeWithTrailingSeparator, isSamePath } = require("./utils");
const { worktreeTrustRoot } = require("./worktree-trust");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let trustedWorkspaceRoots = new Set();
let approvedWorkspaceRoots = new Set();
let inheritedWorktreeRoots = new Set();
let appReadOnlyRoots = new Set();
let userOutputRoots = new Set();
let appendDesktopLog = () => {};
let trustedRootsFile = "";

const SAFE_USER_OUTPUT_EXTENSIONS = new Set([
  ".7z", ".aac", ".avif", ".bmp", ".csv", ".doc", ".docx", ".epub",
  ".flac", ".gif", ".ico", ".jpeg", ".jpg", ".json", ".m4a", ".md",
  ".mov", ".mp3", ".mp4", ".odp", ".ods", ".odt", ".ogg", ".pdf",
  ".png", ".ppt", ".pptx", ".rtf", ".tar", ".tif", ".tiff",
  ".tsv", ".txt", ".wav", ".webm", ".webp", ".xlsx", ".xls", ".xml",
  ".yaml", ".yml", ".zip",
]);

function canonicalizeRootSet(roots) {
  const result = new Set();
  for (const root of roots || []) {
    const canonical = tryCanonicalizePath(root);
    if (canonical && isSafeWorkspacePath(canonical)) result.add(canonical);
  }
  return result;
}

function init({ initialRoots, readOnlyRoots, userOutputRoots: outputRoots, logger, trustedRootsFile: rootsFile }) {
  trustedWorkspaceRoots = canonicalizeRootSet(initialRoots);
  inheritedWorktreeRoots = new Set();
  trustedRootsFile = typeof rootsFile === "string" ? rootsFile : "";
  approvedWorkspaceRoots = readApprovedWorkspaceRoots();
  appReadOnlyRoots = canonicalizeRootSet(readOnlyRoots);
  userOutputRoots = canonicalizeRootSet(outputRoots);
  if (typeof logger === "function") {
    appendDesktopLog = logger;
  }
}

function getTrustedWorkspaceRoots() {
  return new Set([...trustedWorkspaceRoots, ...currentWorktreeRoots()]);
}

function currentWorktreeRoots() {
  if (!inheritedWorktreeRoots.size) return [];
  const approved = readApprovedWorkspaceRoots();
  return [...inheritedWorktreeRoots].filter(root => {
    const primary = worktreeTrustRoot(root);
    return primary && isWithinRootSet(primary, approved);
  });
}

// ---------------------------------------------------------------------------
// Safe workspace path validation
// ---------------------------------------------------------------------------

function systemProtectedPrefixes(environment = process.env) {
  const prefixes = new Set([
    "c:/windows", "c:/program files", "c:/program files (x86)",
    "c:/programdata", "c:/recovery", "c:/system volume information",
  ]);
  const windowsRoots = [
    environment.SystemRoot,
    environment.windir,
    environment.ProgramFiles,
    environment["ProgramFiles(x86)"],
    environment.ProgramW6432,
    environment.ProgramData,
  ];
  for (const rawPath of windowsRoots) {
    if (typeof rawPath !== "string" || !rawPath.trim()) continue;
    const normalized = rawPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (/^[a-z]:\//.test(normalized)) prefixes.add(normalized);
  }
  const systemDrive = String(environment.SystemDrive || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (/^[a-z]:$/.test(systemDrive)) {
    prefixes.add(`${systemDrive}/recovery`);
    prefixes.add(`${systemDrive}/system volume information`);
  }
  return prefixes;
}

function isSafeWorkspacePath(resolved) {
  const normalized = resolved.replace(/\\/g, "/");
  if (/^[A-Za-z]:\/?$/.test(normalized) || normalized === "/") return false;
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length < 2) return false;
  const systemPrefixes = [
    "/etc", "/usr", "/bin", "/sbin", "/boot", "/sys", "/proc", "/dev",
    "/var/run", "/var/log", "/root",
  ];
  const lower = normalized.toLowerCase();
  for (const prefix of [...systemPrefixes, ...systemProtectedPrefixes()]) {
    if (lower === prefix || lower.startsWith(prefix + "/")) return false;
  }
  return true;
}

function canonicalizePath(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
    const suffix = [];
    let cursor = resolved;
    while (!fs.existsSync(cursor)) {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      suffix.unshift(path.basename(cursor));
      cursor = parent;
    }
    const canonicalParent = fs.existsSync(cursor) ? fs.realpathSync.native(cursor) : cursor;
    return path.resolve(canonicalParent, ...suffix);
  }
}

function tryCanonicalizePath(targetPath) {
  try {
    return canonicalizePath(targetPath);
  } catch {
    return null;
  }
}

function readApprovedWorkspaceRoots() {
  const roots = new Set();
  if (!trustedRootsFile) return roots;
  try {
    const payload = JSON.parse(fs.readFileSync(trustedRootsFile, "utf8"));
    const values = Array.isArray(payload) ? payload : payload?.roots;
    if (!Array.isArray(values)) return roots;
    for (const value of values) {
      if (typeof value !== "string" || !value.trim()) continue;
      const canonical = tryCanonicalizePath(value);
      if (!canonical || !isSafeWorkspacePath(canonical)) continue;
      try {
        if (fs.statSync(canonical).isDirectory()) roots.add(canonical);
      } catch {
        // Ignore stale workspace entries.
      }
    }
  } catch {
    // A missing ledger is normal before the first native folder selection.
  }
  return roots;
}

function persistApprovedWorkspaceRoots(roots) {
  if (!trustedRootsFile) return;
  const directory = path.dirname(trustedRootsFile);
  fs.mkdirSync(directory, { recursive: true });
  writeFileAtomic.sync(
    trustedRootsFile,
    `${JSON.stringify({ version: 1, roots: Array.from(roots).sort() }, null, 2)}\n`,
    { encoding: "utf8" },
  );
}

function validatedWorkspaceRoot(targetPath) {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    return "";
  }
  const resolved = tryCanonicalizePath(targetPath);
  if (!resolved || !isSafeWorkspacePath(resolved)) {
    appendDesktopLog(`[desktop] rejected unsafe or inaccessible workspace path: ${path.resolve(targetPath)}`);
    return "";
  }
  try {
    if (!fs.statSync(resolved).isDirectory()) return "";
  } catch {
    return "";
  }
  return resolved;
}

function rememberTrustedWorkspaceRoots(paths, requireCanonical = false) {
  const resolved = paths.map(validatedWorkspaceRoot);
  if (resolved.some((root, index) => !root || (requireCanonical && !isSamePath(root, paths[index])))) return [];
  // Validate the whole selection before one atomic ledger write. The backend
  // can also mint task directories between native picker uses.
  const roots = new Set([...readApprovedWorkspaceRoots(), ...approvedWorkspaceRoots]);
  const initialSize = roots.size;
  for (const folder of resolved) {
    if (![...roots].some(root => isSamePath(root, folder))) roots.add(folder);
  }
  if (roots.size !== initialSize) persistApprovedWorkspaceRoots(roots);
  approvedWorkspaceRoots = roots;
  for (const folder of resolved) trustedWorkspaceRoots.add(folder);
  return resolved;
}

function rememberTrustedWorkspaceRoot(targetPath) {
  return rememberTrustedWorkspaceRoots([targetPath])[0] || "";
}

function isTrustedWorkspaceRootPath(targetPath) {
  const resolved = tryCanonicalizePath(targetPath);
  if (!resolved) return false;
  for (const root of getTrustedWorkspaceRoots()) {
    if (isSamePath(resolved, root)) return true;
  }
  return false;
}

function isWithinTrustedWorkspace(targetPath) {
  return isWithinRootSet(targetPath, trustedWorkspaceRoots) || isWithinRootSet(targetPath, currentWorktreeRoots());
}

function isWithinRootSet(targetPath, roots) {
  const resolved = tryCanonicalizePath(targetPath);
  if (!resolved) return false;
  const isWindows = process.platform === "win32";
  for (const root of roots) {
    if (isWindows) {
      const resolvedLower = resolved.toLowerCase();
      const rootLower = root.toLowerCase();
      if (resolvedLower === rootLower || resolvedLower.startsWith(normalizeWithTrailingSeparator(rootLower))) {
        return true;
      }
    } else {
      if (resolved === root || resolved.startsWith(normalizeWithTrailingSeparator(root))) {
        return true;
      }
    }
  }
  return false;
}

function isWithinAppReadOnlyData(targetPath) {
  return isWithinRootSet(targetPath, appReadOnlyRoots);
}

function isReadableUserOutput(targetPath) {
  const resolved = tryCanonicalizePath(targetPath);
  if (!resolved) return false;
  if (!isWithinRootSet(resolved, userOutputRoots)) return false;
  if (!SAFE_USER_OUTPUT_EXTENSIONS.has(path.extname(resolved).toLowerCase())) return false;
  try {
    return fs.statSync(resolved).isFile();
  } catch {
    return false;
  }
}

function isReadablePath(targetPath) {
  return isWithinTrustedWorkspace(targetPath)
    || isWithinAppReadOnlyData(targetPath)
    || isReadableUserOutput(targetPath);
}

function restoreTrustedWorkspaceRoot(targetPath) {
  if (typeof targetPath !== "string" || !targetPath.trim() || !trustedRootsFile) {
    return "";
  }
  try {
    const requestedRoot = canonicalizePath(targetPath);
    if (!isSafeWorkspacePath(requestedRoot) || !fs.statSync(requestedRoot).isDirectory()) {
      return "";
    }
    const persistedRoots = readApprovedWorkspaceRoots();
    const approvedRoot = Array.from(persistedRoots).find((root) => isSamePath(root, requestedRoot));
    if (!approvedRoot) {
      const primary = worktreeTrustRoot(requestedRoot);
      if (primary && isWithinRootSet(primary, persistedRoots)) {
        inheritedWorktreeRoots.add(requestedRoot);
        return requestedRoot;
      }
      // Reopening a legacy projectless task created under an already-persisted parent
      // restores trust only for the canonical child directory itself, never siblings.
      if (isWithinRootSet(requestedRoot, persistedRoots)) {
        trustedWorkspaceRoots.add(requestedRoot);
        return requestedRoot;
      }
      appendDesktopLog(`[desktop] rejected non-authoritative restored workspace: ${requestedRoot}`);
      return "";
    }
    approvedWorkspaceRoots.add(approvedRoot);
    trustedWorkspaceRoots.add(approvedRoot);
    return approvedRoot;
  } catch {
    return "";
  }
}

function trustedPathCandidates(targetPath) {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    return [];
  }
  if (path.isAbsolute(targetPath)) {
    const canonical = tryCanonicalizePath(targetPath);
    return canonical ? [canonical] : [];
  }
  return Array.from(
    getTrustedWorkspaceRoots(),
    (root) => tryCanonicalizePath(path.resolve(root, targetPath)),
  ).filter(Boolean);
}

const IPC_CAPABILITIES = new Set([
  "minicode:diagnostics:status",
  "minicode:threadReadState:read", "minicode:threadReadState:set", "minicode:threadReadState:subscribe", "minicode:threadReadState:unsubscribe",
  "minicode:threadReadState:markRead", "minicode:threadReadState:readClearConfirmation", "minicode:threadReadState:setClearConfirmation",
  "minicode:accessInputs:readLocalChatGptAuth", "minicode:accessInputs:readAccountInfo", "minicode:accessInputs:readAccounts", "minicode:accessInputs:readWorkspaceSettings",
  "minicode:accessInputs:publishChatGptRequestProfile", "minicode:accessInputs:invalidate", "minicode:accessInputs:invalidateWorkspaceSettings", "minicode:accessInputs:invalidateQueryCache",
  "minicode:accessInputs:subscribe", "minicode:accessInputs:unsubscribe",
  "minicode:accessInputs:readBrowserExtensionSettings", "minicode:accessInputs:updateBrowserExtensionSettings",
  "minicode:quickChat:open", "minicode:quickChat:wake", "minicode:quickChat:hide",
  "minicode:miniQuickChat:runtime", "minicode:miniQuickChat:preferences",
  "minicode:miniQuickChat:unload:capture", "minicode:miniQuickChat:unload:resume",
  "minicode:miniQuickChat:hide", "minicode:miniQuickChat:resize", "minicode:miniQuickChat:openInMain", "minicode:miniQuickChat:markRead",
  "minicode:miniQuickChat:appshots:get", "minicode:miniQuickChat:appshots:route",
  "minicode:miniQuickChat:appshots:frontmostWindow", "minicode:miniQuickChat:appshots:capture",
  "minicode:miniQuickChat:appshots:cancelCapture",
  "minicode:appshots:get", "minicode:appshots:setHotkey", "minicode:appshots:acceptIntro",
  "minicode:appshots:publishRoute", "minicode:appshots:frontmostWindow", "minicode:appshots:capture", "minicode:appshots:cancelCapture",
  "minicode:settings:listHosts", "minicode:settings:request",
  "minicode:dictation:get", "minicode:dictation:configure", "minicode:dictation:suspend", "minicode:dictation:insert", "minicode:dictation:complete",
  "minicode:dictation:getLocalRuntime", "minicode:dictation:openProviderSettings", "minicode:dictation:migratePreferences",
  "minicode:dictation:consumeProviderSettings",
  "minicode:dictation:getPreferences", "minicode:dictation:getSetup", "minicode:dictation:openSetup", "minicode:dictation:requestPermission", "minicode:dictation:enable",
  "minicode:dictation:captureShortcut", "minicode:dictation:started", "minicode:dictation:trialPress", "minicode:dictation:trialCancel", "minicode:dictation:closeSetup",
  "minicode:window:fontFamilies",
  "minicode:embeddedBrowser:getSitePolicy", "minicode:embeddedBrowser:setSitePolicy", "minicode:embeddedBrowser:removeSiteDevice",
  "minicode:embeddedBrowser:setPermissionPromptMode", "minicode:embeddedBrowser:respondPermission",
  "minicode:mcpApp:prepare", "minicode:mcpApp:release", "minicode:mcpApp:clearData",
  "minicode:mcpApp:setPermissionDeclarations", "minicode:mcpApp:setAnnotationState", "minicode:mcpApp:getDiagnostics",
  "minicode:mcpApp:copyDashboardChart",
  "minicode:visualization:registration", "minicode:visualization:prepare",
  "minicode:visualization:release", "minicode:visualization:consume-user-gesture",
  "minicode:visualization:getDiagnostics", "minicode:visualization:setNetworkPolicy",
  "minicode:visualization:setLifecycle", "minicode:visualization:find", "minicode:visualization:stopFind",
  "minicode:browserPersonalData:listPasswords", "minicode:browserPersonalData:getPassword",
  "minicode:browserPersonalData:savePassword", "minicode:browserPersonalData:removePassword",
  "minicode:browserPersonalData:undoRemovePassword",
  "minicode:browserPersonalData:listContacts", "minicode:browserPersonalData:saveContact",
  "minicode:browserPersonalData:removeContact", "minicode:browserPersonalData:setAutofillSettings",
  "minicode:embeddedBrowser:listSitePermissions", "minicode:embeddedBrowser:removeSitePermissions",
  "minicode:preferences:pickNotificationSound", "minicode:preferences:importNotificationSound",
  "minicode:preferences:previewNotificationSound",
  "minicode:preferences:getStartupStatus", "minicode:preferences:openStartupSettings", "minicode:preferences:getOpenSourceLicenses",
  "minicode:connections:list", "minicode:connections:discover", "minicode:connections:save", "minicode:connections:saveMany", "minicode:connections:remove",
  "minicode:connections:connect", "minicode:connections:disconnect", "minicode:connections:open",
  "minicode:connections:logout", "minicode:connections:authStatus", "minicode:connections:validatePath",
  "minicode:browser:captureScreenshot", "minicode:browser:click", "minicode:browser:discover",
  "minicode:browser:navigate", "minicode:browser:type", "minicode:deepLink:ack",
  "minicode:deepLink:pending",
  "minicode:embeddedBrowser:activate", "minicode:embeddedBrowser:clearSiteData", "minicode:embeddedBrowser:close",
  "minicode:embeddedBrowser:closeConversation",
  "minicode:embeddedBrowser:create", "minicode:embeddedBrowser:list", "minicode:embeddedBrowser:navigate", "minicode:embeddedBrowser:fileUrl",
  "minicode:embeddedBrowser:transferOwner", "minicode:embeddedBrowser:openLocalHtml",
  "minicode:embeddedBrowser:getSettings", "minicode:embeddedBrowser:inspect",
  "minicode:embeddedBrowser:validateBrowserUseOrigin",
  "minicode:chromiumBrowser:getInstalledBrowserFamilies", "minicode:chromiumBrowser:getExtensionStatus",
  "minicode:chromiumBrowser:openExtensionSettings", "minicode:chromiumBrowser:openUrl",
  "minicode:embeddedBrowser:cloneTab", "minicode:embeddedBrowser:getNavigationHistory", "minicode:embeddedBrowser:goToHistoryEntry",
  "minicode:embeddedBrowser:runAction", "minicode:embeddedBrowser:setBounds", "minicode:embeddedBrowser:setSettings",
  "minicode:deepLink:open", "minicode:diagnostics:export", "minicode:diagnostics:reveal", "minicode:feedback:pickSavePath", "minicode:env:detect",
  "minicode:sandbox:setup",
  "minicode:pets:getState", "minicode:pets:refresh", "minicode:pets:update",
  "minicode:pets:setOpenAvatarOverlayShortcut", "minicode:pets:updateCustomPet",
  "minicode:pets:toggleMini", "minicode:pets:openFolder", "minicode:pets:getSprite", "minicode:pets:publishActivity",
  "minicode:pets:completeAction", "minicode:pets:setNotificationMuted",
  "minicode:menu:popup", "minicode:menu:setState", "minicode:menu:execute", "minicode:menu:showContextMenu", "minicode:image:contextMenu",
  "minicode:host:tabDragPreview", "minicode:host:getKeyboardLayout", "minicode:host:openConfigToml", "minicode:host:setUnsentReviewComments",
  "minicode:fs:listTree", "minicode:fs:readFile",
  "minicode:fs:deletePath",
  "minicode:fs:searchFiles", "minicode:fs:prepareDrag", "minicode:fs:startDrag", "minicode:fs:startLinkDrag", "minicode:fs:readDraggedImage", "minicode:fs:readDraggedImageAsync", "minicode:notify", "minicode:notifications:hide",
  "minicode:notifications:getPermissionStatus", "minicode:notifications:openSettings",
  "minicode:notifications:muteThread", "minicode:notifications:unmuteThread", "minicode:notifications:isThreadMuted", "minicode:notifications:getMutedThreads",
  "minicode:shortcuts:checkConflicts",
  "minicode:openExternal", "minicode:openPath", "minicode:pickDirectory",
  "minicode:pty:ackExit", "minicode:pty:ackOutput", "minicode:pty:clear", "minicode:pty:kill", "minicode:pty:killConversation", "minicode:pty:list", "minicode:pty:restart",
  "minicode:pty:resize", "minicode:pty:snapshot", "minicode:pty:spawn",
  "minicode:pty:write", "minicode:revealPath", "minicode:startup:getState",
  "minicode:skills:reveal",
  "minicode:settings:openTarget",
  "minicode:startup:openLogs", "minicode:startup:quit", "minicode:startup:retry",
  "minicode:update:activity", "minicode:update:check", "minicode:update:download", "minicode:update:install",
  "minicode:update:preflight", "minicode:update:status:get",
  "minicode:window:close", "minicode:window:maximize", "minicode:window:minimize", "minicode:window:focus", "minicode:window:state", "minicode:window:setTitle", "minicode:window:setAlwaysOnTop", "minicode:window:returnToMain",
  "minicode:window:appearance:get", "minicode:window:appearance:set",
  "minicode:window:fonts",
  "minicode:window:unload:capture", "minicode:window:unload:cancel", "minicode:window:unload:resume",
  "minicode:window:openConversation",
  "minicode:window:detachTarget",
  "minicode:window:focusSource",
  "minicode:window:restoreDetachedTarget",
  "minicode:window:initialNavigation:consume",
  "minicode:runtime:get",
  "minicode:vscodeWorkbench:show", "minicode:vscodeWorkbench:hide",
  "minicode:vscodeWorkbench:resize", "minicode:vscodeWorkbench:getState",
  "minicode:vscodeWorkbench:setInputSurface",
  "minicode:vscodeWorkbench:setShellState",
  "minicode:vscodeWorkbench:claimWorkspaceFolderRequest",
  "minicode:vscodeWorkbench:finishWorkspaceFolderRequest",
  "minicode:vscodeWorkbench:openFile",
  "minicode:vscodeWorkbench:updateMigrationScope",
  "minicode:vscodeWorkbench:restoreLegacyDraft",
  "minicode:vscodeWorkbench:ackMigrationEvents",
  "minicode:network:online",
  "minicode:sidebar:bootstrap",
  "minicode:threadCatalog:upsert",
  "minicode:threadCatalog:remove",
  "minicode:threadCatalog:list",
  "minicode:chatSearch:query",
  "minicode:power:setDisplaySleepBlock",
  "minicode:realtimeVoice:claim", "minicode:realtimeVoice:update", "minicode:realtimeVoice:release",
  "minicode:realtimeVoice:ready", "minicode:realtimeVoice:reply",
  "minicode:realtimeVoice:controlActive", "minicode:realtimeVoice:setDictationActive", "minicode:realtimeVoice:getState",
  "minicode:realtimeVoice:setHotkey", "minicode:realtimeVoice:getHotkeyState",
  "minicode:playbackDucking:setActive",
  "minicode:quickChat:toggle", "minicode:quickChat:getHotkeyState", "minicode:quickChat:setHotkey",
  "minicode:help:openAbout", "minicode:help:openTaskManager", "minicode:help:getTaskMetrics",
  "minicode:help:traceToggle", "minicode:help:traceGetState", "minicode:help:restartRecordStartup",
  "minicode:about:copyBuildInfo", "minicode:about:close",
  "minicode:preferences:get", "minicode:preferences:getTargets", "minicode:preferences:set", "minicode:openPreferredPath", "minicode:saveFile",
  "minicode:preferences:getDockIconPreviews",
  "minicode:preferences:initializeSidebarWidth",
  "minicode:taskPresence:update", "minicode:taskPresence:updateThreadTitle", "minicode:taskPresence:clear",
  "minicode:preferences:chooseTaskDirectory",
  "minicode:browser:history", "minicode:browser:removeHistory",
  "minicode:browser:bookmarks", "minicode:browser:addBookmark", "minicode:browser:updateBookmark", "minicode:browser:removeBookmarks", "minicode:browser:importBookmarks", "minicode:browser:clearBookmarks",
  "minicode:browser:bookmarkLibrary", "minicode:browser:bookmarkAction",
  "minicode:browserProfileImport:list", "minicode:browserProfileImport:import", "minicode:browserProfileImport:isAllowed",
  "minicode:embeddedBrowser:getBrowsingDataSummary", "minicode:embeddedBrowser:clearBrowsingData", "minicode:embeddedBrowser:capture",
  "minicode:embeddedBrowser:pageCommand", "minicode:embeddedBrowser:downloads",
  "minicode:embeddedBrowser:downloadAction",
  "minicode:embeddedBrowser:commentOverlay", "minicode:embeddedBrowser:designOverlay", "minicode:embeddedBrowser:recover",
  "minicode:embeddedBrowser:getPageRestoreResults", "minicode:embeddedBrowser:acknowledgeTeardown",
  "minicode:embeddedBrowser:suspendTab", "minicode:embeddedBrowser:restoreTab", "minicode:embeddedBrowser:getLifecycleState",
  "minicode:embeddedBrowser:cursorArrived", "minicode:embeddedBrowser:setCursorState",
  "minicode:embeddedBrowser:setViewport", "minicode:embeddedBrowser:releaseAgentControl",
  "minicode:embeddedBrowser:listExtensions", "minicode:embeddedBrowser:loadExtension",
  "minicode:embeddedBrowser:removeExtension", "minicode:embeddedBrowser:setExtensionEnabled",
  "minicode:embeddedBrowser:setExtensionsToolbarVisible",
  "minicode:cuaPip:show", "minicode:cuaPip:hide", "minicode:cuaPip:pushFrame",
  "minicode:cuaPip:getState", "minicode:cuaPip:setHiddenGlobally", "minicode:cuaPip:setHiddenForChat",
  "minicode:cuaPip:togglePosition", "minicode:cuaPip:control",
  "minicode:window:initialAppearance", "minicode:startup:dismissed",
  "minicode:screenshot:getHotkeys", "minicode:screenshot:setHotkeys", "minicode:screenshot:triggerSelection",
  "minicode:regionScreenshot:consumePendingSelection",
  "minicode:artifactSession:ensureHost", "minicode:artifactSession:create", "minicode:artifactSession:get", "minicode:artifactSession:list",
  "minicode:artifactSession:applyOps", "minicode:artifactSession:export", "minicode:artifactSession:markSaved", "minicode:artifactSession:retrySync",
  "minicode:artifactSession:close", "minicode:artifactSession:openSlideshow", "minicode:artifactSession:syncSlideshow", "minicode:artifactSession:closeSlideshow",
  "minicode:appTools:response", "minicode:appTools:getStatus",
  "minicode:projectSources:pick", "minicode:projectSources:dropped", "minicode:projectSources:confirm", "minicode:projectSources:clear",
  "minicode:workspace:pickDirectory", "minicode:workspace:trust", "minicode:workspace:directoryEntries", "minicode:attachments:importRemoteFile", "minicode:attachments:pickFiles", "minicode:attachments:countFolderFiles",
]);

function assertIpcCapability(channel, { logger } = {}) {
  if (typeof channel === "string" && IPC_CAPABILITIES.has(channel)) {
    return channel;
  }
  const writeLog = typeof logger === "function" ? logger : appendDesktopLog;
  writeLog(`[desktop] blocked undeclared IPC capability: ${String(channel || "unknown")}`);
  const error = new Error(`Undeclared IPC capability: ${String(channel || "unknown")}`);
  error.code = "ERR_UNDECLARED_IPC_CAPABILITY";
  throw error;
}

function assertTrustedPath(targetPath, label = "Path") {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    throw new Error(`${label} is required.`);
  }
  const candidates = trustedPathCandidates(targetPath);
  const resolved = candidates.find((candidate) => isWithinTrustedWorkspace(candidate) && fs.existsSync(candidate))
    || candidates.find((candidate) => isWithinTrustedWorkspace(candidate))
    || path.resolve(targetPath);
  if (!isWithinTrustedWorkspace(resolved)) {
    throw new Error(`${label} is outside the trusted workspace.`);
  }
  return resolved;
}

function assertReadablePath(targetPath, label = "Path") {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    throw new Error(`${label} is required.`);
  }
  const absoluteCandidate = path.isAbsolute(targetPath) ? tryCanonicalizePath(targetPath) : null;
  // Restored editor tabs can read before the file tree activates their root.
  // Recover only that file's already-approved root, using the same ledger as
  // listTree; canonical paths keep junction escapes outside the approval.
  if (absoluteCandidate && !isWithinTrustedWorkspace(absoluteCandidate)) {
    const approvedRoot = Array.from(readApprovedWorkspaceRoots()).find((root) =>
      isWithinRootSet(absoluteCandidate, [root]),
    );
    if (approvedRoot) restoreTrustedWorkspaceRoot(approvedRoot);
  }
  const candidates = trustedPathCandidates(targetPath);
  const resolved = candidates.find((candidate) => isReadablePath(candidate) && fs.existsSync(candidate))
    || (absoluteCandidate && isReadablePath(absoluteCandidate) ? absoluteCandidate : null)
    || candidates.find((candidate) => isReadablePath(candidate))
    || path.resolve(targetPath);
  if (!isReadablePath(resolved)) {
    throw new Error(`${label} is outside the trusted workspace, MiniCode read-only data, and safe user output folders. Target: ${resolved}`);
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Protected write paths
// ---------------------------------------------------------------------------

const PROTECTED_WRITE_FILE_NAMES = new Set([
  ".gitconfig", ".gitmodules", ".mcp.json", ".minicode.json",
  "settings.json", "settings.local.json",
]);
const PROTECTED_WRITE_PATH_PARTS = new Set([".git", ".minicode"]);

function isProtectedWritePath(resolvedPath) {
  const basename = path.basename(resolvedPath).toLowerCase();
  if (PROTECTED_WRITE_FILE_NAMES.has(basename)) return true;
  const parts = resolvedPath.split(path.sep).map(p => p.toLowerCase());
  for (const part of parts) {
    if (PROTECTED_WRITE_PATH_PARTS.has(part)) return true;
  }
  // Handle worktree: .git may be a file containing "gitdir: <real-path>"
  for (const root of getTrustedWorkspaceRoots()) {
    const dotGit = path.join(root, ".git");
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isFile()) {
        const content = fs.readFileSync(dotGit, "utf8").trim();
        const match = content.match(/^gitdir:\s*(.+)$/m);
        if (match) {
          const realGitDir = path.resolve(root, match[1]);
          if (process.platform === "win32") {
            if (resolvedPath.toLowerCase() === realGitDir.toLowerCase() ||
                resolvedPath.toLowerCase().startsWith(realGitDir.toLowerCase() + path.sep)) {
              return true;
            }
          } else {
            if (resolvedPath === realGitDir || resolvedPath.startsWith(realGitDir + path.sep)) {
              return true;
            }
          }
        }
      }
    } catch {
      // .git doesn't exist or isn't readable — skip
    }
  }
  return false;
}

function assertMutableTrustedPath(targetPath, label = "Path") {
  const resolved = assertTrustedPath(targetPath, label);
  if (isTrustedWorkspaceRootPath(resolved)) {
    throw new Error(`${label} cannot be a trusted workspace root.`);
  }
  if (isProtectedWritePath(resolved)) {
    throw new Error(`${label} targets a protected path and cannot be modified.`);
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Managed network policy helpers (W8DT1-07 / W10DW5-03)
// ---------------------------------------------------------------------------

const {
  normalizeHostnameForPolicy,
  isLoopbackHost,
  hostMatchesManagedDenyRule,
  isManagedBlockedUrl,
  readManagedBlockedHosts,
  markManagedNetworkSession,
  isManagedNetworkSession,
} = require("./managed-network-policy");

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  init,
  getTrustedWorkspaceRoots,
  isSafeWorkspacePath,
  canonicalizePath,
  rememberTrustedWorkspaceRoot,
  rememberTrustedWorkspaceRoots,
  restoreTrustedWorkspaceRoot,
  isTrustedWorkspaceRootPath,
  isWithinTrustedWorkspace,
  isWithinAppReadOnlyData,
  isReadableUserOutput,
  isReadablePath,
  assertTrustedPath,
  assertReadablePath,
  assertIpcCapability,
  IPC_CAPABILITIES,
  systemProtectedPrefixes,
  isProtectedWritePath,
  assertMutableTrustedPath,
  PROTECTED_WRITE_FILE_NAMES,
  PROTECTED_WRITE_PATH_PARTS,
  SAFE_USER_OUTPUT_EXTENSIONS,
  normalizeHostnameForPolicy,
  isLoopbackHost,
  hostMatchesManagedDenyRule,
  isManagedBlockedUrl,
  readManagedBlockedHosts,
  markManagedNetworkSession,
  isManagedNetworkSession,
};
