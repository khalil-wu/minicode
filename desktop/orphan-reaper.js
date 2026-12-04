"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { atomicWriteTextSync } = require("./utils");

const DEFAULT_EXEC_LEDGER_FILE = "active-execs.json";
const DEFAULT_DEDUP_WINDOW_MS = 5_000;
const MAX_LEDGER_ENTRIES = 256;

function isValidPid(pid) {
  return Number.isInteger(pid) && pid > 1;
}

function defaultIsProcessAlive(pid) {
  if (!isValidPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === "EPERM") return true;
    return false;
  }
}

function defaultKillProcess(pid, signal = "SIGTERM") {
  if (!isValidPid(pid)) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (error && error.code === "ESRCH") return false;
    throw error;
  }
}

function readExecLedger(ledgerPath) {
  if (!ledgerPath) return [];
  try {
    if (!fs.existsSync(ledgerPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
    const entries = Array.isArray(parsed) ? parsed : parsed?.entries;
    if (!Array.isArray(entries)) return [];
    return entries.filter((item) => item && typeof item === "object" && isValidPid(item.pid));
  } catch {
    return [];
  }
}

function writeExecLedger(ledgerPath, entries) {
  if (!ledgerPath) return false;
  const trimmed = Array.isArray(entries) ? entries.slice(-MAX_LEDGER_ENTRIES) : [];
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  atomicWriteTextSync(
    ledgerPath,
    `${JSON.stringify({ version: 1, updatedAt: Date.now(), entries: trimmed }, null, 2)}\n`,
  );
  return true;
}

function createOrphanExecReaper({
  userDataDir,
  ledgerPath = userDataDir ? path.join(userDataDir, DEFAULT_EXEC_LEDGER_FILE) : "",
  currentPid = process.pid,
  isProcessAlive = defaultIsProcessAlive,
  killProcess = defaultKillProcess,
  logger = () => {},
} = {}) {
  function registerActiveExec({ pid, kind = "active_exec", commandHint = "", ownerPid = currentPid } = {}) {
    if (!ledgerPath || !isValidPid(pid)) return false;
    const entries = readExecLedger(ledgerPath).filter((item) => item.pid !== pid);
    entries.push({
      pid,
      kind: typeof kind === "string" && kind.trim() ? kind.trim() : "active_exec",
      ownerPid: isValidPid(ownerPid) ? ownerPid : currentPid,
      commandHint: typeof commandHint === "string" ? commandHint.slice(0, 160) : "",
      startedAt: Date.now(),
    });
    return writeExecLedger(ledgerPath, entries);
  }

  function unregisterActiveExec(pid) {
    if (!ledgerPath || !isValidPid(pid)) return false;
    const entries = readExecLedger(ledgerPath);
    const next = entries.filter((item) => item.pid !== pid);
    if (next.length === entries.length) return false;
    return writeExecLedger(ledgerPath, next);
  }

  function clearOwnedExecs(ownerPid = currentPid) {
    if (!ledgerPath || !isValidPid(ownerPid)) return 0;
    const entries = readExecLedger(ledgerPath);
    const remaining = entries.filter((item) => item.ownerPid !== ownerPid);
    const removed = entries.length - remaining.length;
    if (removed > 0) {
      writeExecLedger(ledgerPath, remaining);
    }
    return removed;
  }

  function reclaimOrphanedExecs() {
    const summary = { inspected: 0, reclaimed: [], skippedLiveOwner: 0, alreadyDead: 0, errors: [] };
    if (!ledgerPath) return summary;
    const entries = readExecLedger(ledgerPath);
    summary.inspected = entries.length;
    if (entries.length === 0) return summary;

    const retained = [];
    for (const entry of entries) {
      const ownerPid = entry.ownerPid;
      if (isValidPid(ownerPid) && ownerPid !== currentPid && isProcessAlive(ownerPid)) {
        summary.skippedLiveOwner += 1;
        retained.push(entry);
        continue;
      }
      if (entry.pid === currentPid) {
        continue;
      }
      if (!isProcessAlive(entry.pid)) {
        summary.alreadyDead += 1;
        continue;
      }
      try {
        const signaled = killProcess(entry.pid, "SIGTERM");
        if (signaled) {
          summary.reclaimed.push({ pid: entry.pid, kind: entry.kind, ownerPid });
          logger(`[desktop] reclaimed orphaned ${entry.kind} process pid=${entry.pid} (former owner=${ownerPid || "unknown"})`);
        } else {
          summary.alreadyDead += 1;
        }
      } catch (error) {
        summary.errors.push({ pid: entry.pid, error: error instanceof Error ? error.message : String(error) });
        logger(`[desktop] failed to reclaim orphaned ${entry.kind} pid=${entry.pid}: ${error?.message || error}`);
      }
    }
    try {
      writeExecLedger(ledgerPath, retained);
    } catch (error) {
      summary.errors.push({ pid: 0, error: error instanceof Error ? error.message : String(error) });
    }
    return summary;
  }

  return {
    ledgerPath,
    registerActiveExec,
    unregisterActiveExec,
    clearOwnedExecs,
    reclaimOrphanedExecs,
  };
}

function isAudioServiceDetails(details) {
  const serviceName = String(details?.serviceName || "");
  const name = String(details?.name || "");
  const type = String(details?.type || "");
  return (
    serviceName === "audio.mojom.AudioService"
    || /\baudio\s*service\b/i.test(serviceName)
    || /\baudio\s*service\b/i.test(name)
    || (type === "Utility" && /audio/i.test(`${serviceName} ${name}`))
  );
}

function createChildProcessCrashTracker({ dedupWindowMs = DEFAULT_DEDUP_WINDOW_MS, now = Date.now } = {}) {
  const recentByKey = new Map();
  let audioServiceCrashCount = 0;
  let lastAudioServiceCrashAt = null;
  let totalObserved = 0;
  let totalSuppressedDuplicates = 0;

  function record(details = {}) {
    const timestamp = now();
    const type = String(details?.type || "unknown");
    const reason = String(details?.reason || "unknown");
    const exitCode = details?.exitCode ?? null;
    const serviceName = String(details?.serviceName || "");
    const name = String(details?.name || "");
    const key = `${type}|${reason}|${exitCode}|${serviceName}|${name}`;
    const audioService = isAudioServiceDetails(details);
    totalObserved += 1;
    if (audioService) {
      audioServiceCrashCount += 1;
      lastAudioServiceCrashAt = new Date(timestamp).toISOString();
    }

    // Prune stale dedup entries
    for (const [existingKey, existing] of recentByKey.entries()) {
      if (timestamp - existing.at > dedupWindowMs) {
        recentByKey.delete(existingKey);
      }
    }

    const previous = recentByKey.get(key);
    if (previous && timestamp - previous.at <= dedupWindowMs) {
      previous.count += 1;
      previous.lastAt = timestamp;
      totalSuppressedDuplicates += 1;
      return {
        deduplicated: true,
        audioService,
        occurrences: previous.count,
        payload: { type, reason, exitCode, serviceName, name, audioService, occurrences: previous.count },
      };
    }

    recentByKey.set(key, { at: timestamp, lastAt: timestamp, count: 1 });
    return {
      deduplicated: false,
      audioService,
      occurrences: 1,
      payload: { type, reason, exitCode, serviceName, name, audioService, occurrences: 1 },
    };
  }

  function getSnapshot() {
    return {
      totalObserved,
      totalSuppressedDuplicates,
      audioService: {
        crashes: audioServiceCrashCount,
        lastCrashAt: lastAudioServiceCrashAt,
      },
    };
  }

  return { record, getSnapshot };
}

module.exports = {
  DEFAULT_EXEC_LEDGER_FILE,
  createOrphanExecReaper,
  createChildProcessCrashTracker,
  isAudioServiceDetails,
};
