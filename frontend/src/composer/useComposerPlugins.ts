import { useEffect, useMemo, useRef, useState } from "react";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { subscribeExtensionSettingsChanges } from "../lib/extension-settings-events";

export interface ComposerPlugin {
  id: string;
  name: string;
  marketplace: string;
  displayName?: string;
  description?: string;
  shortDescription?: string;
  path: string;
  iconUrl?: string;
  iconVariant?: "composer" | "logo" | "logo-dark";
  iconVariants?: ("composer" | "logo" | "logo-dark")[];
  skill_count?: number;
  mcp_server_count?: number;
  enabled: boolean;
}

export function useComposerPlugins(open: boolean, workspaceRoot: string) {
  const [revision, setRevision] = useState(0);
  // Prevent a previous workspace's result from being actionable even on the
  // first render after switching roots, reopening, or invalidating the list.
  const scope = useMemo(() => open ? { workspaceRoot, revision } : null, [open, workspaceRoot, revision]);
  const [result, setResult] = useState<{ scope: NonNullable<typeof scope>; plugins: ComposerPlugin[]; error: string }>();
  const request = useRef<AbortController>();
  useEffect(() => {
    if (!open) return;
    return subscribeExtensionSettingsChanges("plugins", request, () => {
      request.current?.abort();
      setRevision(value => value + 1);
    });
  }, [open]);
  useEffect(() => {
    if (!scope) return;
    const controller = new AbortController();
    request.current = controller;
    void (async () => {
      try {
        const query = new URLSearchParams({ workspace_root: scope.workspaceRoot });
        const response = await fetchWithTimeout(`${apiBase()}/api/plugins?${query}`, {
          headers: authHeaders(), signal: controller.signal,
        });
        if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), `HTTP ${response.status}`));
        const payload = await response.json() as { plugins: ComposerPlugin[]; plugins_enabled?: boolean };
        if (!controller.signal.aborted) setResult({
          scope, error: "",
          plugins: payload.plugins.map(plugin => ({ ...plugin, enabled: plugin.enabled && payload.plugins_enabled !== false })),
        });
      } catch (failure) {
        if (!controller.signal.aborted) setResult({
          scope, plugins: [], error: failure instanceof Error ? failure.message : String(failure),
        });
      }
    })();
    return () => controller.abort();
  }, [scope]);
  const current = result?.scope === scope ? result : undefined;
  return { plugins: current?.plugins ?? [], loading: !!scope && !current, error: current?.error ?? "", refresh: () => setRevision(value => value + 1) };
}
