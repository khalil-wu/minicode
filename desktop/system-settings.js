"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { Buffer } = require("node:buffer");

const DEFAULT_NOTICE_PAGE_BYTES = 256 * 1024;
const MAX_NOTICE_PAGE_BYTES = 2 * 1024 * 1024;

function getStartupStatus(app) {
  if (process.platform !== "win32" || !app.isPackaged) return null;
  return app.getLoginItemSettings().executableWillLaunchAtLogin;
}

function openStartupSettings(shell) {
  if (process.platform !== "win32") {
    const error = new Error("Startup app settings are only available on Windows.");
    error.code = "ERR_UNSUPPORTED_PLATFORM";
    throw error;
  }
  return shell.openExternal("ms-settings:startupapps");
}

function openSourceNoticesCandidates(app) {
  const candidates = [];
  if (app && typeof app.getAppPath === "function") {
    const appPath = app.getAppPath();
    if (appPath) {
      candidates.push(path.join(appPath, "THIRD_PARTY_NOTICES.txt"));
      candidates.push(path.join(appPath, "assets", "THIRD_PARTY_NOTICES.txt"));
    }
  }
  if (typeof process.resourcesPath === "string" && process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, "THIRD_PARTY_NOTICES.txt"));
    candidates.push(path.join(process.resourcesPath, "assets", "THIRD_PARTY_NOTICES.txt"));
  }
  return Array.from(new Set(candidates));
}

async function resolveOpenSourceNoticesPathAsync(app) {
  for (const candidate of openSourceNoticesCandidates(app)) {
    try {
      const stat = await fs.promises.stat(candidate);
      if (stat.isFile()) return { filePath: candidate, size: stat.size };
    } catch {
      // Probe next fallback location.
    }
  }
  return null;
}

/**
 * Legacy synchronous reader retained for backwards-compatible unit callers.
 * Production IPC uses `getOpenSourceLicensesAsync` to avoid blocking the main event loop.
 */
function getOpenSourceLicenses(app) {
  return fs.readFileSync(path.join(app.getAppPath(), "THIRD_PARTY_NOTICES.txt"), "utf8");
}

/**
 * Asynchronous non-blocking reader for the 34.5MB THIRD_PARTY_NOTICES.txt file.
 * Supports `{ offset, limit }` byte-window pagination as well as `{ full: true }`,
 * and returns `{ text: null, ... }` gracefully when the notice artifact is absent.
 */
async function getOpenSourceLicensesAsync(app, options = {}) {
  const requestedOffset = Number.isFinite(Number(options?.offset)) && Number(options.offset) >= 0
    ? Math.floor(Number(options.offset))
    : 0;
  const requestedLimit = Number.isFinite(Number(options?.limit)) && Number(options.limit) > 0
    ? Math.min(Math.floor(Number(options.limit)), MAX_NOTICE_PAGE_BYTES)
    : DEFAULT_NOTICE_PAGE_BYTES;
  const found = await resolveOpenSourceNoticesPathAsync(app);
  if (!found) {
    if (options?.throwOnMissing === true) {
      const error = new Error("THIRD_PARTY_NOTICES.txt was not found.");
      error.code = "ENOENT";
      throw error;
    }
    return {
      text: null,
      offset: 0,
      limit: requestedLimit,
      bytesRead: 0,
      totalBytes: 0,
      hasMore: false,
      nextOffset: 0,
    };
  }
  const { filePath, size: totalBytes } = found;
  if (options?.full === true) {
    const text = await fs.promises.readFile(filePath, "utf8");
    return {
      text,
      offset: 0,
      limit: totalBytes,
      bytesRead: totalBytes,
      totalBytes,
      hasMore: false,
      nextOffset: totalBytes,
    };
  }
  if (requestedOffset >= totalBytes) {
    return {
      text: "",
      offset: requestedOffset,
      limit: requestedLimit,
      bytesRead: 0,
      totalBytes,
      hasMore: false,
      nextOffset: totalBytes,
    };
  }
  const bytesToRead = Math.min(requestedLimit, totalBytes - requestedOffset);
  const handle = await fs.promises.open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const { bytesRead } = await handle.read(buffer, totalRead, bytesToRead - totalRead, requestedOffset + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    let sliceEnd = totalRead;
    const nextRawOffset = requestedOffset + totalRead;
    // Avoid splitting a multi-byte UTF-8 sequence across pagination chunks.
    if (nextRawOffset < totalBytes && sliceEnd > 0) {
      let back = 0;
      while (back < 3 && sliceEnd - 1 - back >= 0 && (buffer[sliceEnd - 1 - back] & 0xc0) === 0x80) {
        back += 1;
      }
      const leadIndex = sliceEnd - 1 - back;
      if (leadIndex >= 0) {
        const lead = buffer[leadIndex];
        const expectedLen = (lead & 0x80) === 0 ? 1
          : (lead & 0xe0) === 0xc0 ? 2
          : (lead & 0xf0) === 0xe0 ? 3
          : (lead & 0xf8) === 0xf0 ? 4
          : 1;
        if (back + 1 < expectedLen) {
          sliceEnd = leadIndex;
        }
      }
    }
    const nextOffset = requestedOffset + sliceEnd;
    return {
      text: buffer.subarray(0, sliceEnd).toString("utf8"),
      offset: requestedOffset,
      limit: requestedLimit,
      bytesRead: sliceEnd,
      totalBytes,
      hasMore: nextOffset < totalBytes,
      nextOffset,
    };
  } finally {
    await handle.close();
  }
}

module.exports = {
  getStartupStatus,
  openStartupSettings,
  getOpenSourceLicenses,
  getOpenSourceLicensesAsync,
  resolveOpenSourceNoticesPathAsync,
  DEFAULT_NOTICE_PAGE_BYTES,
  MAX_NOTICE_PAGE_BYTES,
};
