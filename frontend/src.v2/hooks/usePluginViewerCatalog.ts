import { useCallback, useEffect, useRef, useState } from "react";
import {
  emptyPluginViewerCatalog,
  savedUrlOrigins,
  savedViewerExtensionsForHost,
  visibleViewerExtensionsForHost,
  type PluginViewerCatalog,
} from "../lib/plugin-viewer-preferences";
import {
  fetchPluginViewerCatalog,
  getCachedPluginViewerCatalog,
  usePluginViewerPreferences,
} from "../lib/plugin-viewer-store";
import { currentSettingsHost } from "../protocol/settings-host";
import { useAppStore } from "../stores";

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
  const cached = getCachedPluginViewerCatalog(hostId, workspaceRoot);
  const [catalog, setCatalog] = useState<PluginViewerCatalog>(
    () => cached ?? emptyPluginViewerCatalog(hostId),
  );
  const [isPending, setIsPending] = useState<boolean>(() => enabled && !cached);
  const [isFetching, setIsFetching] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const requestIdRef = useRef(0);

  const refetch = useCallback(() => {
    setReloadTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const reqId = ++requestIdRef.current;
    const controller = new AbortController();
    const initialCached = getCachedPluginViewerCatalog(hostId, workspaceRoot);
    if (initialCached) {
      setCatalog(initialCached);
      setIsPending(false);
    } else {
      setCatalog(emptyPluginViewerCatalog(hostId));
      setIsPending(true);
    }
    setIsFetching(true);

    void fetchPluginViewerCatalog(hostId, workspaceRoot, controller.signal)
      .then((next) => {
        if (controller.signal.aborted || reqId !== requestIdRef.current) return;
        setCatalog(next);
        setError(null);
        setIsPending(false);
        setIsFetching(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || reqId !== requestIdRef.current) return;
        const message = err instanceof Error ? err.message : String(err);
        setError(message || "Failed to load file handlers");
        setIsPending(false);
        setIsFetching(false);
      });

    return () => {
      controller.abort();
    };
  }, [enabled, hostId, reloadTick, workspaceRoot]);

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
export function useFileTypeHandlersVisible(
  active: boolean,
  probeCatalog = true,
  hostId = currentSettingsHost().id,
): boolean {
  const { preferredViewers, preferredUrlViewers } = usePluginViewerPreferences();
  const hasSaved =
    savedViewerExtensionsForHost(hostId, preferredViewers).length > 0 ||
    savedUrlOrigins(preferredUrlViewers).length > 0;
  const { catalog } = usePluginViewerCatalog(hostId, active && probeCatalog && !hasSaved);
  if (hasSaved) return true;
  return visibleViewerExtensionsForHost(hostId, preferredViewers, catalog.fileViewers).length > 0;
}
