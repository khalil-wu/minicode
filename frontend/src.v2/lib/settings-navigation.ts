import { useAppStore } from "../stores";
import type { Tab } from "../overlays/settingsShared";
import type { RightStackTab } from "../stores/types";
import { isCompactWorkbenchViewport } from "../stores/shared-helpers";

export interface SettingsReturnFocus {
  tab?: Tab;
  element: HTMLElement | null;
  selector?: string;
  fallbackSelector?: string;
}

export interface OpenSettingsOptions {
  integrationSearch?: string;
  returnFocus?: SettingsReturnFocus;
}

export interface SettingsDeepLinkIntent {
  section: Tab;
  subpath?: string;
  params?: Record<string, string>;
  hash?: string;
}

export interface PluginDeepLinkIntent {
  action?: "open" | "install";
  pluginId?: string;
  hostId?: string;
  marketplace?: string;
  marketplacePath?: string;
  mode?: string;
}

let pendingIntegrationSearch: string | null = null;
let pendingMarketplaceReturnFocus: SettingsReturnFocus | null = null;
let pendingReturnFocus: SettingsReturnFocus | null = null;
let pendingSettingsDeepLink: SettingsDeepLinkIntent | null = null;
let pendingPluginDeepLink: PluginDeepLinkIntent | null = null;

export const publishSettingsDeepLink = (intent: SettingsDeepLinkIntent): void => {
  pendingSettingsDeepLink = intent;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("settings:deep-link", { detail: intent }));
  }
};

export const consumePendingSettingsDeepLink = (): SettingsDeepLinkIntent | null => {
  const next = pendingSettingsDeepLink;
  pendingSettingsDeepLink = null;
  return next;
};

export const publishPluginDeepLink = (intent: PluginDeepLinkIntent): void => {
  pendingPluginDeepLink = intent;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("plugins:deep-link", { detail: intent }));
  }
};

export const consumePendingPluginDeepLink = (): PluginDeepLinkIntent | null => {
  const next = pendingPluginDeepLink;
  pendingPluginDeepLink = null;
  return next;
};

export const captureMarketplaceReturnFocus = (focus: SettingsReturnFocus | null) => {
  pendingMarketplaceReturnFocus = focus;
};

export const consumeMarketplaceReturnFocus = (): SettingsReturnFocus | null => {
  const next = pendingMarketplaceReturnFocus;
  pendingMarketplaceReturnFocus = null;
  return next;
};

export const clearMarketplaceReturnFocus = () => {
  pendingMarketplaceReturnFocus = null;
};

export const consumePendingIntegrationSearch = (): string | null => {
  const next = pendingIntegrationSearch;
  pendingIntegrationSearch = null;
  return next;
};

export const consumePendingReturnFocus = (): SettingsReturnFocus | null => {
  const next = pendingReturnFocus;
  pendingReturnFocus = null;
  return next;
};

export const openModelsAccounts = (searchTarget?: string) => useAppStore.getState().openModelsAccounts(searchTarget);

export const openSettings = (tab?: Tab, options?: OpenSettingsOptions) => {
  if (tab === "provider") { openModelsAccounts(); return; }
  if (options?.integrationSearch !== undefined) {
    pendingIntegrationSearch = options.integrationSearch;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("settings:set-integration-search", { detail: { search: options.integrationSearch } }));
    }
  }
  pendingReturnFocus = options?.returnFocus ?? null;
  const state = useAppStore.getState();
  if (tab) state.setSettingsTab(tab);
  if (!state.settingsOpen) state.toggleSettings();
};


export const openRightPanelFromSettings = (tab: RightStackTab) => {
  const state = useAppStore.getState();
  if (state.modelsOpen) useAppStore.setState({ modelsOpen: false });
  useAppStore.setState({ settingsReturnPlugins: null });
  if (isCompactWorkbenchViewport()) {
    if (state.rightPanelOpen) state.toggleRightPanel();
    if (useAppStore.getState().settingsOpen) useAppStore.getState().toggleSettings();
    window.setTimeout(() => useAppStore.getState().setRightStackTab(tab), 0);
    return;
  }
  state.setRightStackTab(tab);
  if (useAppStore.getState().settingsOpen) useAppStore.getState().toggleSettings();
};
