import { useAppStore } from "../stores";
import type { Tab } from "../overlays/settings-shared";
import type { RightStackTab, UISlice } from "../stores/types";
import { isCompactWorkbenchViewport } from "../stores/shared-helpers";

export interface SettingsReturnFocus {
  tab?: Tab;
  element: HTMLElement | null;
  selector?: string;
  fallbackSelector?: string;
}

export interface OpenSettingsOptions {
  query?: string;
  integrationSearch?: string;
  returnFocus?: SettingsReturnFocus;
  deepLink?: Omit<SettingsDeepLinkIntent, "section">;
  browserSection?: UISlice["browserSettingsSection"];
}

export interface SettingsDeepLinkIntent {
  section: Tab;
  subpath?: string;
  sectionPath?: string;
  app?: string;
  params?: Record<string, string>;
  hash?: string;
}

// 49173 CBcf.s8. Older desktop links also used the internal contacts/sites names.
export function browserSettingsSectionForPath(path: string): UISlice["browserSettingsSection"] | undefined {
  switch (path) {
    case "contact-info": return "contacts";
    case "site-settings": return "sites";
    case "general": case "history": case "downloads": case "bookmarks": case "passwords":
    case "contacts": case "sites": case "extensions": case "link-destinations": return path;
  }
}

export interface PluginDeepLinkIntent {
  search?: string;
  action?: "open" | "install";
  pluginId?: string;
  hostId?: string;
  marketplace?: string;
  marketplacePath?: string;
  mode?: string;
}

export interface McpAppDeepLinkIntent {
  server: string;
  toolName?: string;
  pluginId?: string;
  hostId?: string;
  conversationId?: string;
  view?: string;
  tab?: string;
  params?: string;
}

export interface ThreadAccessDeepLinkIntent {
  conversationId: string;
  threadAccess: string;
}

export interface ConnectorOAuthCallbackIntent {
  fullRedirectUrl?: string;
  returnTo?: string;
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
  connectorId?: string;
  provider?: string;
  scope?: string;
}

let pendingIntegrationSearch: string | null = null;
let pendingSettingsQuery: string | null = null;
let pendingMarketplaceReturnFocus: SettingsReturnFocus | null = null;
let pendingReturnFocus: SettingsReturnFocus | null = null;
let pendingSettingsDeepLink: SettingsDeepLinkIntent | null = null;
let pendingPluginDeepLink: PluginDeepLinkIntent | null = null;
let pendingMcpAppDeepLink: McpAppDeepLinkIntent | null = null;
let pendingConnectorOAuthCallback: ConnectorOAuthCallbackIntent | null = null;
let pendingThreadAccessDeepLink: ThreadAccessDeepLinkIntent | null = null;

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

export const publishMcpAppDeepLink = (intent: McpAppDeepLinkIntent): void => {
  pendingMcpAppDeepLink = intent;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("mcp-app:deep-link", { detail: intent }));
  }
};

export const consumePendingMcpAppDeepLink = (
  predicate?: (intent: McpAppDeepLinkIntent) => boolean,
): McpAppDeepLinkIntent | null => {
  if (!pendingMcpAppDeepLink) return null;
  if (predicate && !predicate(pendingMcpAppDeepLink)) return null;
  const next = pendingMcpAppDeepLink;
  pendingMcpAppDeepLink = null;
  return next;
};

export const publishConnectorOAuthCallback = (intent: ConnectorOAuthCallbackIntent): void => {
  pendingConnectorOAuthCallback = intent;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("connector:oauth-callback", { detail: intent }));
  }
};

export const consumePendingConnectorOAuthCallback = (): ConnectorOAuthCallbackIntent | null => {
  const next = pendingConnectorOAuthCallback;
  pendingConnectorOAuthCallback = null;
  return next;
};

export const publishThreadAccessDeepLink = (intent: ThreadAccessDeepLinkIntent): void => {
  pendingThreadAccessDeepLink = intent;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("conversation:deep-link-access", { detail: intent }));
  }
};

export const consumePendingThreadAccessDeepLink = (conversationId?: string | null): ThreadAccessDeepLinkIntent | null => {
  if (!pendingThreadAccessDeepLink) return null;
  if (conversationId && pendingThreadAccessDeepLink.conversationId !== conversationId) return null;
  const next = pendingThreadAccessDeepLink;
  pendingThreadAccessDeepLink = null;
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

/** Supply the same focus target when the titlebar or a history shortcut restores the page. */
export const prepareComputerUseHistoryFocus = (pluginId: string) => {
  pendingReturnFocus = {
    tab: "computerUse",
    element: null,
    selector: `[data-settings-tab="computerUse"] button[data-plugin-id=${JSON.stringify(pluginId)}]:not(:disabled)`,
  };
};

export const clearMarketplaceReturnFocus = () => {
  pendingMarketplaceReturnFocus = null;
};

export const consumePendingIntegrationSearch = (): string | null => {
  const next = pendingIntegrationSearch;
  pendingIntegrationSearch = null;
  return next;
};
export const consumePendingSettingsQuery = (): string | null => { const next = pendingSettingsQuery; pendingSettingsQuery = null; return next; };

export const consumePendingReturnFocus = (): SettingsReturnFocus | null => {
  const next = pendingReturnFocus;
  pendingReturnFocus = null;
  return next;
};

export const openModelsAccounts = (searchTarget?: string) => useAppStore.getState().openModelsAccounts(searchTarget);

/** The instructions subpage owns its draft and confirmation, even when the sidebar has focus. */
export function handleInstructionsHistory(root: ParentNode, delta: -1 | 1): boolean {
  const editor = root.querySelector(".settings-tab-pane:not([hidden]) .personalization-instructions-page");
  if (!editor) return false;
  if (delta === -1) editor.querySelector<HTMLButtonElement>(".personalization-back:not(:disabled)")?.click();
  return true;
}

// 49173 EwNp exposes the settings page's own navigation guard to its
// host. Keep it scoped to the mounted page and never queue a second intent.
type SettingsNavigationGuard = (navigate: () => void) => void;
let settingsGuard: SettingsNavigationGuard | null = null;

export const registerSettingsNavigationGuard = (guard: SettingsNavigationGuard) => {
  settingsGuard = guard;
  return () => { if (settingsGuard === guard) settingsGuard = null; };
};

export const requestSettingsNavigation = (navigate: () => void) => {
  if (settingsGuard && useAppStore.getState().settingsOpen) settingsGuard(navigate);
  else navigate();
};

const applySettingsNavigation = (tab?: Tab, options?: OpenSettingsOptions) => {
  if (tab === "provider") { openModelsAccounts(); return; }
  if (options?.query !== undefined) {
    pendingSettingsQuery = options.query;
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("settings:set-search-query", { detail: { query: options.query } }));
  }
  if (options?.integrationSearch !== undefined) {
    pendingIntegrationSearch = options.integrationSearch;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("settings:set-integration-search", { detail: { search: options.integrationSearch } }));
    }
  }
  pendingReturnFocus = options?.returnFocus ?? null;
  const state = useAppStore.getState();
  if (tab === "browser" && options?.browserSection) state.setBrowserSettingsSection(options.browserSection);
  if (tab) state.setSettingsTab(tab);
  if (!state.settingsOpen) state.toggleSettings();
};

export const openSettings = (tab?: Tab, options?: OpenSettingsOptions) => {
  const navigate = () => {
    applySettingsNavigation(tab, options);
    if (tab && options?.deepLink) publishSettingsDeepLink({ ...options.deepLink, section: tab });
  };
  // The native Settings menu opens the current page. A same-page link
  // leaves its editor in place unless the page's own anchor changes it.
  if (!tab || tab === useAppStore.getState().settingsTab) return navigate();
  requestSettingsNavigation(navigate);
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
