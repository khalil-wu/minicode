"use strict";

const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { fileURLToPath } = require("node:url");

const APP_PROTOCOL_SCHEME = "app";
const APP_PROTOCOL_HOST = "-";
const APP_PROTOCOL_ORIGIN = `${APP_PROTOCOL_SCHEME}://${APP_PROTOCOL_HOST}`;
const RELAUNCH_OPEN_EVENTS_ENV = "MINICODE_DESKTOP_RELAUNCH_OPEN_EVENTS";
const EFS_ENCRYPTION_FAILED_ERRNO = 6000;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".txt": "text/plain; charset=utf-8",
};

function isRunningUnderRosetta({ platform = process.platform, execFileSync = childProcess.execFileSync } = {}) {
  if (platform !== "darwin" || typeof execFileSync !== "function") return false;
  try {
    const out = execFileSync("/usr/sbin/sysctl", ["-in", "sysctl.proc_translated"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    });
    return String(out || "").trim() === "1";
  } catch {
    return false;
  }
}

function isRunningFromDmgOrTranslocatedPath(appPath) {
  if (typeof appPath !== "string" || !appPath.trim()) return false;
  const normalized = appPath.trim().replace(/\\/g, "/");
  if (normalized.includes("/AppTranslocation/")) return true;
  if (normalized.startsWith("/Volumes/")) return true;
  return false;
}

function maybeMoveToApplications({
  app,
  logger = () => {},
  platform = process.platform,
  isPackaged = Boolean(app?.isPackaged),
  env = process.env,
} = {}) {
  if (platform !== "darwin" || !isPackaged) {
    return { status: "skipped", reason: "not-packaged-darwin" };
  }
  if (env?.MINICODE_SKIP_MOVE_TO_APPLICATIONS === "1") {
    return { status: "skipped", reason: "disabled-by-env" };
  }
  const exePath = typeof app?.getPath === "function" ? app.getPath("exe") : "";
  const inApplications = typeof app?.isInApplicationsFolder === "function"
    ? app.isInApplicationsFolder()
    : !isRunningFromDmgOrTranslocatedPath(exePath);
  if (inApplications && !isRunningFromDmgOrTranslocatedPath(exePath)) {
    return { status: "in-applications" };
  }
  if (typeof app?.moveToApplicationsFolder !== "function") {
    logger(`[platform] running outside /Applications (${exePath || "unknown"}), moveToApplicationsFolder unavailable`);
    return { status: "unavailable", exePath };
  }
  // Mirror Codex early-bootstrap-719: release single-instance lock before moving
  // so the relaunched app inside /Applications does not collide with this process.
  try { app.releaseSingleInstanceLock?.(); } catch {}
  try {
    const moved = Boolean(app.moveToApplicationsFolder());
    if (!moved) {
      try { app.requestSingleInstanceLock?.(); } catch {}
      logger("[platform] user declined moveToApplicationsFolder; restored single-instance lock");
      return { status: "canceled" };
    }
    logger("[platform] moved application bundle to /Applications");
    return { status: "moved" };
  } catch (error) {
    try { app.requestSingleInstanceLock?.(); } catch {}
    logger(`[platform] moveToApplicationsFolder failed: ${error?.message || error}`);
    return { status: "failed", error: error instanceof Error ? error.message : String(error) };
  }
}

async function copyDirectoryDecryptedStream(sourceDir, destDir, signal) {
  signal.throwIfAborted();
  await fs.promises.mkdir(destDir, { recursive: true });
  signal.throwIfAborted();
  const entries = await fs.promises.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    signal.throwIfAborted();
    if (entry.isSymbolicLink()) {
      throw new Error("Encrypted resource copy fallback does not support reparse points.");
    }
    const srcPath = path.join(sourceDir, entry.name);
    const dstPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirectoryDecryptedStream(srcPath, dstPath, signal);
    } else if (entry.isFile()) {
      await pipeline(
        fs.createReadStream(srcPath),
        fs.createWriteStream(dstPath),
        { signal },
      );
    }
  }
}

async function copyDirectoryAllowDecryptedDestinationOnEncryptionFailure({
  source,
  destination,
  copy = () => fs.promises.cp(source, destination, { recursive: true }),
  platform = process.platform,
  timeoutMs = 60_000,
  logger = () => {},
} = {}) {
  try {
    await copy();
    return { fallbackUsed: false };
  } catch (error) {
    const isEfsFailure = platform === "win32"
      && error instanceof Error
      && (error.errno === EFS_ENCRYPTION_FAILED_ERRNO || error.code === "ERROR_ENCRYPTION_FAILED");
    if (!isEfsFailure) {
      throw error;
    }
    logger(`[platform] Windows EFS copy fallback started (errno=6000) for ${source} -> ${destination}`);
    const controller = new AbortController();
    let timer = null;
    const timeoutPromise = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        const timeoutError = new Error("Windows encrypted resource copy timed out");
        controller.abort(timeoutError);
        reject(timeoutError);
      }, Math.max(50, Number(timeoutMs) || 60_000));
      timer.unref?.();
    });
    try {
      await Promise.race([
        copyDirectoryDecryptedStream(source, destination, controller.signal),
        timeoutPromise,
      ]);
      logger(`[platform] Windows EFS copy fallback succeeded for ${destination}`);
      return { fallbackUsed: true };
    } catch (fallbackError) {
      logger(`[platform] Windows EFS copy fallback failed: ${fallbackError?.message || fallbackError}`);
      throw fallbackError;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

function normalizeExternalOpenUrl(rawUrl, normalizeDeepLinkTarget) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^file:/i.test(trimmed)) {
    try {
      const localPath = fileURLToPath(trimmed);
      if (localPath) return { kind: "file", path: localPath };
    } catch {
      return null;
    }
  }
  return typeof normalizeDeepLinkTarget === "function" ? normalizeDeepLinkTarget(trimmed) : null;
}

function serializeRelaunchOpenEvents({ filePaths = [], urls = [] } = {}, env = process.env) {
  const cleanFiles = Array.isArray(filePaths)
    ? filePaths.filter(item => typeof item === "string" && item.trim()).map(item => item.trim())
    : [];
  const cleanUrls = Array.isArray(urls)
    ? urls.filter(item => typeof item === "string" && item.trim()).map(item => item.trim())
    : [];
  if (cleanFiles.length === 0 && cleanUrls.length === 0) {
    if (env && Object.hasOwn(env, RELAUNCH_OPEN_EVENTS_ENV)) {
      delete env[RELAUNCH_OPEN_EVENTS_ENV];
    }
    return false;
  }
  if (env) {
    env[RELAUNCH_OPEN_EVENTS_ENV] = JSON.stringify({ filePaths: cleanFiles, urls: cleanUrls });
  }
  return true;
}

function consumeRelaunchOpenEvents(env = process.env) {
  const raw = env?.[RELAUNCH_OPEN_EVENTS_ENV];
  if (env && Object.hasOwn(env, RELAUNCH_OPEN_EVENTS_ENV)) {
    delete env[RELAUNCH_OPEN_EVENTS_ENV];
  }
  if (typeof raw !== "string" || !raw.trim()) {
    return { filePaths: [], urls: [] };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { filePaths: [], urls: [] };
    }
    const filePaths = Array.isArray(parsed.filePaths)
      ? parsed.filePaths.filter(item => typeof item === "string" && item.trim()).map(item => item.trim())
      : [];
    const urls = Array.isArray(parsed.urls)
      ? parsed.urls.filter(item => typeof item === "string" && item.trim()).map(item => item.trim())
      : [];
    return { filePaths, urls };
  } catch {
    return { filePaths: [], urls: [] };
  }
}

function collectPendingRelaunchOpenEvents(entries) {
  const filePaths = [];
  const urls = [];
  if (!Array.isArray(entries)) return { filePaths, urls };
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.target?.kind === "file" && typeof entry.target.path === "string" && entry.target.path.trim()) {
      filePaths.push(entry.target.path.trim());
    } else if (typeof entry.rawUrl === "string" && entry.rawUrl.trim()) {
      urls.push(entry.rawUrl.trim());
    } else if (typeof entry.target?.rawUrl === "string" && entry.target.rawUrl.trim()) {
      urls.push(entry.target.rawUrl.trim());
    }
  }
  return { filePaths, urls };
}

function maybeMoveToApplicationsWithRelaunchEvents({
  app,
  pendingEntries = [],
  logger = () => {},
  platform = process.platform,
  isPackaged = Boolean(app?.isPackaged),
  env = process.env,
} = {}) {
  const pending = collectPendingRelaunchOpenEvents(pendingEntries);
  const wroteEnv = serializeRelaunchOpenEvents(pending, env);
  const result = maybeMoveToApplications({ app, logger, platform, isPackaged, env });
  if (result.status !== "moved" && wroteEnv) {
    serializeRelaunchOpenEvents({ filePaths: [], urls: [] }, env);
  }
  return result;
}

const APP_PRIVILEGED_SCHEME = Object.freeze({
  scheme: APP_PROTOCOL_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true,
    codeCache: true,
  },
});

function registerAppProtocolScheme(protocol) {
  if (!protocol || typeof protocol.registerSchemesAsPrivileged !== "function") return false;
  protocol.registerSchemesAsPrivileged([APP_PRIVILEGED_SCHEME]);
  return true;
}

function mimeTypeForPath(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  return MIME_TYPES[ext] || "application/octet-stream";
}

function parseByteRange(rangeHeader, totalSize) {
  if (typeof rangeHeader !== "string" || !Number.isFinite(totalSize) || totalSize < 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return null;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0 || totalSize === 0) return null;
    return { start: Math.max(totalSize - suffix, 0), end: totalSize - 1 };
  }
  const start = Number(rawStart);
  const end = rawEnd === "" ? totalSize - 1 : Number(rawEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= totalSize) {
    return null;
  }
  return { start, end: Math.min(end, totalSize - 1) };
}

function createAppProtocolHandler({ distDir, logger = () => {} } = {}) {
  const rootDir = path.resolve(String(distDir || ""));
  return async (request) => {
    const rawUrlStr = typeof request?.url === "string" ? request.url : "";
    let parsed;
    try {
      parsed = new URL(rawUrlStr);
    } catch {
      return new Response(null, { status: 400, statusText: "Bad Request" });
    }
    if (parsed.protocol !== `${APP_PROTOCOL_SCHEME}:` || parsed.host !== APP_PROTOCOL_HOST) {
      return new Response(null, { status: 404, statusText: "Not Found" });
    }
    // Check raw URL path before WHATWG URL dot-segment normalization collapses %2e%2e / ..
    const rawAfterHost = rawUrlStr.slice(rawUrlStr.indexOf("://") + 3 + APP_PROTOCOL_HOST.length).split(/[?#]/)[0];
    let rawDecodedPath;
    try {
      rawDecodedPath = decodeURIComponent(rawAfterHost || "/");
    } catch {
      return new Response(null, { status: 400, statusText: "Bad Request" });
    }
    if (rawDecodedPath.includes("\0") || rawDecodedPath.split(/[\\/]/).some(seg => seg === "..")) {
      return new Response(null, { status: 403, statusText: "Forbidden" });
    }
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(parsed.pathname || "/");
    } catch {
      return new Response(null, { status: 400, statusText: "Bad Request" });
    }
    if (decodedPath.includes("\0")) {
      return new Response(null, { status: 400, statusText: "Bad Request" });
    }
    const rawRelative = decodedPath.replace(/^\/+/, "");
    const segments = rawRelative ? rawRelative.split("/") : [];
    if (segments.some(seg => seg === "..")) {
      return new Response(null, { status: 403, statusText: "Forbidden" });
    }
    let targetPath = rawRelative ? path.resolve(rootDir, rawRelative) : path.join(rootDir, "index.html");
    const rel = path.relative(rootDir, targetPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return new Response(null, { status: 403, statusText: "Forbidden" });
    }

    let stat = null;
    try {
      stat = await fs.promises.stat(targetPath);
      if (stat.isDirectory()) {
        targetPath = path.join(targetPath, "index.html");
        stat = await fs.promises.stat(targetPath);
      }
    } catch {
      stat = null;
    }
    if (!stat && !path.extname(rawRelative)) {
      const spaEntry = path.join(rootDir, "index.html");
      try {
        stat = await fs.promises.stat(spaEntry);
        targetPath = spaEntry;
      } catch {
        stat = null;
      }
    }
    if (!stat || !stat.isFile()) {
      return new Response(null, { status: 404, statusText: "Not Found" });
    }

    // W10DW6-01: Resolve symlinks via realpath so a symlink inside distDir cannot escape rootDir.
    let canonicalTarget;
    try {
      const canonicalRoot = await fs.promises.realpath(rootDir);
      canonicalTarget = await fs.promises.realpath(targetPath);
      const canonicalRel = path.relative(canonicalRoot, canonicalTarget);
      if (canonicalRel.startsWith("..") || path.isAbsolute(canonicalRel)) {
        return new Response(null, { status: 403, statusText: "Forbidden" });
      }
    } catch {
      return new Response(null, { status: 404, statusText: "Not Found" });
    }

    const method = String(request?.method || "GET").toUpperCase();
    const isHead = method === "HEAD";
    const headers = new Headers({
      "Content-Type": mimeTypeForPath(canonicalTarget),
      "Accept-Ranges": "bytes",
    });
    const openSafeWebStream = (streamOptions) => {
      const stream = fs.createReadStream(canonicalTarget, streamOptions);
      stream.on("error", (streamErr) => {
        logger(`[app-protocol] stream read error for ${canonicalTarget}: ${streamErr?.message || streamErr}`);
      });
      return Readable.toWeb(stream);
    };
    const rangeHeader = typeof request.headers?.get === "function" ? request.headers.get("range") : null;
    if (!rangeHeader) {
      headers.set("Content-Length", String(stat.size));
      if (isHead) {
        return new Response(null, { status: 200, headers });
      }
      try {
        return new Response(openSafeWebStream(), {
          status: 200,
          headers,
        });
      } catch (error) {
        logger(`[app-protocol] failed to stream ${canonicalTarget}: ${error?.message || error}`);
        return new Response(null, { status: 500, statusText: "Internal Server Error" });
      }
    }
    const range = parseByteRange(rangeHeader, stat.size);
    if (!range) {
      return new Response(null, {
        status: 416,
        statusText: "Range Not Satisfiable",
        headers: { "Content-Range": `bytes */${stat.size}` },
      });
    }
    const contentLength = range.end - range.start + 1;
    headers.set("Content-Length", String(contentLength));
    headers.set("Content-Range", `bytes ${range.start}-${range.end}/${stat.size}`);
    if (isHead) {
      return new Response(null, { status: 206, statusText: "Partial Content", headers });
    }
    try {
      return new Response(
        openSafeWebStream({ start: range.start, end: range.end }),
        { status: 206, statusText: "Partial Content", headers },
      );
    } catch (error) {
      logger(`[app-protocol] failed to stream ${canonicalTarget}: ${error?.message || error}`);
      return new Response(null, { status: 500, statusText: "Internal Server Error" });
    }
  };
}

function installAppProtocolHandler({ protocol, distDir, logger = () => {} } = {}) {
  if (!protocol || typeof protocol.handle !== "function" || !distDir) return false;
  if (!fs.existsSync(distDir)) return false;
  protocol.handle(APP_PROTOCOL_SCHEME, createAppProtocolHandler({ distDir, logger }));
  logger(`[app-protocol] registered ${APP_PROTOCOL_ORIGIN} serving ${path.resolve(distDir)}`);
  return true;
}

function createFatalProcessErrorHandler({
  isBenignPipeError = () => false,
  recordDiagnosticIncident = () => {},
  appendDesktopLog = () => {},
  flushDesktopLogSync = () => {},
  onFatalRecovery = null,
} = {}) {
  let recoveryInFlight = false;
  return function handleFatalProcessError(kind, error) {
    if (isBenignPipeError(error)) {
      appendDesktopLog(`[desktop] suppressed ${kind}: ${error?.message || String(error)}`);
      return { suppressed: true, recovered: false };
    }
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack : undefined;
    appendDesktopLog(`[desktop:fatal:${kind}] ${stack || message}`);
    recordDiagnosticIncident(kind, { message, stack });
    try {
      flushDesktopLogSync();
    } catch {
      // Never throw while handling a fatal exception
    }
    if (kind === "uncaughtException" && typeof onFatalRecovery === "function" && !recoveryInFlight) {
      recoveryInFlight = true;
      Promise.resolve()
        .then(() => onFatalRecovery(error))
        .catch(recoveryError => {
          appendDesktopLog(`[desktop:fatal:recovery-error] ${recoveryError?.message || String(recoveryError)}`);
          try { flushDesktopLogSync(); } catch {}
        })
        .finally(() => {
          recoveryInFlight = false;
        });
      return { suppressed: false, recovered: true };
    }
    return { suppressed: false, recovered: false };
  };
}

module.exports = {
  APP_PROTOCOL_SCHEME,
  APP_PROTOCOL_HOST,
  APP_PROTOCOL_ORIGIN,
  APP_PRIVILEGED_SCHEME,
  RELAUNCH_OPEN_EVENTS_ENV,
  EFS_ENCRYPTION_FAILED_ERRNO,
  isRunningUnderRosetta,
  isRunningFromDmgOrTranslocatedPath,
  maybeMoveToApplications,
  collectPendingRelaunchOpenEvents,
  maybeMoveToApplicationsWithRelaunchEvents,
  copyDirectoryAllowDecryptedDestinationOnEncryptionFailure,
  normalizeExternalOpenUrl,
  serializeRelaunchOpenEvents,
  consumeRelaunchOpenEvents,
  registerAppProtocolScheme,
  mimeTypeForPath,
  parseByteRange,
  createAppProtocolHandler,
  installAppProtocolHandler,
  createFatalProcessErrorHandler,
};
