"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { atomicWriteTextSync } = require("./utils");
const { copyDirectoryAllowDecryptedDestinationOnEncryptionFailure } = require("./platform-resilience");

let autoUpdater = null;
let appRef = null;
let getMainWindows = () => [];
let getWindowRecord = () => null;
let appendDesktopLog = () => {};
let initialized = false;
let healthFile = "";
let currentVersion = "";
let updateHealth = {};
// The installer path and Squirrel's local update server belong to this
// process. A persisted download still needs electron-updater's cache check.
let downloadConfirmed = false;
let lastStatus = { status: "idle", sequence: 0 };
let getActivePtySessions = () => [];
let getActiveDownloadIds = () => [];
let getVoiceRestartBlockers = () => [];
const windowActivities = new Map();
const pendingActivityRequests = new Map();
let installInFlight = false;
let checkInFlight = null;
let downloadInFlight = null;
let initialCheckTimer = null;
let periodicCheckTimer = null;
let idleUpdateInstaller = null;
let statusSequence = 0;
let prepareRollback = null;
let completeRollback = null;
let getPreferences = () => ({});
let onStatusChanged = () => {};
let lastNotifiedStatus = "";
// A build without an Authenticode signature packages this marker next to
// app-update.yml (see release-build.config.cjs).
const UNSIGNED_BUILD_MARKER = "UNSIGNED_BUILD";
let codeSigned = true;

function detectCodeSigning() {
  // Only Windows installers opt out of Authenticode. A stale marker from
  // another target must never change the native updater's verification.
  if (process.platform !== "win32") return true;
  const resourcesPath = String(process.resourcesPath || "");
  return !(resourcesPath && fs.existsSync(path.join(resourcesPath, UNSIGNED_BUILD_MARKER)));
}

function autoDownloadEnabled() {
  try {
    return Boolean(getPreferences()?.autoDownloadUpdates);
  } catch {
    return false;
  }
}

const UPDATE_ACTIVITY_FIELDS = [
  "activeTurns",
  "sideChatStreams",
  "pendingPrompts",
  "uploadingAttachments",
  "dirtyEditors",
  "backgroundTasks",
  "pendingDrafts",
  "draftStates",
];
const UPDATE_ACTIVITY_MAX_ITEMS = 1000;
const UPDATE_ACTIVITY_MAX_ID_CHARS = 4096;
const UPDATE_ACTIVITY_STALE_MS = 15_000;
const UPDATE_ACTIVITY_REQUEST_TIMEOUT_MS = 3_000;
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

function normalizeActivityIds(value, field) {
  if (!Array.isArray(value)) {
    throw new Error(`Update activity field ${field} must be an array.`);
  }
  if (value.length > UPDATE_ACTIVITY_MAX_ITEMS) {
    throw new Error(`Update activity field ${field} exceeds ${UPDATE_ACTIVITY_MAX_ITEMS} items.`);
  }
  const normalized = value.map((item) => {
    if (typeof item !== "string") {
      throw new Error(`Update activity field ${field} contains a non-string identifier.`);
    }
    const id = item.trim();
    if (!id || id.length > UPDATE_ACTIVITY_MAX_ID_CHARS || id.includes("\0")) {
      throw new Error(`Update activity field ${field} contains an invalid identifier.`);
    }
    return id;
  });
  return [...new Set(normalized)].sort();
}

function normalizeUpdateActivitySnapshot(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Update activity snapshot must be an object.");
  }
  const revision = Number(value.revision);
  if (!Number.isSafeInteger(revision) || revision <= 0) {
    throw new Error("Update activity revision must be a positive safe integer.");
  }
  const rendererInstanceId = typeof value.rendererInstanceId === "string"
    ? value.rendererInstanceId.trim()
    : "";
  if (!rendererInstanceId || rendererInstanceId.length > 200 || rendererInstanceId.includes("\0")) {
    throw new Error("Update activity renderer instance is invalid.");
  }
  if (typeof value.runtimeReady !== "boolean") {
    throw new Error("Update activity runtimeReady must be a boolean.");
  }
  const normalized = { revision, rendererInstanceId, runtimeReady: value.runtimeReady };
  for (const field of UPDATE_ACTIVITY_FIELDS) {
    normalized[field] = normalizeActivityIds(value[field], field);
  }
  return normalized;
}

function acceptUpdateActivitySnapshot(current, value) {
  const normalized = normalizeUpdateActivitySnapshot(value);
  if (
    current
    && normalized.rendererInstanceId === current.rendererInstanceId
    && normalized.revision <= current.revision
  ) {
    return { accepted: false, snapshot: current };
  }
  return { accepted: true, snapshot: normalized };
}

function normalizeActivePtySessions(value) {
  if (!Array.isArray(value)) {
    throw new Error("Active terminal query did not return an array.");
  }
  return value.map((item) => {
    const sessionId = String(item?.session_id || item?.sessionId || "").trim();
    const conversationId = String(item?.conversation_id || item?.conversationId || "").trim();
    if (!sessionId || !conversationId) {
      throw new Error("Active terminal query returned an unowned session.");
    }
    return { sessionId, conversationId };
  }).sort((left, right) => (
    left.sessionId.localeCompare(right.sessionId)
    || left.conversationId.localeCompare(right.conversationId)
  ));
}

function updateCheck(code, severity, message, details = {}) {
  return {
    code,
    severity,
    message,
    ...(Object.keys(details).length > 0 ? { details } : {}),
  };
}

function buildUpdatePreflight({
  reason = "idle",
  activity = null,
  activePtys = [],
  activeDownloadIds = [],
  voiceBlockers = [],
  ptyError = "",
  updateReady = false,
  readyVersion = "",
  installLocked = false,
  activityStale = false,
  activityInvalid = "",
  windowInstances = [],
} = {}) {
  const installReason = reason === "user" ? "user" : "idle";
  const checks = [];
  const version = String(readyVersion || "").trim();
  checks.push(updateReady && version
    ? updateCheck("update.ready", "pass", `Update ${version} is ready to install.`)
    : updateCheck("update.not_ready", "blocking", "Download an update before installing it."));
  checks.push(installLocked
    ? updateCheck("install.locked", "blocking", "Another update installation is already in progress.")
    : updateCheck("install.unlocked", "pass", "No update installation is in progress."));

  let normalizedActivity = null;
  if (activityInvalid) {
    checks.push(updateCheck("activity.invalid", "blocking", "The app activity snapshot is not valid.", { reason: activityInvalid }));
  } else if (!activity) {
    checks.push(updateCheck("activity.unknown", "blocking", "The app activity snapshot is not initialized."));
  } else {
    try {
      normalizedActivity = normalizeUpdateActivitySnapshot(activity);
      checks.push(normalizedActivity.runtimeReady
        ? updateCheck("runtime.ready", "pass", "Runtime session restore is complete.")
        : updateCheck("runtime.not_ready", "blocking", "Runtime session restore is not complete."));
      checks.push(activityStale
        ? updateCheck("activity.stale", "blocking", "The app activity snapshot is stale.")
        : updateCheck("activity.fresh", "pass", "The app activity snapshot is fresh."));
      const activityChecks = [
        ["activeTurns", "turn.running", "Agent turns are still running."],
        ["sideChatStreams", "side_chat.running", "Side chat responses are still running."],
        ["pendingPrompts", "prompt.pending", "Approval or user-input prompts are still pending."],
        ["uploadingAttachments", "attachment.uploading", "Attachments are still uploading."],
        ["dirtyEditors", "editor.dirty", "Editor tabs contain unsaved changes."],
        ["backgroundTasks", "task.running", "Background tasks are still running."],
        ["pendingDrafts", "draft.pending", "Draft changes are still being saved or recovered."],
      ];
      // Codex getLocalUpdatePlan().warn: active-turn / active-runtime /
      // pending-request only warn for explicit user installs, which then ask
      // for confirmation; idle installs keep treating them as blocking.
      const userWarnings = new Set(["activeTurns", "sideChatStreams", "pendingPrompts"]);
      for (const [field, code, message] of activityChecks) {
        const items = normalizedActivity[field];
        const severity = installReason === "user" && userWarnings.has(field) ? "warning" : "blocking";
        checks.push(items.length > 0
          ? updateCheck(code, severity, message, { count: items.length, ids: items })
          : updateCheck(`${code}.clear`, "pass", `${message.slice(0, -1)} check passed.`));
      }
    } catch (error) {
      checks.push(updateCheck("activity.invalid", "blocking", error.message));
    }
  }

  let normalizedPtys = [];
  if (ptyError) {
    checks.push(updateCheck("pty.unknown", "blocking", "Active terminal sessions could not be verified.", { error: String(ptyError) }));
  } else {
    try {
      normalizedPtys = normalizeActivePtySessions(activePtys);
      checks.push(normalizedPtys.length > 0
        ? updateCheck("pty.running", installReason === "user" ? "warning" : "blocking", "Terminal sessions are still running.", { count: normalizedPtys.length, sessions: normalizedPtys })
        : updateCheck("pty.clear", "pass", "No terminal sessions are running."));
    } catch (error) {
      checks.push(updateCheck("pty.invalid", "blocking", error.message));
    }
  }

  const downloads = [...activeDownloadIds].sort();
  checks.push(downloads.length > 0
    ? updateCheck("download.active", "blocking", "Browser downloads are still active.", { count: downloads.length, ids: downloads })
    : updateCheck("download.clear", "pass", "No browser downloads are active."));
  const normalizedVoiceBlockers = Array.isArray(voiceBlockers)
    ? [...new Set(voiceBlockers.map((entry) => String(entry || "").trim()).filter(Boolean))].sort()
    : [];
  checks.push(normalizedVoiceBlockers.length > 0
    ? updateCheck("voice.active", "blocking", "A desktop voice chat or transfer is still active.", { count: normalizedVoiceBlockers.length, blockers: normalizedVoiceBlockers })
    : updateCheck("voice.clear", "pass", "No desktop voice chat is active."));
  const fingerprintPayload = {
    reason: installReason,
    version,
    updateReady: Boolean(updateReady),
    activity: normalizedActivity ? Object.fromEntries(
      Object.entries(normalizedActivity).filter(([key]) => !["revision", "rendererInstanceId"].includes(key)),
    ) : null,
    activePtys: normalizedPtys,
    activeDownloadIds: downloads,
    voiceBlockers: normalizedVoiceBlockers,
    windowInstances: [...windowInstances].sort(),
  };
  const fingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify(fingerprintPayload))
    .digest("hex");
  return {
    allowed: !checks.some((check) => check.severity === "blocking"),
    checks,
    fingerprint,
    version,
  };
}

function emit(status, detail = {}) {
  lastStatus = { status, sequence: ++statusSequence, codeSigned, ...detail };
  for (const mainWindow of getMainWindows()) {
    mainWindow.webContents.send("minicode:update:status", lastStatus);
  }
  // Menus only need to follow status transitions, not every progress tick.
  if (status !== lastNotifiedStatus) {
    lastNotifiedStatus = status;
    try {
      onStatusChanged({ ...lastStatus });
    } catch (error) {
      appendDesktopLog(`[updater] status listener failed: ${error.message}`);
    }
  }
}

function getStatus() {
  return { codeSigned, ...lastStatus };
}

// Transport messages and stacks can contain signed URLs, headers and response
// bodies. Only bounded diagnostics may reach logs, IPC or update-health.json.
const updateErrorCodes = new Set([
  "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "ETIMEDOUT", "ENOSPC", "EACCES", "EPERM",
  "ERR_CHECKSUM_MISMATCH", "ERR_UPDATER_INVALID_SIGNATURE", "ERR_UPDATER_INVALID_VERSION",
  "ERR_UPDATER_INVALID_CHANNEL", "ERR_UPDATER_WEB_INSTALLER_DISABLED",
]);
function reportUpdateFailure(error, operation, since = statusSequence) {
  // AppUpdater typically emits an error and then rejects the same operation.
  if (statusSequence > since && lastStatus.message && (lastStatus.status === "error" || lastStatus.status === "ready")) {
    return new Error(lastStatus.message);
  }
  const http = error?.statusCode;
  const code = error?.code;
  const reason = Number.isInteger(http) && http >= 400 && http < 600
    ? `HTTP ${http}` : updateErrorCodes.has(code) ? code : "";
  const message = operation === "installation" && error?.message === "No update filepath provided, can't quit and install"
    ? "No update filepath provided, can't quit and install"
    : `Update ${operation} failed${reason ? " (" + reason + ")" : ""}.`;
  appendDesktopLog(`[updater] ${message}`);
  if (installInFlight && updateHealth.status === "installing") recordInstallFailure(message);
  const readyVersion = downloadedUpdateVersion();
  emit(readyVersion ? "ready" : "error", { ...(readyVersion ? { version: readyVersion } : {}), message });
  return new Error(message);
}

function downloadedUpdateVersion() {
  return downloadConfirmed && updateHealth.status === "downloaded"
    ? String(updateHealth.pending_version || "").trim()
    : "";
}

function validatedFeedUrl(rawFeedUrl) {
  const feedUrl = String(rawFeedUrl || "").trim();
  if (!feedUrl) return "";
  let parsed;
  try {
    parsed = new URL(feedUrl);
  } catch {
    throw new Error("Invalid update feed URL.");
  }
  const allowInsecure = process.env.MINICODE_ALLOW_INSECURE_UPDATE_FEED === "1";
  const isLoopback = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname.toLowerCase());
  if (parsed.protocol !== "https:" && !(allowInsecure && isLoopback && parsed.protocol === "http:")) {
    throw new Error("Update feed must use HTTPS; insecure feeds are limited to explicit loopback testing.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Update feed URLs cannot contain credentials.");
  }
  const allowedHosts = String(process.env.MINICODE_UPDATE_ALLOWED_HOSTS || "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  if (allowedHosts.length > 0 && !allowedHosts.includes(parsed.hostname.toLowerCase())) {
    throw new Error("Update feed host is not allowlisted.");
  }
  // A trailing slash in a signed query belongs to the credential, not the path.
  return parsed.search || parsed.hash ? parsed.toString() : parsed.toString().replace(/\/$/, "");
}

function readHealthState(filePath) {
  try {
    const value = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function writeHealthState(filePath, value) {
  if (!filePath) return;
  atomicWriteTextSync(filePath, JSON.stringify(value, null, 2));
}

function safeVersionSegment(version) {
  return String(version || "unknown").replace(/[^A-Za-z0-9._-]/g, "_");
}

function isPathWithin(rootPath, candidatePath) {
  const root = path.resolve(rootPath);
  const candidate = path.resolve(candidatePath);
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function rollbackStoreRoot(app) {
  return path.join(app.getPath("userData"), "update-backups");
}

function expectedRollbackDirectory(app, version) {
  return path.join(rollbackStoreRoot(app), safeVersionSegment(version));
}

function resolveRollbackInstallRoot(executablePath, platform = process.platform) {
  const resolvedExecutable = path.resolve(executablePath);
  const exeDirectory = path.dirname(resolvedExecutable);
  // On macOS, app.getPath("exe") points to `<App>.app/Contents/MacOS/<Binary>`.
  // Backing up only `Contents/MacOS` omits Frameworks/, Resources/, and Info.plist,
  // causing automatic rollback launch to fail immediately. Copy the full `.app` bundle root.
  const contentsDir = path.dirname(exeDirectory);
  const bundleRoot = path.dirname(contentsDir);
  const isMacAppBundle = (
    path.basename(exeDirectory).toLowerCase() === "macos"
    && path.basename(contentsDir).toLowerCase() === "contents"
    && /\.app$/i.test(path.basename(bundleRoot))
  );
  if (isMacAppBundle) {
    return bundleRoot;
  }
  if (platform === "darwin" && /\.app$/i.test(path.basename(exeDirectory))) {
    return exeDirectory;
  }
  return exeDirectory;
}

async function createRollbackBackup(app) {
  const executablePath = path.resolve(app.getPath("exe"));
  const installRoot = resolveRollbackInstallRoot(executablePath);
  const backupStore = rollbackStoreRoot(app);
  if (isPathWithin(installRoot, backupStore)) {
    throw new Error("Rollback storage cannot be placed inside the active installation.");
  }

  const backupDirectory = expectedRollbackDirectory(app, currentVersion);
  const executableRelativePath = path.relative(installRoot, executablePath);
  if (!executableRelativePath || executableRelativePath.startsWith("..") || path.isAbsolute(executableRelativePath)) {
    throw new Error("Cannot derive a safe rollback executable path.");
  }
  const backupExecutable = path.resolve(backupDirectory, executableRelativePath);
  if (fs.existsSync(backupExecutable)) {
    return { backupDirectory, executableRelativePath };
  }

  const stagingDirectory = `${backupDirectory}.staging-${process.pid}`;
  if (!isPathWithin(backupStore, stagingDirectory) || !isPathWithin(backupStore, backupDirectory)) {
    throw new Error("Rollback backup path escaped its storage root.");
  }
  await fs.promises.mkdir(backupStore, { recursive: true });
  await fs.promises.rm(stagingDirectory, { recursive: true, force: true });
  await copyDirectoryAllowDecryptedDestinationOnEncryptionFailure({
    source: installRoot,
    destination: stagingDirectory,
    copy: () => fs.promises.cp(installRoot, stagingDirectory, {
      recursive: true,
      force: true,
      errorOnExist: false,
      verbatimSymlinks: true,
    }),
    logger: (...args) => {
      try {
        if (typeof appendDesktopLog === "function") {
          appendDesktopLog(...args);
        }
      } catch {
        // Logging failure must not abort EFS streaming fallback.
      }
    },
  });
  if (!fs.existsSync(path.resolve(stagingDirectory, executableRelativePath))) {
    await fs.promises.rm(stagingDirectory, { recursive: true, force: true });
    throw new Error("Rollback backup is incomplete: executable is missing.");
  }
  await fs.promises.rm(backupDirectory, { recursive: true, force: true });
  await fs.promises.rename(stagingDirectory, backupDirectory);
  return { backupDirectory, executableRelativePath };
}

function resolveRollbackExecutable(app, state) {
  const previousVersion = String(state.previous_version || "");
  if (!previousVersion) return "";
  const expectedDirectory = path.resolve(expectedRollbackDirectory(app, previousVersion));
  const storedDirectory = path.resolve(String(state.rollback_backup_dir || expectedDirectory));
  if (storedDirectory !== expectedDirectory) return "";
  const relativeExecutable = String(state.rollback_executable_relative || "");
  if (!relativeExecutable || relativeExecutable.startsWith("..") || path.isAbsolute(relativeExecutable)) return "";
  const executable = path.resolve(expectedDirectory, relativeExecutable);
  if (!isPathWithin(expectedDirectory, executable) || !fs.existsSync(executable)) return "";
  return executable;
}

async function prepareRollbackData({ pythonCommand, backendRoot, stateRoot }, spawnProcess = spawn) {
  const environment = { ...process.env, MINICODE_STATE_ROOT: stateRoot,
    PYTHONPATH: backendRoot, PYTHONNOUSERSITE: "1", PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
  delete environment.PYTHONHOME;
  const child = spawnProcess(pythonCommand, ["-B", "-m", "backend.bootstrap.prepare_rollback", "--state-root", stateRoot], {
    cwd: backendRoot, env: environment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Rollback compatibility preparation failed (${signal || code}): ${stderr.trim() || stdout.trim()}`));
    });
  });
  const receipt = JSON.parse(stdout.trim());
  if (receipt.ok !== true) throw new Error("Rollback compatibility preparation did not confirm a committed projection.");
  return receipt;
}

async function attemptAutomaticRollback(app, state, prepare = prepareRollback) {
  const executable = resolveRollbackExecutable(app, state);
  if (!executable) return false;
  updateHealth = {
    ...state,
    status: "recovery_required",
    rollback_prepare_started_at: new Date().toISOString(),
  };
  writeHealthState(healthFile, updateHealth);
  emit("recovery_required", {
    version: state.previous_version || "",
    failedVersion: state.pending_version || currentVersion,
  });

  const environment = { ...process.env };
  delete environment.ELECTRON_RUN_AS_NODE;
  environment.MINICODE_ROLLBACK_FROM_VERSION = String(state.pending_version || currentVersion);

  let lockReleased = false;
  try {
    if (typeof prepare !== "function") throw new Error("Rollback preparation is unavailable.");
    const receipt = await prepare(app, state);
    updateHealth = { ...updateHealth, rollback_data_prepared_at: new Date().toISOString(), rollback_data_preparation: receipt,
      rollback_launch_started_at: new Date().toISOString() };
    writeHealthState(healthFile, updateHealth);
    emit("rollback_launching", { version: state.previous_version || "", failedVersion: state.pending_version || currentVersion });
    if (typeof app.releaseSingleInstanceLock === "function") {
      app.releaseSingleInstanceLock();
      lockReleased = true;
    }
    const child = spawn(executable, [], {
      cwd: path.dirname(executable),
      detached: true,
      stdio: "ignore",
      env: environment,
      windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
    if (completeRollback) completeRollback();
    app.quit();
    return true;
  } catch (error) {
    if (lockReleased && typeof app.requestSingleInstanceLock === "function") {
      app.requestSingleInstanceLock();
    }
    updateHealth = { ...updateHealth, status: "recovery_required", rollback_error: error.message };
    writeHealthState(healthFile, updateHealth);
    appendDesktopLog(`[updater] automatic rollback launch failed: ${error.message}`);
    emit("recovery_required", {
      version: currentVersion,
      previousVersion: state.previous_version || "",
      message: error.message,
    });
    if (completeRollback) completeRollback();
    throw error;
  }
}

function beginBootHealthCheck(app) {
  downloadConfirmed = false;
  healthFile = path.join(app.getPath("userData"), "update-health.json");
  currentVersion = String(app.getVersion() || "");
  updateHealth = readHealthState(healthFile);
  if (
    updateHealth.pending_version === currentVersion
    && ["installing", "booting"].includes(updateHealth.status)
  ) {
    const previousStatus = updateHealth.status;
    const attempts = Number(updateHealth.boot_attempts || 0) + 1;
    updateHealth = {
      ...updateHealth,
      // State, not a guessed retry threshold, is authoritative: installing
      // enters the first boot; seeing booting again means that boot never
      // crossed markHealthy(), so the previous version must be restored.
      status: previousStatus === "booting" ? "recovery_required" : "booting",
      boot_attempts: attempts,
      last_boot_at: new Date().toISOString(),
    };
    writeHealthState(healthFile, updateHealth);
  } else if (
    updateHealth.pending_version
    && updateHealth.previous_version === currentVersion
    && updateHealth.status === "recovery_required"
  ) {
    updateHealth = {
      ...updateHealth,
      status: "rolled_back",
      rolled_back_at: new Date().toISOString(),
    };
    writeHealthState(healthFile, updateHealth);
  }
  return updateHealth;
}

const IDLE_UPDATE_POLL_INTERVAL_MS = 60_000;
const IDLE_UPDATE_THRESHOLD_SECONDS = 30 * 60;
const IDLE_UPDATE_MAX_ATTEMPTS = 3;

class IdleUpdateInstaller {
  constructor({
    powerMonitor = null,
    getPreferences: readPrefs = () => ({}),
    isUpdateReady = () => false,
    getReadyVersion = () => "",
    preflight: runPreflight = async () => ({ allowed: false }),
    install: runInstall = async () => ({ installed: false }),
    stateFile = "",
    logger = () => {},
    pollIntervalMs = IDLE_UPDATE_POLL_INTERVAL_MS,
    idleThresholdSeconds = IDLE_UPDATE_THRESHOLD_SECONDS,
    maxAttemptsPerVersion = IDLE_UPDATE_MAX_ATTEMPTS,
    timers = globalThis,
    now = Date.now,
  } = {}) {
    this.powerMonitor = powerMonitor;
    this.getPreferences = readPrefs;
    this.isUpdateReady = isUpdateReady;
    this.getReadyVersion = getReadyVersion;
    this.preflight = runPreflight;
    this.install = runInstall;
    this.stateFile = stateFile;
    this.logger = logger;
    this.pollIntervalMs = pollIntervalMs;
    this.idleThresholdSeconds = idleThresholdSeconds;
    this.maxAttemptsPerVersion = maxAttemptsPerVersion;
    this.timers = timers;
    this.now = now;
    this.suspended = false;
    this.screenLocked = false;
    this.screenLockedAt = 0;
    this.inFlight = false;
    this.disposed = false;
    this.pollTimer = null;
    this.lastCheckResult = null;
    this.attemptState = this.loadAttemptState();
    this._onSuspend = () => { this.suspended = true; };
    this._onResume = () => { this.suspended = false; };
    this._onLockScreen = () => { this.screenLocked = true; this.screenLockedAt = this.now(); };
    this._onUnlockScreen = () => { this.screenLocked = false; this.screenLockedAt = 0; };
  }

  loadAttemptState() {
    if (!this.stateFile) return { version: "", attempts: 0, lastAttemptAt: 0, lastError: "" };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      if (parsed && typeof parsed === "object") {
        return {
          version: String(parsed.version || ""),
          attempts: Number.isFinite(Number(parsed.attempts)) ? Number(parsed.attempts) : 0,
          lastAttemptAt: Number.isFinite(Number(parsed.lastAttemptAt)) ? Number(parsed.lastAttemptAt) : 0,
          lastError: String(parsed.lastError || ""),
        };
      }
    } catch {
      // Fresh state file.
    }
    return { version: "", attempts: 0, lastAttemptAt: 0, lastError: "" };
  }

  saveAttemptState() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      atomicWriteTextSync(this.stateFile, `${JSON.stringify(this.attemptState, null, 2)}\n`);
    } catch (error) {
      this.logger(`[updater:idle] failed to persist attempt state: ${error?.message || error}`);
    }
  }

  start() {
    if (this.disposed || this.pollTimer) return;
    if (this.powerMonitor && typeof this.powerMonitor.on === "function") {
      this.powerMonitor.on("suspend", this._onSuspend);
      this.powerMonitor.on("resume", this._onResume);
      this.powerMonitor.on("lock-screen", this._onLockScreen);
      this.powerMonitor.on("unlock-screen", this._onUnlockScreen);
    }
    if (typeof this.timers.setInterval === "function" && Number.isFinite(this.pollIntervalMs) && this.pollIntervalMs > 0) {
      this.pollTimer = this.timers.setInterval(() => {
        void this.checkForIdleUpdate().catch(error => {
          this.logger(`[updater:idle] check failed: ${error?.message || error}`);
        });
      }, this.pollIntervalMs);
      this.pollTimer?.unref?.();
    }
  }

  dispose() {
    this.disposed = true;
    if (this.pollTimer && typeof this.timers.clearInterval === "function") {
      this.timers.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.powerMonitor && typeof this.powerMonitor.removeListener === "function") {
      this.powerMonitor.removeListener("suspend", this._onSuspend);
      this.powerMonitor.removeListener("resume", this._onResume);
      this.powerMonitor.removeListener("lock-screen", this._onLockScreen);
      this.powerMonitor.removeListener("unlock-screen", this._onUnlockScreen);
    }
  }

  isEnabled() {
    try {
      return Boolean(this.getPreferences()?.autoInstallUpdatesWhenIdle);
    } catch {
      return false;
    }
  }

  getIdleSeconds() {
    let osIdle = 0;
    try {
      if (this.powerMonitor && typeof this.powerMonitor.getSystemIdleTime === "function") {
        const val = Number(this.powerMonitor.getSystemIdleTime());
        if (Number.isFinite(val) && val >= 0) osIdle = val;
      }
    } catch {
      osIdle = 0;
    }
    const lockIdle = this.screenLocked && this.screenLockedAt > 0
      ? Math.max(0, Math.floor((this.now() - this.screenLockedAt) / 1000))
      : 0;
    return Math.max(osIdle, lockIdle);
  }

  getState() {
    return {
      enabled: this.isEnabled(),
      suspended: this.suspended,
      screenLocked: this.screenLocked,
      inFlight: this.inFlight,
      idleSeconds: this.getIdleSeconds(),
      idleThresholdSeconds: this.idleThresholdSeconds,
      attemptState: { ...this.attemptState },
      lastCheckResult: this.lastCheckResult,
    };
  }

  async checkForIdleUpdate() {
    if (this.disposed) return { status: "disposed" };
    if (!this.isEnabled()) {
      this.lastCheckResult = { status: "disabled" };
      return this.lastCheckResult;
    }
    if (this.suspended) {
      this.lastCheckResult = { status: "suspended" };
      return this.lastCheckResult;
    }
    if (this.inFlight) {
      this.lastCheckResult = { status: "in_flight" };
      return this.lastCheckResult;
    }
    if (!this.isUpdateReady()) {
      this.lastCheckResult = { status: "not_ready" };
      return this.lastCheckResult;
    }
    const version = String(this.getReadyVersion() || "");
    if (!version) {
      this.lastCheckResult = { status: "no_version" };
      return this.lastCheckResult;
    }
    if (this.attemptState.version !== version) {
      this.attemptState = { version, attempts: 0, lastAttemptAt: 0, lastError: "" };
      this.saveAttemptState();
    }
    if (this.attemptState.attempts >= this.maxAttemptsPerVersion) {
      this.lastCheckResult = { status: "max_attempts_reached", version, attempts: this.attemptState.attempts };
      return this.lastCheckResult;
    }
    const idleSeconds = this.getIdleSeconds();
    if (idleSeconds < this.idleThresholdSeconds) {
      this.lastCheckResult = { status: "not_idle", idleSeconds, requiredSeconds: this.idleThresholdSeconds };
      return this.lastCheckResult;
    }

    this.inFlight = true;
    try {
      const pf = await this.preflight({ reason: "idle" });
      if (!pf || !pf.allowed) {
        this.lastCheckResult = {
          status: "blocked",
          version,
          blockers: Array.isArray(pf?.blockers) ? pf.blockers : ["restart.check-failed"],
        };
        return this.lastCheckResult;
      }
      this.attemptState = {
        version,
        attempts: this.attemptState.attempts + 1,
        lastAttemptAt: this.now(),
        lastError: "",
      };
      this.saveAttemptState();
      this.logger(`[updater:idle] system idle ${idleSeconds}s; auto-installing downloaded update ${version} (attempt ${this.attemptState.attempts}/${this.maxAttemptsPerVersion})`);
      const result = await this.install({ fingerprint: pf.fingerprint, reason: "idle" });
      if (!result?.installed) {
        this.attemptState.lastError = String(result?.message || result?.reason || "install_rejected");
        this.saveAttemptState();
        this.lastCheckResult = { status: "install_failed", version, reason: result?.reason || "unknown" };
        return this.lastCheckResult;
      }
      this.lastCheckResult = { status: "installed", version };
      return this.lastCheckResult;
    } catch (error) {
      this.attemptState.lastError = error instanceof Error ? error.message : String(error || "unknown");
      this.saveAttemptState();
      this.lastCheckResult = { status: "error", version, error: this.attemptState.lastError };
      return this.lastCheckResult;
    } finally {
      this.inFlight = false;
    }
  }
}

async function init({ app, powerMonitor = null, getMainWindows: nextGetMainWindows, getWindowRecord: nextGetWindowRecord, logger, getActivePtySessions: nextGetActivePtySessions, getActiveDownloadIds: nextGetActiveDownloadIds, getVoiceRestartBlockers: nextGetVoiceRestartBlockers, prepareRollback: nextPrepareRollback, completeRollback: nextCompleteRollback, getPreferences: nextGetPreferences, onStatusChanged: nextOnStatusChanged, checkIntervalMs = UPDATE_CHECK_INTERVAL_MS, idlePollIntervalMs = IDLE_UPDATE_POLL_INTERVAL_MS, idleThresholdSeconds = IDLE_UPDATE_THRESHOLD_SECONDS } = {}) {
  if (initialized) return false;
  initialized = true;
  appRef = app || null;
  prepareRollback = nextPrepareRollback;
  completeRollback = nextCompleteRollback;
  if (typeof nextGetMainWindows === "function") getMainWindows = nextGetMainWindows;
  if (typeof nextGetWindowRecord === "function") getWindowRecord = nextGetWindowRecord;
  appendDesktopLog = typeof logger === "function" ? logger : appendDesktopLog;
  getActivePtySessions = typeof nextGetActivePtySessions === "function"
    ? nextGetActivePtySessions
    : getActivePtySessions;
  if (typeof nextGetActiveDownloadIds === "function") getActiveDownloadIds = nextGetActiveDownloadIds;
  if (typeof nextGetVoiceRestartBlockers === "function") getVoiceRestartBlockers = nextGetVoiceRestartBlockers;
  if (typeof nextGetPreferences === "function") getPreferences = nextGetPreferences;
  if (typeof nextOnStatusChanged === "function") onStatusChanged = nextOnStatusChanged;
  if (!app?.isPackaged) {
    emit("unavailable");
    return false;
  }
  // Manual test installers must stay offline even if a release feed is supplied.
  if (process.resourcesPath && fs.existsSync(path.join(process.resourcesPath, "UNSIGNED_TEST_BUILD"))) {
    codeSigned = false;
    appendDesktopLog("[updater] unsigned test build: automatic updates disabled");
    emit("disabled", { message: "Unsigned test build: install updates manually." });
    return false;
  }
  codeSigned = detectCodeSigning();

  const bootHealth = beginBootHealthCheck(app);
  if (bootHealth.status === "recovery_required") {
    appendDesktopLog(
      `[updater] version ${currentVersion} failed its previous startup health check; launching ${bootHealth.previous_version || "the previous version"}`,
    );
    emit("recovery_required", {
      version: currentVersion,
      previousVersion: bootHealth.previous_version || "",
    });
    return attemptAutomaticRollback(app, bootHealth);
  }

  let feedUrl;
  try {
    feedUrl = validatedFeedUrl(process.env.MINICODE_UPDATE_FEED_URL);
  } catch (error) {
    appendDesktopLog(`[updater] ${error.message}`);
    emit("error", { message: error.message });
    return false;
  }
  if (!feedUrl && !fs.existsSync(path.join(process.resourcesPath, "app-update.yml"))) {
    appendDesktopLog("[updater] automatic updates are not configured for this build");
    emit("unavailable");
    return false;
  }
  try {
    ({ autoUpdater } = require("electron-updater"));
    // electron-updater otherwise logs the complete download URL and error stack.
    autoUpdater.logger = null;
    autoUpdater.autoDownload = autoDownloadEnabled();
    autoUpdater.autoInstallOnAppQuit = false;
    if (!codeSigned) {
      // An unsigned build cannot prove a publisher, so Authenticode verification
      // of downloads is skipped by policy. The HTTPS feed and the sha512 that
      // electron-updater checks against latest.yml remain in force.
      autoUpdater.verifyUpdateCodeSignature = async () => null;
      appendDesktopLog("[updater] unsigned build: Authenticode verification disabled; updates rely on the HTTPS feed and the latest.yml sha512");
    }
    if (feedUrl) {
      autoUpdater.setFeedURL({ provider: "generic", url: feedUrl });
      appendDesktopLog("[updater] using validated runtime feed override");
    } else {
      appendDesktopLog("[updater] using bundled signed release feed configuration");
    }
    autoUpdater.on("checking-for-update", () => {
      const readyVersion = downloadedUpdateVersion();
      emit(readyVersion ? "ready" : "checking", readyVersion ? { version: readyVersion } : {});
    });
    autoUpdater.on("update-available", (info) => emit(autoUpdater.autoDownload ? "downloading" : "available", { version: info.version }));
    autoUpdater.on("update-not-available", (info) => {
      const readyVersion = downloadedUpdateVersion();
      emit(readyVersion ? "ready" : "current", { version: readyVersion || info.version });
    });
    autoUpdater.on("download-progress", (progress) => emit("downloading", { version: lastStatus.version, percent: progress.percent }));
    autoUpdater.on("update-cancelled", (info) => emit("cancelled", { version: info.version }));
    autoUpdater.on("update-downloaded", (info) => {
      updateHealth = {
        status: "downloaded",
        previous_version: currentVersion,
        pending_version: String(info.version || ""),
        boot_attempts: 0,
        downloaded_at: new Date().toISOString(),
      };
      writeHealthState(healthFile, updateHealth);
      downloadConfirmed = true;
      emit("ready", { version: info.version });
    });
    autoUpdater.on("error", (error) => {
      const operation = installInFlight ? "installation" : lastStatus.status === "downloading" ? "download" : "check";
      reportUpdateFailure(error, operation);
    });

    if (bootHealth.status === "rolled_back") {
      appendDesktopLog(
        `[updater] automatically restored version ${currentVersion} after ${bootHealth.pending_version || "an update"} failed health checks`,
      );
      emit("rolled_back", {
        version: currentVersion,
        failedVersion: bootHealth.pending_version || "",
      });
      return false;
    }

    // check() reports failures for both interactive and scheduled requests.
    const checkInBackground = () => { void check().catch(() => {}); };
    initialCheckTimer = setTimeout(() => {
      initialCheckTimer = null;
      checkInBackground();
    }, 15000);
    initialCheckTimer?.unref?.();
    if (typeof setInterval === "function" && Number.isFinite(checkIntervalMs) && checkIntervalMs > 0) {
      periodicCheckTimer = setInterval(() => {
        if (installInFlight || downloadedUpdateVersion()) return;
        checkInBackground();
      }, checkIntervalMs);
      periodicCheckTimer?.unref?.();
    }
    idleUpdateInstaller = new IdleUpdateInstaller({
      powerMonitor,
      getPreferences,
      isUpdateReady: () => Boolean(autoUpdater && appRef && downloadedUpdateVersion()),
      getReadyVersion: () => downloadedUpdateVersion(),
      preflight,
      install,
      stateFile: app?.getPath ? path.join(app.getPath("userData"), "idle-update-attempt.json") : "",
      logger: appendDesktopLog,
      pollIntervalMs: idlePollIntervalMs,
      idleThresholdSeconds,
    });
    idleUpdateInstaller.start();
  } catch (error) {
    dispose();
    autoUpdater = null;
    reportUpdateFailure(error, "initialization");
  }
  return false;
}

function dispose() {
  if (initialCheckTimer && typeof clearTimeout === "function") clearTimeout(initialCheckTimer);
  if (periodicCheckTimer && typeof clearInterval === "function") clearInterval(periodicCheckTimer);
  initialCheckTimer = null;
  periodicCheckTimer = null;
  if (idleUpdateInstaller) {
    idleUpdateInstaller.dispose();
    idleUpdateInstaller = null;
  }
}

function getIdleUpdateState() {
  return idleUpdateInstaller ? idleUpdateInstaller.getState() : null;
}

async function check() {
  if (!autoUpdater || installInFlight) return false;
  const readyVersion = downloadedUpdateVersion();
  if (readyVersion) {
    emit("ready", { version: readyVersion });
    return true;
  }
  if (checkInFlight) return checkInFlight;
  if (downloadInFlight) return downloadInFlight;
  const since = statusSequence;
  checkInFlight = (async () => {
    let result;
    try {
      // The preference may have changed since the last check.
      autoUpdater.autoDownload = autoDownloadEnabled();
      result = await autoUpdater.checkForUpdates();
    } catch (error) {
      throw reportUpdateFailure(error, "check", since);
    }
    // With autoDownload, the check resolves before the separate download
    // settles. Share its rejection and cancellation with manual callers.
    if (result?.downloadPromise) return trackDownload(() => result.downloadPromise, since);
    return true;
  })().finally(() => { checkInFlight = null; });
  return checkInFlight;
}

async function download() {
  if (!autoUpdater || installInFlight) return false;
  if (downloadedUpdateVersion()) return true;
  if (downloadInFlight) return downloadInFlight;
  if (checkInFlight && autoUpdater.autoDownload) return checkInFlight;
  emit("downloading", { version: lastStatus.version });
  return trackDownload(() => autoUpdater.downloadUpdate());
}

function trackDownload(start, since = statusSequence) {
  downloadInFlight = (async () => {
    try {
      await start();
      return true;
    } catch (error) {
      // AppUpdater emits update-cancelled, then rejects the download promise.
      if (lastStatus.status === "cancelled") return false;
      throw reportUpdateFailure(error, "download", since);
    }
  })().finally(() => { downloadInFlight = null; });
  return downloadInFlight;
}

function activityRequestIds(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) {
    throw new Error("Update activity request acknowledgements must be a bounded array.");
  }
  return [...new Set(value.map((item) => {
    const requestId = typeof item === "string" ? item.trim() : "";
    if (!requestId || requestId.length > 200 || requestId.includes("\0")) {
      throw new Error("Update activity request acknowledgement is invalid.");
    }
    return requestId;
  }))];
}

function settleActivityRequests(windowInstanceId, requestIds, accepted) {
  for (const requestId of requestIds) {
    const pending = pendingActivityRequests.get(requestId);
    if (!pending || pending.windowInstanceId !== windowInstanceId) continue;
    pendingActivityRequests.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(Boolean(accepted));
  }
}

function registerWindow(windowInstanceId) {
  windowActivities.set(windowInstanceId, {
    snapshot: null,
    receivedAt: 0,
    invalidReason: "activity.uninitialized",
    retiredRendererIds: new Set(),
  });
}

function invalidateActivity(windowInstanceId, reason = "activity.invalidated") {
  const activity = windowActivities.get(windowInstanceId);
  if (!activity) return;
  activity.invalidReason = String(reason || "activity.invalidated");
  activity.receivedAt = 0;
  if (activity.snapshot) activity.retiredRendererIds.add(activity.snapshot.rendererInstanceId);
  activity.snapshot = null;
  for (const [requestId, pending] of pendingActivityRequests.entries()) {
    if (pending.windowInstanceId !== windowInstanceId) continue;
    pendingActivityRequests.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(false);
  }
}

function unregisterWindow(windowInstanceId) {
  invalidateActivity(windowInstanceId, "activity.renderer_closed");
  windowActivities.delete(windowInstanceId);
}

function updateActivity(windowInstanceId, value) {
  const activity = windowActivities.get(windowInstanceId);
  if (!activity) return { accepted: false, revision: 0 };
  let requestIds = [];
  try {
    requestIds = activityRequestIds(value?.requestIds);
    const normalized = normalizeUpdateActivitySnapshot(value);
    if (activity.retiredRendererIds.has(normalized.rendererInstanceId)) {
      settleActivityRequests(windowInstanceId, requestIds, false);
      return { accepted: false, revision: activity.snapshot?.revision || 0 };
    }
    if (
      activity.snapshot
      && normalized.rendererInstanceId !== activity.snapshot.rendererInstanceId
    ) {
      activity.retiredRendererIds.add(activity.snapshot.rendererInstanceId);
    }
    const result = acceptUpdateActivitySnapshot(activity.snapshot, normalized);
    if (!result.accepted) {
      activity.invalidReason = "activity.stale_revision";
      settleActivityRequests(windowInstanceId, requestIds, false);
      return { accepted: false, revision: result.snapshot.revision };
    }
    activity.snapshot = result.snapshot;
    activity.receivedAt = Date.now();
    activity.invalidReason = "";
    settleActivityRequests(windowInstanceId, requestIds, true);
    return { accepted: true, revision: result.snapshot.revision };
  } catch (error) {
    activity.invalidReason = error instanceof Error ? error.message : String(error || "activity.invalid");
    activity.receivedAt = 0;
    settleActivityRequests(windowInstanceId, requestIds, false);
    return { accepted: false, revision: activity.snapshot?.revision || 0 };
  }
}

async function requestFreshActivitySnapshot() {
  const acknowledgements = getMainWindows().map((window) => {
    if (!window || window.isDestroyed?.()) return Promise.resolve(true);
    const record = getWindowRecord(window);
    if (!record?.windowInstanceId) return Promise.resolve(false);
    const { windowInstanceId } = record;
    const activity = windowActivities.get(windowInstanceId);
    if (!activity) return Promise.resolve(false);
    const requestId = crypto.randomUUID();
    const acknowledged = new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingActivityRequests.delete(requestId);
        const current = windowActivities.get(windowInstanceId);
        if (current) {
          current.invalidReason = "activity.request_timeout";
          current.receivedAt = 0;
        }
        resolve(false);
      }, UPDATE_ACTIVITY_REQUEST_TIMEOUT_MS);
      timer?.unref?.();
      pendingActivityRequests.set(requestId, { resolve, timer, windowInstanceId });
    });
    try {
      if (window.isDestroyed?.()) {
        settleActivityRequests(windowInstanceId, [requestId], false);
        return Promise.resolve(true);
      }
      window.webContents.send("minicode:update:activity:request", { requestId });
    } catch {
      settleActivityRequests(windowInstanceId, [requestId], false);
    }
    return acknowledged;
  });
  return (await Promise.all(acknowledgements)).every(Boolean);
}

function aggregateWindowActivity() {
  const records = getMainWindows()
    .filter((window) => window && !window.isDestroyed?.())
    .map((window) => getWindowRecord(window))
    .filter((record) => Boolean(record?.windowInstanceId));
  const states = records.map(({ windowInstanceId }) => ({ windowInstanceId, activity: windowActivities.get(windowInstanceId) }));
  const invalid = states.filter(({ activity }) => !activity?.snapshot || activity.invalidReason)
    .map(({ windowInstanceId, activity }) => `${windowInstanceId}: ${activity?.invalidReason || "activity.uninitialized"}`);
  const snapshots = states.filter(({ activity }) => activity?.snapshot);
  const snapshot = snapshots.length > 0 ? {
    revision: 1,
    rendererInstanceId: "registered-windows",
    runtimeReady: snapshots.every(({ activity }) => activity.snapshot.runtimeReady),
    ...Object.fromEntries(UPDATE_ACTIVITY_FIELDS.map((field) => [field, snapshots.flatMap(({ windowInstanceId, activity }) =>
      activity.snapshot[field].map((id) => JSON.stringify([windowInstanceId, id])),
    )])),
  } : null;
  return {
    activity: snapshot,
    activityInvalid: invalid.join("; "),
    activityStale: snapshots.some(({ activity }) => Date.now() - activity.receivedAt > UPDATE_ACTIVITY_STALE_MS),
    windowInstances: records.map(({ windowInstanceId }) => windowInstanceId),
  };
}

function preflightForCurrentState({ ignoreInstallLock = false, reason = "idle" } = {}) {
  let activePtys = [];
  let ptyError = "";
  try {
    activePtys = getActivePtySessions();
  } catch (error) {
    ptyError = error instanceof Error ? error.message : String(error || "Unknown terminal query error");
  }
  let voiceBlockers = [];
  try {
    voiceBlockers = getVoiceRestartBlockers();
  } catch {
    voiceBlockers = ["voice.unknown"];
  }
  return buildUpdatePreflight({
    reason,
    ...aggregateWindowActivity(),
    activePtys,
    activeDownloadIds: getActiveDownloadIds(),
    voiceBlockers,
    ptyError,
    updateReady: Boolean(autoUpdater && appRef && downloadedUpdateVersion()),
    readyVersion: downloadedUpdateVersion(),
    installLocked: ignoreInstallLock ? false : installInFlight,
  });
}

async function preflight({ reason = "idle" } = {}) {
  await requestFreshActivitySnapshot();
  return preflightForCurrentState({ reason });
}

async function executeInstallTransaction({ fingerprint, readPreflight, createBackup, commitInstall }) {
  const initialPreflight = await readPreflight();
  if (!initialPreflight.allowed || typeof fingerprint !== "string" || fingerprint !== initialPreflight.fingerprint) {
    return { installed: false, reason: "preflight_stale", preflight: initialPreflight };
  }
  const backup = await createBackup();
  const finalPreflight = await readPreflight();
  if (!finalPreflight.allowed || fingerprint !== finalPreflight.fingerprint) {
    return { installed: false, reason: "preflight_changed", preflight: finalPreflight };
  }
  await commitInstall(backup);
  return { installed: true };
}

function recordInstallFailure(message) {
  downloadConfirmed = false;
  installInFlight = false;
  updateHealth = {
    ...updateHealth,
    status: "install_failed",
    install_failed_at: new Date().toISOString(),
    install_error: message,
  };
  writeHealthState(healthFile, updateHealth);
}

async function install({ fingerprint, reason = "idle" } = {}) {
  if (!autoUpdater || !appRef) {
    return { installed: false, reason: "unavailable", preflight: preflightForCurrentState({ reason }) };
  }
  if (installInFlight) {
    return { installed: false, reason: "install_locked", preflight: preflightForCurrentState({ reason }) };
  }
  installInFlight = true;
  const since = statusSequence;
  let installRequested = false;
  try {
    const result = await executeInstallTransaction({
      fingerprint,
      readPreflight: async () => {
        await requestFreshActivitySnapshot();
        return preflightForCurrentState({ ignoreInstallLock: true, reason });
      },
      createBackup: () => createRollbackBackup(appRef),
      commitInstall: async (backup) => {
        updateHealth = {
          ...updateHealth,
          status: "installing",
          previous_version: currentVersion,
          rollback_backup_dir: backup.backupDirectory,
          rollback_executable_relative: backup.executableRelativePath,
          install_started_at: new Date().toISOString(),
        };
        writeHealthState(healthFile, updateHealth);
        emit("installing", { version: updateHealth.pending_version });
        autoUpdater.quitAndInstall(false, true);
      },
    });
    // BaseUpdater can emit "error" synchronously and still return void.
    // Squirrel can reject the request later through the same listener.
    installRequested = result.installed && updateHealth.status === "installing";
    if (result.installed && !installRequested) {
      return { installed: false, reason: "install_failed", message: updateHealth.install_error };
    }
    return result;
  } catch (error) {
    const failure = reportUpdateFailure(error, "installation", since);
    return { installed: false, reason: "install_failed", message: failure.message };
  } finally {
    if (!installRequested) installInFlight = false;
  }
}

function markHealthy() {
  if (!healthFile || updateHealth.status !== "booting") return false;
  const backupDirectory = String(updateHealth.rollback_backup_dir || "");
  updateHealth = {
    ...updateHealth,
    status: "healthy",
    healthy_at: new Date().toISOString(),
  };
  writeHealthState(healthFile, updateHealth);
  emit("healthy", { version: currentVersion });
  if (appRef && backupDirectory && isPathWithin(rollbackStoreRoot(appRef), backupDirectory)) {
    void fs.promises.rm(backupDirectory, { recursive: true, force: true }).catch((error) => {
      appendDesktopLog(`[updater] failed to clean healthy rollback backup: ${error.message}`);
    });
  }
  return true;
}

module.exports = {
  init,
  dispose,
  check,
  download,
  updateActivity,
  invalidateActivity,
  registerWindow,
  unregisterWindow,
  preflight,
  install,
  markHealthy,
  getStatus,
  getIdleUpdateState,
  IdleUpdateInstaller,
  IDLE_UPDATE_POLL_INTERVAL_MS,
  IDLE_UPDATE_THRESHOLD_SECONDS,
  isAvailable: () => autoUpdater !== null,
  isCodeSigned: () => codeSigned,
  validatedFeedUrl,
  readHealthState,
  writeHealthState,
  beginBootHealthCheck,
  expectedRollbackDirectory,
  resolveRollbackInstallRoot,
  createRollbackBackup,
  resolveRollbackExecutable,
  attemptAutomaticRollback,
  prepareRollbackData,
  normalizeUpdateActivitySnapshot,
  acceptUpdateActivitySnapshot,
  normalizeActivePtySessions,
  buildUpdatePreflight,
  executeInstallTransaction,
};
