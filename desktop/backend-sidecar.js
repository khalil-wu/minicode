"use strict";

const { spawn, execFile } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const path = require("node:path");
const { redactStringSecrets } = require("./crash-reporter");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let backendProcess = null;
let backendManagedByApp = false;
let backendStopRequested = false;
let backendRestartAttempt = 0;
let backendRestartTimer = null;
let backendLaunchPromise = null;
const orphanCleanupTriggered = new WeakSet();

// Dependencies injected via init()
let writeStdout = () => {};
let writeStderr = () => {};
let getAppRoot = () => process.cwd();
let sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let spawnProcess = spawn;
let restartBackend = null;
let killProcess = null;
let listDescendants = null;

// Configuration injected via init()
let config = {};

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

function init(deps) {
  if (typeof deps.writeStdout === "function") writeStdout = text => deps.writeStdout(redactStringSecrets(text));
  if (typeof deps.writeStderr === "function") writeStderr = text => deps.writeStderr(redactStringSecrets(text));
  if (typeof deps.getAppRoot === "function") getAppRoot = deps.getAppRoot;
  if (typeof deps.sleep === "function") sleep = deps.sleep;
  spawnProcess = typeof deps.spawnProcess === "function" ? deps.spawnProcess : spawn;
  if (typeof deps.restartBackend === "function") restartBackend = deps.restartBackend;
  killProcess = typeof deps.killProcess === "function" ? deps.killProcess : null;
  listDescendants = typeof deps.listDescendants === "function" ? deps.listDescendants : null;
  config = deps.config || {};
}

// ---------------------------------------------------------------------------
// Restart scheduling (exponential back-off with jitter)
// ---------------------------------------------------------------------------

function clearBackendRestartTimer() {
  if (!backendRestartTimer) return;
  clearTimeout(backendRestartTimer);
  backendRestartTimer = null;
}

function nextBackendRestartDelayMs() {
  const {
    restartInitialDelayMs = 800,
    restartMaxDelayMs = 20000,
    restartJitterRatio = 0.15,
  } = config;

  const exponent = Math.min(backendRestartAttempt, 8);
  const baseDelay = Math.min(
    restartInitialDelayMs * 2 ** exponent,
    restartMaxDelayMs,
  );
  backendRestartAttempt += 1;
  const jitter = baseDelay * restartJitterRatio * (Math.random() * 2 - 1);
  return Math.max(100, Math.floor(baseDelay + jitter));
}

function scheduleBackendRestart(reason) {
  const { manageBackend = true } = config;
  if (!manageBackend || backendStopRequested || backendProcess || backendRestartTimer) {
    return;
  }

  const delay = nextBackendRestartDelayMs();
  writeStderr(`[backend] scheduling restart in ${delay}ms (${reason})\n`);
  backendRestartTimer = setTimeout(() => {
    backendRestartTimer = null;
    const restart = restartBackend || (() => startBackendSidecar());
    Promise.resolve()
      .then(() => restart(reason))
      .catch((error) => {
        writeStderr(`[backend] restart failed: ${error.message}\n`);
        scheduleBackendRestart("restart attempt failed");
      });
  }, delay);
}

// ---------------------------------------------------------------------------
// Start / Stop
// ---------------------------------------------------------------------------

const APP_PROTOCOL_ORIGIN = "app://-";

function mergeCorsOrigins(existingRaw = "", extraOrigins = [APP_PROTOCOL_ORIGIN]) {
  const seen = new Set();
  const ordered = [];
  const pushOrigin = (raw) => {
    const trimmed = String(raw || "").trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push(trimmed);
  };
  for (const part of String(existingRaw || "").split(",")) {
    pushOrigin(part);
  }
  for (const extra of Array.isArray(extraOrigins) ? extraOrigins : []) {
    pushOrigin(extra);
  }
  return ordered.join(",");
}

// A pipe read can split a field name, its value, or a UTF-8 code point.
// Do not forward fragments to the desktop log or the parent terminal.
const MAX_LOG_LINE_CHARS = 64 * 1024;
function attachBackendLogStream(stream, write) {
  if (!stream) return;
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let discarding = false;
  let inPrivateKey = false;
  const emit = (line) => {
    if (inPrivateKey) {
      const end = /-----END [A-Z0-9 ]*PRIVATE KEY-----/.exec(line);
      if (!end) return;
      inPrivateKey = false;
      line = line.slice(end.index + end[0].length);
      if (!line.trim()) return;
    }
    if (line.includes("PRIVATE KEY-----")) {
      for (const boundary of line.matchAll(/-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/g)) {
        inPrivateKey = boundary[1] === "BEGIN";
      }
    }
    write("[backend] " + line);
  };
  stream.on("data", chunk => {
    const text = decoder.write(chunk);
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf("\n", start);
      const end = newline === -1 ? text.length : newline + 1;
      if (!discarding && pending.length + end - start > MAX_LOG_LINE_CHARS) {
        pending = "";
        discarding = true;
        write("[backend] [omitted oversized log line]\n");
      }
      if (!discarding) pending += text.slice(start, end);
      if (newline !== -1) {
        if (!discarding) emit(pending);
        pending = "";
        discarding = false;
      }
      start = end;
    }
  });
  stream.once("end", () => {
    const last = pending + decoder.end();
    if (last && !discarding) emit(last);
    pending = "";
  });
}

function startBackendSidecar() {
  const { manageBackend = true } = config;
  if (!manageBackend || backendStopRequested) return null;
  if (backendProcess) return backendProcess;

  clearBackendRestartTimer();

  const {
    pythonCommand = "python3",
    githubCliCommand = "",
    backendHost = "127.0.0.1",
    resolvedBackendPort = 8000,
    resolvedApiBaseUrl = "",
    resolvedWsBaseUrl = "",
    resolvedFrontendUrl = "",
    runtimeToken = "",
    stateRoot = "",
    appResourcesDir = "",
    editorLanguageServicesDir = "",
    desktopDir = "",
    documentsDir = "",
    downloadsDir = "",
    getExtraEnv = null,
  } = config;
  const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === "path") || "PATH";
  const pythonDirectory = path.isAbsolute(pythonCommand) ? path.dirname(pythonCommand) : "";
  const githubDirectory = path.isAbsolute(githubCliCommand) ? path.dirname(githubCliCommand) : "";
  const childPath = [...new Set([pythonDirectory, githubDirectory, ...(process.env[pathKey] || "").split(path.delimiter)])].filter(Boolean).join(path.delimiter);
  const dynamicExtraEnv = typeof getExtraEnv === "function" ? (getExtraEnv() || {}) : {};

  const child = spawnProcess(pythonCommand, ["-m", "backend"], {
    cwd: getAppRoot(),
    env: {
      ...process.env,
      ...dynamicExtraEnv,
      [pathKey]: childPath,
      PYTHONUNBUFFERED: "1",
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8",
      MINICODE_BACKEND_HOST: backendHost,
      MINICODE_BACKEND_PORT: String(resolvedBackendPort),
      MINICODE_API_BASE_URL: resolvedApiBaseUrl,
      MINICODE_WS_BASE_URL: resolvedWsBaseUrl,
      MINICODE_FRONTEND_URL: resolvedFrontendUrl,
      MINICODE_CORS_ORIGINS: mergeCorsOrigins(process.env.MINICODE_CORS_ORIGINS, [APP_PROTOCOL_ORIGIN]),
      MINICODE_RUNTIME_TOKEN: runtimeToken,
      MINICODE_DESKTOP_OWNED: "1",
      MINICODE_STATE_ROOT: stateRoot,
      MINICODE_APP_RESOURCES_DIR: appResourcesDir,
      MINICODE_GH_COMMAND: githubCliCommand,
      MINICODE_DESKTOP_DIR: desktopDir,
      MINICODE_EDITOR_NODE: process.execPath,
      MINICODE_EDITOR_LANGUAGE_SERVICES_DIR: editorLanguageServicesDir,
      MINICODE_DOCUMENTS_DIR: documentsDir,
      MINICODE_DOWNLOADS_DIR: downloadsDir,
      PYTHONPATH: [getAppRoot(), process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
    },
    // The pipe belongs to Electron; EOF remains a lifetime boundary when quit handlers cannot run.
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });

  backendProcess = child;
  backendManagedByApp = true;

  attachBackendLogStream(child.stdout, writeStdout);
  attachBackendLogStream(child.stderr, writeStderr);

  child.once("exit", (code, signal) => {
    const reason = signal ? `signal=${signal}` : `code=${code}`;
    writeStderr(`[backend] exited (${reason})\n`);
    if (process.platform !== "win32" && !orphanCleanupTriggered.has(child)) {
      void cleanupOrphanedProcessGroup(child, "SIGTERM").catch(() => {});
    }
    if (backendProcess !== child) return;
    const shouldRestart = backendManagedByApp && !backendStopRequested;
    backendProcess = null;
    backendManagedByApp = false;
    if (shouldRestart) {
      scheduleBackendRestart(`process exited with ${reason}`);
    }
  });

  child.on("error", (error) => {
    writeStderr(`[backend] failed to start: ${error.message}\n`);
    if (backendProcess !== child) return;
    const shouldRestart = backendManagedByApp && !backendStopRequested;
    backendProcess = null;
    backendManagedByApp = false;
    if (shouldRestart) scheduleBackendRestart("spawn error");
  });

  return child;
}

function childHasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForChildExit(child, timeoutMs) {
  if (childHasExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer = null;
    const finish = (exited) => {
      if (timer !== null) clearTimeout(timer);
      child.removeListener("exit", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    child.once("exit", onExit);
    timer = setTimeout(() => finish(false), timeoutMs);
    if (childHasExited(child)) finish(true);
  });
}

function orderUnixDescendantsFromPs(stdout, rootPid, selfPid = process.pid) {
  if (!stdout || !Number.isInteger(rootPid) || rootPid <= 0) return [];
  const childrenByParent = new Map();
  const groupMembers = new Set();
  for (const rawLine of String(stdout).split(/\r?\n/)) {
    const parts = rawLine.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number.parseInt(parts[0], 10);
    const ppid = Number.parseInt(parts[1], 10);
    const pgid = Number.parseInt(parts[2], 10);
    if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid) continue;
    if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
    childrenByParent.get(ppid).push(pid);
    if (pgid === rootPid && pid !== rootPid) groupMembers.add(pid);
  }
  // BFS from rootPid to record tree depth, then sort leaf-to-root (deepest first).
  const depthByPid = new Map();
  const queue = [{ pid: rootPid, depth: 0 }];
  const visited = new Set([rootPid]);
  while (queue.length > 0) {
    const { pid, depth } = queue.shift();
    for (const childPid of childrenByParent.get(pid) || []) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      depthByPid.set(childPid, depth + 1);
      queue.push({ pid: childPid, depth: depth + 1 });
    }
  }
  for (const memberPid of groupMembers) {
    if (!depthByPid.has(memberPid)) depthByPid.set(memberPid, 1);
  }
  return [...depthByPid.entries()]
    .sort((a, b) => b[1] - a[1] || b[0] - a[0])
    .map(([pid]) => pid);
}

function listUnixDescendantPids(rootPid) {
  if (process.platform === "win32" || !Number.isInteger(rootPid) || rootPid <= 0) {
    return Promise.resolve([]);
  }
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-eo", "pid=,ppid=,pgid="], { timeout: 1500, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) {
        resolve([]);
        return;
      }
      resolve(orderUnixDescendantsFromPs(stdout, rootPid, process.pid));
    });
  });
}

async function cleanupOrphanedProcessGroup(child, signal = "SIGTERM") {
  if (!child || process.platform === "win32") return;
  if (orphanCleanupTriggered.has(child)) return;
  orphanCleanupTriggered.add(child);
  const pid = child.pid;
  // Never pass pid <= 1 to kill(-pid, ...): kill(-1, sig) signals every process of the current user!
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  const hasRealSpawn = spawnProcess === spawn;
  const effectiveKill = killProcess || (hasRealSpawn ? process.kill.bind(process) : null);
  const effectiveList = listDescendants || (hasRealSpawn ? listUnixDescendantPids : null);
  if (!effectiveKill) return;
  let descendants = [];
  if (effectiveList) {
    try {
      descendants = await effectiveList(pid);
    } catch {
      descendants = [];
    }
  }
  for (const descendantPid of descendants) {
    if (!Number.isInteger(descendantPid) || descendantPid <= 0 || descendantPid === process.pid || descendantPid === pid) {
      continue;
    }
    try {
      effectiveKill(descendantPid, signal);
    } catch (error) {
      if (error?.code !== "ESRCH" && error?.code !== "EPERM") {
        writeStderr(`[backend] failed to signal orphaned descendant ${descendantPid} (${signal}): ${error.message}\n`);
      }
    }
  }
  try {
    effectiveKill(-pid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH" && error?.code !== "EPERM") {
      writeStderr(`[backend] failed to signal orphaned process group -${pid} (${signal}): ${error.message}\n`);
    }
  }
}

async function terminateProcessTree(child, signal = "SIGTERM") {
  if (!child) return;
  const exited = childHasExited(child);
  if (process.platform === "win32") {
    if (exited) return;
    await new Promise((resolve) => {
      spawnProcess("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true })
        .once("exit", resolve)
        .once("error", resolve);
    });
    return;
  }
  const hasRealSpawn = spawnProcess === spawn;
  const effectiveKill = killProcess || (hasRealSpawn ? process.kill.bind(process) : null);
  const effectiveList = listDescendants || (hasRealSpawn ? listUnixDescendantPids : null);
  const pid = child.pid;
  // Codex parity (app-server-host.js / process-telemetry-worker.js):
  // Collect descendants BEFORE signaling the parent so reparented MCP/LSP/shell
  // subprocesses cannot escape, then signal leaf-to-root and the detached PGID.
  if (effectiveKill && Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
    orphanCleanupTriggered.add(child);
    let descendants = [];
    if (effectiveList) {
      try {
        descendants = await effectiveList(pid);
      } catch {
        descendants = [];
      }
    }
    for (const descendantPid of descendants) {
      if (!Number.isInteger(descendantPid) || descendantPid <= 0 || descendantPid === process.pid || descendantPid === pid) {
        continue;
      }
      try {
        effectiveKill(descendantPid, signal);
      } catch (error) {
        if (error?.code !== "ESRCH" && error?.code !== "EPERM") {
          writeStderr(`[backend] failed to signal descendant ${descendantPid} (${signal}): ${error.message}\n`);
        }
      }
    }
    let groupSignaled = false;
    try {
      effectiveKill(-pid, signal);
      groupSignaled = true;
    } catch (error) {
      if (error?.code !== "ESRCH" && error?.code !== "EPERM") {
        writeStderr(`[backend] failed to signal process group -${pid} (${signal}): ${error.message}\n`);
      }
    }
    if (!groupSignaled && !exited) {
      try {
        child.kill(signal);
      } catch {
        // Already exited.
      }
    }
    return;
  }
  if (!exited) {
    try {
      child.kill(signal);
    } catch {
      // Already exited.
    }
  }
}

async function retireBackendSidecar(child, reason = "readiness failure") {
  if (backendProcess !== child || !backendManagedByApp) return false;
  writeStderr(`[backend] retiring unready process (${reason})\n`);
  await terminateProcessTree(child, "SIGTERM");
  if (!await waitForChildExit(child, 3000) && !childHasExited(child)) {
    await terminateProcessTree(child, "SIGKILL");
    await waitForChildExit(child, 1000);
  }
  if (backendProcess === child) {
    throw new Error("Backend process did not exit after retirement.");
  }
  return true;
}

async function stopBackendSidecar() {
  requestBackendStop();

  if (!backendProcess || !backendManagedByApp) return;

  const child = backendProcess;
  const { resolvedApiBaseUrl = "", runtimeToken = "" } = config;
  try {
    if (resolvedApiBaseUrl) {
      await fetch(`${resolvedApiBaseUrl}/api/runtime/shutdown`, {
        method: "POST",
        headers: runtimeToken ? { "x-minicode-token": runtimeToken } : {},
        signal: AbortSignal.timeout(2000),
      });
    }
    if (!await waitForChildExit(child, 5000)) {
      await terminateProcessTree(child, "SIGTERM");
    } else if (process.platform !== "win32") {
      await cleanupOrphanedProcessGroup(child, "SIGTERM");
    }
  } catch (error) {
    writeStderr(`[backend] failed to stop: ${error.message}\n`);
    await terminateProcessTree(child, "SIGTERM");
  }
  if (!await waitForChildExit(child, 3000)) {
    await terminateProcessTree(child, "SIGKILL");
    await waitForChildExit(child, 1000);
  }
}

function requestBackendStop() {
  backendStopRequested = true;
  clearBackendRestartTimer();
}

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------

const READINESS_RETRY_BACKOFF_MS = Object.freeze([40, 80, 150, 250]);

async function waitForBackendReady(apiBaseUrl, timeoutMs = 30000, { signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  // `/readyz` is the canonical MiniCode readiness contract.  A desktop may
  // also attach to an already-running compatible backend from an older build
  // which only exposes `/health`; accept that explicit legacy endpoint when
  // the canonical route is absent, while retaining the same readiness loop.
  const readinessUrl = `${apiBaseUrl}/readyz`;
  const legacyHealthUrl = `${apiBaseUrl}/health`;
  let endpointUrl = readinessUrl;
  let attempt = 0;

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error(`Backend readiness check aborted: ${readinessUrl}`);
    }
    const remainingMs = Math.max(1, deadline - Date.now());
    const deadlineSignal = AbortSignal.timeout(remainingMs);
    const requestSignal = signal
      ? AbortSignal.any([signal, deadlineSignal])
      : deadlineSignal;
    try {
      const response = await fetch(endpointUrl, { signal: requestSignal });
      if (response.ok) {
        backendRestartAttempt = 0;
        return;
      }
      if (endpointUrl === readinessUrl && response.status === 404) {
        endpointUrl = legacyHealthUrl;
      }
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : error;
      }
    }
    const baseDelayMs = READINESS_RETRY_BACKOFF_MS[Math.min(attempt, READINESS_RETRY_BACKOFF_MS.length - 1)];
    attempt += 1;
    const retryDelayMs = Math.min(baseDelayMs, Math.max(0, deadline - Date.now()));
    if (retryDelayMs > 0) await sleep(retryDelayMs);
  }

  throw new Error(`Backend readiness check timed out: ${endpointUrl}`);
}

async function waitForOwnedBackendReady(child, runtime, timeoutMs) {
  const controller = new AbortController();
  const abortForExit = () => {
    controller.abort(new Error("Backend sidecar exited before becoming ready."));
  };
  child.once("exit", abortForExit);
  child.once("error", abortForExit);
  if (childHasExited(child)) abortForExit();
  try {
    await waitForBackendReady(runtime.apiBaseUrl, timeoutMs, {
      signal: controller.signal,
    });
    if (backendProcess !== child) {
      throw new Error("Backend sidecar changed while readiness was being checked.");
    }
  } finally {
    child.removeListener("exit", abortForExit);
    child.removeListener("error", abortForExit);
  }
}

async function launchBackendSidecar({ resolveRuntime, getRuntime, timeoutMs = 30000 }) {
  if (backendLaunchPromise) return backendLaunchPromise;

  const launch = (async () => {
    let child = backendProcess;
    const runtime = child ? getRuntime() : await resolveRuntime();
    child = child || startBackendSidecar();
    if (!child) {
      throw new Error("Backend sidecar did not start.");
    }
    try {
      await waitForOwnedBackendReady(child, runtime, timeoutMs);
      return runtime;
    } catch (error) {
      await retireBackendSidecar(child, "readiness check failed");
      throw error;
    }
  })();

  backendLaunchPromise = launch;
  try {
    return await launch;
  } finally {
    if (backendLaunchPromise === launch) {
      backendLaunchPromise = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Accessors
// ---------------------------------------------------------------------------

function getPendingBackendLaunch() {
  return backendLaunchPromise;
}

function getBackendProcess() {
  return backendProcess;
}

function isBackendManagedByApp() {
  return backendManagedByApp;
}

function getBackendRestartAttempt() {
  return backendRestartAttempt;
}

function resetStopRequested() {
  backendStopRequested = false;
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  init,
  startBackendSidecar,
  mergeCorsOrigins,
  retireBackendSidecar,
  stopBackendSidecar,
  terminateProcessTree,
  cleanupOrphanedProcessGroup,
  listUnixDescendantPids,
  orderUnixDescendantsFromPs,
  READINESS_RETRY_BACKOFF_MS,
  requestBackendStop,
  waitForBackendReady,
  launchBackendSidecar,
  getPendingBackendLaunch,
  getBackendProcess,
  isBackendManagedByApp,
  getBackendRestartAttempt,
  resetStopRequested,
  clearBackendRestartTimer,
};
