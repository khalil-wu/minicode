"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const { BrowserWindow, Menu, app, ipcMain, screen, shell } = require("electron");
const { atomicWriteTextSync } = require("./utils");

const BUILTIN_PETS = [
  ["codex", "Mini", "The original Mini companion."],
  ["dewey", "Dewey", "A calm companion for focused workspace days"],
  ["fireball", "Fireball", "Hot path energy for fast iteration."],
  ["hoots", "Hoots", "A sharp-eyed owl for polished work in a blink."],
  ["rocky", "Rocky", "A steady rock when the diff gets large."],
  ["seedy", "Seedy", "Small green shoots for new ideas."],
  ["stacky", "Stacky", "A balanced stack for deep work."],
  ["bsod", "BSOD", "A tiny blue-screen gremlin."],
  ["null-signal", "Null Signal", "Quiet signal from the void."],
].map(([id, displayName, description]) => ({ id, displayName, description, assetRef: id, spriteVersionNumber: 2, updatedAt: 0 }));

const BUILTIN_PET_ZH = new Map([
  ["codex", ["Mini", "经典的 Mini 智能伙伴。"]],
  ["dewey", ["Dewey", "专注工作时常伴左右的沉稳伙伴。"]],
  ["fireball", ["Fireball", "热力满满，助你快速迭代推进。"]],
  ["hoots", ["Hoots", "目光敏锐的猫头鹰，眨眼间打磨细节。"]],
  ["rocky", ["Rocky", "改动再大也稳如磐石的可靠伙伴。"]],
  ["seedy", ["Seedy", "为新想法破土而出的翠绿嫩芽。"]],
  ["stacky", ["Stacky", "沉稳堆叠，陪你投入深度工作。"]],
  ["bsod", ["BSOD", "一只来自蓝屏角落的小巧精灵。"]],
  ["null-signal", ["Null Signal", "来自虚空深处的静谧信号。"]],
]);

const MINI_GET = "minicode:pets:mini-get-state";
const MINI_SPRITE = "minicode:pets:mini-get-sprite";
const MINI_ACTION = "minicode:pets:mini-action";
const MINI_STATE = "minicode:pets:mini-state";

function imageDimensions(bytes) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), mime: "image/png" };
  }
  if (bytes.length >= 30 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    const format = bytes.toString("ascii", 12, 16);
    if (format === "VP8X") return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1, mime: "image/webp" };
    if (format === "VP8L") {
      const dimensions = bytes.readUInt32LE(21);
      return { width: (dimensions & 16383) + 1, height: ((dimensions >>> 14) & 16383) + 1, mime: "image/webp" };
    }
    if (format === "VP8 ") return { width: bytes.readUInt16LE(26) & 16383, height: bytes.readUInt16LE(28) & 16383, mime: "image/webp" };
  }
  throw new Error("Pet spritesheet must be PNG or WebP.");
}

function readCustomPet(directory, folder) {
  const manifestPath = path.join(directory, folder, "pet.json");
  const manifestBytes = fs.readFileSync(manifestPath);
  const manifestStat = fs.statSync(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const version = manifest.spriteVersionNumber ?? 1;
  if (version !== 1 && version !== 2) throw new Error("spriteVersionNumber must be 1 or 2.");
  const petRoot = path.join(directory, folder);
  const spritePath = path.resolve(petRoot, manifest.spritesheetPath ?? "spritesheet.webp");
  const relative = path.relative(petRoot, spritePath);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Pet spritesheet must be inside its pet folder.");
  const spriteBytes = fs.readFileSync(spritePath);
  const spriteStat = fs.statSync(spritePath);
  const dimensions = imageDimensions(spriteBytes);
  if (dimensions.width !== 1536 || dimensions.height !== (version === 2 ? 2288 : 1872)) {
    throw new Error(`Pet v${version} requires a 1536×${version === 2 ? 2288 : 1872} spritesheet.`);
  }
  const displayName = manifest.displayName ?? manifest.id ?? folder;
  if (typeof displayName !== "string" || !displayName.trim()) throw new Error("Pet displayName must be a non-empty string.");
  if (manifest.description != null && typeof manifest.description !== "string") throw new Error("Pet description must be a string.");
  const pet = {
    id: `custom:${folder}`,
    displayName,
    description: manifest.description ?? "",
    spriteVersionNumber: version,
    updatedAt: Math.max(manifestStat.mtimeMs, spriteStat.mtimeMs),
    ...(version === 1 ? { upgradeDirectoryPath: petRoot, needsUpgrade: true, targetSpriteVersionNumber: 2 } : {}),
  };
  const signature = {
    folder,
    manifestPath,
    spritePath,
    manifestMtimeMs: manifestStat.mtimeMs,
    manifestSize: manifestStat.size,
    manifestHash: crypto.createHash("sha256").update(manifestBytes).digest("hex"),
    spriteMtimeMs: spriteStat.mtimeMs,
    spriteSize: spriteStat.size,
    spriteHash: crypto.createHash("sha256").update(spriteBytes).digest("hex"),
    pet,
  };
  return { pet, spritePath, petRoot, manifestPath, signature };
}

const PET_VISIBILITY_MODES = new Set(["always-visible", "on-demand"]);


// Codex 49173 avatarOverlay.* / petOverlay.* source messages used by Mini menus and passed to the Mini renderer.
const PET_OVERLAY_COPY = {
  zh: {
    "avatarOverlay.muteThreadNotifications": "将聊天静音",
    "avatarOverlay.enablePetNotifications": "取消聊天静音",
    "avatarOverlay.replyNotification": "回复 {title}",
    "avatarOverlay.stopNotification": "停止{title}",
    "avatarOverlay.dismissNotification": "关闭“{title}”",
    "avatarOverlay.notificationActions": "{title} 的通知操作",
    "avatarOverlay.openNotification": "打开通知",
    "avatarOverlay.notificationList": "动态通知",
    "petOverlay.settings": "设置",
    "petOverlay.hideMini": "隐藏迷你界面",
    "petOverlay.closeMini": "关闭 Mini",
  },
  en: {
    "avatarOverlay.muteThreadNotifications": "Mute chat",
    "avatarOverlay.enablePetNotifications": "Unmute chat",
    "avatarOverlay.replyNotification": "Reply to {title}",
    "avatarOverlay.stopNotification": "Stop {title}",
    "avatarOverlay.dismissNotification": "Dismiss {title}",
    "avatarOverlay.notificationActions": "Notification actions for {title}",
    "avatarOverlay.openNotification": "Open notification",
    "avatarOverlay.notificationList": "Activity notifications",
    "petOverlay.settings": "Settings",
    "petOverlay.hideMini": "Hide Mini",
    "petOverlay.closeMini": "Close Mini",
  },
};
function petOverlayCopy(locale) {
  return { ...(/^zh/i.test(String(locale || "")) ? PET_OVERLAY_COPY.zh : PET_OVERLAY_COPY.en) };
}
function formatPetOverlayCopy(locale, key, values = {}) {
  const template = petOverlayCopy(locale)[key] ?? PET_OVERLAY_COPY.en[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (_, name) => values[name] === undefined ? "" : String(values[name]));
}

function createPetManager({ configRoot, builtinAssetRoot, getMainWindow, onOpenSettings, onOpenMain, onOpenTask, onTaskAction, onTaskFollowup, onStateChanged, onNotificationMutedChanged = null, globalShortcut = null, initialPetVisibility = null, initialOpenAvatarOverlayShortcut = null, onShortcutPersisted = null, watchDebounceMs = 150, getLocale = () => app.getLocale(), platform = (typeof process === "object" && process ? process.platform : os.platform()) }) {
  const petDirectory = path.join(configRoot, "pets");
  const preferencesFile = path.join(configRoot, "pets-settings.json");
  const animations = JSON.parse(fs.readFileSync(path.join(builtinAssetRoot, "animations.json"), "utf8"));
  const resolvedWatchDebounceMs = Number.isFinite(watchDebounceMs) && watchDebounceMs >= 0 ? Math.floor(watchDebounceMs) : 150;
  let preferences = {
    selectedPetId: "codex",
    size: 112,
    petVisible: true,
    petVisibility: PET_VISIBILITY_MODES.has(initialPetVisibility) ? initialPetVisibility : "always-visible",
    openAvatarOverlayShortcut: typeof initialOpenAvatarOverlayShortcut === "string" && initialOpenAvatarOverlayShortcut.trim()
      ? initialOpenAvatarOverlayShortcut.trim()
      : null,
    miniOpen: false,
    position: null,
    mutedConversationIds: [],
  };
  let pets = BUILTIN_PETS;
  let customSpritePaths = new Map();
  let customPetDirs = new Map();
  let issues = [];
  let recoveryIssues = [];
  let lastRefreshSignature = null;
  let registeredAvatarShortcut = null;
  let avatarShortcutError = "";
  const activityFlags = ["running", "waiting", "failed", "review"];
  let activity = { running: false, waiting: false, failed: false, review: false, tasks: [] };
  const activityOwners = new Map();
  let taskOwners = new Map();
  let reducedMotion = false;
  let miniWindow = null;
  let miniReady;
  let measuredNoticeHeight = null;
  let drag = null;
  let disposed = false;
  let expiryTimer = null;
  let displayListenersAttached = false;
  let petWatcher = null;
  let watchedPath = null;
  let watchingPetDir = false;
  let watchActive = false;
  let watchDebounceTimer = null;
  let watchReconcileTimer = null;
  let refreshInFlight = null;
  let refreshQueued = false;
  let refreshQueuedCreateDir = false;
  const dismissedTurns = new Map();
  const handleDisplayChange = () => {
    if (disposed || drag || !miniWindow || miniWindow.isDestroyed()) return;
    positionMini();
  };
  const attachDisplayListeners = () => {
    if (displayListenersAttached || typeof screen?.on !== "function") return;
    displayListenersAttached = true;
    screen.on("display-added", handleDisplayChange);
    screen.on("display-removed", handleDisplayChange);
    screen.on("display-metrics-changed", handleDisplayChange);
  };
  const detachDisplayListeners = () => {
    if (!displayListenersAttached || typeof screen?.removeListener !== "function") return;
    displayListenersAttached = false;
    screen.removeListener("display-added", handleDisplayChange);
    screen.removeListener("display-removed", handleDisplayChange);
    screen.removeListener("display-metrics-changed", handleDisplayChange);
  };
  const save = (next = preferences) => {
    atomicWriteTextSync(preferencesFile, `${JSON.stringify(next, null, 2)}\n`);
    preferences = next;
  };
  const miniLayout = () => {
    const barOnly = preferences.selectedPetId === null;
    const petHeight = barOnly ? 40 : Math.ceil(preferences.size * 208 / 192);
    const estimated = activity.tasks.reduce((height, task) => height + 76 + (task.detail ? 36 : 0) + (task.actions?.length ? 40 : 0), 0);
    const noticeHeight = Math.min(260, measuredNoticeHeight ?? estimated);
    const width = barOnly ? 408 : activity.tasks.length ? Math.max(330, preferences.size) + 24 : preferences.size + 24;
    return { width, height: petHeight + 24 + noticeHeight, petLeft: barOnly ? 12 : width - preferences.size - 12, petTop: noticeHeight + 12, noticeHeight };
  };
  const localizedPets = () => {
    const chinese = /^zh/i.test(getLocale());
    if (!chinese) return pets;
    return pets.map(pet => {
      const zh = pet.assetRef ? BUILTIN_PET_ZH.get(pet.assetRef) : undefined;
      return zh ? { ...pet, displayName: zh[0], description: zh[1] } : pet;
    });
  };
  const getState = () => ({
    pets: localizedPets(),
    selectedPetId: preferences.selectedPetId,
    size: preferences.size,
    petVisible: preferences.petVisible,
    petVisibility: preferences.petVisibility,
    openAvatarOverlayShortcut: preferences.openAvatarOverlayShortcut,
    openAvatarOverlayShortcutActive: Boolean(registeredAvatarShortcut),
    openAvatarOverlayShortcutError: avatarShortcutError,
    miniOpen: Boolean(miniWindow && !miniWindow.isDestroyed() && miniWindow.isVisible()),
    petDirectory,
    activity,
    reducedMotion,
    issues,
    mutedConversationIds: [...preferences.mutedConversationIds],
    copy: petOverlayCopy(getLocale()),
  });
  const notify = () => {
    if (disposed) return getState();
    const state = getState();
    if (miniWindow && !miniWindow.isDestroyed()) { if (!drag) positionMini(); miniWindow.webContents.send(MINI_STATE, { ...state, locale: getLocale(), animations, layout: miniLayout() }); }
    onStateChanged(state);
    return state;
  };
  const getSprite = async id => {
    const pet = pets.find(item => item.id === id);
    if (!pet) throw new Error(`Pet is unavailable: ${id}`);
    const spritePath = pet.assetRef ? path.join(builtinAssetRoot, `${pet.assetRef}.webp`) : customSpritePaths.get(id);
    const bytes = await fs.promises.readFile(spritePath);
    const { mime } = imageDimensions(bytes);
    return `data:${mime};base64,${bytes.toString("base64")}`;
  };
  const isDirectorySync = targetPath => {
    try {
      return fs.statSync(targetPath).isDirectory();
    } catch {
      return false;
    }
  };
  const findNearestExistingAncestor = targetPath => {
    let current = path.resolve(targetPath);
    while (true) {
      if (isDirectorySync(current)) return current;
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  };
  const getNextSegment = (ancestor, target) => {
    const relative = path.relative(ancestor, target);
    if (!relative || relative.startsWith("..")) return null;
    return relative.split(path.sep)[0] || null;
  };
  const clearWatchDebounceTimer = () => {
    if (watchDebounceTimer !== null) {
      clearTimeout(watchDebounceTimer);
      watchDebounceTimer = null;
    }
  };
  const clearWatchReconcileTimer = () => {
    if (watchReconcileTimer !== null) {
      clearTimeout(watchReconcileTimer);
      watchReconcileTimer = null;
    }
  };
  const clearWatchTimer = () => {
    clearWatchDebounceTimer();
    clearWatchReconcileTimer();
  };
  const closeWatcher = () => {
    clearWatchReconcileTimer();
    if (petWatcher) {
      const active = petWatcher;
      petWatcher = null;
      watchedPath = null;
      watchingPetDir = false;
      try { active.close(); } catch { /* ignore */ }
    }
  };
  const applyRefreshResult = ({ nextCustom = [], nextPaths = new Map(), nextDirs = new Map(), nextParseIssues = [], nextSignatures = [] }) => {
    const sortedCustom = [...nextCustom].sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
    const sortedSignatures = [...nextSignatures].sort((left, right) => left.pet.id.localeCompare(right.pet.id));
    const nextIssues = [...recoveryIssues, ...nextParseIssues];
    const nextSignature = JSON.stringify({
      custom: sortedSignatures,
      issues: nextIssues,
    });
    pets = [...sortedCustom, ...BUILTIN_PETS];
    customSpritePaths = nextPaths;
    customPetDirs = nextDirs;
    issues = nextIssues;
    if (lastRefreshSignature === nextSignature) {
      return getState();
    }
    lastRefreshSignature = nextSignature;
    return notify();
  };
  const runRefreshPass = async ({ createDirectory = true } = {}) => {
    if (disposed) return getState();
    let entries;
    if (createDirectory) {
      await fs.promises.mkdir(petDirectory, { recursive: true });
      if (disposed) return getState();
      entries = await fs.promises.readdir(petDirectory, { withFileTypes: true });
    } else if (!isDirectorySync(petDirectory)) {
      if (disposed) return getState();
      return applyRefreshResult({});
    } else {
      try {
        entries = await fs.promises.readdir(petDirectory, { withFileTypes: true });
      } catch (error) {
        if (disposed) return getState();
        if (error && error.code === "ENOENT") {
          if (watchActive) attachWatcher();
          return applyRefreshResult({});
        }
        throw error;
      }
    }
    if (disposed) return getState();
    const custom = [];
    const paths = new Map();
    const dirs = new Map();
    const nextIssues = [];
    const signatures = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const { pet, spritePath, petRoot, manifestPath, signature } = readCustomPet(petDirectory, entry.name);
        custom.push(pet);
        paths.set(pet.id, spritePath);
        dirs.set(pet.id, { folder: entry.name, petRoot, manifestPath, spritePath });
        signatures.push(signature);
      } catch (error) { nextIssues.push(`${path.join(petDirectory, entry.name, "pet.json")}: ${error.message}`); }
    }
    if (disposed) return getState();
    return applyRefreshResult({
      nextCustom: custom,
      nextPaths: paths,
      nextDirs: dirs,
      nextParseIssues: nextIssues,
      nextSignatures: signatures,
    });
  };
  const refreshInternal = ({ createDirectory = true } = {}) => {
    if (disposed) return Promise.resolve(getState());
    if (refreshInFlight) {
      refreshQueued = true;
      if (createDirectory) refreshQueuedCreateDir = true;
      return refreshInFlight;
    }
    refreshInFlight = (async () => {
      try {
        let result = await runRefreshPass({ createDirectory });
        while (refreshQueued && !disposed) {
          const nextCreateDirectory = refreshQueuedCreateDir;
          refreshQueued = false;
          refreshQueuedCreateDir = false;
          result = await runRefreshPass({ createDirectory: nextCreateDirectory });
        }
        return result;
      } catch (error) {
        if (disposed) return getState();
        throw error;
      } finally {
        refreshInFlight = null;
        refreshQueued = false;
        refreshQueuedCreateDir = false;
      }
    })();
    return refreshInFlight;
  };
  const refresh = () => refreshInternal({ createDirectory: true });
  const scheduleWatchRefresh = () => {
    if (disposed || !watchActive) return;
    clearWatchDebounceTimer();
    watchDebounceTimer = setTimeout(() => {
      watchDebounceTimer = null;
      if (disposed || !watchActive) return;
      const exists = isDirectorySync(petDirectory);
      if (exists !== watchingPetDir) attachWatcher();
      void refreshInternal({ createDirectory: false }).catch(() => { /* ignore background refresh errors */ });
    }, resolvedWatchDebounceMs);
    watchDebounceTimer?.unref?.();
  };
  // On macOS, libuv starts FSEvents streams asynchronously with
  // kFSEventStreamEventIdSinceNow, so writes made right after fs.watch()
  // returns (including during ancestor->pets watcher promotion) can be dropped
  // silently. Run one bounded, unref'd reconcile check after attach to close
  // both that async arming gap and the stat-to-watch TOCTOU window.
  const scheduleWatchReconcile = expectedWatcher => {
    clearWatchReconcileTimer();
    if (disposed || !watchActive || petWatcher !== expectedWatcher) return;
    const delayMs = Math.max(resolvedWatchDebounceMs * 2, 150);
    watchReconcileTimer = setTimeout(() => {
      watchReconcileTimer = null;
      if (disposed || !watchActive || petWatcher !== expectedWatcher) return;
      const exists = isDirectorySync(petDirectory);
      if (exists !== watchingPetDir) {
        attachWatcher();
        if (watchDebounceTimer === null) scheduleWatchRefresh();
        return;
      }
      if (!watchingPetDir) {
        const nextAncestor = findNearestExistingAncestor(petDirectory);
        if (nextAncestor && nextAncestor !== watchedPath) {
          attachWatcher();
          if (watchingPetDir && watchDebounceTimer === null) scheduleWatchRefresh();
        }
        return;
      }
      if (watchDebounceTimer === null) {
        void refreshInternal({ createDirectory: false }).catch(() => { /* ignore background refresh errors */ });
      }
    }, delayMs);
    watchReconcileTimer?.unref?.();
  };
  const attachWatcher = () => {
    closeWatcher();
    if (disposed || !watchActive) return false;
    const targetIsPetDir = isDirectorySync(petDirectory);
    const target = targetIsPetDir ? petDirectory : findNearestExistingAncestor(petDirectory);
    if (!target) return false;
    const nextSegment = targetIsPetDir ? null : getNextSegment(target, petDirectory);
    let watcher;
    const handlePetDirEvent = (_eventType, filename) => {
      if (disposed || !watchActive || petWatcher !== watcher) return;
      if (filename != null) {
        const changedName = path.basename(String(filename));
        if (changedName && changedName.endsWith(".tmp")) return;
      }
      if (!isDirectorySync(petDirectory)) attachWatcher();
      scheduleWatchRefresh();
    };
    try {
      watcher = fs.watch(target, { recursive: targetIsPetDir }, (_eventType, filename) => {
        if (disposed || !watchActive || petWatcher !== watcher) return;
        if (!targetIsPetDir) {
          if (filename != null) {
            const topSegment = String(filename).split(path.sep)[0];
            if (nextSegment && topSegment && topSegment !== nextSegment) return;
          }
          if (isDirectorySync(petDirectory)) {
            attachWatcher();
            scheduleWatchRefresh();
            return;
          }
          const nextAncestor = findNearestExistingAncestor(petDirectory);
          if (nextAncestor && nextAncestor !== target) {
            attachWatcher();
            if (watchingPetDir) scheduleWatchRefresh();
          }
          return;
        }
        handlePetDirEvent(_eventType, filename);
      });
    } catch (error) {
      if (targetIsPetDir && error && (error.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" || error.code === "EINVAL")) {
        try {
          watcher = fs.watch(target, handlePetDirEvent);
        } catch {
          return false;
        }
      } else {
        return false;
      }
    }
    petWatcher = watcher;
    watchedPath = target;
    watchingPetDir = targetIsPetDir;
    watcher.unref?.();
    if (typeof watcher.on === "function") {
      watcher.on("error", () => {
        if (disposed || !watchActive || petWatcher !== watcher) return;
        const failedPath = watchedPath;
        closeWatcher();
        if (failedPath && !isDirectorySync(failedPath)) {
          attachWatcher();
          scheduleWatchRefresh();
        }
      });
    }
    scheduleWatchReconcile(watcher);
    return true;
  };
  const startWatching = () => {
    if (disposed) return false;
    watchActive = true;
    return attachWatcher();
  };
  const stopWatching = () => {
    watchActive = false;
    clearWatchTimer();
    closeWatcher();
  };
  const positionMini = () => {
    const { width, height, petLeft, petTop } = miniLayout();
    const workArea = preferences.position ? screen.getDisplayNearestPoint(preferences.position).workArea
      : screen.getDisplayMatching(getMainWindow()?.getBounds() ?? screen.getPrimaryDisplay().workArea).workArea;
    const point = preferences.position ?? { x: workArea.x + workArea.width - width + petLeft - 12, y: workArea.y + workArea.height - height + petTop - 12 };
    miniWindow.setBounds({ width, height, x: Math.round(Math.min(Math.max(point.x - petLeft, workArea.x), workArea.x + workArea.width - width)),
      y: Math.round(Math.min(Math.max(point.y - petTop, workArea.y), workArea.y + workArea.height - height)) });
  };
  const hideMini = (basePreferences = preferences, nextMotion = undefined) => {
    const nextPreferences = { ...basePreferences, miniOpen: false };
    save(nextPreferences);
    if (nextMotion !== undefined) reducedMotion = nextMotion;
    drag = null;
    if (miniWindow && !miniWindow.isDestroyed()) { miniWindow.setIgnoreMouseEvents(true, { forward: true }); miniWindow.hide(); }
    return notify();
  };
  const showMini = async (basePreferences = preferences, nextMotion = undefined, { focusForOnDemand = false } = {}) => {
    if (disposed) throw new Error("Pet manager has been disposed.");
    const nextSelected = basePreferences.selectedPetId;
    if (nextSelected !== null && !pets.some(pet => pet.id === nextSelected)) throw new Error(`Selected pet is unavailable: ${nextSelected}`);
    const nextPreferences = { ...basePreferences, miniOpen: true, petVisible: true };
    save(nextPreferences);
    if (nextMotion !== undefined) reducedMotion = nextMotion;
    if (!miniWindow || miniWindow.isDestroyed()) {
      const platformOptions = platform === "darwin"
        ? { type: "panel", enableLargerThanScreen: true, visualEffectState: "active" }
        : platform === "win32"
          ? { accentColor: false, roundedCorners: false, thickFrame: false }
          : {};
      miniWindow = new BrowserWindow({ width: preferences.size + 24, height: Math.ceil(preferences.size * 208 / 192) + 24,
        title: "Mini", transparent: true, backgroundColor: "#00000000", frame: false, resizable: false, hasShadow: false,
        alwaysOnTop: true, skipTaskbar: true, show: false, focusable: false, maximizable: false, minimizable: false, fullscreenable: false,
        ...platformOptions,
        webPreferences: { preload: path.join(__dirname, "pet-preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true } });
      miniWindow.setMenuBarVisibility(false);
      miniWindow.setAlwaysOnTop?.(true, "floating");
      if (platform === "darwin") {
        miniWindow.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      } else {
        miniWindow.setVisibleOnAllWorkspaces?.(true);
      }
      miniWindow.setIgnoreMouseEvents(true, { forward: true });
      miniWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      miniWindow.webContents.on("will-navigate", event => event.preventDefault());
      miniWindow.on("blur", () => {
        miniWindow.setFocusable(false);
        if (!disposed && !drag && preferences.petVisibility === "on-demand" && miniWindow && !miniWindow.isDestroyed() && miniWindow.isVisible()) {
          hideMini();
        }
      });
      miniWindow.on("closed", () => { miniWindow = null; drag = null; if (!disposed) { try { save({ ...preferences, miniOpen: false }); } catch { preferences = { ...preferences, miniOpen: false }; } notify(); } });
      attachDisplayListeners();
      positionMini();
      miniReady = miniWindow.loadFile(path.join(__dirname, "pet-window.html"));
    } else positionMini();
    await miniReady;
    if (focusForOnDemand || preferences.petVisibility === "on-demand") {
      miniWindow.setFocusable(true);
      if (typeof miniWindow.show === "function") miniWindow.show();
      else miniWindow.showInactive();
      if (typeof miniWindow.focus === "function") miniWindow.focus();
    } else {
      miniWindow.showInactive();
    }
    return notify();
  };
  const invokeAvatarOverlay = async () => {
    if (disposed) return getState();
    const isVisible = Boolean(miniWindow && !miniWindow.isDestroyed() && miniWindow.isVisible());
    if (isVisible) {
      return hideMini();
    }
    return showMini(preferences, undefined, { focusForOnDemand: preferences.petVisibility === "on-demand" });
  };
  const unregisterAvatarShortcut = () => {
    if (registeredAvatarShortcut && globalShortcut && typeof globalShortcut.unregister === "function") {
      try { globalShortcut.unregister(registeredAvatarShortcut); } catch { /* ignore */ }
    }
    registeredAvatarShortcut = null;
  };
  const applyOpenAvatarOverlayShortcut = (rawShortcut, { persistChange = true } = {}) => {
    if (rawShortcut !== null && rawShortcut !== undefined && typeof rawShortcut !== "string") {
      throw new Error("Open avatar overlay shortcut must be a string or null.");
    }
    const next = rawShortcut === null || rawShortcut === undefined ? null : rawShortcut.trim() || null;
    if (next === registeredAvatarShortcut && next === preferences.openAvatarOverlayShortcut) {
      avatarShortcutError = "";
      return getState();
    }
    const previousRegistered = registeredAvatarShortcut;
    if (next && next !== previousRegistered && globalShortcut && typeof globalShortcut.register === "function") {
      let registered = false;
      try {
        registered = Boolean(globalShortcut.register(next, () => { void invokeAvatarOverlay().catch(() => {}); }));
      } catch (error) {
        avatarShortcutError = error instanceof Error ? error.message : String(error);
        throw error;
      }
      if (!registered) {
        const error = new Error(`Open avatar overlay shortcut is already in use: ${next}`);
        avatarShortcutError = error.message;
        throw error;
      }
    }
    if (persistChange) {
      try {
        save({ ...preferences, openAvatarOverlayShortcut: next });
        if (typeof onShortcutPersisted === "function") {
          onShortcutPersisted({ openAvatarOverlayShortcut: next, petVisibility: preferences.petVisibility });
        }
      } catch (error) {
        if (next && next !== previousRegistered && globalShortcut && typeof globalShortcut.unregister === "function") {
          try { globalShortcut.unregister(next); } catch { /* ignore */ }
        }
        throw error;
      }
    } else {
      preferences = { ...preferences, openAvatarOverlayShortcut: next };
    }
    if (previousRegistered && previousRegistered !== next && globalShortcut && typeof globalShortcut.unregister === "function") {
      try { globalShortcut.unregister(previousRegistered); } catch { /* ignore */ }
    }
    registeredAvatarShortcut = next && globalShortcut && typeof globalShortcut.register === "function" ? next : null;
    avatarShortcutError = "";
    return notify();
  };
  const update = async patch => {
    for (const [key, value] of Object.entries(patch)) {
      if (key === "selectedPetId" && (value === null || typeof value === "string" && pets.some(pet => pet.id === value))) continue;
      if (key === "size" && Number.isInteger(value) && value >= 80 && value <= 224) continue;
      if ((key === "petVisible" || key === "reducedMotion") && typeof value === "boolean") continue;
      if (key === "petVisibility" && PET_VISIBILITY_MODES.has(value)) continue;
      if (key === "openAvatarOverlayShortcut" && (value === null || (typeof value === "string" && value.trim().length > 0))) continue;
      throw new Error(`Unsupported pet preference: ${key}`);
    }
    const { reducedMotion: nextMotion, openAvatarOverlayShortcut: nextShortcut, ...savedPatch } = patch;
    const hasShortcutUpdate = Object.hasOwn(patch, "openAvatarOverlayShortcut");
    if (hasShortcutUpdate) {
      applyOpenAvatarOverlayShortcut(nextShortcut, { persistChange: true });
    }
    const nextPreferences = { ...preferences, ...savedPatch };
    if (savedPatch.petVisible === false) return hideMini(nextPreferences, nextMotion);
    if (savedPatch.petVisible === true) return showMini(nextPreferences, nextMotion);
    if (Object.hasOwn(savedPatch, "petVisibility")) {
      save(nextPreferences);
      if (nextMotion !== undefined) reducedMotion = nextMotion;
      if (savedPatch.petVisibility === "on-demand" && miniWindow && !miniWindow.isDestroyed() && miniWindow.isVisible()) {
        return hideMini(nextPreferences, nextMotion);
      }
      if (savedPatch.petVisibility === "always-visible" && nextPreferences.petVisible && (!miniWindow || miniWindow.isDestroyed() || !miniWindow.isVisible())) {
        return showMini(nextPreferences, nextMotion);
      }
      if (miniWindow && !miniWindow.isDestroyed()) positionMini();
      return notify();
    }
    if (Object.keys(savedPatch).length > 0) save(nextPreferences);
    if (nextMotion !== undefined) reducedMotion = nextMotion;
    if (miniWindow && !miniWindow.isDestroyed()) positionMini();
    return notify();
  };
  const updateCustomPet = async (request) => {
    const payload = typeof request === "string" ? { id: request } : (request && typeof request === "object" ? request : {});
    const id = typeof payload.id === "string" ? payload.id.trim() : "";
    if (!id || !id.startsWith("custom:")) {
      throw new Error("Custom pet upgrade requires a custom pet id.");
    }
    let meta = customPetDirs.get(id);
    if (!meta) {
      await refresh();
      meta = customPetDirs.get(id);
    }
    if (!meta) {
      throw new Error(`Custom pet is unavailable: ${id}`);
    }
    const manifest = JSON.parse(await fs.promises.readFile(meta.manifestPath, "utf8"));
    const currentVersion = manifest.spriteVersionNumber ?? 1;
    const currentPet = pets.find((item) => item.id === id) || null;
    if (currentVersion === 2) {
      return {
        upgraded: false,
        alreadyLatest: true,
        id,
        pet: currentPet,
        state: getState(),
      };
    }

    let nextSpriteBytes = null;
    if (Buffer.isBuffer(payload.spritesheetBytes) || payload.spritesheetBytes instanceof Uint8Array) {
      nextSpriteBytes = Buffer.from(payload.spritesheetBytes);
    } else if (typeof payload.spritesheetDataUrl === "string" && payload.spritesheetDataUrl.trim()) {
      const match = payload.spritesheetDataUrl.trim().match(/^data:image\/(?:png|webp);base64,([A-Za-z0-9+/=]+)$/i);
      if (!match) throw new Error("Custom pet upgrade spritesheet data URL must be base64 PNG or WebP.");
      nextSpriteBytes = Buffer.from(match[1], "base64");
    } else if (typeof payload.spritesheetPath === "string" && payload.spritesheetPath.trim()) {
      const resolvedSource = path.resolve(meta.petRoot, payload.spritesheetPath.trim());
      const rel = path.relative(meta.petRoot, resolvedSource);
      if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new Error("Upgrade spritesheet path must stay inside the custom pet folder.");
      }
      nextSpriteBytes = await fs.promises.readFile(resolvedSource);
    }

    const inspectBytes = nextSpriteBytes || await fs.promises.readFile(meta.spritePath);
    const dims = imageDimensions(inspectBytes);
    if (dims.width !== 1536 || dims.height !== 2288) {
      if (nextSpriteBytes) {
        throw new Error(`Pet v2 requires a 1536×2288 spritesheet (received ${dims.width}×${dims.height}).`);
      }
      return {
        upgraded: false,
        requiresSpritesheetRegeneration: true,
        id,
        upgradeDirectoryPath: meta.petRoot,
        manifestPath: meta.manifestPath,
        currentVersion,
        targetVersion: 2,
        expectedDimensions: { width: 1536, height: 2288 },
        actualDimensions: { width: dims.width, height: dims.height },
      };
    }

    if (nextSpriteBytes) {
      const tempSprite = `${meta.spritePath}.upgrade-${Date.now()}.tmp`;
      await fs.promises.writeFile(tempSprite, nextSpriteBytes);
      await fs.promises.rename(tempSprite, meta.spritePath);
    }
    const nextManifest = {
      ...manifest,
      ...(typeof payload.displayName === "string" && payload.displayName.trim() ? { displayName: payload.displayName.trim() } : {}),
      ...(typeof payload.description === "string" ? { description: payload.description } : {}),
      spriteVersionNumber: 2,
      upgradedFromVersion: currentVersion,
      upgradedAt: new Date().toISOString(),
    };
    atomicWriteTextSync(meta.manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`);
    const nextState = await refresh();
    const updatedPet = nextState.pets.find((item) => item.id === id) || null;
    return {
      upgraded: true,
      id,
      pet: updatedPet,
      state: nextState,
    };
  };
  const requireMini = event => {
    if (!miniWindow || miniWindow.isDestroyed() || event.sender !== miniWindow.webContents) throw new Error("Pet action requires the Mini window.");
  };
  const setNotificationMuted = ({ conversationId, muted }) => {
    if (typeof conversationId !== "string" || !conversationId.trim() || typeof muted !== "boolean") throw new Error("Mini notification preferences require a conversation and boolean muted state.");
    const ids = new Set(preferences.mutedConversationIds);
    if (muted === ids.has(conversationId)) return getState();
    if (muted) ids.add(conversationId); else ids.delete(conversationId);
    const next = { ...preferences, mutedConversationIds: [...ids] };
    atomicWriteTextSync(preferencesFile, `${JSON.stringify(next, null, 2)}\n`);
    preferences = next;
    if (typeof onNotificationMutedChanged === "function") {
      try { onNotificationMutedChanged({ conversationId, muted, mutedConversationIds: [...next.mutedConversationIds] }); } catch { /* ignore */ }
    }
    return publishOwners(true);
  };
  ipcMain.handle(MINI_GET, event => { requireMini(event); return { ...getState(), locale: getLocale(), animations, layout: miniLayout() }; });
  ipcMain.handle(MINI_SPRITE, (event, id) => { requireMini(event); return getSprite(id); });
  ipcMain.handle(MINI_ACTION, (event, action, point) => {
    requireMini(event);
    if (action === "open-main") return onOpenMain();
    if (action === "dismiss-on-demand") {
      if (preferences.petVisibility === "on-demand") return hideMini();
      return getState();
    }
    if (action === "pointer-interaction") {
      if (!point || typeof point.enabled !== "boolean") throw new Error("Mini pointer interaction requires a boolean.");
      miniWindow.setIgnoreMouseEvents(!point.enabled, { forward: true }); return;
    }
    if (action === "open-task") {
      if (!point || !taskOwners.has(point.id)) throw new Error("Mini task is no longer available.");
      return onOpenTask(taskOwners.get(point.id), point.id);
    }
    if (action === "task-action") {
      const task = point && activity.tasks.find(task => task.id === point.taskId);
      const selected = task?.actions?.find(item => item.id === point.actionId);
      if (!selected) throw new Error("Mini request is no longer available.");
      if (selected.openInMainWindow) return onOpenTask(taskOwners.get(task.id), task.id);
      return onTaskAction(taskOwners.get(task.id), task.id, point.actionId);
    }
    if (action === "dismiss-task") {
      const task = point && activity.tasks.find(task => task.id === point.taskId);
      if (!task || task.turnKey !== point.turnKey) throw new Error("Mini notification has changed.");
      dismissedTurns.set(task.id, task.turnKey);
      return publishOwners();
    }
    if (action === "task-context-menu") {
      const task = point && activity.tasks.find(task => task.id === point.taskId);
      if (!task) throw new Error("Mini notification is no longer available.");
      const locale = getLocale();
      const sendMenuError = error => {
        try { miniWindow.webContents.send("minicode:pets:mini-error", error instanceof Error ? error.message : String(error)); } catch { /* ignore */ }
      };
      const muted = preferences.mutedConversationIds.includes(task.id);
      const stopAction = (task.actions ?? []).find(action => action.id.includes('"interrupt"'));
      const items = [
        {
          label: formatPetOverlayCopy(locale, "avatarOverlay.replyNotification", { title: task.title }),
          click: () => {
            miniWindow.setFocusable(true);
            miniWindow.focus();
            miniWindow.webContents.send("minicode:pets:mini-focus-followup", task.id);
          },
        },
        ...(stopAction ? [{
          label: formatPetOverlayCopy(locale, "avatarOverlay.stopNotification", { title: task.title }),
          click: () => {
            Promise.resolve(onTaskAction(taskOwners.get(task.id), task.id, stopAction.id)).catch(sendMenuError);
          },
        }] : []),
        {
          label: formatPetOverlayCopy(locale, muted ? "avatarOverlay.enablePetNotifications" : "avatarOverlay.muteThreadNotifications"),
          click: () => {
            try { setNotificationMuted({ conversationId: task.id, muted: !muted }); }
            catch (error) { sendMenuError(error); }
          },
        },
        {
          label: formatPetOverlayCopy(locale, "avatarOverlay.dismissNotification", { title: task.title }),
          click: () => {
            dismissedTurns.set(task.id, task.turnKey);
            publishOwners();
          },
        },
      ];
      Menu.buildFromTemplate(items).popup({ window: miniWindow });
      return;
    }
    if (action === "focus-followup") {
      if (!point || !activity.tasks.some(task => task.id === point.taskId && task.followUpAllowed)) throw new Error("This task cannot accept a follow-up.");
      miniWindow.setFocusable(true); miniWindow.focus(); return;
    }
    if (action === "task-followup") {
      const task = point && activity.tasks.find(task => task.id === point.taskId);
      if (!task?.followUpAllowed || typeof point.prompt !== "string" || !point.prompt.trim()) throw new Error("A follow-up needs an available task and message.");
      return onTaskFollowup(taskOwners.get(task.id), task.id, point.prompt);
    }
    if (action === "element-size-changed") {
      if (!point || !Number.isFinite(point.height) || point.height < 0) throw new Error("Mini content size must be a nonnegative height.");
      const height = Math.min(260, Math.ceil(point.height));
      if (height !== measuredNoticeHeight) { measuredNoticeHeight = height; notify(); }
      return;
    }
    if (action === "context-menu") {
      const locale = getLocale();
      const copy = petOverlayCopy(locale);
      const items = [
        { label: copy["petOverlay.settings"], click: () => onOpenSettings(getMainWindow()) },
        { label: copy["petOverlay.hideMini"], click: hideMini },
        { label: copy["petOverlay.closeMini"], click: hideMini },
      ];
      if (preferences.mutedConversationIds.length > 0) {
        items.push({
          label: copy["avatarOverlay.enablePetNotifications"],
          click: () => {
            for (const conversationId of [...preferences.mutedConversationIds]) setNotificationMuted({ conversationId, muted: false });
          },
        });
      }
      Menu.buildFromTemplate(items).popup({ window: miniWindow });
      return;
    }
    if (!["drag-start", "drag-move", "drag-end"].includes(action) || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error("Unknown Mini drag action.");
    if (action === "drag-start") { const bounds = miniWindow.getBounds(); drag = { x: point.x - bounds.x, y: point.y - bounds.y }; return; }
    if (!drag) return;
    const position = { x: Math.round(point.x - drag.x), y: Math.round(point.y - drag.y) };
    miniWindow.setPosition(position.x, position.y);
    if (action === "drag-end") {
      const previousPosition = preferences.position;
      const layout = miniLayout(); preferences.position = { x: position.x + layout.petLeft, y: position.y + layout.petTop };
      drag = null; positionMini(); const bounds = miniWindow.getBounds();
      const nextPreferences = { ...preferences, position: { x: bounds.x + layout.petLeft, y: bounds.y + layout.petTop } };
      preferences.position = previousPosition;
      save(nextPreferences);
    }
  });
  const publishOwners = (forceNotify = false) => {
    const priority = { waiting: 0, failed: 1, review: 2, running: 3 };
    const tasks = new Map();
    taskOwners = new Map();
    for (const [ownerId, owner] of activityOwners) for (const task of owner.tasks) {
      const previous = tasks.get(task.id);
      if (!previous || priority[task.status] < priority[previous.status]
        || priority[task.status] === priority[previous.status] && (task.actions?.length || 0) >= (previous.actions?.length || 0)) {
        tasks.set(task.id, task); taskOwners.set(task.id, ownerId);
      }
    }
    const now = Date.now();
    const durations = { failed: 3_600_000, waiting: 86_400_000, review: 604_800_000 };
    let expiresAt = null;
    const visible = [...tasks.values()].filter(task => {
      if (preferences.mutedConversationIds.includes(task.id) || dismissedTurns.has(task.id) && dismissedTurns.get(task.id) === task.turnKey) return false;
      const deadline = task.status === "running" || task.updatedAt === undefined ? null : task.updatedAt + durations[task.status];
      if (deadline !== null && deadline <= now) return false;
      if (deadline !== null && (expiresAt === null || deadline < expiresAt)) expiresAt = deadline;
      return true;
    });
    if (expiryTimer !== null) clearTimeout(expiryTimer);
    expiryTimer = expiresAt === null ? null : setTimeout(() => { expiryTimer = null; publishOwners(); }, expiresAt - now);
    expiryTimer?.unref?.();
    const next = { ...Object.fromEntries(activityFlags.map(key => [key, [...activityOwners.values()].some(owner => owner[key])])),
      tasks: visible.sort((left, right) => (right.sortAt ?? right.updatedAt ?? 0) - (left.sortAt ?? left.updatedAt ?? 0) || left.id.localeCompare(right.id)) };
    if (JSON.stringify(activity) === JSON.stringify(next)) return forceNotify ? notify() : getState();
    if (JSON.stringify(activity.tasks) !== JSON.stringify(next.tasks)) measuredNoticeHeight = null;
    activity = next; return notify();
  };
  return {
    getState,
    getSprite,
    refresh,
    startWatching,
    stopWatching,
    update,
    updateCustomPet,
    setNotificationMuted,
    setOpenAvatarOverlayShortcut: (shortcut) => applyOpenAvatarOverlayShortcut(shortcut, { persistChange: true }),
    invokeAvatarOverlay,
    syncLocale() { return notify(); },
    async initialize() {
      if (fs.existsSync(preferencesFile)) {
        try {
          const parsed = JSON.parse(await fs.promises.readFile(preferencesFile, "utf8"));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("Invalid pet preferences JSON root.");
          }
          const next = { ...preferences, ...parsed };
          if (!Array.isArray(next.mutedConversationIds) || next.mutedConversationIds.some(id => typeof id !== "string")) {
            next.mutedConversationIds = [];
          }
          if (!Number.isInteger(next.size) || next.size < 80 || next.size > 224) {
            next.size = preferences.size;
          }
          if (typeof next.petVisible !== "boolean") next.petVisible = true;
          if (!PET_VISIBILITY_MODES.has(next.petVisibility)) next.petVisibility = "always-visible";
          if (next.openAvatarOverlayShortcut !== null && (typeof next.openAvatarOverlayShortcut !== "string" || !next.openAvatarOverlayShortcut.trim())) {
            next.openAvatarOverlayShortcut = null;
          }
          if (typeof next.miniOpen !== "boolean") next.miniOpen = false;
          if (next.selectedPetId !== null && typeof next.selectedPetId !== "string") next.selectedPetId = "codex";
          preferences = next;
          recoveryIssues = [];
        } catch (error) {
          // DTX-09: Recover gracefully from corrupt pets-settings.json so all minicode:pets:* IPCs remain functional.
          recoveryIssues = [`${preferencesFile}: recovered from corrupt settings (${error?.message || error})`];
          issues = [...recoveryIssues];
          try {
            fs.renameSync(preferencesFile, `${preferencesFile}.corrupt-${Date.now()}`);
          } catch { /* ignore quarantine error */ }
          preferences = { selectedPetId: "codex", size: 112, petVisible: true, petVisibility: "always-visible", openAvatarOverlayShortcut: null, miniOpen: false, position: null, mutedConversationIds: [] };
        }
      }
      if (preferences.openAvatarOverlayShortcut) {
        try {
          applyOpenAvatarOverlayShortcut(preferences.openAvatarOverlayShortcut, { persistChange: false });
        } catch (error) {
          avatarShortcutError = error instanceof Error ? error.message : String(error);
        }
      }
      const state = await refresh();
      if (!disposed) startWatching();
      return state;
    },
    openMini: async (context = null) => {
      const state = await showMini(preferences);
      if (context?.conversationId && miniWindow && !miniWindow.isDestroyed()) {
        miniWindow.webContents.send(MINI_STATE, {
          ...state,
          locale: getLocale(),
          animations,
          layout: miniLayout(),
          pipContext: {
            conversationId: context.conversationId,
            title: typeof context.frame?.title === "string" ? context.frame.title : "",
          },
        });
      }
      return state;
    },
    restoreMini: () => (preferences.miniOpen && preferences.petVisibility !== "on-demand") ? showMini() : Promise.resolve(getState()),
    toggleMini: () => getState().miniOpen ? Promise.resolve(hideMini()) : showMini(preferences, undefined, { focusForOnDemand: preferences.petVisibility === "on-demand" }),
    async openFolder() { await fs.promises.mkdir(petDirectory, { recursive: true }); const error = await shell.openPath(petDirectory); if (error) throw new Error(error); return getState(); },
    publishActivity(next, ownerId) {
      for (const key of activityFlags) if (typeof next[key] !== "boolean") throw new Error(`Pet activity requires ${key}.`);
      if (!Array.isArray(next.tasks) || next.tasks.some(task => !task || typeof task.id !== "string" || typeof task.title !== "string" || !["running", "waiting", "failed", "review"].includes(task.status)
        || task.followUpAllowed !== undefined && typeof task.followUpAllowed !== "boolean"
        || task.turnKey !== undefined && typeof task.turnKey !== "string"
        || task.updatedAt !== undefined && !Number.isFinite(task.updatedAt) || task.sortAt !== undefined && !Number.isFinite(task.sortAt)
        || task.detail !== undefined && typeof task.detail !== "string" || task.actions !== undefined && (!Array.isArray(task.actions) || task.actions.some(action => !action || typeof action.id !== "string" || typeof action.label !== "string"
          || action.openInMainWindow !== undefined && typeof action.openInMainWindow !== "boolean")))) throw new Error("Pet activity requires real task identities, states and request actions.");
      activityOwners.set(ownerId, next); return publishOwners();
    },
    releaseActivity(ownerId) { activityOwners.delete(ownerId); return publishOwners(); },
    dispose() { disposed = true; stopWatching(); unregisterAvatarShortcut(); detachDisplayListeners(); if (expiryTimer !== null) clearTimeout(expiryTimer); expiryTimer = null; ipcMain.removeHandler(MINI_GET); ipcMain.removeHandler(MINI_SPRITE); ipcMain.removeHandler(MINI_ACTION); if (miniWindow && !miniWindow.isDestroyed()) miniWindow.destroy(); },
  };
}

module.exports = { createPetManager, BUILTIN_PETS, PET_VISIBILITY_MODES, imageDimensions, readCustomPet };
