import { desktop } from "../desktop/runtime";
import { normalizeWorkspacePath, workspacePathWithin } from "./workspace-path";

export interface ShellQuoteOptions {
  platform?: string;
  shell?: "posix" | "powershell" | "pwsh" | "cmd" | "gitBash" | "wsl" | "system";
}

function isWindowsShell(rawPath: string, options?: ShellQuoteOptions): boolean {
  if (options?.shell === "posix" || options?.shell === "gitBash" || options?.shell === "wsl") return false;
  if (options?.shell === "powershell" || options?.shell === "pwsh" || options?.shell === "cmd") return true;
  const platform = options?.platform ?? desktop()?.platformInfo?.platform;
  if (platform === "win32") return true;
  if (platform) return false;
  return /^[A-Za-z]:\\/.test(rawPath) || /^\\\\[^\\]/.test(rawPath);
}

export function quoteShellPath(rawPath: string, options?: ShellQuoteOptions): string {
  const clean = rawPath.trim();
  if (!clean) return "";
  if (isWindowsShell(clean, options)) {
    const safeWin = !clean.startsWith("~") && /^[a-zA-Z0-9_./\\:=+-]+$/.test(clean);
    if (safeWin) return clean;
    if (options?.shell === "cmd") {
      return `"${clean.replace(/"/g, '""')}"`;
    }
    return `'${clean.replace(/'/g, "''")}'`;
  }
  // Never allow unquoted leading `~` (home-dir expansion) or `~` in general.
  if (!clean.startsWith("~") && /^[a-zA-Z0-9_./:=+-]+$/.test(clean)) return clean;
  return `'${clean.replace(/'/g, "'\\''")}'`;
}

function toDisplayDropPath(rawPath: string, workingDirectory?: string): string {
  const clean = rawPath.trim();
  if (!clean || !workingDirectory) return clean;
  const normFile = normalizeWorkspacePath(clean);
  const normRoot = normalizeWorkspacePath(workingDirectory).replace(/\/+$/, "");
  if (!normRoot || !workspacePathWithin(normFile, normRoot)) return clean;
  const rel = normFile.slice(normRoot.length).replace(/^\/+/, "");
  return rel || ".";
}

export function decodeFileUri(uri: string): string | null {
  if (!/^file:\/\//i.test(uri)) return null;
  try {
    const parsed = new URL(uri);
    const rawHost = parsed.hostname ? decodeURIComponent(parsed.hostname) : "";
    let path = decodeURIComponent(parsed.pathname);
    if (rawHost && rawHost.toLowerCase() !== "localhost") {
      const normalizedSharePath = path.replace(/\//g, "\\");
      return `\\\\${rawHost}${normalizedSharePath}`;
    }
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
    return path || null;
  } catch {
    return null;
  }
}

export interface DropDataTransferLike {
  files?: ArrayLike<File | { path?: unknown }>;
  types?: ArrayLike<string>;
  getData?: (format: string) => string;
}

export function hasDroppedFilePayload(dataTransfer: DropDataTransferLike | null | undefined): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.files && dataTransfer.files.length > 0) return true;
  if (dataTransfer.types) {
    for (let i = 0; i < dataTransfer.types.length; i++) {
      const kind = dataTransfer.types[i];
      if (kind === "Files" || kind === "text/uri-list") return true;
    }
  }
  return false;
}

function resolveElectronFilePath(file: File | { path?: unknown } | undefined): string {
  if (!file) return "";
  const nativeApi = desktop();
  const resolver = nativeApi?.webUtils?.getPathForFile ?? nativeApi?.fs?.getPathForFile;
  if (typeof resolver === "function") {
    try {
      const resolved = resolver(file as File);
      if (typeof resolved === "string" && resolved.trim()) return resolved.trim();
    } catch {
      // Fall through to legacy File.path if preload bridge rejects synthetic objects.
    }
  }
  const legacyPath = (file as { path?: unknown }).path;
  return typeof legacyPath === "string" ? legacyPath.trim() : "";
}

export function extractDroppedFilePaths(
  dataTransfer: DropDataTransferLike | null | undefined,
): string[] {
  if (!dataTransfer) return [];
  const results: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (candidate: string | null | undefined) => {
    const clean = typeof candidate === "string" ? candidate.trim() : "";
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    results.push(clean);
  };

  if (dataTransfer.files) {
    for (let i = 0; i < dataTransfer.files.length; i++) {
      const resolved = resolveElectronFilePath(dataTransfer.files[i]);
      if (resolved) pushUnique(resolved);
    }
  }

  if (results.length === 0 && typeof dataTransfer.getData === "function") {
    const uriList = dataTransfer.getData("text/uri-list");
    if (uriList) {
      for (const line of uriList.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        pushUnique(decodeFileUri(trimmed));
      }
    }
  }

  return results;
}

export function formatDroppedPathsForShell(
  paths: readonly string[],
  workingDirectory?: string,
  options?: ShellQuoteOptions,
): string {
  return paths
    .map((path) => quoteShellPath(toDisplayDropPath(path, workingDirectory), options))
    .filter(Boolean)
    .join(" ");
}
