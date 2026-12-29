"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const DEFAULT_CRASH_DUMP_MAX_AGE_DAYS = 14;
const DEFAULT_CRASH_DUMP_MAX_FILES = 20;
const DIAGNOSTIC_ARCHIVE_MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
const DIAGNOSTIC_ARCHIVE_MAX_ENTRIES = 128;
const DIAGNOSTIC_LOG_TAIL_MAX_BYTES = 4 * 1024 * 1024;
const ZIP32_MAX_ENTRIES = 0xffff;
const ZIP32_MAX_UINT32 = 0xffffffff;
const ZIP32_MAX_NAME_BYTES = 0xffff;
const CRASH_DUMP_SUBDIRS = ["", "completed", "pending", "reports", "new"];
const CRASH_DUMP_EXTENSIONS = new Set([".dmp", ".gz", ".meta", ".txt", ".json"]);
// Codex 26.1218.102019 (49173), app.asar early-bootstrap-269 rB/rL
// and early-bootstrap-601 Qd. Keep the original field names and status
// information when masking the values in MiniCode's JSON and text logs.
const SENSITIVE_KEY_RE = /(?:token|secret|password|passwd|authorization|api[_-]?key|cookie|credential|private[_-]?key|access[_-]?key|signature|code[_-]?verifier|passphrase)/i;
const SECRET_ASSIGNMENT_RE = /((?:api[_-]?key|access[_-]?key(?:[_-]?id)?|token(?:[_-]?bedrock)?|auth(?:orization)?|cookie|secret(?:[_-]?(?:value|key))?|password|passwd|passphrase|credential(?:s?[_-]?(?:path|id)|s)?|signature|code[_-]?verifier|private[_-]?key)(?:\\?["'])?[ \t]*[:=][ \t]*)("(?:\\.|[^"\\\r\n])*"|\\"(?:(?!\\")[^\r\n])*\\"|'(?:\\.|[^'\\\r\n])*'|[^\s,;{}&]+)/gi;
const HEADER_RE = /((?:authorization|cookie)(?:\\?["'])?[ \t]*[:=][ \t]*)(?!["'\\ \t])(?:(?:Basic|Bearer)[ \t]+[^\s,;{}]+|\[REDACTED\]|[^\r\n}]+)/gi;
const PROVIDER_KEY_RE = /\b(?:sk[-_][A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|tskey-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g;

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
  if (out.includes("PRIVATE KEY-----")) {
    out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED PRIVATE KEY]");
  }
  if (out.includes("//") && out.includes("@")) {
    out = out.replace(/(\/\/)([^/\s?#]*@)(?=[^/\s?#]+)/g, "$1[REDACTED]@");
  }
  if (out.includes("%") && out.includes("=")) {
    out = out.replace(/([?&#;])([^=&;\s?#/]+)=([^&;\s#"']+)/g, (match, separator, name) => {
      let decoded = name;
      try { decoded = decodeURIComponent(name); } catch { /* malformed parameter */ }
      return SENSITIVE_KEY_RE.test(decoded) ? `${separator}${name}=[REDACTED]` : match;
    });
  }
  if (out.includes(":") || out.includes("=")) {
    // Unquoted Cookie and Authorization headers can contain spaces, commas
    // and semicolons. A JSON string instead ends at its matching quote.
    out = out.replace(HEADER_RE, "$1[REDACTED]");
    out = out.replace(SECRET_ASSIGNMENT_RE, (_match, prefix, value) => {
      const quote = value.startsWith('\\"') ? '\\"' : /^["']/.test(value) ? value[0] : "";
      return prefix + quote + "[REDACTED]" + quote;
    });
  }
  return out.replace(/\bBearer[ \t]+[^\s,;{}"'\\]+/gi, "Bearer [REDACTED]")
    .replace(PROVIDER_KEY_RE, "[REDACTED]")
    .replace(/codex-texture-v[0-9]+:[A-Za-z0-9.-]+:[0-9a-f]{64}/g, "[redacted shared texture connection token]");
}

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function tryDecodeUtf8TextBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) return null;
  if (buffer.length === 0) return "";
  if (buffer.includes(0)) return null;
  let decoded;
  try {
    decoded = STRICT_UTF8_DECODER.decode(buffer);
  } catch {
    return null;
  }
  const sampleLength = Math.min(decoded.length, 8192);
  let controlCount = 0;
  for (let i = 0; i < sampleLength; i += 1) {
    const code = decoded.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      controlCount += 1;
    }
  }
  if (sampleLength > 0 && controlCount / sampleLength > 0.05) {
    return null;
  }
  return decoded;
}

function sanitizeDiagnosticAttachmentData(rawValue) {
  if (Buffer.isBuffer(rawValue) || ArrayBuffer.isView(rawValue)) {
    const buf = Buffer.isBuffer(rawValue)
      ? rawValue
      : Buffer.from(rawValue.buffer, rawValue.byteOffset, rawValue.byteLength);
    const decodedText = tryDecodeUtf8TextBuffer(buf);
    if (decodedText !== null) {
      return {
        data: Buffer.from(redactStringSecrets(decodedText), "utf8"),
        redacted: true,
        contentType: "text",
      };
    }
    const latin1Probe = buf.toString("latin1");
    const utf8Probe = buf.toString("utf8");
    if (redactStringSecrets(latin1Probe) !== latin1Probe || redactStringSecrets(utf8Probe) !== utf8Probe) {
      throw new Error("Binary diagnostic attachment contains unredactable secret material.");
    }
    return {
      data: buf,
      redacted: false,
      contentType: "binary",
    };
  }
  return {
    data: Buffer.from(redactStringSecrets(String(rawValue ?? "")), "utf8"),
    redacted: true,
    contentType: "text",
  };
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC32_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function sanitizeZipEntryName(rawName) {
  const cleaned = String(rawName || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter((seg) => seg && seg !== "." && seg !== "..")
    .join("/");
  return cleaned || "entry.bin";
}

function deduplicateZipEntryName(cleanName, usedNames) {
  if (!usedNames.has(cleanName)) {
    usedNames.add(cleanName);
    return cleanName;
  }
  const ext = path.posix.extname(cleanName);
  const stem = ext ? cleanName.slice(0, -ext.length) : cleanName;
  let suffix = 2;
  let candidate = `${stem}-${suffix}${ext}`;
  while (usedNames.has(candidate)) {
    suffix += 1;
    candidate = `${stem}-${suffix}${ext}`;
  }
  usedNames.add(candidate);
  return candidate;
}

function buildBoundedZipBuffer(
  entries,
  {
    maxUncompressedBytes = DIAGNOSTIC_ARCHIVE_MAX_UNCOMPRESSED_BYTES,
    maxEntries = DIAGNOSTIC_ARCHIVE_MAX_ENTRIES,
  } = {},
) {
  if (!Array.isArray(entries)) throw new TypeError("ZIP entries must be an array.");
  if (entries.length > ZIP32_MAX_ENTRIES) {
    throw new Error(`Diagnostic archive exceeds ZIP32 maximum entry count (${ZIP32_MAX_ENTRIES}).`);
  }
  if (entries.length > maxEntries) {
    throw new Error(`Diagnostic archive exceeds maximum entry count (${maxEntries}).`);
  }
  const effectiveMaxBytes = Math.min(Number(maxUncompressedBytes), ZIP32_MAX_UINT32 - 1);
  if (!Number.isFinite(effectiveMaxBytes) || effectiveMaxBytes < 0) {
    throw new Error("Diagnostic archive uncompressed byte budget must be a valid non-negative integer.");
  }
  const localParts = [];
  const centralParts = [];
  const manifestEntries = [];
  const usedNames = new Set();
  let offset = 0;
  let totalUncompressed = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((Math.floor(now.getSeconds() / 2)) & 0x1f);
  const dosDate = ((Math.max(0, now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  for (const item of entries) {
    const name = deduplicateZipEntryName(sanitizeZipEntryName(item.name), usedNames);
    const data = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ""), "utf8");
    if (data.length >= ZIP32_MAX_UINT32) {
      throw new Error(`Diagnostic archive entry '${name}' exceeds ZIP32 4 GiB limit.`);
    }
    totalUncompressed += data.length;
    if (totalUncompressed > maxUncompressedBytes) {
      throw new Error(`Diagnostic archive exceeds uncompressed size budget (${maxUncompressedBytes} bytes).`);
    }
    if (totalUncompressed >= ZIP32_MAX_UINT32) {
      throw new Error("Diagnostic archive exceeds ZIP32 4 GiB uncompressed limit.");
    }
    const nameBuf = Buffer.from(name, "utf8");
    if (nameBuf.length > ZIP32_MAX_NAME_BYTES) {
      throw new Error(`Diagnostic archive entry name exceeds ZIP32 limit (${ZIP32_MAX_NAME_BYTES} bytes).`);
    }
    const checksum = crc32(data);
    const deflated = zlib.deflateRawSync(data, { level: 6 });
    const useDeflate = deflated.length < data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : data;
    if (payload.length >= ZIP32_MAX_UINT32) {
      throw new Error(`Diagnostic archive compressed entry '${name}' exceeds ZIP32 4 GiB limit.`);
    }
    if (offset >= ZIP32_MAX_UINT32) {
      throw new Error("Diagnostic archive offset exceeds ZIP32 4 GiB limit.");
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
    if (offset >= ZIP32_MAX_UINT32) {
      throw new Error("Diagnostic archive offset exceeds ZIP32 4 GiB limit.");
    }
    manifestEntries.push({
      name,
      uncompressedBytes: data.length,
      compressedBytes: payload.length,
      crc32: checksum.toString(16).padStart(8, "0"),
      ...(typeof item.redacted === "boolean" ? { redacted: item.redacted } : {}),
      ...(typeof item.contentType === "string" ? { contentType: item.contentType } : {}),
    });
  }

  const centralDirectory = Buffer.concat(centralParts);
  if (centralDirectory.length >= ZIP32_MAX_UINT32 || offset >= ZIP32_MAX_UINT32) {
    throw new Error("Diagnostic archive central directory exceeds ZIP32 4 GiB limit.");
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return {
    buffer: Buffer.concat([...localParts, centralDirectory, eocd]),
    entries: manifestEntries,
    totalUncompressedBytes: totalUncompressed,
  };
}

function writeFileAtomicNoClobber(targetPath, buffer) {
  const resolved = path.resolve(String(targetPath));
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.${path.basename(resolved)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tempPath, "wx", 0o600);
    fs.writeFileSync(fd, buffer);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    // Publish atomically without ever clobbering an existing archive.
    fs.linkSync(tempPath, resolved);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    if (error && (error.code === "EXDEV" || error.code === "EPERM" || error.code === "ENOSYS")) {
      // Fallback for filesystems without hardlink support: exclusive create 'wx' still never overwrites,
      // and cleans up the partial target file if writing/fsyncing fails mid-way.
      let fallbackFd;
      let createdFallbackFile = false;
      try {
        fallbackFd = fs.openSync(resolved, "wx", 0o600);
        createdFallbackFile = true;
        fs.writeFileSync(fallbackFd, buffer);
        fs.fsyncSync(fallbackFd);
        fs.closeSync(fallbackFd);
        fallbackFd = undefined;
      } catch (fallbackError) {
        if (fallbackFd !== undefined) {
          try { fs.closeSync(fallbackFd); } catch { /* ignore */ }
        }
        if (createdFallbackFile) {
          try { fs.unlinkSync(resolved); } catch { /* ignore */ }
        }
        throw fallbackError;
      }
    } else {
      throw error;
    }
  } finally {
    try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
  }
  return resolved;
}

function readTailRedactedText(filePath, maxBytes = DIAGNOSTIC_LOG_TAIL_MAX_BYTES) {
  if (typeof filePath !== "string" || !filePath.trim() || !fs.existsSync(filePath)) return "";
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return "";
    // Do not emit the suffix of a credential whose name was outside the tail.
    const readSize = Math.min(stat.size, maxBytes + 1);
    const start = Math.max(0, stat.size - readSize);
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(readSize);
      const count = fs.readSync(fd, buf, 0, readSize, start);
      const offset = stat.size > maxBytes ? buf.indexOf(0x0a) + 1 : 0;
      if (stat.size > maxBytes && !offset) return "";
      return redactStringSecrets(buf.toString("utf8", offset, count));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

function listRecentCrashArtifacts(crashDumpsDir, maxItems = 20) {
  if (typeof crashDumpsDir !== "string" || !crashDumpsDir.trim() || !fs.existsSync(crashDumpsDir)) {
    return [];
  }
  const rootDir = path.resolve(crashDumpsDir.trim());
  const items = [];
  for (const sub of CRASH_DUMP_SUBDIRS) {
    const dir = sub ? path.join(rootDir, sub) : rootDir;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile() || !isCrashDumpCandidate(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      try {
        const stat = fs.lstatSync(fullPath);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        items.push({
          name: sub ? `${sub}/${entry.name}` : entry.name,
          sizeBytes: stat.size,
          modifiedAt: new Date(stat.mtimeMs).toISOString(),
          mtimeMs: stat.mtimeMs,
        });
      } catch { /* ignore */ }
    }
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return items.slice(0, maxItems).map(({ mtimeMs: _ignored, ...rest }) => rest);
}

function buildConnectivityDiagnosticsText(env = process.env, runtimeInfo = {}) {
  const keys = [
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "MINICODE_BACKEND_HOST", "MINICODE_BACKEND_PORT",
  ];
  const lines = [
    `generatedAt=${new Date().toISOString()}`,
    `platform=${process.platform}`,
    `arch=${process.arch}`,
    ...(runtimeInfo.apiBaseUrl ? [`apiBaseUrl=${redactStringSecrets(runtimeInfo.apiBaseUrl)}`] : []),
    ...(runtimeInfo.wsBaseUrl ? [`wsBaseUrl=${redactStringSecrets(runtimeInfo.wsBaseUrl)}`] : []),
    "",
    "[proxy_and_network_env]",
  ];
  for (const key of keys) {
    if (env && Object.prototype.hasOwnProperty.call(env, key) && env[key]) {
      lines.push(`${key}=${redactStringSecrets(String(env[key]))}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function generateDiagnosticReportId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
  const suffix = crypto.randomBytes(4).toString("hex");
  return `mc-diag-${stamp}-${suffix}`;
}

function createDiagnosticArchive({
  outputDir,
  savePath = null,
  reportId = null,
  diagnosticsPayload = {},
  ringLogText = "",
  desktopLogPath = "",
  backendLogPath = "",
  crashDumpsDir = "",
  lastCrashReport = null,
  backendDiagnostics = null,
  connectivityEnv = process.env,
  runtimeInfo = {},
  extraAttachments = [],
  onProgress = null,
  logger = () => {},
} = {}) {
  const requestedId = typeof reportId === "string" ? reportId.trim() : "";
  const resolvedReportId = requestedId && redactStringSecrets(requestedId) === requestedId
    ? requestedId.replace(/[^A-Za-z0-9._-]/g, "_")
    : generateDiagnosticReportId();
  const emitProgress = (phase, progress, message) => {
    if (typeof onProgress === "function") {
      try { onProgress({ reportId: resolvedReportId, phase, progress, message }); }
      catch { /* ignore progress listener errors */ }
    }
  };

  try {
    emitProgress("collecting", 0.15, "Collecting desktop logs, crashes, and connectivity diagnostics");
    const redactedPayload = redactSensitiveFields(diagnosticsPayload);
    const redactedRingLog = redactStringSecrets(ringLogText || "");
    const redactedDesktopFileLog = readTailRedactedText(desktopLogPath, DIAGNOSTIC_LOG_TAIL_MAX_BYTES);
    const redactedBackendLog = readTailRedactedText(backendLogPath, DIAGNOSTIC_LOG_TAIL_MAX_BYTES);
    const connectivityText = buildConnectivityDiagnosticsText(connectivityEnv, runtimeInfo);
    const recentCrashFiles = listRecentCrashArtifacts(crashDumpsDir, 20);
    const crashEvidence = redactSensitiveFields({
      lastCrashReport: lastCrashReport || null,
      recentCrashFiles,
      childProcessCrashes: diagnosticsPayload?.childProcessCrashes || null,
      recentIncidents: diagnosticsPayload?.recentIncidents || [],
    });

    emitProgress("redacting", 0.45, "Redacting sensitive credentials and tokens");
    const entries = [
      {
        name: "report.json",
        data: Buffer.from(`${JSON.stringify({
          reportId: resolvedReportId,
          createdAt: new Date().toISOString(),
          diagnostics: redactedPayload,
        }, null, 2)}\n`, "utf8"),
        redacted: true,
        contentType: "text",
      },
      {
        name: "diagnostics/connectivity-diagnostics.txt",
        data: Buffer.from(connectivityText, "utf8"),
        redacted: true,
        contentType: "text",
      },
      {
        name: "diagnostics/crashes.json",
        data: Buffer.from(`${JSON.stringify(crashEvidence, null, 2)}\n`, "utf8"),
        redacted: true,
        contentType: "text",
      },
    ];
    if (redactedRingLog) {
      entries.push({ name: "logs/desktop-ring.log", data: Buffer.from(redactedRingLog, "utf8"), redacted: true, contentType: "text" });
    }
    if (redactedDesktopFileLog) {
      entries.push({ name: "logs/desktop-file.log", data: Buffer.from(redactedDesktopFileLog, "utf8"), redacted: true, contentType: "text" });
    }
    if (redactedBackendLog) {
      entries.push({ name: "logs/backend.log", data: Buffer.from(redactedBackendLog, "utf8"), redacted: true, contentType: "text" });
    }
    if (backendDiagnostics != null) {
      entries.push({
        name: "diagnostics/backend-diagnostics.json",
        data: Buffer.from(`${JSON.stringify(redactSensitiveFields(backendDiagnostics), null, 2)}\n`, "utf8"),
        redacted: true,
        contentType: "text",
      });
    }
    if (Array.isArray(extraAttachments)) {
      let attachmentIndex = 0;
      for (const item of extraAttachments) {
        if (!item || typeof item !== "object") continue;
        const name = String(item.name || "");
        const safeName = redactStringSecrets(name) === name ? path.basename(name) : "";
        const baseName = safeName.replace(/[^A-Za-z0-9._-]/g, "_") || `attachment-${attachmentIndex}.txt`;
        const sanitized = sanitizeDiagnosticAttachmentData(item.data);
        const prefix = String(attachmentIndex).padStart(4, "0");
        entries.push({
          name: `attachments/${prefix}/${baseName}`,
          data: sanitized.data,
          redacted: sanitized.redacted,
          contentType: sanitized.contentType,
        });
        attachmentIndex += 1;
      }
    }

    emitProgress("archiving", 0.75, "Building bounded diagnostic ZIP archive");
    const allRedacted = entries.every((e) => e.redacted !== false);
    const manifestPreview = {
      reportId: resolvedReportId,
      createdAt: new Date().toISOString(),
      archiveFormat: "zip",
      redacted: allRedacted,
      limits: {
        maxUncompressedBytes: DIAGNOSTIC_ARCHIVE_MAX_UNCOMPRESSED_BYTES,
        maxEntries: DIAGNOSTIC_ARCHIVE_MAX_ENTRIES,
        logRingMaxBytes: DIAGNOSTIC_LOG_TAIL_MAX_BYTES,
      },
      entries: entries.map((e) => ({
        name: e.name,
        bytes: e.data.length,
        redacted: e.redacted !== false,
        contentType: e.contentType || "text",
      })),
    };
    entries.push({
      name: "manifest.json",
      data: Buffer.from(`${JSON.stringify(manifestPreview, null, 2)}\n`, "utf8"),
      redacted: true,
      contentType: "text",
    });

    const zipped = buildBoundedZipBuffer(entries, {
      maxUncompressedBytes: DIAGNOSTIC_ARCHIVE_MAX_UNCOMPRESSED_BYTES,
      maxEntries: DIAGNOSTIC_ARCHIVE_MAX_ENTRIES,
    });

    emitProgress("writing", 0.9, "Writing diagnostic archive atomically without overwrite");
    let targetPath;
    if (typeof savePath === "string" && savePath.trim()) {
      if (!path.isAbsolute(savePath.trim())) {
        throw new Error("Diagnostic archive savePath must be an absolute path.");
      }
      targetPath = path.resolve(savePath.trim());
    } else {
      const baseDir = path.resolve(String(outputDir || "."));
      targetPath = path.join(baseDir, `${resolvedReportId}.zip`);
    }
    const savedPath = writeFileAtomicNoClobber(targetPath, zipped.buffer);
    logger(`[diagnostics] archive created: ${savedPath} (${zipped.buffer.length} bytes, reportId=${resolvedReportId})`);
    emitProgress("completed", 1, "Diagnostic archive ready");
    return {
      reportId: resolvedReportId,
      path: savedPath,
      archivePath: savedPath,
      format: "zip",
      sizeBytes: zipped.buffer.length,
      uncompressedBytes: zipped.totalUncompressedBytes,
      entryCount: zipped.entries.length,
      manifest: { ...manifestPreview, entries: zipped.entries },
      payload: redactedPayload,
    };
  } catch (error) {
    emitProgress("failed", 1, error instanceof Error ? error.message : String(error));
    throw error;
  }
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
  redactStringSecrets,
  redactSensitiveFields,
  buildBoundedZipBuffer,
  writeFileAtomicNoClobber,
  generateDiagnosticReportId,
  createDiagnosticArchive,
  DIAGNOSTIC_ARCHIVE_MAX_UNCOMPRESSED_BYTES,
  DIAGNOSTIC_ARCHIVE_MAX_ENTRIES,
  DIAGNOSTIC_LOG_TAIL_MAX_BYTES,
};
