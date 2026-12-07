import { useEffect, useRef, useState } from "react";
import { desktop, isDesktop, type ChromiumBrowserExtensionStatus, type ChromiumBrowserFamily } from "../desktop/runtime";
import { settingsRequest } from "../protocol/settings-host";
import { useSettingsHost } from "./useSettingsHost";
import { useAppStore } from "../stores";
import { subscribeExtensionSettingsChanges } from "../lib/extension-settings-events";

export const CHROMIUM_BROWSER_FAMILIES: ChromiumBrowserFamily[] = ["chrome", "edge", "brave", "opera", "vivaldi"];
export type BrowserExtensionSetup = {
  browserFamily: ChromiumBrowserFamily; extensionIds: string[]; browserIconAssetPath: string;
  storeUrl: string | null; pluginId: string; pluginPath: string;
};
type Plugin = { id: string; name: string; path: string; enabled: boolean };
type State = {
  scope: object | null; setup: BrowserExtensionSetup[]; installedBrowsers: ChromiumBrowserFamily[];
  statuses: Partial<Record<ChromiumBrowserFamily, ChromiumBrowserExtensionStatus>>;
  loading: boolean; registryError: string;
};
const empty = (scope: object | null, loading = false): State => ({ scope, setup: [], installedBrowsers: [], statuses: {}, loading, registryError: "" });

function parseSetup(content: string, plugin: Plugin): BrowserExtensionSetup[] {
  const config = JSON.parse(content) as { browserExtensions?: unknown };
  if (!Array.isArray(config.browserExtensions)) throw new Error("Browser extension registry is invalid");
  const allBrowsers = plugin.name === "browser";
  return config.browserExtensions.flatMap(raw => {
    if (!raw || typeof raw !== "object") throw new Error("Browser extension registry is invalid");
    const item = raw as Partial<BrowserExtensionSetup>;
    if (!CHROMIUM_BROWSER_FAMILIES.includes(item.browserFamily as ChromiumBrowserFamily)
      || !Array.isArray(item.extensionIds) || !item.extensionIds.length
      || !item.extensionIds.every(id => typeof id === "string" && /^[a-p]{32}$/.test(id))
      || typeof item.browserIconAssetPath !== "string" || !item.browserIconAssetPath.trim()
      || (item.storeUrl !== null && (typeof item.storeUrl !== "string" || new URL(item.storeUrl).protocol !== "https:"))) {
      throw new Error("Browser extension registry is invalid");
    }
    if (!allBrowsers && item.browserFamily !== "chrome") return [];
    return [{ browserFamily: item.browserFamily as ChromiumBrowserFamily, extensionIds: item.extensionIds,
      browserIconAssetPath: item.browserIconAssetPath, storeUrl: item.storeUrl ?? null, pluginId: plugin.id, pluginPath: plugin.path }];
  });
}

export function useChromiumBrowserStatus(active: boolean) {
  const enabled = active && isDesktop();
  const { hostId, selectedHost } = useSettingsHost(enabled);
  const workingDirectory = useAppStore(state => state.workingDirectory);
  const registryVersion = useAppStore(state => state.runtimeCapabilities?.mcp_registry_version);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<State>(() => empty(null));
  const current = useRef<object | null>(null);
  const lastRefresh = useRef(0);
  const workspaceRoot = workingDirectory?.trim() || null;
  const requestKey = `${hostId}\n${workspaceRoot ?? ""}`;
  const activeKey = useRef("");
  if (activeKey.current !== requestKey) current.current = null;
  activeKey.current = requestKey;

  useEffect(() => {
    if (!enabled) { current.current = null; setState(empty(null)); return; }
    const scope = {}, controller = new AbortController();
    current.current = scope;
    setState(empty(scope, true));
    const browser = desktop()?.chromiumBrowser;
    const setup = settingsRequest<{ plugins?: Plugin[]; plugins_enabled?: boolean }>(hostId, "read-plugins", { workspace_root: workspaceRoot }, controller.signal)
      .then(async payload => {
        if (controller.signal.aborted || payload.plugins_enabled === false) return [];
        const inventory = payload.plugins ?? [];
        const identities = ["browser@openai-bundled", "browser@minicode-bundled", "chrome@openai-bundled", "chrome@minicode-bundled"];
        const plugin = identities.map(id => inventory.find(item => item.id === id)).find(Boolean);
        if (!plugin) return [];
        const file = await settingsRequest<{ content: string }>(hostId, "read-plugin-file", {
          plugin_id: plugin.id, path: "scripts/extension-ids.json", workspace_root: workspaceRoot,
        }, controller.signal);
        return parseSetup(file.content, plugin);
      });
    const statuses = Promise.all(CHROMIUM_BROWSER_FAMILIES.map(async browserFamily => {
      try { return [browserFamily, browser ? await browser.getExtensionStatus({ browserFamily }) : { installUrl: null, installedExtensionId: null, detectionError: "unknown" }] as const; }
      catch { return [browserFamily, { installUrl: null, installedExtensionId: null, detectionError: "unknown" }] as const; }
    }));
    const installed = selectedHost?.kind === "local" && browser
      ? browser.getInstalledBrowserFamilies().catch(() => []) : Promise.resolve([]);
    void Promise.allSettled([setup, statuses, installed]).then(([registry, detected, installedResult]) => {
      if (current.current !== scope || controller.signal.aborted) return;
      lastRefresh.current = Date.now();
      setState({ scope, setup: registry.status === "fulfilled" ? registry.value : [],
        registryError: registry.status === "rejected" ? String(registry.reason instanceof Error ? registry.reason.message : registry.reason) : "",
        statuses: detected.status === "fulfilled" ? Object.fromEntries(detected.value) : {},
        installedBrowsers: installedResult.status === "fulfilled" ? installedResult.value : [], loading: false });
    });
    return () => { controller.abort(); if (current.current === scope) current.current = null; };
  }, [enabled, hostId, selectedHost?.kind, workspaceRoot, registryVersion, revision]);

  useEffect(() => {
    if (!enabled) return;
    const focus = () => { if (Date.now() - lastRefresh.current >= 5000) setRevision(value => value + 1); };
    window.addEventListener("focus", focus);
    const unsubscribe = subscribeExtensionSettingsChanges("plugins", current, () => setRevision(value => value + 1));
    return () => { window.removeEventListener("focus", focus); unsubscribe(); };
  }, [enabled]);

  const view = enabled && current.current === null ? empty(null, true)
    : state.scope === current.current ? state : empty(current.current, enabled);
  return { ...view, hostId, localHost: selectedHost?.kind === "local", retry: () => setRevision(value => value + 1) };
}
