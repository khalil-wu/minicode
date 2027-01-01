import { useI18n } from "../i18n";
import { openAutomations } from "../lib/automations-navigation";
import { lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  Bell,
  Search,
  X,
} from "../lib/icons";
import { useAppStore } from "../stores";
import { LeftSidebarResizeHandle, useLeftSidebarResize } from "../shell/useLeftSidebarResize";
import { ActivityFilter, XmarkCircleFill } from "../lib/codex-source-icons";
import { desktop, isDesktop, runtime, type DesktopPetState } from "../desktop/runtime";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { useBrowserProfileImportPolicy } from "./useBrowserProfileImportPolicy";
import { openDictationProviderSettings } from "../lib/dictation-preferences";
import { browserSettingsSectionForPath, openModelsAccounts, consumePendingIntegrationSearch, consumePendingSettingsQuery, consumePendingReturnFocus, consumePendingSettingsDeepLink, captureMarketplaceReturnFocus, handleInstructionsHistory, registerSettingsNavigationGuard, type SettingsDeepLinkIntent, type SettingsReturnFocus } from "../lib/settings-navigation";
import { CODEX_SETTINGS_SLUG_TABS } from "../lib/settings-route-slugs";
import { pushToast } from "./ToastContainer";
import { sendClientCommand } from "../protocol/ws-outbox";
import { useEscapeKey } from "../hooks/useFocusTrap";
import "../styles/shared-controls.css";
import "./SettingsCenter.css";
import {
  RemoteHostMismatchCard,
  type Tab,
} from "./settings-shared";
import { GeneralTab as GeneralTabComponent } from "./GeneralTab";
import { CodeReviewPreferences } from "./CodeReviewPreferences";
import { FeatureFlagsTab as FeatureFlagsTabComponent } from "./FeatureFlagsTab";
import { PluginsTab as PluginsTabComponent, PluginSettingsToolbar } from "./PluginsTab";
import { useSettingsServiceTiers } from "./useSettingsServiceTiers";
import { browserSitePageForRoute, browserSiteSearchCategory, type BrowserSitePage } from "./browser-site-navigation";
import { SPEED_SETTING, PET_SETTINGS, AVAILABLE_REASONING_SETTING_ID, GENERAL_PLUGINS_SETTING, PERSISTENT_MODE_SETTING, ROLLOUT_COMPRESSION_SETTING, BROWSER_LINK_SETTINGS, BROWSER_PERMISSION_SETTINGS, EXTERNAL_BROWSER_SHORTCUT_SETTING, SETTINGS_OPTIONS, STORAGE_SETTINGS, browserSectionForSearch, browserToolbarSection, isPersonalizationMemorySearchSettingAvailable, rankSettingsSearchResults, settingsPanelTab, translateSettingsOptionDescription, translateSettingsOptionKeywords, translateSettingsOptionTitle } from "./settings-search";
import { useAvailableReasoningEfforts } from "./useAvailableReasoningEfforts";
import { SETTINGS_SHORTCUT_DEFINITIONS, shortcutSettingsCopy } from "../lib/shortcut-sections";
import { NUMBER_SHORTCUT_GROUPS, numberGroupSettingId } from "../lib/shortcut-navigation";
import { formatShortcut, isCodeShortcut, isDesktopOnlyShortcut } from "../lib/keyboard-shortcuts";
import { ImportSettingsTab as ImportSettingsTabComponent } from "./ImportSettingsTab";
import { createPetChat } from "../pets/create-pet-chat";
import { SourcePetIcon } from "../pets/SourcePetIcon";
import { usePluginsFeature } from "../hooks/usePluginsFeature";
import { useComputerUseSettings } from "../hooks/useComputerUseSettings";
import { ComputerUseSourceIcon } from "../lib/computer-use-icons";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import { AppshotsSourceIcon } from "../lib/appshot-source-icons";
import { useAppshotsAvailability, useAppshotsState } from "../desktop/appshots";
import { useViewerSettingsAvailability } from "../hooks/usePluginViewerCatalog";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { currentSettingsHost } from "../protocol/settings-host";
import { SelectMenu } from "../components/SelectMenu";
import { SettingsHostIcon } from "./SettingsHostIcon";
import type { InstructionsNavigation } from "./PersonalizationTab";
import { AppearanceWindowCapabilitiesProvider, useAppearanceTranslucency } from "./appearance-window-capabilities";

const OpenSourceLicenses = lazy(() => import("./OpenSourceLicenses").then(m => ({ default: memo(m.OpenSourceLicenses) })));
const NotificationsTab = lazy(() => import("./NotificationsTab").then(m => ({ default: memo(m.NotificationsTab) })));
const CodeNavigationTab = lazy(() => import("./CodeNavigationTab").then(m => ({ default: memo(m.CodeNavigationTab) })));
const FileTypeHandlersTab = lazy(() => import("./FileTypeHandlersTab").then(m => ({ default: memo(m.FileTypeHandlersTab) })));
const VoiceSettings = lazy(() => import("./VoiceSettings").then(m => ({ default: memo(m.VoiceSettings) })));
const AppearanceTab = lazy(() => import("./AppearanceTab").then(m => ({ default: memo(m.AppearanceTab) })));
const PersonalizationTab = lazy(() => import("./PersonalizationTab").then(m => ({ default: memo(m.PersonalizationTab) })));
const AppshotsTab = lazy(() => import("./AppshotsTab").then(m => ({ default: memo(m.AppshotsTab) })));
const BrowserIntegrationTab = lazy(() => import("./BrowserIntegrationTab").then(m => ({ default: memo(m.BrowserIntegrationTab) })));
const ArchivedTab = lazy(() => import("./ArchivedTab").then(m => ({ default: memo(m.ArchivedTab) })));
const WorkspaceGitTab = lazy(() => import("./WorkspaceGitTab").then(m => ({ default: memo(m.WorkspaceGitTab) })));
const ShortcutsTab = lazy(() => import("./ShortcutsTab").then(m => ({ default: memo(m.ShortcutsTab) })));
const ConnectorsTab = lazy(() => import("./ConnectorsTab").then(m => ({ default: memo(m.ConnectorsTab) })));
const ConnectionsTab = lazy(() => import("./ConnectionsTab").then(m => ({ default: memo(m.ConnectionsTab) })));
const SourceEnvironmentsTab = lazy(() => import("./SourceEnvironmentsTab").then(m => ({ default: memo(m.SourceEnvironmentsTab) })));
const SkillsTab = lazy(() => import("./SkillsTab").then(m => ({ default: memo(m.SkillsTab) })));
const ConfigTab = lazy(() => import("./ConfigTab").then(m => ({ default: memo(m.ConfigTab) })));
const HooksTab = lazy(() => import("./HooksTab").then(m => ({ default: memo(m.HooksTab) })));
const StorageTab = lazy(() => import("./StorageTab").then(m => ({ default: memo(m.StorageTab) })));
const WorktreesTab = lazy(() => import("./WorktreesTab").then(m => ({ default: memo(m.WorktreesTab) })));
const McpExtensionSettingsPage = lazy(() => import("./McpExtensionSettingsPage").then(m => ({ default: memo(m.McpExtensionSettingsPage) })));
const SourcePetsTab = lazy(() => import("./SourcePetsTab").then(m => ({ default: memo(m.SourcePetsTab) })));
const ComputerUseSettings = lazy(() => import("./ComputerUseSettings").then(m => ({ default: memo(m.ComputerUseSettings) })));

const GeneralTab = memo(GeneralTabComponent);
const FeatureFlagsTab = memo(FeatureFlagsTabComponent);
const PluginsTab = memo(PluginsTabComponent);
const ImportSettingsTab = memo(ImportSettingsTabComponent);

// E0CP.e6 only substitutes the active glyph on the selected category. Search (tt) always uses iWKo.
const settingsPetEgg = (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" data-source-icon="pet-egg-light-16">
    <path d="M8.725 8.875v-0.9375c0-0.375 0.3125-0.6875 0.6875-0.6875 0.375 0 0.675 0.3125 0.675 0.6875v0.9375c0 0.375-0.3 0.6875-0.675 0.6875-0.375 0-0.6875-0.3125-0.6875-0.6875z" fill="currentColor" />
    <path d="M5.9125 8.875v-0.9375c0-0.375 0.3-0.6875 0.675-0.6875 0.375 0 0.6875 0.3125 0.6875 0.6875v0.9375c0 0.375-0.3125 0.6875-0.6875 0.6875-0.375 0-0.675-0.3125-0.675-0.6875z" fill="currentColor" />
    <path d="M12.475 9.2625c0-1.8625-0.6625-3.6625-1.5875-4.9875-0.4625-0.6625-0.9875-1.1875-1.4875-1.55-0.525-0.3625-1-0.5375-1.4-0.5375-0.4 0-0.875 0.175-1.4 0.5375-0.5 0.3625-1.025 0.8875-1.4875 1.55-0.925 1.325-1.5875 3.125-1.5875 4.9875 0 2.5 1.7375 4.55 4.475 4.55 2.7375 0 4.475-2.05 4.475-4.55zM13.525 9.2625c0 3.025-2.15 5.6-5.525 5.6-3.375 0-5.525-2.575-5.525-5.6 0-2.1 0.75-4.1 1.775-5.5875 0.525-0.7375 1.125-1.3625 1.75-1.8125 0.625-0.4375 1.3125-0.725 2-0.725 0.6875 0 1.375 0.2875 2 0.725 0.625 0.45 1.225 1.075 1.75 1.8125 1.025 1.4875 1.775 3.4875 1.775 5.5875z" fill="currentColor" />
  </svg>
);

// Full-page sidebar sections in 133961.20573d6ada.js, e6. Keep local tab IDs and capability filtering.
const SETTINGS_NAV_GROUPS: { key: string; heading: { id: string }; slugs: Tab[] }[] = [
  {
    key: "app", heading: { id: "settings.nav.heading.app" },
    slugs: ["general", "appearance", "notifications", "voice", "config", "personalization", "pets", "shortcuts", "provider"],
  },
  {
    key: "data-privacy", heading: { id: "settings.nav.heading.dataPrivacy" },
    slugs: ["import", "archived", "storage"],
  },
  {
    key: "integrations", heading: { id: "settings.nav.heading.integrations" },
    slugs: ["plugins", "fileTypeHandlers", "marketplace", "skills", "connectors", "computerUse", "appshots", "browser"],
  },
  {
    key: "coding", heading: { id: "settings.nav.heading.coding" },
    slugs: ["hooks", "connections", "codeReview", "workspaceGit", "features", "advanced", "worktrees"],
  },
];
const VALID_SETTINGS_TABS = new Set<Tab>(SETTINGS_NAV_GROUPS.flatMap(group => group.slugs));

const LEGACY_SETTINGS_TAB_ALIASES: Record<string, Tab> = {
  ...CODEX_SETTINGS_SLUG_TABS,
  mcp: "connectors",
  "mcp-servers": "connectors",
  "mcp-settings": "connectors",
  environments: "advanced",
  "local-environments": "advanced",
  git: "workspaceGit",
  "workspace-git": "workspaceGit",
  "code-review": "codeReview",
  "computer-use": "computerUse",
  "file-type-handlers": "fileTypeHandlers",
  "plugins-settings": "plugins",
  "archived-chats": "archived",
  "keyboard-shortcuts": "shortcuts",
  voices: "voice",
  "data-controls": "archived",
  providers: "provider",
  models: "provider",
  "models-accounts": "provider",
  gateways: "provider",
  agent: "config",
};

function resolveSettingsTab(rawTab: string | null | undefined): { tab: Tab; normalized: boolean } {
  const key = typeof rawTab === "string" ? rawTab.trim() : "";
  if (VALID_SETTINGS_TABS.has(key as Tab)) {
    return { tab: key as Tab, normalized: false };
  }
  const lower = key.toLowerCase();
  const alias = LEGACY_SETTINGS_TAB_ALIASES[lower];
  if (alias) {
    return { tab: alias, normalized: true };
  }
  return { tab: "general", normalized: key !== "general" };
}

// Codex 26.1218.51550: webview/assets/async/133961.20573d6ada.js (data-settings-nav-scroll-container;
// originally E0CP.e7 in 26.1209). Keep the selected row visible through layout changes until the user starts navigating the sidebar themselves.
function keepSettingsTabVisible(button: HTMLButtonElement) {
  const list = button.closest<HTMLElement>("[data-settings-nav-scroll-container]");
  const nav = list?.closest("nav");
  if (!list || !nav) return;
  const reveal = () => {
    const bounds = list.getBoundingClientRect();
    if (!list.offsetHeight || !bounds.height) return;
    const scale = bounds.height / list.offsetHeight;
    const row = button.getBoundingClientRect();
    const top = (row.top - bounds.top) / scale - list.clientTop;
    const bottom = (row.bottom - bounds.top) / scale - list.clientTop - list.clientHeight;
    if (top < 0 && bottom < 0) list.scrollTop += Math.floor(Math.max(top, bottom));
    else if (top > 0 && bottom > 0) list.scrollTop += Math.ceil(Math.min(top, bottom));
  };
  reveal();
  if (typeof IntersectionObserver === "undefined") return;
  const controller = new AbortController();
  const observer = new IntersectionObserver(([entry]) => {
    if (!controller.signal.aborted && entry.intersectionRatio < 1 && entry.rootBounds?.height !== 0) reveal();
  }, { root: list, threshold: 1 });
  const stop = () => { observer.disconnect(); controller.abort(); };
  observer.observe(button);
  for (const type of ["wheel", "pointerdown", "keydown"]) {
    nav.addEventListener(type, stop, { passive: true, signal: controller.signal });
  }
  return stop;
}

export const SettingsCenter = memo(function SettingsCenter() {
  const settingsOpen = useAppStore(state => state.settingsOpen);
  return <AppearanceWindowCapabilitiesProvider active={settingsOpen}><SettingsCenterContent /></AppearanceWindowCapabilitiesProvider>;
});

const SettingsCenterContent = memo(function SettingsCenterContent() {
  const language = useI18n();
  const { t: tr, locale, formatMessage } = language;
  const supportsTranslucency = useAppearanceTranslucency();
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  // The full-page settings sidebar shares the saved width, but its shell has no workbench right panel.
  const { sidebarRef, contentTotalWidth: sidebarTotalWidth, resizeHandleProps } = useLeftSidebarResize({ embedded: true, collapsible: false });
  const toggleSettings = useAppStore((s) => s.toggleSettings);
  const pageRef = useRef<HTMLDivElement>(null);
  const rawActiveTab = useAppStore((s) => s.settingsTab);
  const resolvedActiveTab = useMemo(() => resolveSettingsTab(rawActiveTab), [rawActiveTab]);
  const activeTab: Tab = resolvedActiveTab.tab;
  const integrationOpen = ["plugins", "skills", "connectors", "marketplace"].includes(activeTab);
  const [pendingReturnFocus, setPendingReturnFocus] = useState<SettingsReturnFocus | null>(null);
  useEffect(() => {
    if (!settingsOpen) {
      setPendingReturnFocus(null);
      return;
    }
    const returnFocus = consumePendingReturnFocus();
    if (returnFocus) {
      setPendingReturnFocus(returnFocus);
      return;
    }
    const previous = document.activeElement as HTMLElement | null;
    const page = pageRef.current;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === previous) page?.querySelector<HTMLInputElement>(".settings-search input")?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [settingsOpen]);
  const [voiceRecordingId, setVoiceRecordingId] = useState<string | null>(() => new URLSearchParams(window.location.search).get("recording"));
  useEffect(() => {
    const syncRecording = () => setVoiceRecordingId(new URLSearchParams(window.location.search).get("recording"));
    syncRecording();
    window.addEventListener("popstate", syncRecording);
    return () => window.removeEventListener("popstate", syncRecording);
  }, [activeTab, settingsOpen]);
  const showAllVoiceRecordings = () => {
    const url = new URL(window.location.href);
    url.searchParams.delete("recording");
    window.history.replaceState(window.history.state, "", url);
    setVoiceRecordingId(null);
  };
  const browserSettingsSection = useAppStore((s) => s.browserSettingsSection);
  const setActiveTab = useAppStore((s) => s.setSettingsTab);
  const conversationId = useAppStore((s) => s.conversationId);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const shortcutBindings = useAppStore((s) => s.shortcutBindings);
  const speedAvailable = useSettingsServiceTiers().length > 0;
  const availableReasoningEfforts = useAvailableReasoningEfforts();
  const reducedMotion = useAppStore((s) => s.reducedMotion);
  const appMode = useAppStore((s) => s.appMode);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);
  const { preferences: desktopPreferences } = useDesktopPreferences();
  const pluginsFeature = usePluginsFeature(settingsOpen);
  const pluginsEnabled = pluginsFeature.enabled;
  const hasPluginSetting = isDesktop() && pluginsFeature.appsEnabled === true && pluginsEnabled !== undefined && !pluginsFeature.error;
  const computerUse = useComputerUseSettings(settingsOpen, settingsOpen && activeTab === "computerUse");
  useEffect(() => {
    if (!settingsOpen || !pendingReturnFocus) return;
    const targetTab = pendingReturnFocus.tab ?? activeTab;
    if (activeTab !== targetTab) {
      setPendingReturnFocus(null);
      return;
    }
    const page = pageRef.current;
    if (!page) return;
    const isFocusable = (candidate: HTMLElement | null | undefined, scope: Element = page): candidate is HTMLElement => {
      if (!candidate || !document.body.contains(candidate) || !scope.contains(candidate)) return false;
      if (candidate.closest("[hidden], [inert], [aria-hidden='true']")) return false;
      if ("disabled" in candidate && Boolean((candidate as HTMLButtonElement).disabled)) return false;
      return true;
    };
    let cancelled = false;
    let frame = 0;
    const tryRestore = () => {
      if (cancelled) return;
      const pane = page.querySelector(`[data-settings-tab="${targetTab}"]`);
      const stillLoading = !pane || Boolean(pane.querySelector(".settings-load-state"))
        || (targetTab === "computerUse" && (computerUse.loading || (!computerUse.data && !computerUse.error)));
      const exactElement = isFocusable(pendingReturnFocus.element) ? pendingReturnFocus.element : null;
      const selectorElement = !exactElement && pendingReturnFocus.selector
        ? Array.from(page.querySelectorAll<HTMLElement>(pendingReturnFocus.selector)).find(el => isFocusable(el))
        : null;
      const primary = exactElement ?? selectorElement;
      if (primary) {
        primary.focus({ preventScroll: true });
        setPendingReturnFocus(null);
        observer.disconnect();
        return;
      }
      if (stillLoading) return;
      const fallback = (pendingReturnFocus.fallbackSelector
        ? Array.from(page.querySelectorAll<HTMLElement>(pendingReturnFocus.fallbackSelector)).find(el => isFocusable(el, pane))
        : null)
        ?? Array.from(pane.querySelectorAll<HTMLElement>("button, input, select, textarea, [tabindex]:not([tabindex='-1'])")).find(el => isFocusable(el, pane))
        ?? (activeTabButtonRef.current && isFocusable(activeTabButtonRef.current) ? activeTabButtonRef.current : null)
        ?? page.querySelector<HTMLInputElement>(".settings-search input");
      fallback?.focus({ preventScroll: true });
      setPendingReturnFocus(null);
      observer.disconnect();
    };
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(tryRestore);
    });
    observer.observe(page, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "disabled"] });
    frame = requestAnimationFrame(tryRestore);
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [settingsOpen, activeTab, pendingReturnFocus, computerUse.loading, computerUse.data, computerUse.error]);
  const appshots = useAppshotsState();
  const appshotsAvailability = useAppshotsAvailability(settingsOpen);
  const appshotsVisible = appshots.state?.supported === true && appshotsAvailability.allowed === true;
  const mcpCount = useAppStore((s) => s.mcpServers.length);
  const hasPluginMcpServer = useAppStore((s) =>
    s.mcpServers.some((server) => Boolean(server.pluginId) || Boolean(server.source?.startsWith("plugin:"))),
  );
  const [settingsQuery, setSettingsQuery] = useState("");
  // 49173 EwNp: eX guards the destination before changing the panel,
  // settings host, or search anchor (including keyboard navigation).
  const instructionsNavigation = useRef<InstructionsNavigation | null>(null);
  const requestSettingsNavigation = useCallback((navigate: () => void, destination: "page" | "host" = "page") => {
    const editor = instructionsNavigation.current;
    if (editor) editor.request(navigate, destination);
    else navigate();
  }, []);
  useLayoutEffect(() => {
    if (settingsOpen) return registerSettingsNavigationGuard(requestSettingsNavigation);
  }, [settingsOpen, requestSettingsNavigation]);
  const { hosts: settingsHosts = [], selectedHost, hostId: settingsHostId, selectHost, loadHosts: loadSettingsHosts } = useSettingsHost(settingsOpen);
  const selectSettingsHost = (id: string) => {
    if (id !== settingsHostId) requestSettingsNavigation(() => selectHost(id), "host");
  };
  const { fileTypeHandlersVisible, pluginLinks } = useViewerSettingsAvailability({
    active: settingsOpen,
    hostId: settingsHostId,
    probeFiles: hasPluginMcpServer || activeTab === "fileTypeHandlers",
    probeLinks: isDesktop() && (Boolean(settingsQuery.trim()) || (activeTab === "browser" && browserSettingsSection === "link-destinations")),
  });
  const inventoryOwner = useMemo(() => ({}), [settingsOpen && integrationOpen, workingDirectory]);
  const currentInventoryOwner = useRef(inventoryOwner);
  currentInventoryOwner.current = inventoryOwner;
  const [inventoryCounts, setInventoryCounts] = useState<{ owner: object; skills?: number; plugins?: number; marketplaces?: number }>({ owner: inventoryOwner });
  const reportInventoryCount = useCallback((kind: "skills" | "plugins" | "marketplaces", count: number) => {
    if (currentInventoryOwner.current !== inventoryOwner) return;
    setInventoryCounts(previous => ({ ...(previous.owner === inventoryOwner ? previous : {}), owner: inventoryOwner, [kind]: count }));
  }, [inventoryOwner]);
  const setSkillCount = useCallback((count: number) => reportInventoryCount("skills", count), [reportInventoryCount]);
  const setPluginCount = useCallback((count: number) => reportInventoryCount("plugins", count), [reportInventoryCount]);
  const setMarketplaceCount = useCallback((count: number) => reportInventoryCount("marketplaces", count), [reportInventoryCount]);
  const { skills: skillCount, plugins: pluginCount, marketplaces: marketplaceCount } = inventoryCounts.owner === inventoryOwner ? inventoryCounts : {};
  const settingsSearchRef = useRef<HTMLInputElement>(null);
  const navigationRef = useRef<HTMLDivElement>(null);
  const searchResultsRef = useRef<HTMLDivElement>(null);
  const searchResultsId = useId();
  // E0CP.e6 -> v7NL.C preserves a user-selected item by key when the
  // host, capabilities or catalog change underneath the current query.
  const [highlightedSearchKey, setHighlightedSearchKey] = useState<string | null>(null);
  // fwVb.ep keys the shortcuts pane on navigation. Repeating a destination
  // also clears stale section filters, unlike simply switching tabs.
  const [shortcutNavigationKey, setShortcutNavigationKey] = useState(0);
  const [searchTarget, setSearchTarget] = useState<{ tab: Tab; title: string; sourceTitle: string; settingId?: string } | null>(null);
  const [personalizationMemorySearchReady, setPersonalizationMemorySearchReady] = useState<Record<string, boolean>>({});
  const reportPersonalizationMemorySearchReady = useCallback((hostId: string, ready: boolean) => {
    setPersonalizationMemorySearchReady(current => current[hostId] === ready ? current : { ...current, [hostId]: ready });
  }, []);
  const changeSettingsSearch = useCallback((query: string) => {
    setHighlightedSearchKey(null);
    if (query.trim() && navigationRef.current) navigationRef.current.scrollTop = 0;
    setSettingsQuery(query);
    setSearchTarget(null);
  }, []);
  const focusSettingsSearch = useCallback(() => {
    settingsSearchRef.current?.focus();
    settingsSearchRef.current?.select();
  }, []);
  const returnToMcpSearch = useCallback(() => {
    setSearchTarget(null);
    focusSettingsSearch();
  }, [focusSettingsSearch]);
  useEffect(() => {
    if (!settingsOpen) return;
    window.addEventListener("settings:request-search", focusSettingsSearch);
    return () => window.removeEventListener("settings:request-search", focusSettingsSearch);
  }, [settingsOpen, focusSettingsSearch]);
  const activeTabButtonRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLElement>(null);
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
  const [panelToolbar, setPanelToolbar] = useState<HTMLDivElement | null>(null);
  const [petsSubtitleHost, setPetsSubtitleHost] = useState<HTMLDivElement | null>(null);
  const dismissModelsOverlayIfOpen = useCallback(() => {
    if (useAppStore.getState().modelsOpen) {
      useAppStore.setState({ modelsOpen: false, settingsOpen: true });
    }
  }, []);
  const [integrationSearch, setIntegrationSearch] = useState("");
  const integrationSearchInput = useRef<HTMLInputElement>(null);
  const integrationTabsRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const applyPendingSearch = (explicit?: string) => {
      const pending = consumePendingIntegrationSearch();
      const next = explicit ?? pending;
      if (next === null || next === undefined) return;
      setSearchTarget(null);
      setIntegrationSearch(next);
    };
    applyPendingSearch();
    const onSetIntegrationSearch = (event: Event) => {
      const detail = (event as CustomEvent<{ search?: string }>).detail;
      applyPendingSearch(detail?.search);
    };
    window.addEventListener("settings:set-integration-search", onSetIntegrationSearch);
    return () => window.removeEventListener("settings:set-integration-search", onSetIntegrationSearch);
  }, [settingsOpen, activeTab]);
  const [licensesOpen, setLicensesOpen] = useState(false);
  type ExtraSettingsSection =
    | null
    | { kind: "mcp-extension"; server: string; toolName: string };
  const [extraSection, setExtraSection] = useState<ExtraSettingsSection>(null);
  useEffect(() => {
    // Codex 26.1218 has no scheduler settings page; legacy
    // /settings/scheduler destinations navigate to the Scheduled directory
    // instead of mounting a second cron editor.
    if (rawActiveTab === "scheduler") {
      if (settingsOpen) openAutomations();
      return;
    }
    if (!resolvedActiveTab.normalized) return;
    if (rawActiveTab !== resolvedActiveTab.tab) {
      setActiveTab(resolvedActiveTab.tab);
    }
  }, [rawActiveTab, resolvedActiveTab, setActiveTab, settingsOpen]);
  const effectiveExtraSection: ExtraSettingsSection = extraSection;
  const mcpExtensionOpen = effectiveExtraSection?.kind === "mcp-extension" ? effectiveExtraSection : null;
  const hasExtraSection = effectiveExtraSection !== null;
  const handleSettingsEscape = useCallback(() => {
    const root = pageRef.current;
    if (activeTab === "general" && licensesOpen) {
      setLicensesOpen(false);
      return;
    }
    if (mcpExtensionOpen) {
      setExtraSection(null);
      return;
    }
    if (activeTab === "browser") {
      if (root?.querySelector('[data-browser-subpage="true"]')) {
        window.dispatchEvent(new CustomEvent("settings:browser-subpage-back"));
        return;
      }
      if (useAppStore.getState().browserSettingsSection !== "general") {
        useAppStore.getState().setBrowserSettingsSection("general");
        return;
      }
    }
    if (activeTab === "personalization" && root && handleInstructionsHistory(root, -1)) return;
    if (activeTab === "computerUse" && root) {
      const computerUseBack = root.querySelector<HTMLButtonElement>('[data-testid="computer-use-subpage-back"]:not(:disabled)');
      if (computerUseBack) {
        computerUseBack.click();
        return;
      }
    }
    toggleSettings();
  }, [activeTab, licensesOpen, mcpExtensionOpen, toggleSettings]);
  useEscapeKey(handleSettingsEscape, settingsOpen, pageRef);
  useEffect(() => {
    if (!extraSection) return;
    dismissModelsOverlayIfOpen();
  }, [extraSection, dismissModelsOverlayIfOpen]);
  const generalBeforeLicenses = useRef(0);
  const openLicenses = useCallback(() => { generalBeforeLicenses.current = contentRef.current?.scrollTop || 0; setLicensesOpen(true); }, []);
  const closeLicenses = useCallback(() => setLicensesOpen(false), []);
  const onMcpEditorChange = useCallback(() => { if (contentRef.current && useAppStore.getState().settingsTab === "connectors") contentRef.current.scrollTop = 0; }, []);
  useEffect(() => { if (activeTab !== "general") setLicensesOpen(false); }, [activeTab]);
  useLayoutEffect(() => {
    if (activeTab === "general" && contentRef.current) contentRef.current.scrollTop = licensesOpen ? 0 : generalBeforeLicenses.current;
  }, [licensesOpen]);
  const [connectionsDeepLink, setConnectionsDeepLink] = useState<SettingsDeepLinkIntent | null>(null);
  const [environmentsDeepLink, setEnvironmentsDeepLink] = useState<SettingsDeepLinkIntent | null>(null);
  const [instructionsRequest, setInstructionsRequest] = useState(0);
  const [computerUseSubpath, setComputerUseSubpath] = useState<string | null>(null);
  const [sitePage, setSitePage] = useState<BrowserSitePage>();
  useEffect(() => {
    if (browserSettingsSection !== "sites") setSitePage(undefined);
  }, [browserSettingsSection]);
  const isRemoteSettingsHost = Boolean(selectedHost && selectedHost.kind !== "local");
  useEffect(() => {
    if (!settingsOpen) return;
    const applyDeepLink = (intent: SettingsDeepLinkIntent | null) => {
      if (!intent) return;
      if (intent.params?.recording) {
        setVoiceRecordingId(intent.params.recording);
      }
      const rawSubpath = (intent.subpath || "").trim();
      const subpath = rawSubpath.toLowerCase();
      const sectionPath = (intent.sectionPath || "").trim().toLowerCase();
      const pluginExtMatch = rawSubpath.match(/^plugins\/([^/]+)\/([^/]+)$/i);
      if (subpath === "gateways" || sectionPath === "gateways") {
        setExtraSection(null);
        if (isRemoteSettingsHost) return;
        openModelsAccounts();
      } else if (pluginExtMatch) {
        setExtraSection({
          kind: "mcp-extension",
          server: decodeURIComponent(pluginExtMatch[1]),
          toolName: decodeURIComponent(pluginExtMatch[2]),
        });
      } else if (intent.section === "personalization" && intent.params?.instructions === "codex") {
        // Wxn8.nL: this host implements the local-only Codex editor. The
        // unified agents-md route must never fall through to the plain editor.
        setExtraSection(null);
        setSearchTarget(null);
        setInstructionsRequest(seq => seq + 1);
        return;
      } else if (intent.section === "browser") {
        setExtraSection(null);
        const section = browserSettingsSectionForPath(subpath.split("/")[0] || "general");
        if (section === "sites") setSitePage(browserSitePageForRoute(rawSubpath.split("/").slice(1).join("/"), intent.params?.site));
        if (section) useAppStore.getState().setBrowserSettingsSection(section);
      } else if (intent.section === "computerUse" && rawSubpath) {
        setExtraSection(null);
        setComputerUseSubpath(rawSubpath);
      } else if (intent.section === "general" && subpath === "licenses") {
        setExtraSection(null);
        openLicenses();
      } else if (intent.section === "plugins" && (subpath === "marketplaces" || subpath === "sources")) {
        setExtraSection(null);
        setMarketplaceRequest(v => v + 1);
      } else if (intent.section === "connectors" && (subpath === "add" || subpath === "new")) {
        setExtraSection(null);
        setMcpEditorRequest(v => v + 1);
      } else if (intent.section === "connections") {
        setExtraSection(null);
        setConnectionsDeepLink(intent);
      } else if (intent.section === "advanced") {
        setExtraSection(null);
        setEnvironmentsDeepLink(intent);
      }
      const anchor = (intent.hash || intent.app || intent.params?.view || "").trim().replace(/^#/, "");
      if (anchor) {
        // The desktop route can arrive before a lazy page has mounted. Give
        // registered hashes the same row lookup as a sidebar search selection.
        if (intent.hash && intent.section === "shortcuts") {
          const command = SETTINGS_SHORTCUT_DEFINITIONS.find(item => item.settingId === anchor);
          const group = isDesktop() && NUMBER_SHORTCUT_GROUPS.find(item => numberGroupSettingId(item) === anchor);
          if (command || group) {
            const title = command?.label ?? anchor;
            setShortcutNavigationKey(key => key + 1);
            setSearchTarget({ tab: "shortcuts", title, sourceTitle: title, settingId: anchor });
            return;
          }
        }
        const entry = intent.hash && SETTINGS_OPTIONS.find(option => option.tab === intent.section && option.settingId === anchor);
        if (entry) {
          if (entry.tab === "browser") {
            const section = browserSectionForSearch(anchor);
            if (section === "sites") setSitePage({ category: browserSiteSearchCategory(anchor) ?? null, origin: "" });
            useAppStore.getState().setBrowserSettingsSection(section);
          }
          if (!isRemoteSettingsHost || anchor !== STORAGE_SETTINGS.cleanup.settingId) {
            if (entry.tab === "shortcuts") setShortcutNavigationKey(key => key + 1);
            const locate = () => setSearchTarget({ tab: entry.tab, title: entry.title, sourceTitle: entry.title, settingId: anchor });
            if (entry.tab === "personalization") requestSettingsNavigation(locate);
            else locate();
          }
          return;
        }
        window.requestAnimationFrame(() => {
          const root = pageRef.current;
          if (!root) return;
          const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(anchor) : anchor.replace(/["\\]/g, "\\$&");
          const target = root.querySelector<HTMLElement>(
            `#${escaped}, [data-settings-anchor="${escaped}"], [data-section="${escaped}"], [data-app-id="${escaped}"]`,
          );
          target?.scrollIntoView?.({ block: "nearest" });
        });
      }
    };
    applyDeepLink(consumePendingSettingsDeepLink());
    const onSettingsDeepLink = (event: Event) => {
      const detail = (event as CustomEvent<SettingsDeepLinkIntent>).detail;
      consumePendingSettingsDeepLink();
      applyDeepLink(detail ?? null);
    };
    window.addEventListener("settings:deep-link", onSettingsDeepLink);
    return () => window.removeEventListener("settings:deep-link", onSettingsDeepLink);
  }, [settingsOpen, activeTab, openLicenses, isRemoteSettingsHost, requestSettingsNavigation]);
  const [marketplaceRequest, setMarketplaceRequest] = useState(0);
  const [pluginImportRequest, setPluginImportRequest] = useState<{ seq: number; mode: "folder" | "archive" } | null>(null);
  const [mcpEditorRequest, setMcpEditorRequest] = useState(0);
  const pagePositions = useRef(new Map<Tab, number>());
  const browserSubpage = activeTab === "browser" && browserSettingsSection !== "general";
  useLayoutEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = browserSubpage ? 0 : pagePositions.current.get(activeTab) || 0;
  }, [activeTab, browserSubpage, browserSettingsSection]);
  const [visitedTabs, setVisitedTabs] = useState<Tab[]>([activeTab]);
  useEffect(() => {
    if (!settingsOpen) return;
    const applyQuery = (explicit?: string) => {
      const pending = consumePendingSettingsQuery(), query = explicit ?? pending;
      if (query === null || query === undefined) return;
      changeSettingsSearch(query);
      if (query === "workbench.editor") setSearchTarget({ tab: "appearance", title: tr("编辑器"), sourceTitle: "编辑器" });
      window.requestAnimationFrame(focusSettingsSearch);
    };
    applyQuery();
    const onQuery = (event: Event) => applyQuery((event as CustomEvent<{ query?: string }>).detail?.query);
    window.addEventListener("settings:set-search-query", onQuery);
    return () => window.removeEventListener("settings:set-search-query", onQuery);
  }, [settingsOpen, tr, focusSettingsSearch, changeSettingsSearch]);
  useEffect(() => {
    if (!settingsOpen) return;
    // The native settings catalog resolves selected-host personalization
    // availability independently of which page body is currently visible.
    // Mount the existing data consumer when search needs catalog entries.
    setVisitedTabs(current => {
      const next = new Set(current);
      next.add(activeTab);
      if (settingsQuery.trim()) next.add("personalization");
      return next.size === current.length ? current : [...next];
    });
  }, [activeTab, settingsOpen, settingsQuery]);

  useLayoutEffect(() => {
    if (!settingsOpen || !searchTarget || searchTarget.tab !== activeTab) return;
    // CBcf.e8 gives child pages no root search anchor. Their own route
    // request changes the page without trying to focus a missing element.
    if (activeTab === "browser" && browserSiteSearchCategory(searchTarget.settingId)) return;
    if (activeTab === "general" && licensesOpen) return;
    if (isRemoteSettingsHost && searchTarget.settingId === STORAGE_SETTINGS.cleanup.settingId) {
      setSearchTarget(null);
      return;
    }
    // The companion shortcut editor is portalled into the page subtitle.
    const shortcutInSubtitle = searchTarget.settingId === PET_SETTINGS.shortcut.settingId;
    const waitForEnabled = shortcutInSubtitle || searchTarget.settingId === PET_SETTINGS.create.settingId;
    const toolbarTarget = activeTab === "browser" && browserToolbarSection(searchTarget.settingId);
    const pane = toolbarTarget ? panelToolbar : shortcutInSubtitle
      ? pageRef.current?.querySelector<HTMLElement>(".settings-pets-subtitle-slot")
      : pageRef.current?.querySelector<HTMLElement>(`[data-settings-tab="${activeTab}"]`);
    if (!pane || pane.hidden) return;
    let highlighted: Element | undefined;
    let clearHighlight: number;
    let highlightAnimation: Animation | undefined;
    const clearPrevious = () => {
      highlightAnimation?.cancel();
      window.clearTimeout(clearHighlight);
      highlighted?.classList.remove("settings-search-highlight");
    };
    const locate = () => {
      const target = searchTarget.settingId
        ? Array.from(pane.querySelectorAll<HTMLElement>("[data-settings-search-entry]"))
          .find(element => element.id === searchTarget.settingId && !element.closest('[hidden], [aria-hidden="true"]'))
        : Array.from(pane.querySelectorAll<HTMLElement>("h3, .settings-row-title, .feature-flag-row span, [aria-label]"))
          .find((element) => [searchTarget.title, searchTarget.sourceTitle].includes(element.textContent?.trim() || "") || [searchTarget.title, searchTarget.sourceTitle].includes(element.getAttribute("aria-label") || ""));
      if (!target) {
        if (highlighted) return;
        // The source Advanced button conditionally mounts its body. Use its
        // existing click consumer; the observer then locates the real control.
        pane.querySelector<HTMLButtonElement>('.settings-appearance-advanced-trigger[aria-expanded="false"]')?.click();
        return;
      }
      // The IPC snapshot enables the recorder and Create button in place.
      // A disabled button cannot receive focus. Keep waiting until it can.
      if (waitForEnabled && target.matches(":disabled")) return;
      // T0yn.I focuses the current breadcrumb exactly once, without moving
      // the embedded page or applying a settings-row highlight.
      if (toolbarTarget) {
        target.focus({ preventScroll: true });
        if (document.activeElement === target) stopTracking();
        return;
      }
      if (target === highlighted) {
        target.scrollIntoView?.({ block: "center" });
        return;
      }
      if (highlighted) clearPrevious();
      for (let disclosure = target.closest("details"); disclosure; disclosure = disclosure.parentElement?.closest("details") ?? null) {
        disclosure.open = true;
      }
      highlighted = target.closest("[data-settings-search-entry], .settings-row, .settings-shortcut-row, .feature-flag-row, section") || target;
      highlighted.classList.add("settings-search-highlight");
      highlighted.scrollIntoView?.({ block: "center", behavior: "auto" });
      const control = searchTarget.settingId ? target
        : target.matches("input, textarea, select, button") ? target : highlighted.querySelector<HTMLElement>("input, textarea, select, button") || target;
      control.focus({ preventScroll: true });
      if (searchTarget.settingId === PET_SETTINGS.size.settingId) {
        // PR6w.eW opens the size dialog for #pets-size. Consume the request
        // once so dismissing it doesn't reopen the dialog on the next render.
        observer.disconnect();
        control.click();
        setSearchTarget(null);
        return;
      }
      if (searchTarget.settingId) {
        // jxU8.P uses a discrete fill under reduced motion, not a shortened animation.
        const preference = target.ownerDocument.documentElement.dataset.reducedMotion;
        const reduced = preference === undefined
          ? target.ownerDocument.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches
          : preference === "true";
        const backgroundColor = "var(--color-background-attribution-highlight, var(--app-color-background-accent-active, light-dark(#e5f3ff, #00284d)))";
        highlightAnimation = target.animate?.([
          { backgroundColor },
          { backgroundColor, offset: .35, easing: reduced ? "step-end" : "cubic-bezier(.23, 1, .32, 1)" },
          {},
        ], 1400);
      }
      clearHighlight = window.setTimeout(() => highlighted?.classList.remove("settings-search-highlight"), searchTarget.settingId ? 1400 : 2200);
      observer.disconnect();
    };
    // 317020.5a3de4987d.js (26.1218.51550) resolves the visible row on
    // every resize, but only focuses and animates a new element.
    const resize = searchTarget.settingId ? new ResizeObserver(locate) : null;
    const observer = new MutationObserver(locate);
    const stopTracking = () => {
      observer.disconnect();
      resize?.disconnect();
      for (const event of ["wheel", "pointerdown", "keydown"]) document.removeEventListener(event, stopTracking);
    };
    if (resize) {
      resize.observe(pane);
      for (const event of ["wheel", "pointerdown", "keydown"]) document.addEventListener(event, stopTracking, { passive: true });
    }
    observer.observe(pane, { childList: true, subtree: true,
      ...(waitForEnabled ? { attributeFilter: ["disabled"] } : {}),
    });
    locate();
    return () => {
      stopTracking();
      clearPrevious();
    };
  }, [activeTab, licensesOpen, searchTarget, settingsOpen, isRemoteSettingsHost, panelToolbar]);

  useEffect(() => {
    if (settingsOpen && activeTab === "skills") {
      sendClientCommand({ type: "skills.list" }, { silent: true });
    }
    if (settingsOpen && activeTab === "connectors") {
      sendClientCommand({ type: "mcp.list" }, { silent: true });
    }
  }, [settingsOpen, activeTab, conversationId, workingDirectory]);

  // Codex 26.1218.51550: webview/assets/async/950469.01942da596.js (settings.overview.*; originally Y6nA.G)
  // supplies section titles to both the page and the navigation sidebar (133961.20573d6ada.js).
  const tabs = useMemo(() => [
    { id: "general" as const, label: tr("常规"), description: formatMessage({ id: "settings.overview.general-settings" }), keywords: "permissions composer terminal updates", icon: <SettingsSourceIcon icon="general" /> },
    { id: "appearance" as const, label: tr("外观"), description: formatMessage({ id: "settings.overview.appearance" }), keywords: tr("系统 浅色 深色 紧凑 字号"), icon: <SettingsSourceIcon icon="appearance" /> },
    { id: "notifications" as const, label: tr("通知"), description: formatMessage({ id: "settings.overview.notifications" }), keywords: "notifications alert sound turn completion permission question dot 通知 提示音", icon: <Bell size={16} /> },
    { id: "voice" as const, label: tr("语音"), description: formatMessage({ id: "settings.overview.voice" }), keywords: tr("听写 录音 转录 麦克风 词汇"), icon: <SettingsSourceIcon icon="voice" /> },
    { id: "config" as const, label: formatMessage({ id: "settings.nav.agent" }), description: tr("配置新聊天的权限、网页访问和智能体回复"), keywords: "config model permissions web search agent", icon: <SettingsSourceIcon icon="config" /> },
    { id: "personalization" as const, label: tr("个性化"), description: formatMessage({ id: "settings.overview.personalization" }), keywords: tr("INSTRUCTIONS.md AGENTS.md 摘要 偏好 规则"), icon: <SettingsSourceIcon icon="personalization" /> },
    { id: "pets" as const, label: tr("Mini 与虚拟宠物"), description: tr("Mini 管理聊天并显示需要关注的事项"), keywords: "mini pets avatar sprite hatch companion 迷你界面 智能伙伴", icon: settingsPetEgg },
    { id: "shortcuts" as const, label: tr("键盘快捷键"), description: formatMessage({ id: "settings.overview.keyboard-shortcuts" }), keywords: tr("命令面板 终端 侧栏 发送 换行"), icon: <SettingsSourceIcon icon="shortcuts" /> },
    { id: "provider" as const, label: tr("模型与账号"),
      description: tr("配置提供商、接口、认证与默认模型。"), keywords: tr("API 密钥 Base URL 推理 供应商"), icon: <SettingsSourceIcon icon="provider" />,
      terms: [
        tr("添加账号"), tr("添加官方智能体账号"), tr("官方智能体"), tr("ACP 目录"), tr("API 服务"),
        // The installed profile menu translates 添加账号 as 添加账户.
        "模型和账号", "模型与账户", "模型和账户", "账户", "添加账号", "添加账户", "添加官方智能体账户",
        "ACP目录", "API服务", "Models & accounts", "Official agent", "API service",
      ] },
    { id: "import" as const, label: tr("导入"), description: tr("将其他 AI 应用的设置、项目和聊天导入 MiniCode"), keywords: "Claude Code Cursor", icon: <SettingsSourceIcon icon="import" /> },
    { id: "archived" as const, label: formatMessage({ id: "settings.nav.archived-chats" }), description: formatMessage({ id: "settings.overview.archived-chats" }), keywords: tr("会话 消息 恢复 隐藏"), icon: <SettingsSourceIcon icon="archived" /> },
    { id: "storage" as const,
      label: formatMessage({ id: "settings.nav.deviceStorage" }),
      description: formatMessage({ id: "settings.overview.device-storage" }),
      keywords: "disk storage cleanup device storage 设备存储 存储", icon: <SettingsSourceIcon icon="storage" /> },
    { id: "plugins" as const, label: tr("插件"), description: tr("管理插件、技能和 MCP"), keywords: tr("导入 Zip 验证 打包 Hook App MCP 技能 服务"), icon: <SettingsSourceIcon icon="plugins" /> },
    { id: "fileTypeHandlers" as const, label: formatMessage({ id: "settings.nav.viewers" }), description: tr("选择用于打开特定文件扩展名和 URL 来源的插件查看器。"), keywords: "viewers file type handlers extensions url origin plugin 查看器 文件类型 扩展名 插件 处理程序", icon: <SettingsSourceIcon icon="fileTypeHandlers" /> },
    { id: "marketplace" as const, label: tr("插件市场"), description: tr("管理插件市场"), keywords: "marketplace git source upgrade", icon: <SettingsSourceIcon icon="plugins" /> },
    { id: "skills" as const, label: tr("技能"), description: tr("查看任务工作流，并选择用于下一条消息。"), keywords: tr("SKILL.md 工作流 市场 安装"), icon: <SettingsSourceIcon icon="skills" /> },
    { id: "connectors" as const, label: formatMessage({ id: "settings.nav.mcp-settings" }), description: tr("安装和管理外部工具服务、连接与认证状态。"), keywords: tr("stdio HTTP 服务 工具 市场"), icon: <SettingsSourceIcon icon="mcp" /> },
    { id: "computerUse" as const, label: formatMessage({ id: "settings.nav.computer-use" }), description: tr("管理 MiniCode 如何使用你电脑上的其他应用程序"), keywords: "computer use apps approvals permissions 电脑 应用 授权", icon: <ComputerUseSourceIcon /> },
    { id: "appshots" as const, label: formatMessage({ id: "settings.nav.appshots" }), description: formatMessage({ id: "settings.overview.appshots" }), keywords: "appshot screenshot snapshot application 应用 截图 快照", icon: <AppshotsSourceIcon /> },
    { id: "browser" as const, label: tr("浏览器"), description: tr("管理内置浏览器页面、下载与站点权限。"), keywords: tr("控制台 网络 下载 数据 网站"), icon: <SettingsSourceIcon icon="browser" /> },
    { id: "hooks" as const, label: tr("钩子"), description: tr("通过配置和已启用的插件管理生命周期钩子。"), keywords: "hooks lifecycle command", icon: <SettingsSourceIcon icon="hooks" /> },
    { id: "connections" as const, label: tr("连接"), description: tr("连接到远程设备。"), keywords: tr("SSH WSL 远程 设备"), icon: <SettingsSourceIcon icon="connections" /> },
    { id: "codeReview" as const, label: formatMessage({ id: "settings.nav.codeReview" }), description: tr("选择 MiniCode 如何审查你的代码仓库中的变更"), keywords: "code review navigation lsp pyright clangd yaml definition references 代码审查 代码导航", icon: <SettingsSourceIcon icon="codeReview" /> },
    { id: "workspaceGit" as const, label: "Git", description: formatMessage({ id: "settings.overview.git-settings" }), keywords: tr("diff 状态 文件 提交"), icon: <SettingsSourceIcon icon="workspaceGit" /> },
    { id: "features" as const, label: tr("实验功能"), description: tr("启用或停用当前运行时支持的实验能力。"), keywords: tr("开关 运行时 SDK 预览"), icon: <SettingsSourceIcon icon="features" /> },
    { id: "advanced" as const, label: formatMessage({ id: "settings.nav.local-environments" }), description: tr("本地环境用于指导 MiniCode 如何为项目设置工作树。"), keywords: "environment setup cleanup actions worktree", icon: <SettingsSourceIcon icon="advanced" /> },
    { id: "worktrees" as const, label: formatMessage({ id: "settings.nav.worktrees.v2", defaultMessage: "Worktrees" }), description: formatMessage({ id: "settings.overview.worktrees" }), keywords: "worktree root upstream cleanup", icon: <SettingsSourceIcon icon="worktrees" /> },
  ], [tr, formatMessage]);
  useLayoutEffect(() => {
    if (!settingsOpen || !integrationOpen) return;
    const tabs = integrationTabsRef.current;
    if (!tabs) return;
    const keepSelectedVisible = () => {
      const selected = tabs.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
      if (!selected) return;
      const start = selected.offsetLeft;
      const end = start + selected.offsetWidth;
      const visibleStart = tabs.scrollLeft;
      const visibleEnd = visibleStart + tabs.clientWidth;
      if (start < visibleStart) tabs.scrollLeft = start;
      else if (end > visibleEnd) tabs.scrollLeft = end - tabs.clientWidth;
    };
    const observer = new ResizeObserver(keepSelectedVisible);
    observer.observe(tabs);
    tabs.querySelectorAll("button").forEach(button => observer.observe(button));
    keepSelectedVisible();
    return () => observer.disconnect();
  }, [settingsOpen, integrationOpen, activeTab, pluginsEnabled, pluginCount, mcpCount, skillCount, marketplaceCount]);

  useEffect(() => {
    if (settingsOpen && pluginsEnabled === false && ["plugins", "skills", "marketplace"].includes(activeTab)) {
      setActiveTab("connectors");
    }
  }, [activeTab, settingsOpen, setActiveTab, pluginsEnabled]);
  const navigationTab = settingsPanelTab(activeTab);
  const defaultTabMeta = tabs[0];
  const selectedTabMeta = tabs.find((tab) => tab.id === navigationTab);
  const activeTabMeta = selectedTabMeta ?? defaultTabMeta;
  const currentTabMeta = tabs.find((tab) => tab.id === activeTab) ?? activeTabMeta;
  useEffect(() => {
    if (settingsOpen && !selectedTabMeta) setActiveTab("general");
  }, [settingsOpen, selectedTabMeta, setActiveTab]);
  const windowSettingsHost = currentSettingsHost();
  const isDifferentFromWindowHost = Boolean(selectedHost && selectedHost.id !== windowSettingsHost.id);
  const showGlobalHostSelector = settingsHosts.length > 1 || isRemoteSettingsHost;
  // Remote hosts support host-scoped settings (config/hooks/worktrees/storage/etc.) and window-host-scoped tabs
  // (plugins/skills/connectors/advanced/archived/voice, protected by cross-host guard when viewing a different host).
  const remoteSupportedTabs = useMemo(
    () => new Set<Tab>([
      "config",
      "personalization",
      "fileTypeHandlers",
      "hooks",
      "codeReview",
      "connections",
      "worktrees",
      "storage",
      "plugins",
      "skills",
      "connectors",
      "advanced",
      "archived",
      "voice",
    ]),
    [],
  );
  const crossHostWindowTabs = useMemo(
    () => new Set<Tab>(["plugins", "skills", "connectors", "advanced", "archived", "voice"]),
    [],
  );
  const activeCrossHostBlocked = Boolean(
    isDifferentFromWindowHost
    && selectedHost
    && crossHostWindowTabs.has(activeTab),
  );
  useEffect(() => {
    if (settingsOpen && isRemoteSettingsHost && !hasExtraSection && !remoteSupportedTabs.has(activeTab)) {
      setActiveTab("config");
    }
  }, [settingsOpen, isRemoteSettingsHost, hasExtraSection, activeTab, remoteSupportedTabs, setActiveTab]);
  const documentationHref = !hasExtraSection && activeTab === "config" ? "https://developers.openai.com/codex/config-basic"
    : !hasExtraSection && activeTab === "hooks" ? "https://developers.openai.com/codex/hooks"
    : !hasExtraSection && activeTab === "advanced" ? "https://developers.openai.com/codex/app/local-environments" : null;
  const normalizedSettingsQuery = settingsQuery.trim().toLowerCase();
  const desktopPlatform = desktop()?.platformInfo?.platform;
  const supportsDesktopComputerUse = isDesktop() && (!desktopPlatform || desktopPlatform === "darwin" || desktopPlatform === "win32");
  const computerUseVisible = Boolean(
    computerUse.data?.navigation_visible
    || (supportsDesktopComputerUse && !isRemoteSettingsHost && !(computerUse.data?.provider_id === "installed-source" && computerUse.data?.status === "ready")),
  );
  const availableTabs = tabs.filter(tab => (tab.id !== "computerUse" || computerUseVisible)
    && (tab.id !== "appshots" || appshotsVisible)
    && (tab.id !== "fileTypeHandlers" || fileTypeHandlersVisible || activeTab === "fileTypeHandlers")
    && (!isRemoteSettingsHost || remoteSupportedTabs.has(tab.id)));
  const navigationTabs = availableTabs.filter(tab => !["skills", "connectors", "marketplace", "provider", "features"].includes(tab.id));
  const visibleTabs = normalizedSettingsQuery ? [] : navigationTabs;
  const visibleSelection = !hasExtraSection && visibleTabs.some(tab => tab.id === navigationTab) ? navigationTab : null;
  useLayoutEffect(() => {
    const button = activeTabButtonRef.current;
    if (!settingsOpen || !visibleSelection || !button) return;
    if (!isDesktop() && window.matchMedia?.("(max-width: 760px)").matches) {
      button.scrollIntoView?.({ behavior: reducedMotion ? "auto" : "smooth", block: "nearest", inline: "center" });
      return;
    }
    return keepSettingsTabVisible(button);
  }, [visibleSelection, settingsOpen, reducedMotion]);

  const availableTabIds = useMemo(() => new Set(availableTabs.map((tab) => tab.id)), [availableTabs]);
  const currentPlatform = isDesktop() ? desktop()?.platformInfo?.platform : undefined;
  const bottomPanelVisible = desktopPreferences?.showBottomPanel;
  const hasExternalShortcut = isDesktop() && desktopPreferences?.externalBrowserLinkShortcut != null;
  const hasHistoryCompression = isDesktop() && typeof desktopPreferences?.localHistoryCompression === "boolean";
  const browserImportPolicy = useBrowserProfileImportPolicy(isDesktop() && settingsOpen && availableTabIds.has("browser")
    && (activeTab === "browser" || Boolean(settingsQuery.trim())));
  const browserImportAllowed = browserImportPolicy.allowed;
  const petApi = desktop()?.pets;
  const searchPets = settingsOpen && availableTabIds.has("pets") && Boolean(settingsQuery.trim());
  const [petOptions, setPetOptions] = useState({ size: false, visibility: false });
  useEffect(() => {
    if (!searchPets || !petApi) {
      setPetOptions(prev => prev.size || prev.visibility ? { size: false, visibility: false } : prev);
      return;
    }
    let current = true;
    let received = false;
    const update = (state: DesktopPetState) => {
      if (!current) return;
      received = true;
      const size = state.pets.some(pet => pet.id === state.selectedPetId);
      const visibility = state.petVisibility != null;
      setPetOptions(prev => prev.size === size && prev.visibility === visibility ? prev : { size, visibility });
    };
    const unsubscribe = petApi.onStateChanged(update);
    void petApi.getState().then(state => { if (!received) update(state); }).catch(() => {});
    return () => { current = false; unsubscribe(); };
  }, [searchPets, petApi]);
  const searchableOptions = useMemo(() => [...SETTINGS_OPTIONS
    .filter(option => {
      if (!(availableTabIds as Set<string>).has(settingsPanelTab(option.tab))) return false;
      // Codex hides skills and marketplace destinations when the host has none;
      // never keep a stale search entry that would open an empty integration page.
      if (option.tab === "skills" && skillCount === 0) return false;
      if (option.tab === "marketplace" && marketplaceCount === 0) return false;
      if (option.tab === "pets") {
        if (!petApi) return false;
        if (option.settingId === PET_SETTINGS.shortcut.settingId) return Boolean(petApi.setOpenAvatarOverlayShortcut);
        if (option.settingId === PET_SETTINGS.visibility.settingId) return petOptions.visibility;
        if (option.settingId === PET_SETTINGS.size.settingId) return petOptions.size;
      }
      if (option.settingId === EXTERNAL_BROWSER_SHORTCUT_SETTING.settingId && !hasExternalShortcut) return false;
      if (option.settingId === BROWSER_LINK_SETTINGS.pluginLinks.settingId && !pluginLinks.length) return false;
      if (option.settingId === "browser-browsing-history" && !isDesktop()) return false;
      if (option.tab === "browser") {
        if (Object.values(BROWSER_PERMISSION_SETTINGS).some(entry => entry.settingId === option.settingId)
          && (!isDesktop() || !desktop()?.embeddedBrowser?.getSettings)) return false;
        const section = browserToolbarSection(option.settingId);
        if ((section === "sites" || browserSiteSearchCategory(option.settingId)) && !desktop()?.embeddedBrowser?.getSitePolicy) return false;
        if ((section === "sites" || section === "passwords" || section === "contacts" || section === "extensions") && !isDesktop()) return false;
        if (section === "extensions" && !desktop()?.embeddedBrowser?.listExtensions) return false;
      }
      if (option.settingId === "browser-import-profile" && !browserImportAllowed) return false;
      if (option.tab === "personalization"
        && !isPersonalizationMemorySearchSettingAvailable(option.settingId, personalizationMemorySearchReady[settingsHostId] === true)) return false;
      if (isRemoteSettingsHost && option.settingId === STORAGE_SETTINGS.cleanup.settingId) return false;
      if (option.settingId === SPEED_SETTING.settingId && !speedAvailable) return false;
      if (option.settingId === GENERAL_PLUGINS_SETTING.settingId && !hasPluginSetting) return false;
      if (option.settingId === ROLLOUT_COMPRESSION_SETTING.settingId && !hasHistoryCompression) return false;
      if (option.settingId === AVAILABLE_REASONING_SETTING_ID
        && !availableReasoningEfforts.some(level => level !== "persistent")) return false;
      if (option.settingId === PERSISTENT_MODE_SETTING.settingId && !availableReasoningEfforts.includes("persistent")) return false;
      if (option.tab === "appshots" && option.title === "可见时使用 Mini" && appshots.state?.quickChatEnabled !== true) return false;
      if (option.featureFlag && !capabilityFeatureEnabled(runtimeCapabilities, option.featureFlag, true)) return false;
      if (option.platforms && currentPlatform && !option.platforms.includes(currentPlatform as "darwin" | "win32" | "linux")) return false;
      if (option.requiresBottomPanel && bottomPanelVisible === false) return false;
      if (option.requiresTranslucency && !supportsTranslucency) return false;
      return true;
    })
    .map((option) => ({
      ...option,
      sourceTitle: option.title,
      title: translateSettingsOptionTitle(option, language),
      description: translateSettingsOptionDescription(option, language),
      keywords: translateSettingsOptionKeywords(option, language),
      optionLabels: option.choices?.(currentPlatform).map(({ labelId }) => language.formatMessage({ id: labelId },
        { platform: currentPlatform === "darwin" ? "macOS" : "other" })),
    })),
    ...(isDesktop() && availableTabIds.has("shortcuts") ? NUMBER_SHORTCUT_GROUPS.map(group => {
      const title = language.formatMessage({ id: "settings.keyboardShortcuts.numberGroups." + group.id });
      const description = language.formatMessage({ id: "settings.keyboardShortcuts.numberGroups." + group.id + ".description" });
      return { tab: "shortcuts" as const, settingId: numberGroupSettingId(group), title, sourceTitle: title, description, keywords: "" };
    }) : []),
    ...(availableTabIds.has("shortcuts")
      ? SETTINGS_SHORTCUT_DEFINITIONS
        .filter(shortcut => (appMode === "code" || !isCodeShortcut(shortcut.id)) && (isDesktop() || !isDesktopOnlyShortcut(shortcut.id)))
        .map(shortcut => {
          const { label, description } = shortcutSettingsCopy(shortcut, language);
          return {
            tab: "shortcuts" as const, settingId: shortcut.settingId, sourceTitle: shortcut.label, title: label, description,
            keywords: shortcut.action + " " + formatShortcut(shortcutBindings[shortcut.id]),
          };
        })
      : []),
  ], [availableTabIds, petApi, petOptions, language, tr, locale, isRemoteSettingsHost, appMode, shortcutBindings, appshots.state?.quickChatEnabled, runtimeCapabilities, currentPlatform, bottomPanelVisible, hasExternalShortcut, hasHistoryCompression, hasPluginSetting, supportsTranslucency, availableReasoningEfforts, speedAvailable, personalizationMemorySearchReady, settingsHostId, pluginLinks.length, browserImportAllowed, skillCount, marketplaceCount]);
  const searchableTabs = availableTabs.filter(tab =>
    !(tab.id === "skills" && skillCount === 0) && !(tab.id === "marketplace" && marketplaceCount === 0));
  const matchingOptions = rankSettingsSearchResults(
    searchableTabs.map(tab => ({ tab: tab.id, label: tab.label, terms: tab.terms })), searchableOptions, settingsQuery, locale,
  );
  const searchResultKeys = matchingOptions.map(option => JSON.stringify([option.tab, option.target?.sourceTitle, option.target?.settingId]));
  const highlightedSearchIndex = highlightedSearchKey === null ? -1 : searchResultKeys.indexOf(highlightedSearchKey);
  useLayoutEffect(() => {
    if (highlightedSearchIndex < 0 && highlightedSearchKey !== null) setHighlightedSearchKey(null);
  }, [highlightedSearchIndex, highlightedSearchKey]);
  useEffect(() => {
    if (highlightedSearchIndex < 0) return;
    (searchResultsRef.current?.children[highlightedSearchIndex] as HTMLElement | undefined)?.scrollIntoView?.({ block: "nearest" });
  }, [highlightedSearchIndex, matchingOptions.length]);
  const selectSearchOption = (option: typeof matchingOptions[number]) => requestSettingsNavigation(() => {
    setExtraSection(null);
    if (option.tab === "provider" && option.target?.sourceTitle === "听写模型" && runtime()?.remoteHost) {
      void openDictationProviderSettings().catch(error => pushToast(error instanceof Error ? error.message : String(error), "error"));
      return;
    }
    if (option.tab === "provider") {
      // A page search must not reuse the last API field's focus request.
      const state = useAppStore.getState();
      if (!option.target && !state.pendingConversationSwitchId) state.setModelsSearchTarget(null);
      openModelsAccounts(option.target?.title);
      return;
    }
    dismissModelsOverlayIfOpen();
    if (option.tab === "browser") {
      const section = browserSectionForSearch(option.target?.settingId);
      if (section === "sites") setSitePage({ category: browserSiteSearchCategory(option.target?.settingId) ?? null, origin: "" });
      useAppStore.getState().setBrowserSettingsSection(section);
    }
    if (option.tab === "plugins" && (option.target?.sourceTitle === "插件来源" || option.target?.sourceTitle === "添加插件市场")) {
      setMarketplaceRequest(request => request + 1);
    }
    // 49173, 399202.20552bd498.js e6: Name only exists when creating a
    // server. Reuse the Add MCP server request before locating the field.
    if (option.tab === "connectors" && option.target?.sourceTitle === "服务名称" && !isDifferentFromWindowHost) {
      setMcpEditorRequest(request => request + 1);
    }
    if (option.tab === "general") setLicensesOpen(false);
    setPendingReturnFocus(null);
    setActiveTab(option.tab);
    if (option.tab === "shortcuts" && option.target) setShortcutNavigationKey(key => key + 1);
    setSearchTarget(option.target ? { tab: option.tab, ...option.target } : null);
  });
  const navigateSearchResults = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 || !settingsQuery) return;
    if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation();
      changeSettingsSearch("");
      return;
    }
    const count = matchingOptions.length;
    if (count === 0) return;
    // Installed v7NL.C -> jDEJ.Z uses navigator.platform and lowercase n/p.
    const macControl = navigator.platform.startsWith("Mac") && event.ctrlKey;
    const down = event.key === "ArrowDown" || macControl && event.key === "n";
    const up = event.key === "ArrowUp" || macControl && event.key === "p";
    if (down || up) {
      event.preventDefault(); event.stopPropagation();
      const direction = down ? 1 : -1;
      const next = highlightedSearchIndex < 0 ? (down ? 0 : count - 1) : (highlightedSearchIndex + direction + count) % count;
      setHighlightedSearchKey(searchResultKeys[next]);
    } else if (event.key === "Enter" && highlightedSearchIndex >= 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault(); event.stopPropagation();
      selectSearchOption(matchingOptions[highlightedSearchIndex]);
    }
  };

  const prevActiveTabRef = useRef<Tab>(activeTab);
  useLayoutEffect(() => {
    const prev = prevActiveTabRef.current;
    prevActiveTabRef.current = activeTab;
    if (prev !== activeTab && activeTab !== "provider") {
      dismissModelsOverlayIfOpen();
    }
    if (prev === "browser" && activeTab !== "browser" && useAppStore.getState().browserSettingsSection !== "general") {
      useAppStore.getState().setBrowserSettingsSection("general");
    }
  }, [activeTab, dismissModelsOverlayIfOpen]);

  useEffect(() => {
    if (!settingsOpen && useAppStore.getState().browserSettingsSection !== "general") {
      useAppStore.getState().setBrowserSettingsSection("general");
    }
  }, [settingsOpen]);

  useEffect(() => {
    if (settingsOpen && activeTab === "computerUse" && !computerUseVisible && (computerUse.data || !isDesktop())) setActiveTab("general");
  }, [settingsOpen, activeTab, computerUseVisible, computerUse.data, setActiveTab]);

  useEffect(() => {
    if (settingsOpen && activeTab === "appshots" && (appshots.state?.supported === false || appshotsAvailability.allowed === false)) setActiveTab("general");
  }, [settingsOpen, activeTab, appshots.state?.supported, appshotsAvailability.allowed, setActiveTab]);

  useEffect(() => {
    if (settingsOpen && activeTab === "provider" && !isRemoteSettingsHost) openModelsAccounts();
  }, [settingsOpen, activeTab, isRemoteSettingsHost]);

  return (
    <main
      ref={pageRef}
      className="settings-workspace settings-center"
      data-settings-layout="classic"
      style={{ "--settings-sidebar-width": `${sidebarTotalWidth}px` } as import("react").CSSProperties}
      hidden={!settingsOpen}
      aria-label={tr("设置")}
      tabIndex={-1}
      onKeyDown={event => {
        // eW registers CmdOrCtrl+S at the page level. CmdOrCtrl+Enter
        // belongs to the editor, so the settings search keeps its own Enter.
        if (event.key.toLowerCase() === "s") instructionsNavigation.current?.onSaveShortcut(event);
        if (!event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229
          && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
          event.preventDefault(); event.stopPropagation(); focusSettingsSearch();
        }
      }}
    >
      <aside ref={sidebarRef} className="settings-workspace-sidebar" data-sidebar-navigation-root="settings">
        <nav className="settings-workspace-sidebar-content" aria-label={formatMessage({ id: "settings.nav.ariaLabel", defaultMessage: tr("设置") })}>
          <div className="settings-navigation-header">
            <button type="button" role="link" className="settings-center-tab settings-back-button"
              onClick={() => requestSettingsNavigation(toggleSettings)}>
              <span className="settings-center-tab-icon" aria-hidden="true"><SettingsSourceIcon icon="settingsBack" /></span>
              <span className="settings-center-tab-label">{formatMessage({ id: "settings.nav.back" })}</span>
            </button>
            <div className="settings-search" data-sidebar-header-search="">
              <Search size={16} aria-hidden="true" />
              <input ref={settingsSearchRef} id="settings-search" role="searchbox" autoComplete="off" value={settingsQuery}
                aria-controls={matchingOptions.length ? searchResultsId : undefined}
                aria-activedescendant={highlightedSearchIndex >= 0 ? `${searchResultsId}-${highlightedSearchIndex}` : undefined}
                onChange={event => changeSettingsSearch(event.target.value)} onKeyDown={navigateSearchResults}
                placeholder={formatMessage({ id: "settings.search.placeholder" })}
                aria-label={formatMessage({ id: "settings.search.label" })} />
              {settingsQuery.length > 0 && <button type="button" className="settings-search-clear"
                aria-label={formatMessage({ id: "settings.search.clear" })}
                onClick={() => { settingsSearchRef.current?.focus(); changeSettingsSearch(""); }}><XmarkCircleFill size={16} aria-hidden="true" /></button>}
            </div>
            {showGlobalHostSelector && (
              <div className="settings-global-host-selector" data-testid="settings-global-host-selector">
                <ActivityFilter size={16} aria-hidden="true" />
                <SelectMenu
                  className="settings-select settings-global-host-select"
                  ariaLabel={tr("选择设置主机")}
                  value={settingsHostId}
                  align="end"
                  title={tr("选择设置主机")}
                  itemRole="menuitem"
                  menuWidth={228}
                  sideOffset={6}
                  menuTitle={formatMessage({ id: "settings.hostDropdown.title" })}
                  optionListMaxHeight={160}
                  onOpen={() => { void loadSettingsHosts(); }}
                  onValueChange={selectSettingsHost}
                  renderOptionIcon={value => {
                    const matched = settingsHosts.find(host => host.id === value);
                    return matched ? <SettingsHostIcon host={matched} /> : null;
                  }}
                >
                  {settingsHosts.map(host => (
                    <option key={host.id} value={host.id}>
                      {host.kind === "local"
                        ? tr("全部设置（本地）")
                        : host.displayName}
                    </option>
                  ))}
                </SelectMenu>
              </div>
            )}
          </div>
          <div ref={navigationRef} className="settings-center-tabs" data-settings-nav-scroll-container data-search-active={normalizedSettingsQuery ? "true" : undefined} onKeyDown={event => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            const current = (event.target as Element).closest<HTMLButtonElement>("button[data-settings-panel]");
            if (!current) return;
            event.preventDefault();
            const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-settings-panel]:not(:disabled)"));
            const next = buttons[buttons.indexOf(current) + (event.key === "ArrowDown" ? 1 : -1)];
            next?.focus(); next?.click();
          }}>
            {matchingOptions.length > 0 && <div ref={searchResultsRef} id={searchResultsId} className="settings-search-results" aria-label={tr("设置选项结果")}>
              {matchingOptions.map((option, index) => <button key={searchResultKeys[index]} type="button"
                data-sidebar-cycle-item=""
                id={`${searchResultsId}-${index}`} aria-current={navigationTab === option.panelTab ? "page" : false}
                aria-label={option.label === option.panelLabel ? option.label : formatMessage({
                  id: "settings.search.result.ariaLabel",
                }, { destination: option.label, panel: option.panelLabel })}
                data-highlighted={highlightedSearchIndex === index || undefined}
                className={`settings-center-tab settings-search-result${option.label !== option.panelLabel ? " settings-search-result-detailed" : ""}`}
                onClick={() => selectSearchOption(option)}>
                <span className="settings-center-tab-icon" aria-hidden="true">{tabs.find(tab => tab.id === option.panelTab)?.icon}</span>
                <span className="settings-search-result-copy">
                  <span className="settings-center-tab-label">{option.label}</span>
                  {option.label !== option.panelLabel && <span className="settings-search-result-panel">{option.panelLabel}</span>}
                </span>
              </button>)}
            </div>}
            {SETTINGS_NAV_GROUPS.map(({ key, heading, slugs }) => {
              const groupTabs = visibleTabs.filter(tab => slugs.includes(tab.id));
              if (groupTabs.length === 0) return null;
              return (
                <div className="settings-nav-group" key={key}>
                  <h2 className="settings-nav-group-label">{formatMessage(heading)}</h2>
                  <div className="settings-nav-group-items">
                    {groupTabs.map((tab) => (
                      <button
                        type="button"
                        className="settings-center-tab"
                        data-settings-panel={tab.id}
                        data-sidebar-cycle-item=""
                        key={tab.id}
                        ref={visibleSelection === tab.id ? activeTabButtonRef : undefined}
                        aria-label={tab.label}
                        aria-current={visibleSelection === tab.id ? "page" : undefined}
                        onClick={() => requestSettingsNavigation(() => {
                          dismissModelsOverlayIfOpen();
                          if (tab.id === "browser") useAppStore.getState().setBrowserSettingsSection("general");
                          setExtraSection(null);
                          setPendingReturnFocus(null);
                          setSearchTarget(null);
                          setActiveTab(tab.id);
                        })}
                      >
                        <span className="settings-center-tab-icon" aria-hidden="true">
                          {tab.id === "pets" && visibleSelection === tab.id ? <SourcePetIcon active size={16} /> : tab.icon}
                        </span>
                        <span className="settings-center-tab-label">{tab.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
            {visibleTabs.length === 0 && matchingOptions.length === 0 && <div className="settings-nav-empty">{formatMessage({ id: "settings.search.noResults" })}</div>}
          </div>
        </nav>
        <LeftSidebarResizeHandle {...resizeHandleProps} />
      </aside>

      <div className="settings-panel-frame">
        <div className="settings-panel-toolbar" ref={setPanelToolbar} aria-hidden={browserSubpage ? undefined : true} />
        <section className="settings-center-main" data-settings-panel={effectiveExtraSection ? effectiveExtraSection.kind : activeTab} ref={contentRef} onScroll={(event) => { if (!browserSubpage && !(activeTab === "general" && licensesOpen)) pagePositions.current.set(activeTab, event.currentTarget.scrollTop); }} aria-labelledby={browserSubpage ? undefined : "settings-page-title"}>
            {!browserSubpage && !(activeTab === "general" && licensesOpen) && <div className="settings-page-header"><header className="settings-page-heading">
              <div className="settings-page-heading-copy">
              <div className="settings-page-heading-title-row">
                <h1 id="settings-page-title" aria-describedby={!hasExtraSection && activeTab === "personalization" ? "personalization-overview" : undefined}>
                  {mcpExtensionOpen
                    ? tr("扩展设置 · {toolName}", { toolName: mcpExtensionOpen.toolName })
                    : integrationOpen
                      ? (activeTabMeta?.label ?? defaultTabMeta?.label ?? "")
                      : (currentTabMeta?.label ?? activeTabMeta?.label ?? defaultTabMeta?.label ?? "")}
                </h1>
                {showGlobalHostSelector && selectedHost && (
                  <span
                    className="settings-active-host-badge"
                    data-remote={isRemoteSettingsHost ? "true" : "false"}
                    data-testid="settings-active-host-indicator"
                    title={isRemoteSettingsHost
                      ? tr("当前正在编辑远程主机：{hostName}", { hostName: selectedHost.displayName })
                      : tr("当前正在编辑本地主机设置")}
                  >
                    <SettingsHostIcon host={selectedHost} />
                    <span>{selectedHost.kind === "local" ? tr("本地") : selectedHost.displayName}</span>
                    {isDifferentFromWindowHost && (
                      <button
                        type="button"
                        className="settings-active-host-switch-local"
                        onClick={() => selectSettingsHost(windowSettingsHost.id)}
                      >
                        {windowSettingsHost.kind === "local"
                          ? tr("切回本地")
                          : tr("切回 {hostName}", { hostName: windowSettingsHost.displayName })}
                      </button>
                    )}
                  </span>
                )}
              </div>
              {mcpExtensionOpen && <p>{tr("管理 {server}/{toolName} 的 Schema 扩展配置。", { server: mcpExtensionOpen.server, toolName: mcpExtensionOpen.toolName })}</p>}
              {!hasExtraSection && activeTab === "general" && <p>{activeTabMeta?.description}</p>}
              {!hasExtraSection && activeTab === "import" && <p>{activeTabMeta?.description}</p>}
              {!hasExtraSection && activeTab === "appearance" && <p>{activeTabMeta?.description}</p>}
              {!hasExtraSection && activeTab === "notifications" && <p>{activeTabMeta?.description}</p>}
              {!hasExtraSection && activeTab === "voice" && <p>{activeTabMeta?.description}</p>}
              {!hasExtraSection && activeTab === "personalization" && <p id="personalization-overview" hidden>{activeTabMeta?.description}</p>}
              {!hasExtraSection && activeTab === "shortcuts" && <p>{activeTabMeta?.description}</p>}
              {!hasExtraSection && activeTab === "archived" && <p>{activeTabMeta?.description}</p>}
              {!hasExtraSection && activeTab === "storage" && <p>{activeTabMeta?.description}</p>}
              {!hasExtraSection && activeTab === "appshots" && <p>{activeTabMeta?.description}</p>}
              {!hasExtraSection && activeTab === "codeReview" && <p>{activeTabMeta?.description}</p>}
              {!hasExtraSection && activeTab === "workspaceGit" && <p>{activeTabMeta?.description}</p>}
              {!hasExtraSection && activeTab === "worktrees" && <p>{activeTabMeta?.description}</p>}
              {!hasExtraSection && activeTab === "features" && <p>{currentTabMeta?.description}</p>}
              {documentationHref && <p>{activeTabMeta?.description}{" "}<a
                className="settings-learn-more" href={documentationHref} target="_blank" rel="noreferrer"
                onClick={event => { event.preventDefault(); void import("../lib/open-preferred-target").then(({ openPreferredWebLink }) => openPreferredWebLink(documentationHref)); }}
              >{tr("了解更多")}</a></p>}
              {!hasExtraSection && integrationOpen && <p>{tr("管理插件、技能和 MCP")}</p>}
              {!hasExtraSection && activeTab === "computerUse" && <p>{activeTabMeta?.description}</p>}
              {!hasExtraSection && activeTab === "pets" && <div ref={setPetsSubtitleHost} className="settings-pets-subtitle-slot" />}
              {!hasExtraSection && activeTab === "browser" && browserSettingsSection === "general" && <p>{tr("管理你的 Browser Use 偏好设置和网站访问权限。")}</p>}
              </div>
              <div ref={setToolbarHost} className="settings-page-heading-actions">
                {integrationOpen && !activeCrossHostBlocked && <PluginSettingsToolbar
                  onAddMarketplace={() => { setActiveTab("plugins"); setMarketplaceRequest(request => request + 1); }}
                  onAddMcpServer={() => { setActiveTab("connectors"); setMcpEditorRequest(request => request + 1); }}
                  onImportPlugin={() => { setActiveTab("plugins"); setPluginImportRequest(current => ({ seq: (current?.seq ?? 0) + 1, mode: "folder" })); }}
                  onImportPluginArchive={() => { setActiveTab("plugins"); setPluginImportRequest(current => ({ seq: (current?.seq ?? 0) + 1, mode: "archive" })); }}
                  onBrowseDirectory={() => {
                    const trigger = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
                    const tab = activeTab;
                    useAppStore.getState().toggleSkillsMarketplace("settings", tab === "skills" ? "skills" : "plugins", tab);
                    captureMarketplaceReturnFocus({
                      tab,
                      element: trigger,
                      fallbackSelector: `[data-settings-tab="${tab}"] button:not(:disabled), [data-settings-tab="${tab}"] input:not(:disabled)`,
                    });
                  }}
                />}
              </div>
            </header></div>}
          <div className="settings-center-content">
            {integrationOpen && <div className="settings-integration-controls"><nav ref={integrationTabsRef} className="settings-integration-tabs" role="group" aria-label={tr("插件能力")} onWheel={event => {
              const delta = event.deltaX || event.deltaY;
              if (delta !== 0) event.currentTarget.scrollLeft += delta;
            }}>
              {([
                { id: "plugins", label: tr("插件"), name: tr("已安装插件"), count: pluginCount },
                { id: "connectors", label: "MCP", name: tr("MCP 服务"), count: mcpCount },
                { id: "skills", label: tr("技能"), name: tr("已安装技能"), count: skillCount },
                { id: "marketplace", label: tr("市场"), name: tr("插件市场"), count: marketplaceCount },
              ] as const).filter(item => item.id === "connectors" || (pluginsEnabled !== false && (item.id === activeTab || (item.count !== undefined && item.count > 0)))).map(item => <button key={item.id} type="button" aria-label={item.name} aria-pressed={activeTab === item.id}
                onClick={() => { setSearchTarget(null); setActiveTab(item.id); }}>{item.label}{item.count !== undefined && <span>{item.count}</span>}</button>)}
            </nav>
            <label className="settings-search settings-integration-search">
              <Search size={16} aria-hidden="true" />
              <input ref={integrationSearchInput} type="text" autoComplete="off" value={integrationSearch} onChange={event => setIntegrationSearch(event.target.value)}
                aria-label={activeTab === "connectors" ? tr("搜索 MCP 服务器") : activeTab === "skills" ? tr("搜索技能") : activeTab === "marketplace" ? tr("搜索插件市场") : tr("搜索插件")}
                placeholder={activeTab === "connectors" ? tr("搜索 MCP 服务器") : activeTab === "skills" ? tr("搜索技能") : activeTab === "marketplace" ? tr("搜索插件市场") : tr("搜索插件")} />
              {integrationSearch.length > 0 && <button type="button" className="settings-integration-search-clear" aria-label={tr("清除搜索")} onClick={() => {
                integrationSearchInput.current?.focus(); setIntegrationSearch("");
              }}><X size={16} aria-hidden="true" /></button>}
            </label></div>}
            <div className="settings-page-body">
              {activeCrossHostBlocked && selectedHost && (
                <RemoteHostMismatchCard
                  selectedHost={selectedHost}
                  windowHost={windowSettingsHost}
                  locale={locale}
                  sectionLabel={activeTabMeta?.label ?? defaultTabMeta?.label ?? ""}
                  onSelectHost={selectSettingsHost}
                />
              )}
              {mcpExtensionOpen && (
                <div className="settings-tab-pane" data-settings-tab="mcp-extension">
                  <Suspense fallback={<div className="settings-load-state" role="status" aria-label={tr("正在加载设置")}><span className="settings-load-state-spinner" aria-hidden="true" /></div>}>
                    <McpExtensionSettingsPage
                      server={mcpExtensionOpen.server}
                      toolName={mcpExtensionOpen.toolName}
                      onBack={() => setExtraSection(null)}
                    />
                  </Suspense>
                </div>
              )}
              {Array.from(new Set([...visitedTabs, ...(settingsOpen ? [activeTab, ...(integrationOpen && !isDifferentFromWindowHost ? ["plugins" as const, "connectors" as const, "skills" as const] : [])] : [])])).filter(tab => tab !== "marketplace" && tab !== "provider" && !(isDifferentFromWindowHost && crossHostWindowTabs.has(tab))).map((tab) => <div
                className="settings-tab-pane" key={tab} data-settings-tab={tab === "plugins" && activeTab === "marketplace" ? "marketplace" : tab} hidden={hasExtraSection || activeCrossHostBlocked || (tab !== activeTab && !(activeTab === "marketplace" && tab === "plugins"))}>
              <Suspense fallback={<div className="settings-load-state" role="status" aria-label={tr("正在加载设置")}><span className="settings-load-state-spinner" aria-hidden="true" /></div>}>
              {tab === "appearance" && <AppearanceTab active={settingsOpen && tab === activeTab} />}
              {tab === "notifications" && <NotificationsTab active={settingsOpen && tab === activeTab} />}
              {tab === "import" && <ImportSettingsTab active={settingsOpen && tab === activeTab} searchTarget={searchTarget?.tab === "import" ? searchTarget.sourceTitle ?? searchTarget.title : undefined} />}
              {tab === "codeReview" && <><CodeReviewPreferences active={settingsOpen && tab === activeTab} /><CodeNavigationTab active={settingsOpen && tab === activeTab} searchTarget={searchTarget?.tab === "codeReview" ? searchTarget.sourceTitle ?? searchTarget.title : undefined} /></>}
              {tab === "fileTypeHandlers" && <FileTypeHandlersTab active={settingsOpen && tab === activeTab} />}
              {tab === "config" && <ConfigTab active={settingsOpen && tab === activeTab} />}
              {tab === "hooks" && <HooksTab active={settingsOpen && tab === activeTab} toolbarHost={toolbarHost} />}
              {tab === "storage" && <StorageTab active={settingsOpen && tab === activeTab} />}
              {tab === "worktrees" && <WorktreesTab active={settingsOpen && tab === activeTab} />}
              {tab === "personalization" && <PersonalizationTab active={settingsOpen && tab === activeTab && !hasExtraSection && !activeCrossHostBlocked} searchAvailabilityEnabled={settingsOpen && Boolean(settingsQuery.trim())} instructionsRequest={instructionsRequest} instructionsNavigation={instructionsNavigation} onMemorySearchAvailability={reportPersonalizationMemorySearchReady} />}
              {tab === "shortcuts" && <ShortcutsTab key={shortcutNavigationKey} targetId={searchTarget?.tab === "shortcuts" ? searchTarget.settingId : undefined} active={settingsOpen && tab === activeTab} toolbarHost={toolbarHost} searchTarget={searchTarget?.tab === "shortcuts" && !searchTarget.settingId ? searchTarget.title : undefined} />}
              {tab === "general" && (
                <><div hidden={licensesOpen}><GeneralTab active={settingsOpen && tab === activeTab && !licensesOpen}
                  onOpenLicenses={openLicenses}
                /></div>{licensesOpen && <OpenSourceLicenses onBack={closeLicenses} />}</>
              )}
              {tab === "skills" && <SkillsTab active={settingsOpen && tab === activeTab && !isDifferentFromWindowHost} loadInventory={settingsOpen && integrationOpen && !isDifferentFromWindowHost} search={integrationSearch} onSkillsChange={setSkillCount} />}
              {tab === "voice" && <VoiceSettings active={settingsOpen && tab === activeTab && !isDifferentFromWindowHost} recordingId={voiceRecordingId} onShowAllRecordings={showAllVoiceRecordings} searchTarget={searchTarget?.tab === "voice" ? searchTarget.sourceTitle ?? searchTarget.title : undefined} />}
              {tab === "computerUse" && <ComputerUseSettings model={computerUse} active={settingsOpen && tab === activeTab}
                deepLinkSubpath={computerUseSubpath} onClearDeepLink={() => setComputerUseSubpath(null)} />}
              {tab === "appshots" && <AppshotsTab active={settingsOpen && tab === activeTab} />}
              {tab === "connectors" && <ConnectorsTab active={settingsOpen && tab === activeTab && !isDifferentFromWindowHost} search={integrationSearch} editorRequest={mcpEditorRequest}
                onEditorChange={onMcpEditorChange}
                onEditorBack={searchTarget?.tab === "connectors" && searchTarget.sourceTitle === "服务名称" ? returnToMcpSearch : undefined} />}
              {tab === "connections" && <ConnectionsTab active={settingsOpen && tab === activeTab} deepLinkIntent={connectionsDeepLink} onDeepLinkHandled={() => setConnectionsDeepLink(null)} />}
              {tab === "browser" && <BrowserIntegrationTab active={settingsOpen && tab === activeTab} sitePage={sitePage} panelToolbar={panelToolbar} pluginLinks={pluginLinks} importPolicy={browserImportPolicy} />}
              {tab === "workspaceGit" && <WorkspaceGitTab active={settingsOpen && tab === activeTab} />}
              {tab === "features" && <FeatureFlagsTab active={settingsOpen && tab === activeTab} searchTarget={searchTarget?.tab === "features" ? searchTarget.title : undefined} />}
              {tab === "plugins" && <PluginsTab managedToolbar search={integrationSearch} marketplaceRequest={marketplaceRequest} importRequest={pluginImportRequest}
                onPluginsChange={setPluginCount} onMarketplacesChange={setMarketplaceCount} managedView={activeTab === "marketplace" ? "marketplaces" : "plugins"}
                loadInventory={settingsOpen && integrationOpen && !isDifferentFromWindowHost} active={settingsOpen && (tab === activeTab || activeTab === "marketplace") && !isDifferentFromWindowHost}
                searchTarget={searchTarget?.tab === "plugins" ? searchTarget.sourceTitle ?? searchTarget.title : undefined}
                onMarketplaceDialogClose={() => setSearchTarget(previous => previous?.tab === "plugins" ? null : previous)} />}
              {tab === "advanced" && <SourceEnvironmentsTab active={settingsOpen && tab === activeTab && !isDifferentFromWindowHost} hideIntroDescription deepLinkIntent={environmentsDeepLink} onDeepLinkHandled={() => setEnvironmentsDeepLink(null)} />}
              {tab === "pets" && <SourcePetsTab active={settingsOpen && tab === activeTab} onCreatePet={createPetChat} toolbarHost={toolbarHost} subtitleHost={petsSubtitleHost} />}
              {tab === "archived" && <ArchivedTab toolbarHost={toolbarHost} active={settingsOpen && tab === activeTab && !isDifferentFromWindowHost} />}
              </Suspense>
              </div>)}
            </div>
          </div>
        </section>
      </div>
    </main>
  );
});
