import { useEffect, useState } from "react";
import { desktop, getDesktopPreferences, isDesktop } from "../desktop/runtime";
import { useAppStore } from "../stores";
import { currentSettingsHost, settingsRequest } from "../protocol/settings-host";
import type { McpAppReceipt } from "../protocol/mcp-app-types";
import { mountAndOpenMcpAppPanel, openMcpFileViewer } from "../chat/mcp-apps/app-surfaces";
import {
  emptyPluginViewerCatalog,
  enqueueSerializedPreferenceWrite,
  fileViewerBasename,
  matchViewerExtension,
  MCP_DEEP_LINK_SERVER_PREFIX,
  preferredViewerStorageKey,
  pluginViewerIdentity,
  pluginViewerIcon,
  BUILT_IN_VIEWER_SELECTION,
  type PluginFileViewer,
  type PluginUrlViewerServer,
  type PluginViewerCatalog,
  type PreferredUrlViewersMap,
  type PreferredViewersMap,
} from "./plugin-viewer-preferences";
import { normalizeWorkspaceRoot } from "./workspace-path";

const WEB_VIEWERS_KEY = "minicode:preferredViewers";
const WEB_URL_VIEWERS_KEY = "minicode:preferredUrlViewers";

interface ViewerPreferencesSnapshot {
  preferredViewers: PreferredViewersMap;
  preferredUrlViewers: PreferredUrlViewersMap;
  loaded: boolean;
}

const queueOwner = {
  pendingFiles: new Map<string, { selection: string }>(),
  fileRevision: 0,
};
const listeners = new Set<() => void>();
// File links can open without a mounted settings hook to refresh the catalog.
const registryVersion = () => useAppStore.getState().runtimeCapabilities?.mcp_registry_version ?? 0;
const catalogCache = new Map<string, { version: number; catalog: PluginViewerCatalog }>();
const catalogFetchSeq = new Map<string, number>();
let catalogClearEpoch = 0;

function catalogCacheKey(hostId: string, workspaceRoot?: string | null): string {
  return `${hostId}::${normalizeWorkspaceRoot(workspaceRoot)}`;
}

function generateViewerResourceId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function notifyListeners() {
  for (const listener of listeners) listener();
}

function readWebStringMap(storageKey: string, prefixFilter?: string): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof k !== "string" || !k.trim() || typeof v !== "string" || !v.trim()) continue;
      if (prefixFilter && (!k.startsWith(prefixFilter) || k.length <= prefixFilter.length)) continue;
      out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeWebStringMap(storageKey: string, value: Record<string, string>) {
  // Preserve the source write contract: callers must observe quota/private-mode
  // failures so the settings row can retain its attempted value and expose its
  // existing error/retry path. Swallowing this exception reports a write as
  // successful even though the next authoritative read still returns the old
  // preference.
  window.localStorage.setItem(storageKey, JSON.stringify(value));
}

function sanitizeMap(value: unknown, prefixFilter?: string): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof k !== "string" || !k.trim() || typeof v !== "string" || !v.trim()) continue;
    if (prefixFilter && (!k.startsWith(prefixFilter) || k.length <= prefixFilter.length)) continue;
    out[k] = v;
  }
  return out;
}

export async function readPluginViewerPreferences(): Promise<{
  preferredViewers: PreferredViewersMap;
  preferredUrlViewers: PreferredUrlViewersMap;
}> {
  if (isDesktop()) {
    const prefs = await getDesktopPreferences();
    return {
      preferredViewers: sanitizeMap(prefs.preferredViewers),
      preferredUrlViewers: sanitizeMap(prefs.preferredUrlViewers, MCP_DEEP_LINK_SERVER_PREFIX),
    };
  }
  const preferredViewers = readWebStringMap(WEB_VIEWERS_KEY);
  const preferredUrlViewers = readWebStringMap(WEB_URL_VIEWERS_KEY, MCP_DEEP_LINK_SERVER_PREFIX);
  return { preferredViewers, preferredUrlViewers };
}

// AwDt.p reads Zoa6.B at selection time. The opener sees pending choices,
// while the next queued write must merge only with committed preferences.
export async function readFileViewerPreferencesForOpen() {
  let revision: number;
  let preferredViewers: PreferredViewersMap;
  do {
    revision = queueOwner.fileRevision;
    ({ preferredViewers } = await readPluginViewerPreferences());
  } while (revision !== queueOwner.fileRevision);
  for (const [key, intent] of queueOwner.pendingFiles) preferredViewers[key] = intent.selection;
  return { preferredViewers, isCurrent: () => revision === queueOwner.fileRevision };
}

export async function savePreferredFileViewer(
  hostId: string,
  extension: string,
  selection: string,
): Promise<PreferredViewersMap> {
  const entryKey = preferredViewerStorageKey(hostId, extension);
  const intent = { selection };
  queueOwner.pendingFiles.set(entryKey, intent);
  queueOwner.fileRevision++;
  return enqueueSerializedPreferenceWrite(queueOwner, async () => {
    const current = await readPluginViewerPreferences();
    const next: PreferredViewersMap = {
      ...current.preferredViewers,
      [entryKey]: selection,
    };
    if (isDesktop()) {
      const prefsApi = desktop()!.preferences;
      await prefsApi.set({ preferredViewers: next });
      if (typeof prefsApi.onChanged !== "function") notifyListeners();
      return next;
    }
    writeWebStringMap(WEB_VIEWERS_KEY, next);
    notifyListeners();
    return next;
  }).finally(() => {
    if (queueOwner.pendingFiles.get(entryKey) === intent) {
      queueOwner.pendingFiles.delete(entryKey);
      queueOwner.fileRevision++;
    }
  });
}

export async function savePreferredUrlViewer(
  preferenceKey: string,
  serverKey: string,
): Promise<PreferredUrlViewersMap> {
  return enqueueSerializedPreferenceWrite(queueOwner, async () => {
    const current = await readPluginViewerPreferences();
    const next: PreferredUrlViewersMap = {
      ...current.preferredUrlViewers,
      [preferenceKey]: serverKey,
    };
    if (isDesktop()) {
      const prefsApi = desktop()!.preferences;
      await prefsApi.set({ preferredUrlViewers: next });
      if (typeof prefsApi.onChanged !== "function") notifyListeners();
      return next;
    }
    writeWebStringMap(WEB_URL_VIEWERS_KEY, next);
    notifyListeners();
    return next;
  });
}

export async function removePreferredUrlViewer(
  preferenceKey: string,
): Promise<PreferredUrlViewersMap> {
  return enqueueSerializedPreferenceWrite(queueOwner, async () => {
    const current = await readPluginViewerPreferences();
    const next: PreferredUrlViewersMap = { ...current.preferredUrlViewers };
    delete next[preferenceKey];
    if (isDesktop()) {
      const prefsApi = desktop()!.preferences;
      await prefsApi.set({ preferredUrlViewers: next });
      if (typeof prefsApi.onChanged !== "function") notifyListeners();
      return next;
    }
    writeWebStringMap(WEB_URL_VIEWERS_KEY, next);
    notifyListeners();
    return next;
  });
}

export function usePluginViewerPreferences(): ViewerPreferencesSnapshot {
  const [snapshot, setSnapshot] = useState<ViewerPreferencesSnapshot>(() => {
    if (isDesktop()) {
      return { preferredViewers: {}, preferredUrlViewers: {}, loaded: false };
    }
    return {
      preferredViewers: readWebStringMap(WEB_VIEWERS_KEY),
      preferredUrlViewers: readWebStringMap(WEB_URL_VIEWERS_KEY, MCP_DEEP_LINK_SERVER_PREFIX),
      loaded: true,
    };
  });

  useEffect(() => {
    let revision = 0;
    const sync = () => {
      const requested = ++revision;
      void readPluginViewerPreferences()
        .then((next) => {
          if (requested !== revision) return;
          setSnapshot({ ...next, loaded: true });
        })
        .catch(() => {
          if (requested !== revision) return;
          setSnapshot((prev) => ({ ...prev, loaded: true }));
        });
    };

    sync();
    listeners.add(sync);
    const prefsApi = isDesktop() ? desktop()?.preferences : undefined;
    const unsubDesktop =
      typeof prefsApi?.onChanged === "function"
        ? prefsApi.onChanged((prefs) => {
            // A cross-window change supersedes any older preferences:get still in flight.
            revision++;
            setSnapshot({
              preferredViewers: sanitizeMap(prefs.preferredViewers),
              preferredUrlViewers: sanitizeMap(prefs.preferredUrlViewers, MCP_DEEP_LINK_SERVER_PREFIX),
              loaded: true,
            });
          })
        : undefined;

    return () => {
      revision++;
      listeners.delete(sync);
      unsubDesktop?.();
    };
  }, []);

  return snapshot;
}

export function getCachedPluginViewerCatalog(
  hostId = currentSettingsHost().id,
  workspaceRoot?: string | null,
): PluginViewerCatalog | undefined {
  const entry = catalogCache.get(catalogCacheKey(hostId, workspaceRoot));
  return entry?.version === registryVersion() ? entry.catalog : undefined;
}

export function clearPluginViewerCatalogCache(hostId?: string, workspaceRoot?: string | null) {
  catalogClearEpoch += 1;
  if (!hostId) {
    catalogCache.clear();
    return;
  }
  if (workspaceRoot !== undefined) {
    catalogCache.delete(catalogCacheKey(hostId, workspaceRoot));
    return;
  }
  const prefix = `${hostId}::`;
  for (const key of Array.from(catalogCache.keys())) {
    if (key.startsWith(prefix)) catalogCache.delete(key);
  }
}

export async function fetchPluginViewerCatalog(
  hostId = currentSettingsHost().id,
  workspaceRoot?: string | null,
  signal?: AbortSignal,
): Promise<PluginViewerCatalog> {
  const key = catalogCacheKey(hostId, workspaceRoot);
  const version = registryVersion();
  const clearEpoch = catalogClearEpoch;
  const seq = (catalogFetchSeq.get(key) ?? 0) + 1;
  catalogFetchSeq.set(key, seq);
  const raw = await settingsRequest<Partial<PluginViewerCatalog>>(
    hostId,
    "read-viewer-catalog",
    workspaceRoot ? { workspace_root: workspaceRoot } : undefined,
    signal,
  );
  if (registryVersion() !== version) return emptyPluginViewerCatalog(hostId);
  const catalog: PluginViewerCatalog = {
    hostId: raw?.hostId || hostId,
    fileViewers: Array.isArray(raw?.fileViewers) ? raw.fileViewers : [],
    urlViewers: Array.isArray(raw?.urlViewers) ? raw.urlViewers : [],
  };
  if (!signal?.aborted && clearEpoch === catalogClearEpoch && catalogFetchSeq.get(key) === seq) {
    catalogCache.set(key, { version, catalog });
  }
  return catalog;
}

export async function resolveHostViewerCatalog(
  hostId = currentSettingsHost().id,
  workspaceRoot?: string | null,
): Promise<PluginViewerCatalog> {
  const cached = getCachedPluginViewerCatalog(hostId, workspaceRoot);
  if (cached) return cached;
  try {
    return await fetchPluginViewerCatalog(hostId, workspaceRoot);
  } catch {
    return emptyPluginViewerCatalog(hostId);
  }
}

export async function openPluginFileViewerApp(
  viewer: PluginFileViewer,
  params: { path: string; workspaceRoot?: string; conversationId: string; hostId?: string; approvalFallback?: () => boolean; isCurrent: () => boolean },
): Promise<void> {
  const hostId = params.hostId || viewer.hostId || currentSettingsHost().id;
  const file = {
    id: "file-" + generateViewerResourceId(),
    key: JSON.stringify([hostId, params.path, pluginViewerIdentity(viewer),
      params.conversationId, params.workspaceRoot]),
    name: fileViewerBasename(params.path),
  };
  const matchedExtension = matchViewerExtension(params.path, viewer);
  const fallback = params.approvalFallback;
  await openMcpFileViewer(file, viewer.title, params.conversationId, params.isCurrent, () => {
    const resourceUri = `codex-resource://${generateViewerResourceId()}`;
    return settingsRequest<McpAppReceipt>(hostId, "open-plugin-viewer", {
      conversation_id: params.conversationId,
      server: viewer.server,
      tool: viewer.tool.name,
      resource_uri: viewer.resourceUri,
      arguments: {
        file: {
          name: file.name,
          resourceUri,
        },
      },
      host_resource: {
        resource_uri: resourceUri,
        path: params.path,
        host_id: hostId,
        ...(matchedExtension ? { extension: matchedExtension } : {}),
      },
      ...(params.workspaceRoot ? { workspace_root: params.workspaceRoot } : {}),
    });
  }, fallback ? {
    path: params.path, extension: matchedExtension, plugin: viewer.serverTitle ?? viewer.server,
    icon: pluginViewerIcon(viewer), fallback,
    save: builtIn => savePreferredFileViewer(hostId, matchedExtension,
      builtIn ? BUILT_IN_VIEWER_SELECTION : pluginViewerIdentity(viewer)),
  } : undefined);
}

export async function openPluginUrlViewerApp(
  viewer: PluginUrlViewerServer,
  params: { url: string; workspaceRoot?: string; conversationId: string; hostId?: string },
): Promise<McpAppReceipt> {
  const hostId = params.hostId || viewer.hostId || currentSettingsHost().id;
  const receipt = await settingsRequest<McpAppReceipt>(hostId, "open-plugin-viewer", {
    conversation_id: params.conversationId,
    server: viewer.server,
    tool: viewer.tool.name,
    resource_uri: viewer.resourceUri,
    arguments: { url: params.url },
    ...(params.workspaceRoot ? { workspace_root: params.workspaceRoot } : {}),
  });
  mountAndOpenMcpAppPanel(receipt, params.conversationId);
  return receipt;
}
