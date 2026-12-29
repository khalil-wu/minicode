import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  Download,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  LoaderCircle,
  Pencil,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  X,
} from "../lib/icons";
import { desktop, isDesktop, revealPath } from "../desktop/runtime";
import { useI18n } from "../i18n";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout, LONG_HTTP_TIMEOUT_MS } from "../protocol/api";
import {
  closePluginEditor,
  PLUGIN_MAX_ARCHIVE_FILES,
  PLUGIN_MAX_FILE_BYTES,
  PLUGIN_MAX_RAW_DOWNLOAD_BYTES,
  validatePluginContentSize,
  validatePluginRelativePath,
  type PluginEditorTarget,
} from "../lib/plugin-editor-navigation";
import { useAppStore } from "../stores";
import { showConfirm } from "./DialogService";
import { pushToast } from "./ToastContainer";
import type { PluginEntry } from "./PluginsTab";
import "./PluginEditorPage.css";

interface PluginFileTreeEntry {
  path: string;
  name: string;
  isDir: boolean;
  sizeBytes: number;
  depth: number;
}

class PluginFileApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "PluginFileApiError";
    this.status = status;
  }
}

interface PluginFilesTreeResponse {
  plugin_id?: string;
  root?: string;
  editable?: boolean;
  files?: Array<{
    path: string;
    name: string;
    is_dir?: boolean;
    size_bytes?: number;
    depth?: number;
  }>;
}

interface PluginFileContentResponse {
  plugin_id?: string;
  path?: string;
  editable?: boolean;
  content: string;
  size_bytes?: number;
  etag?: string;
  content_hash?: string;
  mtime_ns?: number;
}

interface PluginFileWriteResponse {
  plugin_id?: string;
  path?: string;
  created?: boolean;
  size_bytes?: number;
  etag?: string;
  content_hash?: string;
  mtime_ns?: number;
}

function buildPluginFilesUrl(
  pluginId: string,
  suffix: string,
  params?: Record<string, string | undefined>,
): URL {
  const url = new URL(`/api/plugins/${encodeURIComponent(pluginId)}/files${suffix}`, apiBase());
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value) url.searchParams.set(key, value);
    }
  }
  return url;
}

async function fetchPluginFilesJson<T>(
  url: URL,
  init?: RequestInit,
  timeoutMs?: number,
): Promise<T> {
  const res = await fetchWithTimeout(
    url,
    {
      ...init,
      headers: authHeaders(init?.headers as Record<string, string> | undefined),
    },
    timeoutMs ? { timeoutMs } : undefined,
  );
  if (!res.ok) {
    const rawText = await res.text().catch(() => "");
    const message = errorMessageFromResponseText(rawText, res.statusText || `HTTP ${res.status}`);
    throw new PluginFileApiError(message, res.status);
  }
  return (await res.json()) as T;
}

interface PluginValidationResult {
  ok: boolean;
  plugin?: {
    name?: string;
    version?: string;
    description?: string;
    path?: string;
    file_count?: number;
    total_bytes?: number;
    skill_count?: number;
    mcp_server_count?: number;
    hook_count?: number;
  };
  warnings: string[];
  errors: string[];
  excluded: string[];
}

interface PluginPackageResult {
  ok: boolean;
  package?: {
    name: string;
    path: string;
    file_count: number;
    total_bytes: number;
  };
  validation?: PluginValidationResult;
}

interface PluginManifestDraft {
  name: string;
  version: string;
  description: string;
  displayName: string;
  shortDescription: string;
  longDescription: string;
  developerName: string;
  category: string;
  websiteUrl: string;
  privacyPolicyUrl: string;
  termsOfServiceUrl: string;
  defaultPromptText: string;
  raw: Record<string, unknown>;
}

const DEFAULT_MANIFEST_PATH = ".minicode-plugin/plugin.json";
const EDITOR_TEXT_FILE_LIMIT_BYTES = PLUGIN_MAX_FILE_BYTES;

function triggerBlobDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
}

function parseContentDispositionFilename(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const utf8Match = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      const decoded = decodeURIComponent(utf8Match[1].trim());
      if (decoded) return decoded;
    } catch {
      // Fall through to plain filename.
    }
  }
  const plainMatch = header.match(/filename="([^"]+)"/i) || header.match(/filename=([^;\s]+)/i);
  return plainMatch?.[1]?.trim() || fallback;
}

function parseManifestDraft(rawJson: string): { draft: PluginManifestDraft | null; parseError: string } {
  try {
    const parsed = JSON.parse(rawJson || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { draft: null, parseError: "Manifest must be a JSON object." };
    }
    const obj = parsed as Record<string, unknown>;
    const iface = obj.interface && typeof obj.interface === "object" && !Array.isArray(obj.interface)
      ? (obj.interface as Record<string, unknown>)
      : {};
    const prompts = Array.isArray(obj.defaultPrompt)
      ? obj.defaultPrompt.map((item) => String(item))
      : Array.isArray(iface.defaultPrompt)
        ? iface.defaultPrompt.map((item) => String(item))
        : [];
    return {
      draft: {
        name: String(obj.name ?? ""),
        version: String(obj.version ?? ""),
        description: String(obj.description ?? ""),
        displayName: String(iface.displayName ?? obj.displayName ?? ""),
        shortDescription: String(iface.shortDescription ?? obj.shortDescription ?? ""),
        longDescription: String(iface.longDescription ?? obj.longDescription ?? ""),
        developerName: String(iface.developerName ?? obj.developerName ?? ""),
        category: String(iface.category ?? obj.category ?? ""),
        websiteUrl: String(iface.websiteUrl ?? obj.websiteUrl ?? ""),
        privacyPolicyUrl: String(iface.privacyPolicyUrl ?? obj.privacyPolicyUrl ?? ""),
        termsOfServiceUrl: String(iface.termsOfServiceUrl ?? obj.termsOfServiceUrl ?? ""),
        defaultPromptText: prompts.join("\n"),
        raw: obj,
      },
      parseError: "",
    };
  } catch (error) {
    return { draft: null, parseError: error instanceof Error ? error.message : String(error) };
  }
}

function serializeManifestDraft(draft: PluginManifestDraft): string {
  const next: Record<string, unknown> = { ...draft.raw };
  next.name = draft.name.trim();
  if (draft.version.trim()) next.version = draft.version.trim();
  else delete next.version;
  if (draft.description.trim()) next.description = draft.description.trim();
  else delete next.description;

  const existingInterface = next.interface && typeof next.interface === "object" && !Array.isArray(next.interface)
    ? { ...(next.interface as Record<string, unknown>) }
    : {};
  const setOrDelete = (obj: Record<string, unknown>, key: string, value: string) => {
    const clean = value.trim();
    if (clean) obj[key] = clean;
    else delete obj[key];
  };
  setOrDelete(existingInterface, "displayName", draft.displayName);
  setOrDelete(existingInterface, "shortDescription", draft.shortDescription);
  setOrDelete(existingInterface, "longDescription", draft.longDescription);
  setOrDelete(existingInterface, "developerName", draft.developerName);
  setOrDelete(existingInterface, "category", draft.category);
  setOrDelete(existingInterface, "websiteUrl", draft.websiteUrl);
  setOrDelete(existingInterface, "privacyPolicyUrl", draft.privacyPolicyUrl);
  setOrDelete(existingInterface, "termsOfServiceUrl", draft.termsOfServiceUrl);
  const prompts = draft.defaultPromptText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (prompts.length > 0) existingInterface.defaultPrompt = prompts;
  else delete existingInterface.defaultPrompt;

  if (Object.keys(existingInterface).length > 0) next.interface = existingInterface;
  else delete next.interface;
  return `${JSON.stringify(next, null, 2)}\n`;
}

function isProtectedPluginError(error: unknown): boolean {
  if (error instanceof PluginFileApiError && error.status === 403) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  const lower = message.toLowerCase();
  return (
    lower.includes("403")
    || lower.includes("forbidden")
    || lower.includes("not trusted")
    || lower.includes("untrusted")
    || lower.includes("protected")
    || lower.includes("permission denied")
    || lower.includes("read-only")
    || lower.includes("只读")
  );
}

function formatPluginFileError(error: unknown, isEn: boolean): string {
  if (error instanceof PluginFileApiError) {
    if (error.status === 413) {
      return isEn
        ? `File exceeds the 1 MiB text editor limit (${error.message}).`
        : `文件超出 1 MiB 文本编辑上限（${error.message}）。`;
    }
    if (error.status === 415) {
      return isEn
        ? `Binary or non-UTF-8 files cannot be edited as text (${error.message}).`
        : `二进制或非 UTF-8 文件不支持文本编辑（${error.message}）。`;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

function remapPathKey(key: string, fromPath: string, toPath: string): string {
  if (key === fromPath) return toPath;
  if (key.startsWith(`${fromPath}/`)) return `${toPath}${key.slice(fromPath.length)}`;
  return key;
}

function matchesPathOrChild(key: string, targetPath: string): boolean {
  return key === targetPath || key.startsWith(`${targetPath}/`);
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function PluginEditorPage({
  target,
  onClose,
}: {
  target: PluginEditorTarget;
  onClose?: () => void;
}) {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const workingDirectory = useAppStore((s) => s.workingDirectory);

  const [plugin, setPlugin] = useState<PluginEntry | null>(
    target.pluginPath
      ? {
          id: target.pluginId,
          name: target.pluginName || target.pluginId,
          displayName: target.pluginName,
          path: target.pluginPath,
          enabled: true,
        }
      : null,
  );
  const [pluginLoadError, setPluginLoadError] = useState("");
  const [loadingPlugin, setLoadingPlugin] = useState(!target.pluginPath);

  const [treeEntries, setTreeEntries] = useState<PluginFileTreeEntry[]>([]);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState("");
  const [readOnlyFsFallback, setReadOnlyFsFallback] = useState(false);
  const [useDesktopFsRead, setUseDesktopFsRead] = useState(false);
  const [readOnlyReason, setReadOnlyReason] = useState("");

  const [selectedPath, setSelectedPath] = useState<string>(DEFAULT_MANIFEST_PATH);
  const [viewMode, setViewMode] = useState<"manifest" | "code">("manifest");
  const [savedBuffers, setSavedBuffers] = useState<Record<string, string>>({});
  const savedBuffersRef = useRef<Record<string, string>>({});
  savedBuffersRef.current = savedBuffers;
  const fileHashesRef = useRef<Record<string, string>>({});
  const [draftBuffers, setDraftBuffers] = useState<Record<string, string>>({});
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState("");
  const [fileGuard, setFileGuard] = useState<"binary" | "tooLarge" | null>(null);
  const [fileGuardDetail, setFileGuardDetail] = useState("");
  const [savingFile, setSavingFile] = useState(false);
  const [saveConflict, setSaveConflict] = useState<{ path: string; message: string; actualHash?: string } | null>(null);

  const [createKind, setCreateKind] = useState<"file" | "folder" | null>(null);
  const [createPathInput, setCreatePathInput] = useState("");
  const [createError, setCreateError] = useState("");
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameInput, setRenameInput] = useState("");
  const [renameError, setRenameError] = useState("");

  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] = useState<PluginValidationResult | null>(null);
  const [packaging, setPackaging] = useState(false);
  const [downloadingRaw, setDownloadingRaw] = useState(false);
  const [packageResult, setPackageResult] = useState<PluginPackageResult | null>(null);
  const [actionError, setActionError] = useState("");

  const pluginRoot = plugin?.path ?? "";
  const activePluginId = plugin?.id || target.pluginId;

  // 1. Resolve plugin metadata from real GET /api/plugins
  useEffect(() => {
    let active = true;
    setLoadingPlugin(true);
    setPluginLoadError("");
    const url = new URL("/api/plugins", apiBase());
    if (workingDirectory) url.searchParams.set("workspace_root", workingDirectory);
    void fetchWithTimeout(url, { headers: authHeaders() })
      .then(async (res) => {
        if (!res.ok) throw new Error(errorMessageFromResponseText(await res.text(), res.statusText));
        return res.json() as Promise<{ plugins?: PluginEntry[] }>;
      })
      .then((payload) => {
        if (!active) return;
        const list = Array.isArray(payload.plugins) ? payload.plugins : [];
        const matched = list.find((entry) =>
          entry.id === target.pluginId
          || entry.name === target.pluginId
          || (target.pluginPath && entry.path === target.pluginPath),
        );
        if (matched) {
          setPlugin(matched);
        } else if (!target.pluginPath) {
          setPluginLoadError(
            isEn
              ? `Plugin "${target.pluginId}" was not found in installed plugins.`
              : `未在已安装插件中找到 “${target.pluginId}”。`,
          );
        }
      })
      .catch((error) => {
        if (!active) return;
        if (!target.pluginPath) {
          setPluginLoadError(error instanceof Error ? error.message : String(error));
        }
      })
      .finally(() => {
        if (active) setLoadingPlugin(false);
      });
    return () => { active = false; };
  }, [target.pluginId, target.pluginPath, workingDirectory, isEn]);

  // 2. Load recursive file tree via allowlisted /api/plugins/{plugin_id}/files/tree
  const loadFileTree = useCallback(async (pluginId: string, rootPath: string) => {
    if (!pluginId) return;
    setTreeLoading(true);
    setTreeError("");
    setReadOnlyFsFallback(false);
    setUseDesktopFsRead(false);
    setReadOnlyReason("");

    try {
      const payload = await fetchPluginFilesJson<PluginFilesTreeResponse>(
        buildPluginFilesUrl(pluginId, "/tree", { workspace_root: workingDirectory || undefined }),
      );
      const rawFiles = Array.isArray(payload.files) ? payload.files : [];
      const seen = new Set<string>();
      const collected: PluginFileTreeEntry[] = [];
      for (const item of rawFiles) {
        const cleanPath = String(item.path || "").replaceAll("\\", "/").replace(/^\/+/, "");
        if (!cleanPath || seen.has(cleanPath)) continue;
        seen.add(cleanPath);
        collected.push({
          path: cleanPath,
          name: item.name || cleanPath.split("/").pop() || cleanPath,
          isDir: Boolean(item.is_dir),
          sizeBytes: typeof item.size_bytes === "number" ? item.size_bytes : 0,
          depth: typeof item.depth === "number" ? item.depth : Math.max(0, cleanPath.split("/").length - 1),
        });
      }
      setTreeEntries(collected);
      if (payload.editable === false) {
        setReadOnlyFsFallback(true);
        setReadOnlyReason(
          isEn
            ? "Bundled or untrusted plugin directory is read-only. You can browse files, Validate, Download ZIP, or Edit with Agent."
            : "该内置或未信任插件目录为只读模式。你仍可浏览源码、执行“校验插件”、“导出 ZIP”或“用智能体编辑”。",
        );
      }
      const manifestEntry = collected.find((e) => !e.isDir && e.path.endsWith("plugin.json"));
      const firstFile = manifestEntry ?? collected.find((e) => !e.isDir);
      if (firstFile) {
        setSelectedPath((current) =>
          collected.some((entry) => entry.path === current && !entry.isDir) ? current : firstFile.path,
        );
      }
    } catch (error) {
      const apiMsg = formatPluginFileError(error, isEn);
      const protectedDir = isProtectedPluginError(error);
      const nativeFs = desktop()?.fs;
      if (rootPath && nativeFs && typeof nativeFs.listTree === "function") {
        const collected: PluginFileTreeEntry[] = [];
        const seen = new Set<string>();
        try {
          const walkDesktop = async (absDir: string, relPrefix: string, depth: number) => {
            if (depth > 8 || collected.length >= PLUGIN_MAX_ARCHIVE_FILES) return;
            const raw = await nativeFs.listTree(absDir);
            const entries = Array.isArray(raw) ? raw : ((raw as { entries?: unknown[] })?.entries ?? []);
            for (const entry of entries) {
              const item = entry as { name?: string; path?: string; isDirectory?: boolean; is_dir?: boolean; sizeBytes?: number; size_bytes?: number };
              const name = item.name || "";
              if (!name) continue;
              const rel = relPrefix ? `${relPrefix}/${name}` : name;
              if (seen.has(rel)) continue;
              seen.add(rel);
              const isDir = Boolean(item.isDirectory ?? item.is_dir);
              collected.push({
                path: rel,
                name,
                isDir,
                sizeBytes: Number(item.sizeBytes ?? item.size_bytes ?? 0),
                depth,
              });
              if (isDir && item.path) {
                await walkDesktop(item.path, rel, depth + 1);
              }
            }
          };
          await walkDesktop(rootPath, "", 0);
          setTreeEntries(collected);
          setReadOnlyFsFallback(true);
          setUseDesktopFsRead(true);
          setReadOnlyReason(
            protectedDir
              ? (isEn
                  ? "This plugin directory is read-only. Showing desktop read-only preview; you can still Validate, Download ZIP, or Edit with Agent."
                  : "该插件目录处于只读受保护状态，当前为桌面只读预览模式。你仍可执行“校验插件”、“导出 ZIP”或“用智能体编辑”。")
              : (isEn
                  ? `Plugin file API unavailable (${apiMsg}). Showing desktop read-only preview; use Validate, Download ZIP, or Edit with Agent.`
                  : `插件文件接口暂不可用（${apiMsg}）。当前为桌面只读预览模式，可直接校验、导出 ZIP 或用智能体编辑。`),
          );
          const manifestEntry = collected.find((e) => !e.isDir && e.path.endsWith("plugin.json"));
          const firstFile = manifestEntry ?? collected.find((e) => !e.isDir);
          if (firstFile) setSelectedPath(firstFile.path);
        } catch (fallbackErr) {
          if (protectedDir) {
            setReadOnlyFsFallback(true);
            setReadOnlyReason(
              isEn
                ? "This plugin directory is protected (read-only). Use Validate, Download ZIP, or Edit with Agent."
                : "该插件目录受保护（只读模式），请使用“校验插件”、“导出 ZIP”或“用智能体编辑”。",
            );
          } else {
            setTreeError(fallbackErr instanceof Error ? fallbackErr.message : apiMsg);
          }
        }
      } else if (protectedDir) {
        setReadOnlyFsFallback(true);
        setReadOnlyReason(
          isEn
            ? "This plugin directory is protected (read-only). Use Validate, Download ZIP, or Edit with Agent."
            : "该插件目录受保护（只读模式），请使用“校验插件”、“导出 ZIP”或“用智能体编辑”。",
        );
      } else {
        setTreeError(apiMsg);
      }
    } finally {
      setTreeLoading(false);
    }
  }, [isEn, workingDirectory]);

  useEffect(() => {
    if (activePluginId && pluginRoot) void loadFileTree(activePluginId, pluginRoot);
  }, [activePluginId, pluginRoot, loadFileTree]);

  // 3. Load selected file content via allowlisted /api/plugins/{plugin_id}/files/content
  const selectedEntry = useMemo(
    () => treeEntries.find((entry) => entry.path === selectedPath && !entry.isDir),
    [treeEntries, selectedPath],
  );
  useEffect(() => {
    if (!activePluginId || !pluginRoot || !selectedPath) return;
    if (selectedEntry && selectedEntry.sizeBytes > EDITOR_TEXT_FILE_LIMIT_BYTES) {
      setFileGuard("tooLarge");
      setFileGuardDetail(
        isEn
          ? "File exceeds the 1 MiB text editor limit."
          : "文件超出 1 MiB 文本编辑上限。",
      );
      setFileError("");
      setFileLoading(false);
      return;
    }
    if (useDesktopFsRead && !desktop()?.fs?.readFile) {
      setFileGuard(null);
      setFileLoading(false);
      setFileError("");
      return;
    }
    if (selectedPath in savedBuffersRef.current) {
      setFileGuard(null);
      setFileLoading(false);
      return;
    }
    let active = true;
    setFileLoading(true);
    setFileError("");
    setFileGuard(null);
    setFileGuardDetail("");
    const loadContent = async (): Promise<{
      content: string;
      etag?: string;
      editable?: boolean;
      blockedReadOnly?: boolean;
    }> => {
      try {
        if (useDesktopFsRead && desktop()?.fs?.readFile) {
          const joined = `${pluginRoot.replace(/[/\\]+$/, "")}/${selectedPath}`;
          const res = await desktop()!.fs.readFile(joined);
          return { content: res.content, editable: false };
        }
        const res = await fetchPluginFilesJson<PluginFileContentResponse>(
          buildPluginFilesUrl(activePluginId, "/content", {
            path: selectedPath,
            workspace_root: workingDirectory || undefined,
          }),
        );
        return {
          content: res.content,
          etag: res.etag || res.content_hash,
          editable: res.editable,
        };
      } catch (error) {
        const isProtected = isProtectedPluginError(error);
        if (isProtected) {
          setReadOnlyFsFallback(true);
          setReadOnlyReason(
            isEn
              ? "This plugin directory is protected (read-only). Use Validate, Download ZIP, or Edit with Agent."
              : "该插件目录受保护（只读模式），请使用“校验插件”、“导出 ZIP”或“用智能体编辑”。",
          );
          if (desktop()?.fs?.readFile) {
            const joined = `${pluginRoot.replace(/[/\\]+$/, "")}/${selectedPath}`;
            const res = await desktop()!.fs.readFile(joined);
            setUseDesktopFsRead(true);
            return { content: res.content, editable: false };
          }
          return { content: "", blockedReadOnly: true };
        }
        throw error;
      }
    };
    void loadContent()
      .then(({ content, etag, editable, blockedReadOnly }) => {
        if (!active) return;
        if (blockedReadOnly) {
          setFileError("");
          setFileLoading(false);
          return;
        }
        if (editable === false) {
          setReadOnlyFsFallback(true);
        }
        if (typeof etag === "string" && etag) {
          fileHashesRef.current[selectedPath] = etag;
        }
        setSavedBuffers((prev) => ({ ...prev, [selectedPath]: content }));
        setDraftBuffers((prev) => (selectedPath in prev ? prev : { ...prev, [selectedPath]: content }));
        setFileLoading(false);
      })
      .catch((error) => {
        if (!active) return;
        if (error instanceof PluginFileApiError && error.status === 415) {
          setFileGuard("binary");
          setFileGuardDetail(formatPluginFileError(error, isEn));
          setFileError("");
        } else if (error instanceof PluginFileApiError && error.status === 413) {
          setFileGuard("tooLarge");
          setFileGuardDetail(formatPluginFileError(error, isEn));
          setFileError("");
        } else {
          setFileGuard(null);
          setFileGuardDetail("");
          setFileError(formatMessage({ id: "plugins.editor.readFileFailed" }) || formatPluginFileError(error, isEn));
        }
        setFileLoading(false);
      });
    return () => { active = false; };
  }, [activePluginId, pluginRoot, selectedPath, selectedEntry, useDesktopFsRead, workingDirectory, isEn, formatMessage]);

  const fileEntries = useMemo(() => treeEntries.filter((entry) => !entry.isDir), [treeEntries]);
  const allExistingPaths = useMemo(() => treeEntries.map((entry) => entry.path), [treeEntries]);
  const totalPackageBytes = useMemo(
    () => fileEntries.reduce((sum, entry) => sum + entry.sizeBytes, 0),
    [fileEntries],
  );

  const dirtyPaths = useMemo(
    () => Object.keys(draftBuffers).filter((path) => (savedBuffers[path] ?? "") !== draftBuffers[path]),
    [draftBuffers, savedBuffers],
  );

  const currentContent = draftBuffers[selectedPath] ?? savedBuffers[selectedPath] ?? "";
  const isCurrentDirty = (savedBuffers[selectedPath] ?? "") !== currentContent;
  const isManifestFile = selectedPath.endsWith("plugin.json");

  const currentSizeCheck = useMemo(() => {
    const prevBytes = new TextEncoder().encode(savedBuffers[selectedPath] ?? "").byteLength;
    return validatePluginContentSize(currentContent, {
      currentFileCount: fileEntries.length,
      currentTotalBytes: totalPackageBytes,
      previousFileBytes: prevBytes,
      isNewFile: false,
    });
  }, [currentContent, savedBuffers, selectedPath, fileEntries.length, totalPackageBytes]);

  const parsedManifest = useMemo(
    () => (isManifestFile ? parseManifestDraft(currentContent) : { draft: null, parseError: "" }),
    [isManifestFile, currentContent],
  );

  const updateCurrentDraft = (nextContent: string) => {
    setDraftBuffers((prev) => ({ ...prev, [selectedPath]: nextContent }));
  };

  const handleDownloadSelectedFile = useCallback(() => {
    if (!selectedPath || fileGuard || !(selectedPath in savedBuffersRef.current || selectedPath in draftBuffers)) return;
    const filename = selectedPath.split("/").pop() || "plugin-file.txt";
    triggerBlobDownload(new Blob([currentContent], { type: "text/plain;charset=utf-8" }), filename);
  }, [selectedPath, fileGuard, draftBuffers, currentContent]);

  const handleDownloadRawFile = useCallback(async () => {
    if (!activePluginId || !selectedPath || downloadingRaw) return;
    setDownloadingRaw(true);
    setActionError("");
    try {
      const url = buildPluginFilesUrl(activePluginId, "/raw", {
        path: selectedPath,
        workspace_root: workingDirectory || undefined,
      });
      const res = await fetchWithTimeout(
        url,
        { headers: authHeaders() },
        { timeoutMs: LONG_HTTP_TIMEOUT_MS },
      );
      if (!res.ok) {
        const rawText = await res.text().catch(() => "");
        const message = errorMessageFromResponseText(rawText, res.statusText || `HTTP ${res.status}`);
        throw new PluginFileApiError(message, res.status);
      }
      const blob = await res.blob();
      const fallbackName = selectedPath.split("/").pop() || "plugin-file";
      const filename = parseContentDispositionFilename(res.headers.get("Content-Disposition"), fallbackName);
      triggerBlobDownload(blob, filename);
    } catch (error) {
      const msg = error instanceof PluginFileApiError && error.status === 413
        ? (isEn
            ? `File exceeds the ${formatByteSize(PLUGIN_MAX_RAW_DOWNLOAD_BYTES)} raw download limit (${error.message}).`
            : `文件超过 ${formatByteSize(PLUGIN_MAX_RAW_DOWNLOAD_BYTES)} 单文件下载上限（${error.message}）。`)
        : formatPluginFileError(error, isEn);
      setActionError(msg);
      pushToast(msg, "error", 5000);
    } finally {
      setDownloadingRaw(false);
    }
  }, [activePluginId, selectedPath, downloadingRaw, workingDirectory, isEn]);

  const exceedsRawDownloadLimit = Boolean(
    selectedEntry && selectedEntry.sizeBytes > PLUGIN_MAX_RAW_DOWNLOAD_BYTES,
  );

  const isSelectedFileDownloadable = Boolean(
    selectedPath && !fileLoading && !fileError && !fileGuard && (selectedPath in savedBuffers || selectedPath in draftBuffers),
  );

  const reloadCurrentFileFromDisk = async () => {
    if (!activePluginId || !selectedPath) return;
    setFileLoading(true);
    setFileError("");
    setFileGuard(null);
    setFileGuardDetail("");
    setSaveConflict(null);
    setActionError("");
    try {
      const res = await fetchPluginFilesJson<PluginFileContentResponse>(
        buildPluginFilesUrl(activePluginId, "/content", {
          path: selectedPath,
          workspace_root: workingDirectory || undefined,
        }),
      );
      const nextEtag = res.etag || res.content_hash;
      if (nextEtag) {
        fileHashesRef.current[selectedPath] = nextEtag;
      }
      setSavedBuffers((prev) => ({ ...prev, [selectedPath]: res.content }));
      setDraftBuffers((prev) => ({ ...prev, [selectedPath]: res.content }));
      pushToast(isEn ? `Reloaded ${selectedPath} from disk.` : `已从磁盘重新加载 ${selectedPath}。`, "info", 3000);
    } catch (error) {
      setFileError(formatPluginFileError(error, isEn));
    } finally {
      setFileLoading(false);
    }
  };

  const handleSaveCurrentFile = async () => {
    if (!activePluginId || !selectedPath || savingFile || readOnlyFsFallback) return;
    if (!currentSizeCheck.ok) {
      setActionError(currentSizeCheck.message || (isEn ? "File exceeds plugin size limits." : "文件超出插件体积限制。"));
      return;
    }
    setSavingFile(true);
    setActionError("");
    setSaveConflict(null);
    try {
      let expectedEtag = fileHashesRef.current[selectedPath];
      if (!expectedEtag) {
        const latest = await fetchPluginFilesJson<PluginFileContentResponse>(
          buildPluginFilesUrl(activePluginId, "/content", {
            path: selectedPath,
            workspace_root: workingDirectory || undefined,
          }),
        );
        expectedEtag = latest.etag || latest.content_hash || "";
        if (expectedEtag) fileHashesRef.current[selectedPath] = expectedEtag;
      }
      const saved = await fetchPluginFilesJson<PluginFileWriteResponse>(
        buildPluginFilesUrl(activePluginId, "/content"),
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            path: selectedPath,
            content: currentContent,
            expected_etag: expectedEtag,
            ...(workingDirectory ? { workspace_root: workingDirectory } : {}),
          }),
        },
        LONG_HTTP_TIMEOUT_MS,
      );
      const nextEtag = saved.etag || saved.content_hash;
      if (nextEtag) {
        fileHashesRef.current[selectedPath] = nextEtag;
      }
      setSavedBuffers((prev) => ({ ...prev, [selectedPath]: currentContent }));
      pushToast(isEn ? `Saved ${selectedPath}` : `已保存 ${selectedPath}`, "success", 3000);
      await loadFileTree(activePluginId, pluginRoot);
    } catch (error) {
      if (error instanceof PluginFileApiError && error.status === 409) {
        setSaveConflict({ path: selectedPath, message: error.message });
        pushToast(
          isEn ? `Save conflict on ${selectedPath}: file changed on disk.` : `${selectedPath} 保存冲突：磁盘文件已被外部修改。`,
          "warning",
          5000,
        );
        return;
      }
      const msg = formatPluginFileError(error, isEn);
      if (isProtectedPluginError(error)) {
        setReadOnlyFsFallback(true);
        setReadOnlyReason(
          isEn
            ? "This plugin directory is protected (read-only). Use Validate, Download ZIP, or Edit with Agent."
            : "该插件目录受保护（只读模式），无法直接写入。请使用“校验插件”、“导出 ZIP”或“用智能体编辑”。",
        );
      }
      setActionError(msg);
      pushToast(msg, "error", 5000);
    } finally {
      setSavingFile(false);
    }
  };

  const handleCreateSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!activePluginId || !createKind || readOnlyFsFallback) return;
    const validation = validatePluginRelativePath(createPathInput, allExistingPaths);
    if (!validation.ok) {
      setCreateError(
        validation.code === "conflict"
          ? formatMessage({ id: "plugins.editor.pathConflict" })
          : formatMessage({ id: "plugins.editor.invalidPath" }),
      );
      return;
    }
    if (createKind === "file") {
      const sizeCheck = validatePluginContentSize("", {
        currentFileCount: fileEntries.length,
        currentTotalBytes: totalPackageBytes,
        isNewFile: true,
      });
      if (!sizeCheck.ok) {
        setCreateError(formatMessage({ id: "plugins.editor.addFileLimit" }));
        return;
      }
    }
    setCreateError("");
    try {
      if (createKind === "folder") {
        await fetchPluginFilesJson<{ created?: boolean }>(
          buildPluginFilesUrl(activePluginId, "/mkdir"),
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              path: validation.normalized,
              ...(workingDirectory ? { workspace_root: workingDirectory } : {}),
            }),
          },
        );
      } else {
        const initialContent = validation.normalized.endsWith(".json")
          ? "{\n}\n"
          : validation.normalized.endsWith("SKILL.md")
            ? "---\nname: new-skill\ndescription: Describe when to use this skill\n---\n\n# Instructions\n"
            : "";
        const created = await fetchPluginFilesJson<PluginFileWriteResponse>(
          buildPluginFilesUrl(activePluginId, "/content"),
          {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              path: validation.normalized,
              content: initialContent,
              expected_etag: "",
              ...(workingDirectory ? { workspace_root: workingDirectory } : {}),
            }),
          },
          LONG_HTTP_TIMEOUT_MS,
        );
        const createdEtag = created.etag || created.content_hash;
        if (createdEtag) {
          fileHashesRef.current[validation.normalized] = createdEtag;
        }
        setSavedBuffers((prev) => ({ ...prev, [validation.normalized]: initialContent }));
        setDraftBuffers((prev) => ({ ...prev, [validation.normalized]: initialContent }));
        setSelectedPath(validation.normalized);
        setViewMode(validation.normalized.endsWith("plugin.json") ? "manifest" : "code");
      }
      setCreateKind(null);
      setCreatePathInput("");
      await loadFileTree(activePluginId, pluginRoot);
      pushToast(
        isEn ? `Created ${validation.normalized}` : `已创建 ${validation.normalized}`,
        "success",
        3000,
      );
    } catch (error) {
      if (isProtectedPluginError(error)) {
        setReadOnlyFsFallback(true);
      }
      setCreateError(formatPluginFileError(error, isEn));
    }
  };

  const handleRenameSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!activePluginId || !renamingPath || readOnlyFsFallback) return;
    const otherPaths = allExistingPaths.filter((p) => p !== renamingPath);
    const validation = validatePluginRelativePath(renameInput, otherPaths);
    if (!validation.ok) {
      setRenameError(
        validation.code === "conflict"
          ? formatMessage({ id: "plugins.editor.pathConflict" })
          : formatMessage({ id: "plugins.editor.invalidPath" }),
      );
      return;
    }
    setRenameError("");
    try {
      await fetchPluginFilesJson<{ from_path?: string; to_path?: string }>(
        buildPluginFilesUrl(activePluginId, "/rename"),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            from_path: renamingPath,
            to_path: validation.normalized,
            ...(workingDirectory ? { workspace_root: workingDirectory } : {}),
          }),
        },
      );
      const nextHashes: Record<string, string> = {};
      for (const [key, hash] of Object.entries(fileHashesRef.current)) {
        nextHashes[remapPathKey(key, renamingPath, validation.normalized)] = hash;
      }
      fileHashesRef.current = nextHashes;
      setSavedBuffers((prev) => {
        const next: Record<string, string> = {};
        for (const [key, val] of Object.entries(prev)) {
          next[remapPathKey(key, renamingPath, validation.normalized)] = val;
        }
        return next;
      });
      setDraftBuffers((prev) => {
        const next: Record<string, string> = {};
        for (const [key, val] of Object.entries(prev)) {
          next[remapPathKey(key, renamingPath, validation.normalized)] = val;
        }
        return next;
      });
      if (matchesPathOrChild(selectedPath, renamingPath)) {
        setSelectedPath(remapPathKey(selectedPath, renamingPath, validation.normalized));
      }
      setRenamingPath(null);
      setRenameInput("");
      await loadFileTree(activePluginId, pluginRoot);
      pushToast(isEn ? `Renamed to ${validation.normalized}` : `已重命名为 ${validation.normalized}`, "success", 3000);
    } catch (error) {
      if (isProtectedPluginError(error)) {
        setReadOnlyFsFallback(true);
      }
      setRenameError(formatMessage({ id: "plugins.editor.renameFailed" }));
    }
  };

  const handleDeleteEntry = async (entry: PluginFileTreeEntry) => {
    if (!activePluginId || readOnlyFsFallback) return;
    const confirmed = await showConfirm({
      title: isEn ? `Delete "${entry.path}"?` : `删除 “${entry.path}”？`,
      message: isEn
        ? "This permanently removes the file or directory from the plugin folder."
        : "此操作将从插件目录中永久删除该文件或文件夹。",
      confirmLabel: tr("删除"),
      danger: true,
    });
    if (!confirmed) return;
    try {
      await fetchPluginFilesJson<{ deleted?: boolean }>(
        buildPluginFilesUrl(activePluginId, "", {
          path: entry.path,
          workspace_root: workingDirectory || undefined,
        }),
        { method: "DELETE" },
      );
      for (const key of Object.keys(fileHashesRef.current)) {
        if (matchesPathOrChild(key, entry.path)) delete fileHashesRef.current[key];
      }
      setSavedBuffers((prev) => {
        const next: Record<string, string> = {};
        for (const [key, val] of Object.entries(prev)) {
          if (!matchesPathOrChild(key, entry.path)) next[key] = val;
        }
        return next;
      });
      setDraftBuffers((prev) => {
        const next: Record<string, string> = {};
        for (const [key, val] of Object.entries(prev)) {
          if (!matchesPathOrChild(key, entry.path)) next[key] = val;
        }
        return next;
      });
      if (saveConflict && matchesPathOrChild(saveConflict.path, entry.path)) {
        setSaveConflict(null);
      }
      if (matchesPathOrChild(selectedPath, entry.path)) setSelectedPath("");
      await loadFileTree(activePluginId, pluginRoot);
      pushToast(isEn ? `Deleted ${entry.path}` : `已删除 ${entry.path}`, "success", 3000);
    } catch (error) {
      if (isProtectedPluginError(error)) {
        setReadOnlyFsFallback(true);
      }
      pushToast(formatPluginFileError(error, isEn), "error", 5000);
    }
  };

  const handleValidatePlugin = async () => {
    if (!pluginRoot || validating) return;
    setValidating(true);
    setActionError("");
    try {
      const response = await fetchWithTimeout(
        new URL("/api/plugins/validate", apiBase()),
        {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ source_path: pluginRoot }),
        },
        { timeoutMs: LONG_HTTP_TIMEOUT_MS },
      );
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      }
      const data = (await response.json()) as PluginValidationResult;
      setValidationResult({
        ok: Boolean(data.ok),
        plugin: data.plugin,
        warnings: Array.isArray(data.warnings) ? data.warnings : [],
        errors: Array.isArray(data.errors) ? data.errors : [],
        excluded: Array.isArray(data.excluded) ? data.excluded : [],
      });
      pushToast(
        data.ok
          ? (isEn ? "Plugin validation passed." : "插件校验通过。")
          : (isEn ? "Plugin validation found issues." : "插件校验发现问题，请查看详情。"),
        data.ok ? "success" : "warning",
        4000,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setActionError(msg);
      pushToast(msg, "error", 5000);
    } finally {
      setValidating(false);
    }
  };

  const handlePackagePlugin = async () => {
    if (!pluginRoot || packaging) return;
    setPackaging(true);
    setActionError("");
    try {
      const response = await fetchWithTimeout(
        new URL("/api/plugins/package", apiBase()),
        {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ source_path: pluginRoot }),
        },
        { timeoutMs: LONG_HTTP_TIMEOUT_MS },
      );
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      }
      const data = (await response.json()) as PluginPackageResult;
      setPackageResult(data);
      if (data.validation) setValidationResult(data.validation);
      pushToast(
        data.package?.name
          ? (isEn ? `Exported ZIP: ${data.package.name}` : `已导出插件包：${data.package.name}`)
          : (isEn ? "Plugin ZIP package exported." : "插件 ZIP 已导出。"),
        "success",
        5000,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setActionError(msg);
      pushToast(msg, "error", 5000);
    } finally {
      setPackaging(false);
    }
  };

  // Discard consent belongs to the exact buffers and workspace that opened it.
  const pendingExit = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => {
    pendingExit.current?.abort();
    pendingExit.current = null;
  }, [target.pluginId, target.pluginPath, workingDirectory, draftBuffers, savedBuffers]);

  const leaveEditor = async (handoff: boolean) => {
    if (pendingExit.current || savingFile) return;
    if (dirtyPaths.length) {
      const controller = new AbortController();
      pendingExit.current = controller;
      const { signal } = controller;
      const prompt = {
        title: formatMessage({ id: "settings.unsavedChanges.discardTitle" }),
        message: formatMessage({ id: "settings.unsavedChanges.discardDescription" }),
        confirmLabel: formatMessage({ id: "settings.unsavedChanges.discard" }),
        cancelLabel: formatMessage({ id: "settings.unsavedChanges.keepEditing" }),
        danger: true,
      };
      try {
        const discard = await showConfirm({
          ...prompt,
          resolveOptions: () => signal.aborted ? null : prompt,
          subscribe: listener => {
            signal.addEventListener("abort", listener);
            return () => signal.removeEventListener("abort", listener);
          },
        });
        if (!discard || signal.aborted) return;
      } finally {
        if (pendingExit.current === controller) pendingExit.current = null;
      }
    }
    if (handoff) prepareAgentDraft();
    if (onClose) onClose();
    else closePluginEditor();
  };

  const prepareAgentDraft = () => {
    const pluginLabel = plugin?.displayName || plugin?.name || target.pluginId;
    const prompt = [
      isEn
        ? `Please help me edit and improve the local MiniCode plugin "${pluginLabel}".`
        : `请协助我编辑并完善本地 MiniCode 插件 “${pluginLabel}”。`,
      pluginRoot ? `${isEn ? "Plugin directory" : "插件目录"}: ${pluginRoot}` : "",
      selectedPath ? `${isEn ? "Focused file" : "当前选中文件"}: ${selectedPath}` : "",
      validationResult && !validationResult.ok && validationResult.errors.length > 0
        ? `${isEn ? "Validation errors" : "待修复校验错误"}:\n- ${validationResult.errors.join("\n- ")}`
        : "",
    ].filter(Boolean).join("\n");
    const store = useAppStore.getState();
    store.setDraft(store.draft ? `${store.draft}\n${prompt}` : prompt);
    if (store.settingsOpen) store.toggleSettings();
    if (store.skillsMarketplaceOpen) useAppStore.setState({ skillsMarketplaceOpen: false });
    pushToast(
      isEn ? "Prepared plugin edit context in Composer." : "已将插件编辑上下文填入输入框。",
      "success",
      3500,
    );
  };

  const pluginDisplayName = plugin?.displayName || plugin?.name || target.pluginName || target.pluginId;

  return (
    <section
      className="mc-plugin-editor-page"
      role="region"
      aria-label={formatMessage({ id: "plugins.editor.editingTitle" }, { pluginName: pluginDisplayName })}
      data-testid="plugin-editor-page"
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          void handleSaveCurrentFile();
        }
      }}
    >
      <header className="mc-plugin-editor-header">
        <div className="mc-plugin-editor-breadcrumb">
          <button type="button" className="mc-plugin-editor-btn" disabled={savingFile} onClick={() => { void leaveEditor(false); }} aria-label={tr("返回")}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>{tr("插件")}</span>
          </button>
          <span>/</span>
          <strong>{pluginDisplayName}</strong>
          <span>/</span>
          <span>{target.mode === "manage" ? (isEn ? "Manage" : "管理") : formatMessage({ id: "plugins.editor.breadcrumb.edit" })}</span>
          {dirtyPaths.length > 0 && (
            <span className="mc-plugin-editor-dirty-pill">
              {isEn ? `${dirtyPaths.length} unsaved` : `${dirtyPaths.length} 处未保存`}
            </span>
          )}
        </div>
        <div className="mc-plugin-editor-actions">
          <button type="button" className="mc-plugin-editor-btn" disabled={!pluginRoot || validating} onClick={() => { void handleValidatePlugin(); }}>
            {validating ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : <Check size={13} aria-hidden="true" />}
            <span>{isEn ? "Validate" : "校验插件"}</span>
          </button>
          <button type="button" className="mc-plugin-editor-btn" disabled={!pluginRoot || packaging} title={formatMessage({ id: "plugins.editor.downloadZip" })} onClick={() => { void handlePackagePlugin(); }}>
            {packaging ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : <Download size={13} aria-hidden="true" />}
            <span>{isEn ? formatMessage({ id: "plugins.editor.downloadZip" }) : "导出 ZIP"}</span>
          </button>
          <button type="button" className="mc-plugin-editor-btn" disabled={savingFile} onClick={() => { void leaveEditor(true); }}>
            <Sparkles size={13} aria-hidden="true" />
            <span>{isEn ? "Edit with Agent" : "用智能体编辑"}</span>
          </button>
          <button
            type="button"
            className="mc-plugin-editor-btn"
            data-primary="true"
            disabled={!isCurrentDirty || savingFile || readOnlyFsFallback || !currentSizeCheck.ok}
            onClick={() => { void handleSaveCurrentFile(); }}
          >
            {savingFile ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : <Save size={13} aria-hidden="true" />}
            <span>{tr("保存")}</span>
          </button>
          <button type="button" className="mc-icon-btn" aria-label={tr("关闭")} disabled={savingFile} onClick={() => { void leaveEditor(false); }}>
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </header>

      {loadingPlugin ? (
        <div className="mc-plugin-editor-surface">
          <p role="status">{formatMessage({ id: "plugins.editor.loadingTitle" })}</p>
        </div>
      ) : pluginLoadError && !pluginRoot ? (
        <div className="mc-plugin-editor-surface">
          <div className="mc-plugin-editor-banner" data-tone="error" role="alert">
            <strong>{formatMessage({ id: "plugins.editor.failed" })}</strong>
            <span>{pluginLoadError}</span>
          </div>
        </div>
      ) : (
        <div className="mc-plugin-editor-body">
          <aside className="mc-plugin-editor-sidebar" aria-label={formatMessage({ id: "plugins.editor.skillFiles" })}>
            <div className="mc-plugin-editor-tree-toolbar">
              <span>{`${formatMessage({ id: "plugins.editor.skillFiles" })} (${fileEntries.length}/${PLUGIN_MAX_ARCHIVE_FILES})`}</span>
              <div className="mc-plugin-editor-tree-toolbar-actions">
                <button
                  type="button"
                  className="mc-icon-btn"
                  aria-label={isEn ? formatMessage({ id: "plugins.editor.addFile" }) : "新建文件"}
                  title={formatMessage({ id: "plugins.editor.addFile" })}
                  disabled={readOnlyFsFallback}
                  onClick={() => { setCreateKind("file"); setCreatePathInput(""); setCreateError(""); }}
                >
                  <FilePlus2 size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="mc-icon-btn"
                  aria-label={isEn ? formatMessage({ id: "plugins.editor.newFolder" }) : "新建文件夹"}
                  title={formatMessage({ id: "plugins.editor.newFolder" })}
                  disabled={readOnlyFsFallback}
                  onClick={() => { setCreateKind("folder"); setCreatePathInput(""); setCreateError(""); }}
                >
                  <FolderPlus size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="mc-icon-btn"
                  aria-label={tr("刷新")}
                  disabled={treeLoading}
                  onClick={() => { void loadFileTree(activePluginId, pluginRoot); }}
                >
                  <RefreshCw size={13} className={treeLoading ? "animate-spin" : undefined} aria-hidden="true" />
                </button>
              </div>
            </div>

            {createKind && !readOnlyFsFallback && (
              <form
                className="mc-plugin-editor-inline-form"
                onSubmit={(event) => { void handleCreateSubmit(event); }}
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setCreateKind(null);
                  setCreateError("");
                }}
              >
                <input
                  type="text"
                  autoFocus
                  aria-label={createKind === "file"
                    ? (isEn ? formatMessage({ id: "plugins.editor.filePath" }) : "新文件相对路径")
                    : (isEn ? formatMessage({ id: "plugins.editor.folderPath" }) : "新文件夹相对路径")}
                  placeholder={createKind === "file" ? formatMessage({ id: "plugins.editor.pathPlaceholder" }) : "scripts"}
                  value={createPathInput}
                  onChange={(event) => { setCreatePathInput(event.target.value); setCreateError(""); }}
                />
                {createError && <p className="mc-plugin-editor-inline-error" role="alert">{createError}</p>}
                <div className="mc-plugin-editor-actions">
                  <button type="submit" className="mc-plugin-editor-btn" data-primary="true">{formatMessage({ id: "plugins.editor.createFolder" })}</button>
                  <button type="button" className="mc-plugin-editor-btn" onClick={() => setCreateKind(null)}>{formatMessage({ id: "plugins.editor.cancelFileChange" })}</button>
                </div>
              </form>
            )}

            {renamingPath && !readOnlyFsFallback && (
              <form
                className="mc-plugin-editor-inline-form"
                onSubmit={(event) => { void handleRenameSubmit(event); }}
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setRenamingPath(null);
                  setRenameError("");
                }}
              >
                <input
                  type="text"
                  autoFocus
                  aria-label={isEn ? formatMessage({ id: "plugins.editor.fileMenu.rename" }) : "重命名路径"}
                  value={renameInput}
                  onChange={(event) => { setRenameInput(event.target.value); setRenameError(""); }}
                />
                {renameError && <p className="mc-plugin-editor-inline-error" role="alert">{renameError}</p>}
                <div className="mc-plugin-editor-actions">
                  <button type="submit" className="mc-plugin-editor-btn" data-primary="true">{formatMessage({ id: "plugins.editor.fileMenu.rename" })}</button>
                  <button type="button" className="mc-plugin-editor-btn" onClick={() => setRenamingPath(null)}>{formatMessage({ id: "plugins.editor.cancelFileChange" })}</button>
                </div>
              </form>
            )}

            <div className="mc-plugin-editor-tree" role="tree">
              {treeLoading && treeEntries.length === 0 ? (
                <p role="status">{formatMessage({ id: "plugins.editor.loading" })}</p>
              ) : treeEntries.length === 0 ? (
                <p>{formatMessage({ id: "plugins.editor.empty" })}</p>
              ) : (
                treeEntries.map((entry) => {
                  const dirty = !entry.isDir && dirtyPaths.includes(entry.path);
                  return (
                    <div
                      key={entry.path}
                      className="mc-plugin-tree-row"
                      data-active={selectedPath === entry.path ? "true" : "false"}
                      style={{ paddingLeft: `${8 + entry.depth * 14}px` }}
                      role="treeitem"
                      aria-selected={selectedPath === entry.path}
                    >
                      <button
                        type="button"
                        className="mc-plugin-tree-select"
                        onClick={() => {
                          if (entry.isDir) return;
                          setSelectedPath(entry.path);
                          if (!entry.path.endsWith("plugin.json")) setViewMode("code");
                        }}
                      >
                        {entry.isDir ? (
                          <FolderOpen size={13} aria-hidden="true" />
                        ) : (
                          <FileText size={13} aria-hidden="true" />
                        )}
                        <span title={entry.path}>{entry.name}</span>
                        {dirty && <span className="mc-plugin-tree-dirty-dot" aria-label={formatMessage({ id: "plugins.editor.modified" })} />}
                      </button>
                      {!readOnlyFsFallback && (
                        <span className="mc-plugin-tree-row-actions">
                          <button
                            type="button"
                            className="mc-icon-btn"
                            aria-label={`${formatMessage({ id: "plugins.editor.fileMenu.rename" })} ${entry.path}`}
                            onClick={() => { setRenamingPath(entry.path); setRenameInput(entry.path); setRenameError(""); }}
                          >
                            <Pencil size={12} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="mc-icon-btn"
                            aria-label={`${formatMessage({ id: "plugins.editor.fileMenu.delete" })} ${entry.path}`}
                            onClick={() => { void handleDeleteEntry(entry); }}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                          </button>
                        </span>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </aside>

          <main className="mc-plugin-editor-main">
            <div className="mc-plugin-editor-tabs">
              <div className="mc-plugin-editor-tab-group" role="tablist" aria-label={formatMessage({ id: "plugins.editor.tabs.label" })}>
                {isManifestFile && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={viewMode === "manifest"}
                    className="mc-plugin-editor-tab"
                    onClick={() => setViewMode("manifest")}
                  >
                    {formatMessage({ id: "plugins.editor.tabs.details" })}
                  </button>
                )}
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === "code" || !isManifestFile}
                  className="mc-plugin-editor-tab"
                  onClick={() => setViewMode("code")}
                >
                  {formatMessage({ id: "plugins.editor.tabs.files" })}
                </button>
              </div>
              <div className="mc-plugin-editor-tab-actions">
                <code>{selectedPath || "—"}</code>
                {isSelectedFileDownloadable && (
                  <button
                    type="button"
                    className="mc-plugin-editor-btn"
                    data-testid="plugin-download-file-btn"
                    onClick={handleDownloadSelectedFile}
                  >
                    <Download size={13} aria-hidden="true" />
                    <span>{formatMessage({ id: "plugins.editor.downloadFile" })}</span>
                  </button>
                )}
              </div>
            </div>

            <div className="mc-plugin-editor-surface">
              {readOnlyFsFallback && (
                <div className="mc-plugin-editor-banner" data-tone="info" data-testid="plugin-readonly-banner" role="status">
                  <strong>
                    {isEn ? "Read-only protected plugin directory" : "受保护只读插件目录"}
                  </strong>
                  <span>
                    {readOnlyReason || (isEn
                      ? "Direct writes are disabled for this directory. Use Validate, Download ZIP, or Edit with Agent."
                      : "当前目录不支持直接写回，可使用“校验插件”、“导出 ZIP”或“用智能体编辑”。")}
                  </span>
                </div>
              )}
              {saveConflict && (
                <div className="mc-plugin-editor-banner" data-tone="error" data-testid="plugin-save-conflict" role="alert">
                  <strong>
                    {isEn ? `Save conflict on ${saveConflict.path}` : `${saveConflict.path} 存在写入冲突`}
                  </strong>
                  <span>{saveConflict.message}</span>
                  <div>
                    <button
                      type="button"
                      className="mc-plugin-editor-btn"
                      data-testid="plugin-conflict-reload"
                      onClick={() => { void reloadCurrentFileFromDisk(); }}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      <span>{isEn ? "Reload disk version" : "重新加载磁盘版本"}</span>
                    </button>
                  </div>
                </div>
              )}
              {treeError && (
                <div className="mc-plugin-editor-banner" data-tone="error" role="alert">
                  <span>{treeError}</span>
                  <div>
                    <button
                      type="button"
                      className="mc-plugin-editor-btn"
                      onClick={() => { void loadFileTree(activePluginId, pluginRoot); }}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      <span>{formatMessage({ id: "plugins.editor.retry" })}</span>
                    </button>
                  </div>
                </div>
              )}
              {actionError && (
                <div className="mc-plugin-editor-banner" data-tone="error" role="alert">
                  <span>{actionError}</span>
                </div>
              )}
              {!currentSizeCheck.ok && (
                <div className="mc-plugin-editor-banner" data-tone="error" role="alert">
                  <span>{currentSizeCheck.message}</span>
                </div>
              )}

              {validationResult && (
                <div
                  className="mc-plugin-editor-banner"
                  data-tone={validationResult.ok ? "success" : "error"}
                  data-testid="plugin-validation-report"
                  role="status"
                >
                  <strong>
                    {validationResult.ok
                      ? (isEn ? "Plugin validation passed" : "插件校验通过")
                      : (isEn ? "Plugin validation failed" : "插件校验未通过")}
                    {validationResult.plugin
                      ? ` · ${validationResult.plugin.file_count ?? 0} ${isEn ? "files" : "个文件"} · ${formatByteSize(validationResult.plugin.total_bytes ?? 0)}`
                      : ""}
                  </strong>
                  {validationResult.errors.length > 0 && (
                    <ul>
                      {validationResult.errors.map((err, i) => <li key={`e:${i}`}>{err}</li>)}
                    </ul>
                  )}
                  {validationResult.warnings.length > 0 && (
                    <ul>
                      {validationResult.warnings.map((warn, i) => <li key={`w:${i}`}>{warn}</li>)}
                    </ul>
                  )}
                </div>
              )}

              {packageResult?.package && (
                <div className="mc-plugin-editor-banner" data-tone="success" data-testid="plugin-package-report" role="status">
                  <strong>
                    {isEn ? `ZIP Package ready: ${packageResult.package.name}` : `插件 ZIP 已打包：${packageResult.package.name}`}
                  </strong>
                  <code>{packageResult.package.path}</code>
                  <span>
                    {packageResult.package.file_count} {isEn ? "files" : "个文件"} · {formatByteSize(packageResult.package.total_bytes)}
                  </span>
                  {isDesktop() && (
                    <div>
                      <button type="button" className="mc-plugin-editor-btn" onClick={() => { void revealPath(packageResult.package!.path); }}>
                        <Folder size={13} aria-hidden="true" />
                        <span>{isEn ? "Reveal in file manager" : "在文件管理器中显示"}</span>
                      </button>
                    </div>
                  )}
                </div>
              )}

              {fileLoading ? (
                <p role="status">{formatMessage({ id: "plugins.editor.loading" })}</p>
              ) : fileGuard === "binary" ? (
                <div className="mc-plugin-editor-guard" data-testid="plugin-binary-file-state" role="status">
                  <strong>{formatMessage({ id: "plugins.editor.binaryFile" })}</strong>
                  {fileGuardDetail && <span>{fileGuardDetail}</span>}
                  <code>{selectedPath}</code>
                  <div className="mc-plugin-editor-actions">
                    <button
                      type="button"
                      className="mc-plugin-editor-btn"
                      data-testid="plugin-download-raw-file-btn"
                      disabled={!activePluginId || !selectedPath || downloadingRaw || exceedsRawDownloadLimit}
                      title={exceedsRawDownloadLimit
                        ? (isEn
                            ? `Exceeds ${formatByteSize(PLUGIN_MAX_RAW_DOWNLOAD_BYTES)} raw download limit`
                            : `超过 ${formatByteSize(PLUGIN_MAX_RAW_DOWNLOAD_BYTES)} 单文件下载上限`)
                        : formatMessage({ id: "plugins.editor.downloadFile" })}
                      onClick={() => { void handleDownloadRawFile(); }}
                    >
                      {downloadingRaw ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : <Download size={13} aria-hidden="true" />}
                      <span>{formatMessage({ id: "plugins.editor.downloadFile" })}</span>
                    </button>
                    <button
                      type="button"
                      className="mc-plugin-editor-btn"
                      disabled={!pluginRoot || packaging}
                      title={formatMessage({ id: "plugins.editor.downloadZip" })}
                      onClick={() => { void handlePackagePlugin(); }}
                    >
                      <Download size={13} aria-hidden="true" />
                      <span>{isEn ? formatMessage({ id: "plugins.editor.downloadZip" }) : "导出 ZIP"}</span>
                    </button>
                  </div>
                </div>
              ) : fileGuard === "tooLarge" ? (
                <div className="mc-plugin-editor-guard" data-testid="plugin-file-too-large-state" role="status">
                  <strong>{formatMessage({ id: "plugins.editor.fileTooLarge" }, { limit: formatByteSize(EDITOR_TEXT_FILE_LIMIT_BYTES) })}</strong>
                  {fileGuardDetail && <span>{fileGuardDetail}</span>}
                  <code>{selectedPath}{selectedEntry ? ` · ${formatByteSize(selectedEntry.sizeBytes)}` : ""}</code>
                  <div className="mc-plugin-editor-actions">
                    <button
                      type="button"
                      className="mc-plugin-editor-btn"
                      data-testid="plugin-download-raw-file-btn"
                      disabled={!activePluginId || !selectedPath || downloadingRaw || exceedsRawDownloadLimit}
                      title={exceedsRawDownloadLimit
                        ? (isEn
                            ? `Exceeds ${formatByteSize(PLUGIN_MAX_RAW_DOWNLOAD_BYTES)} raw download limit`
                            : `超过 ${formatByteSize(PLUGIN_MAX_RAW_DOWNLOAD_BYTES)} 单文件下载上限`)
                        : formatMessage({ id: "plugins.editor.downloadFile" })}
                      onClick={() => { void handleDownloadRawFile(); }}
                    >
                      {downloadingRaw ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : <Download size={13} aria-hidden="true" />}
                      <span>{formatMessage({ id: "plugins.editor.downloadFile" })}</span>
                    </button>
                    <button
                      type="button"
                      className="mc-plugin-editor-btn"
                      disabled={!pluginRoot || packaging}
                      title={formatMessage({ id: "plugins.editor.downloadZip" })}
                      onClick={() => { void handlePackagePlugin(); }}
                    >
                      <Download size={13} aria-hidden="true" />
                      <span>{isEn ? formatMessage({ id: "plugins.editor.downloadZip" }) : "导出 ZIP"}</span>
                    </button>
                  </div>
                </div>
              ) : fileError ? (
                <div className="mc-plugin-editor-banner" data-tone="error" role="alert">
                  <span>{fileError}</span>
                  <div>
                    <button
                      type="button"
                      className="mc-plugin-editor-btn"
                      onClick={() => { void reloadCurrentFileFromDisk(); }}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      <span>{formatMessage({ id: "plugins.editor.retry" })}</span>
                    </button>
                  </div>
                </div>
              ) : isManifestFile && viewMode === "manifest" && parsedManifest.draft ? (
                <div className="mc-plugin-manifest-grid" data-testid="plugin-manifest-form">
                  {(
                    [
                      ["name", isEn ? "Plugin ID / Name" : "插件名称", false],
                      ["version", isEn ? "Version" : "版本号", false],
                      ["displayName", isEn ? "Display Name" : "展示名称", false],
                      ["developerName", isEn ? "Developer" : "开发者", false],
                      ["category", isEn ? "Category" : "分类", false],
                      ["websiteUrl", isEn ? "Website URL" : "主页链接", false],
                      ["privacyPolicyUrl", isEn ? "Privacy Policy URL" : "隐私政策链接", false],
                      ["termsOfServiceUrl", isEn ? "Terms of Service URL" : "服务条款链接", false],
                    ] as const
                  ).map(([field, label]) => (
                    <label key={field} className="mc-plugin-manifest-field">
                      <span>{label}</span>
                      <input
                        type="text"
                        disabled={readOnlyFsFallback}
                        value={parsedManifest.draft![field]}
                        onChange={(event) => {
                          const updated = { ...parsedManifest.draft!, [field]: event.target.value };
                          updateCurrentDraft(serializeManifestDraft(updated));
                        }}
                      />
                    </label>
                  ))}
                  <label className="mc-plugin-manifest-field" data-wide="true">
                    <span>{isEn ? "Short description" : "简要描述"}</span>
                    <input
                      type="text"
                      disabled={readOnlyFsFallback}
                      value={parsedManifest.draft.shortDescription || parsedManifest.draft.description}
                      onChange={(event) => {
                        const updated = {
                          ...parsedManifest.draft!,
                          description: event.target.value,
                          shortDescription: event.target.value,
                        };
                        updateCurrentDraft(serializeManifestDraft(updated));
                      }}
                    />
                  </label>
                  <label className="mc-plugin-manifest-field" data-wide="true">
                    <span>{isEn ? "Long description" : "详细说明"}</span>
                    <textarea
                      disabled={readOnlyFsFallback}
                      value={parsedManifest.draft.longDescription}
                      onChange={(event) => {
                        const updated = { ...parsedManifest.draft!, longDescription: event.target.value };
                        updateCurrentDraft(serializeManifestDraft(updated));
                      }}
                    />
                  </label>
                  <label className="mc-plugin-manifest-field" data-wide="true">
                    <span>{isEn ? "Starter prompts (one per line)" : "默认引导提示词（每行一条）"}</span>
                    <textarea
                      disabled={readOnlyFsFallback}
                      value={parsedManifest.draft.defaultPromptText}
                      onChange={(event) => {
                        const updated = { ...parsedManifest.draft!, defaultPromptText: event.target.value };
                        updateCurrentDraft(serializeManifestDraft(updated));
                      }}
                    />
                  </label>
                </div>
              ) : (
                <>
                  {isManifestFile && parsedManifest.parseError && (
                    <div className="mc-plugin-editor-banner" data-tone="error" role="alert">
                      <span>{isEn ? `Invalid plugin.json: ${parsedManifest.parseError}` : `plugin.json 语法错误：${parsedManifest.parseError}`}</span>
                    </div>
                  )}
                  <textarea
                    className="mc-plugin-editor-code"
                    aria-label={isEn ? "Plugin file source editor" : "插件文件源码编辑器"}
                    readOnly={readOnlyFsFallback}
                    value={currentContent}
                    onChange={(event) => updateCurrentDraft(event.target.value)}
                  />
                </>
              )}
            </div>
          </main>
        </div>
      )}

      <footer className="mc-plugin-editor-footer">
        <span>{pluginRoot || "—"}</span>
        <span>
          {formatByteSize(currentSizeCheck.bytes)} / {formatByteSize(PLUGIN_MAX_FILE_BYTES)} · {isEn ? "Total" : "总计"} {formatByteSize(totalPackageBytes)}
        </span>
      </footer>
    </section>
  );
}

export default PluginEditorPage;
