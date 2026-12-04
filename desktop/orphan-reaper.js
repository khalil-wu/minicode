"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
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

function normalizeCommandSignature(raw) {
  const cleaned = String(raw || "").replace(/\0/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.slice(0, 240);
}

function commandTokenFromSignature(raw) {
  const sig = normalizeCommandSignature(raw);
  if (!sig) return "";
  const firstToken = sig.startsWith('"')
    ? sig.slice(1, sig.indexOf('"', 1) > 1 ? sig.indexOf('"', 1) : sig.length)
    : sig.split(" ")[0];
  return path.basename(firstToken.replace(/^[-]+/, "")).toLowerCase();
}

function parsePosixPsIdentity(rawOutput) {
  const line = String(rawOutput || "").trim();
  if (!line) return null;
  // ps -o lstart=,command= emits 5 whitespace-separated tokens for lstart (e.g. "Thu Dec  4 12:34:56 2026")
  const match = /^(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d{4})(?:\s+(.*))?$/.exec(line);
  if (!match) return null;
  return {
    startTime: match[1].replace(/\s+/g, " ").trim(),
    command: normalizeCommandSignature(match[2] || ""),
  };
}

function defaultInspectProcessIdentity(pid) {
  if (!isValidPid(pid)) return null;
  try {
    if (process.platform === "linux") {
      try {
        const statText = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        const closeParen = statText.lastIndexOf(")");
        if (closeParen > 0) {
          const fields = statText.slice(closeParen + 2).trim().split(/\s+/);
          // Field 22 in /proc/[pid]/stat is starttime -> index 19 after comm + state(0)
          const startTicks = fields[19];
          if (startTicks && /^\d+$/.test(startTicks)) {
            let cmd = "";
            try {
              cmd = normalizeCommandSignature(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8"));
            } catch {}
            return { startTime: `linux:${startTicks}`, command: cmd };
          }
        }
      } catch {
        // Fall back to ps below if /proc is unavailable.
      }
    }
    if (process.platform === "win32") {
      const psScript = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p -and $p.CreationDate) { "$($p.CreationDate.ToUniversalTime().ToString('o'))\t$($p.CommandLine)" }`;
      const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
        encoding: "utf8",
        timeout: 2000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const line = String(output || "").trim();
      if (!line) return null;
      const tabIdx = line.indexOf("\t");
      const startTime = (tabIdx >= 0 ? line.slice(0, tabIdx) : line).trim();
      const command = normalizeCommandSignature(tabIdx >= 0 ? line.slice(tabIdx + 1) : "");
      return startTime ? { startTime, command } : null;
    }
    const output = execFileSync("ps", ["-o", "lstart=,command=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parsePosixPsIdentity(output);
  } catch {
    return null;
  }
}

function commandFingerprintMatches(recordedEntry, currentIdentity) {
  const expectedCmd = normalizeCommandSignature(recordedEntry?.processCommand || "");
  const currentCmd = normalizeCommandSignature(currentIdentity?.command || "");
  if (expectedCmd) {
    if (!currentCmd) return false;
    if (currentCmd === expectedCmd) return true;
    const expectedToken = commandTokenFromSignature(expectedCmd);
    const currentToken = commandTokenFromSignature(currentCmd);
    return Boolean(expectedToken && currentToken && expectedToken === currentToken);
  }
  const hint = normalizeCommandSignature(recordedEntry?.commandHint || "");
  if (hint && currentCmd) {
    const hintToken = commandTokenFromSignature(hint);
    const currentToken = commandTokenFromSignature(currentCmd);
    if (hintToken && currentToken) return hintToken === currentToken;
  }
  return true;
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
  inspectProcessIdentity = defaultInspectProcessIdentity,
  logger = () => {},
} = {}) {
  const safeInspect = (pid) => {
    if (typeof inspectProcessIdentity !== "function" || !isValidPid(pid)) return null;
    try {
      const info = inspectProcessIdentity(pid);
      if (!info || typeof info !== "object") return null;
      const startTime = typeof info.startTime === "string" ? info.startTime.trim() : "";
      const command = normalizeCommandSignature(info.command || "");
      return startTime ? { startTime, command } : null;
    } catch {
      return null;
    }
  };

  function registerActiveExec({
    pid,
    kind = "active_exec",
    commandHint = "",
    ownerPid = currentPid,
    processStartTime = "",
    processCommand = "",
    ownerStartTime = "",
  } = {}) {
    if (!ledgerPath || !isValidPid(pid)) return false;
    const effectiveOwnerPid = isValidPid(ownerPid) ? ownerPid : currentPid;
    const targetIdentity = (!processStartTime || !processCommand) ? safeInspect(pid) : null;
    const ownerIdentity = !ownerStartTime ? safeInspect(effectiveOwnerPid) : null;
    const resolvedProcessStartTime = typeof processStartTime === "string" && processStartTime.trim()
      ? processStartTime.trim()
      : (targetIdentity?.startTime || "");
    const resolvedProcessCommand = normalizeCommandSignature(processCommand || targetIdentity?.command || "");
    const resolvedOwnerStartTime = typeof ownerStartTime === "string" && ownerStartTime.trim()
      ? ownerStartTime.trim()
      : (ownerIdentity?.startTime || "");
    const entries = readExecLedger(ledgerPath).filter((item) => item.pid !== pid);
    entries.push({
      pid,
      kind: typeof kind === "string" && kind.trim() ? kind.trim() : "active_exec",
      ownerPid: effectiveOwnerPid,
      ownerStartTime: resolvedOwnerStartTime,
      processStartTime: resolvedProcessStartTime,
      processCommand: resolvedProcessCommand,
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
    const summary = {
      inspected: 0,
      reclaimed: [],
      skippedLiveOwner: 0,
      skippedIdentityMismatch: [],
      alreadyDead: 0,
      errors: [],
    };
    if (!ledgerPath) return summary;
    const entries = readExecLedger(ledgerPath);
    summary.inspected = entries.length;
    if (entries.length === 0) return summary;

    const retained = [];
    for (const entry of entries) {
      const ownerPid = entry.ownerPid;
      if (isValidPid(ownerPid) && ownerPid !== currentPid && isProcessAlive(ownerPid)) {
        const recordedOwnerStart = typeof entry.ownerStartTime === "string" ? entry.ownerStartTime.trim() : "";
        let ownerStillOriginal = true;
        if (recordedOwnerStart) {
          const currentOwner = safeInspect(ownerPid);
          ownerStillOriginal = Boolean(currentOwner && currentOwner.startTime === recordedOwnerStart);
        }
        if (ownerStillOriginal) {
          summary.skippedLiveOwner += 1;
          retained.push(entry);
          continue;
        }
      }
      if (entry.pid === currentPid) {
        continue;
      }
      if (!isProcessAlive(entry.pid)) {
        summary.alreadyDead += 1;
        continue;
      }
      const recordedTargetStart = typeof entry.processStartTime === "string" ? entry.processStartTime.trim() : "";
      const currentTarget = safeInspect(entry.pid);
      if (
        !recordedTargetStart
        || !currentTarget
        || !currentTarget.startTime
        || currentTarget.startTime !== recordedTargetStart
        || !commandFingerprintMatches(entry, currentTarget)
      ) {
        const reason = !recordedTargetStart
          ? "missing_recorded_start_time"
          : (!currentTarget
            ? "unverifiable_current_identity"
            : (currentTarget.startTime !== recordedTargetStart ? "start_time_mismatch" : "command_mismatch"));
        summary.skippedIdentityMismatch.push({ pid: entry.pid, kind: entry.kind, reason });
        logger(`[desktop] skipped reclaiming pid=${entry.pid} (${entry.kind}): identity verification failed (${reason})`);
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
  defaultInspectProcessIdentity,
  parsePosixPsIdentity,
};
