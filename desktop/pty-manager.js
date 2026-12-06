"use strict";

const fs = require("node:fs");
const path = require("node:path");
const desktopPreferences = require("./preferences");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const ptySessions = new Map();
let ptyIdCounter = 1;
let ptyCleanupDone = false;

// Bounded per-session scrollback so a renderer refresh/reconnect can restore
// history (the renderer's xterm buffer is lost on reload). Kept in the main
// process and exposed via pty.list / pty.snapshot.
const PTY_SCROLLBACK_MAX_CHARS = 200000;
const PTY_SCROLLBACK_COMPACT_CHARS = PTY_SCROLLBACK_MAX_CHARS + 65536;
const PTY_SCROLLBACK_COMPACT_CHUNKS = 128;
const PTY_SNAPSHOT_DEFAULT_CHARS = 100000;
const PTY_LIST_PREVIEW_CHARS = 8000;
const PTY_OUTPUT_BATCH_MS = 16;
const PTY_OUTPUT_BATCH_FLUSH_CHARS = 64 * 1024;
const PTY_OUTPUT_IMMEDIATE_BURST_CHUNKS = 2;
const PTY_OUTPUT_IMMEDIATE_MAX_CHARS = 16 * 1024;
const PTY_BACKPRESSURE_HIGH_WATER_CHARS = 256 * 1024;
const PTY_BACKPRESSURE_LOW_WATER_CHARS = 64 * 1024;
const PTY_BACKPRESSURE_ACK_TIMEOUT_MS = 2000;
const PTY_BACKPRESSURE_LEGACY_ACK_TIMEOUT_MS = 400;
const PTY_EXITED_SESSION_TTL_MS = 30 * 60 * 1000;
const PTY_EXITED_SESSION_MAX = 24;
const PTY_WRITE_CHUNK_CHARS = 8192;
const PTY_WRITE_MAX_CHARS = 1024 * 1024;
const PTY_KILL_EXIT_TIMEOUT_MS = 3000;
const PTY_FORCE_KILL_EXIT_TIMEOUT_MS = 1000;
const PTY_LIVE_SESSION_MAX = Math.max(
  1,
  Math.min(Number(process.env.MINICODE_PTY_MAX_LIVE_SESSIONS) || 8, 32),
);

// Dependencies injected via init()
let pty = null;
let loadPty = null;
let ptyLoadAttempted = false;
let sanitizedPtyEnv = () => ({});
let getWorktreeShellEnvironmentForCwd = null;
let appendDesktopLog = () => {};
let getWindowByInstanceId = () => null;
let assertTrustedPath = null;
let onExecSpawned = null;
let onExecExited = null;
let killExitTimeoutMs = PTY_KILL_EXIT_TIMEOUT_MS;
let forceKillExitTimeoutMs = PTY_FORCE_KILL_EXIT_TIMEOUT_MS;
let outputBatchMs = PTY_OUTPUT_BATCH_MS;
let outputBatchFlushChars = PTY_OUTPUT_BATCH_FLUSH_CHARS;
let immediateBurstChunks = PTY_OUTPUT_IMMEDIATE_BURST_CHUNKS;
let backpressureHighWaterChars = PTY_BACKPRESSURE_HIGH_WATER_CHARS;
let backpressureLowWaterChars = PTY_BACKPRESSURE_LOW_WATER_CHARS;
let backpressureAckTimeoutMs = PTY_BACKPRESSURE_ACK_TIMEOUT_MS;
let legacyAckTimeoutMs = PTY_BACKPRESSURE_LEGACY_ACK_TIMEOUT_MS;

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

function init(deps) {
  if (deps.pty !== undefined) {
    pty = deps.pty;
    ptyLoadAttempted = true;
  }
  if (typeof deps.loadPty === "function") {
    loadPty = deps.loadPty;
    if (deps.pty === undefined) {
      pty = null;
      ptyLoadAttempted = false;
    }
  }
  if (typeof deps.sanitizedPtyEnv === "function") sanitizedPtyEnv = deps.sanitizedPtyEnv;
  if (deps.getWorktreeShellEnvironmentForCwd !== undefined) {
    getWorktreeShellEnvironmentForCwd = typeof deps.getWorktreeShellEnvironmentForCwd === "function"
      ? deps.getWorktreeShellEnvironmentForCwd
      : null;
  }
  if (typeof deps.appendDesktopLog === "function") appendDesktopLog = deps.appendDesktopLog;
  if (typeof deps.getWindowByInstanceId === "function") getWindowByInstanceId = deps.getWindowByInstanceId;
  if (typeof deps.assertTrustedPath === "function") assertTrustedPath = deps.assertTrustedPath;
  if (typeof deps.onExecSpawned === "function") onExecSpawned = deps.onExecSpawned;
  if (typeof deps.onExecExited === "function") onExecExited = deps.onExecExited;
  killExitTimeoutMs = Number.isFinite(deps.killExitTimeoutMs)
    ? Math.max(1, Math.floor(deps.killExitTimeoutMs))
    : PTY_KILL_EXIT_TIMEOUT_MS;
  forceKillExitTimeoutMs = Number.isFinite(deps.forceKillExitTimeoutMs)
    ? Math.max(1, Math.floor(deps.forceKillExitTimeoutMs))
    : PTY_FORCE_KILL_EXIT_TIMEOUT_MS;
  outputBatchMs = Number.isFinite(deps.outputBatchMs)
    ? Math.max(0, Math.floor(deps.outputBatchMs))
    : PTY_OUTPUT_BATCH_MS;
  outputBatchFlushChars = Number.isFinite(deps.outputBatchFlushChars)
    ? Math.max(1024, Math.floor(deps.outputBatchFlushChars))
    : PTY_OUTPUT_BATCH_FLUSH_CHARS;
  immediateBurstChunks = Number.isFinite(deps.immediateBurstChunks)
    ? Math.max(0, Math.floor(deps.immediateBurstChunks))
    : PTY_OUTPUT_IMMEDIATE_BURST_CHUNKS;
  backpressureHighWaterChars = Number.isFinite(deps.backpressureHighWaterChars)
    ? Math.max(outputBatchFlushChars, Math.floor(deps.backpressureHighWaterChars))
    : PTY_BACKPRESSURE_HIGH_WATER_CHARS;
  backpressureLowWaterChars = Number.isFinite(deps.backpressureLowWaterChars)
    ? Math.max(0, Math.min(backpressureHighWaterChars, Math.floor(deps.backpressureLowWaterChars)))
    : Math.min(PTY_BACKPRESSURE_LOW_WATER_CHARS, backpressureHighWaterChars);
  backpressureAckTimeoutMs = Number.isFinite(deps.backpressureAckTimeoutMs)
    ? Math.max(10, Math.floor(deps.backpressureAckTimeoutMs))
    : PTY_BACKPRESSURE_ACK_TIMEOUT_MS;
  legacyAckTimeoutMs = Number.isFinite(deps.legacyAckTimeoutMs)
    ? Math.max(10, Math.floor(deps.legacyAckTimeoutMs))
    : PTY_BACKPRESSURE_LEGACY_ACK_TIMEOUT_MS;
}

// ---------------------------------------------------------------------------
// Session management
// ---------------------------------------------------------------------------

function getSendTarget(session) {
  const win = session.window;
  if (win && !win.isDestroyed()) {
    return win.webContents;
  }
  return null;
}

function normalizeConversationId(conversationId) {
  return typeof conversationId === "string" ? conversationId.trim() : "";
}

function requireConversationId(conversationId) {
  const normalized = normalizeConversationId(conversationId);
  if (!normalized) {
    throw new Error("Terminal conversation owner is required.");
  }
  return normalized;
}

function isOwnedBy(session, conversationId, windowInstanceId) {
  const owner = normalizeConversationId(conversationId);
  return Boolean(owner && session && session.conversationId === owner && session.windowInstanceId === windowInstanceId);
}

function detachSlicedString(text) {
  if (!text) return "";
  return Buffer.from(text, "utf16le").toString("utf16le");
}

function compactSessionScrollback(session) {
  if (!session.scrollbackChunks || session.scrollbackChunks.length === 0) {
    session.scrollbackChunks = [];
    session.scrollbackChars = 0;
    return "";
  }
  const joined = session.scrollbackChunks.length === 1
    ? session.scrollbackChunks[0]
    : session.scrollbackChunks.join("");
  const bounded = joined.length > PTY_SCROLLBACK_MAX_CHARS
    ? detachSlicedString(joined.slice(joined.length - PTY_SCROLLBACK_MAX_CHARS))
    : joined;
  session.scrollbackChunks = bounded ? [bounded] : [];
  session.scrollbackChars = bounded.length;
  return bounded;
}

function appendScrollbackChunk(session, text) {
  session.scrollbackChunks.push(text);
  session.scrollbackChars += text.length;
  if (
    session.scrollbackChars > PTY_SCROLLBACK_COMPACT_CHARS
    || session.scrollbackChunks.length >= PTY_SCROLLBACK_COMPACT_CHUNKS
  ) {
    compactSessionScrollback(session);
  }
}

function readSessionScrollback(session) {
  if (!session.scrollbackChunks || session.scrollbackChunks.length === 0) return "";
  if (session.scrollbackChunks.length === 1 && session.scrollbackChars <= PTY_SCROLLBACK_MAX_CHARS) {
    return session.scrollbackChunks[0];
  }
  return compactSessionScrollback(session);
}

function clearSessionTimers(session) {
  if (!session) return;
  if (session.flushTimer) {
    clearTimeout(session.flushTimer);
    session.flushTimer = null;
  }
  if (session.burstResetTimer) {
    clearTimeout(session.burstResetTimer);
    session.burstResetTimer = null;
  }
  if (session.ackResumeTimer) {
    clearTimeout(session.ackResumeTimer);
    session.ackResumeTimer = null;
  }
  session.unackedChars = 0;
  session.ackedCursor = session.sentCursor || 0;
  if (session.pausedForBackpressure) {
    session.pausedForBackpressure = false;
    try { session.process?.resume?.(); } catch {}
  }
}

function clearAckResumeTimer(session) {
  if (session?.ackResumeTimer) {
    clearTimeout(session.ackResumeTimer);
    session.ackResumeTimer = null;
  }
}

function scheduleAckSafetyResume(session) {
  if (!session || !session.pausedForBackpressure || session.ackResumeTimer || session.isAlive === false) return;
  const timeoutMs = session.ackFlowEnabled ? backpressureAckTimeoutMs : legacyAckTimeoutMs;
  session.ackResumeTimer = setTimeout(() => {
    session.ackResumeTimer = null;
    if (!session || session.isAlive === false) return;
    // Older renderers (or stalled tabs) that do not emit ackOutput must never deadlock PTY output.
    session.unackedChars = 0;
    session.ackedCursor = session.sentCursor || session.ackedCursor || 0;
    if (session.pausedForBackpressure && session.pendingChars <= backpressureLowWaterChars) {
      session.pausedForBackpressure = false;
      try { session.process?.resume?.(); } catch {}
    }
  }, timeoutMs);
  session.ackResumeTimer.unref?.();
}

function maybePauseForBackpressure(session) {
  if (!session || session.isAlive === false) return;
  const inflight = (session.pendingChars || 0) + (session.unackedChars || 0);
  if (
    inflight >= backpressureHighWaterChars
    && !session.pausedForBackpressure
    && typeof session.process?.pause === "function"
  ) {
    session.pausedForBackpressure = true;
    try { session.process.pause(); } catch {}
  }
  if (session.pausedForBackpressure && (session.pendingChars || 0) <= backpressureLowWaterChars) {
    scheduleAckSafetyResume(session);
  }
}

function maybeResumeAfterBackpressure(session) {
  if (!session || !session.pausedForBackpressure) return;
  const pending = session.pendingChars || 0;
  const unacked = session.unackedChars || 0;
  if (pending + unacked <= backpressureLowWaterChars) {
    clearAckResumeTimer(session);
    session.pausedForBackpressure = false;
    try { session.process?.resume?.(); } catch {}
    return;
  }
  if (pending <= backpressureLowWaterChars) {
    scheduleAckSafetyResume(session);
  }
}

function recordDispatchedOutput(session, length, endCursor) {
  if (!session || !length) return;
  session.sentCursor = Math.max(session.sentCursor || 0, Number(endCursor) || 0);
  session.unackedChars = (session.unackedChars || 0) + length;
  maybePauseForBackpressure(session);
}

function dequeuePendingBatch(session, maxChars) {
  const startCursor = session.pendingStartCursor;
  if (maxChars == null || session.pendingChars <= maxChars) {
    const data = session.pendingChunks.length === 1
      ? session.pendingChunks[0]
      : session.pendingChunks.join("");
    session.pendingChunks = [];
    session.pendingChars = 0;
    session.pendingStartCursor = null;
    return { data, startCursor, endCursor: startCursor + data.length };
  }
  const parts = [];
  let remaining = maxChars;
  let taken = 0;
  while (remaining > 0 && session.pendingChunks.length > 0) {
    const head = session.pendingChunks[0];
    if (head.length <= remaining) {
      parts.push(session.pendingChunks.shift());
      remaining -= head.length;
      taken += head.length;
    } else {
      parts.push(detachSlicedString(head.slice(0, remaining)));
      session.pendingChunks[0] = detachSlicedString(head.slice(remaining));
      taken += remaining;
      remaining = 0;
    }
  }
  const data = parts.length === 1 ? parts[0] : parts.join("");
  const endCursor = startCursor + taken;
  session.pendingChars = Math.max(0, session.pendingChars - taken);
  session.pendingStartCursor = session.pendingChars > 0 ? endCursor : null;
  return { data, startCursor, endCursor };
}

function scheduleSessionFlush(sessionId, session) {
  if (!session || session.flushTimer || !session.pendingChunks || session.pendingChunks.length === 0) return;
  session.flushTimer = setTimeout(() => {
    session.flushTimer = null;
    flushSessionOutput(sessionId, session);
  }, outputBatchMs);
  session.flushTimer.unref?.();
}

function flushSessionOutput(sessionId, session, { drainAll = false } = {}) {
  if (!session) return false;
  if (session.flushTimer) {
    clearTimeout(session.flushTimer);
    session.flushTimer = null;
  }
  if (!session.pendingChunks || session.pendingChunks.length === 0) {
    maybeResumeAfterBackpressure(session);
    return false;
  }
  const batch = dequeuePendingBatch(session, drainAll || outputBatchMs === 0 ? null : outputBatchFlushChars);
  const wc = getSendTarget(session);
  if (wc) {
    wc.send("minicode:pty:data", {
      sessionId,
      conversationId: session.conversationId,
      data: batch.data,
      startCursor: batch.startCursor,
      endCursor: batch.endCursor,
    });
    if (!drainAll) {
      recordDispatchedOutput(session, batch.data.length, batch.endCursor);
    }
  }
  if (drainAll) {
    clearAckResumeTimer(session);
    if (session.pausedForBackpressure) {
      session.pausedForBackpressure = false;
      try { session.process?.resume?.(); } catch {}
    }
  } else {
    maybeResumeAfterBackpressure(session);
  }
  if (!drainAll && session.pendingChars > 0) {
    scheduleSessionFlush(sessionId, session);
  }
  return true;
}

function appendSessionOutput(sessionId, session, data, emit = true, { immediate = false } = {}) {
  const text = typeof data === "string" ? data : String(data);
  if (!text) return;
  const startCursor = session.outputCursor;
  session.outputCursor += text.length;
  appendScrollbackChunk(session, text);
  if (!emit) return;
  const canSendImmediately = immediate
    || outputBatchMs === 0
    || (
      session.pendingChunks.length === 0
      && session.burstSentInWindow < immediateBurstChunks
      && text.length <= PTY_OUTPUT_IMMEDIATE_MAX_CHARS
      && (session.unackedChars || 0) < backpressureHighWaterChars
    );
  if (canSendImmediately) {
    if (session.pendingChunks.length > 0) flushSessionOutput(sessionId, session, { drainAll: true });
    const wc = getSendTarget(session);
    if (wc) {
      wc.send("minicode:pty:data", {
        sessionId,
        conversationId: session.conversationId,
        data: text,
        startCursor,
        endCursor: session.outputCursor,
      });
      if (!immediate) {
        recordDispatchedOutput(session, text.length, session.outputCursor);
      }
    }
    if (!immediate && outputBatchMs > 0) {
      session.burstSentInWindow += 1;
      if (!session.burstResetTimer) {
        session.burstResetTimer = setTimeout(() => {
          session.burstResetTimer = null;
          session.burstSentInWindow = 0;
        }, outputBatchMs);
        session.burstResetTimer.unref?.();
      }
    }
    return;
  }
  if (session.pendingStartCursor === null) {
    session.pendingStartCursor = startCursor;
  }
  session.pendingChunks.push(text);
  session.pendingChars += text.length;
  maybePauseForBackpressure(session);
  scheduleSessionFlush(sessionId, session);
}

function pruneExitedSessions(now = Date.now()) {
  const exited = [];
  for (const [sessionId, session] of ptySessions.entries()) {
    if (session.isAlive !== false) continue;
    if (!Number.isFinite(session.exitedAt) || now - session.exitedAt > PTY_EXITED_SESSION_TTL_MS) {
      clearSessionTimers(session);
      ptySessions.delete(sessionId);
      continue;
    }
    exited.push([sessionId, session]);
  }
  exited.sort((a, b) => (b[1].exitedAt || 0) - (a[1].exitedAt || 0));
  for (const [sessionId, session] of exited.slice(PTY_EXITED_SESSION_MAX)) {
    clearSessionTimers(session);
    ptySessions.delete(sessionId);
  }
}

function resolveTerminalCwd(cwd) {
  if (cwd === undefined || cwd === null || cwd === "") {
    return path.resolve(process.cwd());
  }
  if (typeof cwd !== "string" || !cwd.trim()) {
    throw new Error("Terminal cwd must be a path string.");
  }
  if (typeof assertTrustedPath === "function") {
    return assertTrustedPath(cwd, "Terminal cwd");
  }
  throw new Error("Terminal cwd validation is unavailable.");
}

function normalizeTerminalSize(cols, rows) {
  const normalizedCols = Math.max(20, Math.min(Number(cols) || 80, 500));
  const normalizedRows = Math.max(5, Math.min(Number(rows) || 24, 200));
  return {
    cols: Math.floor(normalizedCols),
    rows: Math.floor(normalizedRows),
  };
}

function isLocalTerminalHost(options) {
  if (!options || typeof options !== "object") return true;
  if (options.isLocal === false) return false;
  const hostId = typeof options.hostId === "string" ? options.hostId.trim() : "";
  return !hostId || hostId === "local";
}

function normalizeShellEnvDelta(raw) {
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

function applyShellEnvDelta(baseEnv, rawDelta) {
  const env = { ...(baseEnv && typeof baseEnv === "object" ? baseEnv : {}) };
  const delta = normalizeShellEnvDelta(rawDelta);
  if (!delta) return env;
  const caseInsensitive = process.platform === "win32";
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

function finalizeTerminalEnv(baseEnv, delta, options = null) {
  const opts = options && typeof options === "object" ? options : {};
  const isLocal = isLocalTerminalHost(opts);
  let env = { ...(baseEnv && typeof baseEnv === "object" ? baseEnv : {}) };
  if (typeof opts.conversationTitle === "string" && opts.conversationTitle.length > 0) {
    env.CODEX_APP_TITLE = opts.conversationTitle;
  }
  if (isLocal && delta) {
    env = applyShellEnvDelta(env, delta);
  }
  if (process.platform !== "win32") {
    if (!env.TERM) env.TERM = "xterm-256color";
    delete env.TERMINFO;
    delete env.TERMINFO_DIRS;
  }
  return env;
}

function resolveWorktreeEnvForSpawn(resolvedCwd, options = null) {
  const opts = options && typeof options === "object" ? options : {};
  if (!isLocalTerminalHost(opts)) return null;
  const explicit = opts.worktreeEnv ?? opts.shellEnvDelta;
  if (explicit && typeof explicit === "object") {
    return normalizeShellEnvDelta(explicit);
  }
  if (typeof getWorktreeShellEnvironmentForCwd !== "function") return null;
  try {
    return getWorktreeShellEnvironmentForCwd(resolvedCwd);
  } catch (error) {
    appendDesktopLog(`[desktop] could not load worktree shell environment for ${resolvedCwd}: ${error?.message || error}`);
    return null;
  }
}

function buildTerminalEnv(cwd, options = null) {
  const opts = options && typeof options === "object" ? options : {};
  const isLocal = isLocalTerminalHost(opts);
  const conversationTitle = typeof opts.conversationTitle === "string" ? opts.conversationTitle : undefined;
  const deltaOrPromise = resolveWorktreeEnvForSpawn(cwd, opts);
  const assemble = (delta) => {
    const normalized = normalizeShellEnvDelta(delta);
    const base = sanitizedPtyEnv({
      cwd,
      isLocal,
      worktreeEnv: normalized,
      conversationTitle,
    });
    return finalizeTerminalEnv(base, normalized, opts);
  };
  if (deltaOrPromise && typeof deltaOrPromise.then === "function") {
    return deltaOrPromise
      .catch((error) => {
        appendDesktopLog(`[desktop] could not load worktree shell environment for ${cwd}: ${error?.message || error}`);
        return null;
      })
      .then(assemble);
  }
  return assemble(deltaOrPromise);
}

function spawnSession(cwd, conversationId, windowInstanceId, options = null) {
  if (ptyCleanupDone) {
    throw new Error("Terminal manager is shutting down.");
  }
  pruneExitedSessions();
  const ownerConversationId = requireConversationId(conversationId);
  const window = getWindowByInstanceId(windowInstanceId);
  if (!window || window.isDestroyed()) throw new Error("Terminal window owner is unavailable.");
  const liveSessionCount = Array.from(ptySessions.values()).filter((session) => session.isAlive !== false).length;
  if (liveSessionCount >= PTY_LIVE_SESSION_MAX) {
    throw new Error(`Terminal session limit reached (${PTY_LIVE_SESSION_MAX}). Close a terminal before opening another.`);
  }
  const requestedShellProfile = typeof options === "string"
    ? options.trim()
    : (options && typeof options === "object"
      ? String(options.shellProfile || options.shell || "").trim()
      : "");
  const target = desktopPreferences.resolveTerminalShell(requestedShellProfile || null);
  const shellStr = target.executable;
  const shellArgs = target.args;
  const resolvedCwd = resolveTerminalCwd(cwd);

  // Source owns the Windows PTY; node-pty owns Unix PTYs. A missing native
  // owner is an actual startup failure, never a substituted pipe terminal.
  if (!pty && !ptyLoadAttempted && typeof loadPty === "function") {
    ptyLoadAttempted = true;
    try {
      pty = loadPty() || null;
    } catch {
      pty = null;
    }
  }
  if (!pty) {
    appendDesktopLog("[desktop] terminal spawn failed: native PTY owner unavailable");
    throw new Error(
      "Terminal unavailable: the native PTY owner is unavailable. Reinstall MiniCode desktop or run scripts/verify-pty-runtime.js.",
    );
  }

  const spawnWithEnv = (resolvedEnv) => {
    let ptyProcess;
    try {
      ptyProcess = pty.spawn(shellStr, shellArgs, {
        name: "xterm-256color",
        cols: 80,
        rows: 24,
        cwd: resolvedCwd,
        env: resolvedEnv,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      appendDesktopLog(`[desktop] native PTY spawn failed: ${err instanceof Error ? err.stack || err.message : String(err)}`);
      throw new Error(`Terminal spawn failed: ${detail}`);
    }

    const sessionId = `term_${ptyIdCounter++}`;
    let resolveExit;
    const exitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });
    const session = {
      process: ptyProcess,
      conversationId: ownerConversationId,
      windowInstanceId,
      window,
      cwd: resolvedCwd,
      shell: shellStr,
      shellProfile: target.id || null,
      hostId: options && typeof options === "object" && typeof options.hostId === "string" ? options.hostId : null,
      conversationTitle: options && typeof options === "object" && typeof options.conversationTitle === "string"
        ? options.conversationTitle
        : null,
      scrollbackChunks: [],
      scrollbackChars: 0,
      pendingChunks: [],
      pendingChars: 0,
      pendingStartCursor: null,
      flushTimer: null,
      burstSentInWindow: 0,
      burstResetTimer: null,
      pausedForBackpressure: false,
      unackedChars: 0,
      sentCursor: 0,
      ackedCursor: 0,
      ackFlowEnabled: false,
      ackResumeTimer: null,
      outputCursor: 0,
      isAlive: true,
      exitCode: null,
      exitSignal: null,
      exitedAt: null,
      exitPromise,
      resolveExit,
      exitSettled: false,
      killPromise: null,
    };
    ptySessions.set(sessionId, session);
    try {
      if (typeof onExecSpawned === "function" && Number.isInteger(ptyProcess.pid) && ptyProcess.pid > 1) {
        onExecSpawned({ pid: ptyProcess.pid, kind: "active_exec", commandHint: shellStr });
      }
    } catch {}

    ptyProcess.onData((data) => {
      if (session.isAlive) appendSessionOutput(sessionId, session, data);
    });

    ptyProcess.onExit(({ exitCode, signal }) => {
      if (ptySessions.get(sessionId) !== session || session.exitSettled) return;
      // Flush any queued output before appending the exit banner so ordering stays exact.
      flushSessionOutput(sessionId, session, { drainAll: true });
      // Never normalize a signal/unknown termination into a fake code 0.
      const hasRealExitCode = Number.isFinite(exitCode) && !signal;
      const exitLabel = hasRealExitCode
        ? `code ${exitCode}`
        : `signal ${signal || "unknown"}`;
      appendSessionOutput(sessionId, session, `\r\n[Process exited with ${exitLabel}]\r\n`, true, { immediate: true });
      clearSessionTimers(session);
      session.isAlive = false;
      session.exitCode = hasRealExitCode ? exitCode : null;
      session.exitSignal = hasRealExitCode ? null : (signal || "unknown");
      session.exitedAt = Date.now();
      session.exitSettled = true;
      try {
        if (typeof onExecExited === "function" && Number.isInteger(ptyProcess.pid) && ptyProcess.pid > 1) {
          onExecExited(ptyProcess.pid);
        }
      } catch {}
      session.resolveExit();
      const wc = getSendTarget(session);
      if (wc) {
        wc.send("minicode:pty:exit", {
          sessionId,
          conversationId: session.conversationId,
          exitCode: session.exitCode,
          exitSignal: session.exitSignal,
          exitedAt: session.exitedAt,
        });
      }
      pruneExitedSessions();
    });

    return {
      session_id: sessionId,
      conversation_id: ownerConversationId,
      pid: ptyProcess.pid,
      shell: shellStr,
      shell_profile: session.shellProfile,
      cwd: resolvedCwd,
    };
  };

  const envOrPromise = buildTerminalEnv(resolvedCwd, options);
  if (envOrPromise && typeof envOrPromise.then === "function") {
    return envOrPromise.then(spawnWithEnv);
  }
  return spawnWithEnv(envOrPromise);
}

function writeToSession(sessionId, data, conversationId, windowInstanceId) {
  if (typeof sessionId !== "string" || typeof data !== "string") {
    return false;
  }
  if (data.length > PTY_WRITE_MAX_CHARS || data.includes("\0")) {
    appendDesktopLog(`[desktop] rejected invalid pty write for ${sessionId}`);
    return false;
  }
  const session = ptySessions.get(sessionId);
  if (session?.isAlive && isOwnedBy(session, conversationId, windowInstanceId)) {
    for (let offset = 0; offset < data.length; offset += PTY_WRITE_CHUNK_CHARS) {
      if (session.process.write(data.slice(offset, offset + PTY_WRITE_CHUNK_CHARS)) === false) return false;
    }
    return true;
  }
  return false;
}

function resizeSession(sessionId, cols, rows, conversationId, windowInstanceId) {
  const session = ptySessions.get(sessionId);
  if (session?.isAlive && isOwnedBy(session, conversationId, windowInstanceId)) {
    try {
      const size = normalizeTerminalSize(cols, rows);
      session.process.resize(size.cols, size.rows);
    } catch (e) {
      // noop
    }
  }
}

function probeUnixProcessGroup(pgid) {
  if (!Number.isFinite(pgid) || pgid <= 1) return "empty";
  try {
    process.kill(-pgid, 0);
    return "alive";
  } catch (error) {
    if (error && error.code === "ESRCH") return "empty";
    if (error && error.code === "EPERM") return "alive";
    return "unknown";
  }
}

async function waitForUnixProcessGroupExit(pgid, timeoutMs) {
  if (!Number.isFinite(pgid) || pgid <= 1) return true;
  if (probeUnixProcessGroup(pgid) !== "alive") return true;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    const stepMs = Math.max(1, Math.min(25, deadline - Date.now()));
    await new Promise((resolve) => setTimeout(resolve, stepMs));
    if (probeUnixProcessGroup(pgid) !== "alive") return true;
  }
  return probeUnixProcessGroup(pgid) !== "alive";
}

function killUnixProcessGroup(pid, fallback, signal = "SIGTERM") {
  if (!Number.isFinite(pid) || pid <= 1) {
    try { fallback(); } catch {}
    return Promise.resolve("leader");
  }
  try {
    process.kill(-pid, signal);
    return Promise.resolve("group");
  } catch (error) {
    if (error && error.code === "ESRCH") {
      try { fallback(); } catch {}
      return Promise.resolve("empty");
    }
    try { fallback(); } catch {}
    return Promise.resolve("leader");
  }
}

async function waitForSessionExit(session, timeoutMs) {
  if (session.exitSettled || session.isAlive === false) return true;
  let timeout;
  const timedOut = new Promise((resolve) => {
    timeout = setTimeout(() => resolve(false), timeoutMs);
  });
  const exited = await Promise.race([
    session.exitPromise.then(() => true),
    timedOut,
  ]);
  clearTimeout(timeout);
  return exited;
}

async function terminateSession(sessionId, session) {
  if (session.exitSettled || session.isAlive === false) return true;
  if (!session.killPromise) {
    session.killPromise = (async () => {
      if (process.platform === "win32") {
        session.process.kill();
        if (await waitForSessionExit(session, killExitTimeoutMs)) return true;

        appendDesktopLog(`[desktop] pty ${sessionId} did not exit after termination; forcing kill`);
        session.process.forceKill();
        if (!await waitForSessionExit(session, forceKillExitTimeoutMs)) {
          appendDesktopLog(`[desktop] pty ${sessionId} did not report exit after forced kill`);
          return false;
        }
        return true;
      }

      // Capture the PTY leader PID (= PGID on Unix) while the leader is still
      // alive so a resistant descendant reparented to PID 1 cannot escape cleanup.
      const pgid = Number.isFinite(session.process.pid) && session.process.pid > 0 ? session.process.pid : 0;
      const termDeadline = Date.now() + killExitTimeoutMs;
      const termMode = await killUnixProcessGroup(pgid, () => session.process.kill(), "SIGTERM");
      const leaderExitedOnTerm = await waitForSessionExit(session, killExitTimeoutMs);
      if (leaderExitedOnTerm) {
        if (termMode !== "group" || await waitForUnixProcessGroupExit(pgid, Math.max(0, termDeadline - Date.now()))) {
          return true;
        }
        appendDesktopLog(`[desktop] pty ${sessionId} process group ${pgid} still active after leader exit; forcing kill`);
      } else {
        appendDesktopLog(`[desktop] pty ${sessionId} did not exit after termination; forcing kill`);
      }

      // node-pty's plain kill() defaults to SIGHUP on the leader process. A
      // force kill must SIGKILL the whole process group a shell that ignores
      // TERM/HUP left behind (Source pty.rs kills the captured group).
      const forceDeadline = Date.now() + forceKillExitTimeoutMs;
      const forceMode = await killUnixProcessGroup(
        pgid,
        () => {
          if (!session.exitSettled) session.process.kill("SIGKILL");
        },
        "SIGKILL",
      );
      if (!await waitForSessionExit(session, forceKillExitTimeoutMs)) {
        appendDesktopLog(`[desktop] pty ${sessionId} did not report exit after forced kill`);
        return false;
      }
      if (forceMode === "group" && !await waitForUnixProcessGroupExit(pgid, Math.max(0, forceDeadline - Date.now()))) {
        appendDesktopLog(`[desktop] pty ${sessionId} process group ${pgid} still active after forced kill`);
        return false;
      }
      return true;
    })();
  }
  try {
    return await session.killPromise;
  } finally {
    session.killPromise = null;
  }
}

async function killSession(sessionId, conversationId, windowInstanceId) {
  const session = ptySessions.get(sessionId);
  if (isOwnedBy(session, conversationId, windowInstanceId)) {
    if (!await terminateSession(sessionId, session)) return false;
    flushSessionOutput(sessionId, session, { drainAll: true });
    clearSessionTimers(session);
    if (ptySessions.get(sessionId) === session) ptySessions.delete(sessionId);
    return true;
  }
  return false;
}

function resolveRestartCwd(fallbackCwd, options) {
  if (options === undefined || options === null) return fallbackCwd;
  let requestedCwd;
  if (typeof options === "string") {
    requestedCwd = options;
  } else if (typeof options === "object" && !Array.isArray(options)) {
    if (options.cwd === undefined || options.cwd === null) return fallbackCwd;
    requestedCwd = options.cwd;
  } else {
    throw new Error("Terminal restart options must be a cwd path string or options object.");
  }
  if (typeof requestedCwd !== "string" || !requestedCwd.trim()) {
    throw new Error("Terminal cwd must be a path string.");
  }
  const resolvedCwd = resolveTerminalCwd(requestedCwd);
  let stat;
  try {
    stat = fs.statSync(resolvedCwd);
  } catch {
    throw new Error(`Terminal cwd does not exist: ${resolvedCwd}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Terminal cwd is not a directory: ${resolvedCwd}`);
  }
  return resolvedCwd;
}

async function restartSession(sessionId, conversationId, windowInstanceId, options) {
  const session = ptySessions.get(sessionId);
  if (!isOwnedBy(session, conversationId, windowInstanceId)) return null;
  const cwd = resolveRestartCwd(session.cwd, options);
  appendDesktopLog(`[desktop] restarting pty ${sessionId} for ${conversationId}`);
  if (!await killSession(sessionId, conversationId, windowInstanceId)) return null;
  try {
    const nextShellProfile = options?.shellProfile || options?.shell || session.shellProfile || null;
    const nextOptions = {
      ...(nextShellProfile ? { shellProfile: nextShellProfile } : {}),
      ...(options?.hostId || session.hostId ? { hostId: options?.hostId || session.hostId } : {}),
      ...(options?.conversationTitle || session.conversationTitle
        ? { conversationTitle: options?.conversationTitle || session.conversationTitle }
        : {}),
      ...(options?.worktreeEnv ? { worktreeEnv: options.worktreeEnv } : {}),
    };
    const replacement = await spawnSession(
      cwd,
      conversationId,
      windowInstanceId,
      Object.keys(nextOptions).length > 0 ? nextOptions : null,
    );
    appendDesktopLog(`[desktop] restarted pty ${sessionId} as ${replacement.session_id}`);
    return replacement;
  } catch (error) {
    appendDesktopLog(`[desktop] pty restart failed for ${sessionId}: ${error.message}`);
    throw error;
  }
}

async function killConversation(conversationId, preserveHistory = false, windowInstanceId) {
  const owner = requireConversationId(conversationId);
  const ownedSessionIds = Array.from(ptySessions.entries())
    .filter(([, session]) => isOwnedBy(session, owner, windowInstanceId))
    .map(([sessionId]) => sessionId);
  const results = await Promise.all(
    ownedSessionIds.map((sessionId) => preserveHistory
      ? terminateSession(sessionId, ptySessions.get(sessionId))
      : killSession(sessionId, owner, windowInstanceId)),
  );
  return results.filter(Boolean).length;
}

function acknowledgeExitedSession(sessionId, conversationId, windowInstanceId) {
  const session = ptySessions.get(sessionId);
  if (!isOwnedBy(session, conversationId, windowInstanceId) || session.isAlive !== false) return false;
  clearSessionTimers(session);
  ptySessions.delete(sessionId);
  return true;
}

function ackOutput(sessionId, ack, conversationId, windowInstanceId) {
  const session = ptySessions.get(sessionId);
  if (!isOwnedBy(session, conversationId, windowInstanceId) || session.isAlive === false) {
    return { ok: false, unackedChars: 0, paused: false, ackedCursor: 0 };
  }
  session.ackFlowEnabled = true;
  const sentCursor = Number.isFinite(session.sentCursor) ? session.sentCursor : 0;
  if (typeof ack === "number" && Number.isFinite(ack) && ack > 0) {
    const consumed = Math.floor(ack);
    session.unackedChars = Math.max(0, (session.unackedChars || 0) - consumed);
    session.ackedCursor = Math.min(sentCursor, (session.ackedCursor || 0) + consumed);
  } else if (ack && typeof ack === "object") {
    const rawCursor = ack.endCursor ?? ack.cursor;
    if (typeof rawCursor === "number" && Number.isFinite(rawCursor) && rawCursor >= 0) {
      const clamped = Math.min(sentCursor, Math.floor(rawCursor));
      if (clamped > (session.ackedCursor || 0)) {
        session.ackedCursor = clamped;
      }
      session.unackedChars = Math.max(0, sentCursor - (session.ackedCursor || 0));
    } else if (typeof ack.chars === "number" && Number.isFinite(ack.chars) && ack.chars > 0) {
      const consumed = Math.floor(ack.chars);
      session.unackedChars = Math.max(0, (session.unackedChars || 0) - consumed);
      session.ackedCursor = Math.min(sentCursor, (session.ackedCursor || 0) + consumed);
    }
  }
  if (session.pausedForBackpressure) {
    if ((session.pendingChars || 0) + (session.unackedChars || 0) <= backpressureLowWaterChars) {
      clearAckResumeTimer(session);
      session.pausedForBackpressure = false;
      try { session.process?.resume?.(); } catch {}
    } else if ((session.pendingChars || 0) <= backpressureLowWaterChars) {
      // Refresh the safety timer while the renderer is actively acknowledging chunks.
      clearAckResumeTimer(session);
      scheduleAckSafetyResume(session);
    }
  }
  return {
    ok: true,
    unackedChars: session.unackedChars || 0,
    paused: Boolean(session.pausedForBackpressure),
    ackedCursor: session.ackedCursor || 0,
  };
}

function _snapshotEntry(sessionId, session, maxChars) {
  const limit = Math.max(1, Math.min(Number(maxChars) || PTY_SNAPSHOT_DEFAULT_CHARS, PTY_SCROLLBACK_MAX_CHARS));
  const full = readSessionScrollback(session);
  const truncated = full.length > limit;
  const output = truncated ? full.slice(full.length - limit) : full;
  const outputEndCursor = Number.isFinite(session.outputCursor) ? session.outputCursor : full.length;
  return {
    session_id: sessionId,
    conversation_id: session.conversationId,
    pid: session.process.pid,
    shell: session.shell || session.process.process || "shell",
    cwd: session.cwd,
    output,
    output_chars: output.length,
    total_output_chars: outputEndCursor,
    output_start_cursor: outputEndCursor - output.length,
    output_end_cursor: outputEndCursor,
    truncated,
    is_alive: session.isAlive !== false,
    closing: Boolean(session.killPromise),
    exit_code: session.exitCode,
    exit_signal: session.exitSignal ?? null,
    exited_at: session.exitedAt,
  };
}

function snapshotSession(sessionId, maxChars, conversationId, windowInstanceId) {
  pruneExitedSessions();
  const session = ptySessions.get(sessionId);
  if (!isOwnedBy(session, conversationId, windowInstanceId)) {
    return null;
  }
  return _snapshotEntry(sessionId, session, maxChars);
}

function clearSession(sessionId, conversationId, windowInstanceId) {
  pruneExitedSessions();
  const session = ptySessions.get(sessionId);
  if (!isOwnedBy(session, conversationId, windowInstanceId)) {
    return { cleared: false, outputCursor: 0 };
  }
  // Preserve the monotonic output cursor so the renderer can reject a data
  // event emitted before this clear but delivered after the invoke resolves.
  // Drop any unsent pre-clear queued chunks and cancel pending flush timers.
  session.scrollbackChunks = [];
  session.scrollbackChars = 0;
  session.pendingChunks = [];
  session.pendingChars = 0;
  session.pendingStartCursor = null;
  clearSessionTimers(session);
  return {
    cleared: true,
    outputCursor: Number.isFinite(session.outputCursor) ? session.outputCursor : 0,
  };
}

function listSessions(conversationId, maxChars, windowInstanceId) {
  pruneExitedSessions();
  const owner = normalizeConversationId(conversationId);
  if (!owner) return [];
  const list = [];
  for (const [sessionId, session] of ptySessions.entries()) {
    if (!isOwnedBy(session, owner, windowInstanceId)) continue;
    list.push(_snapshotEntry(sessionId, session, maxChars || PTY_LIST_PREVIEW_CHARS));
  }
  return list;
}

function listActiveSessions() {
  pruneExitedSessions();
  const list = [];
  for (const [sessionId, session] of ptySessions.entries()) {
    if (session.isAlive === false) continue;
    list.push({
      session_id: sessionId,
      conversation_id: session.conversationId,
      window_instance_id: session.windowInstanceId,
    });
  }
  return list.sort((left, right) => left.session_id.localeCompare(right.session_id));
}

async function killAllSessions() {
  if (ptyCleanupDone) return;
  const terminations = Array.from(ptySessions.entries()).map(([sessionId, session]) =>
    killSession(sessionId, session.conversationId, session.windowInstanceId),
  );
  const results = await Promise.all(terminations);
  if (results.some((terminated) => !terminated)) throw new Error("Terminal cleanup did not finish for all owned sessions.");
  ptyCleanupDone = true;
}

async function releaseWindow(windowInstanceId) {
  const owned = Array.from(ptySessions.entries()).filter(([, session]) => session.windowInstanceId === windowInstanceId);
  const results = await Promise.all(owned.map(([sessionId, session]) => killSession(sessionId, session.conversationId, windowInstanceId)));
  if (results.some((terminated) => !terminated)) throw new Error(`Terminal cleanup did not finish for window ${windowInstanceId}.`);
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  init,
  spawnSession,
  writeToSession,
  resizeSession,
  killSession,
  restartSession,
  killConversation,
  listSessions,
  listActiveSessions,
  snapshotSession,
  clearSession,
  ackOutput,
  acknowledgeExitedSession,
  pruneExitedSessions,
  killAllSessions,
  releaseWindow,
  resolveTerminalCwd,
  normalizeTerminalSize,
  buildTerminalEnv,
};
