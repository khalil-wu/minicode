import { useSyncExternalStore } from "react";
import { getAppLocale } from "../i18n";

export const PLUGIN_MAX_FILE_BYTES = 1024 * 1024; // 1 MiB text editor limit (matches backend MAX_PLUGIN_FILE_BYTES)
export const PLUGIN_MAX_RAW_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB raw single-file download limit (matches backend MAX_PLUGIN_RAW_DOWNLOAD_BYTES)
export const PLUGIN_MAX_ARCHIVE_FILES = 1000;
export const PLUGIN_MAX_TOTAL_BYTES = 50 * 1024 * 1024;

export interface PluginEditorTarget {
  pluginId: string;
  pluginPath?: string;
  pluginName?: string;
  mode: "edit" | "manage";
}

export interface PluginPathValidationResult {
  ok: boolean;
  normalized: string;
  code?: "empty" | "absolute" | "traversal" | "invalid_chars" | "reserved_name" | "conflict";
  message?: string;
}

export interface PluginSizeValidationResult {
  ok: boolean;
  bytes: number;
  code?: "file_too_large" | "file_count_limit" | "package_too_large";
  message?: string;
}

const WINDOWS_RESERVED_BASENAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

export function validatePluginRelativePath(
  rawPath: string,
  existingPaths: readonly string[] = [],
): PluginPathValidationResult {
  const isEn = getAppLocale() === "en-US";
  const trimmed = rawPath.trim().replaceAll("\\", "/");
  if (!trimmed) {
    return {
      ok: false,
      normalized: "",
      code: "empty",
      message: isEn ? "Path cannot be empty." : "路径不能为空。",
    };
  }
  if (trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed) || trimmed.includes(":")) {
    return {
      ok: false,
      normalized: trimmed,
      code: "absolute",
      message: isEn ? "Use a relative path without drive letters or colons." : "请使用相对路径，不能包含盘符或冒号。",
    };
  }
  if (trimmed.endsWith("/") || trimmed.includes("//")) {
    return {
      ok: false,
      normalized: trimmed,
      code: "invalid_chars",
      message: isEn ? "Path cannot end with '/' or contain empty segments." : "路径不能以 '/' 结尾或包含空目录段。",
    };
  }
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      return {
        ok: false,
        normalized: trimmed,
        code: "traversal",
        message: isEn ? "Path cannot contain '.' or '..' traversal segments." : "路径不能包含 '.' 或 '..' 目录穿越段。",
      };
    }
    if (/[<>:"|?*\u0000-\u001f]/.test(segment)) {
      return {
        ok: false,
        normalized: trimmed,
        code: "invalid_chars",
        message: isEn ? `Invalid characters in '${segment}'.` : `文件名 “${segment}” 包含非法字符。`,
      };
    }
    const base = segment.split(".")[0].toLowerCase();
    if (WINDOWS_RESERVED_BASENAMES.has(base)) {
      return {
        ok: false,
        normalized: trimmed,
        code: "reserved_name",
        message: isEn ? `'${segment}' is a reserved filename.` : `“${segment}” 是系统保留文件名，无法使用。`,
      };
    }
  }
  const normalized = segments.join("/");
  const lower = normalized.toLowerCase();
  if (existingPaths.some((item) => item.replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase() === lower)) {
    return {
      ok: false,
      normalized,
      code: "conflict",
      message: isEn ? `A file or folder already exists at '${normalized}'.` : `路径 “${normalized}” 已存在同名文件或文件夹。`,
    };
  }
  return { ok: true, normalized };
}

export function validatePluginContentSize(
  content: string,
  stats: { currentFileCount: number; currentTotalBytes: number; previousFileBytes?: number; isNewFile?: boolean },
): PluginSizeValidationResult {
  const isEn = getAppLocale() === "en-US";
  const bytes = new TextEncoder().encode(content).byteLength;
  if (bytes > PLUGIN_MAX_FILE_BYTES) {
    return {
      ok: false,
      bytes,
      code: "file_too_large",
      message: isEn
        ? `File exceeds the 1 MiB per-file text editor limit (${bytes} bytes).`
        : `单个文件超过 1 MiB 文本编辑上限（当前 ${bytes} 字节）。`,
    };
  }
  const nextCount = stats.currentFileCount + (stats.isNewFile ? 1 : 0);
  if (nextCount > PLUGIN_MAX_ARCHIVE_FILES) {
    return {
      ok: false,
      bytes,
      code: "file_count_limit",
      message: isEn
        ? `Plugin exceeds the maximum ${PLUGIN_MAX_ARCHIVE_FILES} files archive limit.`
        : `插件文件总数超过上限（最多 ${PLUGIN_MAX_ARCHIVE_FILES} 个文件）。`,
    };
  }
  const nextTotal = stats.currentTotalBytes - (stats.previousFileBytes ?? 0) + bytes;
  if (nextTotal > PLUGIN_MAX_TOTAL_BYTES) {
    return {
      ok: false,
      bytes,
      code: "package_too_large",
      message: isEn
        ? "Total plugin package size exceeds the 50 MiB limit."
        : "插件包总大小超过 50 MiB 上限。",
    };
  }
  return { ok: true, bytes };
}

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function parsePluginEditorRoute(pathname: string, hash = ""): PluginEditorTarget | null {
  const candidates = [
    pathname.replace(/\/+$/, ""),
    hash.replace(/^#/, "").replace(/\/+$/, ""),
  ];
  for (const candidate of candidates) {
    const editMatch = candidate.match(/^\/plugins\/([^/]+)\/edit$/i);
    if (editMatch) {
      const pluginId = safeDecodeURIComponent(editMatch[1]);
      if (!pluginId) return null;
      return { pluginId, mode: "edit" };
    }
    const manageMatch = candidate.match(/^\/skills\/manage\/plugins\/([^/]+)$/i);
    if (manageMatch) {
      const pluginId = safeDecodeURIComponent(manageMatch[1]);
      if (!pluginId) return null;
      return { pluginId, mode: "manage" };
    }
  }
  return null;
}

let currentTarget: PluginEditorTarget | null = null;
const subscribers = new Set<() => void>();

function notify() {
  for (const listener of subscribers) listener();
}

export function openPluginEditor(target: Omit<PluginEditorTarget, "mode"> & { mode?: "edit" | "manage" }): void {
  const pluginId = target.pluginId.trim();
  if (!pluginId) return;
  currentTarget = {
    pluginId,
    pluginPath: target.pluginPath,
    pluginName: target.pluginName,
    mode: target.mode ?? "edit",
  };
  notify();
}

export function closePluginEditor(): void {
  if (typeof window !== "undefined" && parsePluginEditorRoute(window.location.pathname, window.location.hash)) {
    try {
      window.history.replaceState(null, "", "/");
    } catch {
      // Ignore history API restrictions in non-standard environments.
    }
  }
  if (!currentTarget) return;
  currentTarget = null;
  notify();
}

export function getPluginEditorRoute(): PluginEditorTarget | null {
  return currentTarget;
}

export function usePluginEditorRoute(): PluginEditorTarget | null {
  return useSyncExternalStore(
    (listener) => {
      subscribers.add(listener);
      return () => { subscribers.delete(listener); };
    },
    () => currentTarget,
    () => currentTarget,
  );
}
