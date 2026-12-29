"use strict";

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const crypto = require("node:crypto");
const { TextDecoder } = require("node:util");
const { app } = require("electron");
const writeFileAtomic = require("write-file-atomic");
const { redactStringSecrets } = require("./crash-reporter");

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const BACKEND_HOST = process.env.MINICODE_BACKEND_HOST || "127.0.0.1";

const BINARY_READ_DENY_EXTENSIONS = new Set([
  ".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico",
  ".zip", ".rar", ".7z", ".tar", ".gz",
  ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx",
  ".exe", ".dll", ".bin", ".wasm",
]);

const _SENSITIVE_ENV_PREFIXES = [
  "OPENAI_", "ANTHROPIC_", "AZURE_OPENAI_",
  "AWS_SECRET", "GITHUB_TOKEN", "GH_TOKEN", "MINICODE_RUNTIME_TOKEN",
];
const _SENSITIVE_ENV_NAMES = new Set([
  "API_KEY", "SECRET_KEY", "PRIVATE_KEY",
  "ACCESS_TOKEN", "AUTH_TOKEN",
  "DATABASE_URL", "REDIS_URL", "MONGO_URI",
  "MINICODE_RUNTIME_TOKEN", "STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY",
  "AWS_ACCESS_KEY_ID", "AWS_SESSION_TOKEN", "GOOGLE_APPLICATION_CREDENTIALS",
]);

// ---------------------------------------------------------------------------
// Path / URL helpers
// ---------------------------------------------------------------------------

function normalizeWithTrailingSeparator(targetPath) {
  const resolved = path.resolve(targetPath);
  return resolved.endsWith(path.sep) ? resolved : `${resolved}${path.sep}`;
}

function isHttpUrl(target) {
  try {
    const parsed = new URL(String(target));
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isSamePath(left, right) {
  if (!left || !right) return false;
  const leftPath = path.resolve(left);
  const rightPath = path.resolve(right);
  return process.platform === "win32"
    ? leftPath.toLowerCase() === rightPath.toLowerCase()
    : leftPath === rightPath;
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

function isProbablyTextBuffer(buffer, filePath) {
  const extension = path.extname(filePath).toLowerCase();
  if (BINARY_READ_DENY_EXTENSIONS.has(extension)) {
    return false;
  }
  if (buffer.includes(0)) {
    return false;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

function hashFileContent(content) {
  return crypto.createHash("sha256").update(String(content), "utf8").digest("hex");
}

const fileMutationQueues = new Map();
let fileMutationRegistrationQueue = Promise.resolve();

async function fileMutationQueueKey(filePath) {
  const resolved = path.resolve(String(filePath));
  let canonical = resolved;
  try {
    canonical = await fs.promises.realpath(resolved);
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

/**
 * Serialize mutations touching any of the same files while allowing unrelated
 * paths to proceed in parallel. Registration is globally ordered and keys are
 * canonicalized through realpath, matching Pi's file-mutation-queue contract.
 */
async function withFileMutationQueues(filePaths, operation) {
  const registration = fileMutationRegistrationQueue.then(async () => {
    const keys = [...new Set(await Promise.all(filePaths.map(fileMutationQueueKey)))].sort();
    return keys.map((key) => {
      const currentQueue = fileMutationQueues.get(key) ?? Promise.resolve();
      let releaseNext;
      const nextQueue = new Promise((resolve) => { releaseNext = resolve; });
      const chainedQueue = currentQueue.then(() => nextQueue);
      fileMutationQueues.set(key, chainedQueue);
      return { key, currentQueue, chainedQueue, releaseNext };
    });
  });
  fileMutationRegistrationQueue = registration.then(() => undefined, () => undefined);

  const reservations = await registration;
  await Promise.all(reservations.map((reservation) => reservation.currentQueue));
  try {
    return await operation();
  } finally {
    for (const reservation of reservations) reservation.releaseNext();
    for (const reservation of reservations) {
      if (fileMutationQueues.get(reservation.key) === reservation.chainedQueue) {
        fileMutationQueues.delete(reservation.key);
      }
    }
  }
}

async function withFileMutationQueue(filePath, operation) {
  return withFileMutationQueues([filePath], operation);
}

function atomicWriteTextSync(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileAtomic.sync(filePath, String(content), { encoding: "utf8", fsync: true });
}

async function countDirEntries(dirPath, limit) {
  let count = 0;
  const stack = [dirPath];
  while (stack.length > 0 && count <= limit) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      count++;
      if (count > limit) return count;
      if (entry.isDirectory()) {
        stack.push(path.join(dir, entry.name));
      }
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// General helpers
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Environment helpers
// ---------------------------------------------------------------------------

function stripSensitiveEnvVars(env) {
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (_SENSITIVE_ENV_NAMES.has(upper)) { delete env[key]; continue; }
    if (_SENSITIVE_ENV_PREFIXES.some((p) => upper.startsWith(p))) { delete env[key]; }
    if (/(?:^|_)(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|CREDENTIALS?)(?:$|_)/.test(upper)) {
      delete env[key];
    }
  }
  return env;
}

function normalizeWorktreeShellEnvDelta(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.set !== undefined && (!raw.set || typeof raw.set !== "object" || Array.isArray(raw.set))) return null;
  if (raw.exclude !== undefined && !Array.isArray(raw.exclude)) return null;
  const set = {};
  if (raw.set && typeof raw.set === "object") {
    for (const [key, value] of Object.entries(raw.set)) {
      if (
        typeof key === "string"
        && key.length > 0
        && !key.includes("\0")
        && typeof value === "string"
        && !value.includes("\0")
        && !value.includes("\n")
        && !value.includes("\r")
      ) {
        set[key] = value;
      }
    }
  }
  const exclude = [];
  if (Array.isArray(raw.exclude)) {
    const seen = new Set();
    for (const item of raw.exclude) {
      if (typeof item === "string" && item.length > 0 && !item.includes("\0") && !seen.has(item)) {
        seen.add(item);
        exclude.push(item);
      }
    }
  }
  return { set, exclude };
}

function canonicalEnvPathKey(targetPath, platform = process.platform) {
  if (typeof targetPath !== "string" || !targetPath.trim()) return "";
  let resolved = path.resolve(targetPath);
  if (typeof fs.realpathSync === "function") {
    try {
      resolved = fs.realpathSync(resolved);
    } catch {
      // Path may not exist yet or may be mocked; keep path.resolve result.
    }
  }
  const normalized = path.normalize(resolved);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function resolveGitDirForAncestor(dir) {
  if (typeof fs.statSync !== "function" || typeof fs.readFileSync !== "function") return null;
  const dotGit = path.join(dir, ".git");
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (st.isFile()) {
      const content = fs.readFileSync(dotGit, "utf8");
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
      if (match && match[1]) {
        return path.resolve(dir, match[1]);
      }
    }
  } catch {
    return null;
  }
  return null;
}

function readWorktreeShellEnvironmentForCwd(cwd, options = {}) {
  if (typeof cwd !== "string" || !cwd.trim()) return null;
  const platform = options.platform || process.platform;
  const logger = typeof options.logger === "function" ? options.logger : () => {};
  const candidates = [];
  if (typeof options.shellEnvironmentsFile === "string" && options.shellEnvironmentsFile.trim()) {
    candidates.push(path.resolve(options.shellEnvironmentsFile.trim()));
  }
  if (typeof process.env?.MINICODE_SHELL_ENVIRONMENTS_FILE === "string" && process.env.MINICODE_SHELL_ENVIRONMENTS_FILE.trim()) {
    candidates.push(path.resolve(process.env.MINICODE_SHELL_ENVIRONMENTS_FILE.trim()));
  }
  const stateRoots = Array.isArray(options.stateRoots) ? options.stateRoots : [];
  for (const root of stateRoots) {
    if (typeof root === "string" && root.trim()) {
      candidates.push(path.join(path.resolve(root.trim()), "data", "local-environment-shell.json"));
    }
  }
  const uniqueFiles = [...new Set(candidates)];
  const ancestors = [];
  let cursor = path.resolve(cwd);
  if (typeof fs.realpathSync === "function") {
    try {
      cursor = fs.realpathSync(cursor);
    } catch {
      // Keep resolved path when cwd does not exist on disk.
    }
  }
  while (cursor) {
    ancestors.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  for (const filePath of uniqueFiles) {
    if (typeof fs.existsSync === "function" && !fs.existsSync(filePath)) continue;
    if (typeof fs.readFileSync !== "function") continue;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (error) {
      logger(`[desktop] Could not load worktree shell environment from ${filePath}: ${error?.message || error}`);
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const normalizedEntries = new Map();
    for (const [rawKey, rawVal] of Object.entries(parsed)) {
      const normalizedKey = platform === "win32"
        ? path.normalize(rawKey).toLowerCase()
        : path.normalize(rawKey);
      normalizedEntries.set(normalizedKey, rawVal);
    }
    for (const ancestor of ancestors) {
      const lookupKey = canonicalEnvPathKey(ancestor, platform);
      const rawDelta = parsed[lookupKey] ?? normalizedEntries.get(lookupKey);
      if (rawDelta !== undefined) {
        const delta = normalizeWorktreeShellEnvDelta(rawDelta);
        if (delta) return delta;
      }
    }
  }

  // Fallback to Codex's per-worktree gitdir `codex-shell-environment.json`.
  for (const ancestor of ancestors) {
    const gitDir = resolveGitDirForAncestor(ancestor);
    if (!gitDir) continue;
    const codexEnvFile = path.join(gitDir, "codex-shell-environment.json");
    if (typeof fs.existsSync === "function" && !fs.existsSync(codexEnvFile)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(codexEnvFile, "utf8"));
      const delta = normalizeWorktreeShellEnvDelta(parsed);
      if (delta) return delta;
    } catch (error) {
      logger(`[desktop] Could not load codex-shell-environment.json from ${codexEnvFile}: ${error?.message || error}`);
    }
  }

  return null;
}

function applyWorktreeShellEnvironment(baseEnv, rawDelta, { platform = process.platform } = {}) {
  const env = { ...(baseEnv && typeof baseEnv === "object" ? baseEnv : {}) };
  const delta = normalizeWorktreeShellEnvDelta(rawDelta);
  if (!delta) return env;
  const caseInsensitive = platform === "win32";
  for (const key of delta.exclude) {
    if (caseInsensitive) {
      const target = key.toLowerCase();
      for (const existing of Object.keys(env)) {
        if (existing.toLowerCase() === target) delete env[existing];
      }
    } else {
      delete env[key];
    }
  }
  for (const [key, value] of Object.entries(delta.set)) {
    if (caseInsensitive) {
      const target = key.toLowerCase();
      for (const existing of Object.keys(env)) {
        if (existing !== key && existing.toLowerCase() === target) delete env[existing];
      }
    }
    env[key] = value;
  }
  return env;
}

function sanitizedPtyEnv(options = null) {
  const opts = options && typeof options === "object" ? options : {};
  const platform = opts.platform || process.platform;
  const isLocal = opts.isLocal !== false;
  let env = { ...(opts.baseEnv && typeof opts.baseEnv === "object" ? opts.baseEnv : process.env) };
  if (typeof opts.conversationTitle === "string" && opts.conversationTitle.length > 0) {
    env.CODEX_APP_TITLE = opts.conversationTitle;
  }
  if (isLocal) {
    if (platform !== "win32" && !env.LANG && !env.LC_ALL && !env.LC_CTYPE) {
      env.LANG = platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";
    }
    if (opts.worktreeEnv) {
      env = applyWorktreeShellEnvironment(env, opts.worktreeEnv, { platform });
    }
  }
  if (platform !== "win32") {
    env.TERM = "xterm-256color";
    delete env.TERMINFO;
    delete env.TERMINFO_DIRS;
  } else if (!env.TERM) {
    env.TERM = "xterm-256color";
  }
  return stripSensitiveEnvVars(env);
}

// ---------------------------------------------------------------------------
// Port helpers
// ---------------------------------------------------------------------------

function canUsePort(port, host = BACKEND_HOST) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen({ port, host }, () => {
      server.close(() => resolve(true));
    });
  });
}

async function findAvailablePort(startPort, host = BACKEND_HOST) {
  const firstPort = Number.isFinite(startPort) && startPort > 0 ? Math.floor(startPort) : 8000;
  for (let port = firstPort; port < firstPort + 100; port += 1) {
    if (await canUsePort(port, host)) {
      return port;
    }
  }
  throw new Error(`No available backend port found from ${firstPort}`);
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

const DESKTOP_LOG_MAX_BYTES = 8 * 1024 * 1024;
const DESKTOP_LOG_FLUSH_INTERVAL_MS = 250;
const DESKTOP_LOG_FLUSH_BATCH_SIZE = 50;
const DESKTOP_LOG_FLUSH_BATCH_BYTES = 64 * 1024;
const DESKTOP_LOG_MAX_BUFFER_BYTES = 1024 * 1024;
const DESKTOP_LOG_RING_MAX_BYTES = 4 * 1024 * 1024;

let desktopLogQueue = [];
let desktopLogQueuedBytes = 0;
let desktopLogRing = [];
let desktopLogRingBytes = 0;
let desktopLogFlushTimer = null;
let desktopLogFlushChain = Promise.resolve();
let desktopLogEnsuredDir = "";

function pushDesktopLogRingLine(line) {
  const text = String(line || "");
  if (!text) return;
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes >= DESKTOP_LOG_RING_MAX_BYTES) {
    const truncated = Buffer.from(text, "utf8").subarray(bytes - DESKTOP_LOG_RING_MAX_BYTES).toString("utf8");
    desktopLogRing = [truncated];
    desktopLogRingBytes = Buffer.byteLength(truncated, "utf8");
    return;
  }
  while (desktopLogRing.length > 0 && desktopLogRingBytes + bytes > DESKTOP_LOG_RING_MAX_BYTES) {
    const dropped = desktopLogRing.shift();
    desktopLogRingBytes -= Buffer.byteLength(dropped, "utf8");
  }
  desktopLogRing.push(text);
  desktopLogRingBytes += bytes;
}

function getDesktopLogRingText(maxBytes = DESKTOP_LOG_RING_MAX_BYTES) {
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Math.min(DESKTOP_LOG_RING_MAX_BYTES, Math.floor(Number(maxBytes)))
    : DESKTOP_LOG_RING_MAX_BYTES;
  if (desktopLogRing.length === 0) return "";
  if (desktopLogRingBytes <= limit) return desktopLogRing.join("");
  const selected = [];
  let total = 0;
  for (let i = desktopLogRing.length - 1; i >= 0; i -= 1) {
    const entry = desktopLogRing[i];
    const size = Buffer.byteLength(entry, "utf8");
    if (total + size > limit) {
      if (selected.length === 0) {
        selected.push(Buffer.from(entry, "utf8").subarray(size - limit).toString("utf8"));
      }
      break;
    }
    selected.push(entry);
    total += size;
  }
  selected.reverse();
  return selected.join("");
}

function clearDesktopLogRing() {
  desktopLogRing = [];
  desktopLogRingBytes = 0;
}

function getDesktopLogPath() {
  return path.join(app.getPath("userData"), "desktop.log");
}

// An oversized log is renamed to `<log>.1` before the next line is appended,
// replacing the previous rotated copy, so the two files together stay bounded.
function rotateDesktopLogIfOversized(logPath, maxBytes = DESKTOP_LOG_MAX_BYTES) {
  let size = 0;
  try {
    size = fs.statSync(logPath).size;
  } catch {
    return false;
  }
  if (size < maxBytes) return false;
  const rotated = `${logPath}.1`;
  fs.rmSync(rotated, { force: true });
  fs.renameSync(logPath, rotated);
  return true;
}

async function rotateDesktopLogIfOversizedAsync(logPath, maxBytes = DESKTOP_LOG_MAX_BYTES) {
  let size = 0;
  try {
    size = (await fs.promises.stat(logPath)).size;
  } catch {
    return false;
  }
  if (size < maxBytes) return false;
  const rotated = `${logPath}.1`;
  await fs.promises.rm(rotated, { force: true });
  await fs.promises.rename(logPath, rotated);
  return true;
}

function drainDesktopLogBatch() {
  if (desktopLogFlushTimer) {
    clearTimeout(desktopLogFlushTimer);
    desktopLogFlushTimer = null;
  }
  if (desktopLogQueue.length === 0) return "";
  const chunk = desktopLogQueue.join("");
  desktopLogQueue = [];
  desktopLogQueuedBytes = 0;
  return chunk;
}

function flushDesktopLog() {
  const chunk = drainDesktopLogBatch();
  if (!chunk) return desktopLogFlushChain;
  let logPath = "";
  try {
    logPath = getDesktopLogPath();
  } catch {
    return desktopLogFlushChain;
  }
  const writeStep = async () => {
    try {
      const dir = path.dirname(logPath);
      if (desktopLogEnsuredDir !== dir) {
        await fs.promises.mkdir(dir, { recursive: true });
        desktopLogEnsuredDir = dir;
      }
      await rotateDesktopLogIfOversizedAsync(logPath);
      await fs.promises.appendFile(logPath, chunk, "utf8");
    } catch {
      desktopLogEnsuredDir = "";
      // Best-effort logging only.
    }
  };
  const next = desktopLogFlushChain.then(writeStep, writeStep);
  desktopLogFlushChain = next.catch(() => {});
  return next;
}

function flushDesktopLogSync() {
  const chunk = drainDesktopLogBatch();
  if (!chunk) return;
  try {
    const logPath = getDesktopLogPath();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    rotateDesktopLogIfOversized(logPath);
    fs.appendFileSync(logPath, chunk, "utf8");
  } catch {
    // Best-effort shutdown flush only.
  }
}

function appendDesktopLog(message) {
  try {
    const line = `[${new Date().toISOString()}] ${redactStringSecrets(message)}\n`;
    pushDesktopLogRingLine(line);
    const bytes = Buffer.byteLength(line, "utf8");
    while (desktopLogQueue.length > 0 && desktopLogQueuedBytes + bytes > DESKTOP_LOG_MAX_BUFFER_BYTES) {
      const dropped = desktopLogQueue.shift();
      desktopLogQueuedBytes -= Buffer.byteLength(dropped, "utf8");
    }
    desktopLogQueue.push(line);
    desktopLogQueuedBytes += bytes;
    if (desktopLogQueue.length >= DESKTOP_LOG_FLUSH_BATCH_SIZE || desktopLogQueuedBytes >= DESKTOP_LOG_FLUSH_BATCH_BYTES) {
      void flushDesktopLog();
      return;
    }
    if (!desktopLogFlushTimer) {
      desktopLogFlushTimer = setTimeout(() => {
        desktopLogFlushTimer = null;
        void flushDesktopLog();
      }, DESKTOP_LOG_FLUSH_INTERVAL_MS);
      desktopLogFlushTimer.unref?.();
    }
  } catch {
    // Best-effort logging only.
  }
}

function readJsonFileWithRecovery(filePath, { fallback, validate = null, logger = null, quarantine = true } = {}) {
  const resolveFallback = () => (typeof fallback === "function" ? fallback() : fallback);
  if (typeof filePath !== "string" || !filePath || !fs.existsSync(filePath)) {
    return { value: resolveFallback(), recovered: false, backupPath: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (typeof validate === "function" && !validate(parsed)) {
      throw new TypeError("JSON root value did not match expected schema.");
    }
    return { value: parsed, recovered: false, backupPath: null };
  } catch (error) {
    let backupPath = null;
    if (quarantine) {
      try {
        const candidate = `${filePath}.corrupt-${Date.now()}-${process.pid}`;
        fs.renameSync(filePath, candidate);
        backupPath = candidate;
      } catch {
        // Best-effort quarantine only; never block startup.
      }
    }
    const logFn = typeof logger === "function" ? logger : appendDesktopLog;
    try {
      const reason = error instanceof Error ? error.message : String(error || "unknown error");
      logFn(`[desktop] recovered corrupt JSON file ${filePath}${backupPath ? ` (backed up to ${backupPath})` : ""}: ${reason}`);
    } catch {
      // Ignore logging failure.
    }
    return { value: resolveFallback(), recovered: true, backupPath };
  }
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  // Constants
  BACKEND_HOST,
  BINARY_READ_DENY_EXTENSIONS,
  DESKTOP_LOG_MAX_BYTES,
  DESKTOP_LOG_RING_MAX_BYTES,

  // Path / URL
  normalizeWithTrailingSeparator,
  isHttpUrl,
  isSamePath,

  // File helpers
  isProbablyTextBuffer,
  hashFileContent,
  withFileMutationQueue,
  atomicWriteTextSync,
  readJsonFileWithRecovery,
  countDirEntries,

  // General
  sleep,

  // Environment
  sanitizedPtyEnv,
  canonicalEnvPathKey,
  normalizeWorktreeShellEnvDelta,
  applyWorktreeShellEnvironment,
  readWorktreeShellEnvironmentForCwd,

  // Port
  canUsePort,
  findAvailablePort,

  // Logging
  getDesktopLogPath,
  rotateDesktopLogIfOversized,
  rotateDesktopLogIfOversizedAsync,
  appendDesktopLog,
  getDesktopLogRingText,
  clearDesktopLogRing,
  flushDesktopLog,
  flushDesktopLogSync,
};
