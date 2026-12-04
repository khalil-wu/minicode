"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_CRASH_DUMP_MAX_AGE_DAYS = 14;
const DEFAULT_CRASH_DUMP_MAX_FILES = 20;
const CRASH_DUMP_SUBDIRS = ["", "completed", "pending", "reports", "new"];
const CRASH_DUMP_EXTENSIONS = new Set([".dmp", ".gz", ".meta", ".txt", ".json"]);
const SENSITIVE_KEY_RE = /(?:token|secret|password|passwd|authorization|api[_-]?key|cookie|credential|private[_-]?key)/i;
const INLINE_SECRET_PATTERNS = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(x-minicode-token["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
];

function getReleaseChannel(env = process.env) {
  const raw = env && typeof env.MINICODE_RELEASE_CHANNEL === "string"
    ? env.MINICODE_RELEASE_CHANNEL.trim()
    : "";
  return raw || "stable";
}

function validatedCrashSubmitUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value) return "";
  const parsed = new URL(value);
  const isLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname.toLowerCase());
  const allowLoopbackHttp = parsed.protocol === "http:"
    && process.env.MINICODE_ALLOW_INSECURE_CRASH_ENDPOINT === "1" && isLoopback;
  if (parsed.protocol !== "https:" && !allowLoopbackHttp) {
    throw new Error("Crash report endpoint must use HTTPS; HTTP is limited to explicit loopback testing.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Crash report endpoint cannot contain credentials.");
  }
  return parsed.toString();
}

function isCrashDumpCandidate(fileName) {
  const lower = String(fileName || "").toLowerCase();
  if (lower.endsWith(".dmp.gz")) return true;
  return CRASH_DUMP_EXTENSIONS.has(path.extname(lower));
}

function pruneStaleCrashDumps({
  crashDumpsDir,
  maxAgeDays = DEFAULT_CRASH_DUMP_MAX_AGE_DAYS,
  maxFiles = DEFAULT_CRASH_DUMP_MAX_FILES,
  now = Date.now(),
  logger = () => {},
} = {}) {
  if (typeof crashDumpsDir !== "string" || !crashDumpsDir.trim()) {
    return { scanned: 0, removed: 0, kept: 0, crashDumpsDir: "" };
  }
  const rootDir = path.resolve(crashDumpsDir.trim());
  if (!fs.existsSync(rootDir)) {
    return { scanned: 0, removed: 0, kept: 0, crashDumpsDir: rootDir };
  }
  const cutoffMs = now - Math.max(0, Number(maxAgeDays) || 0) * 86_400_000;
  const maxKeep = Math.max(0, Math.floor(Number(maxFiles) || 0));
  const files = [];

  for (const sub of CRASH_DUMP_SUBDIRS) {
    const dir = sub ? path.join(rootDir, sub) : rootDir;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (!isCrashDumpCandidate(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      try {
        const stat = fs.lstatSync(fullPath);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        files.push({ fullPath, mtimeMs: stat.mtimeMs });
      } catch {
        // Ignore vanished dump entries
      }
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let removed = 0;
  let kept = 0;
  for (const item of files) {
    const expired = item.mtimeMs < cutoffMs;
    const overLimit = kept >= maxKeep;
    if (expired || overLimit) {
      try {
        fs.unlinkSync(item.fullPath);
        removed += 1;
      } catch (error) {
        logger(`[crash-reporter] failed to prune dump ${item.fullPath}: ${error.message}`);
      }
    } else {
      kept += 1;
    }
  }

  if (removed > 0) {
    logger(`[crash-reporter] pruned ${removed} stale crash dump file(s) from ${rootDir}`);
  }
  return { scanned: files.length, removed, kept, crashDumpsDir: rootDir };
}

function readLastCrashReport(crashReporter) {
  if (!crashReporter || typeof crashReporter.getLastCrashReport !== "function") return null;
  try {
    const report = crashReporter.getLastCrashReport();
    if (!report || typeof report !== "object") return null;
    const dateValue = report.date instanceof Date
      ? report.date.toISOString()
      : typeof report.date === "string" && report.date.trim()
        ? report.date.trim()
        : null;
    return {
      id: typeof report.id === "string" ? report.id : String(report.id || ""),
      date: dateValue,
    };
  } catch {
    return null;
  }
}

function redactStringSecrets(text) {
  let out = String(text);
  out = out.replace(INLINE_SECRET_PATTERNS[0], "$1[REDACTED]");
  out = out.replace(INLINE_SECRET_PATTERNS[1], "$1[REDACTED]");
  out = out.replace(INLINE_SECRET_PATTERNS[2], "[REDACTED]");
  return out;
}

function redactSensitiveFields(value, seen = new WeakSet()) {
  if (typeof value === "string") return redactStringSecrets(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map(item => redactSensitiveFields(item, seen));
  }
  const result = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      result[key] = "[REDACTED]";
    } else {
      result[key] = redactSensitiveFields(val, seen);
    }
  }
  return result;
}

function init({ crashReporter, app, logger = () => {} } = {}) {
  if (!crashReporter?.start || process.env.MINICODE_DISABLE_CRASH_REPORTER === "1") {
    return { enabled: false, uploading: false };
  }

  let submitURL = "";
  try {
    submitURL = validatedCrashSubmitUrl(process.env.MINICODE_CRASH_REPORT_URL);
  } catch (error) {
    logger(`[crash-reporter] ${error.message}`);
  }

  let pruneSummary = null;
  if (typeof app?.getPath === "function") {
    try {
      const crashDumpsDir = app.getPath("crashDumps");
      if (crashDumpsDir) {
        pruneSummary = pruneStaleCrashDumps({ crashDumpsDir, logger });
      }
    } catch (error) {
      logger(`[crash-reporter] crashDumps cleanup skipped: ${error.message}`);
    }
  }

  const uploading = Boolean(submitURL);
  const channel = getReleaseChannel();
  const options = {
    productName: "MiniCode",
    companyName: "MiniCode Team",
    uploadToServer: uploading,
    compress: true,
    ignoreSystemCrashHandler: false,
    extra: {
      version: typeof app?.getVersion === "function" ? app.getVersion() : "unknown",
      platform: process.platform,
      channel,
    },
  };
  if (uploading) options.submitURL = submitURL;

  try {
    crashReporter.start(options);
    logger(`[crash-reporter] started (${uploading ? "upload enabled" : "local dumps only"})`);
    return { enabled: true, uploading, submitURL, channel, pruneSummary };
  } catch (error) {
    logger(`[crash-reporter] failed to start: ${error.message}`);
    return { enabled: false, uploading: false, error: error.message, channel, pruneSummary };
  }
}

module.exports = {
  init,
  validatedCrashSubmitUrl,
  getReleaseChannel,
  pruneStaleCrashDumps,
  readLastCrashReport,
  redactSensitiveFields,
};
