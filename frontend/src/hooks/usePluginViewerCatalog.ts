import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  emptyPluginViewerCatalog,
  pluginLinkGroups,
  savedUrlOrigins,
  savedViewerExtensionsForHost,
  visibleViewerExtensionsForHost,
  type PluginViewerCatalog,
} from "../lib/plugin-viewer-preferences";
import {
  clearPluginViewerCatalogCache,
  fetchPluginViewerCatalog,
  getCachedPluginViewerCatalog,
  usePluginViewerPreferences,
} from "../lib/plugin-viewer-store";
import { subscribeExtensionSettingsChanges } from "../lib/extension-settings-events";
import { workspaceRootsEqual } from "../lib/workspace-path";
import type { CommandResultEvent, ServerEventEnvelope } from "../protocol/events";
import { currentSettingsHost } from "../protocol/settings-host";
import { commandResultSucceeded } from "../protocol/ws-outbox";
import { useAppStore } from "../stores";
import { subscribeWebSocketEvents } from "./useWebSocket";

const viewerRegistryCommands = new Set(["mcp.restart", "mcp.add", "mcp.update", "mcp.remove", "mcp.toggle"]);

export interface PluginViewerCatalogState {
  catalog: PluginViewerCatalog;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error: string | null;
  refetch: () => void;
}

export function usePluginViewerCatalog(hostId: string, enabled = true): PluginViewerCatalogState {
  const workspaceRoot = useAppStore((s) => s.workingDirectory) || null;
  const draft = useAppStore((s) => Boolean(s.activeConversationDraftId));
  const mcpRegistryVersion = useAppStore((s) => s.runtimeCapabilities?.mcp_registry_version ?? 0);
  const cached = getCachedPluginViewerCatalog(hostId, workspaceRoot);
  const [catalog, setCatalog] = useState<PluginViewerCatalog>(
    () => cached ?? emptyPluginViewerCatalog(hostId),
  );
  const [isPending, setIsPending] = useState<boolean>(() => enabled && !cached);
  const [isFetching, setIsFetching] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const loadedScope = useRef<{ hostId: string; workspaceRoot: string | null } | null>(null);
  const requestIdRef = useRef(0);

  // sPQ7.F reads the selected host's query state. A retry keeps its alert,
  // but a different host or workspace starts a separate catalog request.
  useEffect(() => {
    setError(null);
  }, [hostId, workspaceRoot]);

  const refetch = useCallback(() => {
    setReloadTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    // Drafts have no runtime.capabilities projection. Their command receipts
    // identify the requested scope even when lifecycle events use a default cwd.
    if (!enabled || !draft || hostId !== currentSettingsHost().id) return;
    return subscribeWebSocketEvents(data => {
      const result = data as CommandResultEvent & ServerEventEnvelope;
      if (result?.type !== "command.result" || result.replayed || !viewerRegistryCommands.has(result.command)) return;
      if (result.conversation_id !== "" || typeof result.workspace_root !== "string"
        || !workspaceRootsEqual(result.workspace_root, workspaceRoot ?? "")) return;
      if (!commandResultSucceeded(result)) return;
      clearPluginViewerCatalogCache(hostId, workspaceRoot);
      refetch();
    });
  }, [draft, enabled, hostId, refetch, workspaceRoot]);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    return subscribeExtensionSettingsChanges("plugins", requestIdRef, refetch);
  }, [enabled, refetch]);

  useEffect(() => {
    if (!enabled) {
      loadedScope.current = null;
      requestIdRef.current += 1;
      setIsFetching(false);
      setIsPending(false);
      return;
    }
    const reqId = ++requestIdRef.current;
    const controller = new AbortController();
    const initialCached = getCachedPluginViewerCatalog(hostId, workspaceRoot);
    if (initialCached) {
      loadedScope.current = { hostId, workspaceRoot };
      setCatalog(initialCached);
      setIsPending(false);
    } else if (loadedScope.current?.hostId !== hostId || loadedScope.current.workspaceRoot !== workspaceRoot) {
      // Keep mounted viewer rows during registry refreshes, never across scopes.
      loadedScope.current = null;
      setCatalog(emptyPluginViewerCatalog(hostId));
      setIsPending(true);
    }
    setIsFetching(true);

    void fetchPluginViewerCatalog(hostId, workspaceRoot, controller.signal)
      .then((next) => {
        if (controller.signal.aborted || reqId !== requestIdRef.current) return;
        loadedScope.current = { hostId, workspaceRoot };
        setCatalog(next);
        setError(null);
        setIsPending(false);
        setIsFetching(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || reqId !== requestIdRef.current) return;
        if (!initialCached) {
          loadedScope.current = null;
          setCatalog(emptyPluginViewerCatalog(hostId));
        }
        const message = err instanceof Error ? err.message : String(err);
        setError(message || "Failed to load file handlers");
        setIsPending(false);
        setIsFetching(false);
      });

    return () => {
      controller.abort();
    };
  }, [enabled, hostId, mcpRegistryVersion, reloadTick, workspaceRoot]);

  return {
    catalog,
    isPending,
    isFetching,
    isError: error !== null,
    error,
    refetch,
  };
}

/**
 * Matches Codex `zwDP.t`: Viewers settings tab is visible when the active host has
 * saved file viewer preferences, installed file viewer plugins, or saved URL origin
 * preferences.
 */
export function useViewerSettingsAvailability({ active, hostId, probeFiles, probeLinks }: {
  active: boolean;
  hostId: string;
  probeFiles: boolean;
  probeLinks: boolean;
}) {
  const { preferredViewers, preferredUrlViewers } = usePluginViewerPreferences();
  const hasOrigins = savedUrlOrigins(preferredUrlViewers).length > 0;
  const hasSaved = hasOrigins || savedViewerExtensionsForHost(hostId, preferredViewers).length > 0;
  // 49173 gKLv.g resolves the same host catalog for search and the nested
  // destination page. Keep one request alive across that navigation.
  const needsLinks = active && probeLinks && hasOrigins;
  const { catalog, isError } = usePluginViewerCatalog(hostId, needsLinks || (active && probeFiles && !hasSaved));
  const pluginLinks = useMemo(() => needsLinks && !isError && catalog.hostId === hostId
    ? pluginLinkGroups(catalog, preferredUrlViewers)
    : [], [needsLinks, isError, catalog, hostId, preferredUrlViewers]);
  return {
    fileTypeHandlersVisible: hasSaved || visibleViewerExtensionsForHost(hostId, preferredViewers, catalog.fileViewers).length > 0,
    pluginLinks,
  };
}
