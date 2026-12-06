"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const TARGET_TRIPLES = {
  "darwin:arm64": "aarch64-apple-darwin",
  "darwin:x64": "x86_64-apple-darwin",
  "win32:x64": "x86_64-pc-windows-msvc",
  "win32:arm64": "aarch64-pc-windows-msvc",
  "linux:x64": "x86_64-unknown-linux-gnu",
  "linux:arm64": "aarch64-unknown-linux-gnu",
};

function resolveNativeNetworkBinary({
  platform = process.platform,
  arch = process.arch,
  resourcesPath = process.resourcesPath || "",
  repoRoot = path.resolve(__dirname, ".."),
  existsSync = fs.existsSync,
} = {}) {
  const triple = TARGET_TRIPLES[`${platform}:${arch}`];
  if (!triple) return null;
  const exeName = platform === "win32" ? "minicode-network.exe" : "minicode-network";
  const candidates = [];
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, "backend", "network", "resources", triple, exeName));
    candidates.push(path.join(resourcesPath, "network", "resources", triple, exeName));
  }
  candidates.push(path.join(repoRoot, "backend", "network", "resources", triple, exeName));
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

function originsToBrowserTargets(origins) {
  const seen = new Map();
  const list = origins instanceof Set || Array.isArray(origins) ? origins : [];
  for (const raw of list) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    let host = String(parsed.hostname || "").trim().toLowerCase();
    if (host.startsWith("[") && host.endsWith("]")) {
      host = host.slice(1, -1);
    }
    host = host.replace(/\.+$/, "");
    if (!host) continue;
    const protocol = parsed.protocol === "https:" ? "https_connect" : "http";
    const port = parsed.port
      ? Number(parsed.port)
      : (parsed.protocol === "https:" ? 443 : 80);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    const key = `${protocol}|${host}|${port}`;
    if (!seen.has(key)) {
      seen.set(key, { host, port, protocol });
    }
  }
  return Array.from(seen.values()).sort((a, b) => (
    (a.host < b.host ? -1 : a.host > b.host ? 1 : 0)
    || (a.port - b.port)
    || (a.protocol < b.protocol ? -1 : a.protocol > b.protocol ? 1 : 0)
  ));
}

function createNativeBrowserProxy({
  executionId = "embedded-browser",
  binaryPath = undefined,
  spawnProcess = spawn,
  logger = () => {},
  requestTimeoutMs = 10_000,
  maxCrashRecoveries = 3,
} = {}) {
  let child = null;
  let stdoutBuffer = "";
  let nextId = 1;
  let startedProxy = null;
  let startPromise = null;
  let recoveryPromise = null;
  let releasing = false;
  let consecutiveCrashRecoveries = 0;
  let missingLogged = false;
  const attachedSessions = new Set();
  const pending = new Map();
  let lastTargetsJson = "[]";
  let desiredOrigins = [];
  let syncQueue = Promise.resolve();

  function failAllPending(error) {
    for (const [id, waiter] of pending.entries()) {
      clearTimeout(waiter.timer);
      pending.delete(id);
      waiter.reject(error);
    }
  }

  function liveAttachedSessions() {
    const live = [];
    for (const session of Array.from(attachedSessions)) {
      if (!session || typeof session.setProxy !== "function" || session.isDestroyed?.()) {
        attachedSessions.delete(session);
        continue;
      }
      live.push(session);
    }
    return live;
  }

  async function applyProxyToSessions(proxyUrl) {
    const sessions = liveAttachedSessions();
    await Promise.allSettled(sessions.map((session) => (
      Promise.resolve(session.setProxy({
        proxyRules: proxyUrl,
        proxyBypassRules: "<-loopback>",
      })).catch((error) => {
        logger(`[desktop] native browser proxy failed to bind session: ${error?.message || error}`);
      })
    )));
  }

  async function fallbackSessionsToSystemProxy(reason) {
    const sessions = liveAttachedSessions();
    if (sessions.length === 0) return;
    logger(`[desktop] native browser proxy falling back ${sessions.length} session(s) to system proxy: ${reason}`);
    await Promise.allSettled(sessions.map((session) => (
      Promise.resolve(session.setProxy({ mode: "system" })).catch((error) => {
        logger(`[desktop] native browser proxy system fallback failed: ${error?.message || error}`);
      })
    )));
  }

  function resetProcess(reason) {
    const err = reason instanceof Error ? reason : new Error(String(reason || "Native browser proxy exited"));
    failAllPending(err);
    child = null;
    stdoutBuffer = "";
    startedProxy = null;
    startPromise = null;
    lastTargetsJson = "[]";
  }

  function handleUnexpectedExit(reason) {
    resetProcess(reason);
    if (releasing) return;
    if (liveAttachedSessions().length === 0) return;
    if (recoveryPromise) return;
    recoveryPromise = (async () => {
      try {
        if (consecutiveCrashRecoveries < maxCrashRecoveries) {
          consecutiveCrashRecoveries += 1;
          logger(`[desktop] native browser proxy crashed (${reason}); attempting restart ${consecutiveCrashRecoveries}/${maxCrashRecoveries}`);
          const restarted = await start();
          if (restarted?.proxyUrl) {
            await applyProxyToSessions(restarted.proxyUrl);
            return true;
          }
        }
        await fallbackSessionsToSystemProxy(`recovery exhausted after ${reason}`);
        return false;
      } catch (error) {
        await fallbackSessionsToSystemProxy(error?.message || String(error));
        return false;
      } finally {
        recoveryPromise = null;
      }
    })();
  }

  function handleStdoutChunk(chunk) {
    stdoutBuffer += String(chunk || "");
    let newlineIndex = stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = stdoutBuffer.slice(0, newlineIndex).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      if (line) {
        try {
          const message = JSON.parse(line);
          const id = message?.id;
          if (id !== undefined && id !== null && pending.has(id)) {
            const waiter = pending.get(id);
            pending.delete(id);
            clearTimeout(waiter.timer);
            if (message.error) {
              waiter.reject(new Error(message.error.message || JSON.stringify(message.error)));
            } else {
              waiter.resolve(message.result);
            }
          }
        } catch (error) {
          logger(`[desktop] native browser proxy ignored malformed line: ${error?.message || error}`);
        }
      }
      newlineIndex = stdoutBuffer.indexOf("\n");
    }
  }

  function rpc(method, params = {}) {
    if (!child || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
      return Promise.reject(new Error("Native browser proxy is not running"));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Native browser proxy RPC '${method}' timed out after ${requestTimeoutMs}ms`));
      }, requestTimeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  async function start() {
    if (startedProxy && child && child.exitCode === null) return startedProxy;
    if (startPromise) return startPromise;
    startPromise = (async () => {
      const resolvedBinary = binaryPath === undefined ? resolveNativeNetworkBinary() : binaryPath;
      if (!resolvedBinary) {
        if (!missingLogged) {
          missingLogged = true;
          logger("[desktop] native browser proxy binary not present for current target; using renderer/DNS SSRF guard");
        }
        return null;
      }
      const proc = spawnProcess(resolvedBinary, [], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      child = proc;
      let startupComplete = false;
      proc.stdout?.on("data", handleStdoutChunk);
      proc.stderr?.on("data", (chunk) => {
        const text = String(chunk || "").trim();
        if (text) logger(`[desktop] native-network: ${text.slice(0, 400)}`);
      });
      proc.once("error", (error) => {
        logger(`[desktop] native browser proxy error: ${error?.message || error}`);
        if (child === proc) {
          if (startupComplete) handleUnexpectedExit(error?.message || String(error));
          else resetProcess(error);
        }
      });
      proc.once("exit", (code, signal) => {
        if (child === proc) {
          const reason = `Native browser proxy exited (code=${code}, signal=${signal})`;
          if (startupComplete) handleUnexpectedExit(reason);
          else resetProcess(new Error(reason));
        }
      });
      try {
        const identity = await rpc("identity", {});
        if (identity?.identity !== "minicode-network") {
          throw new Error(`Unexpected native network identity: ${JSON.stringify(identity)}`);
        }
        const started = await rpc("network/startBrowser", { executionId });
        if (!started?.proxyUrl) {
          throw new Error("Native browser proxy did not return proxyUrl");
        }
        startedProxy = {
          proxyUrl: String(started.proxyUrl),
          allowLocalBinding: Boolean(started.allowLocalBinding),
          sourceCommit: String(started.sourceCommit || ""),
        };
        const initialTargets = originsToBrowserTargets(desiredOrigins);
        if (initialTargets.length > 0) {
          await rpc("network/setBrowserTargets", { executionId, targets: initialTargets });
          lastTargetsJson = JSON.stringify(initialTargets);
        }
        startupComplete = true;
        return startedProxy;
      } catch (error) {
        logger(`[desktop] native browser proxy startup failed: ${error?.message || error}`);
        try { proc.kill?.(); } catch {}
        if (child === proc) resetProcess(error);
        return null;
      }
    })();
    try {
      return await startPromise;
    } finally {
      if (!startedProxy) startPromise = null;
    }
  }

  async function attachSession(session) {
    if (!session || typeof session.setProxy !== "function") return null;
    attachedSessions.add(session);
    consecutiveCrashRecoveries = 0;
    const info = await start();
    if (!info?.proxyUrl) return null;
    // Use "<-loopback>" so Chromium routes loopback destinations through the native proxy,
    // letting network/setBrowserTargets enforce explicit local/preview origin grants.
    await session.setProxy({
      proxyRules: info.proxyUrl,
      proxyBypassRules: "<-loopback>",
    });
    return info;
  }

  async function detachSession(session) {
    if (!session) return false;
    const removed = attachedSessions.delete(session);
    if (removed && typeof session.setProxy === "function" && !session.isDestroyed?.()) {
      try {
        await session.setProxy({ mode: "system" });
      } catch {}
    }
    return removed;
  }

  function setApprovedOrigins(origins) {
    desiredOrigins = Array.from(origins instanceof Set || Array.isArray(origins) ? origins : []);
    syncQueue = syncQueue.then(async () => {
      if (recoveryPromise) {
        try { await recoveryPromise; } catch {}
      }
      if (!startedProxy || !child || child.exitCode !== null) return false;
      const targets = originsToBrowserTargets(desiredOrigins);
      const serialized = JSON.stringify(targets);
      if (serialized === lastTargetsJson) return true;
      try {
        await rpc("network/setBrowserTargets", { executionId, targets });
        lastTargetsJson = serialized;
        return true;
      } catch (error) {
        logger(`[desktop] native browser proxy target sync failed: ${error?.message || error}`);
        return false;
      }
    });
    return syncQueue;
  }

  async function release() {
    releasing = true;
    const proc = child;
    const hadProxy = Boolean(startedProxy);
    const sessionsToRestore = liveAttachedSessions();
    attachedSessions.clear();
    desiredOrigins = [];
    if (proc && hadProxy && proc.exitCode === null) {
      try {
        await rpc("network/release", { executionId });
      } catch {}
    }
    if (proc) {
      try { proc.stdin?.end?.(); } catch {}
      try { if (proc.exitCode === null) proc.kill?.(); } catch {}
    }
    resetProcess(new Error("Native browser proxy released"));
    await Promise.allSettled(sessionsToRestore.map((session) => (
      Promise.resolve(session.setProxy({ mode: "system" })).catch(() => {})
    )));
    releasing = false;
    return true;
  }

  function getState() {
    let targetCount = 0;
    try { targetCount = JSON.parse(lastTargetsJson).length; } catch {}
    return {
      active: Boolean(startedProxy && child && child.exitCode === null),
      proxyUrl: startedProxy?.proxyUrl || null,
      executionId,
      targetCount,
      attachedSessionCount: liveAttachedSessions().length,
      crashRecoveryAttempts: consecutiveCrashRecoveries,
    };
  }

  return {
    start,
    attachSession,
    detachSession,
    setApprovedOrigins,
    release,
    getState,
    waitForRecovery: () => recoveryPromise || Promise.resolve(false),
  };
}

module.exports = {
  resolveNativeNetworkBinary,
  originsToBrowserTargets,
  createNativeBrowserProxy,
};
